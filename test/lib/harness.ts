// The test harness: a scripted fake Vibe, a real contained child, and helpers to
// drive one turn without OpenCode.
//
// Everything is deterministic: the fake agent answers from its script, the
// permission assertion is a fake Effect, and no model or network is involved.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type {
  LanguageModelV3CallOptions,
  LanguageModelV3FunctionTool,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider"
import { Effect } from "effect"
import {
  Sessions,
  type DirectorySource,
  type HistorySource,
  type RunInput,
  type SessionOptions,
  type SessionStore,
  type SyntheticMessage,
  type SyntheticSurface,
} from "../../src/acp/sessions.ts"
import type { Assert, AssertRequest } from "../../src/acp/permission.ts"
import type { FormBridge, FormSource } from "../../src/acp/forms.ts"
import { toolSpecs } from "../../src/model/language-model.ts"
import { make as converter, type TurnEvent } from "../../src/model/convert.ts"
import { toolEnv, type SessionKind } from "../../src/config.ts"
import type { SpawnSeam } from "../../src/runtime/process.ts"
import type { NoticeLevel } from "../../src/notices.ts"
import type { NoticeOptions } from "../../src/notify.ts"
import type { Clock, TimeoutKey } from "../../src/timeouts.ts"

export const AGENT = join(import.meta.dir, "..", "fake", "agent.ts")

/**
 * The tool set every test request carries unless it says otherwise. `subagent` is the
 * real OpenCode 2.4.x tool name for delegation, so this is the shape a live request has.
 */
export const PASSED_TOOLS: readonly LanguageModelV3FunctionTool[] = [
  {
    type: "function",
    name: "subagent",
    description: "Spawns an agent in a child session to work on the specified task.",
    inputSchema: { type: "object", properties: { agent: { type: "string" }, prompt: { type: "string" } } },
  },
]

/** The private bridge script the harness points `mcpServers` at. */
export const BRIDGE_SCRIPT = join(import.meta.dir, "..", "..", "src", "bridge.mjs")

export interface LogEntry {
  readonly t: number
  readonly ev: string
  readonly [key: string]: unknown
}

export class MemoryStorage implements SessionStore {
  readonly values = new Map<string, unknown>()
  /** Set to make every write fail, as a storage domain that rejects writes does. */
  failWrites = false
  /** Fail every write after this many succeeded, as a domain that dies mid-turn. */
  failWritesAfter?: number
  /** Set to make the invalidation of a write that failed fail as well. */
  failRemoves = false
  /** A gate a test holds to keep a write pending, as a slow storage domain does. */
  holdSet?: () => Promise<void>
  private writes = 0
  async get(key: string): Promise<unknown> {
    return this.values.get(key)
  }
  async set(key: string, value: unknown): Promise<void> {
    if (this.holdSet) await this.holdSet()
    if (this.failWrites || (this.failWritesAfter !== undefined && this.writes >= this.failWritesAfter)) {
      throw new Error("the storage domain is unavailable")
    }
    this.writes += 1
    this.values.set(key, value)
  }
  async remove(key: string): Promise<void> {
    if (this.failRemoves) throw new Error("the storage domain is unavailable")
    this.values.delete(key)
  }
}

/**
 * A Job Object stand-in with a chosen membership. `terminate` empties it, so a
 * teardown that follows a retirement still confirms.
 */
export function fakeJob(initial: number | undefined) {
  let state = initial
  return {
    get active() {
      return state
    },
    instance: {
      active: () => state,
      terminate: () => {
        state = 0
      },
      close: () => {
        state = 0
      },
    },
  }
}

/** A fixture pid is alive when `kill(pid, 0)` says so. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as { code?: string }).code === "EPERM"
  }
}

/** What one assertion saw, so a test can inspect the exact host request. */
export interface Assertion {
  readonly input: AssertRequest
}

/** An assertion that allows, denies (typed failure) or is a plain rejection. */
export function allowing(seen: Assertion[] = []): Assert {
  return (input) =>
    Effect.sync(() => {
      seen.push({ input })
    })
}

/** An assertion that is registered as asked and then never answers. */
export function asking(seen: Assertion[] = []): Assert {
  return (input) =>
    Effect.suspend(() => {
      seen.push({ input })
      return Effect.never
    })
}

export const denying: Assert = () => Effect.fail(new Error("denied by a rule"))
export const rejecting: Assert = () => Effect.die(new Error("the user rejected the request"))

/**
 * The harnesses this file created and that nobody has disposed yet.
 *
 * A case that throws before its own `h.dispose()` — an assertion on a turn that never
 * settled, a `waitFor` that timed out, a fixture that answered unexpectedly — leaves its
 * children owned by the process registry, and every later `running()` assertion in the file
 * then fails on a child that case leaked: one honest failure becomes all of them. The
 * `afterEach` in `./harness-net.ts` ends whatever is still here, so the leak stays that
 * case's failure.
 *
 * It cannot hide a product leak: it calls the same `Sessions.dispose()` the case would have,
 * and it runs after the case has finished, so a case that asserts `running()` still sees the
 * children it created.
 */
const undisposed = new Set<() => Promise<void>>()

/**
 * Ends what a failed case left running. Registered as a preload hook rather than from this
 * module, because Bun attaches a hook to the file that first imports the module that
 * registers it, and the files that need this are all twenty-odd of them.
 */
export async function disposeAbandoned(): Promise<void> {
  const pending = [...undisposed]
  undisposed.clear()
  // Settled either way: the failure that left these behind is the one worth reading, and a
  // teardown that cannot be confirmed is already reported by the case's own assertions.
  await Promise.allSettled(pending.map((dispose) => dispose()))
}

export interface HarnessOptions {
  /** The step limits in milliseconds; a step left out has none. */
  readonly timeouts?: Partial<Record<TimeoutKey, number>>
  /** The limit of each request as it is asked, for a case one limit per step cannot express. */
  readonly limit?: (step: TimeoutKey) => number | undefined
  /** The clock the reply limit reads and ticks on; absent is the host's. */
  readonly clock?: Clock
  /** Told each log event as it is written, so a case can act at that moment. */
  readonly onNote?: (event: string) => void
  /** The assertion the session runs; defaults to allow. */
  readonly assert?: Assert
  readonly env?: NodeJS.ProcessEnv
  readonly cwd?: string
  readonly storage?: MemoryStorage
  /**
   * The fake runtime's state directory, when two registries have to share one Vibe: its
   * sessions, journals and gates. Absent gives each harness its own.
   */
  readonly state?: string
  /** A containment factory, for the teardown cases. */
  readonly contain?: SpawnSeam["contain"]
  /** The session directory OpenCode reports; defaults to the harness cwd. */
  readonly directory?: DirectorySource
  /** The visible history OpenCode reports; defaults to none, as a first turn's would be. */
  readonly history?: HistorySource
  /** How long a cancel gets before the tree is retired. */
  readonly cancelSettleMs?: number
  /** Whether the runtime can serve `/compact` with a summary; false is an unparsed version. */
  readonly compaction?: SessionOptions["compaction"]
  /**
   * The host tools to bridge: absent or `[]` attaches the bridge automatic (whatever the request
   * carried), a non-empty array is an allowlist, and `null` is the option that turns it off.
   */
  readonly hostTools?: readonly string[] | null
  /**
   * The cause activation would report for a bridge it cannot use, handed through as `Sessions`
   * receives it — the shape a session whose listener failed to bind has.
   */
  readonly bridgeUnavailable?: string
  /** The runtime that runs the bridge script; defaults to this process's own. */
  readonly bridgeBinary?: string
  /**
   * The script the bridge runs; defaults to the package's own. A case that needs a bridge which
   * binds and never answers points this at a file that is not there.
   */
  readonly bridgeScript?: string
  /** A fixed endpoint name, so a test can occupy the path first. Absent means random. */
  readonly bridgeName?: string
  /**
   * How long a turn waits for the bridge hello (ARCHITECTURE §4.6): a short value
   * keeps the cases that never hear one fast instead of paying the default ten seconds.
   */
  readonly bridgeHelloGraceMs?: number
  /** The host's synthetic inbox surface, for a park's late results (§4.6). */
  readonly synthetic?: SyntheticSurface
  /** How long a bridged call waits for its result before it is backgrounded (§4.6). */
  readonly backgroundAfterMs?: number
  /** How long an emitted host call waits for the host's first tool event (§4.6). */
  readonly toolEventWaitMs?: number
  /** How long a `parallel` reply waits for more results after the first (§4.6). */
  readonly parallelGraceMs?: number
  readonly shellForegroundMs?: number
  /**
   * OpenCode's form surface; absent leaves elicitation off and `question` bridged. A
   * bridge is wrapped into a source that answers with it; a source is used as given,
   * for the tests that care when it is asked.
   */
  readonly forms?: FormBridge | FormSource
  /** How long a question waits; tests set a short bound where they need one. */
  readonly elicitationTimeoutMs?: number
  /** What this part reports through `notify`, as the plugin's one sender would receive it. */
  readonly notify?: NotifySink
  /**
   * `allowPayg` from `vibe-agent.json` (ARCHITECTURE §5): `false` refuses a turn while the
   * account's allowance is spent. Absent follows the account, as an operator who never wrote
   * the key does.
   */
  readonly allowPayg?: boolean
  /** `paidUsageWarning` from `vibe-agent.json` (§5): `false` silences both paid-use notices. */
  readonly paidUsageWarning?: boolean
  /** How long an account read may take, for the hung-read cases. */
  readonly accountReadMs?: number
  /**
   * How long a session may sit idle before its child is retired (ARCHITECTURE §3.1), in
   * milliseconds as the setting resolves to. Absent or `0` never retires, so a case that
   * does not say otherwise keeps its child for the whole case.
   */
  readonly idleTimeoutMs?: number
  /** The host's title adoption callback, for the bridge's title path. */
  readonly onTitle?: SessionOptions["onTitle"]
  /**
   * The Mistral price list a runtime that reports no charge of its own is reconstructed from
   * (§3.6). Absent prices nothing, as a host with no `mistral` provider does.
   */
  readonly prices?: SessionOptions["prices"]
  /** Every total the plugin reports as a session's spend (§3.6), as the footer receives it. */
  readonly onCost?: SessionOptions["onCost"]
}

/** One refusal a session reported: the level, the sentence, and what it said besides them. */
interface Notified {
  readonly level: NoticeLevel
  readonly message: string
  readonly options?: NoticeOptions
}

/** The `notify` a session is handed: the plugin wires the notifier here (§3.11). */
type NotifySink = (level: NoticeLevel, message: string, options?: NoticeOptions) => void

export interface Harness {
  readonly dir: string
  readonly cwd: string
  readonly storage: MemoryStorage
  readonly sessions: Sessions
  readonly assertions: Assertion[]
  /** Session decisions, as the plugin's diagnostic sink would record them. */
  readonly events: Array<{ event: string; data?: Record<string, unknown> }>
  /** What a case's `notify` sink was handed, in order. Empty unless the case gave one. */
  readonly notified: Notified[]
  log(): LogEntry[]
  entries(event: string): LogEntry[]
  /** The ACP prompt text of every `session/prompt` the fake received. */
  prompts(): string[]
  /** The environment the child received, for the named variables only. */
  childEnv(): Record<string, string | null>
  /** Binds the bridge listener, when the harness has one, and reports a failed bind. */
  ready(): Promise<string | undefined>
  /** Opens a script `gate` step: the marker the fake holds on. */
  open(gate: string): void
  drive(options: DriveOptions): Promise<LanguageModelV3StreamPart[]>
  /** Runs one turn and returns the parts it emitted, even when the turn throws. */
  settle(options: DriveOptions): Promise<Settled>
  /** Runs one turn while exposing its parts as they arrive. */
  driveLive(options: DriveOptions): LiveTurn
  dispose(): Promise<void>
}

export interface DriveOptions {
  readonly prompt: LanguageModelV3Prompt
  readonly sessionID?: string
  readonly kind?: SessionKind
  readonly agent?: string
  readonly directory?: string
  readonly model?: string
  readonly thinking?: string
  readonly mode?: "ask" | "accept-edits" | "smart-approve" | "auto-approve"
  readonly signal?: AbortSignal
  /** The background-notification ids this request carries (§3.9). */
  readonly wakes?: readonly string[]
  /** The request's message ids, as the `context` hook publishes them. */
  readonly messageIds?: readonly string[]
  /** The tools the host passes this request, as OpenCode's `options.tools` does. */
  readonly tools?: LanguageModelV3CallOptions["tools"]
}

/** One turn driven live: its parts so far, and its settled result. */
export interface LiveTurn {
  readonly parts: LanguageModelV3StreamPart[]
  readonly done: Promise<Settled>
}

/**
 * A synthetic inbox surface a test controls, as `ctx.session.synthetic` would be: every
 * admitted item is recorded, so a case asserts the exact text and metadata that were posted.
 * `fail` makes the host refuse, which is the shape a session that is gone leaves behind.
 */
export class MemorySynthetic {
  readonly calls: SyntheticMessage[] = []
  fail?: string
  readonly synthetic: SyntheticSurface = async (message) => {
    if (this.fail !== undefined) throw new Error(this.fail)
    this.calls.push(message)
  }
}

export function harness(script: unknown, options: HarnessOptions = {}): Harness {
  const dir = mkdtempSync(join(tmpdir(), "vibe-adapter-"))
  const scriptPath = join(dir, "script.json")
  const logPath = join(dir, "fake.jsonl")
  const state = options.state ?? dir
  writeFileSync(scriptPath, JSON.stringify(script), "utf8")
  writeFileSync(logPath, "", "utf8")
  const cwd = options.cwd ?? join(dir, "cwd")
  mkdirSync(cwd, { recursive: true })
  const storage = options.storage ?? new MemoryStorage()
  const assertions: Assertion[] = []
  const events: Array<{ event: string; data?: Record<string, unknown> }> = []
  // Every refusal this part reports, in the shape the plugin's notifier is handed: the level,
  // the sentence a surface shows, and the line override when there is one.
  const notified: Notified[] = []
  // The user's own environment, plus a `MISTRAL_API_KEY` Vibe is handed as is, and the levers
  // activation adds, so a case can read what the child got (ARCHITECTURE §4.6). A case that passes `env` is read as written.
  const env: NodeJS.ProcessEnv =
    options.env ?? toolEnv({ ...process.env, MISTRAL_API_KEY: "synthetic-not-a-real-key" })
  const hostTools = options.hostTools === null ? undefined : (options.hostTools ?? [])
  const sessions = new Sessions({
    bridgeUnavailable: options.bridgeUnavailable,
    launcher: {
      binary: process.execPath,
      args: [AGENT, scriptPath, logPath, state],
      env,
      ...(options.contain === undefined ? {} : { seam: { contain: options.contain } }),
    },
    store: storage,
    limit: options.limit ?? ((step) => options.timeouts?.[step]),
    ...(options.clock === undefined ? undefined : { clock: options.clock }),
    onSlow: (slow) => events.push({ event: "step.slow", data: { ...slow } }),
    assert: options.assert ?? allowing(assertions),
    directory: options.directory ?? (async () => cwd),
    history: options.history ?? (async () => []),
    ...(options.onTitle === undefined ? undefined : { onTitle: options.onTitle }),
    ...(options.prices === undefined ? undefined : { prices: options.prices }),
    ...(options.onCost === undefined ? undefined : { onCost: options.onCost }),
    ...(options.cancelSettleMs === undefined ? undefined : { cancelSettleMs: options.cancelSettleMs }),
    ...(options.compaction === undefined ? undefined : { compaction: options.compaction }),
    ...(hostTools === undefined ? undefined : { hostTools }),
    ...(hostTools === undefined
      ? {}
      : {
          bridge: {
            binary: options.bridgeBinary ?? process.execPath,
            script: options.bridgeScript ?? BRIDGE_SCRIPT,
            ...(options.bridgeName === undefined ? undefined : { name: options.bridgeName }),
          },
        }),
    ...(options.synthetic === undefined ? undefined : { synthetic: options.synthetic }),
    ...(options.backgroundAfterMs === undefined ? undefined : { backgroundAfterMs: options.backgroundAfterMs }),
    // A turn driven here publishes no tool events unless its case does, so a step ends at its call
    // unless the case names a wait.
    toolEventWaitMs: options.toolEventWaitMs ?? 0,
    ...(options.parallelGraceMs === undefined ? undefined : { parallelGraceMs: options.parallelGraceMs }),
    ...(options.shellForegroundMs === undefined ? undefined : { shellForegroundMs: options.shellForegroundMs }),
    ...(options.bridgeHelloGraceMs === undefined ? undefined : { bridgeHelloGraceMs: options.bridgeHelloGraceMs }),
    ...(options.forms === undefined ? undefined : { forms: formSourceOf(options.forms) }),
    ...(options.elicitationTimeoutMs === undefined ? undefined : { elicitationTimeoutMs: options.elicitationTimeoutMs }),
    ...(options.allowPayg === undefined ? undefined : { allowPayg: options.allowPayg }),
    ...(options.paidUsageWarning === undefined ? undefined : { paidUsageWarning: options.paidUsageWarning }),
    ...(options.accountReadMs === undefined ? undefined : { accountReadMs: options.accountReadMs }),
    ...(options.idleTimeoutMs === undefined ? undefined : { idleTimeoutMs: options.idleTimeoutMs }),
    notify: (level, message, overrides) => {
      // One entry per refusal: the level and sentence a surface shows, and the line when it
      // differs. Built in one statement, because the record is read-only by design.
      notified.push(overrides === undefined ? { level, message } : { level, message, options: overrides })
      options.notify?.(level, message, overrides)
    },
    note: (event, data) => {
      events.push(data === undefined ? { event } : { event, data })
      options.onNote?.(event)
    },
  })

  // Activation binds the listener before any turn, so the harness does too. Kept, because a
  // failed bind is reported once.
  const listening = sessions.ready()

  const log = (): LogEntry[] =>
    readFileSync(logPath, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as LogEntry)

  // A host that is alive for the whole turn. The plugin's shutdown paths poll with
  // unref'd timers so a process exit is never delayed, and a test that outlives
  // every other handle would never see those polls advance: this is the handle.
  const host = setInterval(() => {}, 1_000)
  const dispose = async () => {
    await sessions.dispose()
    clearInterval(host)
  }
  // Held until the case disposes it, so a case that never gets that far is still ended.
  undisposed.add(dispose)

  return {
    dir,
    cwd,
    storage,
    sessions,
    assertions,
    events,
    notified,
    log,
    entries: (event) => log().filter((entry) => entry.ev === event),
    prompts: () =>
      log()
        .filter((entry) => entry.ev === "recv" && entry.method === "session/prompt")
        .map((entry) => promptText(entry.prompt)),
    childEnv: () => {
      const path = join(state, "child-env.json")
      return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, string | null>) : {}
    },
    ready: () => listening,
    open: (gate) => writeFileSync(join(state, gate), "open", "utf8"),
    drive: async (drive) => driveTurn(sessions, { ...drive, directory: drive.directory ?? cwd }),
    settle: (drive) => settleTurn(sessions, { ...drive, directory: drive.directory ?? cwd }),
    driveLive: (drive) => {
      const parts: LanguageModelV3StreamPart[] = []
      const done = settleTurn(sessions, { ...drive, directory: drive.directory ?? cwd }, parts)
      return { parts, done }
    },
    dispose: async () => {
      await dispose()
      // Only a teardown that finished releases it: one that threw leaves the entry for the
      // net to retry, which is the same answer a case that never reached this would get.
      undisposed.delete(dispose)
    },
  }
}

/** What one turn settled with: its stream parts and the error, if any. */
export interface Settled {
  readonly parts: LanguageModelV3StreamPart[]
  readonly error: unknown
}

/** Runs one turn and returns the stream parts the converter produced. */
export async function driveTurn(sessions: Sessions, options: DriveOptions): Promise<LanguageModelV3StreamPart[]> {
  const { parts, error } = await settleTurn(sessions, options)
  if (error !== undefined) throw error
  return parts
}

/** Runs one turn without throwing, so a failed turn's stream can be inspected. */
export async function settleTurn(
  sessions: Sessions,
  options: DriveOptions,
  sink?: LanguageModelV3StreamPart[],
): Promise<Settled> {
  const parts: LanguageModelV3StreamPart[] = sink ?? []
  const convert = converter()
  const input: RunInput = {
    sessionID: options.sessionID ?? "session-1",
    kind: options.kind ?? "primary",
    agent: options.agent ?? "build",
    model: options.model ?? "test-model",
    ...(options.thinking === undefined ? undefined : { thinking: options.thinking }),
    ...(options.mode === undefined ? undefined : { mode: options.mode }),
    prompt: options.prompt,
    tools: toolSpecs(options.tools ?? [...PASSED_TOOLS]),
    signal: options.signal ?? new AbortController().signal,
    ...(options.wakes === undefined ? undefined : { wakes: options.wakes }),
    ...(options.messageIds === undefined ? undefined : { messageIds: options.messageIds }),
    emit: (event: TurnEvent) => {
      for (const part of convert(event)) parts.push(part)
    },
  }
  let error: unknown
  try {
    await sessions.run(input)
  } catch (cause) {
    error = cause
  }
  return { parts, error }
}

/**
 * A prompt without the block that carries nothing but the session note (§3.2, §4.6), for cases
 * about which user messages were sent. A block with any forwarded instructions stays.
 */
export function withoutNote(prompt: string | undefined): string | undefined {
  return prompt?.replace(
    /<opencode-system>\n(?:This block replaces the earlier one sent in this session\.\n)?You are Mistral Vibe[^\n]*\n(?:(?!<\/opencode-system>)[^\n]*\n)*?(?:A program stops after 60 s:|[^\n]*so you have none here\.)[^\n]*\n<\/opencode-system>\n\n?/g,
    "",
  )
}

/** Every notice but the line each bridged session logs about its tools (§4.6). */
export function notices(h: Harness): Harness["notified"] {
  return h.notified.filter((entry) => !entry.message.startsWith("tools.bridged "))
}

function promptText(prompt: unknown): string {
  if (!Array.isArray(prompt)) return ""
  return prompt.map((block) => (block as { text?: string }).text ?? "").join("\n")
}

export function userPrompt(text: string): LanguageModelV3Prompt {
  return [{ role: "user", content: [{ type: "text", text }] }]
}

export function systemPrompt(system: string, text: string): LanguageModelV3Prompt {
  return [
    { role: "system", content: system },
    { role: "user", content: [{ type: "text", text }] },
  ]
}

/** A two-turn conversation, as OpenCode would send it on the second request. */
export function conversation(...texts: string[]): LanguageModelV3Prompt {
  return texts.map((text) => ({ role: "user" as const, content: [{ type: "text" as const, text }] }))
}

export function parts<T extends string>(list: readonly LanguageModelV3StreamPart[], type: T) {
  return list.filter((part) => part.type === type) as Array<Extract<LanguageModelV3StreamPart, { type: T }>>
}

export function text(list: readonly LanguageModelV3StreamPart[]): string {
  return parts(list, "text-delta")
    .map((part) => part.delta)
    .join("")
}

export function toolCalls(list: readonly LanguageModelV3StreamPart[]) {
  return parts(list, "tool-call")
}

export function toolResults(list: readonly LanguageModelV3StreamPart[]) {
  return parts(list, "tool-result")
}

export function finish(list: readonly LanguageModelV3StreamPart[]) {
  return parts(list, "finish")[0]
}

/** A script whose second turn stays open until it is cancelled, with one more turn after it. */
export const HELD_SECOND_TURN = {
  turns: [[{ text: "a" }], [{ text: "working" }, { afterMs: 60_000 }], [{ text: "b" }]],
  onCancel: "hang" as const,
}

/** Waits for a condition the fake's file log can prove, or fails the test. */
export async function waitFor<T>(probe: () => T | undefined, timeoutMs = 10_000): Promise<T> {
  const start = Date.now()
  for (;;) {
    const value = probe()
    if (value !== undefined) return value
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out")
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

/** The source a test's form surface is handed to the sessions through. */
function formSourceOf(forms: FormBridge | FormSource): FormSource {
  // A single bridge answers like `formSource` does: a surface that stopped working is
  // not handed out again, so the session that spawns after it keeps `question` bridged.
  // `usable` is what a bridge has and a source function does not.
  if ("usable" in forms) return async () => (forms.usable() ? { forms } : { disabled: "the form service is gone" })
  return forms
}
