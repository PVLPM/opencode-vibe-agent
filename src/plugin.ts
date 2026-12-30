// The OpenCode V2 plugin entry (ARCHITECTURE §3.7, §3.8, §5).
//
// Authored against the public *Effect* plugin entry, because that is where the
// interruptible permission assertion lives: `ctx.permission.assert` returns an
// Effect, and the session runs it as a fiber it can interrupt on abort, fencing,
// disposal and session deletion (ARCHITECTURE §4.1).
//
// What it registers: the provider and its discovered models and variants, the
// `aisdk` language model, the `model.request` hook that marks the request kind and
// the effective agent, the retry veto, `session.deleted`, and a dispose that
// terminates everything this plugin started.
//
// Authorization is OpenCode's own (ARCHITECTURE §4.1): every relayed ask goes through
// `ctx.permission.assert` against the host's effective policy, which may publish
// OpenCode's own approval prompt. The plugin neither suppresses that prompt nor
// evaluates rules itself.

import { randomUUID } from "node:crypto"
import { fileURLToPath } from "node:url"
import { Model, Plugin, Provider } from "@opencode/plugin/effect"
import type { SessionRequestOptions } from "@opencode/plugin/effect/session"
import { Session } from "@opencode/schema/session"
import { Cause, Effect, Exit, Schema, Stream, type Scope } from "effect"
import {
  AGENT_HEADER,
  commandText,
  DEFAULT_APPROVAL_MODE,
  DEFAULT_TOOL_MODE,
  decideHostTools,
  INBOX_EVENTS,
  KIND_HEADER,
  PACKAGE_NAME,
  PLUGIN_ID,
  PROVIDER_ID,
  PROVIDER_NAME,
  PROVIDER_PACKAGE,
  ROUTE_HEADER,
  STORAGE_CATALOG,
  REFRESH_COMMAND,
  VIBE_COMMANDS,
  VIBE_NOT_INSTALLED,
  VIBE_OUTDATED,
  WAKE_CHANNEL,
  PRESTART_REFUSAL,
  CONTAINMENT_REFUSAL,
  isContainment,
  isPrestart,
  layerEnv,
  toolModeEnv,
  type HostToolsDecision,
  type ToolMode,
} from "./config.ts"
import {
  Sessions,
  type CompactAttempt,
  type EventPart,
  type DirectorySource,
  type ForkBoundary,
  type HistorySource,
  type SessionStore,
  type SyntheticMessage,
} from "./acp/sessions.ts"
import type { BridgeOptions } from "./acp/bridge.ts"
import { compactSummary } from "./acp/compaction.ts"
import type { RequestContent } from "./model/prompt.ts"
import { formSource } from "./acp/forms.ts"
import { discover, strongest, type CatalogModel, type DiscoverInput, type Discovery } from "./catalog.ts"
import { mayAdopt, titleRequest } from "./title.ts"
import { VibeLanguageModel } from "./model/language-model.ts"
import { outputLimits, readLimits, type Limits, type PublishedModel } from "./model/limits.ts"
import { readPrices } from "./model/pricing.ts"
import { sanitize } from "./redact.ts"
import { LogFile } from "./log.ts"
import { bundledSkill, registerSkill } from "./skill.ts"
import {
  canonicalPath,
  locateNode,
  resolveRuntime,
  runtimeHealth,
  type Runtime,
  type RuntimeFailure,
  type RuntimeResolution,
} from "./runtime/locate.ts"
import { register, retire } from "./runtime/router.ts"
import {
  COST_EVENT,
  NOTICE_EVENT,
  NOTICES_RPC,
  CostChannel,
  NoticeChannel,
  runtimePlaceholder,
  type NoticeLevel,
} from "./notices.ts"
import { Notifier } from "./notify.ts"
import {
  idleTimeoutMs,
  readSettings,
  resolveOptions,
  settingsPath,
  settingsWarning,
  type PluginSettings,
} from "./settings.ts"

const PROVIDER = Provider.ID.make(PROVIDER_ID)

/**
 * The host's session id, from the string a hook or an update carries. `Session.ID`
 * is a branded string, so the brand is the whole difference (§3.3).
 */
const hostSessionID = (sessionID: string) => Session.ID.make(sessionID)

interface CatalogCache {
  readonly models: readonly CatalogModel[]
  readonly fetched: number
  /** What the installed runtime accepts in a prompt; absent in an old cache. */
  readonly image?: boolean
  /** The shape this plugin wrote; a cache from another shape is re-discovered. */
  readonly v?: number
  /** The runtime that discovered it: another install serves another catalogue (§3.7). */
  readonly binary?: string
  /** The version that runtime reported, when it reported one. */
  readonly version?: string
}

/**
 * How long a cached catalogue is trusted before discovery runs again (ARCHITECTURE §3.7).
 *
 * It bounds activation and the background tick, in that order: a cache younger than this is
 * served at activation, and the tick sleeps a full interval from activation and again after
 * each flight, never from the row's own `fetched`. A process that served a nearly-expired row
 * can therefore hold one up to twice this old before the tick replaces it.
 */
const CATALOG_TTL_MS = 6 * 60 * 60 * 1000

/**
 * Bumped whenever what a catalogue entry holds changes. A cache written by an
 * older plugin carries no limits and no default effort, and serving it would keep
 * publishing the old values for six hours.
 *
 * 5: the row names the runtime that discovered it, so another install's catalogue is
 * never served for this one.
 * 8: the cost shapes are withdrawn — 6 carried a rate, 7 an output cap — so a row written
 * under either is refused instead of served. The tag rises rather than return to 5, so a
 * row a withdrawn build wrote never passes for this build's row.
 */
const CATALOG_VERSION = 8

export default Plugin.define({
  id: PLUGIN_ID,
  effect: (ctx) =>
    Effect.gen(function* () {
      const options = ctx.options as Record<string, unknown>
      const baseEnv = process.env
      // The plugin's own file (§3.12), read before any option is judged: it outranks the
      // options for everything it sets, and `containment`/`allowPayg` come from nowhere
      // else, because a cloned project's `opencode.json` can carry plugin options.
      const settingsFile = settingsPath(baseEnv)
      const file = readSettings(settingsFile)
      // This process's own log file (§3.11). Every line below goes to stderr and to it, with
      // the instant and the pid: the host does not record a plugin's stderr, so a line a
      // report is read from has to be written where a report is read.
      const log = new LogFile()
      // Every warning this part raises goes through one notifier: one log line each, a
      // repeat dropped, and a toast when this process has a surface for one. The server
      // part has none itself (§3.10): what it accepts also goes to the notice log and, once
      // the rpc below is registered, to the surfaces that are listening for it. The line is
      // the log's, so stderr and the file cannot drift apart.
      const notices = new NoticeChannel()
      const notifier = new Notifier({ write: (line) => log.line(line), sink: (entry) => notices.accept(entry) })
      // The channel itself is soft (§2.4): a host without an `rpc` group, or one whose domain
      // refuses the definition, costs a surface that channel, never the activation that serves
      // every turn. A warning raised before it is still logged, and still replays from `pending`.
      // What each session has spent (§3.6), published as it moves. `readCost` is filled once the
      // registry exists; until then a surface that asks gets "nothing measured", which is true.
      const costs = new CostChannel()
      let readCost: ((sessionID: string) => number | undefined) | undefined
      yield* registerNotices(
        () => ctx.rpc,
        notices,
        costs,
        (sessionID) => readCost?.(sessionID),
        notifier,
      )
      const ignored = settingsWarning(settingsFile, file)
      if (ignored !== undefined) notifier.notify("warning", ignored)
      const merged = resolveOptions({ pluginOptions: options, file, path: settingsFile })
      for (const warning of merged.warnings) notifier.notify("warning", warning)
      // An option that cannot name a runtime is reported before anything is looked up: a
      // fallback to `VIBE_ACP_PATH` or `PATH` would run an install the operator did not
      // point at, and look like a working setup (§3.1, docs/CONFIGURATION.md).
      const refused = optionFailure(merged.settings)
      // The `--version` probe runs inside Effect.promise: awaited, never blocking the
      // host's event loop while the runtime answers.
      const resolved: RuntimeResolution =
        refused === undefined
          ? yield* Effect.promise(() => resolveRuntime({ binary: stringOption(merged.settings.binary) }))
          : refused
      // One line per activation, before anything else can fail: which runtime this
      // process runs on, or why there is none. A support report starts with this line.
      // The resolved line is a note; the placeholder is the one a user has to act on, and it
      // is the same sentence the TUI toasts, so the two surfaces cannot disagree (§3.10).
      if (resolved.runtime === undefined) {
        notifier.notify("error", runtimePlaceholder(resolved.error), {
          line: `runtime.placeholder ${resolved.error}`,
        })
      } else {
        notifier.notify(
          "info",
          `runtime.resolved ${resolved.runtime.binary}` +
            (resolved.runtime.version === undefined ? " (version unparsed)" : ` v${resolved.runtime.version}`),
        )
        // A runtime whose own Python cannot import the module Vibe's MCP client needs
        // starts, but every MCP server is isolated — including the host-tool bridge. The
        // install is the problem, and only the user can repair it, so activation says so
        // before a session silently loses tools (§2.4, §4.6).
        const health = yield* Effect.promise(() => runtimeHealth(resolved.runtime.binary))
        if (health.status === "broken") {
          notifier.notify("error", health.message, { line: `runtime.unhealthy ${health.message}` })
        }
      }
      // Soft on purpose (D8): a missing or too-old runtime is a model that explains the
      // fix, never a failed activation. Only a broken option fails activation.
      const binary = resolved.runtime?.binary
      const args = argsOption(merged.settings.args)
      // The spare is on unless the option says otherwise; a value that is neither absent
      // nor a boolean fails activation here, before any child is started on its strength.
      const raw = merged.settings.prestart
      if (!isPrestart(raw)) {
        notifier.notify("error", PRESTART_REFUSAL)
        throw new Error(PRESTART_REFUSAL)
      }
      const prestart = raw ?? true
      // Windows containment (ARCHITECTURE §3.5): absent is the Job Object, and a child
      // that cannot be assigned to one is refused. `"taskkill"` is the explicit opt-in
      // to a job-less spawn, read and validated before any child is started on it. What
      // it gives up is a Windows guarantee, so only a Windows host is told about it;
      // POSIX ignores the option and keeps its process group.
      const rawContainment = merged.settings.containment
      if (!isContainment(rawContainment)) {
        notifier.notify("error", CONTAINMENT_REFUSAL)
        throw new Error(CONTAINMENT_REFUSAL)
      }
      const containment = rawContainment ?? "job"
      if (containment === "taskkill" && process.platform === "win32") {
        notifier.notify(
          "warning",
          "containment.taskkill the Windows Job Object is skipped, so kill-on-close is not available " +
            "and a child orphaned by a host crash is not cleaned up",
        )
      }
      // Which tool set this instance runs (ARCHITECTURE §4.6): absent is `"opencode"`, and one
      // child serves one mode, because the environment below is fixed at spawn. There is no
      // implicit fallback — a mode that cannot start refuses its turns and says which mode to
      // use instead.
      const toolMode = merged.settings.toolMode ?? DEFAULT_TOOL_MODE
      // What `"opencode"` mode changes about the child (§4.6), merged on the one
      // environment every child of this activation is spawned with: a session, the spare and a
      // discovery child all carry it. `"vibe"` mode gets the user's own environment untouched.
      // The settings file's `env` goes under those levers, so it cannot undo the mode (§3.12).
      const env = toolModeEnv(toolMode, layerEnv(baseEnv, merged.settings.env ?? {}))

      // The host's storage domain is Effect-based; the session registry is plain
      // promises, so this is the one adapter between them.
      const store: SessionStore = {
        get: (key) => Effect.runPromise(ctx.storage.get(key)),
        set: (key, value) => Effect.runPromise(ctx.storage.set(key, value as never)),
        remove: (key) => Effect.runPromise(ctx.storage.remove(key)),
      }
      const directory: DirectorySource = (sessionID) =>
        Effect.runPromise(
          ctx.session
            // SAFETY: the hook carries the session id the host registered; the brand on
            // its type is not part of the value.
            .get({ sessionID } as Parameters<typeof ctx.session.get>[0])
            .pipe(Effect.map((session) => sessionDirectory(session, sessionID))),
        )
      // The visible history, as the host projects it for a request. Lineage reads the
      // assistant messages' producing provider from it (§3.4): a prompt's user keys
      // cannot say that an answer or tool round came from another provider.
      const history: HistorySource = (sessionID) =>
        Effect.runPromise(
          // SAFETY: the same registered session id, branded by the host's own type.
          ctx.session.context({ sessionID } as Parameters<typeof ctx.session.context>[0]),
        )
      // This activation's identity. It is what the `model.request` hook writes, so
      // a cached language model resolves this runtime and never a disposed one.
      const generation = randomUUID()
      // The host-tool bridge (ARCHITECTURE §4.6): on by default, off for `null` and `[]`.
      // An explicit array is an allowlist; absent is automatic, and automatic means the
      // empty array — the session advertises what each request actually carried.
      const decision = decideHostTools(merged.settings.hostTools, toolMode)
      const narrowing = hostToolsNarrowing(decision, toolMode, merged.settings.toolMode !== undefined)
      if (narrowing !== undefined) notifier.notify("warning", narrowing)
      const wiring = wireBridge(
        decision,
        decision.mode === "off" ? undefined : bridgeBinaryOption(merged.settings.bridgeBinary, env),
        fileURLToPath(new URL("./bridge.mjs", import.meta.url)),
      )
      if (wiring.disabled !== undefined) notifier.notify("warning", wiring.disabled)
      const bridge = wiring.bridge
      // Why `"opencode"` mode would have no tools at all (§4.6). Its turns all refuse on this,
      // so the sentence has to name the cause the operator can act on; a listener that cannot
      // bind is left to the session's own hello check, because activation learns that after the
      // registry exists.
      const bridgeCause = toolMode === "opencode" ? bridgeUnavailable(decision, wiring) : undefined
      const hostTools =
        bridge === undefined ? undefined : decision.mode === "allow" ? [...decision.tools] : []
      // The question surface (§4.7). It is this host's own form API, not a second
      // server: the pid check keeps a form from being created in another process's
      // database. Discovery starts here, beside the activation, and is awaited only by
      // the handshake of a child — never before the spare's spawn, so a slow host
      // service cannot delay the runtime's cold start (ARCHITECTURE §3.1).
      const forms = formSource({ hostPID: process.pid })
      // One line, from the first answer, without holding activation on it. A failure
      // is a logged disable and `question` stays bridged.
      void forms().then((surface) => {
        log.line(
          surface.forms === undefined
            ? `[vibe-agent] elicitation.disabled ${surface.disabled ?? "no form surface was found"}`
            : "[vibe-agent] elicitation.ready host form surface",
        )
      })
      // The idle retirement's bound (ARCHITECTURE §3.1): the setting is minutes, the
      // registry reads milliseconds, and `0`/`false`/absent never retire.
      const idleMs = idleTimeoutMs(merged.settings.idleTimeout)
      // The API-equivalent price list (§3.6), filled from the provider table below. Read through a
      // closure so a turn that starts before it is filled stays unmeasured rather than being
      // priced at a rate this activation never saw.
      let prices = readPrices()
      // The host half of the title bridge (§3.3): apply a Vibe title only while the
      // session still carries a title this plugin wrote, so a user's rename is never
      // overwritten. An untitled session counts, because OpenCode publishes a title
      // hook's result only after the hook returns - that write can still be pending.
      // A failure here leaves the current title in place.
      const adoptTitle = (input: {
        readonly sessionID: string
        readonly title: string
        readonly owned: ReadonlyArray<string>
      }) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const sessionID = hostSessionID(input.sessionID)
            const current = yield* ctx.session.get({ sessionID })
            if (!mayAdopt(current.title, input.owned)) return false
            yield* ctx.session.update({ sessionID, title: input.title })
            return true
          }),
        ).catch(() => false)
      const sessions = new Sessions({
        // A surface shows the figure from this, and asks `cost` for what it missed (§3.6).
        onCost: (sessionID, usd) => costs.publish(sessionID, usd),
        launcher: { binary, args, env, containment },
        store,
        // Every refusal this part raises that a user has to act on is a notice, not only a
        // stream error: the toast it earns is decided in one place (§3.11).
        notify: (level, message, options) => {
          notifier.notify(level, message, options)
        },
        // The billing switch (§5), from the file alone: `false` refuses a turn while the
        // account's allowance is spent, and a missing key follows the account.
        allowPayg: merged.settings.allowPayg ?? true,
        // Whether paid use is warned about (§5), from the file alone like the switch above.
        paidUsageWarning: merged.settings.paidUsageWarning ?? true,
        // What a session is measured at when the runtime reports no charge of its own (§3.6).
        prices: { price: (modelID) => prices.price(modelID) },
        // How long a session may have nothing to do before its child is retired (§3.1),
        // read in milliseconds so the registry decides nothing about the setting's unit.
        idleTimeoutMs: idleMs,
        // A runtime whose version did not parse is served `/compact`'s fallback rather
        // than a summary its detail may not carry (§3.3).
        compaction: resolved.runtime?.version !== undefined,
        // Opt-in diagnostics: lifecycle notes (ids, reasons, outcomes; never content) on
        // stderr and in this plugin's own log file (§3.11), each payload bounded and one
        // activation capped at 200 of them.
        ...(env.VIBE_AGENT_DEBUG ? { note: (event, data) => log.debug(event, data) } : {}),
        directory,
        history,
        onTitle: adoptTitle,
        // The public Effect assertion: the session owns the fiber that runs it.
        assert: (input) =>
          ctx.permission.assert(input as unknown as Parameters<typeof ctx.permission.assert>[0]),
        ...(hostTools === undefined ? undefined : { hostTools }),
        ...(bridge === undefined ? undefined : { bridge }),
        // Which tools every session of this instance runs with, and — in `"opencode"` mode only —
        // why there is no bridge to serve them (§4.6).
        toolMode,
        bridgeUnavailable: bridgeCause,
        forms,
        containment,
        // The permission surface, used only to reject the one request an unattended ask
        // for a bridged tool published, as soon as it is published.
        ...(bridge === undefined
          ? {}
          : {
              permissionWatch: {
                reply: async (sessionID: string, requestID: string, decision: "reject", message?: string) => {
                  await Effect.runPromise(
                    ctx.permission.reply({
                      sessionID,
                      requestID,
                      decision,
                      ...(message === undefined ? undefined : { message }),
                    } as unknown as Parameters<typeof ctx.permission.reply>[0]),
                  )
                },
              },
              // The one channel a backgrounded bridged call's result reaches Vibe through
              // (§3.9, §4.6): an inbox item, drained into the request the host builds next.
              synthetic: (message: SyntheticMessage) =>
                Effect.runPromise(
                  ctx.session.synthetic({
                    sessionID: hostSessionID(message.sessionID),
                    text: message.text,
                    description: message.description,
                    metadata: message.metadata,
                    resume: message.resume,
                  }),
                ).then(() => undefined),
            }),
      })
      // The figure a surface shows (§3.6), now that there is a registry to read it from.
      readCost = (sessionID) => sessions.cost(sessionID)
      // The listener binds before anything is registered. A bridge that cannot bind is a
      // logged disable, exactly like a missing JavaScript runtime (§2.4): the provider
      // keeps serving, and no session declares a server nothing is listening on.
      let hostBridge = bridge !== undefined
      if (bridge !== undefined) {
        const failure = yield* Effect.promise(() => sessions.ready())
        if (failure !== undefined) {
          notifier.notify("warning", `hostTools.disabled ${failure}`)
          hostBridge = false
        }
      }
      // The skill this package ships (§4.6): registered on the host's own registry, so
      // every session this activation hosts can load it with `skill`, and disposed when
      // the activation is. A host whose skill domain has no `transform`, or a package
      // that lost the file, is one logged line and nothing else (§2.4).
      const bundled = bundledSkill()
      if ("failure" in bundled) {
        notifier.notify("warning", `skill.disabled ${bundled.failure}`)
      } else {
        const registration = yield* registerSkill(ctx.skill, bundled.skill)
        if (registration === undefined) {
          notifier.notify("warning", "skill.disabled the host's skill registry publishes no `transform`")
        } else {
          yield* Effect.addFinalizer(() => registration.dispose)
          // The seed's bridge note names this skill, so the sessions know it is servable
          // before the first turn renders one (§4.6).
          sessions.skillRegistered(bundled.skill.id)
          notifier.notify("info", `skill.registered ${bundled.skill.id}`)
        }
      }
      register(generation, sessions)
      // Registered before the sessions' own finalizer, so it runs after it: the notes a
      // teardown raises are counted before the one line that says how many were dropped, and
      // it runs even when that teardown throws.
      yield* Effect.addFinalizer(() => Effect.sync(() => log.dispose()))
      // Registered here, before anything else can fail: an activation that dies
      // during the rest of setup must not leave its runtime in the router.
      const discovery = new AbortController()
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          discovery.abort()
          // Before the runtime goes: a request that arrives between these two lines
          // must route nowhere rather than to a runtime that is being disposed.
          retire(generation, sessions)
          await sessions.dispose()
        }),
      )

      // A placeholder catalogue is never read from the cache and never written to it:
      // the cache belongs to a runtime that exists, and a failed resolution must not
      // overwrite what a working install discovered.
      const runtime = resolved.runtime
      const cached = runtime === undefined ? undefined : yield* Effect.promise(() => readCache(ctx, runtime))
      let catalog: CatalogModel[] = resolved.runtime === undefined ? placeholders(resolved) : [...(cached?.models ?? [])]
      // What the provider is known to serve: the last list a reload applied, or the one this
      // activation publishes. Kept apart from `catalog`, which a flight fills with the list it is
      // publishing, so an answer is measured against a list a user could select (§3.7).
      let serving: CatalogModel[] = [...catalog]
      // A reload the publish step still owes: a reload that failed after the write keeps the
      // discovered list in the closure, so the next discovery measures no change (§3.7).
      let reloadOwed = false
      // What this runtime accepts, as its own `initialize` reported it. A cache
      // written before the flag existed is text-only until discovery runs again.
      let image = cached?.image === true
      // Vibe's own catalogue, read once per activation and again once per discovery: the
      // file it parses is the one a refresh writes, so a publish reads what the last
      // discovery established instead of the same file again for every reload (§3.7).
      let limits = readLimits({ env })
      yield* ctx.provider.transform((editor) => {
        // models.dev's `mistral` prices are the only API rates a plugin can reach, so they are
        // read here, where the provider table is. A host with no Mistral provider prices nothing
        // and every session stays unmeasured instead of being guessed at.
        prices = readPrices({ models: editor.get(MISTRAL)?.models })
        publishProvider(editor, {
          catalog,
          image,
          aliases: limits,
          thinking: merged.settings,
          // `Notifier` drops a repeat of the same level and message, so a warning the
          // transform raises on every reload is said once per activation (§3.11).
          warn: (message) => notifier.notify("warning", message),
        })
      })

      // Vibe's commands, listed as `/vibe-<name>` beside OpenCode's own (docs/USAGE.md), and the
      // plugin's own refresh command: nothing is submitted for it, so it answers whichever
      // model the session is on — which is the case it exists for (§3.7).
      yield* registerCommands(
        ctx.command,
        {
          // SAFETY: the command submits the session id it was invoked with, unchanged; the
          // host brands that id itself, and nothing here invents one.
          prompt: (input) =>
            ctx.session.prompt(input as unknown as Parameters<typeof ctx.session.prompt>[0]).pipe(Effect.asVoid),
        },
        // Both members reach the refresh declared below, long after this body has finished.
        {
          run: () => refreshCatalogue(),
          raise: commandRaise(notifier),
        },
      )

      yield* ctx.aisdk.hook(
        "sdk",
        (event) => {
          if (event.package !== PACKAGE_NAME) return Effect.void
          event.sdk = { languageModel: (modelID: string) => new VibeLanguageModel(modelID) }
          return Effect.void
        },
        { providerID: PROVIDER_ID },
      )

      // The public handoff: the kind, the effective agent and this generation's id
      // travel as provider-scoped headers. The session id is core's own (§3.3).
      yield* ctx.session.hook("model.request", modelRequest(generation), { providerID: PROVIDER_ID })

      // The title bridge (§3.3): the hook sets `result`, so OpenCode skips the
      // title model call. It is provider-scoped, so a non-Vibe title model keeps
      // its own answer and Vibe client sessions never enter this path.
      yield* ctx.session.hook("title", titleRequest(sessions), { providerID: PROVIDER_ID })

      // Vibe's own runtime owns retries; replaying a whole turn here could repeat
      // an effect whose result never arrived (§3.5).
      yield* ctx.session.hook("retry", vetRetry(), { providerID: PROVIDER_ID })

      // OpenCode's compaction, answered by this plugin instead of by a model (§3.3).
      yield* ctx.session.hook("compaction", compactionAnswer(sessions, (level, message) => notifier.notify(level, message)), {
        providerID: PROVIDER_ID,
      })

      yield* Effect.forkScoped(
        ctx.event
          .subscribe({ types: ["session.deleted"] })
          .pipe(
            Stream.runForEach((event) =>
              Effect.promise(async () => {
                const data = (event as { data?: { sessionID?: string } }).data
                if (!data?.sessionID) return
                await sessions.stop(data.sessionID, "session deleted")
              }),
            ),
            Effect.catchCause(() => Effect.void),
          ),
      )

      // OpenCode's own branch events carry the boundary message id the provider
      // request cannot carry. The registry turns them into Vibe's native
      // `session/fork` / `rewind/to` when it can name the journal entry, and
      // leaves the lineage fallback in place when it cannot.
      yield* Effect.forkScoped(
        ctx.event
          .subscribe({
            types: [...BRANCH_EVENTS],
          })
          .pipe(
            Stream.runForEach((event) => Effect.promise(() => applyBranchEvent(sessions, event))),
            Effect.catchCause(() => Effect.void),
          ),
      )

      // With the bridge up, an ask for one of our bridged calls means one thing per
      // mode (ARCHITECTURE §4.6). In `"vibe"` mode a Vibe-hosted session has no
      // OpenCode UI, so the ask is rejected as soon as it is published and the park
      // fails with the diagnostic; in `"opencode"` mode it is left to OpenCode's own
      // dock, and the hybrid subscription below reads the answer. With the bridge off
      // — the option off, no runtime, or a listener that could not bind — nothing
      // subscribes and no ask is ever touched.
      if (hostBridge) {
        yield* Effect.forkScoped(
          ctx.event
            .subscribe({ types: ["permission.asked"] })
            .pipe(
              Stream.runForEach((event) =>
                Effect.promise(async () => {
                  // The request's own id and the tool call it belongs to: the plugin rejects
                  // exactly that request, and only when the call is a park it injected.
                  const data = (event as {
                    data?: {
                      id?: string
                      sessionID?: string
                      action?: string
                      resources?: ReadonlyArray<string>
                      source?: { id?: string }
                    }
                  }).data
                  if (data?.sessionID === undefined || data.action === undefined) return
                  await sessions.permissionAsked({
                    sessionID: data.sessionID,
                    action: data.action,
                    resources: data.resources,
                    requestID: data.id,
                    toolCallId: data.source?.id,
                  })
                }),
              ),
              Effect.catchCause(() => Effect.void),
            ),
        )
      }

      // The hybrid park (§4.6): OpenCode's own rules and dock answer every ask a bridged call
      // raises, and its own tool events carry what became of it. One subscription, because
      // the order matters — a `permission.replied` rejection is published before the
      // `session.tool.failed` that follows it, and that pair is what tells a decline from a
      // user stop without reading either message.
      if (hostBridge && toolMode === "opencode") {
        yield* Effect.forkScoped(
          ctx.event
            .subscribe({ types: ["permission.replied", "session.tool.called", "session.tool.success", "session.tool.failed"] })
            .pipe(
              Stream.runForEach((event) =>
                Effect.promise(async () => {
                  // SAFETY: the subscription names its four types, so the fields this reads
                  // are the ones each declares, and a missing one is skipped below. `content`
                  // is narrowed to an array first; `error` is trusted as the cast has it.
                  const data = (event as {
                    data?: {
                      id?: string
                      sessionID?: string
                      requestID?: string
                      reply?: string
                      content?: ReadonlyArray<EventPart>
                      metadata?: unknown
                      error?: { type?: string; message?: string }
                    }
                  }).data
                  if (data?.sessionID === undefined) return
                  // A handler that throws must not end the subscription: every call after it
                  // would settle nowhere, and nothing would say why.
                  try {
                    if (event.type === "permission.replied") {
                      if (data.requestID === undefined || data.reply === undefined) return
                      sessions.permissionReplied({
                        sessionID: data.sessionID,
                        requestID: data.requestID,
                        reply: data.reply,
                      })
                      return
                    }
                    if (data.id === undefined) return
                    if (event.type === "session.tool.called") {
                      sessions.toolCalled({ sessionID: data.sessionID, toolCallId: data.id })
                      return
                    }
                    sessions.toolSettled({
                      sessionID: data.sessionID,
                      toolCallId: data.id,
                      content: Array.isArray(data.content) ? data.content : undefined,
                      metadata: data.metadata,
                      error: data.error,
                    })
                  } catch (error) {
                    notifier.notify(
                      "error",
                      `vibe-agent: the ${event.type} event for the bridged call ` +
                        `${data.id ?? data.requestID ?? "unknown"} could not be handled ` +
                        `(${sanitize(error, 200)}), so its outcome may be lost.`,
                    )
                  }
                }),
              ),
              Effect.catchCause(() => Effect.void),
            ),
        )
      }

      // The `context` hook is not the bridge's: the request's message ids are what keep
      // a steer from cancelling the turn its own message starts, because the host
      // publishes an inbox event for every prompt and the inbox id is the message id
      // (§3.5). It is also the only place OpenCode's own message ids are visible, so
      // the branch registry reads the same snapshot for native fork/rewind. The wake
      // publication inside it stays the bridge's (§3.9): a subagent background
      // notification is enqueued on the bus before the request that carries it is
      // built, and the ids cannot travel in the prompt itself — core strips them — so
      // the request's message ids and the intersection of the pending set with them
      // ride the provider option the model reads back in `doStream`. With the bridge
      // off nothing is tracked and no option is written.
      yield* ctx.session.hook("context", contextHook(sessions, hostBridge), { providerID: PROVIDER_ID })
      // Every inbox event decides something for a running turn: an enqueue is a steer or a
      // wake, a delivery change can promote a queued message into a steer, and a
      // cancellation withdraws both a steer the turn recorded before Vibe started it and a
      // notification id no request carried yet (§3.5, §3.9).
      yield* Effect.forkScoped(
        ctx.event
          .subscribe({ types: INBOX_EVENTS })
          .pipe(
            Stream.runForEach((event) =>
              Effect.promise(async () => {
                const data = (event as { data?: unknown }).data
                if (data !== undefined) sessions.inboxEvent(event.type, data)
              }),
            ),
            Effect.catchCause(() => Effect.void),
          ),
      )

      // The pre-started spare (§3.1): one idle child warmed for this location's directory,
      // so a session's first turn is not the one that pays the runtime's boot. A session in
      // another directory, as a worktree session is, simply spawns its own.
      const warm = () => {
        if (prestart) sessions.warm(ctx.location.directory)
      }

      // A refresh that starts after teardown must not spawn a child, so the
      // controller is aborted by the finalizer above (which also joins it).
      const refresh = Effect.gen(function* () {
        // No runtime: the placeholder is not a discovery's business, and activation already
        // raised the sentence a trigger gets (§3.10).
        if (runtime === undefined) return { added: [], removed: [], failure: runtimePlaceholder(resolved.error) }
        // A failure publishes no provider and therefore no route, and nothing else reports it,
        // so this line is the only trace it leaves (§3.7). It is produced for every error, never
        // only for the shapes `discoveryFailureLine` names.
        const attempt = yield* Effect.promise(async () => {
          try {
            const found = await discover(
              discoveryInput({ binary: runtime.binary, args, containment, env, signal: discovery.signal }),
            )
            if (found.warning) notifier.notify("warning", `discovery.cleanup ${sanitize(found.warning)}`)
            if (found.restore) notifier.notify("warning", `discovery.restore ${sanitize(found.restore)}`)
            return { found, failure: undefined }
          } catch (error) {
            const failure = discoveryFailureLog(error, discovery.signal.aborted)
            if (failure !== undefined) notifier.notify("error", failure)
            return { found: undefined, failure }
          }
        })
        if (attempt.found === undefined) {
          // A refresh cut short by teardown reports nothing, so there is nothing to answer
          // with either.
          return attempt.failure === undefined
            ? { added: [], removed: [] }
            : { added: [], removed: [], failure: attempt.failure }
        }
        const discovered = attempt.found
        // Discovery can win its race with the abort. What follows would publish a catalogue
        // after the runtime was disposed, which is what the abort exists to prevent (§3.7).
        if (discovery.signal.aborted) return { added: [], removed: [] }
        const next = catalogueRefresh({ discovered, catalog, image, now: Date.now(), runtime })
        // The case that registers a provider with no model and, until now, said nothing:
        // a discovery that ran and named none. Activation cannot report it, because there
        // the same condition is "no cache yet", which is the ordinary first start.
        if (next === undefined) {
          const line = catalogEmptyLine()
          notifier.notify("error", line)
          return { added: [], removed: [], failure: line }
        }
        const moved = catalogueDiff(serving, next.row.models)
        // The transform publishes whatever these hold when `reload()` runs it, and the reload
        // below is that moment: the row has to be the activation's before the reload, not after
        // it, or a cold start publishes the empty list it started on (§3.7). `served` is what a
        // row that never reached storage is rolled back to.
        const served = { catalog, image, limits }
        catalog = [...next.row.models]
        image = next.row.image === true
        // The discovery has just written Vibe's own catalogue, so this read sees the aliases and
        // windows a model is published with. Before the reload, because the transform reads it.
        limits = readLimits({ env })
        // The row is written whether or not the catalogue moved: it is the cache's own lifetime
        // being renewed, and a discovery that found no change is still the evidence that the next
        // six hours need no Python cold start (§3.7).
        //
        // Persisting and reloading are what a successful discovery can still fail at, and an exit
        // keeps the reason (§3.7). The race the check above closed is open again by now: the read
        // and the build in between are not synchronous with this write.
        if (discovery.signal.aborted) return { added: [], removed: [] }
        // Which step of the publish a failure came from decides what the closure holds afterwards,
        // and the cause alone cannot say: the row's write is recorded here instead.
        let stored = false
        const published = yield* Effect.exit(
          Effect.gen(function* () {
            yield* ctx.storage.set(STORAGE_CATALOG, next.row as never)
            stored = true
            // The check above and this write are not synchronous either, so the abort is read
            // again before the reload: a provider republished after `retire` is what the abort
            // exists to prevent, while a row written after it is read by the next process and
            // never by a generation being disposed (§3.7).
            if (discovery.signal.aborted) return
            if (next.changed || reloadOwed) {
              // A reload the last flight owed happens here even though this discovery measured no
              // change: this is the one step that publishes that list (§3.7).
              yield* ctx.provider.reload()
              // The reload ran, so this activation serves the list the row names and owes nothing.
              serving = [...next.row.models]
              reloadOwed = false
            }
          }),
        )
        if (Exit.isFailure(published) && (Cause.hasFails(published.cause) || Cause.hasDies(published.cause))) {
          const line = catalogPublishLine(Cause.squash(published.cause))
          notifier.notify("error", line)
          // A row that never reached storage leaves a list this activation cannot serve, so the
          // list it served before goes back and the next flight measures the same change again
          // (§3.7). A reload that failed after the write keeps the discovered list: that is the
          // list the stored row names, so the reload is owed rather than lost — a host that threw
          // before applying the transform still serves the old list, and one that threw after it
          // gets one redundant reload whose answer names ids already selectable.
          if (!stored) {
            catalog = served.catalog
            image = served.image
            limits = served.limits
          } else {
            reloadOwed = true
          }
          return { added: [], removed: [], failure: line }
        }
        return moved
      })
      // One discovery at a time, whichever trigger asked (§3.7): activation, the background
      // tick, the command, and a missing-model error all reach it through here.
      const refreshCatalogue = singleFlight(() =>
        // A defect in the refresh is not a failed activation and not a subscription that stops
        // listening (§2.4), but it is still a failure and the flight is the only place that can
        // report it: nothing above it saw the cause (§3.7). Silent, the command would answer "no
        // change" for a catalogue that was never examined.
        Effect.runPromise(
          refresh.pipe(
            Effect.catchCause((cause) => {
              const line = discoveryFailureLog(Cause.squash(cause), discovery.signal.aborted)
              if (line === undefined) return Effect.succeed({ added: [], removed: [] })
              notifier.notify("error", line)
              return Effect.succeed({ added: [], removed: [], failure: line })
            }),
          ),
        ),
      )
      // Only a missing or stale cache is refreshed; a fresh one is served as is. The spare
      // starts after that fiber finishes rather than beside it: discovery boots a runtime of
      // its own, and two Python cold starts at once only make each other slower (§3.1).
      if (!cached || Date.now() - cached.fetched > CATALOG_TTL_MS) {
        yield* Effect.forkScoped(warmAfterRefresh(Effect.promise(() => refreshCatalogue()), warm))
      } else {
        warm()
      }
      // A host that lives for days would otherwise keep serving the catalogue it discovered on its
      // first second, and a model the runtime added meanwhile stays unreachable (§3.7). One
      // discovery per sleep, through the same flight, inside this scope: teardown interrupts the
      // sleep, and a discovery it started is closed by the abort above.
      if (runtime !== undefined) {
        yield* Effect.forkScoped(
          Effect.forever(
            Effect.gen(function* () {
              yield* Effect.sleep(CATALOG_TTL_MS)
              yield* Effect.promise(() => refreshCatalogue())
            }),
          ),
        )
      }
      // OpenCode refuses a request for a model its provider does not publish before this plugin
      // runs at all (`SessionRunnerModel.select`), so the failing request cannot be saved in
      // flight — but the resend can be. A session error naming a `vibe-agent` model is the
      // catalogue's one repair: refresh now, and the second send finds it.
      //
      // The handler starts or joins the flight and returns; it never waits for it. A handler that
      // waited would hold the subscription on the discovery it started (§3.7), and what ends a
      // flight after teardown is the abort the finalizer trips, not this fiber.
      yield* Effect.forkScoped(
        ctx.event
          .subscribe({ types: MISSING_MODEL_EVENTS })
          .pipe(
            Stream.runForEach((event) =>
              Effect.sync(() => {
                // SAFETY: the subscription names its two types, whose `data.error.message` is
                // the string the schema declares. Another process's payload is narrowed here
                // rather than trusted: one that is not a message is a no-op, not a
                // subscription that stops listening.
                const message = (event as { data?: { error?: { message?: unknown } } }).data?.error?.message
                if (!Schema.is(Schema.String)(message)) return
                if (!missingModel(message)) return
                void refreshCatalogue()
              }),
            ),
            Effect.catchCause(() => Effect.void),
          ),
      )

    }).pipe(Effect.orDie),
})

/**
 * The event every failed discovery reports, and what the empty-reason check measures
 * against. Bare, without the `[vibe-agent]` marker: `Notifier` composes that, so there is
 * exactly one place a line can lose it (§3.11).
 */
const FAILED = "discovery.failed "

/**
 * The arguments a catalogue refresh hands discovery (ARCHITECTURE §3.7).
 *
 * Every child this plugin starts is owned the way the operator chose, and discovery
 * is no exception: it spawns a runtime of its own on each refresh, so it takes the
 * same `containment` a session's child takes. Kept as one function so the choice has
 * a single place to be asserted, instead of a call site that silently drifts from the
 * session launcher.
 */
export function discoveryInput(input: {
  readonly binary: string
  readonly args: readonly string[] | undefined
  readonly containment: "job" | "taskkill"
  readonly env: NodeJS.ProcessEnv
  readonly signal: AbortSignal
}): DiscoverInput {
  return {
    binary: input.binary,
    ...(input.args ? { args: input.args } : {}),
    containment: input.containment,
    env: input.env,
    limits: readLimits({ env: input.env }),
    signal: input.signal,
  }
}

/**
 * What a refresh reports when discovery fails (ARCHITECTURE §3.7). A refresh aborted
 * by teardown is rejected with the same shape as a broken child — the finalizer aborts
 * the signal and discovery throws "stopped" — so a stopped discovery reports nothing:
 * an expected shutdown must never read as a failure in the host's log. Anything else
 * is reported with its cleanup cause, because a failed refresh publishes no provider
 * and therefore leaves no other trace.
 */
export function discoveryFailureLine(error: unknown, stopped: boolean): string | undefined {
  if (stopped) return undefined
  const reason = error instanceof Error ? error.message : String(error)
  const cause = (error as { cause?: { message?: string } }).cause?.message
  return `${FAILED}${sanitize(cause ? `${reason} <- ${cause}` : reason)}`
}

/**
 * The line a failed refresh logs (§3.7), and the only place that decides whether there
 * is one. A refresh aborted by teardown still reports nothing. Every other failure
 * reports exactly one line: `discoveryFailureLine` when it can read the cause, and
 * otherwise a bounded generic line carrying `sanitize(cause, 400)` — a null-prototype
 * rejection or a throwing `cause`/`toString` must never vanish into the silent catch
 * around the refresh. A reason that is empty or only whitespace counts as unreadable
 * too: `new Error("")` would otherwise log `discovery.failed ` and name nothing.
 */
export function discoveryFailureLog(cause: unknown, stopped: boolean): string | undefined {
  if (stopped) return undefined
  let line: string | undefined
  try {
    line = discoveryFailureLine(cause, stopped)
  } catch {
    // The cause has no readable message or nested `cause`; the fallback's `sanitize`
    // decides what is printable and never throws in turn.
    line = undefined
  }
  if (line !== undefined && line.slice(FAILED.length).trim().length > 0) return line
  return `${FAILED}${failureText(cause)}`
}

/**
 * The fallback reason, bounded and sanitised, and never empty: a failure whose shape has
 * nothing printable in it still reports that it happened.
 */
function failureText(cause: unknown): string {
  const text = sanitize(cause, 400).trim()
  return text.length === 0 ? "no reason reported" : text
}

/**
 * The line a refresh logs when discovery ran and named no model (§3.7). It is the case
 * that registers a provider with an empty model list and no route to any of them, and
 * the reason activation cannot report it: there the same condition is "no cache yet",
 * which every fresh start has for a second before the models arrive.
 */
export function catalogEmptyLine(): string {
  return "catalog.empty discovery returned no models; the provider keeps the model list it had"
}

/**
 * The line a refresh logs when a discovered catalogue could not be persisted or the
 * provider could not be reloaded (§3.7). Both steps sit inside the refresh's silent
 * catch, so without this line a catalogue that was found and then dropped leaves the
 * cache on the previous list with nothing in the host's log to say why.
 */
export function catalogPublishLine(cause: unknown): string {
  return `catalog.failed ${sanitize(cause, 400)}`
}

/**
 * Warms the spare once the refresh has finished, and only then (ARCHITECTURE §3.1).
 *
 * It is `andThen`, not a finalizer on the refresh: a scope's finalizers run in reverse
 * order, so the fork's interrupt arrives at teardown while the discovery child is still
 * being waited on. A finalizer would start a spare at that moment — beside the process it
 * exists not to compete with, and at shutdown, where nothing would adopt it.
 */
export function warmAfterRefresh(refresh: Effect.Effect<void>, warm: () => void): Effect.Effect<void> {
  return refresh.pipe(Effect.andThen(Effect.sync(warm)))
}

/**
 * At most one discovery at a time (ARCHITECTURE §3.7).
 *
 * Every trigger reaches the same refresh, and two that run at once boot two runtimes — two Python
 * cold starts that only make each other slower — and write the cache row twice. The second joins
 * the flight the first started, and the wait needs no bound of its own: discovery is what ends it,
 * and a teardown closes the child through the signal the discovery was started with.
 *
 * The flight is forgotten when it settles, so the trigger after one finished is a new discovery.
 */
export function singleFlight<T>(run: () => Promise<T>): () => Promise<T> {
  let flight: Promise<T> | undefined
  return () => {
    const running = flight
    if (running !== undefined) return running
    const started = run().finally(() => {
      flight = undefined
    })
    flight = started
    return started
  }
}

/** What one refresh established, and the row the cache keeps it in. */
export interface CatalogueRefresh {
  /** Exactly what `STORAGE_CATALOG` is written with, so the cache and what is served cannot disagree. */
  readonly row: CatalogCache
  /** Whether the provider must be reloaded; renewing the row alone publishes nothing new. */
  readonly changed: boolean
}

/**
 * The decision a finished refresh makes (ARCHITECTURE §3.7): write the row, and republish
 * only when the catalogue or what a prompt may carry moved.
 *
 * The row is written on every refresh that established a catalogue, including one that
 * found no change. `fetched` is the cache's lifetime, and a refresh that leaves it where it
 * was is a cache that expires after six hours and rediscovers the same runtime on every
 * activation after that — a Python cold start in front of the spare warm (§3.1). A refresh
 * that established no model writes nothing: the row would be served for six hours, and
 * publishing it would leave the provider with no model at all.
 *
 * The row also carries the runtime it came from. A `binary` the user repointed, or a
 * version that changed under the same path, is a different set of models and effort
 * levels, so its cache is not this activation's to serve.
 */
export function catalogueRefresh(input: {
  readonly discovered: Discovery
  readonly catalog: readonly CatalogModel[]
  readonly image: boolean
  readonly now: number
  readonly runtime: Runtime
}): CatalogueRefresh | undefined {
  if (input.discovered.models.length === 0) return undefined
  const changed =
    JSON.stringify([input.discovered.models, input.discovered.image]) !== JSON.stringify([input.catalog, input.image])
  const row = {
    models: input.discovered.models,
    image: input.discovered.image,
    fetched: input.now,
    v: CATALOG_VERSION,
    binary: input.runtime.binary,
  }
  const version = input.runtime.version
  return { row: version === undefined ? row : { ...row, version }, changed }
}

/**
 * The catalogue a stored row serves this runtime, or `undefined` when the row is not this
 * activation's to serve (ARCHITECTURE §3.7): another shape (a build that wrote no limits),
 * another binary, or another version of the same binary. Anything else is re-discovered,
 * because a cache is only worth its lifetime while it describes the runtime serving it —
 * and a runtime whose `--version` does not parse keeps its row, since nothing says the
 * install moved.
 */
export function catalogueFromCache(row: CatalogCache | undefined, runtime: Runtime): CatalogCache | undefined {
  // Every field is checked here before it is served: a row another build wrote, or a row
  // from another runtime, is re-discovered instead of trusted.
  if (!row || !Array.isArray(row.models) || row.v !== CATALOG_VERSION) return undefined
  if (row.binary !== runtime.binary || row.version !== runtime.version) return undefined
  return {
    models: row.models,
    fetched: typeof row.fetched === "number" ? row.fetched : 0,
    image: row.image === true,
    binary: row.binary,
    version: row.version,
  }
}

/**
 * The `model.request` handoff (ARCHITECTURE §3.3): the request kind, so a title,
 * compaction or generate request can be refused with a clear error, the effective
 * agent, which the permission relay asserts with, and the live generation, which is
 * what a cached language model routes by. Nothing else is carried and nothing is
 * stored: the session id is core's own header.
 */
export function modelRequest(generation: string): (event: ModelRequestEvent) => Effect.Effect<void> {
  return (event) =>
    Effect.sync(() => {
      event.headers[KIND_HEADER] = event.kind
      event.headers[AGENT_HEADER] = event.agent
      event.headers[ROUTE_HEADER] = generation
    })
}

/** The retry veto: a Vibe turn is never replayed by the host (ARCHITECTURE §3.5). */
export function vetRetry(): (event: { decision: { retry: boolean; delay?: number } }) => Effect.Effect<void> {
  return (event) =>
    Effect.sync(() => {
      event.decision = { retry: false }
    })
}

/** The `context` hook event, as far as this plugin reads it and writes its option. */
export interface ContextEvent {
  readonly sessionID: string
  readonly messages: ReadonlyArray<{ readonly id?: string; readonly role?: unknown; readonly content?: unknown }>
  readonly options: SessionRequestOptions
}

/**
 * The `context` hook's work (ARCHITECTURE §3.5, §3.9): records the request's message
 * ids for the steer guard, and with the host bridge on publishes this request's own
 * message ids and the wake ids among them as the provider option `doStream` reads
 * back. The option is written even when no wake is pending, because after a reload
 * the row that names a pending id is read only inside `turn()`; the message ids let
 * that turn commit only the ids this request carried.
 */
export function contextHook(
  sessions: Pick<Sessions, "observeContext" | "requestIds" | "wakeIdsFor">,
  hostBridge: boolean,
): (event: ContextEvent) => Effect.Effect<void> {
  return (event) =>
    Effect.sync(() => {
      sessions.observeContext(event.sessionID, event.messages)
      const ids = event.messages.map((message) => message.id).filter((id): id is string => id !== undefined)
      sessions.requestIds(event.sessionID, ids)
      if (!hostBridge) return
      const wakes = sessions.wakeIdsFor(event.sessionID, ids)
      event.options[WAKE_CHANNEL] = wakes.length > 0 ? { notifications: wakes, messages: ids } : { messages: ids }
    })
}

/**
 * The request a host compaction asks for, as the plugin reads and answers it: the messages
 * the summary would have been built from, and the result that skips the model request.
 */
export interface CompactionEvent {
  readonly sessionID: string
  readonly messages: ReadonlyArray<{ readonly id?: unknown; readonly role?: unknown; readonly content?: RequestContent }>
  result?: { readonly summary: string }
}

/** What the hook needs from the registry: the checkpoint it covers and Vibe's own compaction. */
export interface CompactionSessions {
  observeCompaction(sessionID: string, users: ReadonlyArray<RequestContent>, ids: ReadonlyArray<unknown>): void
  /**
   * Runs Vibe's `/compact` in the session this checkpoint describes (§3.3). It answers
   * with the summary the runtime returned, or the reason no summary may be used.
   */
  compact(sessionID: string, messages: ReadonlyArray<{ readonly role?: unknown; readonly content?: RequestContent }>, signal?: AbortSignal): Promise<CompactAttempt>
}

/** What a compaction says when the summary cannot be drawn from the request. */
const COMPACTION_FALLBACK =
  "Earlier conversation, summarized by Mistral Vibe before its own compaction. The summary's text could not be " +
  "read from this request."

/** The sentence a runtime that should have returned one, but did not, earns. */
export const COMPACTION_EMPTY_NOTICE =
  "compaction.fallback Vibe finished its compaction without a summary, so OpenCode stores the plugin's own summary. " +
  "The Vibe session was compacted; while that checkpoint is held, a later compaction is answered from its request."

/**
 * The `compaction` hook (ARCHITECTURE §3.3): OpenCode's own compaction is answered here
 * instead of reaching the provider, which has no summary to give. The hook asks Vibe to
 * compact its own session and uses the summary it returns; a live turn, a failed or empty
 * compaction, and an interrupted one are answered from the request the host would have
 * sent, deterministically and in memory. The session records what the checkpoint covered
 * so the turn after it continues the session it has instead of starting over (§3.4).
 * Nothing is stored: the checkpoint is the host's own.
 */
export function compactionAnswer(
  sessions: CompactionSessions,
  notify?: (level: "warning" | "error", message: string) => void,
): (event: CompactionEvent) => Effect.Effect<void> {
  return (event) =>
    Effect.promise(async (signal) => {
      const users: RequestContent[] = []
      for (const message of event.messages) {
        if (message.role !== "user" || message.content === undefined) continue
        users.push(message.content)
      }
      const ids = event.messages.map((message) => message.id)
      sessions.observeCompaction(event.sessionID, users, ids)
      try {
        const attempt = await sessions.compact(event.sessionID, event.messages, signal)
        // An interrupted hook answers with the deterministic summary: the compaction it
        // asked for was cancelled, so there is no Vibe text to store.
        if (attempt.reason === "interrupted") {
          event.result = { summary: compactSummary(event.messages) }
          return
        }
        const summary = attempt.summary?.trim()
        if (summary !== undefined && summary.length > 0) {
          event.result = { summary }
          return
        }
        if (attempt.reason === "missing-summary") notify?.("warning", COMPACTION_EMPTY_NOTICE)
        event.result = { summary: compactSummary(event.messages) }
      } catch {
        // A request this render cannot read is still answered: failing here fails the user's
        // turn, and the checkpoint is the host's to write with whatever it can say.
        event.result = { summary: COMPACTION_FALLBACK }
      }
    })
}

/** The host events native fork/rewind reads. */
export const BRANCH_EVENTS = [
  "session.forked",
  "session.revert.staged",
  "session.revert.cleared",
  "session.revert.committed",
] as const

/**
 * The session errors that carry a request's own failure (ARCHITECTURE §3.7): a step that failed,
 * and an execution that failed before a step existed. Both name an `error.message`, identically
 * on OpenCode 2.4.2 and 2.6.0. A model the provider does not publish is refused before this
 * plugin is called, so one of these two is the only place it hears about it.
 */
export const MISSING_MODEL_EVENTS = ["session.step.failed", "session.execution.failed"] as const

/**
 * Whether an OpenCode error says it does not have the `vibe-agent` model it names.
 *
 * `SessionRunnerModel.select` raises `Model unavailable: <provider>/<id>`; the deprecation
 * variants append a sentence after the id and name another provider, so the prefix alone decides.
 * Any other failure — a provider the user configured, a rate limit — is not this plugin's to
 * repair.
 */
export function missingModel(message: string): boolean {
  const prefix = `Model unavailable: ${PROVIDER_ID}/`
  return message.startsWith(prefix) && message.length > prefix.length
}

/** The registry surface one branch event reaches; a test drives it without a child. */
export interface BranchSessions {
  forked(input: { readonly sessionID: string; readonly parentID: string; readonly boundary: ForkBoundary }): Promise<void>
  revertStaged(input: { readonly sessionID: string; readonly to: string }): void
  revertCleared(sessionID: string): void
  reverted(input: { readonly sessionID: string; readonly to: string }): Promise<void>
}

/**
 * Hands one host event to the registry: the decode above decides what it is, and this is
 * the only place an event turns into a call. A fork and a committed revert are awaited,
 * because the registry serialises them against the session; a revert that finds the
 * session busy resolves once it is queued. The two staged bookkeeping calls are
 * synchronous.
 */
export async function applyBranchEvent(sessions: BranchSessions, event: HostEvent): Promise<void> {
  const action = branchEvent(event)
  if (action === undefined) return
  switch (action.kind) {
    case "fork":
      await sessions.forked(action)
      return
    case "revert-staged":
      sessions.revertStaged(action)
      return
    case "revert-cleared":
      sessions.revertCleared(action.sessionID)
      return
    case "revert-committed":
      await sessions.reverted(action)
  }
}

/** What one branch event asks the session registry to do. */
export type BranchAction =
  | {
      readonly kind: "fork"
      readonly sessionID: string
      readonly parentID: string
      readonly boundary: ForkBoundary
    }
  | { readonly kind: "revert-staged"; readonly sessionID: string; readonly to: string }
  | { readonly kind: "revert-cleared"; readonly sessionID: string }
  | { readonly kind: "revert-committed"; readonly sessionID: string; readonly to: string }

/** The envelope a host event arrives in: a type, and a payload nothing has parsed yet. */
export interface HostEvent {
  readonly type?: string
  readonly data?: unknown
}

/** Where OpenCode cut a fork, as the event spells it. */
const FORK_BOUNDARY_EVENT = Schema.Struct({
  type: Schema.Literals(["before", "through"]),
  messageID: Schema.String,
})

/**
 * The payload the four branch events carry, decoded rather than probed. Each kind reads
 * the fields it needs: a fork names its parent and boundary, a staged revert its
 * `revert.messageID`, a committed one its `to`, and a cleared one nothing.
 */
const BRANCH_EVENT_DATA = Schema.Struct({
  sessionID: Schema.String,
  parentID: Schema.optional(Schema.String),
  boundary: Schema.optional(FORK_BOUNDARY_EVENT),
  to: Schema.optional(Schema.String),
  revert: Schema.optional(Schema.Struct({ messageID: Schema.String })),
})

/**
 * Decodes one host branch event. OpenCode's payload is the only place the boundary
 * message id exists — the provider request carries text, not ids — so the payload is
 * decoded here, and an event of another shape is ignored rather than allowed to guess a
 * boundary (§3.4).
 */
export function branchEvent(event: HostEvent | undefined): BranchAction | undefined {
  const candidate = event?.data
  if (!Schema.is(BRANCH_EVENT_DATA)(candidate)) return undefined
  const data: Schema.Schema.Type<typeof BRANCH_EVENT_DATA> = candidate
  switch (event?.type) {
    case "session.forked": {
      const { parentID, boundary } = data
      if (parentID === undefined || boundary === undefined) return undefined
      return { kind: "fork", sessionID: data.sessionID, parentID, boundary }
    }
    case "session.revert.staged": {
      const to = data.revert?.messageID
      return to === undefined ? undefined : { kind: "revert-staged", sessionID: data.sessionID, to }
    }
    case "session.revert.cleared":
      return { kind: "revert-cleared", sessionID: data.sessionID }
    case "session.revert.committed": {
      const to = data.to
      return to === undefined ? undefined : { kind: "revert-committed", sessionID: data.sessionID, to }
    }
    default:
      return undefined
  }
}

/** What the host hands a command when it runs: the arguments typed after it, and how to deliver it. */
export interface CommandInvocation {
  readonly sessionID: string
  readonly prompt: { readonly text: string }
  readonly delivery: unknown
}

/** One command as the host's editor takes it: the name it is listed under, its line, and what it does. */
export interface CommandEntry {
  readonly name: string
  readonly description?: string
  readonly execute: (input: CommandInvocation) => Effect.Effect<void, unknown>
}

/** What the editor offered to the callback holds; only `add` is called. */
export interface CommandDraft {
  add(entry: CommandEntry): void
}

/** A registration the plugin never disposes separately: the host's own reload drops it. */
export interface CommandRegistration {
  readonly dispose: Effect.Effect<void>
}

/**
 * The part of the host's command domain this plugin depends on. Structural on purpose,
 * the way `SkillDomain` is: the host's editor carries methods this plugin never calls.
 */
export interface CommandDomain {
  readonly transform: (callback: (draft: CommandDraft) => void) => Effect.Effect<CommandRegistration, never, Scope.Scope>
}

/** What a command submits with: the session it ran in, the command text, and the caller's delivery. */
export interface CommandSubmission {
  readonly sessionID: string
  readonly text: string
  readonly delivery: unknown
}

/** The session prompt a command submits through. */
export interface CommandSubmitter {
  prompt(input: CommandSubmission): Effect.Effect<unknown, unknown>
}

/** What one discovery changed about the model ids this provider publishes (ARCHITECTURE §3.7). */
export interface CatalogueDiff {
  readonly added: readonly string[]
  readonly removed: readonly string[]
  /** The line the refresh raised, when discovery failed or its catalogue could not be published. */
  readonly failure?: string
}

/**
 * The ids one discovery moved, compared with what the provider was serving.
 *
 * Ids, not entries: a level set or a window that changed is published by the reload, but a model
 * a user can select only arrived or left with its id. Order is the catalogue's, so the line a
 * user reads lists the ids in the order the runtime advertised them.
 */
export function catalogueDiff(before: readonly CatalogModel[], after: readonly CatalogModel[]): CatalogueDiff {
  const served = new Set(before.map((model) => model.id))
  const discovered = new Set(after.map((model) => model.id))
  const added: string[] = []
  for (const model of after) if (!served.has(model.id)) added.push(model.id)
  const removed: string[] = []
  for (const model of before) if (!discovered.has(model.id)) removed.push(model.id)
  return { added, removed }
}

/** What a command answers with: one sentence, at the level it is raised (§3.11). */
export interface CommandNotice {
  readonly level: NoticeLevel
  readonly message: string
}

/**
 * What a refresh reports, at the level it reports it (ARCHITECTURE §3.7, §3.11).
 *
 * A failure keeps the sentence the refresh already raised, unchanged: that is the line the host's
 * log holds, so the answer is the same notice rather than a second wording of one problem (§3.11).
 * The answer writes no line, so it carries no code of its own.
 *
 * shortcut: the surfaced set is warnings and errors, so a successful refresh is raised as a
 * warning; the toast is what a user who just ran the command is waiting for. Upgrade when the
 * notice contract carries a surfaced result of its own, which is a change to §3.10 and §3.11.
 */
export function catalogueNotice(diff: CatalogueDiff): CommandNotice {
  if (diff.failure !== undefined) return { level: "error", message: diff.failure }
  const moved: string[] = []
  if (diff.added.length > 0) moved.push(`models added: ${diff.added.join(", ")}`)
  if (diff.removed.length > 0) moved.push(`models removed: ${diff.removed.join(", ")}`)
  return { level: "warning", message: moved.length === 0 ? "no change" : moved.join("; ") }
}

/** What the catalogue command does for the plugin: run the refresh, then say what it found. */
export interface CommandRefresh {
  /** Runs a discovery now, joining the one already in flight (§3.7). */
  run(): Promise<CatalogueDiff>
  /** Raises the command's one line through the sender every notice goes through (§3.11), per run. */
  raise(notice: CommandNotice): void
}

/**
 * Raises one command answer through the sender every notice goes through (§3.11).
 *
 * A command answer is about the run that just happened, so it reports every time, and a failure
 * the flight already raised is still the command's own answer rather than the repeat §3.11 drops
 * (§3.7). It is shown rather than written, because it repeats no fact of its own: one failure
 * stays one log line however many runs report it.
 */
export function commandRaise(notifier: Pick<Notifier, "notify">): (notice: CommandNotice) => void {
  return (notice) => {
    notifier.notify(notice.level, notice.message, { line: false, again: true })
  }
}

/**
 * Vibe's own slash commands, as the commands OpenCode lists (docs/USAGE.md "Commands"):
 * each is registered as `vibe-<name>` and submits `/<name> <args>` into the session it
 * ran in. The delivery is the one OpenCode chose, unchanged: a steered command cancels
 * the running turn and a queued one waits, because that is the user's own choice.
 *
 * Vibe runs a command only when the prompt starts with `/name`
 * (`.upstream/mistral-vibe/vibe/acp/commands/controller.py:123-126`), so `followUp` sends a
 * lone command as the bare command line instead of the `<user>` block every other message
 * renders to. Two cases still do not arrive as commands: a command as a session's first
 * message, whose prompt carries the system seed in front of it, and one delivered together
 * with another message, which is wrapped again with it. Both are answered as chat.
 */
export function registerCommands(
  domain: CommandDomain,
  session: CommandSubmitter,
  refresh?: CommandRefresh,
): Effect.Effect<void, never, Scope.Scope> {
  return domain
    .transform((draft) => {
      // The plugin's own command: nothing is submitted, so it answers whichever model the
      // session is on — the one a request just failed for included (§3.7).
      if (refresh !== undefined) {
        draft.add({
          name: REFRESH_COMMAND.name,
          description: REFRESH_COMMAND.description,
          execute: () =>
            Effect.promise(async () => {
              refresh.raise(catalogueNotice(await refresh.run()))
            }),
        })
      }
      for (const command of VIBE_COMMANDS) {
        draft.add({
          name: `vibe-${command.name}`,
          description: command.description,
          execute: (input) =>
            session
              .prompt({
                // The typed text becomes the command; whatever else the invocation carries stays.
                ...input.prompt,
                sessionID: input.sessionID,
                text: commandText(command.name, input.prompt.text),
                delivery: input.delivery,
              })
              .pipe(Effect.asVoid),
        })
      }
    })
    .pipe(Effect.asVoid)
}

/**
 * The server part's end of §3.10: the log a surface replays and the event every notice
 * accepted afterwards is published on.
 *
 * The domain is a thunk, not a value, because the host may publish no `rpc` group at all —
 * an older build, or a stripped one. Reading `ctx.rpc.register` on such a host throws
 * before an Effect exists, which is why the registration is built inside `Effect.sync` and
 * run through `Effect.exit`: both that throw and a domain that refuses the definition are
 * a Cause, and a Cause is a `notices.unavailable` line, never a failed activation (§2.4).
 * The toasts are what is lost; the log line and this part's own `pending` are not.
 */
export function registerNotices(
  domain: () => Plugin.Context["rpc"] | undefined,
  notices: NoticeChannel,
  costs: CostChannel,
  readCost: (sessionID: string) => number | undefined,
  notifier: Notifier,
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    const registered = yield* Effect.exit(
      Effect.sync(() => {
        const rpc = domain()
        if (rpc === undefined) return Effect.succeed(undefined)
        return rpc.register(NOTICES_RPC, {
          pending: () => Effect.sync(() => notices.pending()),
          // The figure a surface starts after, and the sessions it never saw move.
          cost: (input: { readonly sessionID: string }) =>
            Effect.sync(() => {
              const usd = readCost(input.sessionID)
              return usd === undefined ? {} : { usd }
            }),
        })
      }).pipe(Effect.flatten),
    )
    if (Exit.isFailure(registered)) {
      notifier.notify("warning", `notices.unavailable ${sanitize(Cause.squash(registered.cause), 400)}`)
      return
    }
    const registration = registered.value
    if (registration === undefined) {
      notifier.notify("warning", "notices.unavailable this host publishes no rpc domain")
      return
    }
    const detach = notices.attach((entry) => {
      // A fire-and-forget publish: the notice was already logged, and an event nobody
      // received is not worth failing the code that raised a real problem.
      Effect.runFork(registration.events.emit(NOTICE_EVENT, entry))
    })
    // The same channel carries what a session spent (§3.6), on its own event so a surface that
    // only wants a figure never has to filter notices to find it.
    const detachCost = costs.attach((event) => {
      Effect.runFork(registration.events.emit(COST_EVENT, event))
    })
    yield* Effect.addFinalizer(() => Effect.sync(detach))
    yield* Effect.addFinalizer(() => Effect.sync(detachCost))
  })
}

/** The fields of the public `model.request` hook this plugin reads. */
export interface ModelRequestEvent {
  readonly sessionID: string
  readonly agent: string
  readonly kind: string
  readonly headers: Record<string, string>
}

/**
 * The session's own directory: the child's cwd and the resource base for every
 * relayed path (ARCHITECTURE §3.1). Anything else — no location, or not a string — is a
 * refusal, never a fallback to this process's cwd.
 */
export function sessionDirectory(session: unknown, sessionID: string): string {
  const location = (session as { readonly location?: { readonly directory?: unknown } } | undefined)?.location
  const directory = location?.directory
  if (typeof directory !== "string" || directory.length === 0) {
    throw new Error(`vibe-agent: the session ${sessionID} has no location directory, so the request is refused`)
  }
  return directory
}

/** The one provider whose models.dev catalogue supplies Vibe's output caps (§3.7). */
const MISTRAL = Provider.ID.make("mistral")

/**
 * The two members of the provider editor this plugin's transform uses, so a test can stand
 * one up without a host. `ProviderEditor` itself is not part of the public effect entry.
 */
export interface ProviderCatalog {
  get(providerID: string): { readonly models: ReadonlyMap<string, PublishedModel> } | undefined
  add(input: { info: Provider.Info; models: readonly Model.Info[] }): void
}

/**
 * What this plugin publishes for its provider, and the whole of its transform body.
 *
 * The output cap is read from OpenCode's own `mistral` catalogue here rather than stored
 * beside the catalogue: models.dev is another plugin's answer and can move without this one
 * re-discovering, so the transform asks it each time it publishes (ARCHITECTURE §3.7). The
 * same pass settles what `Default` selects for each model (§3.2).
 */
export function publishProvider(
  editor: ProviderCatalog,
  input: {
    readonly catalog: readonly CatalogModel[]
    readonly image: boolean
    /** Vibe's own catalogue, for the aliases another catalogue may know a model by. */
    readonly aliases: Pick<Limits, "aliases">
    /** The plugin's own file, for the level `Default` selects (§3.12). */
    readonly thinking?: Pick<PluginSettings, "thinking" | "thinkingByModel">
    /** Where a setting this catalogue cannot honour is reported; repeats are the caller's to drop. */
    readonly warn: (message: string) => void
  },
): void {
  const output = outputLimits(editor.get(MISTRAL)?.models, input.aliases)
  const level = defaultThinking(input.catalog, input.thinking ?? {}, input.warn)
  editor.add({
    info: {
      ...Provider.Info.empty(PROVIDER),
      name: PROVIDER_NAME,
      activation: "auto",
      package: PROVIDER_PACKAGE,
    } as unknown as Provider.Info,
    models: input.catalog.map((model) =>
      modelInfo(model, input.image, output(model.id), level(model.id)),
    ) as unknown as Model.Info[],
  })
}

/**
 * What OpenCode's `Default` variant selects for one model (ARCHITECTURE §3.2).
 *
 * Precedence is the per-model entry, then the file's global value, then nothing at all —
 * which is the model's own strongest advertised level, the behaviour without the setting.
 * `null` is a choice too: it publishes no level, so Vibe's own current one stands and this
 * plugin writes nothing (§3.2's `input.thinking === undefined` path).
 *
 * A level the model does not advertise is never published, because Vibe refuses a level its
 * selector does not hold: the strongest level is used instead and the setting is named once.
 * A per-model entry naming a model this catalogue does not hold can never apply, so it is
 * reported and skipped rather than left looking as if it did something.
 */
export function defaultThinking(
  catalog: readonly CatalogModel[],
  settings: Pick<PluginSettings, "thinking" | "thinkingByModel">,
  warn: (message: string) => void,
): (modelID: string) => string | null | undefined {
  const known = new Set(catalog.map((model) => model.id))
  const byModel = settings.thinkingByModel ?? {}
  for (const id of Object.keys(byModel)) {
    if (known.has(id)) continue
    warn(
      `thinking.unknown-model the setting names ${JSON.stringify(id)}, which this catalogue does not hold, ` +
        "so it is ignored",
    )
  }
  return (modelID) => {
    const perModel = byModel[modelID]
    const chosen = perModel === undefined ? settings.thinking : perModel
    if (chosen === undefined || chosen === null) return chosen
    const model = catalog.find((entry) => entry.id === modelID)
    if (model !== undefined && model.thinking.includes(chosen)) return chosen
    warn(
      `thinking.unsupported ${JSON.stringify(chosen)} is not a level ${JSON.stringify(modelID)} advertises, ` +
        "so its own strongest level is used",
    )
    return undefined
  }
}

/**
 * One model's published info. `thinking` is the level `Default` selects: absent is the
 * model's own strongest (§3.2), `null` publishes none at all, and a value is written as
 * given — `defaultThinking` is what decides it and what refuses a level the model lacks.
 */
export function modelInfo(
  model: CatalogModel,
  image = false,
  output?: number,
  thinking?: string | null,
): Model.Info {
  const defaults = Model.Info.default(PROVIDER, Model.ID.make(model.id))
  const effort = thinking === undefined ? strongest(model.thinking) : thinking
  return {
    ...defaults,
    name: model.name,
    // What a prompt may carry is never assumed, and never decided by one answer:
    // the runtime must advertise that it takes image blocks *and* the catalogue must
    // not say this model cannot, which `zai-glm-5-3` does while its runtime does
    // accept them (ARCHITECTURE §3.2). A catalogue silent about the model leaves the
    // runtime's answer standing, because inventing a restriction is as wrong as
    // inventing support. Its native tools are its own, not OpenCode's.
    capabilities: {
      ...defaults.capabilities,
      tools: true,
      input: image && model.vision !== false ? ["text", "image"] : ["text"],
      output: ["text"],
    },
    // ACP publishes no window, so this is either the catalogue's
    // `max_context_length` or OpenCode's own default when it establishes none.
    // `usage_update.size` is Vibe's compaction budget, never used here (§3.6).
    // Vibe publishes no output cap either, so this is the one OpenCode's own models.dev
    // catalogue states for the same model (`outputLimits`), and the host's default stands
    // where it states none: a zero would read as "no output at all".
    limit: { context: model.context ?? defaults.limit.context, output: output ?? defaults.limit.output },
    variants: model.thinking.map((level) => ({
      id: Model.VariantID.make(level),
      settings: { thinking: level },
    })),
    // The model's own settings are what OpenCode's `Default` variant resolves to
    // (it selects no variant), so the strongest advertised effort goes here unless the
    // operator's own file names a level or `null`: a model that advertises
    // `off`/`low`/`high`/`max` defaults to `max`, and one that stops at `high` defaults to
    // `high`. An explicit variant, an OMO agent's `variant` and the approval policy (§4.4)
    // all override it, because they are merged over these settings.
    settings: {
      mode: DEFAULT_APPROVAL_MODE,
      ...(effort === undefined || effort === null ? undefined : { thinking: effort }),
    },
  } as unknown as Model.Info
}

/**
 * The catalogue a resolution failure registers (D8): exactly one model, whose own name
 * carries the state so the picker says what happened before anything is selected. Its
 * answer comes from `PLACEHOLDER_TEXT` when a request reaches it, so no child, session
 * or discovery is involved — and `refresh` below returns immediately with no `binary`,
 * so nothing is discovered and no cache is written over the user's.
 */
export function placeholders(failure: RuntimeFailure): CatalogModel[] {
  const id = failure.reason === "missing" ? VIBE_NOT_INSTALLED : VIBE_OUTDATED
  const name =
    failure.reason === "missing"
      ? "Vibe not installed — select for the fix"
      : `Vibe ${failure.version ?? "below 3.2.2"} is too old — select for the fix`
  return [{ id, name, thinking: [] }]
}

async function readCache(ctx: Plugin.Context, runtime: Runtime): Promise<CatalogCache | undefined> {
  // SAFETY: storage answers the row this plugin wrote under STORAGE_CATALOG, and
  // `catalogueFromCache` checks every field it reads before any of it is served.
  const row = (await Effect.runPromise(ctx.storage.get(STORAGE_CATALOG))) as CatalogCache | undefined
  return catalogueFromCache(row, runtime)
}

/**
 * The two options a runtime resolution reads, as the host hands them over. Nothing about
 * them is assumed: each is checked where it is used.
 */
export interface RuntimeOptions {
  readonly binary?: unknown
  readonly args?: unknown
}

/**
 * A plugin option that cannot name a runtime, as the resolution failure it is
 * (ARCHITECTURE §3.1, docs/CONFIGURATION.md).
 *
 * `binary` is documented as the absolute path of the executable and `args` as a list of
 * extra arguments. A value of another type used to fall through to `VIBE_ACP_PATH` and
 * `PATH`, so the operator's own configuration was ignored and some other install ran, with
 * no sign of it in the log. The report uses the existing soft failure (§2.4, D8): one
 * placeholder model naming the fix, activation still succeeding, no child started.
 *
 * A value that is absent — or null, which a JSON configuration often uses for "no value" —
 * is not a mistake, and a path that is simply not usable is `locate`'s own failure, which
 * names the path it tried, the setting it came from, and the install command.
 */
export function optionFailure(options: RuntimeOptions): RuntimeFailure | undefined {
  const binary = options.binary
  if (binary !== undefined && binary !== null && stringOption(binary) === undefined) {
    return {
      reason: "missing",
      error:
        "vibe-agent: the plugin option `binary` is not a path, so no runtime is used. Set it to the absolute path " +
        "of the `vibe-acp` executable, or leave it unset so `VIBE_ACP_PATH` and `PATH` are searched, then restart " +
        "OpenCode. This plugin never downloads a runtime.",
    }
  }
  const args = options.args
  // What `argsOption` keeps is compared with what the option holds: a list that loses an
  // entry is a list this build cannot honour in full, so it is reported rather than narrowed.
  if (args !== undefined && args !== null && !(Array.isArray(args) && (argsOption(args)?.length ?? 0) === args.length)) {
    return {
      reason: "missing",
      error:
        "vibe-agent: the plugin option `args` is not an array of strings, so no runtime is used. Set it to the extra " +
        "arguments `vibe-acp` should start with, or leave it unset, then restart OpenCode.",
    }
  }
  return undefined
}

function stringOption(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function argsOption(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const args = value.filter((entry): entry is string => typeof entry === "string")
  return args.length > 0 ? args : undefined
}

/**
 * What activation does with a `hostTools` decision (ARCHITECTURE §4.6). A default-on
 * option must never fail activation for a user who has no JavaScript runtime: the
 * bridge is a capability, not a precondition, so a missing runtime is a logged
 * disable. An explicit `bridgeBinary` that is not an existing file still throws,
 * before this is called — that is a configuration error, not a missing dependency.
 *
 * The generation decides the endpoint name, which is random and carries no secret;
 * that name travels in the bridge's argv, so Vibe's descriptor cache — which keys on
 * argv and not on env values — always spawns a fresh process instead of attaching a
 * stale one to a new generation. The token that authenticates a session's pipe is
 * derived from that same generation inside `Bridge` and travels only in the entry's
 * environment, where it is not public.
 */
export function wireBridge(
  decision: HostToolsDecision,
  binary: string | undefined,
  script: string,
): { readonly bridge?: BridgeOptions; readonly disabled?: string } {
  if (decision.mode === "off") return {}
  if (binary === undefined) {
    return {
      disabled:
        "hostTools.disabled no JavaScript runtime for the private host bridge; " +
        "set the plugin option `bridgeBinary` to node, or put `node` on PATH",
    }
  }
  return { bridge: { binary, script } }
}

/**
 * Why `"opencode"` mode has no bridge to serve its tools, or `undefined` when it has one. Every
 * tool of that mode is a bridged one, so a bridge that is off is a session with no tools at all,
 * and the refusal sentence has to say which of the two configured it (§4.6, §3.12).
 */
export function bridgeUnavailable(
  decision: HostToolsDecision,
  wiring: ReturnType<typeof wireBridge>,
): string | undefined {
  if (decision.mode === "off") return 'the "hostTools" option turns the bridge off'
  if (wiring.bridge === undefined) {
    return "no JavaScript runtime was found to run it; set the plugin option `bridgeBinary`, or put `node` on PATH"
  }
  return undefined
}

/**
 * The warning an explicit `hostTools` list earns while nothing named the mode (§4.6): in
 * `"opencode"` mode that list is the session's whole tool set, so a list written to add one
 * tool to Vibe's own — what 0.4.x meant by it — silently takes every other one away.
 */
export function hostToolsNarrowing(
  decision: HostToolsDecision,
  mode: ToolMode,
  declared: boolean,
): string | undefined {
  if (declared || mode !== "opencode" || decision.mode !== "allow") return undefined
  return (
    'hostTools.narrowed an explicit "hostTools" list is now the whole tool set of the default "opencode" mode, ' +
    'so every tool it does not name cannot be called; set "toolMode": "vibe" to keep 0.4.x behaviour'
  )
}

/**
 * The `bridgeBinary` plugin option (ARCHITECTURE §4.6): absent means `node` on
 * `PATH`. An explicit value goes through the same `canonicalPath` check as
 * `binary` — a relative or nonexistent path fails this activation loudly, not a
 * spawn deep in a session. The running process's own executable is never a
 * candidate: in a packaged host it is the host binary and cannot run a script.
 */
export function bridgeBinaryOption(value: unknown, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const explicit = stringOption(value)
  if (explicit === undefined) return locateNode({ env })
  const resolved = canonicalPath(explicit)
  if (resolved === undefined) {
    throw new Error(
      `vibe-agent: the \`bridgeBinary\` plugin option ${JSON.stringify(explicit)} is not an absolute path to an ` +
        "existing file, so activation is refused; point it at a JavaScript runtime (for example node), or leave " +
        "it unset to use `node` on PATH",
    )
  }
  return resolved
}
