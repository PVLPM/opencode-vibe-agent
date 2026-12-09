// Shared identifiers and constants (ARCHITECTURE §3.1, §3.3, §3.7, §4.4).
//
// The provider is registered under PROVIDER_ID, and each of its models is served
// by an installed `vibe-acp`; the package name only has to satisfy the `aisdk:`
// routing rule, it is never resolved from npm.

import { readFileSync } from "node:fs"

/**
 * The id this plugin declares, which is also the id of its GUI bundle (ARCHITECTURE §3.10).
 *
 * `opencode` is the host's own id namespace and a plugin may not take it, or nest under it:
 * the desktop app refuses an id equal to `opencode` or starting with `opencode.`
 * (`packages/plugin/src/gui/host.ts`, `pluginIdAvailable`, v2.4.3), and a refused id is a
 * GUI bundle that never runs — silently, because a server-reported plugin is optional. The
 * hyphen is the whole difference: `opencode-vibe-agent` is the package's own name, so one
 * identity names one thing, and the provider id stays a separate identity that a session's
 * persisted model selections already name.
 */
export const PLUGIN_ID = "opencode-vibe-agent"
export const PROVIDER_ID = "vibe-agent"
export const PROVIDER_NAME = "Vibe Agent"
export const PACKAGE_NAME = "opencode-vibe-agent"
/** `Provider.Info.package`; core strips the prefix before the `sdk` hook sees it. */
export const PROVIDER_PACKAGE = `aisdk:${PACKAGE_NAME}`

/**
 * The version this package ships as, read from its own manifest the way `bridge.mjs`
 * reads it for its `serverInfo`: a release bump is the only edit, so a version the
 * wire claims can never disagree with the package it came from.
 */
function manifestVersion(): string {
  try {
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
    return typeof manifest.version === "string" ? manifest.version : "0.0.0"
  } catch {
    return "0.0.0"
  }
}

/** Honest client identity: Vibe reports it upstream, so it is never spoofed. */
export const CLIENT_INFO = { name: PACKAGE_NAME, version: manifestVersion() } as const

/**
 * The two provider-scoped request headers this plugin adds (ARCHITECTURE §3.3). The
 * session id is set by core itself on every `model.request`
 * (`packages/core/src/session/model-request.ts:323`); `kind` is what the
 * `model.request` hook marks so a title, compaction or generate request can be
 * refused with a clear error, and `agent` is the effective OpenCode agent the
 * permission relay asserts with.
 */
export const KIND_HEADER = "x-opencode-vibe-agent-kind"
export const AGENT_HEADER = "x-opencode-vibe-agent-agent"
export const SESSION_HEADER = "x-opencode-session-id"

/**
 * The live plugin generation serving the request. The current generation's
 * `model.request` hook writes its id, so a cached language model — OpenCode keeps
 * one per location across a plugin reload — resolves the live runtime instead of
 * the disposed one it captured.
 */
export const ROUTE_HEADER = "x-opencode-vibe-agent-generation"

export type SessionKind = "primary" | "compaction" | "title" | "generate"

export function parseKind(value: string | undefined): SessionKind | undefined {
  switch (value) {
    case "primary":
    case "compaction":
    case "title":
    case "generate":
      return value
    default:
      return undefined
  }
}

/**
 * The OpenCode setting a non-primary request has to change (ARCHITECTURE §3.3).
 * Titles are normally answered by the plugin's provider-scoped title hook; a title
 * request that still reaches the provider names the fallback. Compaction is answered
 * by the plugin's own `compaction` hook and never reaches a model at all, and a
 * secondary Vibe session is still an agent session. The keys are OpenCode V2's own
 * agent selections (`packages/schema/src/config/agent.ts:12`): the legacy
 * `small_model` is migrated to `agents.title.model` only
 * (`core/src/config/normalize.ts:137-146`), and a compaction summary runs on the
 * `compaction` agent's model (`core/src/session/compaction.ts:283-292`).
 */
export const UTILITY_SETTING: Readonly<Record<Exclude<SessionKind, "primary">, string>> = {
  title: "`agents.title.model` to a non-Vibe model (the fallback when the title bridge does not answer)",
  compaction: "`agents.compaction.model` to a non-Vibe model",
  generate: "the model of the caller",
}

/**
 * The two utility agents whose model activation checks against this provider (ARCHITECTURE
 * §3.3). Both are OpenCode's own agents, named by the settings above; `generate` is absent
 * because its "setting" is the caller's own model, which is the working path, and a primary
 * session is what this provider serves.
 */
export const UTILITY_AGENTS: ReadonlyArray<"title" | "compaction"> = ["title", "compaction"]

/**
 * What activation says when one of the two utility agents' model points at this provider
 * (ARCHITECTURE §3.3). The runtime refusal in `Sessions.run` is the safety net a request
 * that reaches the provider raises; this sentence is the same warning before the first
 * turn, naming the same setting, so a misconfigured install does not look healthy until a
 * title or compaction request fails behind the conversation.
 */
export function utilityMisconfigured(kind: "title" | "compaction"): string {
  return (
    `vibe-agent: OpenCode's \`${kind}\` agent is set to a Vibe model, so a ${kind} request that reaches this ` +
    `provider is refused. Point ${UTILITY_SETTING[kind]}, before the first turn; the runtime refusal names ` +
    "the same setting when a request still gets that far."
  )
}

/**
 * Vibe's approval policies as ACP session modes (`.upstream/mistral-vibe/vibe/core/agents/models.py:21-25`),
 * exposed as the per-model `mode` option (ARCHITECTURE §4.4). `ask` is this plugin's
 * default, not Vibe's.
 */
export const APPROVAL_MODES = ["ask", "accept-edits", "smart-approve", "auto-approve"] as const
export type ApprovalMode = (typeof APPROVAL_MODES)[number]
export const DEFAULT_APPROVAL_MODE: ApprovalMode = "ask"

export function parseMode(value: unknown): ApprovalMode {
  return APPROVAL_MODES.find((mode) => mode === value) ?? DEFAULT_APPROVAL_MODE
}

/**
 * The Vibe commands OpenCode lacks, registered as OpenCode commands named
 * `vibe-<name>` (`.upstream/mistral-vibe/vibe/acp/commands/registry.py:52-115`). The
 * rest are left out on purpose: `/compact` already compacts a session on this provider
 * and a second compact command confuses people, `/help` mostly lists Vibe's terminal
 * shortcuts, which do not apply here, and `/retry` would make OpenCode record a second
 * answer. The prefix keeps these apart from OpenCode's commands, which take the plain
 * names. The descriptions are Vibe's, shortened to the one line a command picker shows.
 */
export const VIBE_COMMANDS: ReadonlyArray<{ name: string; description: string }> = [
  { name: "usage", description: "Show Vibe plan usage and when it resets" },
  { name: "mcp", description: "Show MCP OAuth status, log in to a server, or log one out" },
  { name: "reload", description: "Reload Vibe's configuration, agent instructions and skills from disk" },
  { name: "log", description: "Show the path to the current session's log directory" },
]

/**
 * What a registered command submits: `/<name>`, then the arguments typed after it when
 * there are any. Vibe reads a command out of a prompt only when the prompt opens with
 * `/name`, arguments following
 * (`.upstream/mistral-vibe/vibe/acp/commands/controller.py:123-126`), and this text is
 * what a lone command's prompt is: `followUp` sends it unwrapped, so the prompt opens
 * with it (`prompt.ts`).
 */
export function commandText(name: string, args: string): string {
  const trimmed = args.trim()
  return trimmed.length === 0 ? `/${name}` : `/${name} ${trimmed}`
}

/**
 * The prompt that compacts Vibe's own session: the one command this plugin sends without the
 * user typing it, so OpenCode's compaction reaches the session it mirrors (ARCHITECTURE §3.3).
 * `followUp` never produces it — a lone `/compact` message stays chat text — because OpenCode
 * runs its own compaction and a second command would compact twice.
 */
export const COMPACT_COMMAND = "/compact"

/** Storage keys. `PluginHost.storage` namespaces them per plugin. */
export const STORAGE_CATALOG = "models"
/** `opencodeSessionId → { vibeSessionId, seen }` (ARCHITECTURE §3.1). */
export const STORAGE_SESSION = "session/"

/**
 * OpenCode tools whose capability Vibe already covers with its own built-ins, so
 * bridging them would only give the model two ways to do one thing: `bash` and `shell`
 * (Vibe's shell tools — OpenCode 2.4.3 names its shell tool `shell`, and `bash` stays
 * for older hosts), `read`/`write`/`edit` and `patch`/`multiedit`/`apply_patch`
 * (`read_file`, `write_file`, `edit`), `grep`/`glob`/`list` (`grep` and the shell —
 * Vibe has no separate glob or list tool), `webfetch`/`websearch` (`web_fetch`,
 * `web_search`). Closed on purpose: this is the one list that decides what can never
 * be advertised, and OpenCode's `task` is in it because delegation is exposed as the
 * bridged `subagent` instead. `todowrite`, `question` and `skill` are deliberately
 * absent although Vibe has `todo`, `ask_user_question` and `skill`: OpenCode's
 * versions render in OpenCode's UI and read OpenCode's skill folders, so they are
 * advertised and the model is steered toward them. OpenCode's `execute` (Code Mode,
 * which runs JavaScript against a tool catalog) is absent too: Vibe has nothing like it.
 */
export const NATIVE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "bash",
  "shell",
  "read",
  "write",
  "edit",
  "patch",
  "multiedit",
  "apply_patch",
  "grep",
  "glob",
  "list",
  "webfetch",
  "websearch",
  "task",
])

/**
 * The leading sentence prefixed to the advertised description of a host tool, so the model
 * reads it before the host's own words, for either of two reasons: a capability Vibe also
 * has natively, where the host's version is the one to pick — OpenCode's `todowrite`,
 * `question` and `skill` render in the user's interface and read OpenCode's own skill
 * folders, while Vibe's `todo`, `ask_user_question` and `skill` act on none of that — or,
 * for `subagent`, a background child whose result the model cannot see inside its own turn:
 * OpenCode runs the child in the background and its result arrives as a new message only
 * after the turn ends, so the model must not wait or poll for it (live, it parked on its
 * native `self.wait` for up to 5 minutes).
 *
 * `subagent` keeps one decision path: pass a model the user names exactly and call at once,
 * and look an id up only in the failure that says it is unavailable. Live, "when an id is
 * unclear ... look it up" sent a parent hunting for a `models` tool although every id it
 * needed was in the prompt. `models` is a CodeMode tool (`tool/plugin/opencode.ts:234`),
 * reachable only as `tools.opencode.models` inside `execute`; an unknown id fails with
 * `Model "<provider>/<id>" is not available.` (`tool/plugin/subagent.ts:88`).
 *
 * Closed on purpose — a name absent here is advertised with the host's description
 * untouched.
 */
export const TOOL_STEERS: Readonly<Record<string, string>> = {
  todowrite: "Use this instead of your built-in `todo` tool: it is shown in the user's OpenCode interface.",
  question:
    "Use this instead of your built-in `ask_user_question` tool: it is shown in the user's OpenCode interface.",
  skill:
    "Use this instead of your built-in `skill` tool: it reads OpenCode's own registry, including every skill listed " +
    "in these instructions, so a skill your own list does not carry still loads here.",
  subagent:
    "The child runs in the background and its result arrives as a new message only after this turn ends. " +
    "Do not wait or poll for it, including with your own wait tool: finish your remaining steps and end the turn. " +
    "Put a model the user names in `model` exactly as written (`provider/model` or `provider/model#variant`) and " +
    "call at once; leave `model` out when the user names none. A wrong id fails with " +
    '`Model "<provider>/<id>" is not available.` and starts nothing; only then look the id up inside `execute` ' +
    "with `await tools.opencode.models({ provider, query })`. `agent` takes a subagent, such as OpenCode's " +
    "built-in `general` or `explore`; a primary agent fails.",
}

/**
 * What a `hostTools` option means (ARCHITECTURE §4.6): absent is the default, which
 * is on; `null` and `[]` are the explicit off switch; an array is an allowlist. A
 * name that Vibe already has natively can never be bridged, so naming one is a
 * configuration error and fails activation — a narrowing typo cannot be detected any
 * more now that the tool set comes from the host, and that is documented.
 */
export type HostToolsDecision =
  | { readonly mode: "default" }
  | { readonly mode: "off" }
  | { readonly mode: "allow"; readonly tools: readonly string[] }

export function decideHostTools(value: unknown): HostToolsDecision {
  if (value === undefined) return { mode: "default" }
  if (value === null) return { mode: "off" }
  if (!Array.isArray(value)) {
    throw new Error("vibe-agent: the `hostTools` plugin option must be an array of host tool names")
  }
  const tools: string[] = []
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length === 0) {
      throw new Error(`vibe-agent: every entry of \`hostTools\` must be a non-empty string, got ${JSON.stringify(entry)}`)
    }
    if (!tools.includes(entry)) tools.push(entry)
  }
  if (tools.length === 0) return { mode: "off" }
  const native = tools.filter((tool) => NATIVE_TOOL_NAMES.has(tool))
  if (native.length > 0) {
    throw new Error(
      `vibe-agent: ${native.map((tool) => JSON.stringify(tool)).join(", ")} in \`hostTools\` is never bridged: ` +
        "Vibe already has a native tool for it, and the delegation tool you may mean is `subagent`",
    )
  }
  return { mode: "allow", tools }
}

/**
 * What a `prestart` value may be (ARCHITECTURE §3.1): absent, which means on, or a boolean,
 * which means itself. A type guard rather than a parser, so the value keeps its type where it
 * is read and the call site decides what a wrong one costs.
 */
export function isPrestart(value: unknown): value is boolean | undefined {
  return value === undefined || value === true || value === false
}

/**
 * The one sentence a `prestart` value that is neither costs at activation. It lives here, so
 * the guard and the refusal a user reads cannot drift apart.
 */
export const PRESTART_REFUSAL = "vibe-agent: the `prestart` plugin option must be true or false"

/**
 * What a `containment` value may be (ARCHITECTURE §3.5): absent, which means `"job"`, or
 * one of the two modes. `"taskkill"` is the Windows opt-in to a job-less spawn; POSIX is
 * unchanged, because its process group is the owner either way. A type guard like
 * `isPrestart`, so the call site decides what a wrong value costs.
 */
export function isContainment(value: unknown): value is "job" | "taskkill" | undefined {
  return value === undefined || value === "job" || value === "taskkill"
}

/**
 * The one sentence a `containment` value that is neither costs at activation. A
 * job-less spawn is never guessed from a stray string.
 */
export const CONTAINMENT_REFUSAL = 'vibe-agent: the `containment` plugin option must be "job" or "taskkill"'

/**
 * The name of the private stdio MCP server that exposes the allowlisted host
 * tools to Vibe. Vibe announces its tools as `mcp_<name>.<tool>` with the name
 * sanitised, so this name fixes the wire prefix the permission relay matches.
 */
export const BRIDGE_SERVER = "opencode-host"

/**
 * Where the model is told it runs (ARCHITECTURE §4.6): the paragraph every seed's
 * `<opencode-system>` block opens with, bridge on or off. Live, a session that had never
 * been told OpenCode was its host answered "/usage isn't a command this session supports",
 * so the two facts every session needs are where the user is — replies and approval asks
 * are read and answered in OpenCode's interface, not in a terminal — and what belongs to
 * the host: titles, compaction and its own slash commands. Vibe's four commands reach it
 * only as the user's `/vibe-<name>` commands (`VIBE_COMMANDS`), which is why nothing here
 * tells the model it can run one.
 */
export const VIBE_IDENTITY =
  "You are Mistral Vibe, running inside OpenCode: the user reads your replies and answers your approval requests " +
  "there, not in Vibe's terminal. OpenCode handles session titles, compaction and its own slash commands; Vibe's " +
  "terminal shortcuts do not apply, and Vibe's commands are the user's `/vibe-*` commands."

/**
 * What a seed adds after the identity paragraph while the bridge is on (ARCHITECTURE §4.6):
 * the one place the model reads an id it has not been given as a tool. Live, a parent found
 * `vibe-agent-host-tools` in that block's `<available_skills>`, decided its own list did not
 * carry it, never called the bridged `skill` tool, and then went looking for a `models` tool
 * — because nothing said the ids there load here. The skill is named only when it
 * registered: a pointer to a skill that would not load is worse than none.
 *
 * The bridge's own descriptions are the other half: a bridged tool carries a steer
 * (`TOOL_STEERS`) saying when it beats Vibe's own tool and what its call takes, so the note
 * points at that instead of repeating it.
 *
 * The prefix is derived from the server name, so a renamed bridge cannot leave the note
 * naming tools that do not exist.
 */
export function bridgeNote(skill?: string): string {
  const prefix = `mcp_${BRIDGE_SERVER.replaceAll(/[^A-Za-z0-9_]/g, "_")}`
  const head =
    `This block's tools and skills are OpenCode's: reach them through your ${prefix} tools, and read a bridged ` +
    "tool's description before its first call."
  if (skill === undefined) return head
  return `${head} Load a listed skill with ${prefix}.skill; read ${skill} before delegating, asking, or tracking todos.`
}

/**
 * The provider-option key the `context` hook uses to carry the background
 * notification ids of one request to `doStream` (ARCHITECTURE §3.9). Core wraps
 * every non-generation option key under the provider id, so the model reads it
 * back as `providerOptions["vibe-agent"][WAKE_CHANNEL]`.
 */
export const WAKE_CHANNEL = "wakes"

/**
 * The host's inbox events this plugin listens to (ARCHITECTURE §3.5, §3.9). An enqueue
 * carries the item, so it is where a `steer` delivery and a synthetic subagent
 * notification arrive; a delivery change promotes a queued message into a steer; and a
 * cancellation is the only word that a message a turn recorded, or a notification id no
 * request carried yet, was taken back.
 */
export const INBOX_EVENTS = [
  "session.inbox.enqueued",
  "session.inbox.delivery.changed",
  "session.inbox.cancelled",
] as const

/**
 * The two placeholder models a resolution failure registers (D8, ARCHITECTURE §3.1).
 * The ids are fixed strings so the sentence a user pastes into a support report is
 * greppable, and so `PLACEHOLDER_TEXT[id]` can be the whole lookup the language model
 * needs — no runtime, no session, no headers.
 */
export const VIBE_NOT_INSTALLED = "vibe-not-installed"
export const VIBE_OUTDATED = "vibe-outdated"
export type PlaceholderID = typeof VIBE_NOT_INSTALLED | typeof VIBE_OUTDATED

/**
 * What a request to a placeholder model answers. It is ordinary assistant text, not an
 * `error` stream part: an error part fails the step in one surface and shows nothing
 * useful in the other, while a text answer reads the same in the TUI and the GUI.
 */
export const PLACEHOLDER_TEXT: Readonly<Record<PlaceholderID, string>> = {
  [VIBE_NOT_INSTALLED]:
    "This provider has no model yet, because no usable `vibe-acp` runtime was configured: either none was found on " +
    "this machine, or a `binary` or `args` plugin option cannot name one. The `runtime.placeholder` line OpenCode " +
    "logged at startup says which.\n\n" +
    "To install the runtime, in one command, then restart OpenCode:\n\n" +
    "    uv tool install mistral-vibe\n" +
    "    vibe --setup\n\n" +
    "If your runtime lives somewhere else — another drive, a pinned version, a venv — set the plugin option " +
    "`binary` to its absolute path, or set `VIBE_ACP_PATH` in the environment OpenCode starts from. A plugin option " +
    "that cannot name a runtime is corrected the same way. `uv tool upgrade mistral-vibe` updates an existing " +
    "install. This plugin never downloads a runtime.",
  [VIBE_OUTDATED]:
    "This provider has no model yet, because the `vibe-acp` runtime installed here is older than the version " +
    "this build is written against.\n\n" +
    "Fix it in one command, then restart OpenCode:\n\n" +
    "    uv tool upgrade mistral-vibe\n\n" +
    "If you keep several installs, point the plugin option `binary` (or `VIBE_ACP_PATH`) at the newer one. " +
    "The version this build needs is named in the `runtime.placeholder` line OpenCode logged at startup.",
}
