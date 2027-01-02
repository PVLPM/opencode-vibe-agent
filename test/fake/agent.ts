// A scripted fake ACP agent for the deterministic tests.
//
// It speaks ACP JSON-RPC over stdio for the methods this provider uses, and it is
// deterministic: no model, no network. Every received method is appended to the
// log, and the child environment is recorded for **named variables only** — a
// credential scrub is asserted by name, never by dumping what the child received.
//
// Usage: bun test/fake/agent.ts <script.json> <log.jsonl> <stateDir>
//
// Script shape (all fields optional):
//   {
//     "models": [{ "id": "m1", "name": "Model 1", "thinking": ["low","high"] }],
//     "initialModels": ["m1"],        // advertised before the first model write
//     "account": { "status": "ready", "plan": { "kind": "chat", ... }, ... },
//     "accountByModel": { "m1": { ... } },  // _account/read answer for the *current* model
//     "failAccount": true,            // _account/read answers an error
//     "hangAccount": true,            // _account/read is never answered
//     "hangAccountAfter": 1,          // the same, once that many reads were answered
//     "failCommand": { "command": "/compact", "message": "…" },
//                                     // refuse that command line before its handler runs
//     "compact": { "summary": "…", "missing": true, "empty": true },
//                                     // what `/compact` sends: the 3.2.2 start + completed
//                                     // pair; `missing` omits the completed update, `empty`
//                                     // sends one with no text
//     "onCancel": "hang" | "answer",  // what a running prompt does when cancelled
//     "onStdinEof": "exit" | "hang",  // what the process does when stdin closes; a
//                                     // `"hang"` child only ends by being killed, which
//                                     // is what an unprovable teardown needs
//     "stallInitializeMs": 50,        // delay the handshake (fence during startup)
//     "mcpSpawnDelayMs": 50,         // spawn declared MCP servers this long after the
//                                     // session/new or session/load reply (a number for
//                                     // both, or { new, load })
//     "exitAfterOpenMs": 100,        // exit once, this long after the matching
//                                     // session/new or session/load reply (a number for
//                                     // both, or { new, load })
//     "modeSelectsModel": "m2",       // a mode write also selects this model
//     "inheritForeign": { "model": "m2", "thinking": "high" },
//                                     // what another process saved in the shared
//                                     // configuration, reported to a session that
//                                     // has not written that field itself
//     "silent": true,                  // take a prompt without echoing it: Vibe echoes a
//                                      // prompt as `user_message_chunk` only to its VS Code
//                                      // client, so for this plugin a silent fake is the
//                                      // realistic one for the window where no acceptance
//                                      // evidence exists yet
//     "deafCancel": true,              // ignore `session/cancel` until the turn is
//                                      // running, as Vibe does while no turn is active
//                                      // (vibe/acp/session.py:40-43); the dropped cancel
//                                      // is logged as `cancel-dropped`
//     "echoGate": "turn-running",      // hold the acceptance echo until that marker
//                                      // exists, so a test owns the window before the
//                                      // turn is running instead of racing it; an array
//                                      // names one per prompt, `null` echoing at once
//     "staleTurn": { "refusals": 2, "teardown": [ update, ... ] },
//                                      // the turn a crash left running: after
//                                      // `session/load` every prompt is refused with
//                                      // "A turn is already running" (-32603) until a
//                                      // `session/cancel`, then `refusals` more are
//                                      // refused before one is accepted; "always" is a
//                                      // turn that never settles. The cancel also sends
//                                      // that abandoned turn's `teardown` updates, as
//                                      // the runtime's unsolicited forwarder does for a
//                                      // turn no prompt waits on
//     "trust": "trusted",              // `_meta.workspace_trust.status` on session/new and
//                                      // session/load (`"session"`, `"untrusted"`, …);
//                                      // absent leaves `_meta` off entirely
//     "load": { "error": "…", "replay": [ step, ... ], "usageAfterReply": true,
//               "trust": "untrusted" },  // the load's own status, when it differs; a
//                                      // `replay` replaces the journal this fixture wrote
//     "turns": [[ step, ... ], ...],  // one step list per session/prompt that reaches the
//                                     // model, in order: a command takes none
//     "lateUsage": [ { ... } ]        // one usage_update per prompt, after its reply,
//                                     // as Vibe's fire-and-forget send can arrive
//     "mcpDescriptorCache": true      // remember MCP descriptor fingerprints across fake
//                                     // children in the state directory; a hit starts no
//                                     // server and logs `mcp-cache-hit`
//   }
//
// The history is the fixture's own: a prompt it accepts is journalled, and
// `session/load` replays that journal — the user message under the id its echo carried.
// A prompt that is exactly one of the command lines this provider sends bare is executed
// by the runtime's command handler instead: it answers, takes no model turn, and never
// becomes a user message in the history, so it is not in what a load replays
// (vibe/acp/commands/controller.py:123-135).
//
// Step shape:
//   { "text": "..." } | { "thought": "..." }
//   { "title": "..." }              // a Vibe `session_info_update` title report
//   { "accept": "...", "messageId": "u1" }  // the user's own message, as Vibe
//                                     journals it when it accepts a prompt and
//                                     replays it on `session/load`
//   { "call": { "id": "c1", "tool": "read_file", "input": { "filePath": "a" },
//               "status": "completed", "text": "ok", "rawOutput": { "output": "…" } } }
//   { "update": { "id": "c1", "status": "completed", "text": "ok" } }
//   { "checkpoint": { "id": "cp1", "status": "completed",
//                     "rawOutput": { "summaryLength": 40, "oldSessionId": "s1",
//                                    "newSessionId": "s2" } } }
//                                  // one update of Vibe's own compaction checkpoint: the
//                                  // `tool_call` start by default, or the terminal
//                                  // `tool_call_update` a `status` names; `carrier` forces
//                                  // the `tool_call` a `session/load` replay sends. Both
//                                  // carry `_meta.checkpoint_kind` and no `_meta.tool_name`
//   { "plan": [ { "content": "…", "status": "in_progress", "priority": "high" } ] }
//                                  // one `plan` notification: Vibe's todo list
//   { "profile": { "model": "m2", "mode": "auto-approve" } }  // unsolicited switch
//   { "usage": { "promptTokens": 10, "completionTokens": 2,
//                "cost": { "amount": 0.25, "currency": "USD" } } }
//                                  // the cumulative counters, and the charge ACP carries
//                                  // beside them rather than in `_meta`
//   { "retrying": { "category": "rate_limit", "detail": "slow down" } }
//                                  // Vibe's `_session/retrying` extension notice; its
//                                  // `sessionId` defaults to the session being prompted
//   { "permission": { "id": "c1", "scope": ["outside_directory"] } }
//   { "permissions": [{ "id": "c1" }, { "id": "c2" }] }   // concurrent asks
//   { "backgroundPermission": { "id": "c1" } }            // ask, without waiting
//   { "mcpCall": { "server": "opencode-host", "tool": "subagent", "input": {…} } }
//                                  // send tools/call to a spawned MCP server and
//                                  // await its answer (blocks the step, as Vibe's
//                                  // own bridged call blocks its turn)
//   { "mcpCallAsync": { … } }       // the same, without awaiting
//   { "mcpCancel": {…input} }       // `notifications/cancelled` for the call with that input
//   { "mcpKill": true | "name" }    // kill the spawned MCP server, closing its
//                                  // transport to the plugin mid-call
//   { "failPrompt": "message", "failCode": -32603 }  // answer the in-flight prompt with
//                                  // an error carrying that code (default -32603)
//   { "spawnDescendant": "pid-file" }  // start a grandchild that outlives this one
//   { "exit": 1 }                   // die now, as a crashed runtime does
//   { "gate": "turn-may-end" }      // hold here until the test writes that marker
//                                     // under the state directory, then continue
//   { "afterMs": 20 } | { "stop": "cancelled" }

import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
import { isAbsolute, join } from "node:path"

/** One `session/request_permission` the script asks for. */
interface Ask {
  readonly id?: string
  readonly options?: ReadonlyArray<{ readonly optionId: string; readonly kind?: string; readonly name?: string }>
  /** Scopes put on the grant options' `_meta.required_permissions`, as Vibe does. */
  readonly scope?: ReadonlyArray<string>
  /** A call no update announced: the request carries its name and input itself, as a sub-agent's does. */
  readonly tool?: string
  readonly input?: unknown
}

/** One `tools/call` the script sends to an MCP server spawned from `mcpServers`. */
interface McpCall {
  readonly server?: string
  readonly tool: string
  readonly input?: unknown
}

/** An MCP server the fake spawns from a session's `mcpServers`, as Vibe does. */
interface McpChild {
  readonly name: string
  readonly child: ReturnType<typeof Bun.spawn>
  readonly stdin: { write(chunk: string): unknown }
  readonly waiting: Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>
  nextId: number
  buffer: string
}

const mcps = new Map<string, McpChild>()

/** The request id of each `tools/call` sent, by its input, so a step can cancel exactly one. */
const mcpCallIds = new Map<string, number>()

/** Sends one JSON-RPC request to a spawned MCP server and awaits its answer. */
function mcpRequest(mcp: McpChild, method: string, params: unknown): Promise<unknown> {
  const id = mcp.nextId++
  mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      mcp.waiting.delete(id)
      reject(new Error(`${method} timed out`))
    }, 20_000)
    timer.unref?.()
    mcp.waiting.set(id, {
      resolve: (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      reject: (error) => {
        clearTimeout(timer)
        reject(error)
      },
    })
  })
}

function mcpNotify(mcp: McpChild, method: string, params: unknown): void {
  mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n")
}

/** One environment variable of an MCP server descriptor, as the fixture carries it. */
interface McpEnvEntry {
  readonly name?: unknown
  readonly value?: unknown
}

/** The MCP server descriptor fields the descriptor cache fingerprints. */
interface McpServerConfig {
  readonly command?: unknown
  readonly args?: unknown
  readonly env?: ReadonlyArray<McpEnvEntry>
}

/**
 * Vibe's descriptor cache fingerprint for one MCP server entry: command, argv and the
 * environment variable names, never their values (`_mcp_auth.py` `_server_fingerprint`).
 */
function mcpDescriptorKey(server: McpServerConfig): string {
  const command = String(server.command ?? "")
  const args = Array.isArray(server.args) ? server.args.map(String) : []
  const env = server.env ?? []
  return JSON.stringify([command, args, env.map((entry) => String(entry.name)).sort()])
}

/** The cached descriptor fingerprints, persisted across fake children in the state directory. */
function readMcpDescriptorCache(): Set<string> {
  const path = join(stateDir, "mcp-descriptor-cache.jsonl")
  let raw: string
  try {
    raw = readFileSync(path, "utf8")
  } catch {
    return new Set()
  }
  return new Set(raw.split("\n").filter((line) => line.length > 0))
}

function rememberMcpDescriptor(key: string): void {
  appendFileSync(join(stateDir, "mcp-descriptor-cache.jsonl"), `${key}\n`, "utf8")
}

/**
 * Spawns every server a `session/new` / `session/load` declares and runs the
 * MCP handshake Vibe runs: `initialize`, `notifications/initialized`,
 * `tools/list`. The tools the bridge advertises are logged, so a test can
 * prove what Vibe was offered. With `mcpDescriptorCache`, a fingerprint seen by an
 * earlier child is a cache hit and starts no process, exactly as Vibe serves its
 * cached tool descriptors without spawning the server.
 */
function mcpSpawnAll(servers: unknown): void {
  if (!Array.isArray(servers)) return
  const cache = script.mcpDescriptorCache === true ? readMcpDescriptorCache() : undefined
  for (const server of servers as ReadonlyArray<Record<string, unknown>>) {
    const name = String(server.name ?? "mcp")
    const cacheKey = cache === undefined ? undefined : mcpDescriptorKey(server)
    if (cache !== undefined && cacheKey !== undefined && cache.has(cacheKey)) {
      log({ ev: "mcp-cache-hit", name })
      continue
    }
    if (mcps.has(name)) continue
    const command = String(server.command ?? "")
    const args = Array.isArray(server.args) ? server.args.map(String) : []
    const env: Record<string, string> = { ...process.env } as Record<string, string>
    if (Array.isArray(server.env)) {
      for (const entry of server.env as ReadonlyArray<Record<string, unknown>>) {
        env[String(entry.name)] = String(entry.value)
      }
    }
    const child = Bun.spawn([command, ...args], { cwd: stateDir, env, stdio: ["pipe", "pipe", "pipe"] })
    const stdin = child.stdin
    if (!stdin || typeof stdin === "number") {
      log({ ev: "mcp-error", name, error: "the spawned server has no stdin pipe" })
      continue
    }
    const mcp: McpChild = { name, child, stdin, waiting: new Map(), nextId: 1, buffer: "" }
    mcps.set(name, mcp)
    if (cache !== undefined && cacheKey !== undefined) {
      cache.add(cacheKey)
      rememberMcpDescriptor(cacheKey)
    }
    log({ ev: "mcp-spawn", name, command, args, pid: child.pid })
    void (async () => {
      try {
        const decoder = new TextDecoder()
        for await (const chunk of child.stdout) {
          mcp.buffer += decoder.decode(chunk, { stream: true })
          let index = mcp.buffer.indexOf("\n")
          while (index >= 0) {
            const line = mcp.buffer.slice(0, index).trim()
            mcp.buffer = mcp.buffer.slice(index + 1)
            if (line.length > 0) {
              let message: Record<string, unknown>
              try {
                message = JSON.parse(line) as Record<string, unknown>
              } catch {
                message = {}
              }
              const id = message.id
              if (typeof id === "number" && (message.result !== undefined || message.error !== undefined)) {
                const waiter = mcp.waiting.get(id)
                mcp.waiting.delete(id)
                if (waiter) {
                  if (message.error !== undefined) waiter.reject(new Error(JSON.stringify(message.error)))
                  else waiter.resolve(message.result)
                }
              }
            }
            index = mcp.buffer.indexOf("\n")
          }
        }
      } catch {
        // The server died; its pending calls time out.
      }
    })()
    void (async () => {
      const decoder = new TextDecoder()
      for await (const chunk of child.stderr) {
        appendFileSync(join(stateDir, `mcp-${name}.stderr.log`), decoder.decode(chunk, { stream: true }))
      }
    })().catch(() => {})
    void (async () => {
      try {
        await mcpRequest(mcp, "initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "fake-vibe", version: "0.0.0" },
        })
        mcpNotify(mcp, "notifications/initialized", {})
        // SAFETY: the MCP `tools/list` answer is the `{ tools: [...] }` this server wrote.
        const tools = (await mcpRequest(mcp, "tools/list", {})) as
          | { tools?: ReadonlyArray<{ name?: string; description?: string; inputSchema?: unknown }> }
          | undefined
        log({
          ev: "mcp-tools",
          name,
          tools: (tools?.tools ?? []).map((tool) => String(tool.name)),
          // The description each tool carries, so a test can prove how the bridge
          // introduces a tool to the model, not only that it is listed.
          descriptions: Object.fromEntries(
            (tools?.tools ?? [])
              .filter((tool) => typeof tool.description === "string")
              .map((tool) => [String(tool.name), String(tool.description)]),
          ),
          // The schema each tool was listed with: what the model calls it through, so a
          // test can prove the host's own schema survived the crossing.
          schemas: Object.fromEntries((tools?.tools ?? []).map((tool) => [String(tool.name), tool.inputSchema])),
        })
      } catch (error) {
        log({ ev: "mcp-error", name, error: String(error) })
      }
    })()
  }
}

/** How long after the reply this session open delays spawning its declared MCP servers. */
function mcpSpawnDelay(method: "new" | "load"): number | undefined {
  const delay = script.mcpSpawnDelayMs
  return typeof delay === "number" ? delay : delay?.[method]
}

/** How long after the reply this session open exits the child, when the script asks. */
function exitAfterOpen(method: "new" | "load"): number | undefined {
  const delay = script.exitAfterOpenMs
  return typeof delay === "number" ? delay : delay?.[method]
}

/** Schedules the one exit a script asks for after a matching session open answered. */
function exitAfterOpenReply(method: "new" | "load"): void {
  const delay = exitAfterOpen(method)
  if (delay === undefined) return
  // One shot across respawned children, so the replacement after the crash keeps running.
  if (counter("exit-after-open") !== 0) return
  setTimeout(() => {
    log({ ev: "exit", code: 1 })
    process.exit(1)
  }, delay)
}

/** The one MCP server to call, by name or the only one spawned. */
function mcpPick(server: string | undefined): McpChild | undefined {
  if (server !== undefined) return mcps.get(server)
  return mcps.values().next().value as McpChild | undefined
}

interface Step {
  readonly text?: string
  readonly thought?: string
  /** A title Vibe reports through `session_info_update`. */
  readonly title?: string
  /** Vibe's copy of the user's message: what it accepted, and what it replays. */
  readonly accept?: string
  /** The journal entry an `accept` step belongs to, shared by its chunks. */
  readonly messageId?: string
  readonly call?: {
    readonly id: string
    readonly tool: string
    readonly input?: unknown
    readonly status?: string
    /** Display content of the announcement, as a terminal-first tool call carries it. */
    readonly text?: string
    /** `rawOutput` of the announcement: a string, or a shell's stdout/stderr/output. */
    readonly rawOutput?: unknown
  }
  readonly update?: {
    readonly id: string
    readonly status?: string
    readonly text?: string
    readonly kind?: string
    /** The update's `_meta`: Vibe repeats the tool name on every update of a native call. */
    readonly meta?: { readonly tool_name?: string; readonly effect_kind?: string }
    readonly locations?: ReadonlyArray<{ readonly path: string; readonly _meta?: { readonly type: string } }>
    /** The `rawOutput.error` shorthand: the string Vibe puts under `error`. */
    readonly error?: string
    /** The whole `rawOutput`, when the update needs more than that shorthand. */
    readonly rawOutput?: unknown
    readonly withInput?: { readonly tool: string; readonly input: unknown }
  }
  /**
   * One update of Vibe's own compaction checkpoint (`_projector.py:468-515`), which the
   * runtime projects as a `tool_call` while the summary runs and a `tool_call_update` when it
   * settles, both carrying `_meta.checkpoint_kind` and no `_meta.tool_name`
   * (`vibe/acp/session_updates.py:813-849`). `rawOutput` names the details an outcome sends:
   * they travel in `rawOutput` on a `tool_call_update`, and in `rawInput` on a `tool_call`,
   * which is the one `carrier` scripts for a `session/load` replay of a settled checkpoint.
   * This is not `/compact`, which keeps its own scripted pair.
   */
  readonly checkpoint?: {
    readonly id: string
    readonly status?: string
    /** Which update carries it; the default follows the status. */
    readonly carrier?: "tool_call" | "tool_call_update"
    readonly rawOutput?: unknown
  }
  /**
   * One `plan` notification: the todo list Vibe keeps for the turn. Every entry
   * carries a `priority`, as Vibe's do: the ACP schema deserializes an entry without
   * one away, so a script that omits it reaches the plugin as an empty list.
   */
  readonly plan?: ReadonlyArray<{ readonly content: string; readonly status: string; readonly priority: string }>
  /** An unsolicited profile switch: Vibe re-pushes the whole selector. */
  readonly profile?: { readonly model?: string; readonly mode?: string }
  readonly usage?: Record<string, unknown>
  /**
   * Vibe's `_session/retrying` extension notice, sent mid-turn while it retries. A step
   * that names its own `sessionId` scripts a notice still on the wire from a session the
   * turn no longer serves, as a lineage restart leaves behind.
   */
  readonly retrying?: { readonly category: string; readonly detail: string; readonly sessionId?: string }
  readonly permission?: Ask
  readonly permissions?: ReadonlyArray<Ask>
  readonly backgroundPermission?: Ask
  /** One `elicitation/create` this script sends, as Vibe's `ask_user_question` does. */
  readonly elicitation?: {
    readonly message?: string
    readonly schema?: unknown
    readonly toolCallId?: string
  }
  /** A `tools/call` sent to a spawned MCP server; awaited, like Vibe's bridged call. */
  readonly mcpCall?: McpCall
  /** The same call, started without awaiting it. */
  readonly mcpCallAsync?: McpCall
  /** `notifications/cancelled` for the call sent with this input. */
  readonly mcpCancel?: unknown
  /** Kill a spawned MCP server, closing its transport to the plugin. */
  readonly mcpKill?: string | boolean
  readonly failPrompt?: string
  /** The code `failPrompt` answers with; `-32603` unless a test needs another one. */
  readonly failCode?: number
  /** The error's `data`, which a runtime may use to carry detail a caller must not keep. */
  readonly failData?: unknown
  /**
   * Arm the crash-left turn after this step, so the next prompt is refused exactly as
   * after a kill. The turn's teardown is what a later cancel sends, as Vibe forwards a
   * turn no prompt waits on.
   */
  readonly armStale?: {
    readonly refusals: number | "always"
    readonly teardown?: ReadonlyArray<Step>
    readonly teardownAt?: number
  }
  /** Start a grandchild that outlives this process, writing its pid there. */
  readonly spawnDescendant?: string
  /**
   * Hold the script here until the test writes that marker, resolved against the
   * state directory. A turn must not end on a guess at how long a loaded machine
   * needs to reach the state the next step depends on.
   */
  readonly gate?: string
  /** Exit with this code now, as a crashed runtime does. */
  readonly exit?: number
  readonly afterMs?: number
  readonly stop?: string
}

/** One config write a script refuses, after `after` matching writes have been let through. */
interface Refusal {
  readonly configId: string
  readonly value: string
  readonly after?: number
  /** How many writes are refused after that; absent refuses every one. */
  readonly times?: number
  /** The RPC error's own message and code, when the case is about them. */
  readonly message?: string
  readonly code?: number
  /** A line the runtime logs on stderr before it answers. */
  readonly stderr?: string
  /** Die right after the refusal, as a runtime that crashes then does. */
  readonly exit?: boolean
}

interface Script {
  /**
   * `entryLevels` is what the model's catalogue entry carries when it differs from the
   * selector's: `_meta` is wire data from another process, so a test can put something
   * other than a level name there.
   */
  readonly models?: ReadonlyArray<{
    readonly id: string
    readonly name?: string
    readonly thinking?: string[]
    readonly entryLevels?: readonly unknown[]
  }>
  readonly initialModels?: readonly string[]
  /**
   * The model the session opens on, when it is not the first one the script lists: Vibe
   * reports the shared user configuration's pick as the `model` option's `currentValue`,
   * and the list it advertises is never a promise that this pick comes first.
   */
  readonly activeModel?: string
  readonly account?: Record<string, unknown>
  readonly accountByModel?: Readonly<Record<string, Record<string, unknown>>>
  /**
   * The n-th `_account/read` of the script answers the n-th entry, and the last entry answers
   * every read after it. Vibe reads the account before a turn and again after it, so a script
   * that has to show the allowance moving through a turn says it here rather than in one
   * answer the two reads would share.
   */
  readonly accountByRead?: ReadonlyArray<NonNullable<Script["account"]>>
  readonly failAccount?: boolean
  readonly hangAccount?: boolean
  readonly hangAccountAfter?: number
  /**
   * Refuse one command line, every time, before the runtime's handler runs — as a session whose
   * own state refuses it does. A client that treats a refused command as done is then tellable
   * from one that tries it again on its next turn.
   */
  readonly failCommand?: { readonly command: string; readonly message: string }
  /**
   * What `/compact` answers (3.2.2's shape, `vibe/acp/utils.py:263-296`). The default is
   * a summary text; `missing` omits the completed update entirely and `empty` sends one
   * with no content, the two ways a runtime can finish without a usable summary.
   */
  readonly compact?: {
    readonly summary?: string
    readonly missing?: boolean
    readonly empty?: boolean
    /** Settle a different call first, carrying a decoy summary: correlation is by id, not text. */
    readonly decoy?: boolean
    /** Send the start update, then wait for `session/cancel` before answering cancelled. */
    readonly hold?: boolean
    /** Ignore `session/cancel` while held, as a runtime that drops it does. */
    readonly deaf?: boolean
    /** Send the completed summary, then hold the prompt until cancelled or the fixture's bound. */
    readonly holdAfterSummary?: boolean
  }
  /** Switch to this model, pushed unsolicited, before answering `_account/read`. */
  readonly switchOnAccount?: string
  readonly onCancel?: "hang" | "answer"
  /**
   * What the process does when stdin closes. The default exits, because a client that
   * stops talking to a runtime has ended the session. `"hang"` keeps the process alive
   * so only a kill ends it — the shape an unprovable teardown needs to be reachable.
   */
  readonly onStdinEof?: "exit" | "hang"
  /**
   * Take prompts without echoing them. Real Vibe journals the prompt and streams it back
   * as `user_message_chunk` before it does any work, so a silent script is the only way
   * to model the window in which dispatch is not yet acceptance. A prompt is journalled
   * with that echo, so a script that says nothing about history says nothing about it
   * either: whether Vibe journalled it is the test's to state, in `load.replay`.
   */
  readonly silent?: boolean
  /**
   * Advertise ACP's unstable `session/fork` capability. On by default, as Vibe 3.2.0
   * does; `false` models a runtime that only serves `session/load`.
   */
  readonly fork?: boolean
  /** Refuse every `session/fork` with this error, as a runtime that cannot name the boundary does. */
  readonly forkError?: { readonly code: number; readonly message: string }
  /** Refuse every `_rewind/to` with this error, as a runtime that does not serve the extension does. */
  readonly rewindError?: { readonly code: number; readonly message: string }
  /**
   * Ignore a `session/cancel` that arrives before the turn is running, as Vibe does while
   * no turn is active (`vibe/acp/session.py:40-43`). The ignored cancel is logged as
   * `cancel-dropped`, so a test can tell it from one that ended the turn.
   */
  readonly deafCancel?: boolean
  /**
   * Hold the acceptance echo until this marker exists in the state directory. The window
   * in which a cancel is too early is then the test's to open, never a race against the
   * fixture's own start-up. An array names one marker per prompt, `null` for a prompt
   * that echoes at once, so a later turn can be held while the earlier ones run.
   */
  readonly echoGate?: string | ReadonlyArray<string | null>
  /**
   * A turn a crash left running, as the runtime still reports it after `session/load`:
   * every prompt is refused with `A turn is already running` and `-32603`, raised before
   * the turn starts, so a refused prompt consumes no scripted turn and journals nothing.
   * A `session/cancel` starts the teardown, which takes `refusals` more prompts to
   * finish (`"always"`: a turn that never settles, so every attempt is refused).
   *
   * `teardown` is what that abandoned turn still sends once the cancel arrives, as steps
   * it emits on the same session. The runtime forwards a turn no prompt waits on as this
   * session's own updates (`vibe/acp/agent.py:857-861,898-901`), so a client receives its
   * chunks, tool calls and counters as if they belonged to whatever prompt is in flight.
   */
  readonly staleTurn?: {
    readonly refusals: number | "always"
    readonly teardown?: ReadonlyArray<Step>
    /**
     * Send `teardown` while answering this refused prompt (1-based) instead of only on the
     * cancel, so the update lands inside an attempt the client already issued.
     */
    readonly teardownAt?: number
  }
  readonly usage?: Record<string, number> | null
  /** One `PromptResponse.usage` per prompt, in order; overrides `usage`. */
  readonly usages?: ReadonlyArray<Record<string, number> | null>
  readonly lateUsage?: ReadonlyArray<Record<string, unknown> | null>
  /** How long after the reply a `lateUsage` snapshot is sent; defaults to 20 ms. */
  readonly lateUsageDelayMs?: number
  /**
   * Emit each assistant chunk once per `session/load` the same child has served,
   * as Vibe 3.2.0 does: every load leaves another forwarding session object
   * subscribed to the session id, so a reopen without a fresh child duplicates
   * the stream. Used to prove the plugin retires the child before reloading.
   */
  readonly loadLeak?: boolean
  /**
   * Model Vibe's MCP descriptor cache: the descriptor fingerprint (command, args and env
   * variable names, never env values) persists across fake children in the state directory.
   * A cache hit answers without spawning the stdio server, as Vibe does.
   */
  readonly mcpDescriptorCache?: boolean
  readonly stallInitializeMs?: number
  /**
   * Requests never answered: a method name, `session/set_config_option=<value>` for one
   * value, or `session/prompt=<command>` for a command a prompt runs. `hangOnce` is the same
   * for the first child of the state directory only.
   */
  readonly hang?: readonly string[]
  readonly hangOnce?: readonly string[]
  /**
   * Hang the first matching request in the whole state directory, whichever child serves it: a
   * request retried in a replacement child answers.
   */
  readonly hangFirst?: readonly string[]
  /**
   * `_rewind/to` applies the cut and then never answers, as a runtime that finished the undo and
   * froze before replying. `"drift"` also drops the entry before the target, so a replay
   * afterwards matches neither the state before the undo nor the cut that was asked for.
   */
  readonly rewindThenHang?: boolean | "drift"
  /** How long each named method waits before it is handled. */
  readonly delayMs?: Readonly<Record<string, number>>
  /**
   * Delay spawning the MCP servers a `session/new` or `session/load` declares until this
   * many ms after that reply, as Vibe's background discovery can run after the session
   * opens. A number applies to both; an object names them separately (`new`, `load`).
   * A server the session already carries in `mcps` is never spawned a second time.
   */
  readonly mcpSpawnDelayMs?: number | { readonly new?: number; readonly load?: number }
  /**
   * Exit the first child whose matching `session/new` or `session/load` answers, this many
   * ms after that reply, as a runtime that crashes before its bridge says hello. A number
   * applies to both; an object names them separately (`new`, `load`).
   */
  readonly exitAfterOpenMs?: number | { readonly new?: number; readonly load?: number }
  /**
   * `_meta.workspace_trust.status` on `session/new`, and on `session/load` unless that
   * names its own: what Vibe says about the session directory's trust, which decides
   * whether it loads `<cwd>/AGENTS.md` itself (vibe/acp/agent.py:1840-1851). Absent
   * sends no `_meta` at all, as a runtime that reports nothing.
   */
  readonly trust?: string
  readonly load?: {
    readonly error?: string
    /** The code `error` answers with; `-32603` unless a test needs another one. */
    readonly code?: number
    /** Fail only the first `session/load` this child serves, as a transient read does. */
    readonly errorOnce?: boolean
    readonly replay?: ReadonlyArray<Step>
    /** Send the cumulative counters after the reply instead of before it. */
    readonly usageAfterReply?: boolean
    /** The load's own trust status, when it differs from `trust`. */
    readonly trust?: string
    /**
     * Report no cumulative counters on this load at all, as a runtime that measured nothing
     * does. A client then has no baseline: what it may report about the turn it starts is
     * unknown rather than the session's whole history (ARCHITECTURE §3.6).
     */
    readonly omitCounters?: boolean
  }
  /** Answer a mode write with an error, as a runtime that refuses it does. */
  readonly rejectMode?: boolean
  /**
   * Refuse a config write of this id and value, as a runtime that cannot take the value
   * does. `after` lets that many matching writes through first, so a test can accept the
   * catalogue-loading write and refuse only the one that follows it. A list refuses every
   * write it names, so a switch and the restore that follows it can both be refused.
   */
  readonly refuseConfig?: Refusal | readonly Refusal[]
  /** Log a mode write but keep the old value, so the effective value disagrees. */
  readonly stickyMode?: boolean
  /** A mode write selects this model, as a profile switch on the mode does. */
  readonly modeSelectsModel?: string
  /**
   * A pick another process saved in the shared user configuration, which Vibe
   * reports to a session that has not written that field itself.
   */
  readonly inheritForeign?: { readonly model?: string; readonly thinking?: string }
  /** Answer a config write with no `configOptions`, so its effect is unverified. */
  readonly omitConfigOptions?: boolean
  /**
   * The id the level selector is advertised under. Vibe 3.2.0 keeps `thinking`; a test
   * renames it to prove the client resolves the selector by its `thought_level`
   * category rather than by that id (vibe/acp/utils.py:212-224).
   */
  readonly levelId?: string
  /**
   * Put each model's own levels on its model entry (`_meta.thinking_levels`), as Vibe
   * 3.2.0 does (vibe/acp/utils.py:190-208). Absent names them only on the selected
   * model, which is the runtime the client falls back to switching for.
   */
  readonly levelMeta?: boolean
  /** Advertise `promptCapabilities.image` on `initialize`; absent is text only. */
  readonly imageCapability?: boolean
  /**
   * Refuse `initialize` when the client advertises `clientCapabilities.elicitation`,
   * as a runtime that does not know the unstable ACP capability does.
   */
  readonly rejectElicitation?: boolean
  /**
   * Hang up right after refusing the capability: the refusal is the last thing this
   * runtime writes and the process ends with it, as a runtime that closes the connection
   * over a handshake field it does not know does. Anything written after it has no reader.
   */
  readonly closeOnElicitationReject?: boolean
  readonly turns?: ReadonlyArray<ReadonlyArray<Step>>
}

/** The only environment names this file ever records. */
const LOGGED_ENV = [
  "MISTRAL_API_KEY",
  "VIBE_HOME",
  "PATH",
  // The levers `"opencode"` mode sets on the real child (ARCHITECTURE §4.6).
  "VIBE_ENABLED_TOOLS",
  "VIBE_DISABLED_TOOLS",
  "VIBE_ENABLE_SUBAGENTS",
  "VIBE_ENABLE_BACKGROUND_PROCESSES",
  "VIBE_ENABLE_CONNECTORS",
  "VIBE_DISABLED_SKILLS",
] as const

const [scriptArg, logArg, stateArg] = process.argv.slice(2)
if (!scriptArg || !logArg || !stateArg) {
  process.stderr.write("usage: agent.ts <script.json> <log.jsonl> <stateDir>\n")
  process.exit(2)
}
// Rebound as constants, so the helpers below see three strings, not three options.
const scriptPath: string = scriptArg
const logPath: string = logArg
const stateDir: string = stateArg

const script = (await Bun.file(scriptPath).json()) as Script
const env: Record<string, unknown> = {}
for (const name of LOGGED_ENV) env[name] = process.env[name] === undefined ? null : "set"
writeFileSync(join(stateDir, "child-env.json"), JSON.stringify(env), "utf8")

const models = script.models?.length
  ? [...script.models]
  : [{ id: "test-model", name: "Test Model", thinking: ["low", "high"] }]
let currentModel = script.activeModel ?? models[0]!.id
let currentThinking = models.find((model) => model.id === currentModel)?.thinking?.[0]
let currentMode = "accept-edits"
let catalogLoaded = false
let cancelled = false
/** How many `_account/read` requests this process has answered, for `accountByRead`. */
let reads = 0
/**
 * Whether this process has a turn to cancel. Vibe's `cancel_prompt` returns before it
 * interrupts anything while no turn is active, so a cancel that arrives too early is
 * lost: `turn_active` only becomes true once `_run_turn` has started the turn.
 */
let turnActive = false
/** Whether a `session/prompt` is being served, so only its updates mark the turn active. */
let promptServing = false
/**
 * The turn a crash left running, while this fixture still reports it: `left` is how many
 * prompts a `session/cancel` still has to lose before the teardown finishes, and `armed`
 * says whether that cancel has arrived. Vibe retires the turn asynchronously, so the
 * prompts that arrive first are refused exactly as the runtime refuses them.
 */
let stale: { readonly refusals: number | "always"; left: number; armed: boolean; refused: number } | undefined
/** Sessions that wrote their own model or level, as Vibe scopes them per session. */
const wroteModel = new Set<string>()
const wroteThinking = new Set<string>()
/** How many times one `refuseConfig` write (`id=value`) has arrived. */
const refusals = new Map<string, number>()

/** The refusals a script names, as a list: one write, or several. */
function refusalList(named: Refusal | readonly Refusal[] | undefined): readonly Refusal[] {
  if (named === undefined) return []
  return "configId" in named ? [named] : named
}

/** How many `session/load` wrappers this child has opened per session id. */
const loads = new Map<string, number>()

function nextSessionId(): string {
  return `sess-${counter("session-index") + 1}`
}

/**
 * The command names this provider sends bare, lowercased the way the runtime lowercases
 * them (`.upstream/mistral-vibe/vibe/acp/commands/controller.py:123-135`). It executes a
 * prompt only when the prompt opens with one, and the user message it was sent never
 * enters the session's history: the handler answers from its own state.
 */
const COMMANDS: ReadonlySet<string> = new Set(["usage", "mcp", "reload", "log", "compact"])

/**
 * The command line a prompt is, when it is exactly one: the name, an optional argument,
 * and no second line. A prompt carrying more is a chat message whose first line happens
 * to open with a command, which is what the runtime answers with the model.
 */
function commandLine(text: string): string | undefined {
  const trimmed = text.trim()
  const name = /^\/(\S+)(?:\s[^\n]*)?$/.exec(trimmed)?.[1]?.toLowerCase()
  return name !== undefined && COMMANDS.has(name) ? trimmed : undefined
}

/** The text of an ACP prompt, joined from its text blocks. */
function promptText(prompt: unknown): string {
  let text = ""
  if (Array.isArray(prompt)) {
    for (const block of prompt) {
      const piece = (block as { text?: string }).text
      if (piece !== undefined) text += piece
    }
  }
  return text
}

/** One user message this fixture accepted: what the runtime journals, and what it replays. */
interface JournalEntry {
  readonly sessionId: string
  readonly messageId: string
  readonly text: string
}

const journalPath = join(stateDir, "journal.jsonl")

/** Every journal entry in the state directory, in the order the runtime accepted them. */
function readJournal(): JournalEntry[] {
  let raw: string
  try {
    raw = readFileSync(journalPath, "utf8")
  } catch {
    return []
  }
  const entries: JournalEntry[] = []
  for (const line of raw.split("\n")) {
    if (line.trim().length === 0) continue
    let entry: JournalEntry
    try {
      // SAFETY: every line is one `JournalEntry` this fixture's own acceptance appended.
      entry = JSON.parse(line) as JournalEntry
    } catch {
      // A half-written line the process died inside: no message was recorded for it.
      continue
    }
    entries.push(entry)
  }
  return entries
}

/** Every journal entry one session holds, in the order the runtime accepted them. */
function journalEntries(sessionId: string): JournalEntry[] {
  return readJournal().filter((entry) => entry.sessionId === sessionId)
}

/**
 * Replaces one session's journal, leaving every other session's entries in place. The
 * fake is one process per child and the tests drive branch operations between turns, so
 * this read-modify-write never races a concurrent prompt.
 */
function replaceJournal(sessionId: string, entries: ReadonlyArray<JournalEntry>): void {
  const kept = readJournal().filter((entry) => entry.sessionId !== sessionId)
  const lines = [...kept, ...entries].map((entry) => JSON.stringify(entry))
  writeFileSync(journalPath, lines.length === 0 ? "" : `${lines.join("\n")}\n`, "utf8")
}

/**
 * The history one session holds, as `session/load` replays it: one `user_message_chunk`
 * per user message the runtime journalled, under the id its echo carried. It lives in the
 * state directory, so a respawned child replays what the killed one accepted.
 */
function journal(sessionId: string): ReadonlyArray<Step> {
  return journalEntries(sessionId).map((entry) => ({ accept: entry.text, messageId: entry.messageId }))
}

/** Which child of this state directory this is, counted only for a script that needs it. */
const childIndex = script.hangOnce === undefined ? 0 : counter("hang-child")

function hung(method: string | undefined, value: string): boolean {
  const named = [...(script.hang ?? []), ...(childIndex === 0 ? (script.hangOnce ?? []) : [])]
  return named.some((entry) => entry === method || entry === `${method}=${value}`)
}

/** Whether this is the first request named in `hangFirst`, whichever child serves it. */
function hungFirst(method: string | undefined, value: string): boolean {
  const named = script.hangFirst ?? []
  if (!named.some((entry) => entry === method || entry === `${method}=${value}`)) return false
  const slot = `${method}=${value}`.replaceAll(/[^A-Za-z0-9_-]/g, "_")
  return counter(`hang-first-${slot}`) === 0
}

/** The next 0-based value of one counter in the state directory. */
function counter(name: string): number {
  // Each fake agent is its own process and two sessions may prompt at the same
  // moment, so a slot is claimed by creating it exclusively: exactly one process
  // can create `<name>.<n>`, and the first slot it wins is its index. A
  // read-modify-write on one file let two processes read the same value and both
  // serve the same scripted turn.
  const prefix = join(stateDir, name)
  for (let index = 0; ; index += 1) {
    try {
      writeFileSync(`${prefix}.${index}`, "", { flag: "wx" })
      return index
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") throw error
    }
  }
}

function log(entry: Record<string, unknown>): void {
  appendFileSync(logPath, JSON.stringify({ t: Date.now(), ...entry }) + "\n")
}

let nextId = 1
const waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()

function send(message: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n")
}

/** Answers the cancelled `/compact` its own stop reason, as Vibe's handler does. */
function compactCancelled(id: number | undefined): void {
  promptServing = false
  turnActive = false
  send({ id, result: { stopReason: "cancelled" } })
}

/**
 * Waits out one held `/compact` until a cancel arrives. The bound only keeps a broken
 * client from leaving the fixture stuck; `true` is the cancel that ends the prompt.
 */
async function holdCompact(deaf: boolean | undefined): Promise<boolean> {
  const end = Date.now() + 5_000
  while ((deaf === true || !cancelled) && Date.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return cancelled
}

function notify(method: string, params: unknown): void {
  // Logged as it leaves, so a test can wait for the exact notification the plugin is
  // meant to have seen instead of sleeping on it.
  const update = (params as { update?: { sessionUpdate?: unknown } } | undefined)?.update?.sessionUpdate
  log({ ev: "send", method, ...(typeof update === "string" ? { update } : undefined) })
  send({ method, params })
}

function update(payload: Record<string, unknown>, sessionId: string): void {
  // The first update a prompt sends is what makes its turn cancellable, exactly as
  // `_run_turn` marks the turn active before it forwards anything.
  if (promptServing) turnActive = true
  // The compaction pair is logged whole: a test asserts the exact shape Vibe 3.2.2 puts
  // on the wire, including the call id that correlates the summary with its start.
  if (payload.title === "Compacting conversation history..." || payload.title === "Compacted conversation history") {
    log({ ev: "compact-update", sessionId, update: payload })
  }
  // A real Vibe child forwards an id's updates once per live wrapper around that
  // id, not once per id. `loadLeak` models the wrapper each `session/load` leaves
  // behind; a plugin that reopens in the same child makes the stream multiply.
  const copies =
    script.loadLeak === true && payload.sessionUpdate === "agent_message_chunk" ? (loads.get(sessionId) ?? 1) : 1
  for (let copy = 0; copy < copies; copy++) notify("session/update", { sessionId, update: payload })
}

/**
 * The abandoned turn's teardown, on the session it is being torn down in. The steps emit
 * synchronously, so the whole teardown is on the wire before this call returns.
 */
function emitTeardown(sessionId: string): void {
  const teardown = script.staleTurn?.teardown ?? []
  void runSteps(teardown, sessionId, undefined)
  log({ ev: "stale-teardown", updates: teardown.length })
}

/**
 * One `usage_update`. Every counter travels in `_meta`, which is where Vibe's extensions ride;
 * `cost` does not, because ACP gives the notification that field of its own
 * (`acp/schema.py:1587-1591`) and it is the charge Vibe priced itself rather than a count.
 */
function emitUsage(usage: Record<string, unknown>, sessionId: string): void {
  const { used, cost, ...meta } = usage
  update(
    {
      sessionUpdate: "usage_update",
      used: typeof used === "number" ? used : 0,
      size: 200_000,
      ...(cost === undefined ? undefined : { cost }),
      _meta: meta,
    },
    sessionId,
  )
}

function requestClient(method: string, params: unknown): Promise<unknown> {
  const id = nextId++
  send({ id, method, params })
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(id)
      reject(new Error(`${method} timed out`))
    }, 10_000)
    timer.unref?.()
    waiting.set(id, {
      resolve: (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      reject: (error) => {
        clearTimeout(timer)
        reject(error)
      },
    })
  })
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/**
 * Waits until `path` holds a value, polling it instead of assuming how long the
 * writer's cold start takes. Answers `false` at `capMs`, so a writer that never
 * arrives fails loudly rather than waits forever.
 */
async function waitForFile(path: string, capMs: number): Promise<boolean> {
  const until = Date.now() + capMs
  for (;;) {
    try {
      if (readFileSync(path, "utf8").trim() !== "") return true
    } catch {
      // Not written yet.
    }
    if (Date.now() >= until) return false
    await delay(5)
  }
}

/**
 * The `_meta` a `session/new` or `session/load` reply carries: Vibe reports the
 * directory's trust there (`workspace_trust`), and nothing at all when the script
 * names no status — which is how a runtime that reports nothing is modelled.
 */
function trustMeta(status: string | undefined): Record<string, unknown> {
  return status === undefined ? {} : { _meta: { workspace_trust: { status, details: null } } }
}

/** The `configOptions` Vibe advertises: model, thinking and the session mode. */
function configOptions(): unknown[] {
  const model = models.find((candidate) => candidate.id === currentModel) ?? models[0]!
  const visible = catalogLoaded
    ? models
    : models.filter((candidate) => (script.initialModels ?? []).includes(candidate.id))
  const options: unknown[] = [
    {
      type: "select",
      id: "model",
      name: "Model",
      category: "model",
      currentValue: currentModel,
      options: (visible.length > 0 ? visible : models).map((candidate) => ({
        value: candidate.id,
        name: candidate.name ?? candidate.id,
        // Vibe attaches the model's levels to its entry, so a client can show them
        // without switching to it: `[]` is a model that advertises none.
        ...(script.levelMeta === true
          ? { _meta: { thinking_levels: candidate.entryLevels ?? candidate.thinking ?? [] } }
          : {}),
      })),
    },
  ]
  const thinking = model.thinking ?? []
  if (thinking.length > 0) {
    options.push({
      type: "select",
      id: script.levelId ?? "thinking",
      name: "Thinking",
      // ACP's category for this selector; Vibe 3.2.0 sets it (vibe/acp/utils.py:219).
      category: "thought_level",
      currentValue: currentThinking ?? thinking[0],
      options: thinking.map((level) => ({ value: level, name: level })),
    })
  }
  options.push({
    type: "select",
    id: "mode",
    name: "Session Mode",
    category: "mode",
    currentValue: currentMode,
    options: [
      { value: "ask", name: "Ask" },
      { value: "accept-edits", name: "Accept edits" },
      { value: "smart-approve", name: "Smart approve" },
      { value: "auto-approve", name: "Auto approve" },
    ],
  })
  return options
}

/** A prompt that is cancelled either answers cancelled or is only ended by a kill. */
async function runSteps(steps: ReadonlyArray<Step>, sessionId: string, promptId: number | undefined): Promise<string> {
  for (const step of steps) {
    if (cancelled && script.onCancel !== "hang") return "cancelled"
    if (step.armStale !== undefined) {
      stale = {
        refusals: step.armStale.refusals,
        left: step.armStale.refusals === "always" ? 0 : step.armStale.refusals,
        armed: false,
        refused: 0,
      }
      continue
    }
    if (step.spawnDescendant !== undefined) {
      // A grandchild in the same containment as this process: the runtime's own
      // tree, which a crash of this process must not leave running.
      Bun.spawn([process.execPath, join(import.meta.dir, "hang.ts"), step.spawnDescendant], {
        stdout: "ignore",
        stderr: "ignore",
        stdin: "ignore",
        // The suite's own environment, so a grandchild that needs a temp directory lands
        // in the run root: `Bun.spawn` otherwise starts it from Bun's startup snapshot.
        env: process.env,
      })
      // Wait for the pid the grandchild writes instead of for a guess at how long
      // its cold start takes. This process must not exit, and let the containment
      // under test retire the grandchild, before that pid exists to be read.
      if (!(await waitForFile(step.spawnDescendant, 5_000))) {
        log({ ev: "descendant-timeout", path: step.spawnDescendant })
        process.exit(3)
      }
      // The rest of the step still runs, so a script's own `afterMs` is the window
      // in which the grandchild is observably alive: a fixed sleep here would be
      // one more guess at a timing the filesystem already answered.
    }
    if (step.gate !== undefined) {
      // The next step happens when the test writes the marker, not after a guess at
      // how long a loaded machine needs to reach it. A fixed `afterMs` here races the
      // test's own `waitFor`: the turn ends before the park it waits for exists, and
      // the bridged call arrives at a turn that is already over.
      const gate = isAbsolute(step.gate) ? step.gate : join(stateDir, step.gate)
      if (!(await waitForFile(gate, 10_000))) {
        log({ ev: "gate-timeout", gate: step.gate })
        return "cancelled"
      }
      log({ ev: "gate-open", gate: step.gate })
      continue
    }
    if (step.exit !== undefined) {
      log({ ev: "exit", code: step.exit })
      process.exit(step.exit)
    }
    if (step.afterMs !== undefined) {
      // A cancel during a step ends the turn here, as the real runtime does, so
      // the wait is polled instead of being one long sleep.
      const until = Date.now() + step.afterMs
      while (Date.now() < until) {
        if (cancelled && script.onCancel !== "hang") return "cancelled"
        await delay(Math.min(20, Math.max(1, until - Date.now())))
      }
    }
    if (step.text !== undefined) {
      const { text, messageId } = step
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text }, messageId }, sessionId)
      continue
    }
    if (step.thought !== undefined) {
      const { thought, messageId } = step
      update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: thought }, messageId }, sessionId)
      continue
    }
    if (step.title !== undefined) {
      update({ sessionUpdate: "session_info_update", title: step.title }, sessionId)
      continue
    }
    if (step.accept !== undefined) {
      emitAccept(step, sessionId)
      continue
    }
    if (step.call) {
      const call = step.call
      update(
        {
          sessionUpdate: "tool_call",
          toolCallId: call.id,
          title: call.tool,
          kind: "other",
          status: call.status ?? "in_progress",
          rawInput: call.input ?? {},
          ...(call.text === undefined
            ? {}
            : { content: [{ type: "content", content: { type: "text", text: call.text } }] }),
          ...(call.rawOutput === undefined ? undefined : { rawOutput: call.rawOutput }),
          _meta: { tool_name: call.tool },
        },
        sessionId,
      )
      continue
    }
    if (step.checkpoint !== undefined) {
      const checkpoint = step.checkpoint
      const status = checkpoint.status ?? "in_progress"
      const start = (checkpoint.carrier ?? (status === "in_progress" ? "tool_call" : "tool_call_update")) === "tool_call"
      // A `tool_call` carries its data in `rawInput` and never `rawOutput`: a start its context
      // numbers, a replay the details the checkpoint settled with
      // (`vibe/acp/session_updates.py:142-154`). Only a `tool_call_update` carries `rawOutput`.
      const details = checkpoint.rawOutput ?? { currentContextTokens: 118_000, threshold: 120_000 }
      update(
        {
          sessionUpdate: start ? "tool_call" : "tool_call_update",
          toolCallId: checkpoint.id,
          // The row's message while it runs, the settled one after it
          // (`_projector.py:468-515`).
          title: start ? "Compacting context" : "Context compacted",
          kind: "think",
          status,
          ...(start ? { rawInput: details } : undefined),
          ...(start || checkpoint.rawOutput === undefined ? undefined : { rawOutput: checkpoint.rawOutput }),
          _meta: { checkpoint_kind: "compaction" },
        },
        sessionId,
      )
      continue
    }
    if (step.plan) {
      update({ sessionUpdate: "plan", entries: step.plan }, sessionId)
      continue
    }
    if (step.profile) {
      const change = step.profile
      if (change.model !== undefined) {
        currentModel = change.model
        currentThinking = models.find((model) => model.id === change.model)?.thinking?.[0]
      }
      if (change.mode !== undefined) currentMode = change.mode
      // Vibe re-pushes the whole selector when its own agent changes, on its own
      // initiative: no reply is pending, so the client must notice the conflict.
      update({ sessionUpdate: "config_option_update", configOptions: configOptions() }, sessionId)
      continue
    }
    if (step.update) {
      const change = step.update
      update(
        {
          sessionUpdate: "tool_call_update",
          toolCallId: change.id,
          status: change.status ?? "in_progress",
          ...(change.kind === undefined ? undefined : { kind: change.kind }),
          ...(change.meta === undefined ? undefined : { _meta: change.meta }),
          ...(change.locations === undefined ? undefined : { locations: change.locations }),
          ...(change.withInput
            ? { rawInput: change.withInput.input, _meta: { tool_name: change.withInput.tool } }
            : {}),
          ...(change.text === undefined && change.error === undefined
            ? {}
            : { content: [{ type: "content", content: { type: "text", text: change.text ?? change.error ?? "" } }] }),
          ...(change.error === undefined ? {} : { rawOutput: { error: change.error } }),
          ...(change.rawOutput === undefined ? undefined : { rawOutput: change.rawOutput }),
        },
        sessionId,
      )
      continue
    }
    if (step.usage) {
      // `used` is Vibe's measurement of that call (input + output); the counters are
      // the cumulative `_meta`. A scripted step that omits `used` reports no measured
      // call, which is what Vibe sends before any call has run.
      emitUsage(step.usage, sessionId)
      continue
    }
    if (step.retrying !== undefined) {
      // An extension notification: the `_` prefix is what makes it one
      // (`vibe/acp/agent.py:478-481,905-914`).
      notify("_session/retrying", {
        sessionId: step.retrying.sessionId ?? sessionId,
        category: step.retrying.category,
        detail: step.retrying.detail,
      })
      continue
    }
    if (step.permission) {
      await ask(step.permission, sessionId)
      continue
    }
    if (step.elicitation !== undefined) {
      const request = {
        sessionId,
        ...(step.elicitation.toolCallId === undefined ? undefined : { toolCallId: step.elicitation.toolCallId }),
        mode: "form",
        message: step.elicitation.message ?? "User input required",
        requestedSchema:
          step.elicitation.schema ??
          {
            type: "object",
            properties: {
              q0: {
                type: "string",
                title: "Pick",
                description: "Pick A or B",
                oneOf: [
                  { const: "A", title: "A" },
                  { const: "B", title: "B" },
                ],
              },
            },
            required: ["q0"],
          },
      }
      try {
        const answer = await requestClient("elicitation/create", request)
        log({ ev: "elicitation-answer", answer })
      } catch (error) {
        log({ ev: "elicitation-error", error: String(error) })
      }
      continue
    }
    if (step.backgroundPermission) {
      // Deliberately not awaited: the ask must still be outstanding when the next
      // step ends the prompt, which is the overlap under test.
      void ask(step.backgroundPermission, sessionId)
      continue
    }
    if (step.mcpCall !== undefined || step.mcpCallAsync !== undefined) {
      const call = (step.mcpCall ?? step.mcpCallAsync) as McpCall
      const mcp = mcpPick(call.server)
      const send = () => {
        if (!mcp) {
          log({ ev: "mcp-error", error: "no MCP server was spawned" })
          return Promise.resolve(undefined)
        }
        mcpCallIds.set(JSON.stringify(call.input), mcp.nextId)
        return mcpRequest(mcp, "tools/call", { name: call.tool, arguments: call.input ?? {} }).then(
          (result) => {
            log({ ev: "mcp-result", server: mcp.name, input: call.input, result })
            return result
          },
          (error: unknown) => {
            log({ ev: "mcp-error", server: mcp.name, error: String(error) })
            return undefined
          },
        )
      }
      if (step.mcpCall !== undefined) await send()
      else void send()
      continue
    }
    if (step.mcpCancel !== undefined) {
      const mcp = mcpPick(undefined)
      const requestId = mcpCallIds.get(JSON.stringify(step.mcpCancel))
      if (mcp && requestId !== undefined) mcpNotify(mcp, "notifications/cancelled", { requestId })
      continue
    }
    if (step.mcpKill !== undefined) {
      const name = step.mcpKill === true ? undefined : String(step.mcpKill)
      const mcp = mcpPick(name)
      if (mcp) {
        log({ ev: "mcp-kill", name: mcp.name })
        try {
          mcp.child.kill()
        } catch {
          // Already gone.
        }
      }
      continue
    }
    if (step.failPrompt !== undefined) {
      const error = { code: step.failCode ?? -32603, message: step.failPrompt }
      send(step.failData === undefined ? { id: promptId, error } : { id: promptId, error: { ...error, data: step.failData } })
      continue
    }
    if (step.permissions) {
      await Promise.all(step.permissions.map((permission) => ask(permission, sessionId)))
      continue
    }
    if (step.stop !== undefined) return step.stop
  }
  return "end_turn"
}

/**
 * The `user_message_chunk` one step stands for: the journal entry Vibe holds for a
 * message the user sent, emitted when it accepts the prompt and replayed by
 * `session/load`. Both a prompt and a replay go through this one step.
 */
function emitAccept(step: Step, sessionId: string): boolean {
  if (step.accept === undefined) return false
  update(
    {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: step.accept },
      messageId: step.messageId ?? "u1",
    },
    sessionId,
  )
  return true
}

/** One `session/request_permission`, answered or logged as failed. */
async function ask(permission: Ask, sessionId: string): Promise<void> {
  // Vibe sends the call id and nothing else: the client must have seen the
  // announcement to know what the request means.
  const required = (permission.scope ?? []).map((scope) => ({
    scope,
    invocation_pattern: "/elsewhere/target.txt",
    session_pattern: "/elsewhere/target.txt",
    label: `${scope} (/elsewhere/target.txt)`,
  }))
  const meta = required.length === 0 ? undefined : { required_permissions: required }
  const params = {
    sessionId,
    toolCall: {
      toolCallId: permission.id ?? "call-1",
      ...(permission.tool === undefined ? undefined : { _meta: { tool_name: permission.tool }, rawInput: permission.input }),
    },
    options: permission.options ?? [
      { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      {
        optionId: "allow_always",
        name: "Allow for remainder of this session",
        kind: "allow_always",
        ...(meta ? { _meta: meta } : undefined),
      },
      {
        optionId: "allow_always_permanent",
        name: "Always allow",
        kind: "allow_always",
        ...(meta ? { _meta: meta } : undefined),
      },
      { optionId: "reject_once", name: "Deny", kind: "reject_once" },
    ],
  }
  try {
    const answer = await requestClient("session/request_permission", params)
    log({ ev: "permission-answer", id: permission.id, answer })
  } catch (error) {
    log({ ev: "permission-error", id: permission.id, error: String(error) })
  }
}

async function handle(line: string): Promise<void> {
  let message: Record<string, unknown>
  try {
    message = JSON.parse(line) as Record<string, unknown>
  } catch {
    return
  }
  const method = message.method as string | undefined
  const id = message.id as number | undefined
  const params = (message.params ?? {}) as Record<string, unknown>

  if (method === undefined && id !== undefined) {
    const waiter = waiting.get(id)
    if (!waiter) return
    waiting.delete(id)
    if (message.error) waiter.reject(new Error(JSON.stringify(message.error)))
    else waiter.resolve(message.result)
    return
  }

  // A prompt hangs by the command it runs, so `/compact` can be held while an ordinary
  // message is answered; the logged prompt keeps it in the harness's prompt list.
  const hangValue =
    method === "session/prompt" ? (commandLine(promptText(params.prompt)) ?? "") : String(params.value)
  if (hung(method, hangValue) || hungFirst(method, hangValue)) {
    log(
      method === "session/prompt"
        ? { ev: "recv", method, sessionId: params.sessionId, prompt: params.prompt, value: hangValue, hung: true }
        : { ev: "recv", method, value: params.value, hung: true },
    )
    return
  }
  const wait = script.delayMs?.[method ?? ""]
  if (wait !== undefined) await delay(wait)

  switch (method) {
    case "initialize": {
      log({ ev: "recv", method, clientInfo: params.clientInfo, capabilities: params.clientCapabilities })
      if (script.stallInitializeMs) await delay(script.stallInitializeMs)
      // A runtime whose schema predates the unstable ACP elicitation capability refuses
      // the handshake instead of ignoring the field. The client must still serve.
      // SAFETY: the fixture logs and inspects the request's `clientCapabilities` verbatim;
      // this is the one capability the suite asks about.
      const advertised = (params.clientCapabilities as { elicitation?: unknown } | undefined)?.elicitation
      if (script.rejectElicitation === true && advertised !== undefined) {
        log({ ev: "initialize-rejected", reason: "unknown capability elicitation" })
        send({ id, error: { code: -32602, message: "Invalid params: unknown capability `elicitation`" } })
        if (script.closeOnElicitationReject === true) {
          // The pipe goes with the capability: the refusal is the last thing written here,
          // so a retry issued afterwards is answered by nobody.
          log({ ev: "connection-closed", reason: "initialize rejected over elicitation" })
          process.exit(0)
        }
        return
      }
      send({
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            promptCapabilities: {
              image: script.imageCapability === true,
              audio: false,
              embeddedContext: false,
            },
            // A session can be reopened, which is what §3.1 relies on; the fork
            // capability is ACP's unstable one, and a case can withhold it.
            ...(script.fork === false
              ? { loadSession: true }
              : { loadSession: true, sessionCapabilities: { fork: {} } }),
          },
          authMethods: [],
          agentInfo: { name: "fake-vibe", version: "0.0.0" },
        },
      })
      return
    }
    case "session/new": {
      cancelled = false
      turnActive = false
      const sessionId = nextSessionId()
      loads.set(sessionId, 1)
      log({ ev: "recv", method, cwd: params.cwd, mcpServers: params.mcpServers, sessionId, model: currentModel })
      // Vibe spawns every declared MCP server when the session opens, or its background
      // discovery can do so after `session/new` has answered.
      const mcpServers = params.mcpServers
      const mcpDelay = mcpSpawnDelay("new")
      if (mcpDelay === undefined) mcpSpawnAll(mcpServers)
      // A new session starts on Vibe's own default mode, not on this provider's.
      currentMode = "accept-edits"
      update({ sessionUpdate: "usage_update", used: 0, size: 200_000, _meta: { promptTokens: 0, completionTokens: 0 } }, sessionId)
      send({ id, result: { sessionId, configOptions: configOptions(), ...trustMeta(script.trust) } })
      if (mcpDelay !== undefined) setTimeout(() => mcpSpawnAll(mcpServers), mcpDelay)
      exitAfterOpenReply("new")
      return
    }
    case "session/load": {
      cancelled = false
      turnActive = false
      const sessionId = String(params.sessionId)
      loads.set(sessionId, (loads.get(sessionId) ?? 0) + 1)
      log({ ev: "recv", method, cwd: params.cwd, mcpServers: params.mcpServers, sessionId, pid: process.pid })
      // The crash left this session's own turn active, and the load reports the session
      // with it still running (`vibe/app_server/session.py:392`).
      if (script.staleTurn !== undefined) {
        stale = {
          refusals: script.staleTurn.refusals,
          left: script.staleTurn.refusals === "always" ? 0 : script.staleTurn.refusals,
          armed: false,
          refused: 0,
        }
      }
      const mcpServers = params.mcpServers
      const mcpDelay = mcpSpawnDelay("load")
      if (mcpDelay === undefined) mcpSpawnAll(mcpServers)
      if (script.load?.error) {
        // `errorOnce` is durable: the state directory remembers the attempt, so a
        // replacement child starts with the retry rather than the same failure.
        const attempt = counter(`load-attempt-${sessionId.replaceAll(/[^A-Za-z0-9_-]/g, "_")}`)
        if (script.load.errorOnce !== true || attempt === 0) {
          send({ id, error: { code: script.load.code ?? -32603, message: script.load.error } })
          if (mcpDelay !== undefined) setTimeout(() => mcpSpawnAll(mcpServers), mcpDelay)
          return
        }
      }
      const usage = () =>
        update(
          { sessionUpdate: "usage_update", used: 0, size: 200_000, _meta: { promptTokens: 900, completionTokens: 100 } },
          sessionId,
        )
      // The cumulative counters and the history replay both arrive *during* the
      // load, which is what the client has to suppress. `usageAfterReply` moves the
      // counters past the reply, which is the other legal order.
      if (script.load?.usageAfterReply !== true && script.load?.omitCounters !== true) usage()
      // What this session holds: the steps the script names, or the journal this fixture
      // wrote as it accepted prompts. A command prompt is not in that journal, exactly as
      // the runtime's own history does not hold it.
      for (const step of script.load?.replay ?? journal(sessionId)) {
        if (emitAccept(step, sessionId)) continue
        // A reply keeps its entry id from the live stream to the replay (`messageId`).
        if (step.text !== undefined) {
          const { text, messageId } = step
          update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text }, messageId }, sessionId)
        }
        if (step.thought !== undefined) {
          const { thought, messageId } = step
          update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: thought }, messageId }, sessionId)
        }
        if (step.call) {
          update(
            {
              sessionUpdate: "tool_call",
              toolCallId: step.call.id,
              title: step.call.tool,
              kind: "other",
              status: "completed",
              rawInput: step.call.input ?? {},
              _meta: { tool_name: step.call.tool },
            },
            sessionId,
          )
        }
      }
      send({ id, result: { configOptions: configOptions(), ...trustMeta(script.load?.trust ?? script.trust) } })
      if (mcpDelay !== undefined) setTimeout(() => mcpSpawnAll(mcpServers), mcpDelay)
      if (script.load?.usageAfterReply === true && script.load?.omitCounters !== true) usage()
      exitAfterOpenReply("load")
      return
    }
    case "session/fork": {
      if (script.forkError !== undefined) {
        log({ ev: "recv", method, sessionId: params.sessionId, error: script.forkError.code })
        send({ id, error: script.forkError })
        return
      }
      const source = String(params.sessionId)
      const entries = journalEntries(source)
      if (entries.length === 0) {
        send({ id, error: { code: -32603, message: `Session not found: ${source}` } })
        return
      }
      // Vibe 3.2.0's ACP `ForkSessionRequest` has no `messageId`: the router
      // drops unknown top-level fields and forwards only `_meta` to the
      // handler's **kwargs. Read it there so the fixture fails when the plugin
      // only sends the top-level field, as Vibe would fork the whole session.
      // SAFETY: the plugin writes this bag, and a case that sends another shape is
      // testing that the plugin's own encoder is read as Vibe reads it.
      const meta = params._meta as { messageId?: string } | undefined
      const messageId = meta?.messageId
      const at = messageId === undefined ? entries.length - 1 : entries.findIndex((entry) => entry.messageId === messageId)
      if (at < 0) {
        send({ id, error: { code: -32602, message: `message not found: ${messageId}` } })
        return
      }
      const sessionId = nextSessionId()
      for (const entry of entries.slice(0, at + 1)) {
        appendFileSync(journalPath, JSON.stringify({ ...entry, sessionId }) + "\n", "utf8")
      }
      log({ ev: "recv", method, sessionId, source, messageId, _meta: params._meta })
      send({
        id,
        result: { sessionId, configOptions: configOptions(), ...trustMeta(script.trust) },
      })
      return
    }
    case "session/close": {
      log({ ev: "recv", method, sessionId: params.sessionId })
      send({ id, result: {} })
      return
    }
    case "_rewind/preview": {
      log({ ev: "recv", method, sessionId: params.sessionId, messageId: params.messageId })
      send({ id, result: { paths: [] } })
      return
    }
    case "_rewind/to": {
      if (script.rewindError !== undefined) {
        log({ ev: "recv", method, sessionId: params.sessionId, error: script.rewindError.code })
        send({ id, error: script.rewindError })
        return
      }
      const sessionId = String(params.sessionId)
      const messageId = String(params.messageId)
      const entries = journalEntries(sessionId)
      const at = entries.findIndex((entry) => entry.messageId === messageId)
      if (at < 0) {
        send({ id, error: { code: -32602, message: `message not found: ${messageId}` } })
        return
      }
      const removed = entries[at]!
      const cut = script.rewindThenHang === "drift" ? entries.slice(0, Math.max(0, at - 1)) : entries.slice(0, at)
      replaceJournal(sessionId, cut)
      log(
        script.rewindThenHang
          ? { ev: "recv", method, sessionId, messageId, restoreFiles: params.restoreFiles, hung: true }
          : { ev: "recv", method, sessionId, messageId, restoreFiles: params.restoreFiles },
      )
      if (script.rewindThenHang) return
      send({
        id,
        result: { messageContent: removed.text, restoreErrors: [], restoredPaths: [] },
      })
      return
    }
    case "session/set_config_option": {
      const configId = String(params.configId)
      const value = String(params.value)
      const sessionId = String(params.sessionId)
      log({ ev: "config", configId, value })
      const refuse = refusalList(script.refuseConfig).find(
        (entry) => entry.configId === configId && entry.value === value,
      )
      if (refuse !== undefined) {
        const key = `${configId}=${value}`
        const seen = (refusals.get(key) ?? 0) + 1
        refusals.set(key, seen)
        const after = refuse.after ?? 0
        if (seen > after && seen <= after + (refuse.times ?? Number.POSITIVE_INFINITY)) {
          if (refuse.stderr !== undefined) {
            process.stderr.write(`${refuse.stderr}\n`)
            // The client reads the two pipes apart, so the line gets there first.
            await new Promise((resolve) => setTimeout(resolve, 200))
          }
          send({ id, error: { code: refuse.code ?? -32602, message: refuse.message ?? `${configId} refuses ${value}` } })
          if (refuse.exit) process.exit(1)
          return
        }
      }
      if (configId === "model") {
        catalogLoaded = true
        currentModel = value
        currentThinking = models.find((model) => model.id === value)?.thinking?.[0]
        wroteModel.add(sessionId)
      }
      const levelId = script.levelId ?? "thinking"
      if (configId === levelId) {
        currentThinking = value
        wroteThinking.add(sessionId)
      }
      if (configId === "mode") {
        if (script.rejectMode) {
          send({ id, error: { code: -32602, message: "invalid mode" } })
          return
        }
        if (!script.stickyMode) currentMode = value
        // A profile carries its own model, so switching the mode re-selects one:
        // the reply's full snapshot is what a client must verify.
        if (script.modeSelectsModel !== undefined) {
          currentModel = script.modeSelectsModel
          currentThinking = models.find((model) => model.id === currentModel)?.thinking?.[0]
        }
      }
      // Vibe keeps model and thinking in the shared user configuration, so a pick
      // another process saved becomes this session's effective value the moment it
      // writes anything -- unless it has written that field itself.
      const foreign = script.inheritForeign
      if (foreign?.model !== undefined && configId !== "model" && !wroteModel.has(sessionId)) {
        currentModel = foreign.model
        currentThinking = models.find((model) => model.id === currentModel)?.thinking?.[0]
      } else if (foreign?.thinking !== undefined && configId !== levelId && !wroteThinking.has(sessionId)) {
        currentThinking = foreign.thinking
      }
      send({ id, result: script.omitConfigOptions === true ? {} : { configOptions: configOptions() } })
      return
    }
    case "session/prompt": {
      if (stale !== undefined) {
        // `_run_turn` raises before the turn starts, so the prompt is not journalled, no
        // scripted turn is consumed, and nothing of it can reach the history. Once the
        // cancel has arrived, the teardown still has `left` prompts to lose.
        log({ ev: "recv", method, sessionId: params.sessionId, prompt: params.prompt })
        log({ ev: "stale-refused", sessionId: params.sessionId, prompt: params.prompt })
        stale.refused += 1
        // A teardown update that lands on an attempt already issued, rather than between
        // two of them: the teardown is asynchronous, so this is the arrival a client that
        // attributes by time cannot tell from a turn of its own.
        if (script.staleTurn?.teardownAt === stale.refused) emitTeardown(String(params.sessionId))
        send({ id, error: { code: -32603, message: "A turn is already running" } })
        if (stale.armed && stale.refusals !== "always") {
          stale.left -= 1
          if (stale.left <= 0) stale = undefined
        }
        return
      }
      cancelled = false
      turnActive = false
      promptServing = true
      const sessionId = String(params.sessionId)
      log({ ev: "recv", method, sessionId, prompt: params.prompt })
      const prompt = counter("prompt-index")
      const text = promptText(params.prompt)
      const command = commandLine(text)
      // Claimed before the echo: a prompt that reaches the model owns its scripted turn
      // even while this fixture is still holding the acceptance it would stream, which is
      // what a child killed inside that window must not shift for the one behind it.
      const turn = command === undefined ? counter("turn-index") : -1
      if (script.silent !== true) {
        // Vibe journals the user message when it accepts the prompt, before it runs any
        // work, and that journal is the session's history. A command is answered by the
        // runtime's own handler and never becomes a user message, so it stays out of it.
        const messageId = `u${counter("user-message") + 1}`
        if (command === undefined) {
          const entry: JournalEntry = { sessionId, messageId, text: text ?? "" }
          appendFileSync(journalPath, JSON.stringify(entry) + "\n", "utf8")
          log({ ev: "journal", sessionId, text: entry.text })
        }
        const gate = Array.isArray(script.echoGate) ? script.echoGate[prompt] : script.echoGate
        if (gate !== undefined && gate !== null) {
          // The turn is not running until Vibe starts it. Holding its first update leaves
          // that window open for the test, instead of ending it somewhere inside this
          // fixture's own start-up.
          log({ ev: "turn-pending" })
          const path = isAbsolute(gate) ? gate : join(stateDir, gate)
          if (!(await waitForFile(path, 10_000))) log({ ev: "echo-timeout", gate })
        }
        update(
          {
            sessionUpdate: "user_message_chunk",
            content: { type: "text", text: text ?? "" },
            messageId,
          },
          sessionId,
        )
      }
      if (command !== undefined) {
        // The runtime's command handler answers from its own state: no model call, no
        // scripted turn, and nothing counted against the session's counters.
        log({ ev: "command", sessionId, command })
        // A command the runtime refuses before its handler runs, as a session whose own state
        // refuses one does. Refused every time, so the fixture's answer never depends on which
        // process the client's next attempt reaches.
        if (script.failCommand !== undefined && script.failCommand.command === command) {
          promptServing = false
          turnActive = false
          send({ id, error: { code: -32603, message: script.failCommand.message } })
          return
        }
        if (command === "/compact") {
          // What 3.2.2 sends around the summary: a start update, then the summary itself
          // on the completed update whose `toolCallId` matches the start
          // (`vibe/acp/utils.py:263-296`). A pre-3.2.2 runtime ends with a length-only
          // detail; a script can also omit the completed update or its text.
          const call = `compact-${counter("compact")}`
          update(
            {
              sessionUpdate: "tool_call",
              toolCallId: call,
              title: "Compacting conversation history...",
              kind: "other",
              status: "in_progress",
              content: [
                {
                  type: "content",
                  content: {
                    type: "text",
                    text: "Automatic context management, no approval required. This may take some time...",
                  },
                },
              ],
            },
            sessionId,
          )
          if (script.compact?.hold === true) {
            // Vibe holds a compaction whose client has not answered yet; the cancel is what
            // ends it.
            if (await holdCompact(script.compact?.deaf)) {
              compactCancelled(id)
              return
            }
          }
          if (script.compact?.missing !== true) {
            if (script.compact?.decoy === true) {
              update(
                {
                  sessionUpdate: "tool_call_update",
                  toolCallId: `${call}-decoy`,
                  title: "Compacted conversation history",
                  status: "completed",
                  content: [
                    {
                      type: "content",
                      content: { type: "text", text: "Conversation context compacted" },
                    },
                  ],
                },
                sessionId,
              )
            }
            update(
              {
                sessionUpdate: "tool_call_update",
                toolCallId: call,
                title: "Compacted conversation history",
                status: "completed",
                content:
                  script.compact?.empty === true
                    ? []
                    : [
                        {
                          type: "content",
                          content: {
                            type: "text",
                            text: script.compact?.summary ?? "The conversation was compacted by Vibe.",
                          },
                        },
                      ],
              },
              sessionId,
            )
          }
          if (script.compact?.holdAfterSummary === true) {
            // The summary has reached the capture, but the prompt is still in flight. A
            // client that answers as soon as it has the text releases the session queue
            // while this `/compact` still runs.
            if (await holdCompact(script.compact?.deaf)) {
              compactCancelled(id)
              return
            }
          }
        } else {
          update(
            { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${command}: ok` } },
            sessionId,
          )
        }
        promptServing = false
        turnActive = false
        send({ id, result: { stopReason: "end_turn" } })
        return
      }
      const stopReason = await runSteps(script.turns?.[turn] ?? [], sessionId, id)
      if (script.onCancel === "hang" && cancelled) {
        // The fixture Vibe never answers and never exits: only the tree kill ends
        // it, which is what the cancel and abort tests measure.
        log({ ev: "hang" })
        await new Promise<void>(() => {})
      }
      const scripted = script.usages === undefined ? script.usage : script.usages[turn]
      const usage =
        scripted === null ? undefined : (scripted ?? { inputTokens: 11, outputTokens: 3, totalTokens: 14 })
      // The reply ends the turn: a cancel that arrives after it has nothing to interrupt.
      promptServing = false
      turnActive = false
      send({ id, result: { stopReason, ...(usage === undefined ? undefined : { usage }) } })
      // Vibe does not wait for its last `usage_update` to reach the client, so the
      // one a turn ends on can follow the reply that turn already answered with.
      const late = script.lateUsage?.[turn]
      if (late) {
        await delay(script.lateUsageDelayMs ?? 20)
        emitUsage(late, sessionId)
        log({ ev: "late-usage", meta: late })
      }
      return
    }
    case "session/cancel": {
      // The cancel is what ends a stale turn; the teardown it starts is asynchronous, so
      // the prompts that arrive before it finishes are still refused. The turn nobody
      // waits on keeps reporting as it is torn down, on this very session
      // (`vibe/acp/agent.py:857-861,898-901`).
      if (stale !== undefined) {
        stale.armed = true
        emitTeardown(String(params.sessionId))
      }
      // Vibe ignores a cancel while no turn is active (`vibe/acp/session.py:40-43`), so a
      // client that cancels before its prompt reached the turn loses the cancel entirely.
      if (script.deafCancel === true && !turnActive) {
        log({ ev: "cancel-dropped" })
        return
      }
      cancelled = true
      log({ ev: "cancel" })
      return
    }
    case "_account/read": {
      log({ ev: "recv", method, sessionId: params.sessionId, model: currentModel })
      if (script.switchOnAccount !== undefined && currentModel !== script.switchOnAccount) {
        currentModel = script.switchOnAccount
        currentThinking = models.find((model) => model.id === script.switchOnAccount)?.thinking?.[0]
        update({ sessionUpdate: "config_option_update", configOptions: configOptions() }, String(params.sessionId))
      }
      if (script.hangAccount || reads >= (script.hangAccountAfter ?? Infinity)) return
      if (script.failAccount) {
        send({ id, error: { code: -32603, message: "account unavailable" } })
        return
      }
      // Vibe builds the view from the session's *active* model, so a per-model
      // answer is what a stale lookup would read from the previous selection.
      const byModel = script.accountByModel?.[currentModel]
      // Every read is counted, so a script that says the allowance moved between two
      // reads says which one it means (the plugin reads again after a turn).
      const byRead = script.accountByRead?.[Math.min(reads, script.accountByRead.length - 1)]
      reads += 1
      send({
        id,
        result: byModel ??
          byRead ??
          script.account ?? {
            // The live 3.2.0 shape, with synthetic values: `planOffer` and `rateLimitAction`
            // sit beside the plan, the key view carries a `preview` and an `accessScope` beside
            // its scope, and the budget is the one reading §5 follows.
            status: "ready",
            plan: { kind: "chat", name: "INDIVIDUAL", title: "Pro" },
            planOffer: null,
            rateLimitAction: null,
            apiKey: { preview: "abcd1234", scope: "vibe", accessScope: "conversation" },
            budget: { usagePercentage: 12.5, resetAt: "2026-12-01T00:00:00Z", paygEnabled: false },
          },
      })
      return
    }
    default: {
      // A bare extension name is not an extension method on the wire: the ACP
      // router only routes `_`-prefixed methods, so this is what a wrong wire name
      // gets — a logged rejection, never an answer.
      log({ ev: "unsupported", method })
      if (id !== undefined) send({ id, error: { code: -32601, message: `fake agent does not implement ${method}` } })
    }
  }
}

log({ ev: "start", pid: process.pid })
let buffer = ""
process.stdin.setEncoding("utf8")
for await (const chunk of process.stdin) {
  // SAFETY: stdin is decoded as utf8 above, so every chunk it yields is a string.
  buffer += chunk as string
  let index = buffer.indexOf("\n")
  while (index >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (line) void handle(line)
    index = buffer.indexOf("\n")
  }
}
log({ ev: "stdin-eof" })
if (script.onStdinEof === "hang") {
  // Only a kill ends this process, which is what an unprovable teardown measures.
  await new Promise<void>(() => {})
}
process.exit(0)
