// Shared identifiers and constants (ARCHITECTURE §3.1, §3.3, §3.7, §4.4).
//
// The provider is registered under PROVIDER_ID, and each of its models is served
// by an installed `vibe-acp`; the package name only has to satisfy the `aisdk:`
// routing rule, it is never resolved from npm.

import { readFileSync } from "node:fs"
import { Option, Schema } from "effect"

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
 * Vibe's approval policies as ACP session modes (`.upstream/mistral-vibe/vibe/core/agents/models.py:21-25`),
 * exposed as the per-model `mode` option (ARCHITECTURE §4.4). `ask` is this plugin's
 * default, not Vibe's.
 */
const APPROVAL_MODES = ["ask", "accept-edits", "smart-approve", "auto-approve"] as const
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
 * The plugin's own command, beside Vibe's (docs/USAGE.md "Commands").
 *
 * It is not one of `VIBE_COMMANDS`: nothing is submitted to Vibe, so it runs whichever model a
 * session is on — the model a request just failed for included — and answers with what the same
 * refresh activation runs changed (§3.7).
 */
export const REFRESH_COMMAND = {
  name: "vibe-refresh-models",
  description: "Discover the installed Vibe runtime's models again, and say what changed",
}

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
 * The prompt that compacts Vibe's own session: sent by the `compaction` hook when the
 * runtime returns its summary, and as the mirror for a checkpoint the hook could not serve
 * (ARCHITECTURE §3.3). `followUp` never produces it — a lone `/compact` message stays chat
 * text — because OpenCode runs its own compaction and a second command would compact twice.
 */
export const COMPACT_COMMAND = "/compact"

/** Storage keys. `PluginHost.storage` namespaces them per plugin. */
export const STORAGE_CATALOG = "models"
/** `opencodeSessionId → { vibeSessionId, seen }` (ARCHITECTURE §3.1). */
export const STORAGE_SESSION = "session/"

/**
 * Which set of tools a session runs with (ARCHITECTURE §3.12, §4.6). `"opencode"` bridges every
 * tool the host offers and switches Vibe's own off; `"vibe"` is the pre-0.5 set — Vibe's tools,
 * plus the host tools Vibe has no equivalent for. One plugin instance runs one mode, chosen by
 * the `toolMode` setting, and never falls back to the other.
 */
export type ToolMode = "opencode" | "vibe"

/** Absent means `"opencode"`, the mode this build is written for. */
export const DEFAULT_TOOL_MODE: ToolMode = "opencode"

/**
 * What a `toolMode` value may be: absent, which means the default, or one of the two modes.
 * A type guard like `isPrestart`, so the call site decides what a wrong value costs.
 */
export function isToolMode(value: unknown): value is ToolMode | undefined {
  return value === undefined || value === "opencode" || value === "vibe"
}

/**
 * The Vibe tools `"opencode"` mode still lets the model call: its own discovery and programmatic
 * routes, which have no OpenCode equivalent, so denying them would guard nothing
 * (ARCHITECTURE §4.6). A bridged tool is reached from inside a `run_typescript` program, by its
 * `mcp_opencode_host.<tool>` name on `tools`, and never as a top-level call, which Vibe refuses
 * (mistral-vibe#2037). ACP announces the nested call under the inner tool's name alone, so on
 * the wire it can look like a top-level one.
 *
 * The names are the exact `_meta.tool_name` values of a `tool_call`, a denial or a success alike,
 * so anything else under that key is a tool this mode switched off. `self.sleep` and `self.wait`
 * are absent on purpose: they only exist inside a `run_typescript` program, and Vibe never
 * announces one as a call of its own.
 */
export const OPENCODE_META_TOOLS: ReadonlySet<string> = new Set(["search_tool_functions", "run_typescript"])

/**
 * The name of the private stdio MCP server that exposes the allowlisted host
 * tools to Vibe. Vibe announces its tools as `mcp_<name>.<tool>` with the name
 * sanitised, so this name fixes the wire prefix the permission relay matches.
 */
export const BRIDGE_SERVER = "opencode-host"

/** That name as Vibe writes it, and the prefix it puts in front of every bridged tool. */
const BRIDGE_NAME = BRIDGE_SERVER.replaceAll(/[^A-Za-z0-9_]/g, "_")
export const BRIDGE_PREFIX = `mcp_${BRIDGE_NAME}`

/**
 * The child environment `"opencode"` mode sets on `vibe-acp` (ARCHITECTURE §4.6): these six
 * variables and nothing else.
 * It is merged over the user's own environment, so their `VIBE_*` variables are left alone in
 * `"vibe"` mode.
 *
 * `VIBE_ENABLE_MCP=false` is deliberately absent: it marks every resolved MCP server disabled,
 * the session-declared bridge included, and that bridge is what this mode serves every tool
 * through (Q2). The allowlist and the denylist are both required: an agent profile replaces
 * `enabled_tools` while `disabled_tools` concatenates, so the denylist is the one that still
 * holds when a profile is active (Q1). Vibe's own catalogue is empty with both lists, but the
 * tools stay registered and in the model's own tool list, denied per call (Q1, Q8) — which is why
 * the note names them as the list a call must not come from.
 */
const OPENCODE_TOOL_ENV = {
  VIBE_ENABLED_TOOLS: JSON.stringify([`${BRIDGE_NAME}_*`]),
  VIBE_DISABLED_TOOLS: JSON.stringify([
    "bash",
    "git_bash",
    "powershell",
    "read_file",
    "write_file",
    "edit",
    "grep",
    "web_fetch",
    "web_search",
    "todo",
    "task",
    "skill",
    "ask_user_question",
    "process.start",
    "process.output",
    "process.list",
    "process.stop",
    "process.write",
  ]),
  VIBE_ENABLE_SUBAGENTS: "false",
  VIBE_ENABLE_BACKGROUND_PROCESSES: "false",
  VIBE_ENABLE_CONNECTORS: "false",
  VIBE_DISABLED_SKILLS: JSON.stringify(["*"]),
}

/**
 * The environment a `vibe-acp` child runs with in this mode. `"vibe"` mode gets the user's
 * environment untouched: their own `VIBE_*` levers are theirs, and 0.4.6 never overrode one.
 */
export function toolModeEnv(mode: ToolMode, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return mode === "vibe" ? env : layerEnv(env, OPENCODE_TOOL_ENV, true)
}

/**
 * `vars` over `base`. With `fold`, names are compared without case and written in capitals, so
 * one variable spelled two ways is one entry and the later spelling's value wins. Windows
 * compares names that way, and so does Vibe when it reads its own `VIBE_*` variables.
 */
export function layerEnv(
  base: NodeJS.ProcessEnv,
  vars: Readonly<Record<string, string>>,
  fold: boolean = process.platform === "win32",
): NodeJS.ProcessEnv {
  if (Object.keys(vars).length === 0) return base
  const layer = Object.fromEntries(Object.entries(vars).map(([name, value]) => [fold ? name.toUpperCase() : name, value]))
  const kept = Object.entries(base).filter(([name]) => !(fold && name.toUpperCase() in layer))
  return { ...Object.fromEntries(kept), ...layer }
}

/**
 * The one sentence a turn is refused with in `"opencode"` mode while the bridge cannot serve it:
 * the mode has no tools without it, so the session says which cause, and names the way back that
 * always works — the other mode, whose tools are Vibe's own and need no bridge.
 */
export function bridgeRefusal(cause: string): string {
  return (
    `vibe-agent: toolMode "opencode" needs the OpenCode tool bridge, which could not start (${cause}). ` +
    'Set "toolMode": "vibe" (plugin option or vibe-agent.json) to use Vibe\'s own tools.'
  )
}

/**
 * OpenCode tools whose capability Vibe already covers with its own built-ins, so
 * bridging them would only give the model two ways to do one thing: `bash` and `shell`
 * (Vibe's shell tools — OpenCode 2.4.3 names its shell tool `shell`, and `bash` stays
 * for older hosts), `read`/`write`/`edit` and `patch`/`multiedit`/`apply_patch`
 * (`read_file`, `write_file`, `edit`), `webfetch`/`websearch` (`web_fetch`,
 * `web_search`). Closed on purpose: this is the one list that decides what can never
 * be advertised in `"vibe"` mode — `"opencode"` mode consults none of it — and
 * OpenCode's `task` is in it because delegation is exposed as the bridged `subagent`
 * instead. `glob` and `list` are absent because Vibe has no equivalent: its `grep` and
 * its shell cover neither, so both are bridged in either mode. `todowrite`, `question`
 * and `skill` are deliberately absent although Vibe has `todo`, `ask_user_question` and
 * `skill`: OpenCode's versions render in OpenCode's UI and read OpenCode's skill folders,
 * so they are advertised and the model is steered toward them. OpenCode's `execute`
 * (Code Mode, which runs JavaScript against a tool catalog) is absent too: Vibe has
 * nothing like it.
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
  "webfetch",
  "websearch",
  "task",
])

/**
 * The one tool this plugin adds of its own, in `"opencode"` mode (ARCHITECTURE §4.6). Vibe has one
 * worker per stdio MCP server and sends it one request at a time, so calls of one program never
 * overlap; a single request carrying several calls is what lets OpenCode run them together.
 */
export const PARALLEL_TOOL = {
  name: "parallel",
  description:
    "Runs several OpenCode tools at the same time and lists them in input order under their tool and status. Use it " +
    "for independent calls: separate calls run one after another, even inside `Promise.all`. A `shell` command runs " +
    "in the background: the reply comes as soon as one call has a result, and each command still running reports in " +
    "a later message.",
  inputSchema: {
    type: "object",
    properties: {
      calls: {
        type: "array",
        minItems: 1,
        items: {
          type: "object",
          properties: {
            tool: { type: "string", description: "A bridged tool's name, without the `mcp_opencode_host.` prefix." },
            input: { type: "object", description: "That tool's input." },
          },
          required: ["tool", "input"],
        },
      },
    },
    required: ["calls"],
  },
} as const

/**
 * The leading sentence prefixed to the advertised description of a host tool in `"vibe"` mode,
 * so the model reads it before the host's own words: a capability Vibe also has natively, where
 * the host's version is the one to pick — OpenCode's `todowrite`, `question` and `skill` render in
 * the user's interface and read OpenCode's own skill folders, while Vibe's `todo`,
 * `ask_user_question` and `skill` act on none of that.
 *
 * `"opencode"` mode keeps none of these: there is no second tool to choose between — Vibe's own
 * are switched off by the child environment — so a sentence pointing at one would name a tool the
 * model cannot call (`toolSteer`). `subagent` is the exception in both modes, because what it
 * says is what makes a background child usable at all.
 *
 * Closed on purpose — a name absent here is advertised with the host's description untouched.
 */
const TOOL_STEERS: Readonly<Record<string, string>> = {
  todowrite: "Use this instead of your built-in `todo` tool: it is shown in the user's OpenCode interface.",
  question:
    "Use this instead of your built-in `ask_user_question` tool: it is shown in the user's OpenCode interface.",
  skill:
    "Use this instead of your built-in `skill` tool: it reads OpenCode's own registry, including every skill listed " +
    "in these instructions, so a skill your own list does not carry still loads here.",
}

/**
 * The `subagent` steer (ARCHITECTURE §4.6). One decision path: pass a model the user names exactly
 * and call at once, and look an id up only in the failure that says it is unavailable. Live, "when
 * an id is unclear ... look it up" sent a parent hunting for a `models` tool although every id it
 * needed was in the prompt. `models` is a CodeMode tool (`tool/plugin/opencode.ts:234`), reachable
 * only as `tools.opencode.models` inside `execute`; an unknown id fails with
 * `Model "<provider>/<id>" is not available.` (`tool/plugin/subagent.ts:88`). A permission rule that
 * denies `opencode_models` removes it, and OpenCode then answers `Unknown tool`, so the steer says so.
 *
 * Two clauses follow the mode, and only those: `"vibe"` mode leaves Vibe's own wait tool available,
 * so the ban has to name it, and `"opencode"` mode reaches a bridged tool only from inside a
 * `run_typescript` program, so the retry is a bridged call inside a bridged one — a top-level
 * `mcp_opencode_host.execute` is refused (`opencodeHead`).
 */
function subagentSteer(mode: ToolMode): string {
  const wait = mode === "vibe" ? ", including with your own wait tool" : ""
  const lookup =
    mode === "vibe"
      ? "look the id up inside `execute` with `await tools.opencode.models({ provider, query })`"
      : "run `await tools.opencode.models({ provider, query })` inside " +
        `\`tools.${BRIDGE_PREFIX}.execute(...)\` from \`run_typescript\``
  return (
    "The child runs in the background and its result arrives as a new message only after this turn ends. " +
    `Do not wait or poll for it${wait}: finish your remaining steps and end the turn. ` +
    "Put a model the user names in `model` exactly as written (`provider/model` or `provider/model#variant`) and " +
    "call at once; leave `model` out when the user names none. A wrong id fails with " +
    '`Model "<provider>/<id>" is not available.` and starts nothing; only then ' +
    `${lookup}; if that says \`Unknown tool\`, the user's permissions hide it, so ask the user for the exact id. ` +
    "`agent` takes a subagent, such as " +
    "OpenCode's built-in `general` or `explore`; a primary agent fails."
  )
}

/** The steer one advertised tool's description opens with, when this mode has one for it. */
export function toolSteer(name: string, mode: ToolMode): string | undefined {
  if (name === "subagent") return subagentSteer(mode)
  return mode === "vibe" ? TOOL_STEERS[name] : undefined
}

/**
 * What a `hostTools` option means (ARCHITECTURE §4.6): absent is the default, which
 * is on; `null` and `[]` are the explicit off switch; an array is an allowlist. In
 * `"vibe"` mode a name that Vibe already has natively can never be bridged, so naming
 * one is refused here — a narrowing typo cannot be detected any more now that the tool
 * set comes from the host, and that is documented. `"opencode"` mode bridges those names
 * like every other one, so only a malformed value is refused there. The refusal is a
 * throw so the rule lives in one place; activation reports it as one warning and reads the
 * key as absent (§3.12), never as a failed start. The list itself is mode-independent,
 * which is what lets one settings file be read before the mode that judges it.
 */
export type HostToolsDecision =
  | { readonly mode: "default" }
  | { readonly mode: "off" }
  | { readonly mode: "allow"; readonly tools: readonly string[] }

export function decideHostTools(value: unknown, mode: ToolMode): HostToolsDecision {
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
  if (mode === "vibe") {
    const native = tools.filter((tool) => NATIVE_TOOL_NAMES.has(tool))
    if (native.length > 0) {
      throw new Error(
        `vibe-agent: ${native.map((tool) => JSON.stringify(tool)).join(", ")} in \`hostTools\` is never bridged: ` +
          "Vibe already has a native tool for it, and the delegation tool you may mean is `subagent`",
      )
    }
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
 * Two modes, two notes. `"vibe"` mode's tools are Vibe's, and the note says where to reach
 * OpenCode's, one description at a time. `"opencode"` mode keeps Vibe's own tools registered but
 * denied, so its note names the bridged tools that are the only ones a turn can use, says which
 * call is refused and which one runs, maps each Vibe builtin a model is likely to reach for, and
 * says the one thing a model cannot guess: a background result arrives as a message. The names
 * are the exact ones the bridge advertises, because a tool the model does not already know is one
 * it has no way to call.
 *
 * The skill tail follows the same call form, taking the catalogue's `<id>`: the bridged `skill` is
 * reached inside a `run_typescript` program like every other bridged tool. That form holds in both
 * modes, because `model_access: 'programmatic'` belongs to the server rather than to the
 * environment fence (mistral-vibe#2037).
 *
 * The prefix is derived from the server name, so a renamed bridge cannot leave the note
 * naming tools that do not exist.
 */
export function bridgeNote(mode: ToolMode, tools: readonly NotedTool[], skill?: string): string {
  const prefix = BRIDGE_PREFIX
  const head =
    mode === "vibe"
      ? `This block's tools and skills are OpenCode's: reach them through your ${prefix} tools, and read a bridged ` +
        "tool's description before its first call."
      : opencodeHead(prefix, tools)
  if (skill === undefined) return head
  return `${head} Load a listed skill by awaiting \`tools.${prefix}.skill({ id: '${skill}' })\` in \`run_typescript\`; read ${skill} before delegating, asking, or tracking todos.`
}

/**
 * The bridged tool, and the Vibe builtins it replaces. `shell` covers all three of Vibe's command
 * tools; `process.*` stays unmapped because no bridged tool replaces it. Only an entry whose tool
 * the request carried is named: a mapping to a tool this session lacks is one more name the model
 * cannot call.
 */
const BUILTIN_EQUIVALENTS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["shell", ["bash", "git_bash", "powershell"]],
  ["read", ["read_file"]],
  ["write", ["write_file"]],
  ["edit", ["edit"]],
  ["grep", ["grep"]],
  ["skill", ["skill"]],
  ["webfetch", ["web_fetch"]],
  ["websearch", ["web_search"]],
  ["todowrite", ["todo"]],
  ["subagent", ["task"]],
  ["question", ["ask_user_question"]],
]

/** What the note reads of an advertised tool. */
interface NotedTool {
  readonly name: string
  readonly description?: string
  readonly inputSchema?: unknown
}

/**
 * How to read a URL where the host has no `webfetch`: OpenCode 2.7.0 removed that tool for `fetch` inside
 * `execute`. The words are `execute`'s own, which change to a refusal when a `webfetch` rule denies it, so
 * the note never sends the model to a call the user's rules refuse.
 */
function fetchLine(prefix: string, tools: readonly NotedTool[]): string {
  const execute = tools.find((tool) => tool.name === "execute")
  if (tools.some((tool) => tool.name === "webfetch")) return ""
  if (execute?.description?.includes("Use `fetch` for HTTP requests") !== true) return ""
  return (
    " No bridged tool replaces `web_fetch`: to read a URL, await " +
    `\`tools.${prefix}.execute({ code: "return await (await fetch('<url>')).text()" })\` in \`run_typescript\`.`
  )
}

const decodeProperties = Schema.decodeUnknownOption(Schema.Struct({ properties: Schema.Record(Schema.String, Schema.Unknown) }))

/** Whether a tool's input schema declares a property. */
export function hasField(schema: NotedTool["inputSchema"], field: string): boolean {
  return Option.exists(decodeProperties(schema), ({ properties }) => field in properties)
}

/** The `background: true` rule, only where the session's `shell` offers it. */
function backgroundLine(prefix: string, tools: readonly NotedTool[]): string {
  if (!hasField(tools.find((tool) => tool.name === "shell")?.inputSchema, "background")) return ""
  return (
    " For a slow command whose result your next step does not need, pass `background: true` to " +
    `\`tools.${prefix}.shell\`.`
  )
}

/** How to run independent calls together, when the session has the plugin's own `parallel`. */
function parallelLine(prefix: string, tools: readonly NotedTool[]): string {
  if (!tools.some((tool) => tool.description === PARALLEL_TOOL.description)) return ""
  return (
    " Separate calls run one after another, even inside `Promise.all`: run independent ones with " +
    `\`tools.${prefix}.parallel({ calls: [{ tool: '<tool>', input: { ... } }] })\`.`
  )
}

/** A run of names as the note writes it: `` `a`, `b` ``, or `` `a` and `b` `` with a conjunction. */
function listed(names: Iterable<string>, conjunction?: string): string {
  const quoted = [...names].map((name) => `\`${name}\``)
  if (conjunction === undefined || quoted.length < 2) return quoted.join(", ")
  return `${quoted.slice(0, -1).join(", ")} ${conjunction} ${quoted[quoted.length - 1]}`
}

/**
 * The Vibe builtins that stay in the model's own tool list in this mode, where every call is denied
 * (mistral-vibe#1552). Named because the note has to say what that list is
 * worth: it is the list a call comes from, and every one of these fails. The meta tools complete
 * it and are not denied, since denying them would guard nothing (`OPENCODE_META_TOOLS`).
 */
const DENIED_VIBE_TOOLS: readonly string[] = ["read_file", "write_file", "edit", "bash", "skill"]

/**
 * `"opencode"` mode's paragraph: what the model's own tool list is worth, the call that is refused,
 * the one form that runs, what each bridged tool replaces, the program's own budget, and the
 * background rule.
 *
 * Live, in the 0.5.1 runs on 3.2.3 and 3.2.4 (2026-12-17), a note that named the bridged tools as
 * top-level calls had every one refused — `unsupported top-level tool
 * "mcp_opencode_host.skill"` — and what ran was a `run_typescript` program awaiting the tool on
 * `tools`. The refusal is the runtime's, so the note spends its words on the form that gets past it.
 *
 * The budget is Vibe's `max_elapsed_ms=60_000` for the whole program, counted from its start and
 * paused while an approval or hook waits. When it runs out, sleeps end early and the program stops
 * before its next tool call: `run_typescript` returns `ProgramBudgetExceeded`, which no `catch` in
 * the program sees. A call already running is not cut by it — its own timeout is the full budget
 * again, counted from that call's start (`harness/runtime/capabilities/execution.py:133`) — so it
 * still reaches the 45 s answer timed per bridged call (§4.6). The note sends a call that may run
 * long into a program of its own.
 */
function opencodeHead(prefix: string, offered: readonly NotedTool[]): string {
  const tools = offered.map((tool) => tool.name)
  const denied =
    `Your tool list is Vibe's own — ${listed(DENIED_VIBE_TOOLS)} — and every call to one of them is denied. ` +
    "Never call any of them."
  if (tools.length === 0) return `${denied} This request carried no OpenCode tools, so nothing is bridged for it.`
  return (
    `${denied} A call named \`${prefix}.<tool>\` is refused as an unsupported top-level tool; ` +
    `OpenCode's tools run only inside \`run_typescript\`, as \`${callExample(prefix, tools)}\`. ` +
    `\`search_tool_functions\` is not needed; the bridged tools are ` +
    `${bridgedTools(prefix, tools)}. ` +
    "A program has 60 s, and a call after that is not made: give a shell or subagent call that may " +
    "run long a program of its own. " +
    "Never sleep or poll; after starting background work, end the turn: the result arrives as a message." +
    backgroundLine(prefix, offered) +
    parallelLine(prefix, offered) +
    fetchLine(prefix, offered)
  )
}

/**
 * Every bridged tool as the model must write it, with the Vibe builtins it replaces. One list,
 * because the note is read on every session: a mapping to a tool this session lacks is never
 * written, since only a tool the request carried is named.
 */
function bridgedTools(prefix: string, tools: readonly string[]): string {
  const replaces = new Map(BUILTIN_EQUIVALENTS.map(([bridged, builtins]) => [bridged, builtins] as const))
  return tools
    .flatMap((tool) => {
      // The plugin's own is written out in full below, by `parallelLine`.
      if (tool === PARALLEL_TOOL.name) return []
      const name = `\`tools.${prefix}.${tool}\``
      const builtins = replaces.get(tool)
      return [builtins === undefined ? name : `${name} for ${listed(builtins, "or")}`]
    })
    .join(", ")
}

/**
 * The one literal call the note carries, in the envelope Vibe's own tool takes, written as a JSON
 * payload a reader can send unchanged. The tool is one this session has — the bridged `read`, where
 * the request carried it — and the generic form otherwise, because a named call on a tool the
 * session lacks is one the model cannot make.
 */
function callExample(prefix: string, tools: readonly string[]): string {
  const call =
    tools.includes("read") ? `tools.${prefix}.read({ path: 'AGENTS.md' })` : `tools.${prefix}.<tool>({ ... })`
  return `{"code": ${JSON.stringify(`async function main() { return await ${call} }`)}}`
}

/**
 * The provider-option key the `context` hook uses to carry one request's message
 * ids and its background notification ids to `doStream` (ARCHITECTURE §3.9). Core
 * wraps every non-generation option key under the provider id, so the model reads
 * it back as `providerOptions["vibe-agent"][WAKE_CHANNEL]`. The message ids are
 * the request's own and keep it bound to its turn; `notifications` is absent when
 * no pending wake id was in the request.
 */
export const WAKE_CHANNEL = "wakes"

/**
 * The synthetic inbox items this plugin delivers as a wake (ARCHITECTURE §3.9): every background
 * result OpenCode publishes, not only a subagent's. The `source` strings are the host's own —
 * `shell/result.ts:85`, `session/subagent-completion.ts:92`, `codemode/job.ts:19`,
 * `tool/plugin/image-generate.ts:211-219` and `tool/plugin/video-generate.ts:168` in the v2.4.2
 * checkout — and each item carries the id of the work it reports (`jobID`, `childID`,
 * `shellID` or, for this plugin's own promise to Vibe about a parked bridged call, `callID`),
 * which is what the `wake.enqueued` note records. The ledger still keys on the notification id
 * alone.
 */
export const BACKGROUND_SOURCES: ReadonlySet<string> = new Set([
  "shell",
  "subagent",
  "codemode",
  "generate_image",
  "generate_video",
  // This plugin's own delivery of a parked call's late result (ARCHITECTURE §4.6): the model
  // is owed it as a message, exactly as it is owed a background child's.
  "vibe-agent",
])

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
