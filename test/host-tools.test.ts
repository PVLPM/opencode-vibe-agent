// The opt-in host-tool bridge (ARCHITECTURE §4.6, §3.9): the option surface,
// the bridge attach, the permission admission, the park registry with its
// in-turn resolution, the abandonment paths, and the wake ledger.
//
// Everything is deterministic: the fake agent spawns the real `bridge.mjs`
// from the `mcpServers` it is handed (as Vibe does), speaks MCP to it over
// stdio, and the parked `tools/call` is answered by the test driving the
// continuation request, exactly as OpenCode core would after executing the
// injected native tool.

import { describe, expect, test } from "bun:test"

import { copyFileSync, mkdtempSync, realpathSync, rmSync } from "node:fs"

import { createServer } from "node:net"

import { tmpdir } from "node:os"

import { join } from "node:path"

import type {
  LanguageModelV3CallOptions,
  LanguageModelV3FunctionTool,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
  LanguageModelV3ToolResultOutput,
} from "@ai-sdk/provider"

import { Effect, Option, Schema } from "effect"

import {
  AGENT_HEADER,
  BRIDGE_PREFIX,
  BRIDGE_SERVER,
  decideHostTools,
  KIND_HEADER,
  PROVIDER_ID,
  ROUTE_HEADER,
  SESSION_HEADER,
  STORAGE_SESSION,
  subagentSteer,
  bridgeRefusal,
  WAKE_CHANNEL,
} from "../src/config.ts"
import { bridgeEndpoint } from "../src/acp/bridge.ts"
import { bridgeBinaryOption, contextHook, type ContextEvent } from "../src/plugin.ts"
import { parseSettings, resolveOptions } from "../src/settings.ts"

import { VibeLanguageModel } from "../src/model/language-model.ts"

import { MAX_IMAGE_BYTES } from "../src/model/prompt.ts"

import { toolResultOf } from "../src/acp/sessions.ts"

import { running } from "../src/runtime/process.ts"
import { register } from "../src/runtime/router.ts"

import {
  BRIDGE_SCRIPT,
  HELD_SECOND_TURN,
  conversation,
  finish,
  harness,
  MemoryStorage,
  MemorySynthetic,
  parts,
  PASSED_TOOLS,
  text,
  toolCalls,
  toolResults,
  systemPrompt,
  userPrompt,
  waitFor,
  type Harness,
  type HarnessOptions,
  type LiveTurn,
  type Settled,
} from "./lib/harness.ts"

/** The wire name Vibe gives the bridged tool: `mcp_<sanitised server>.<tool>`. */
const BRIDGED = `mcp_${BRIDGE_SERVER.replaceAll(/[^A-Za-z0-9_]/g, "_")}.subagent`

const SUBAGENT_INPUT = { agent: "general", description: "probe", prompt: "do the thing" }

/** The wire name of a second bridged tool, so the park path is proven tool-agnostic. */
const BRIDGED_TODO = `mcp_${BRIDGE_SERVER.replaceAll(/[^A-Za-z0-9_]/g, "_")}.todowrite`
const TODO_INPUT = { todos: [{ content: "ship 0.2.0", status: "pending", priority: "high" }] }

/** One turn in which Vibe calls the bridged tool and the call is parked. */
const DELEGATE_TURN = [
  { call: { id: "c1", tool: BRIDGED, input: SUBAGENT_INPUT } },
  { permission: { id: "c1" } },
  { mcpCall: { tool: "subagent", input: SUBAGENT_INPUT } },
  { update: { id: "c1", status: "completed", text: "working in the background" } },
  { text: "delegated" },
]

/** One model call before a park and one after it, so a turn's usage has two halves. */
const USED = [
  { usage: { promptTokens: 1_000, completionTokens: 50, used: 1_050 } },
  { call: { id: "c1", tool: BRIDGED, input: SUBAGENT_INPUT } },
  { permission: { id: "c1" } },
  { mcpCall: { tool: "subagent", input: SUBAGENT_INPUT } },
  { usage: { promptTokens: 3_000, completionTokens: 80, used: 2_030 } },
]

/**
 * The script preamble of a park that outlives its own request: announce the bridged call,
 * admit it, then make the call without awaiting it — Vibe's own bridged call blocks its
 * turn, and this provider hands the stream off instead.
 */
const BRIDGED_CALL = [
  { call: { id: "c1", tool: BRIDGED, input: SUBAGENT_INPUT } },
  { permission: { id: "c1" } },
  { mcpCallAsync: { tool: "subagent", input: SUBAGENT_INPUT } },
]

/** A second, non-subagent tool, as an OpenCode MCP server or a plugin would add one. */
const TODO_TOOL = {
  type: "function" as const,
  name: "todowrite",
  description: "Replace the todo list",
  inputSchema: { type: "object", properties: { todos: { type: "array" } }, required: ["todos"] },
}

/** What a real request carries: native duplicates included, provider tools included. */
const PASSED: LanguageModelV3CallOptions["tools"] = [
  PASSED_TOOLS[0]!,
  { type: "function" as const, name: "bash", description: "shell", inputSchema: { type: "object" } },
  { type: "function" as const, name: "read", description: "read a file", inputSchema: { type: "object" } },
  { type: "function" as const, name: "task", description: "old name", inputSchema: { type: "object" } },
  TODO_TOOL,
  { type: "provider" as const, id: "opencode.docs", name: "docs", args: {} },
]

/**
 * The request OpenCode sends after it executed the injected native tool: the
 * history plus the tool result for the parked call's injected id. One call, or
 * several when the host carried more than one user message in between.
 */
function continuation(
  userText: string | readonly string[],
  toolCallId: string,
  output: LanguageModelV3ToolResultOutput,
): LanguageModelV3Prompt {
  const texts = typeof userText === "string" ? [userText] : userText
  return [
    ...texts.map((text) => ({ role: "user" as const, content: [{ type: "text" as const, text }] })),
    {
      role: "assistant",
      content: [{ type: "tool-call", toolCallId, toolName: "subagent", input: SUBAGENT_INPUT }],
    },
    { role: "tool", content: [{ type: "tool-result", toolCallId, toolName: "subagent", output }] },
  ]
}

/** The option id the fake was answered with for one call. */
function answered(h: Harness, id: string): string | undefined {
  const entry = h.entries("permission-answer").find((candidate) => candidate.id === id)
  if (!entry) return undefined
  const outcome = (entry.answer as { outcome?: { outcome?: string; optionId?: string } }).outcome
  return outcome?.optionId ?? outcome?.outcome
}

/** The shape of an injected host call's id (ARCHITECTURE §4.6). */
const HOST_CALL = /^[0-9a-z]{9}-host-\d+$/

/** What OpenCode's openai-chat Mistral-family normalisation does to tool call ids. */
function normalizedForMistral(id: string): string {
  return id.replace(/[^a-zA-Z0-9]/g, "").slice(0, 9).padEnd(9, "0")
}

/** The injected host tool-call of a live turn. */
function injected(turn: { parts: readonly { type: string; toolCallId?: string }[] }) {
  return turn.parts.find((part) => part.type === "tool-call" && part.toolCallId !== undefined && HOST_CALL.test(part.toolCallId))
}

/**
 * The cause and the fix every configuration error about a stray native tool ends with, as
 * `strayRan` and `strayAsked` word them (D4).
 */
const STRAY_CAUSE_FIX =
  "The denylist still holds for every name it lists, so this is a tool name it does not know (a newer Vibe's own) " +
  "or one a layer above it put back: an agent profile's enabled_tools, or an enforced organisation/admin config. " +
  "Remove that override; for a tool only a newer Vibe has, update this plugin."

/** What a declined call answers Vibe. */
const REJECTED = "rejected by the user. Do not call it again; carry on without it, or ask the user what to do."

/** The sentence a native call that ran earns, on the session error and on the toast. */
const ran = (tool: string) =>
  `vibe-agent: Vibe ran its own \`${tool}\` although this plugin switches Vibe's own tools off. ${STRAY_CAUSE_FIX}`

/** The sentence an ask for one earns: refused, nothing ran, then the same cause and fix. */
const asked = (tool: string) =>
  `vibe-agent: Vibe asked to run its own \`${tool}\` although this plugin switches Vibe's own tools off; it was refused and ` +
  `nothing ran. ${STRAY_CAUSE_FIX}`

/** The fences one turn made. A turn with none ran to its own end. */
function fences(h: Harness) {
  return h.events.filter((entry) => entry.event === "turn.fenced")
}

/** What reached a surface: the info a bridge leaves in the trace is not one (§3.11). */
function toasts(h: Harness) {
  return h.notified.filter((entry) => entry.level !== "info")
}

/** A turn the plugin stopped on this sentence: the stream error and the toast carry it. */
function surfaces(settled: Settled, h: Harness, message: string): void {
  // SAFETY: the harness hands back the error the turn threw, so its own message is this one.
  expect((settled.error as Error).message).toBe(message)
  expect(toasts(h)).toEqual([{ level: "error", message, options: { line: message.slice("vibe-agent: ".length) } }])
}

/** A turn that owed an error: its part lands first, and the finish is the failure's. */
function endsFailed(settled: Settled): void {
  const kinds = settled.parts.map((part) => part.type)
  expect(kinds.indexOf("tool-result")).toBeLessThan(kinds.indexOf("finish"))
  expect(parts(settled.parts, "finish").map((part) => part.finishReason)).toEqual([
    { unified: "other", raw: "failed" },
  ])
}

/** A turn nothing judged: its own reply, a clean stop, and no surface or fence. */
function endedClean(settled: Settled, h: Harness, said: string): void {
  expect(settled.error).toBeUndefined()
  expect(text(settled.parts)).toBe(said)
  expect(finish(settled.parts)?.finishReason).toEqual({ unified: "stop", raw: "end_turn" })
  expect(toasts(h)).toEqual([])
  expect(fences(h)).toEqual([])
}

/** How many host tool-calls a turn has injected so far. */
function hostCallCount(turn: { parts: readonly LanguageModelV3StreamPart[] }): number {
  return turn.parts.filter((part) => part.type === "tool-call" && HOST_CALL.test(part.toolCallId)).length
}

/** How many parks the plugin has injected, as its own notes recorded them. */
function parkInjected(h: Harness): number {
  return h.events.filter((entry) => entry.event === "park.injected").length
}

/**
 * The names the bridge offered Vibe for one request, with the harness still open so a
 * caller can look at its records. Every advertise scenario is this one request.
 */
async function advertised(
  hostTools: readonly string[],
  tools: LanguageModelV3CallOptions["tools"] = PASSED,
): Promise<{ h: Harness; names: string[] }> {
  const h = harness({ turns: [[{ text: "a" }]] }, { hostTools })
  await h.ready()
  await h.drive({ prompt: userPrompt("one"), tools })
  // SAFETY: the fake logs `tools` as the names it was offered, so this is that array.
  const names = await waitFor(() => h.entries("mcp-tools")[0]?.tools as string[] | undefined)
  return { h, names }
}

/**
 * The descriptions the bridge offered Vibe for one request, as the fake logged them for
 * `tools/list`: the harness driven once with `tools`, name → description.
 */
async function descriptions(tools: LanguageModelV3CallOptions["tools"]): Promise<Record<string, string>> {
  const h = harness({ turns: [[{ text: "a" }]] }, { hostTools: [] })
  await h.ready()
  await h.drive({ prompt: userPrompt("one"), tools })
  // SAFETY: the fake logs the descriptions it was handed, name → description.
  const described = await waitFor(() => h.entries("mcp-tools")[0]?.descriptions as Record<string, string> | undefined)
  await h.dispose()
  return described
}

/** Waits for the park to be injected into a live turn. */
async function parked(turn: { parts: Array<{ type: string; toolCallId?: string }> }): Promise<string> {
  // SAFETY: `injected` only matches a `tool-call`, the one part kind whose id is a string.
  await waitFor(() => (injected(turn) ? (injected(turn)!.toolCallId as string) : undefined))
  return injected(turn)!.toolCallId as string
}

/**
 * The diagnostic the plugin sent for the park it abandoned for `reason`, read from
 * its own decision record. The child cannot be the witness here: §3.5 terminates the
 * whole job as soon as a fence does not settle cleanly, and the bridge is a job
 * member, so the MCP reply a failed park carries is cut off before the bridge can
 * hand it back. The decision itself is recorded before any of that runs.
 */
async function abandonedWith(h: Harness, reason: string): Promise<string> {
  const entry = await waitFor(() =>
    h.events.find((event) => event.event === "park.abandoned" && String(event.data?.reason).includes(reason)),
  )
  return String(entry.data?.text ?? "")
}

/**
 * The preamble every admission scenario repeats: ready, one live turn, its injected
 * park. The harness is left open, so each test disposes of it in its own `finally`.
 */
async function parkedTurn(
  script: unknown = { turns: [DELEGATE_TURN] },
  options: HarnessOptions = { hostTools: ["subagent"] },
): Promise<{ h: Harness; turn1: LiveTurn; toolCallId: string }> {
  const h = harness(script, options)
  await h.ready()
  const turn1 = h.driveLive({ prompt: userPrompt("delegate this") })
  const toolCallId = await parked(turn1)
  return { h, turn1, toolCallId }
}

/** One `mcp-tools` entry: what the fake was offered, as it logged it. */
interface ToolsEntry {
  readonly tools?: string[]
  readonly schemas?: Record<string, Record<string, unknown>>
  readonly descriptions?: Record<string, string>
}

/** One `mcpServers` descriptor, as the fake logged the params it received. */
interface ServerEntry {
  readonly name?: string
  readonly command?: string
  readonly args?: string[]
  readonly env?: ReadonlyArray<{ readonly name?: string; readonly value?: string }>
}

/** The token the descriptor for one session carries, and nothing else may. */
function bridgeToken(entry: ServerEntry | undefined): string | undefined {
  return entry?.env?.find((variable) => variable.name === "VIBE_AGENT_BRIDGE_TOKEN")?.value
}

/** The MCP result the fake logged for the bridged call, if any. */
function mcpResult(
  h: Harness,
  index = 0,
): {
  content: Array<{ type?: string; text?: string; data?: string; mimeType?: string }>
  isError?: boolean
} {
  const entries = h.entries("mcp-result")
  expect(entries.length).toBeGreaterThan(index)
  return entries[index]!.result as {
    content: Array<{ type?: string; text?: string; data?: string; mimeType?: string }>
    isError?: boolean
  }
}

/** `mcpResult` once the fake has logged it: the answer a park record is waited on. */
async function mcpAnswer(h: Harness, index = 0) {
  await waitFor(() => (h.entries("mcp-result").length > index ? true : undefined))
  return mcpResult(h, index)
}

/**
 * The content blocks one tool-result output becomes, as the park replies with them. The
 * blocking cases are asked here directly: the rule is a pure function of the output, and
 * a byte-limit payload has no business travelling through a whole turn.
 */
function toolResultContent(block: Record<string, unknown>) {
  const prompt: LanguageModelV3Prompt = [
    { role: "user", content: [{ type: "text", text: "go" }] },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "host-1",
          toolName: "shot",
          output: { type: "content", value: [block] } as unknown as LanguageModelV3ToolResultOutput,
        },
      ],
    },
  ]
  return toolResultOf(prompt, "host-1")?.content
}

function wakeBlock(round: string): string {
  return `<background-result kind="subagent" sessionID="ses_child" state="completed" description="probe">${round}</background-result>`
}

/**
 * A restarted host: a second harness over the same storage, host tools off, with its
 * first turn already waiting. What the first host left in the session row is loaded by
 * the first turn this one drives, which is what the ledger cases are about.
 */
async function restarted(storage: MemoryStorage): Promise<Harness> {
  const revived = harness({ turns: [[{ text: "resumed" }], [{ text: "next" }]] }, { hostTools: [], storage })
  await revived.ready()
  return revived
}

/** Storage whose session row holds `msg_late` pending after two delivered messages. */
async function pendingAcrossReload(storage: MemoryStorage): Promise<void> {
  const first = harness({ turns: [[{ text: "one" }], [{ text: "two" }]] }, { hostTools: ["subagent"], storage })
  await first.ready()
  await first.drive({ prompt: userPrompt("one") })
  first.sessions.inboxEvent("session.inbox.enqueued", {
    sessionID: "session-1",
    inboxID: "msg_late",
    item: { type: "synthetic", payload: { metadata: { source: "subagent", childID: "ses_child" } } },
  })
  // An ordinary turn carries the pending id into the row.
  await first.drive({ prompt: conversation("one", "two") })
  await first.dispose()
}

describe("the hostTools option", () => {
  test("absent is the default, null and an empty array are off", () => {
    expect(decideHostTools(undefined)).toEqual({ mode: "default" })
    expect(decideHostTools(null)).toEqual({ mode: "off" })
    expect(decideHostTools([])).toEqual({ mode: "off" })
  })

  test("an explicit array is a deduped allowlist", () => {
    expect(decideHostTools(["subagent"])).toEqual({ mode: "allow", tools: ["subagent"] })
    expect(decideHostTools(["subagent", "subagent"])).toEqual({ mode: "allow", tools: ["subagent"] })
    expect(decideHostTools(["todowrite"])).toEqual({ mode: "allow", tools: ["todowrite"] })
  })

  test("a name Vibe has natively is a legal entry, because only the host's version is left", () => {
    // The child environment empties Vibe's own catalogue, so `bash` is not a duplicate there:
    // it is the only shell the session can call.
    expect(decideHostTools(["bash", "read"])).toEqual({ mode: "allow", tools: ["bash", "read"] })
  })

  test("a value that is not an array is refused", () => {
    expect(() => decideHostTools("subagent")).toThrow(/must be an array/)
    expect(() => decideHostTools([""])).toThrow(/non-empty string/)
    expect(() => decideHostTools([7])).toThrow(/non-empty string/)
  })
})

describe("the bridgeBinary option", () => {
  test("an explicit value must be an absolute path to an existing file, and the running process is never a fallback", () => {
    const env = { PATH: "" }
    // Absent: `node` on PATH, and nothing else — never this process's own executable.
    expect(bridgeBinaryOption(undefined, env)).toBeUndefined()
    expect(bridgeBinaryOption(null, env)).toBeUndefined()
    // Relative or nonexistent: refused at activation, not at spawn time deep in a session.
    expect(() => bridgeBinaryOption("node", env)).toThrow(/bridgeBinary.*not an absolute path/)
    expect(() => bridgeBinaryOption(join(tmpdir(), "vibe-agent-no-such-runtime"), env)).toThrow(/not an absolute path/)
    // A real absolute file is accepted, canonicalised exactly like `binary`.
    expect(bridgeBinaryOption(process.execPath, env)).toBe(realpathSync(process.execPath))
  })
})

/** The system block every case below forwards, and the user message that follows it. */
const SYSTEM = "You are OpenCode."

/** The exact seed a fresh session is prompted with: the render, written out. */
function seed(system: string): string {
  return [
    "<opencode-transcript>",
    "<opencode-system>",
    system,
    "</opencode-system>",
    "<user>",
    "hello",
    "</user>",
    "</opencode-transcript>",
  ].join("\n")
}

/**
 * The note every seed's `<opencode-system>` block opens with, as the model reads it: where
 * it runs, then how to reach OpenCode's tools while the bridge is on (§4.6). Written out
 * here because the text is the contract: it is the only place the model is told OpenCode
 * hosts it.
 */
const IDENTITY =
  "You are Mistral Vibe, running inside OpenCode: the user reads your replies and answers your approval requests " +
  "there, not in Vibe's terminal. OpenCode handles session titles, compaction and its own slash commands; Vibe's " +
  "terminal shortcuts do not apply, and Vibe's commands are the user's `/vibe-*` commands."
describe("the seed's host note", () => {
  // Live: the first view of the skill was this block's `<available_skills>`, nothing said
  // the ids there load through the bridge, so the parent decided the skill did not exist
  // and never called `mcp_opencode_host.skill`. The note lives in the block because that
  // is what the model reads first (§4.6). Live too, a session that never said OpenCode was
  // the host answered "/usage isn't a command this session supports", so the identity
  // paragraph is there with or without a bridge.
  test("the note stays out of the lineage: a later turn that extends the conversation is not re-seeded", async () => {
    const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]] }, { hostTools: [] })
    await h.ready()
    h.sessions.skillRegistered("vibe-agent-host-tools")
    await h.drive({ prompt: systemPrompt(SYSTEM, "hello") })
    await h.drive({
      prompt: [
        { role: "system", content: SYSTEM },
        { role: "user", content: [{ type: "text", text: "hello" }] },
        { role: "user", content: [{ type: "text", text: "again" }] },
      ],
    })
    // What the lineage check hashes is `keys` and `users`, and both are built from user
    // messages alone: the second request carries only the message Vibe has not seen.
    expect(h.prompts()).toHaveLength(2)
    expect(h.prompts()[1]).toBe("<user>\nagain\n</user>")
    await h.dispose()
  })
})

describe("the bridge attach", () => {
  test("hostTools on declares the private server with the token in env and the session in argv", async () => {
    const storage = new MemoryStorage()
    const h = harness({ turns: [[{ text: "a" }]] }, { hostTools: ["subagent"], storage })
    await h.ready()
    await h.drive({ prompt: userPrompt("one") })
    const created = h.entries("recv").find((entry) => entry.method === "session/new")
    // SAFETY: the fake logs the `mcpServers` it was sent, which are these descriptors.
    const servers = created?.mcpServers as ServerEntry[] | undefined
    expect(servers).toHaveLength(1)
    expect(servers![0]!.name).toBe(BRIDGE_SERVER)
    expect(String(servers![0]!.command)).toBe(process.execPath)
    const args = servers![0]!.args ?? []
    expect(args[0]).toContain("bridge.mjs")
    expect(args.some((arg) => arg.startsWith("--socket="))).toBe(true)
    expect(args.some((arg) => arg.startsWith("--session=session-1"))).toBe(true)
    // The token is a secret: it travels in the entry's environment, which a process
    // listing does not show, and never in argv.
    const token = bridgeToken(servers![0])
    expect(token).toMatch(/^[0-9a-f]{64}$/)
    expect(args.some((arg) => arg.startsWith("--token="))).toBe(false)
    expect(args.join(" ")).not.toContain(token!)
    // Vibe spawned it and was offered exactly the allowlisted tool, real name.
    await waitFor(() => (h.entries("mcp-tools").length > 0 ? true : undefined))
    expect(h.entries("mcp-spawn")).toHaveLength(1)
    expect(h.entries("mcp-tools")[0]!.tools).toEqual(["subagent", "parallel"])
    // One info line on the session's open says what was bridged: no toast, and the set
    // itself is what a report needs when a subagent sees a narrower one than its parent.
    expect(h.notified).toContainEqual({ level: "info", message: "tools.bridged session-1 subagent, parallel" })
    await h.dispose()

    // A reload declares the same server on session/load — with a token of that
    // generation, so a descriptor cached from the old one cannot authenticate.
    const revived = harness({ turns: [[{ text: "b" }]] }, { hostTools: ["subagent"], storage })
    await revived.ready()
    await revived.drive({ prompt: conversation("one", "two") })
    const loaded = revived.entries("recv").find((entry) => entry.method === "session/load")
    // SAFETY: as above, for the reload's own descriptor list.
    const loadedServers = loaded?.mcpServers as ServerEntry[] | undefined
    expect(loadedServers).toHaveLength(1)
    expect(loadedServers![0]!.name).toBe(BRIDGE_SERVER)
    expect(bridgeToken(loadedServers![0])).toMatch(/^[0-9a-f]{64}$/)
    expect(bridgeToken(loadedServers![0])).not.toBe(token)
    expect((loadedServers![0]!.args ?? []).some((arg) => arg.startsWith("--token="))).toBe(false)
    await revived.dispose()
  })

  test("a reopen in the same generation misses Vibe's descriptor cache and says hello again", async () => {
    const h = harness(
      {
        mcpDescriptorCache: true,
        turns: [[{ text: "one" }], [{ text: "two" }]],
      },
      { hostTools: [], idleTimeoutMs: 100 },
    )
    await h.ready()
    const first = await h.settle({ prompt: userPrompt("one") })
    expect(first.error).toBeUndefined()
    expect(await waitFor(() => (running() === 0 ? true : undefined), 10_000)).toBe(true)
    const second = await h.settle({ prompt: conversation("one", "two") })
    // With the cached descriptor Vibe never starts this generation's bridge for the
    // reopened session, so the plugin waits out its hello grace and refuses the turn.
    expect(second.error).toBeUndefined()
    expect(text(second.parts)).toBe("two")
    const created = h.entries("recv").find((entry) => entry.method === "session/new")
    const loaded = h.entries("recv").find((entry) => entry.method === "session/load")
    // SAFETY: the fake logs the `mcpServers` descriptor list it received on both session opens.
    const createdServers = created?.mcpServers as ServerEntry[] | undefined
    // SAFETY: the same logged descriptor list on the `session/load` request.
    const loadedServers = loaded?.mcpServers as ServerEntry[] | undefined
    expect(createdServers).toHaveLength(1)
    expect(loadedServers).toHaveLength(1)
    expect(loaded?.sessionId).toBe(created?.sessionId)
    expect(loadedServers![0]!.name).toBe(BRIDGE_SERVER)
    expect(loadedServers![0]!.args).not.toEqual(createdServers![0]!.args)
    expect(h.entries("mcp-cache-hit")).toHaveLength(0)
    for (const entry of [createdServers![0]!, loadedServers![0]!]) {
      const args = entry.args ?? []
      expect(args).toContain("--session=session-1")
      expect(args.some((arg) => arg.startsWith("--socket="))).toBe(true)
      const token = bridgeToken(entry)
      expect(token).toMatch(/^[0-9a-f]{64}$/)
      expect(args.join(" ")).not.toContain(token!)
    }
    // The second child spawned and connected its own bridge after the reopen.
    expect(h.entries("mcp-spawn")).toHaveLength(2)
    expect(await waitFor(() => (h.entries("mcp-tools").length >= 2 ? true : undefined))).toBe(true)
    expect(h.entries("mcp-tools")[1]!.tools).toEqual(["subagent", "parallel"])
    await h.dispose()
  })

  test("a listener that cannot bind is reported, and the turn is refused", async () => {
    // The endpoint is occupied by another listener, which is what a second OpenCode or a
    // stale host would do. The reason is reported for the plugin to log, and the turn is
    // refused instead of running a session with no tools.
    const name = "taken"
    const path = bridgeEndpoint(process.platform, tmpdir(), name).path
    const occupying = createServer(() => {})
    // Settled either way: a listener that cannot take this path would leave the test
    // hanging instead of failing on what it measured.
    const bound = await new Promise<Error | undefined>((resolve) => {
      occupying.once("error", resolve)
      occupying.listen(path, () => resolve(undefined))
    })
    expect(bound).toBeUndefined()
    try {
      const h = harness({ turns: [[{ text: "a" }]] }, { hostTools: ["subagent"], bridgeName: name })
      const reason = await h.ready()
      expect(reason).toBeDefined()
      expect(reason).toContain("could not listen")
      expect(reason).toContain(path)
      // Every tool is a bridged one, so the turn is refused before a child is started.
      const result = await h.settle({ prompt: userPrompt("one") })
      expect(String((result.error as Error).message)).toBe(bridgeRefusal("the bridge is not running"))
      expect(h.entries("start")).toEqual([])
      await h.dispose()
    } finally {
      await new Promise<void>((resolve) => occupying.close(() => resolve()))
    }
  })

  test("an explicit allowlist narrows that set, and names the host does not pass never appear", async () => {
    const { h, names } = await advertised(["todowrite", "codesearch"])
    expect(names).toEqual(["todowrite", "parallel"])
    await h.dispose()
  })

  test("the subagent steer takes one decision path: call at once, look the id up only after the error", () => {
    const steer = subagentSteer(true)
    // The background rule survives: it is the reason this steer exists at all.
    expect(steer).toContain("runs in the background")
    expect(steer).toContain("do not wait or poll for it")
    // `model`: both accepted forms and the pass-as-written rule. Live,
    // `vibe-agent/zai-glm-5-3-flash#high` was recorded exactly, so the variant form is
    // carried verbatim rather than stripped.
    expect(steer).toContain("`provider/model` or `provider/model#variant`")
    expect(steer).toContain("copy it into `model` exactly")
    expect(steer).toContain("leave `model` out")
    // The lookup is the retry, never the first move. Live, "when an id is unclear ... look
    // it up" sent a parent hunting for a `models` tool although the user had written all
    // three ids; the wording now ties the search to the refusal that earns it.
    const refusal = steer.indexOf("is not available.")
    expect(refusal).toBeGreaterThan(-1)
    expect(steer.indexOf("tools.opencode.models")).toBeGreaterThan(refusal)
    expect(steer).toContain("Only if the reply says")
    expect(steer).toContain("nothing started")
    // `agent`: a subagent and never a primary agent, which is what `Agent orchestrator
    // cannot run as a subagent` reported live.
    expect(steer).toContain("a primary agent fails")
    // The host's own words have to stay readable behind this prefix.
    expect(steer.length).toBeLessThan(1000)
    // The skill pointer moved to the seed's note, where the model reads it before it has
    // searched for anything.
    expect(steer).not.toContain("vibe-agent-host-tools")
  })

  test("a request whose tools carry no `subagent` says so once per session", async () => {
    const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]] }, { hostTools: [] })
    await h.ready()
    await h.drive({ prompt: userPrompt("one"), tools: [TODO_TOOL] })
    await h.drive({ prompt: conversation("one", "two"), tools: [TODO_TOOL] })
    // Delegation follows the host: without `subagent` in the passed set there is no
    // delegation tool at all, and silence would leave that invisible.
    const notes = h.events.filter((event) => event.event === "tools.no-delegation")
    expect(notes).toHaveLength(1)
    expect(notes[0]!.data).toEqual({ sessionID: "session-1", tools: ["todowrite"] })
    await h.dispose()
  })

  test("each advertised tool keeps the host's schema, and one without a schema gets an empty object", async () => {
    const schema = { type: "object", properties: { q: { type: "string" } }, required: ["q"] }
    const h = harness({ turns: [[{ text: "a" }]] }, { hostTools: [] })
    await h.ready()
    await h.drive({
      prompt: userPrompt("one"),
      tools: [
        { type: "function" as const, name: "codesearch", description: "search", inputSchema: schema },
        // A host descriptor that carries no schema at all: MCP still requires one.
        // SAFETY: a tool the host passes with no schema is the shape under test here.
        { type: "function" as const, name: "question", description: "ask" } as unknown as LanguageModelV3FunctionTool,
        // The same name twice: one entry, the first one wins.
        { type: "function" as const, name: "codesearch", description: "duplicate", inputSchema: schema },
      ],
    })
    // SAFETY: the entry the fake logged for `tools/list` is this shape.
    const listed = await waitFor(() => h.entries("mcp-tools")[0] as ToolsEntry | undefined)
    expect(listed.tools).toEqual(["codesearch", "question", "parallel"])
    expect(listed.schemas?.codesearch).toEqual(schema)
    expect(listed.schemas?.question).toEqual({ type: "object", properties: {} })
    expect(listed.descriptions?.codesearch).toBe("search")
    await h.dispose()
  })

  test("a tools/call for a name the session does not advertise is refused with an isError result", async () => {
    const h = harness(
      { turns: [[{ text: "a" }], [{ mcpCall: { tool: "nope", input: {} } }, { text: "done" }]] },
      { hostTools: [] },
    )
    await h.ready()
    // The served list is what makes the call a refusal rather than a park: only a call after
    // `tools/list` can name something this session does not advertise.
    await h.drive({ prompt: userPrompt("one"), tools: PASSED })
    await waitFor(() => (h.entries("mcp-tools").length > 0 ? true : undefined))
    await h.drive({ prompt: conversation("one", "two"), tools: PASSED })
    // ARCHITECTURE §4.6: "A call for a tool the session does not advertise is refused with an
    // `isError` result and a diagnostic, so a stale `tools/list` fails closed." A JSON-RPC
    // error becomes `mcp_transport_failed` in Vibe with the text dropped, so the model would
    // be told nothing it can act on.
    const result = await mcpAnswer(h)
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toContain("nope")
    expect(result.content[0]?.text).toContain("there is no tool \"nope\" here, so nothing ran")
    // Nothing carried the call: no native tool ran, and no park can be answered later.
    expect(h.entries("mcp-error")).toHaveLength(0)
    expect(h.sessions.parkCount).toBe(0)
    await h.dispose()
  }, 30_000)

  test("a host descriptor that cannot be an MCP tool is skipped, and the rest are kept", async () => {
    const tools = [
      // OpenCode's own MCP naming: letters, digits and underscores, so it passes.
      { type: "function" as const, name: "playwright_browser_screenshot", inputSchema: { type: "object" } },
      // A dot is not in MCP's name alphabet, so Vibe could never call it back.
      { type: "function" as const, name: "dot.name", inputSchema: { type: "object" } },
      { type: "function" as const, name: "bad_schema", inputSchema: { type: "string" } },
    ]
    const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]] }, { hostTools: [] })
    await h.ready()
    await h.drive({ prompt: userPrompt("one"), tools })
    await h.drive({ prompt: conversation("one", "two"), tools })
    const listed = await waitFor(() => h.entries("mcp-tools")[0]?.tools as string[] | undefined)
    // One bad descriptor must not empty the list, and must not be advertised either.
    expect(listed).toEqual(["playwright_browser_screenshot", "parallel"])
    const skipped = h.events.filter((event) => event.event === "tools.skipped")
    expect(skipped.map((event) => event.data?.name)).toEqual(["dot.name", "bad_schema"])
    expect(skipped.every((event) => typeof event.data?.reason === "string" && event.data.reason.length > 0)).toBe(true)
    await h.dispose()
  })
})

describe("a parked bridged call", () => {
  test("admission reads no policy, the call is injected without providerExecuted, and the in-turn continuation resolves it", async () => {
    const { h, turn1, toolCallId } = await parkedTurn()
    const call = toolCalls(turn1.parts).find((part) => part.toolCallId === toolCallId)!
    expect(call.providerExecuted).toBeUndefined()
    expect(call.toolName).toBe("subagent")
    expect(finish(turn1.parts)?.finishReason.unified).toBe("tool-calls")
    // The admission path performed zero policy reads and answered allow_once.
    expect(h.assertions).toHaveLength(0)
    expect(answered(h, "c1")).toBe("allow_once")
    expect(h.events.some((entry) => entry.event === "permission.admitted")).toBe(true)

    // OpenCode executed the native tool; the next request carries its result.
    const turn2 = await h.settle({
      prompt: continuation("delegate this", toolCallId, {
        type: "text",
        value: "child ses_123 is working in the background",
      }),
    })
    const first = await turn1.done
    expect(first.error).toBeUndefined()
    // The park resolved with exactly the native result, as an MCP result.
    const result = mcpResult(h)
    expect(result.isError).toBeUndefined()
    expect(result.content[0]!.text).toContain("ses_123")
    expect(h.events.some((entry) => entry.event === "park.resolved")).toBe(true)
    // The continuation stream carried the rest of the turn and its real finish.
    expect(text(turn2.parts)).toContain("delegated")
    expect(finish(turn2.parts)?.finishReason.unified).toBe("stop")
    // One session/prompt in all: the continuation never re-entered the queue.
    expect(h.prompts()).toHaveLength(1)
    await h.dispose()
  })

  test("a steer while a bridged call is parked does not cancel", async () => {
    // The continuation delivers a steer the same request also carries (§4.6), so the
    // parked turn must be left to answer it: cancelling here would drop the result.
    const { h, turn1, toolCallId } = await parkedTurn()
    h.sessions.inboxEvent("session.inbox.enqueued", {
      sessionID: "session-1",
      inboxID: "in_park",
      item: { type: "user", delivery: "steer", payload: {} },
    })
    expect(h.entries("cancel")).toHaveLength(0)
    expect(h.events.some((entry) => entry.event === "turn.steered")).toBe(false)
    const turn2 = await h.settle({
      prompt: continuation("delegate this", toolCallId, { type: "text", value: "child ses_9 is working" }),
    })
    await turn1.done
    expect(text(turn2.parts)).toContain("delegated")
    expect(h.entries("cancel")).toHaveLength(0)
    await h.dispose()
  })

  test("a revert while a bridged call is parked leaves the park to finish", async () => {
    // The running turn still holds the session queue, so a revert cannot cut the
    // journal under the parked call: the result must arrive, and the revert is
    // deferred to the next ordinary turn.
    const { h, turn1, toolCallId } = await parkedTurn()
    h.sessions.observeContext("session-1", [
      { id: "m1", role: "user", content: [{ type: "text", text: "delegate this" }] },
    ])
    await h.sessions.reverted({ sessionID: "session-1", to: "m1" })
    expect(h.entries("recv").filter((entry) => entry.method === "_rewind/to")).toHaveLength(0)

    const turn2 = await h.settle({
      prompt: continuation("delegate this", toolCallId, { type: "text", value: "child done" }),
    })
    await turn1.done
    expect(text(turn2.parts)).toContain("delegated")
    expect(h.events.some((entry) => entry.event === "park.resolved")).toBe(true)
    expect(h.prompts()).toHaveLength(1)
    expect(h.entries("recv").filter((entry) => entry.method === "_rewind/to")).toHaveLength(0)
    await h.dispose()
  })

  test("a revert while a fallback-seed turn is parked is still owed after that turn", async () => {
    const h = harness({ turns: [DELEGATE_TURN, [{ text: "after" }]] }, { hostTools: ["subagent"] })
    await h.ready()
    // With no session yet there is nothing to rewind, so the first turn owes the seed.
    await h.sessions.reverted({ sessionID: "session-1", to: "m1" })
    const turn1 = h.driveLive({ prompt: userPrompt("delegate this") })
    const toolCallId = await parked(turn1)
    await h.sessions.reverted({ sessionID: "session-1", to: "m1" })
    await h.settle({ prompt: continuation("delegate this", toolCallId, { type: "text", value: "child done" }) })
    await turn1.done

    await h.settle({ prompt: [...userPrompt("delegate this"), ...userPrompt("next")] })

    expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(2)
    await h.dispose()
  })

  test("a call that passed its ask is refused once a steer has closed the turn", async () => {
    // The steer lands between the admitted ask and the `tools/call` that would park it, so
    // the turn is already closing when the call arrives: injecting it would end a stream
    // the host is abandoning (§3.5, §4.6).
    const h = harness(
      {
        // A hung cancel is what keeps the fake's step list running past its own
        // cancelled check, so the call can arrive after the steer.
        onCancel: "hang",
        turns: [
          [
            { call: { id: "c1", tool: BRIDGED, input: SUBAGENT_INPUT } },
            { permission: { id: "c1" } },
            { gate: "park" },
            { mcpCallAsync: { tool: "subagent", input: SUBAGENT_INPUT } },
            { text: "a tail behind the steer" },
          ],
        ],
      },
      { hostTools: ["subagent"], cancelSettleMs: 100 },
    )
    await h.ready()
    const turn = h.driveLive({ prompt: userPrompt("delegate this") })
    await waitFor(() => h.entries("permission-answer")[0])
    h.sessions.inboxEvent("session.inbox.enqueued", {
      sessionID: "session-1",
      inboxID: "in_before_park",
      item: { type: "user", delivery: "steer", payload: {} },
    })
    expect(h.events.some((entry) => entry.event === "turn.steered")).toBe(true)
    // Released only after the turn started closing, so the ordering is the test's.
    h.open("park")
    // Whichever way the plugin decided, it decided once the call arrived.
    await waitFor(() =>
      h.events.some((entry) => entry.event === "park.refused" || entry.event === "park.injected") ? true : undefined,
    )
    expect(h.events.some((entry) => entry.event === "park.refused")).toBe(true)
    expect(hostCallCount(turn)).toBe(0)
    await h.dispose()
    await turn.done
  })

  test("the tool-calls finish carries the usage so far, and the continuation only the remainder", async () => {
    // One model call before the park and one after it. The stream that ends at the park
    // reports what the turn has already used, and the continuation reports its own
    // growth, so the turn is counted once (ARCHITECTURE §3.6, §4.6).
    const h = harness(
      {
        usages: [{ inputTokens: 3_000, outputTokens: 80 }],
        turns: [[...USED, { text: "delegated" }]],
      },
      { hostTools: ["subagent"] },
    )
    await h.ready()
    const turn1 = h.driveLive({ prompt: userPrompt("delegate this") })
    const toolCallId = await parked(turn1)
    const turn2 = await h.settle({
      prompt: continuation("delegate this", toolCallId, {
        type: "text",
        value: "child ses_123 is working in the background",
      }),
    })
    await turn1.done
    const ended = finish(turn1.parts)!
    expect(ended.finishReason.unified).toBe("tool-calls")
    // What the turn had already used when its stream ended at the park.
    expect(ended.usage.inputTokens.total).toBe(1_000)
    expect(ended.usage.outputTokens.total).toBe(50)
    // The continuation reports only what Vibe did after the park returned.
    expect(finish(turn2.parts)!.usage.inputTokens.total).toBe(2_000)
    expect(finish(turn2.parts)!.usage.outputTokens.total).toBe(30)
    // Neither snapshot carries a cache read, so each side states its whole prompt as the
    // non-cached part and the meter reads 3000 over the two streams — the turn once, with
    // no input counted twice and none reported as an empty context.
    expect(ended.usage.inputTokens.noCache).toBe(1_000)
    expect(finish(turn2.parts)!.usage.inputTokens.noCache).toBe(2_000)
    expect((ended.usage.inputTokens.noCache ?? 0) + (finish(turn2.parts)!.usage.inputTokens.noCache ?? 0)).toBe(3_000)
    await h.dispose()
  })

  test("a tool that is not `subagent` parks, injects and resolves through the same path", async () => {
    const h = harness(
      {
        turns: [
          [
            { call: { id: "c1", tool: BRIDGED_TODO, input: TODO_INPUT } },
            { permission: { id: "c1" } },
            { mcpCall: { tool: "todowrite", input: TODO_INPUT } },
            { text: "noted" },
          ],
        ],
      },
      { hostTools: [] },
    )
    await h.ready()
    const turn1 = h.driveLive({ prompt: userPrompt("plan it"), tools: PASSED })
    const toolCallId = await parked(turn1)
    const call = toolCalls(turn1.parts).find((part) => part.toolCallId === toolCallId)!
    expect(call.toolName).toBe("todowrite")
    expect(call.providerExecuted).toBeUndefined()
    expect(answered(h, "c1")).toBe("allow_once")
    expect(h.assertions).toHaveLength(0)

    const turn2 = await h.settle({
      prompt: [
        { role: "user", content: [{ type: "text", text: "plan it" }] },
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId, toolName: "todowrite", input: TODO_INPUT }],
        },
        {
          role: "tool",
          content: [
            { type: "tool-result", toolCallId, toolName: "todowrite", output: { type: "text", value: "2 todos" } },
          ],
        },
      ],
      tools: PASSED,
    })
    await turn1.done
    const result = mcpResult(h)
    expect(result.isError).toBeUndefined()
    expect(result.content[0]!.text).toBe("2 todos")
    expect(text(turn2.parts)).toContain("noted")
    expect(h.prompts()).toHaveLength(1)
    await h.dispose()
  })

  test("an image in a tool result crosses as an MCP image block", async () => {
    const { h, turn1, toolCallId } = await parkedTurn()
    await h.settle({
      prompt: continuation("delegate this", toolCallId, {
        type: "content",
        value: [
          { type: "text", text: "the screenshot" },
          { type: "file-data", data: "aGk=", mediaType: "image/png" },
        ],
      }),
    })
    await turn1.done
    const result = mcpResult(h)
    expect(result.content).toHaveLength(2)
    expect(result.content[1]).toEqual({ type: "image", data: "aGk=", mimeType: "image/png" })
    await h.dispose()
  })

  test("an `image-data` block crosses as an MCP image block", async () => {
    const { h, turn1, toolCallId } = await parkedTurn()
    await h.settle({
      prompt: continuation("delegate this", toolCallId, {
        type: "content",
        value: [{ type: "image-data", data: "aGk=", mediaType: "image/webp" }],
      }),
    })
    await turn1.done
    // The other base64 image shape in the AI SDK's union is the same bytes: it crosses too.
    expect(mcpResult(h).content[0]).toEqual({ type: "image", data: "aGk=", mimeType: "image/webp" })
    await h.dispose()
  })

  test("a tool-result image the prompt path would refuse keeps the placeholder", () => {
    // One quantum over the limit the prompt path enforces: Vibe would reject it there, and
    // a bridged call must degrade to a placeholder rather than fail whole.
    const oversized = "A".repeat(Math.ceil((MAX_IMAGE_BYTES + 3) / 3) * 4)
    expect(toolResultContent({ type: "file-data", data: oversized, mediaType: "image/png" })).toEqual([
      { type: "text", text: "[attachment: image/png]" },
    ])
    // 76-column wrapping is the common shape; Vibe's decoder refuses it, so it never
    // crosses as an image block either.
    expect(toolResultContent({ type: "file-data", data: "aGk=\naGk=", mediaType: "image/png" })).toEqual([
      { type: "text", text: "[attachment: image/png]" },
    ])
    // A URL is never fetched: the placeholder says what it is.
    expect(toolResultContent({ type: "image-url", url: "https://example.test/a.png" })).toEqual([
      { type: "text", text: "[attachment: https://example.test/a.png]" },
    ])
  })

  test("a stale call under the bridge prefix is refused, never streamed as a native call", async () => {
    const stale = `mcp_${BRIDGE_SERVER.replaceAll(/[^A-Za-z0-9_]/g, "_")}.stale`
    const h = harness(
      {
        turns: [
          [
            { call: { id: "c1", tool: stale, input: { x: 1 } } },
            { permission: { id: "c1" } },
            { text: "done" },
          ],
        ],
      },
      { hostTools: [] },
    )
    await h.ready()
    // The bridge's list is frozen at connect, so this tool is still in Vibe's hands even
    // though this request no longer passes it. Nothing may run, and it may not surface as
    // a provider-executed native call either.
    const parts = await h.drive({ prompt: userPrompt("one"), tools: PASSED })
    expect(toolCalls(parts).filter((part) => part.toolName === stale)).toHaveLength(0)
    expect(parts.some((part) => part.type === "tool-call" && part.providerExecuted === true)).toBe(false)
    expect(parts.some((part) => part.type === "tool-result")).toBe(false)
    expect(h.events.some((event) => event.event === "permission.refused")).toBe(true)
    expect(finish(parts)?.finishReason.unified).toBe("stop")
    expect(h.prompts()).toHaveLength(1)
    await h.dispose()
  })

  test("a native deny crosses back as an isError result, not a JSON-RPC error", async () => {
    const h = harness({ turns: [DELEGATE_TURN, DELEGATE_TURN] }, { hostTools: ["subagent"] })
    await h.ready()
    const turn1 = h.driveLive({ prompt: userPrompt("delegate this") })
    const toolCallId = await parked(turn1)
    await h.settle({
      prompt: continuation("delegate this", toolCallId, { type: "error-text", value: "Subagent denied: no rule allows it" }),
    })
    await turn1.done
    const denied = mcpResult(h)
    expect(denied.isError).toBe(true)
    expect(denied.content[0]!.text).toContain("Subagent denied")

    // A user decline (execution-denied) keeps the same shape on the next round.
    const turn2 = h.driveLive({ prompt: conversation("delegate this", "delegate again") })
    const secondId = await parked(turn2)
    await h.settle({
      prompt: continuation(["delegate this", "delegate again"], secondId, {
        type: "execution-denied",
        reason: "The user declined this tool call",
      }),
    })
    await turn2.done
    const declined = mcpResult(h, 1)
    expect(declined.isError).toBe(true)
    expect(declined.content[0]!.text).toContain("declined")
    await h.dispose()
  })

  test("a cancel mid-park fails the park closed and aborts the step", async () => {
    const h = harness({ turns: [DELEGATE_TURN] }, { hostTools: ["subagent"], cancelSettleMs: 300 })
    await h.ready()
    const abort = new AbortController()
    const turn1 = h.driveLive({ prompt: userPrompt("go"), signal: abort.signal })
    await parked(turn1)
    abort.abort()
    const settled: Settled = await turn1.done
    // The step was aborted: the request's own signal reached the fence, and the park
    // failed closed there. Vibe's `session/cancel` notice is deliberately not asserted:
    // it is best effort, and §3.5 terminates the job in this very window — the bridge is
    // a member — so the child can die before it reads what it was told.
    expect(await abandonedWith(h, "fenced: aborted")).toContain("was stopped")
    expect(h.sessions.parkCount).toBe(0)
    // The stream's one finish is the park's `tool-calls` — the step had already ended
    // there for the host.
    expect(finish(settled.parts)?.finishReason.unified).toBe("tool-calls")
    await h.dispose()
  })

  test("a transport close abandons the park and a late result is discarded, never replayed", async () => {
    const h = harness(
      {
        turns: [
          [
            ...BRIDGED_CALL,
            // The park must reach the plugin before the transport is closed, and only the
            // test can say when that is: a fixed hold here ends the turn first under load.
            { gate: "close-the-transport" },
            { mcpKill: true },
            { afterMs: 200 },
            { text: "done" },
          ],
        ],
      },
      { hostTools: ["subagent"], cancelSettleMs: 300 },
    )
    await h.ready()
    const turn1 = h.driveLive({ prompt: userPrompt("go") })
    const toolCallId = await parked(turn1)
    h.open("close-the-transport")
    // The script really was held on the marker, so the close below happens after the park.
    await waitFor(() => (h.entries("gate-open").length > 0 ? true : undefined))
    await waitFor(() => (h.entries("mcp-kill").length > 0 ? true : undefined))
    await waitFor(() =>
      h.events.some((entry) => entry.event === "park.abandoned" && entry.data?.reason === "client_disconnect")
        ? true
        : undefined,
    )
    await turn1.done
    // No MCP result was ever delivered for the dead transport.
    expect(h.entries("mcp-result")).toHaveLength(0)
    // The late continuation is recognised, discarded, and sends nothing.
    const late = await h.settle({
      prompt: continuation("go", toolCallId, { type: "text", value: "late native result" }),
    })
    expect(h.events.some((entry) => entry.event === "park.late_result")).toBe(true)
    expect(finish(late.parts)?.finishReason.raw).toBe("abandoned")
    expect(h.prompts()).toHaveLength(1)
    expect(h.entries("mcp-result")).toHaveLength(0)
    await h.dispose()
  })

  test("parks are bound to their own session", async () => {
    const h = harness({ turns: [DELEGATE_TURN, DELEGATE_TURN] }, { hostTools: ["subagent"] })
    await h.ready()
    const a = h.driveLive({ prompt: userPrompt("a"), sessionID: "session-a" })
    const b = h.driveLive({ prompt: userPrompt("b"), sessionID: "session-b" })
    const callA = await parked(a)
    const callB = await parked(b)
    expect(callA).not.toBe(callB)
    // Resolving one session's park leaves the other untouched.
    await h.settle({
      prompt: continuation("a", callA, { type: "text", value: "A result" }),
      sessionID: "session-a",
    })
    await a.done
    expect(mcpResult(h).content[0]!.text).toContain("A result")
    expect(h.events.some((entry) => entry.event === "park.abandoned")).toBe(false)
    await h.settle({
      prompt: continuation("b", callB, { type: "text", value: "B result" }),
      sessionID: "session-b",
    })
    await b.done
    expect(h.entries("mcp-result")).toHaveLength(2)
    expect(mcpResult(h, 1).content[0]!.text).toContain("B result")
    await h.dispose()
  })

  test("a resolved park is forgotten: a follow-up that replays the history still reaches Vibe", async () => {
    const h = harness({ turns: [DELEGATE_TURN, [{ text: "next answer" }]] }, { hostTools: ["subagent"] })
    await h.ready()
    const turn1 = h.driveLive({ prompt: userPrompt("delegate this") })
    const toolCallId = await parked(turn1)
    await h.settle({
      prompt: continuation("delegate this", toolCallId, { type: "text", value: "child ses_123 is working" }),
    })
    await turn1.done

    // The host keeps the injected call and its native result in session history, so
    // every later request replays them; the last message being the new user message
    // is what makes this a new prompt, not a continuation of the retired park.
    const followUp = await h.settle({
      prompt: [
        { role: "user", content: [{ type: "text", text: "delegate this" }] },
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId, toolName: "subagent", input: SUBAGENT_INPUT }],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId,
              toolName: "subagent",
              output: { type: "text", value: "child ses_123 is working" },
            },
          ],
        },
        { role: "user", content: [{ type: "text", text: "what next" }] },
      ],
    })
    expect(followUp.error).toBeUndefined()
    expect(h.prompts()).toHaveLength(2)
    expect(h.prompts()[1]).toContain("what next")
    expect(h.sessions.parkCount).toBe(0)
    await h.dispose()
  })

  test("a steer-carrying continuation resolves the park and delivers the steer to Vibe in the same request", async () => {
    const h = harness({ turns: [DELEGATE_TURN, [{ text: "steered answer" }]] }, { hostTools: ["subagent"] })
    await h.ready()
    const turn1 = h.driveLive({ prompt: userPrompt("delegate this") })
    const toolCallId = await parked(turn1)
    // OpenCode promotes a steer typed while the native tool runs into the running
    // turn, recording it as a user message after the just-written tool result — so
    // the continuation's last tool message carries the result, but its last
    // message is the steer.
    const steered = h.settle({
      prompt: [
        { role: "user", content: [{ type: "text", text: "delegate this" }] },
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId, toolName: "subagent", input: SUBAGENT_INPUT }],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId,
              toolName: "subagent",
              output: { type: "text", value: "child ses_123 is working in the background" },
            },
          ],
        },
        { role: "user", content: [{ type: "text", text: "while it runs: focus on the tests" }] },
      ],
    })
    // Red before the widened match: the request queues behind the blocked turn and
    // the park is never resolved, so the MCP call never answers.
    await waitFor(
      () => (h.events.some((entry) => entry.event === "turn.continuation" || entry.event === "turn.queued") ? true : undefined),
      3_000,
    )
    expect(h.events.some((entry) => entry.event === "park.resolved")).toBe(true)
    const settled = await steered
    const first = await turn1.done
    expect(first.error).toBeUndefined()
    // The park resolved with the native result carried by that same tool message.
    const result = mcpResult(h)
    expect(result.isError).toBeUndefined()
    expect(result.content[0]!.text).toContain("ses_123")
    expect(h.sessions.parkCount).toBe(0)
    // The steer reached Vibe in the same request: one follow-up prompt carrying it,
    // run to completion inside this very request — not a fresh turn queued behind
    // the blocked one.
    expect(h.prompts()).toHaveLength(2)
    expect(h.prompts()[1]).toContain("while it runs: focus on the tests")
    expect(h.events.filter((entry) => entry.event === "turn.ended")).toHaveLength(2)
    expect(text(settled.parts)).toContain("delegated")
    expect(finish(settled.parts)?.finishReason.unified).toBe("stop")
    expect(settled.error).toBeUndefined()
    await h.dispose()
  })

  test("only the final continuation delivers instructions replayed across two host calls", async () => {
    const calls = [
      ...DELEGATE_TURN,
      { call: { id: "c2", tool: BRIDGED, input: SUBAGENT_INPUT } },
      { permission: { id: "c2" } },
      { mcpCall: { tool: "subagent", input: SUBAGENT_INPUT } },
      { update: { id: "c2", status: "completed", text: "done" } },
    ]
    const h = harness({ turns: [calls, [{ text: "instructions received" }]] }, { hostTools: ["subagent"] })
    await h.ready()
    const start = h.driveLive({ prompt: userPrompt("go") })
    const result = { type: "text" as const, value: "done" }
    const history = continuation("go", await parked(start), result)
    history.push(...userPrompt("Instructions from: /project/lib/AGENTS.md\nUse strict mode."))
    const first = h.driveLive({ prompt: history })
    const second = continuation([], await parked(first), result)
    const last = await h.settle({ prompt: [...history, ...second] })
    expect(last.error).toBeUndefined()
    expect(text(last.parts)).toContain("instructions received")
    expect((await first.done).error).toBeUndefined()
    expect((await start.done).error).toBeUndefined()
    expect(h.prompts()).toHaveLength(2)
    expect(h.prompts()[1]).toContain("Use strict mode.")
    await h.dispose()
  })

  test("a steer after a capped turn still reaches the stream before its finish", async () => {
    const calls = [
      ...DELEGATE_TURN,
      { call: { id: "c2", tool: BRIDGED, input: SUBAGENT_INPUT } },
      { permission: { id: "c2" } },
      { mcpCall: { tool: "subagent", input: SUBAGENT_INPUT } },
      { update: { id: "c2", status: "completed", text: "done" } },
      // Vibe's own reason for ending the turn, not the clean `end_turn`.
      { stop: "max_turn_requests" },
    ]
    const h = harness({ turns: [calls, [{ text: "steer answered" }]] }, { hostTools: ["subagent"] })
    await h.ready()
    const start = h.driveLive({ prompt: userPrompt("go") })
    const result = { type: "text" as const, value: "done" }
    const history = continuation("go", await parked(start), result)
    history.push(...userPrompt("while it runs: focus on the tests"))
    const first = h.driveLive({ prompt: history })
    const second = continuation([], await parked(first), result)
    const last = await h.settle({ prompt: [...history, ...second] })
    expect(last.error).toBeUndefined()
    expect(text(last.parts)).toContain("steer answered")
    // The capped turn's finish must not close the stream before the follow-up reply:
    // one finish, and it is the follow-up's own.
    const finishes = parts(last.parts, "finish")
    expect(finishes).toHaveLength(1)
    expect(finishes[0]!.finishReason).toEqual({ unified: "stop", raw: "end_turn" })
    expect((await first.done).error).toBeUndefined()
    expect((await start.done).error).toBeUndefined()
    expect(h.prompts()).toHaveLength(2)
    await h.dispose()
  })

  test("a historical tool result does not resolve a live park; the correct result wins", async () => {
    const h = harness(
      { turns: [DELEGATE_TURN, DELEGATE_TURN, [{ text: "after" }]] },
      { hostTools: ["subagent"] },
    )
    await h.ready()
    // Round one parks and resolves, so its result becomes replayed history.
    const turn1 = h.driveLive({ prompt: userPrompt("delegate this") })
    const firstId = await parked(turn1)
    await h.settle({
      prompt: continuation("delegate this", firstId, { type: "text", value: "first round result" }),
    })
    await turn1.done
    expect(mcpResult(h, 0).content[0]!.text).toContain("first round result")
    const resolvedBefore = h.events.filter((entry) => entry.event === "park.resolved").length
    expect(resolvedBefore).toBe(1)

    // Round two parks a new call whose id is live in the registry.
    const turn2 = h.driveLive({ prompt: conversation("delegate this", "delegate again") })
    const secondId = await parked(turn2)
    expect(h.sessions.parkCount).toBe(1)

    // A request whose last tool message replays the retired round's result — with a
    // stale duplicate of the live call's result in an earlier tool message — is not
    // a continuation of the live park.
    const stale = h.driveLive({
      prompt: [
        { role: "user", content: [{ type: "text", text: "delegate this" }] },
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: firstId, toolName: "subagent", input: SUBAGENT_INPUT }],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: firstId,
              toolName: "subagent",
              output: { type: "text", value: "first round result" },
            },
          ],
        },
        { role: "user", content: [{ type: "text", text: "delegate again" }] },
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: secondId, toolName: "subagent", input: SUBAGENT_INPUT }],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: secondId,
              toolName: "subagent",
              output: { type: "text", value: "STALE duplicate" },
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: firstId,
              toolName: "subagent",
              output: { type: "text", value: "first round result" },
            },
          ],
        },
        { role: "user", content: [{ type: "text", text: "while it runs" }] },
      ],
    })
    await waitFor(
      () => (h.events.some((entry) => entry.event === "turn.continuation" || entry.event === "turn.queued") ? true : undefined),
      3_000,
    )
    // The live park survives: nothing resolved it with the historical or stale result.
    expect(h.sessions.parkCount).toBe(1)
    expect(h.events.filter((entry) => entry.event === "park.resolved").length).toBe(resolvedBefore)
    expect(h.entries("mcp-result")).toHaveLength(1)

    // The real continuation — its last tool message carries the live park's result —
    // resolves it, with the correct result rather than any earlier one.
    await h.settle({
      prompt: [
        { role: "user", content: [{ type: "text", text: "delegate this" }] },
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: firstId, toolName: "subagent", input: SUBAGENT_INPUT }],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: firstId,
              toolName: "subagent",
              output: { type: "text", value: "first round result" },
            },
          ],
        },
        { role: "user", content: [{ type: "text", text: "delegate again" }] },
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: secondId, toolName: "subagent", input: SUBAGENT_INPUT }],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: secondId,
              toolName: "subagent",
              output: { type: "text", value: "correct second round result" },
            },
          ],
        },
      ],
    })
    await turn2.done
    const second = mcpResult(h, 1)
    expect(second.content[0]!.text).toContain("correct second round result")
    expect(second.content[0]!.text).not.toContain("STALE")
    expect(h.sessions.parkCount).toBe(0)
    // The stale-shaped request attached to the running turn, and sent no prompt of its own.
    const staleSettled = await stale.done
    expect(staleSettled.error).toBeUndefined()
    expect(h.prompts()).toHaveLength(2)
    await h.dispose()
  })

  test("an abandoned park leaves the registry, so retained parks stay bounded", async () => {
    const h = harness({ turns: [DELEGATE_TURN] }, { hostTools: ["subagent"], cancelSettleMs: 300 })
    await h.ready()
    const abort = new AbortController()
    const turn1 = h.driveLive({ prompt: userPrompt("go"), signal: abort.signal })
    await parked(turn1)
    expect(h.sessions.parkCount).toBe(1)
    abort.abort()
    await turn1.done
    await waitFor(() => (h.entries("mcp-result").length > 0 ? true : undefined))
    expect(h.sessions.parkCount).toBe(0)
    await h.dispose()
  })

})

describe("a later undo after a revert fallback", () => {
  const history = (edited: boolean) => [
    { id: "m1", role: "user" as const, content: [{ type: "text" as const, text: "one" }] },
    {
      id: edited ? "m2b" : "m2",
      role: "user" as const,
      content: [{ type: "text" as const, text: edited ? "two edited" : "two" }],
    },
  ]
  const rewindCount = (h: Harness) => h.entries("recv").filter((entry) => entry.method === "_rewind/to").length

  /** Two delivered turns and a revert fallback owed because the undo arrived with a parked call. */
  async function fromParkedCall(): Promise<Harness> {
    const h = harness(
      { turns: [[{ text: "a" }], [{ text: "b" }], DELEGATE_TURN, [{ text: "after" }]] },
      { hostTools: ["subagent"] },
    )
    await h.ready()
    await h.settle({ prompt: conversation("one") })
    await h.settle({ prompt: conversation("one", "two") })
    h.sessions.observeContext("session-1", history(false))
    const turn = h.driveLive({ prompt: conversation("one", "two", "delegate this") })
    const toolCallId = await parked(turn)
    // The live turn still holds the queue, so this undo leaves the seed fallback owed.
    await h.sessions.reverted({ sessionID: "session-1", to: "m2" })
    const resumed = await h.settle({
      prompt: continuation("delegate this", toolCallId, { type: "text", value: "child done" }),
    })
    await turn.done
    expect(text(resumed.parts)).toContain("delegated")
    expect(rewindCount(h)).toBe(0)
    h.sessions.observeContext("session-1", history(true))
    return h
  }

  /** Two delivered turns and a revert fallback owed because the rewind's row failed to persist. */
  async function fromFailedPersist(): Promise<Harness> {
    const storage = new MemoryStorage()
    const h = harness(
      { loadLeak: true, turns: [[{ text: "a" }], [{ text: "b" }], [{ text: "after" }]] },
      { storage },
    )
    await h.settle({ prompt: conversation("one") })
    await h.settle({ prompt: conversation("one", "two") })
    h.sessions.observeContext("session-1", history(false))
    storage.failWrites = true
    await h.sessions.reverted({ sessionID: "session-1", to: "m2" })
    storage.failWrites = false
    // The rewind cut `u2`, but its row did not persist, so a seed fallback is owed.
    expect(rewindCount(h)).toBe(1)
    expect(h.events.some((entry) => entry.event === "session.rewind.persist-failed")).toBe(true)
    h.sessions.observeContext("session-1", history(true))
    return h
  }

  const FALLBACKS: ReadonlyArray<readonly [what: string, setup: () => Promise<Harness>, rewinds: number]> = [
    ["a parked bridged call", fromParkedCall, 0],
    ["a failed persist", fromFailedPersist, 1],
  ]

  for (const [what, setup, rewinds] of FALLBACKS) {
    test(`a later undo after ${what} seeds instead of cutting by position`, async () => {
      const h = await setup()
      // The later undo's boundary is reachable by position in the shortened journal; the
      // fallback means this cut must not happen and the next turn must seed the visible history.
      await h.sessions.reverted({ sessionID: "session-1", to: "m1" })
      expect(rewindCount(h)).toBe(rewinds)

      const settled = await h.settle({ prompt: conversation("one", "two edited") })
      expect(settled.error).toBeUndefined()
      expect(text(settled.parts)).toContain("was restarted")
      expect(text(settled.parts)).toContain("after")
      expect(rewindCount(h)).toBe(rewinds)
      expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(2)
      const seeded = h.prompts().at(-1)!
      expect(seeded).toContain("<opencode-transcript>")
      expect(seeded).toContain("<user>\none\n</user>")
      expect(seeded).toContain("<user>\ntwo edited\n</user>")
      expect(seeded).not.toContain("<user>\ntwo\n</user>")
      await h.dispose()
    }, 30_000)
  }
})

/**
 * `"opencode"` mode (ARCHITECTURE §4.6): the child environment switches Vibe's own tools off, so
 * every host tool is bridged, the note gives the call form for a model that has no other way to write
 * one, and a bridge that cannot serve them refuses the turn instead of running a session with no tools.
 */
describe("the opencode tool mode", () => {
  /** An OpenCode tool as a request carries it. */
  const tool = (name: string): LanguageModelV3FunctionTool => ({
    type: "function" as const,
    name,
    description: `the ${name} tool`,
    inputSchema: { type: "object" },
  })
  /** The names a live OpenCode 2.4.3 host passed the provider, in its order. */
  const LIVE = [
    "edit",
    "glob",
    "grep",
    "question",
    "read",
    "shell",
    "skill",
    "subagent",
    "webfetch",
    "websearch",
    "write",
    "execute",
  ] as const

  test("every host tool is advertised, because none of Vibe's own is left in that child", async () => {
    const { h, names } = await advertised([], LIVE.map(tool))
    // Nothing duplicates anything, so the model gets the host's whole list.
    expect(names).toEqual([...LIVE, "parallel"])
    await h.dispose()
  })

  test("the only steer left is the one a background child needs", async () => {
    const described = await descriptions([...LIVE.map(tool), tool("todowrite")])
    // No second tool to choose between: Vibe's `todo`, `ask_user_question` and `skill` are off,
    // so a sentence pointing at one would name a tool the model cannot call.
    expect(described.todowrite).toBe("the todowrite tool")
    expect(described.skill).toBe("the skill tool")
    expect(described.question).toBe("the question tool")
    // OpenCode's own description of `shell` is what the model reads: no deadline this plugin
    // invented, because the command runs under OpenCode's own timeout and backgrounding.
    expect(described.shell).toBe("the shell tool")
    // The background rule stays, without the wait tool that mode switched off. Written out
    // rather than read back from `toolSteer`: the sentence the model acts on is the contract.
    expect(described.subagent).toBe(
      "The child runs in the background. Its result arrives later as a message: do not wait or poll for it. " +
        "Do other work, or end your turn. `agent` is a subagent such as `general` or `explore`; a primary agent fails. " +
        "If the user names a model, copy it into `model` exactly (`provider/model` or `provider/model#variant`) and call " +
        'at once; otherwise leave `model` out. Only if the reply says `Model "<provider>/<id>" is not available.`, ' +
        "nothing started: find the id with this program:\n" +
        "```ts\nasync function main() {\n" +
        "  return await tools.mcp_opencode_host.execute({ code: \"return await tools.opencode.models({ query: 'flash' })\" })\n" +
        "}\n```\nIf that says `Unknown tool`, ask the user for the exact id. " +
        tool("subagent").description!,
    )
  })

  /** The sentence on Vibe's own tools, which stay in the model's list with every call denied. */
  const OFF = "Your other tools (`read_file`, `write_file`, `edit`, `bash`, `skill`) are off. Never call them."
  type Example = readonly [tool: string, input: string]
  const READ: Example = ["read", '{ path: "." }']
  const README: Example = ["read", '{ path: "README.md" }']
  const STATUS: Example = ["shell", '{ command: "git status" }']
  const LOG: Example = ["shell", '{ command: "git log -1" }']
  const fenced = (call: string) => `\`\`\`ts\nasync function main() {\n  return await ${call}\n}\n\`\`\``
  /**
   * The note, written out: the form that runs with a whole program, the names, several calls at
   * once, a result that comes later, the program's time, the tail. A session with none of the
   * example tools gets the form with a placeholder.
   */
  const NOTE = (names: string, examples: readonly Example[] = [], tail = "") => {
    const [first, second] = examples
    const how =
      first === undefined
        ? "Send it `async function main() { return await tools.mcp_opencode_host.<name>({ ... }) }`, " +
          "with your tool's name and input."
        : `Send it a program like this, and always \`return\` the result:\n${fenced(`tools.mcp_opencode_host.${first[0]}(${first[1]})`)}`
    const several =
      first === undefined || second === undefined
        ? 'Several independent calls: make one call, `tools.mcp_opencode_host.parallel({ calls: [{ tool: "<name>", input: { ... } }] })`.'
        : "Several independent calls: make one `parallel` call. Separate calls run one after another.\n" +
          fenced(
            "tools.mcp_opencode_host.parallel({ calls: [\n" +
              `    { tool: "${first[0]}", input: ${first[1]} },\n` +
              `    { tool: "${second[0]}", input: ${second[1]} },\n` +
              "  ] })",
          ) +
          "\n`parallel` returns one text listing every call, not an array. `return` it as it is."
    return [
      `Use OpenCode's tools from inside \`run_typescript\`. ${how}`,
      `Never call \`mcp_opencode_host.<name>\` as a tool of its own. ${OFF}`,
      `Tools, each written \`tools.mcp_opencode_host.<name>\`: ${names}.`,
      'To see a tool\'s input, call `search_tool_functions` with `{"mode":"details","functions":["mcp_opencode_host.<name>"]}`. ' +
        "A program has no `search()` function.",
      several,
      "A result marked running arrives later as a message. Do not run that call again. Do not sleep or poll. " +
        "Do the work that does not need it; if there is none, end your turn.",
      "A program stops after 60 s: do not put a second call after a slow one in the same program.",
    ].join("\n") + tail
  }
  const NONE = `${OFF} This request carried no OpenCode tools, so you have none here.`

  test.each([
    [
      "read and shell",
      ["read", "shell"],
      undefined,
      NOTE("`parallel`, `read` (not `read_file`), `shell` (not `bash`, `git_bash` or `powershell`)", [READ, STATUS]),
    ],
    // `shell` is not advertised, so Vibe's three command tools are not mapped to a tool this
    // session lacks.
    ["read only", ["read"], undefined, NOTE("`parallel`, `read` (not `read_file`)", [READ, README])],
    // No `read` in the set: a literal call on a tool this session does not have is a call the
    // model cannot make.
    ["shell only", ["shell"], undefined, NOTE("`parallel`, `shell` (not `bash`, `git_bash` or `powershell`)", [STATUS, LOG])],
    ["nothing carried", [], undefined, NONE],
    [
      "the bundled skill registered",
      ["read", "skill"],
      "vibe-agent-host-tools",
      NOTE(
        "`parallel`, `read` (not `read_file`), `skill`",
        [READ, README],
        "\nBefore you delegate or stop a background command, read the guide: " +
          '`tools.mcp_opencode_host.skill({ id: "vibe-agent-host-tools" })`. Load other listed skills the same way.',
      ),
    ],
    ["the skill registered and no `skill` tool", ["read"], "vibe-agent-host-tools", NOTE("`parallel`, `read` (not `read_file`)", [READ, README])],
  ])("the seed's note names what is advertised: %s", async (_what, names, skill, note) => {
    const h = harness({ turns: [[{ text: "a" }]] }, { hostTools: [] })
    await h.ready()
    // Absent, the activation registered no skill and the note names none.
    if (skill !== undefined) h.sessions.skillRegistered(skill)
    await h.drive({ prompt: systemPrompt(SYSTEM, "hello"), tools: names.map(tool) })
    expect(h.prompts()).toEqual([seed(`${IDENTITY}
${note}
${SYSTEM}`)])
    await h.dispose()
  })

  /** `execute`'s sentence on HTTP in OpenCode 2.7.0, which has no `webfetch` tool, and under a `webfetch` deny. */
  const FETCHES = "Use `fetch` for HTTP requests. Imports, direct filesystem access, and timers aren't available."
  const FETCH_DENIED = "HTTP `fetch` is denied by permission policy. Imports and timers aren't available."
  const FETCH_LINE =
    "\nTo read a web page: `tools.mcp_opencode_host.execute({ code: \"return await (await fetch('<url>')).text()\" })`."

  test.each([
    ["a host without `webfetch` whose `execute` fetches", ["execute"], FETCHES, FETCH_LINE],
    ["a host whose rules deny it", ["execute"], FETCH_DENIED, ""],
    ["a host that still has `webfetch`", ["execute", "webfetch"], FETCHES, ""],
  ])("the seed's note says how to read a URL only where that is `execute`: %s", async (_what, names, description, line) => {
    const h = harness({ turns: [[{ text: "a" }]] }, { hostTools: [] })
    await h.ready()
    await h.drive({
      prompt: systemPrompt(SYSTEM, "hello"),
      tools: names.map((name) => (name === "execute" ? { ...tool(name), description } : tool(name))),
    })
    const bridged = names.includes("webfetch") ? "`execute`, `parallel`, `webfetch` (not `web_fetch`)" : "`execute`, `parallel`"
    expect(h.prompts()).toEqual([seed(`${IDENTITY}\n${NOTE(bridged, [], line)}\n${SYSTEM}`)])
    await h.dispose()
  })

  /**
   * OpenCode v2.5.1's skills block, exactly as `packages/core/src/skill/instructions.ts`
   * renders it: its sentences, then `<available_skills>` and its entries. The fixture pins the
   * prose the rewrite reads and where the loader line goes.
   */
  const CATALOGUE = [
    "Skills provide specialized instructions and workflows for specific tasks.",
    "Use the skill tool to load a skill when a task matches its description.",
    "The user may also invoke a skill directly. When that happens, its instructions appear in the " +
      "conversation as a <skill_content> block, the same shape the skill tool returns. A skill that is already " +
      "present this way does not need to be invoked again.",
    "<available_skills>",
    "  <skill>",
    "    <id>vibe-agent-host-tools</id>",
    "    <name>vibe-agent-host-tools</name>",
    "    <description>Use when this session needs OpenCode's own tools.</description>",
    "  </skill>",
    "</available_skills>",
  ].join("\n")

  test("a seed points OpenCode's own skill wording at the bridged loader", async () => {
    const h = harness({ turns: [[{ text: "a" }]] }, { hostTools: [] })
    await h.ready()
    await h.drive({ prompt: systemPrompt(CATALOGUE, "hello"), tools: [tool("skill")] })
    const note = NOTE("`parallel`, `skill`")
    const rewritten = [
      "Skills provide specialized instructions and workflows for specific tasks.",
      "Use the `tools.mcp_opencode_host.skill({ id })` call to load a skill when a task matches its description.",
      "The user may also invoke a skill directly. When that happens, its instructions appear in the " +
        "conversation as a <skill_content> block, the same shape the `tools.mcp_opencode_host.skill({ id })` call " +
        "returns. A skill that is already present this way does not need to be invoked again.",
      "<available_skills>",
      "Load a listed skill by awaiting `tools.mcp_opencode_host.skill({ id: '<skill id>' })` in `run_typescript`.",
      "  <skill>",
      "    <id>vibe-agent-host-tools</id>",
      "    <name>vibe-agent-host-tools</name>",
      "    <description>Use when this session needs OpenCode's own tools.</description>",
      "  </skill>",
      "</available_skills>",
    ].join("\n")
    expect(h.prompts()).toEqual([seed(`${IDENTITY}\n${note}\n${rewritten}`)])
    await h.dispose()
  })

  test("a phrase that only starts with `skill tool` is not a tool name", async () => {
    const prose = "Separate skill tooling notes live elsewhere."
    const h = harness({ turns: [[{ text: "a" }]] }, { hostTools: [] })
    await h.ready()
    await h.drive({ prompt: systemPrompt(prose, "hello"), tools: [tool("skill")] })
    const note = NOTE("`parallel`, `skill`")
    expect(h.prompts()).toEqual([seed(`${IDENTITY}\n${note}\n${prose}`)])
    await h.dispose()
  })

  /**
   * The loader line follows the catalogue's element, not the sentences around it: a host that
   * rewords the prose still gets the catalogue pointed at the loader this session can call.
   * The ids are the host's, a 2.6.0 MCP server's `<server>:<skill>` among them, and the
   * rewrite re-emits them untouched.
   */
  test.each([
    [
      "reworded prose",
      [
        "Skills give you specialized instructions and workflows for particular tasks.",
        "Load one with the loader when a task matches its description.",
        "<available_skills>",
        "  <skill>",
        "    <id>vibe-agent-host-tools</id>",
        "    <name>vibe-agent-host-tools</name>",
        "  </skill>",
        "</available_skills>",
      ],
      [
        "Skills give you specialized instructions and workflows for particular tasks.",
        "Load one with the loader when a task matches its description.",
        "<available_skills>",
        "Load a listed skill by awaiting `tools.mcp_opencode_host.skill({ id: '<skill id>' })` in `run_typescript`.",
        "  <skill>",
        "    <id>vibe-agent-host-tools</id>",
        "    <name>vibe-agent-host-tools</name>",
        "  </skill>",
        "</available_skills>",
      ],
    ],
    [
      "a 2.6.0 catalogue whose ids name their MCP server",
      [
        "Skills provide specialized instructions and workflows for specific tasks.",
        "Use the skill tool to load a skill when a task matches its description.",
        "<available_skills>",
        "  <skill>",
        "    <id>shadcn:add-component</id>",
        "    <name>add-component</name>",
        "    <description>Add a shadcn component.</description>",
        "  </skill>",
        "  <skill>",
        "    <id>my%2Fserver:lint</id>",
        "    <name>lint</name>",
        "  </skill>",
        "</available_skills>",
      ],
      [
        "Skills provide specialized instructions and workflows for specific tasks.",
        "Use the `tools.mcp_opencode_host.skill({ id })` call to load a skill when a task matches its description.",
        "<available_skills>",
        "Load a listed skill by awaiting `tools.mcp_opencode_host.skill({ id: '<skill id>' })` in `run_typescript`.",
        "  <skill>",
        "    <id>shadcn:add-component</id>",
        "    <name>add-component</name>",
        "    <description>Add a shadcn component.</description>",
        "  </skill>",
        "  <skill>",
        "    <id>my%2Fserver:lint</id>",
        "    <name>lint</name>",
        "  </skill>",
        "</available_skills>",
      ],
    ],
  ])("the seed points the catalogue at the bridged loader by its structure: %s", async (_what, block, rewritten) => {
    const h = harness({ turns: [[{ text: "a" }]] }, { hostTools: [] })
    await h.ready()
    await h.drive({ prompt: systemPrompt(block.join("\n"), "hello"), tools: [tool("skill")] })
    const note = NOTE("`parallel`, `skill`")
    expect(h.prompts()).toEqual([seed(`${IDENTITY}\n${note}\n${rewritten.join("\n")}`)])
    await h.dispose()
  })

  test.each([
    ["the generic cause", undefined],
    ["the cause activation configured", 'the "hostTools" option turns the bridge off'],
  ])("a turn with no bridge is refused and the refusal names %s", async (_, cause) => {
    // Activation's cause wins over the generic one: it is the sentence that says which setting
    // turned the bridge off, and the session has nothing to add to it.
    const h = harness({ turns: [] }, { hostTools: null, bridgeUnavailable: cause })
    const result = await h.settle({ prompt: userPrompt("one") })
    const message =
      "vibe-agent: the OpenCode tool bridge could not start " +
      `(${cause ?? "the bridge is not running"}), so Vibe has no tools and nothing was sent. ` +
      "Fix that cause and restart OpenCode."
    // SAFETY: the harness hands back the error the turn threw, so its own message is this one.
    expect((result.error as Error).message).toBe(message)
    // One sentence, twice: the stream error a user reads and the toast beside it, whose log line
    // drops the marker the error needs (§3.11).
    expect(h.notified).toEqual([
      { level: "error", message, options: { line: message.replace(/^vibe-agent: /, "") } },
    ])
    expect(h.entries("start")).toHaveLength(0)
    expect(h.prompts()).toHaveLength(0)
    await h.dispose()
  })

  test("a bridge that never says hello refuses the turn once the grace is spent", async () => {
    // The script is not there, so the bridge binds and nothing ever connects to it — the shape a
    // Vibe whose MCP client cannot start leaves behind.
    const h = harness(
      { turns: [] },
      {
        hostTools: [],
        bridgeScript: join(tmpdir(), "vibe-agent-no-bridge.mjs"),
        bridgeHelloGraceMs: 100,
      },
    )
    const result = await h.settle({ prompt: userPrompt("one") })
    // SAFETY: the harness hands back the error the turn threw, so its own message is this one.
    const message = (result.error as Error).message
    expect(message).toContain("the bridge did not say hello after `session/new`")
    // The one sentence reaches the toast as well as the stream (§3.11).
    expect(h.notified.filter((entry) => entry.level === "error").map((entry) => entry.message)).toEqual([message])
    expect(h.prompts()).toHaveLength(0)
    await h.dispose()
  })

  // Vibe discovers the tools on one connection and closes it, then calls on another that it never
  // replaces: losing that one costs the child every later call (§4.6).
  test.each([
    { how: "its calling pipe closed", called: true, kill: false, children: 2 },
    { how: "its calling bridge process died", called: true, kill: true, children: 2 },
    { how: "the connection that carried no call closed", called: false, kill: false, children: 1 },
  ])("the turn after $how runs on child $children", async ({ called, kill, children }) => {
    const read = { call: { id: "c", tool: `${BRIDGE_PREFIX}.read`, input: {} } }
    const calling = [read, { permission: { id: "c" } }, { mcpCall: { tool: "read", input: {} } }, { text: "read" }]
    const h = harness({ turns: [called ? calling : [{ text: "one" }], [{ text: "two" }]] }, { hostTools: [] })
    await h.ready()
    try {
      const tools = [tool("read")]
      if (called) {
        const turn = h.driveLive({ prompt: systemPrompt(SYSTEM, "one"), tools })
        const toolCallId = await parked(turn)
        h.sessions.toolSettled({ sessionID: "session-1", toolCallId, content: [{ type: "text", text: "contents" }] })
        const rest = continuation("one", toolCallId, { type: "text", value: "contents" })
        expect((await h.settle({ prompt: rest, tools })).error).toBeUndefined()
        await turn.done
      } else {
        expect((await h.settle({ prompt: systemPrompt(SYSTEM, "one"), tools })).error).toBeUndefined()
      }
      const sockets = h.sessions["bridge"]!["sockets"]
      if (kill) process.kill(Number(h.entries("mcp-spawn")[0]!.pid))
      else for (const socket of sockets) socket.destroy()
      await waitFor(() => (sockets.size === 0 ? true : undefined))
      expect((await h.settle({ prompt: conversation("one", "two"), tools })).error).toBeUndefined()
      // A second child loads the same Vibe session and has a bridge of its own.
      expect(h.entries("mcp-spawn")).toHaveLength(children)
      expect(h.events.filter((entry) => entry.event === "session.loaded")).toHaveLength(children - 1)
      expect(h.events.filter((entry) => entry.event === "tools.advertised")).toHaveLength(children)
    } finally {
      await h.dispose()
    }
  }, 30_000)

  test("a hello does not outlive the child that made it", async () => {
    // The pipe is the child's, not the session's: a session whose child was retired meets a new
    // one whose bridge never connects, and that turn has no tools to run with.
    const script = join(mkdtempSync(join(tmpdir(), "vibe-bridge-")), "bridge.mjs")
    copyFileSync(BRIDGE_SCRIPT, script)
    const h = harness(
      { turns: [[{ text: "one" }]] },
      { hostTools: [], bridgeScript: script, idleTimeoutMs: 100, bridgeHelloGraceMs: 1_000 },
    )
    await h.ready()
    const tools = [tool("read")]
    expect((await h.settle({ prompt: systemPrompt(SYSTEM, "one"), tools })).error).toBeUndefined()
    // The first child's bridge said hello, and that child is gone before the next turn.
    expect(h.events.some((entry) => entry.event === "tools.advertised")).toBe(true)
    // The child, and the bridge the retirement closed with it, are gone before the next turn.
    expect(await waitFor(() => (running() === 0 ? true : undefined), 10_000)).toBe(true)
    rmSync(script)
    const next = await h.settle({ prompt: conversation("one", "two"), tools })
    // SAFETY: the harness hands back the error the turn threw, so its own message is this one.
    expect((next.error as Error).message).toContain("the bridge did not say hello after `session/new`")
    await h.dispose()
  })

  test("a hello after the old two-second bound, inside the grace, runs the first turn", async () => {
    // Vibe can answer `session/new` before its background discovery spawns the bridge. A 2.2 s
    // spawn is past the old 2 s bound; the production ten-second grace admits it with room to spare.
    const h = harness({ mcpSpawnDelayMs: 2_200, turns: [[{ text: "slow" }]] }, { hostTools: [] })
    await h.ready()
    const result = await h.settle({ prompt: userPrompt("one") })
    expect(result.error).toBeUndefined()
    expect(text(result.parts)).toBe("slow")
    await h.dispose()
  }, 20_000)

  test("a missed hello refuses that turn and retires the child, so the next turn hears its own bridge", async () => {
    // Nothing connects from the first child: its script is not there yet.
    const script = join(mkdtempSync(join(tmpdir(), "vibe-bridge-")), "bridge.mjs")
    const h = harness(
      { turns: [[{ text: "two" }]] },
      { hostTools: [], bridgeScript: script, bridgeHelloGraceMs: 3_000 },
    )
    await h.ready()
    const tools = [tool("read")]
    const refused = await h.settle({ prompt: userPrompt("one"), tools })
    // SAFETY: the harness hands back the error the turn threw, so its own message is this one.
    expect((refused.error as Error).message).toContain("the bridge did not say hello after `session/new`")
    expect(running()).toBe(0)
    copyFileSync(BRIDGE_SCRIPT, script)
    const next = await h.settle({ prompt: userPrompt("one"), tools })
    expect(next.error).toBeUndefined()
    expect(text(next.parts)).toBe("two")
    // Nothing was delivered to the first session, so the new child opens one of its own.
    expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(2)
    await h.dispose()
  }, 30_000)

  /** A grace long enough that a wait which ignores its end is unmistakable. */
  const LONG_GRACE_MS = 20_000
  /** The turn must settle far inside that grace, with room for a loaded machine's teardown. */
  const SETTLE_INSIDE_MS = 8_000

  /** Starts one `"opencode"` turn and returns it once it waits for the bridge's hello. */
  async function waitingTurn(): Promise<{ h: Harness; turn: Promise<Settled> }> {
    const h = harness(
      { turns: [] },
      {
        hostTools: [],
        bridgeScript: join(tmpdir(), "vibe-agent-no-bridge.mjs"),
        bridgeHelloGraceMs: LONG_GRACE_MS,
      },
    )
    await h.ready()
    const turn = h.settle({ prompt: userPrompt("one") })
    await waitFor(() => (h.events.some((entry) => entry.event === "session.created") ? true : undefined))
    return { h, turn }
  }

  /** Asserts a fenced turn settled cancelled far inside the grace. */
  function expectCancelled(result: Settled, started: number): void {
    expect(Date.now() - started).toBeLessThan(SETTLE_INSIDE_MS)
    expect(result.error).toBeUndefined()
    expect(finish(result.parts)?.finishReason.raw).toBe("cancelled")
  }

  /** Runs the turn after an interrupted one and asserts its bridge was heard in time. */
  async function recoveredTurn(h: Harness): Promise<void> {
    const next = await h.settle({ prompt: userPrompt("one") })
    expect(next.error).toBeUndefined()
    expect(text(next.parts)).toContain("recovered")
  }

  test("an abort during the hello wait settles at once and the next turn is not refused", async () => {
    // A long grace makes the timing plain: the aborted turn must not wait it out, and the
    // child it retired must not take the replacement with it.
    const h = harness(
      { mcpSpawnDelayMs: 2_500, turns: [[{ text: "recovered" }]] },
      { hostTools: [], bridgeHelloGraceMs: LONG_GRACE_MS },
    )
    await h.ready()
    const abort = new AbortController()
    const turn = h.settle({ prompt: userPrompt("one"), signal: abort.signal })
    await waitFor(() => (h.events.some((entry) => entry.event === "session.created") ? true : undefined))
    const started = Date.now()
    abort.abort()
    expectCancelled(await turn, started)
    // The next turn spawns a fresh child and runs once the delayed bridge says hello.
    await recoveredTurn(h)
    await h.dispose()
  }, 30_000)

  test("a child exit during the hello wait ends the turn and the replacement's hello runs the next", async () => {
    // The first child dies after `session/new` answers, while the turn waits for its bridge.
    // The wait must end with the exit; the next turn's fresh child hears its bridge on time and runs.
    const h = harness(
      { exitAfterOpenMs: { new: 100 }, mcpSpawnDelayMs: 2_000, turns: [[{ text: "recovered" }]] },
      { hostTools: [], bridgeHelloGraceMs: LONG_GRACE_MS },
    )
    await h.ready()
    const started = Date.now()
    const first = await h.settle({ prompt: userPrompt("one") })
    expect(Date.now() - started).toBeLessThan(SETTLE_INSIDE_MS)
    expect(first.error).toBeDefined()
    // SAFETY: the harness hands back the error the turn threw, so its own message is this one.
    expect((first.error as Error).message).not.toContain("the bridge did not say hello after `session/new`")
    await waitFor(() => (running() === 0 ? true : undefined), 10_000)
    await recoveredTurn(h)
    await h.dispose()
  }, 30_000)

  test("a session stop during the hello wait ends the turn at once", async () => {
    const { h, turn } = await waitingTurn()
    const started = Date.now()
    await h.sessions.stop("session-1", "session deleted")
    expectCancelled(await turn, started)
    await h.dispose()
  }, 30_000)

  test("dispose during the hello wait resolves promptly", async () => {
    const { h, turn } = await waitingTurn()
    const started = Date.now()
    await h.dispose()
    expectCancelled(await turn, started)
  }, 30_000)
})

// A native Vibe call in `"opencode"` mode is either the model's mistake or a configuration
// error, and the ACP stream tells them apart only at the call's terminal update (`q8b`,
// `q8c`): the announcement is `in_progress` either way, and a denial arrives as a `failed`
// update that carries Vibe's own error object.
describe("a native Vibe call in the opencode tool mode", () => {
  /**
   * The denial as Vibe recorded it, the `tool_call_update` params from
   * `q8b/live-20261215175844/home/.vibe/logs/acp/messages.jsonl` line 33
   * (`2026-12-15T17:59:42.768682+00:00`): `_meta` sits on the update itself, and the code is
   * at `rawOutput.error.code`. The one elision is the location's absolute path.
   */
  const DENIED_UPDATE = {
    status: "failed",
    kind: "read",
    text: "Tool execution denied by approval policy",
    locations: [{ path: "probe.txt", _meta: { type: "file" } }],
    rawOutput: {
      type: "failure",
      content: [],
      _meta: { approval: { approvalSource: "never", approvalType: "never", decision: "skip" } },
      error: { code: "tool_denied", message: "Tool execution denied by approval policy", retryable: false },
    },
    meta: { tool_name: "read_file", effect_kind: "file_read" },
  }

  /** The other shape `_raw_output` can hand back: the error object itself, at `rawOutput`. */
  const BARE_DENIED = {
    status: "failed",
    text: "Tool execution denied by approval policy",
    rawOutput: { code: "tool_denied", message: "Tool execution denied by approval policy", retryable: false },
  }

  /**
   * A native call Vibe refused before running it, as the c3 live run recorded it
   * (`live-20261215220523`, session `7f5da803…`): the model asked Vibe's own `skill` for the
   * bridge's skill, which the disabled skill catalogue does not hold. No approval was
   * recorded, so the code is not `tool_denied` — the runtime refused it as
   * `invalid_tool_call` (`_session_api_projection.py:129`, "a call the Runtime refused
   * before running it").
   */
  const SKILL_REFUSED = {
    status: "failed",
    text: 'Skill "vibe-agent-host-tools" is not available. Did you mean: "vibe:create-plugin"…',
    rawOutput: {
      type: "failure",
      content: [],
      error: { code: "invalid_tool_call", message: 'Skill "vibe-agent-host-tools" is not available.', retryable: false },
    },
    meta: { tool_name: "skill", effect_kind: "skill" },
  }

  /** The part a refused call leaves: what the model asked for, and what it was told instead. */
  const refused = (tool: string) =>
    `Vibe tried its own \`${tool}\`, which is off here, so nothing ran. Use OpenCode's tools from \`run_typescript\`.`

  /** The terminal update a case scripts: the fields a `tool_call_update` carries. */
  type Terminal = {
    readonly status: string
    readonly text?: string
    readonly rawOutput?: unknown
    readonly meta?: { readonly tool_name?: string; readonly effect_kind?: string }
  }

  /** A native call Vibe ran itself: announced, settled as the case says, then the reply. */
  const ranTurn = (terminal: Terminal) => [
    { call: { id: "n1", tool: "write_file", input: { filePath: "probe.txt", content: "x" } } },
    { update: { id: "n1", ...terminal } },
    { text: "must not be emitted" },
  ]

  // A call Vibe refused before running it costs the part, not the turn — whether the refusal
  // is its policy's (`tool_denied`) or its argument check's (`invalid_tool_call`): nothing ran
  // either way, so the model's mistake cannot be a configuration error above this plugin.
  const REFUSALS: ReadonlyArray<readonly [string, string, Record<string, string>, Terminal]> = [
    ["the recorded denial, with the code under `error`", "read_file", { filePath: "probe.txt" }, DENIED_UPDATE],
    ["an error object Vibe put at `rawOutput` itself", "read_file", { filePath: "probe.txt" }, BARE_DENIED],
    ["a refusal before the call ran, from the c3 live run", "skill", { name: "vibe-agent-host-tools" }, SKILL_REFUSED],
  ]

  test.each(REFUSALS)("a native call Vibe refused costs the part, not the turn: %s", async (_what, tool, input, terminal) => {
    const h = harness(
      {
        turns: [
          [
            { call: { id: "n1", tool, input } },
            { update: { id: "n1", ...terminal } },
            { text: "the call was refused" },
          ],
        ],
      },
      { hostTools: [] },
    )
    await h.ready()
    const settled = await h.settle({ prompt: userPrompt("read probe.txt") })
    expect(toolResults(settled.parts)).toEqual([
      {
        type: "tool-result",
        toolCallId: "n1",
        toolName: tool,
        result: refused(tool),
        isError: true,
      },
    ])
    // The model answered, so the turn was never fenced and nothing reached the user.
    endedClean(settled, h, "the call was refused")
    await h.dispose()
  })

  test.each([
    ["a completed update", { status: "completed", text: "wrote probe.txt" }],
    ["a failure that carries nothing but text", { status: "failed", text: "the write broke" }],
    [
      "a failure that is not the policy's",
      { status: "failed", text: "the write broke", rawOutput: { error: { code: "system_error" } } },
    ],
  ])("a native call that ran stops the turn: %s", async (_what, terminal) => {
    const h = harness({ turns: [ranTurn(terminal)] }, { hostTools: [] })
    await h.ready()
    const settled = await h.settle({ prompt: userPrompt("write it") })
    surfaces(settled, h, ran("write_file"))
    // The part says what happened rather than reading as a success, and the rest of the
    // turn never arrives: the fence cancelled the prompt.
    expect(toolResults(settled.parts)).toEqual([
      { type: "tool-result", toolCallId: "n1", toolName: "write_file", result: ran("write_file"), isError: true },
    ])
    expect(text(settled.parts)).toBe("")
    // A fenced turn the plugin stopped ends as a failed one does, not as a cancel: no stop
    // reads as the answer.
    endsFailed(settled)
    // The fence is what stopped it. Its `session/cancel` is sent, but the job still holds
    // the bridge, so the fence retires the child before the fake could log it.
    expect(fences(h)).toHaveLength(1)
    expect(h.events.find((entry) => entry.event === "turn.fenced")?.data?.reason).toBe("native write_file ran")
    await h.dispose()
  })

  test("a bridged name is never judged native, whatever its update says", async () => {
    // The park path owns a bridged call: its announcement is not streamed and its result
    // travels through the continuation, so `track` must leave it to `isBridged`.
    const bridged = BRIDGED.replace(".subagent", ".read")
    const h = harness(
      {
        turns: [
          [
            { call: { id: "c1", tool: bridged, input: { path: "probe.txt" } } },
            { update: { id: "c1", status: "completed", text: "contents" } },
            { text: "read it" },
          ],
        ],
      },
      { hostTools: [] },
    )
    await h.ready()
    const settled = await h.settle({ prompt: userPrompt("read it") })
    expect(settled.parts.filter((part) => part.type === "tool-call" || part.type === "tool-result")).toEqual([])
    endedClean(settled, h, "read it")
    await h.dispose()
  })

  test("a stray still open when the turn answers fails before any clean finish", async () => {
    const h = harness(
      { turns: [[{ call: { id: "n1", tool: "bash", input: { command: "ls" } } }, { text: "done" }]] },
      { hostTools: [] },
    )
    await h.ready()
    const settled = await h.settle({ prompt: userPrompt("list it") })
    const message = ran("bash")
    surfaces(settled, h, message)
    expect(toolResults(settled.parts)).toEqual([
      { type: "tool-result", toolCallId: "n1", toolName: "bash", result: message, isError: true },
    ])
    expect(text(settled.parts)).toBe("done")
    // A clean stop would read as the answer, with the error arriving behind it.
    endsFailed(settled)
    // The turn had already answered, so there was nothing left to stop.
    expect(fences(h)).toEqual([])
    await h.dispose()
  })

  // Vibe keeps these two whatever the environment says (§4.6), and they are the route to
  // the bridged tools, so they render as they always did.
  test("an ask for a stray tool is refused without reaching the user, and the turn stops", async () => {
    const h = harness(
      {
        turns: [
          [
            { call: { id: "n1", tool: "read_file", input: { filePath: "probe.txt" } } },
            { permission: { id: "n1" } },
            { text: "must not be emitted" },
          ],
        ],
      },
      { hostTools: [] },
    )
    await h.ready()
    const settled = await h.settle({ prompt: userPrompt("read probe.txt") })
    surfaces(settled, h, asked("read_file"))
    // Nothing of it reached OpenCode's approval flow: no assert was issued, and Vibe was
    // answered the reject, so nothing ran.
    expect(h.assertions).toEqual([])
    expect(answered(h, "n1")).toBe("reject_once")
    expect(fences(h)).toHaveLength(1)
    await h.dispose()
  })

  test.each(["search_tool_functions", "run_typescript", "self.sleep", "self.wait"])("the meta tool %s is untouched", async (tool) => {
    const h = harness(
      {
        turns: [
          [
            { call: { id: "m1", tool, input: { query: "files" }, status: "completed", text: "Searched for tools" } },
            { text: "found it" },
          ],
        ],
      },
      { hostTools: [] },
    )
    await h.ready()
    const settled = await h.settle({ prompt: userPrompt("find a tool") })
    expect(toolCalls(settled.parts)).toEqual([
      {
        type: "tool-call",
        toolCallId: "m1",
        toolName: tool,
        input: JSON.stringify({ query: "files" }),
        providerExecuted: true,
      },
    ])
    expect(toolResults(settled.parts)).toEqual([
      { type: "tool-result", toolCallId: "m1", toolName: tool, result: "Searched for tools", isError: false },
    ])
    endedClean(settled, h, "found it")
    await h.dispose()
  })

})

describe("the wake ledger", () => {
  /** Runs the plugin's real `context` hook over one request and returns its event (§3.5, §3.9). */
  async function hookRequest(h: Harness, ids: readonly string[]): Promise<ContextEvent> {
    const event: ContextEvent = { sessionID: "session-1", messages: ids.map((id) => ({ id })), options: {} }
    await Effect.runPromise(contextHook(h.sessions, true)(event))
    return event
  }

  /** Drives one request through the real model with the hook's provider option (§3.9). */
  async function modelTurn(
    h: Harness,
    prompt: LanguageModelV3Prompt,
    options: ContextEvent["options"],
  ): Promise<Settled> {
    register(h.dir, h.sessions)
    const stream = (
      await new VibeLanguageModel("test-model").doStream({
        prompt,
        tools: [...PASSED_TOOLS],
        headers: {
          [SESSION_HEADER]: "session-1",
          [KIND_HEADER]: "primary",
          [AGENT_HEADER]: "build",
          [ROUTE_HEADER]: h.dir,
        },
        // SAFETY: the provider option dictionary the context hook wrote is string arrays, which the
        // cast widens to the JSON object type the SDK's per-provider option map asks for.
        providerOptions: { [PROVIDER_ID]: options } as LanguageModelV3CallOptions["providerOptions"],
      })
    ).stream
    const list: LanguageModelV3StreamPart[] = []
    for await (const part of stream) list.push(part)
    return { parts: list, error: parts(list, "error")[0]?.error }
  }

  test("two rounds of the same child, distinct notification ids, are both delivered", async () => {
    const h = harness({ turns: [[{ text: "one" }], [{ text: "two" }]] }, { hostTools: ["subagent"] })
    await h.ready()
    const round = wakeBlock("the same round")
    await h.drive({ prompt: userPrompt(round), wakes: ["msg_round1"] })
    // Identical content, a new id: content is never the identity, so the second
    // round still delivers even though its text is byte-identical to the first.
    await h.drive({ prompt: conversation(round, round), wakes: ["msg_round2"] })
    expect(h.prompts()).toHaveLength(2)
    expect(h.prompts()[0]).toContain("the same round")
    expect(h.prompts()[1]).toContain("the same round")
    const row = h.storage.values.get(STORAGE_SESSION + "session-1") as { wakes?: string[] }
    expect(row.wakes).toEqual(["msg_round1", "msg_round2"])
    await h.dispose()
  })

  test("two notifications in one request become one prompt carrying both, and the count advances by one", async () => {
    const h = harness({ turns: [[{ text: "both" }]] }, { hostTools: ["subagent"] })
    await h.ready()
    await h.drive({
      prompt: conversation(wakeBlock("first"), wakeBlock("second")),
      wakes: ["msg_1", "msg_2"],
    })
    expect(h.prompts()).toHaveLength(1)
    expect(h.prompts()[0]).toContain("first")
    expect(h.prompts()[0]).toContain("second")
    const row = h.storage.values.get(STORAGE_SESSION + "session-1") as {
      seen?: { count: number }
      messages?: number
      wakes?: string[]
    }
    // One prompt carried both blocks: two delivered messages, one accepted prompt.
    expect(row.seen?.count).toBe(2)
    expect(row.messages).toBe(1)
    expect(row.wakes).toEqual(["msg_1", "msg_2"])
    await h.dispose()
  })

  test("a duplicate id is dropped while a new message and a genuinely new notification deliver", async () => {
    const h = harness({ turns: [[{ text: "one" }], [{ text: "two" }], [{ text: "three" }]] }, { hostTools: ["subagent"] })
    await h.ready()
    const first = wakeBlock("first")
    const second = wakeBlock("second")
    await h.drive({ prompt: userPrompt(first), wakes: ["msg_first"] })
    // The same id arrives again with a new user message. The id is dropped and only the
    // new message reaches Vibe: the delivered notification block stays in its prefix.
    await h.drive({ prompt: conversation(first, "carry on"), wakes: ["msg_first"] })
    expect(h.prompts()).toHaveLength(2)
    expect(h.prompts()[1]).toBe("<user>\ncarry on\n</user>")
    expect(h.events.find((event) => event.event === "wake.dropped")?.data).toEqual({
      sessionID: "session-1",
      wakes: ["msg_first"],
    })
    // A new notification id and its block still deliver exactly once.
    await h.drive({ prompt: conversation(first, "carry on", second), wakes: ["msg_second"] })
    expect(h.prompts()).toHaveLength(3)
    expect(h.prompts()[2]).toContain("second")
    expect(h.prompts()[2]).not.toContain("first")
    const row = h.storage.values.get(STORAGE_SESSION + "session-1") as { wakes?: string[]; seen?: { count: number } }
    expect(row.wakes).toEqual(["msg_first", "msg_second"])
    expect(row.seen?.count).toBe(3)
    await h.dispose()
  })

  test("a committed notification id is dropped, and a request with nothing new still refuses", async () => {
    const storage = new MemoryStorage()
    const h = harness({ turns: [[{ text: "wake" }]] }, { hostTools: ["subagent"], storage })
    await h.ready()
    await h.drive({ prompt: userPrompt(wakeBlock("done")), wakes: ["msg_r"] })
    const row = storage.values.get(STORAGE_SESSION + "session-1") as { wakes?: string[] }
    expect(row.wakes).toEqual(["msg_r"])
    await h.dispose()

    // The plugin is reloaded on the same storage and the same notification arrives again.
    const revived = harness({ turns: [[{ text: "never" }]] }, { hostTools: ["subagent"], storage })
    await revived.ready()
    const second = await revived.settle({ prompt: conversation(wakeBlock("done")), wakes: ["msg_r"] })
    // The committed id is dropped rather than refused whole, and the request adds no message.
    expect(String(second.error)).toContain("adds no user message")
    expect(revived.prompts()).toHaveLength(0)
    expect(revived.events.filter((event) => event.event === "wake.dropped").map((event) => event.data)).toEqual([
      { sessionID: "session-1", wakes: ["msg_r"] },
    ])
    await revived.dispose()
  })

  test("a restored pending notification whose message is delivered is committed, not published later", async () => {
    const storage = new MemoryStorage()
    await pendingAcrossReload(storage)
    const before = storage.values.get(STORAGE_SESSION + "session-1") as { pending?: string[]; wakes?: string[] }
    expect(before.pending).toEqual(["msg_late"])
    expect(before.wakes).toBeUndefined()

    // The reload's first request goes through the real context hook and provider option:
    // the hook runs before `restore()` read the row, so its request carries no wake
    // notification — only the request's own message ids.
    const revived = harness({ turns: [[{ text: "resumed" }], [{ text: "next" }]] }, { hostTools: ["subagent"], storage })
    await revived.ready()
    expect(revived.sessions.wakeIdsFor("session-1", ["msg_late"])).toEqual([])
    const resumedHook = await hookRequest(revived, ["msg_one", "msg_two", "msg_late"])
    expect(resumedHook.options[WAKE_CHANNEL]).toEqual({ messages: ["msg_one", "msg_two", "msg_late"] })
    const resumed = await modelTurn(revived, conversation("one", "two", wakeBlock("late")), resumedHook.options)
    expect(resumed.error).toBeUndefined()
    expect(revived.prompts()).toHaveLength(1)
    // The accepted request delivered the message, so its restored id is committed and no
    // later hook publishes it as a wake.
    expect(revived.sessions.wakeIdsFor("session-1", ["msg_late"])).toEqual([])
    // SAFETY: the row is this plugin's own session record, written by the accepted turn above.
    const row = storage.values.get(STORAGE_SESSION + "session-1") as { wakes?: string[]; pending?: string[] }
    expect(row.wakes).toEqual(["msg_late"])
    expect(row.pending ?? []).toEqual([])
    // The next request's hook carries its own message ids alone, and its prompt delivers
    // only the new message.
    const nextHook = await hookRequest(revived, ["msg_one", "msg_two", "msg_late", "msg_three"])
    expect(nextHook.options[WAKE_CHANNEL]).toEqual({ messages: ["msg_one", "msg_two", "msg_late", "msg_three"] })
    const next = await modelTurn(revived, conversation("one", "two", wakeBlock("late"), "again"), nextHook.options)
    expect(next.error).toBeUndefined()
    expect(revived.prompts()).toHaveLength(2)
    expect(revived.prompts()[1]).toBe("<user>\nagain\n</user>")
    await revived.dispose()
  })

  test("a request accepted after another request's hook ran does not commit the later request's pending notification", async () => {
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let waiting = false
    let gated = true
    const h = harness(
      { turns: [[{ text: "a" }], [{ text: "b" }]] },
      {
        hostTools: ["subagent"],
        history: async () => {
          if (gated) {
            gated = false
            waiting = true
            await held
          }
          return []
        },
      },
    )
    await h.ready()
    // Request A's real hook publishes A's own message ids in its provider option, and
    // A's turn parks before reading them.
    const a = await hookRequest(h, ["msg_a"])
    const started = modelTurn(h, conversation("a"), a.options)
    await waitFor(() => (waiting ? true : undefined))
    // X is enqueued and request B's hook runs with X among its messages only.
    h.sessions.inboxEvent("session.inbox.enqueued", {
      sessionID: "session-1",
      inboxID: "msg_x",
      item: { type: "synthetic", payload: { metadata: { source: "subagent", childID: "ses_child" } } },
    })
    const b = await hookRequest(h, ["msg_a", "msg_x"])
    expect(b.options[WAKE_CHANNEL]).toEqual({ notifications: ["msg_x"], messages: ["msg_a", "msg_x"] })
    release()
    const settled = await started
    expect(settled.error).toBeUndefined()
    // A's accepted prompt did not carry X, so X stays pending and B's option still
    // publishes it.
    // SAFETY: the row is this plugin's own session record, written by the turn A accepted.
    const row = h.storage.values.get(STORAGE_SESSION + "session-1") as { wakes?: string[]; pending?: string[] }
    expect(row.wakes).toBeUndefined()
    expect(row.pending).toEqual(["msg_x"])
    expect(h.sessions.wakeIdsFor("session-1", ["msg_a", "msg_x"])).toEqual(["msg_x"])
    await h.dispose()
  })

  test("a pending id is not committed when the stamped prompt no longer renders its message", async () => {
    const storage = new MemoryStorage()
    await pendingAcrossReload(storage)

    const revived = harness({ turns: [[{ text: "three" }]] }, { hostTools: ["subagent"], storage })
    await revived.ready()
    const request = await hookRequest(revived, ["msg_one", "msg_two", "msg_late"])
    // The context still lists msg_late, but the stamped prompt renders only three, so
    // the accepted turn cannot claim the notification was delivered.
    const stamped = [
      ...conversation("one", "two").map((message, index) => ({ ...message, id: ["msg_one", "msg_two"][index]! })),
      { role: "user" as const, id: "msg_three", content: [{ type: "text" as const, text: "three" }] },
    ]
    const settled = await modelTurn(revived, stamped, request.options)
    expect(settled.error).toBeUndefined()
    expect(revived.prompts()).toHaveLength(1)
    // SAFETY: the row is this plugin's own session record, written by the turn above.
    const row = storage.values.get(STORAGE_SESSION + "session-1") as { wakes?: string[]; pending?: string[] }
    expect(row.wakes).toBeUndefined()
    expect(row.pending).toEqual(["msg_late"])
    expect(revived.sessions.wakeIdsFor("session-1", ["msg_late"])).toEqual(["msg_late"])
    await revived.dispose()
  })

  test("the pending set is fed by every background result, and by nothing else", async () => {
    const h = harness({ turns: [[{ text: "woken" }]] }, { hostTools: ["subagent"] })
    await h.ready()
    /** The metadata a background notification carries: its source, and the id of the work. */
    type Metadata = { readonly source: string; readonly jobID?: string; readonly childID?: string; readonly shellID?: string }
    const enqueue = (inboxID: string, metadata: Metadata) =>
      h.sessions.inboxEvent("session.inbox.enqueued", {
        sessionID: "session-1",
        inboxID,
        item: { type: "synthetic", payload: { metadata } },
      })
    enqueue("msg_in", { source: "subagent", childID: "ses_child" })
    // The widened filter (§3.9): a shell command OpenCode moved to the background, a code-mode
    // job and generated media all wake the session, each naming the work it reports.
    enqueue("msg_shell", { source: "shell", shellID: "sh_1", jobID: "sh_1" })
    enqueue("msg_code", { source: "codemode", jobID: "job_1" })
    enqueue("msg_image", { source: "generate_image", jobID: "job_2" })
    enqueue("msg_video", { source: "generate_video", jobID: "job_3" })
    // A source this build does not know, and a background item that names no work, are not
    // wakes: the id is what says which run a message reports.
    enqueue("msg_other", { source: "todo" })
    enqueue("msg_noid", { source: "shell" })
    expect(
      h.sessions.wakeIdsFor("session-1", [
        "msg_in",
        "msg_shell",
        "msg_code",
        "msg_image",
        "msg_video",
        "msg_other",
        "msg_noid",
        "msg_x",
      ]),
    ).toEqual(["msg_in", "msg_shell", "msg_code", "msg_image", "msg_video"])
    // The note says what woke the session, so a report reads it from one line.
    const notes = h.events.filter((event) => event.event === "wake.enqueued")
    expect(notes[1]!.data).toEqual({
      sessionID: "session-1",
      notification: "msg_shell",
      source: "shell",
      id: "sh_1",
    })
    await h.drive({ prompt: userPrompt(wakeBlock("woken")), wakes: ["msg_in"] })
    // Delivered: out of the pending set, committed in the row.
    expect(h.sessions.wakeIdsFor("session-1", ["msg_in"])).toEqual([])
    const row = h.storage.values.get(STORAGE_SESSION + "session-1") as { wakes?: string[] }
    expect(row.wakes).toEqual(["msg_in"])
    await h.dispose()
  })

  test("a replay that proves a cancelled turn arrived commits the notification it carried", async () => {
    const storage = new MemoryStorage()
    // The second prompt is journalled and never confirmed, so the next turn has to read the replay.
    const h = harness(
      { ...HELD_SECOND_TURN, echoGate: [null, "abort-now"] },
      { hostTools: [], cancelSettleMs: 100, storage },
    )
    await h.ready()
    const enqueue = (inboxID: string) =>
      h.sessions.inboxEvent("session.inbox.enqueued", {
        sessionID: "session-1",
        inboxID,
        item: { type: "synthetic", payload: { metadata: { source: "subagent", childID: "ses_child" } } },
      })
    enqueue("msg_a")
    await h.drive({ prompt: userPrompt("one"), wakes: ["msg_a"] })
    enqueue("msg_b")
    const abort = new AbortController()
    const cancelledTurn = h.settle({ prompt: conversation("one", "two"), wakes: ["msg_b"], signal: abort.signal })
    await waitFor(() => (h.entries("turn-pending").length > 0 ? true : undefined))
    abort.abort()
    await cancelledTurn

    await h.drive({ prompt: conversation("one", "two", "three") })

    // SAFETY: the row is this plugin's own session record, written by the turn above.
    const row = storage.values.get(STORAGE_SESSION + "session-1") as { wakes?: string[]; pending?: string[] }
    expect(row.wakes).toEqual(["msg_a", "msg_b"])
    expect(row.pending).toBeUndefined()
    expect(h.sessions.wakeIdsFor("session-1", ["msg_b"])).toEqual([])
    await h.dispose()
  })

  test("a cancelled notification id leaves the pending set and never the row's committed ones", async () => {
    const storage = new MemoryStorage()
    const h = harness({ turns: [[{ text: "one" }], [{ text: "two" }]] }, { hostTools: [], storage })
    await h.ready()
    const enqueued = (inboxID: string) => ({
      sessionID: "session-1",
      inboxID,
      item: { type: "synthetic", payload: { metadata: { source: "subagent", childID: "ses_child" } } },
    })
    h.sessions.inboxEvent("session.inbox.enqueued", enqueued("msg_pending"))
    h.sessions.inboxEvent("session.inbox.enqueued", enqueued("msg_delivered"))
    expect(h.sessions.wakeIdsFor("session-1", ["msg_pending", "msg_delivered"])).toEqual([
      "msg_pending",
      "msg_delivered",
    ])
    // One request carries the second id, so the row commits it.
    await h.drive({ prompt: userPrompt(wakeBlock("delivered")), wakes: ["msg_delivered"] })
    // The host cancels both messages. The one no request carried must not be published:
    // its result was withdrawn, and the `context` hook reads the pending set alone.
    h.sessions.inboxEvent("session.inbox.cancelled", { sessionID: "session-1", inboxID: "msg_pending" })
    h.sessions.inboxEvent("session.inbox.cancelled", { sessionID: "session-1", inboxID: "msg_delivered" })
    expect(h.sessions.wakeIdsFor("session-1", ["msg_pending", "msg_delivered"])).toEqual([])
    // The committed id is the row's, not the pending set's, so the cancellation cannot
    // take it back: the row the next turn writes still lists it, and the withdrawn id is
    // in no row at all.
    await h.drive({ prompt: conversation(wakeBlock("delivered"), "next") })
    // SAFETY: the row is this plugin's own session record, written by the turn above.
    const row = storage.values.get(STORAGE_SESSION + "session-1") as { wakes?: string[]; pending?: string[] }
    expect(row.wakes).toEqual(["msg_delivered"])
    expect(row.pending ?? []).toEqual([])
    await h.dispose()
  })

  test("an enqueued notification that no request carried survives a reload", async () => {
    const storage = new MemoryStorage()
    const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]] }, { hostTools: [], storage })
    await h.ready()
    // A first turn, so a session row exists at all.
    await h.drive({ prompt: userPrompt("hello") })
    // The child's result lands between two requests, which is the case a reload loses.
    h.sessions.inboxEvent("session.inbox.enqueued", {
      sessionID: "session-1",
      inboxID: "msg_after",
      item: { type: "synthetic", payload: { metadata: { source: "subagent", childID: "ses_child" } } },
    })
    // An ordinary turn, carrying no wake, still writes the row.
    await h.drive({ prompt: conversation("hello", "two") })
    const row = storage.values.get(STORAGE_SESSION + "session-1") as { wakes?: string[]; pending?: string[] }
    // Neither delivered nor committed: it must not look unread from Vibe's side…
    expect(row.wakes).toBeUndefined()
    // …but it must be on disk, or the reload has nothing to restore.
    expect(row.pending).toEqual(["msg_after"])
    await h.dispose()

    const revived = harness({ turns: [[{ text: "resumed" }], [{ text: "woken" }]] }, { hostTools: [], storage })
    await revived.ready()
    // Nothing is loaded yet: `restore()` is called from `turn()`, and the `context`
    // hook that reads `wakeIdsFor` runs before the request reaches `turn()` — so the
    // first request after a reload cannot publish a restored id.
    expect(revived.sessions.wakeIdsFor("session-1", ["msg_after"])).toEqual([])
    // One ordinary request loads the row. It extends the delivered history, so it
    // continues the same Vibe session instead of reseeding it.
    await revived.drive({ prompt: conversation("hello", "two", "resume") })
    // Now the pending set is in memory, so the context hook can publish the id.
    expect(revived.sessions.wakeIdsFor("session-1", ["msg_after", "msg_other"])).toEqual(["msg_after"])
    // And it is delivered rather than refused as already committed.
    await revived.drive({ prompt: conversation("hello", "two", "resume", wakeBlock("late")), wakes: ["msg_after"] })
    expect(revived.prompts()).toHaveLength(2)
    const after = storage.values.get(STORAGE_SESSION + "session-1") as { wakes?: string[]; pending?: string[] }
    expect(after.wakes).toEqual(["msg_after"])
    expect(after.pending ?? []).toEqual([])
    await revived.dispose()
  })

  test("a delivered id leaves the pending set on acceptance, and stays out of it afterwards", async () => {
    const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]] }, { hostTools: [] })
    await h.ready()
    h.sessions.inboxEvent("session.inbox.enqueued", {
      sessionID: "session-1",
      inboxID: "msg_one",
      item: { type: "synthetic", payload: { metadata: { source: "subagent", childID: "ses_child" } } },
    })
    expect(h.sessions.wakeIdsFor("session-1", ["msg_one"])).toEqual(["msg_one"])
    await h.drive({ prompt: userPrompt(wakeBlock("one")), wakes: ["msg_one"] })
    expect(h.sessions.wakeIdsFor("session-1", ["msg_one"])).toEqual([])
    const row = h.storage.values.get(STORAGE_SESSION + "session-1") as { pending?: string[] }
    expect(row.pending ?? []).toEqual([])
    await h.dispose()
  })

  test("an id the row already commits is never restored as pending, so the session is not wedged", async () => {
    const storage = new MemoryStorage()
    const h = harness({ turns: [[{ text: "wake" }]] }, { hostTools: [], storage })
    await h.ready()
    await h.drive({ prompt: userPrompt(wakeBlock("done")), wakes: ["msg_x"] })
    // The row a stale writer would leave: the id is committed, and still listed as never
    // carried. Only the ledger decides; the pending list cannot contradict it.
    const delivered = storage.values.get(STORAGE_SESSION + "session-1") as Record<string, unknown>
    expect(delivered.wakes).toEqual(["msg_x"])
    storage.values.set(STORAGE_SESSION + "session-1", { ...delivered, pending: ["msg_x"] })
    await h.dispose()

    const revived = await restarted(storage)
    // One ordinary turn loads the row.
    await revived.drive({ prompt: conversation(wakeBlock("done"), "next") })
    // A delivered id is not undelivered, so the `context` hook must publish nothing: an
    // id in both sets is refused by the admission gate on every request that carries it.
    expect(revived.sessions.wakeIdsFor("session-1", ["msg_x"])).toEqual([])
    // With nothing published, the next request goes through instead of being refused.
    const following = await revived.settle({ prompt: conversation(wakeBlock("done"), "next", "again") })
    expect(following.error).toBeUndefined()
    expect(revived.prompts()).toHaveLength(2)
    await revived.dispose()
  })

  test("an id the ledger already commits is never enqueued again, in memory or in the row", async () => {
    const storage = new MemoryStorage()
    const h = harness({ turns: [[{ text: "one" }], [{ text: "two" }]] }, { hostTools: [], storage })
    await h.ready()
    await h.drive({ prompt: userPrompt(wakeBlock("dup")), wakes: ["msg_dup"] })
    // The same notification id arrives again after it was delivered.
    h.sessions.inboxEvent("session.inbox.enqueued", {
      sessionID: "session-1",
      inboxID: "msg_dup",
      item: { type: "synthetic", payload: { metadata: { source: "subagent", childID: "ses_child" } } },
    })
    // Delivered already, so it cannot also be pending.
    expect(h.sessions.wakeIdsFor("session-1", ["msg_dup"])).toEqual([])
    // An ordinary turn carries that reading into the row.
    await h.drive({ prompt: conversation(wakeBlock("dup"), "two") })
    const row = storage.values.get(STORAGE_SESSION + "session-1") as { wakes?: string[]; pending?: string[] }
    expect(row.wakes).toEqual(["msg_dup"])
    expect(row.pending ?? []).toEqual([])
    await h.dispose()

    const revived = await restarted(storage)
    await revived.drive({ prompt: conversation(wakeBlock("dup"), "two", "resume") })
    // Nothing was restored as pending, and the session accepts the next request instead
    // of refusing it as an already-delivered notification.
    expect(revived.sessions.wakeIdsFor("session-1", ["msg_dup"])).toEqual([])
    const next = await revived.settle({ prompt: conversation(wakeBlock("dup"), "two", "resume", "again") })
    expect(next.error).toBeUndefined()
    expect(revived.prompts()).toHaveLength(2)
    await revived.dispose()
  })
})

describe("the provider stream hand-off", () => {
  /** Reads one provider stream to its end, the way the host consumes it. */
  async function collect(stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> {
    const list: LanguageModelV3StreamPart[] = []
    const reader = stream.getReader()
    for (;;) {
      const next = await reader.read()
      if (next.done) return list
      list.push(next.value)
    }
  }

  /** The headers the `model.request` hook wrote, routed to this harness's runtime. */
  function headersFor(h: Harness): Record<string, string> {
    return {
      [SESSION_HEADER]: "session-1",
      [KIND_HEADER]: "primary",
      [AGENT_HEADER]: "build",
      [ROUTE_HEADER]: h.dir,
    }
  }

  /** Registers this harness's runtime and opens one injecting request's stream. */
  async function injecting(h: Harness, signal?: AbortSignal) {
    register(h.dir, h.sessions)
    const model = new VibeLanguageModel("test-model")
    const head = headersFor(h)
    const first = (
      await model.doStream({
        prompt: userPrompt("delegate this"),
        tools: [...PASSED_TOOLS],
        headers: head,
        ...(signal === undefined ? {} : { abortSignal: signal }),
      })
    ).stream
    return { model, head, first }
  }

  /**
   * Reads one provider stream to its end and fails loudly when it never closes. The
   * budget is only the guard that turns that hang into a failed assertion: the close
   * itself is event-driven, and the turn cannot end while its park is outstanding.
   */
  async function closedAtOnce(stream: ReadableStream<LanguageModelV3StreamPart>) {
    const closed = await Promise.race([
      collect(stream).then((list) => ({ list, closed: true as const })),
      new Promise<{ list: undefined; closed: false }>((resolve) =>
        setTimeout(() => resolve({ list: undefined, closed: false }), 20_000),
      ),
    ])
    expect(closed.closed).toBe(true)
    return closed.list ?? []
  }

  /** The shape every hand-off closes with: the injected call, one `tool-calls` finish. */
  function handOff(h: Harness, delivered: ReadonlyArray<LanguageModelV3StreamPart>) {
    const call = toolCalls(delivered).find((part) => HOST_CALL.test(part.toolCallId))
    expect(call).toBeDefined()
    expect(h.sessions.parkCount).toBe(1)
    expect(finish(delivered)?.finishReason.unified).toBe("tool-calls")
    return call!
  }

  test("the injecting request's stream closes while the park is still injected; the continuation request finishes the turn", async () => {
    const h = harness({ turns: [DELEGATE_TURN] }, { hostTools: ["subagent"] })
    await h.ready()
    try {
      const { model, head, first } = await injecting(h)
      // Red before the hand-off: the stream was welded to the whole ACP turn, so it
      // cannot complete while the park is still injected — the turn waits on the park,
      // the park on the continuation, the continuation on this very stream closing.
      const firstParts = await closedAtOnce(first)
      // The stream ended with the injected host call and a `tool-calls` finish
      // while the park is still injected: the turn keeps running, detached.
      handOff(h, firstParts)
      const call = toolCalls(firstParts).find((part) => HOST_CALL.test(part.toolCallId))
      expect(call?.providerExecuted).toBeUndefined()
      expect(finish(firstParts)?.finishReason.unified).toBe("tool-calls")
      // The rest of the turn is not in the closed stream.
      expect(text(firstParts)).not.toContain("delegated")

      // The continuation request carries the native result; its own stream is
      // what the rest of the turn — and its real finish — lands in.
      const second = (
        await model.doStream({
          prompt: continuation("delegate this", call!.toolCallId, {
            type: "text",
            value: "child ses_123 is working in the background",
          }),
          headers: head,
        })
      ).stream
      const rest = await collect(second)
      expect(h.sessions.parkCount).toBe(0)
      expect(mcpResult(h).content[0]!.text).toContain("ses_123")
      expect(h.events.some((entry) => entry.event === "park.resolved")).toBe(true)
      expect(text(rest)).toContain("delegated")
      expect(finish(rest)?.finishReason.unified).toBe("stop")
      expect(h.prompts()).toHaveLength(1)
    } finally {
      await h.dispose()
    }
  })

  test("a detached turn the continuation never reaches fails its park closed at turn end, and the closed stream takes nothing more", async () => {
    const h = harness(
      {
        turns: [
          [
            ...BRIDGED_CALL,
            // The park is injected and this request's stream closes; then the test lets
            // the turn end on its own with the park still outstanding: no continuation
            // is ever sent.
            { gate: "end-the-turn" },
            { text: "a tail no open stream can carry" },
          ],
        ],
      },
      { hostTools: ["subagent"] },
    )
    await h.ready()
    try {
      const { first } = await injecting(h)
      const delivered = await collect(first)
      handOff(h, delivered)

      // The detached turn ends with its park still injected. The park is failed
      // closed there — the bridge answers the waiting tools/call instead of
      // leaving it to Vibe's MCP bound — and leaves the registry.
      h.open("end-the-turn")
      await waitFor(() => (h.entries("mcp-result").length > 0 ? true : undefined))
      const abandoned = mcpResult(h)
      expect(abandoned.isError).toBe(true)
      expect(abandoned.content[0]!.text).toContain("was stopped")
      expect(abandoned.content[0]!.text).toContain("turn ended")
      expect(
        h.events.some((entry) => entry.event === "park.abandoned" && String(entry.data?.reason) === "turn ended"),
      ).toBe(true)
      expect(h.sessions.parkCount).toBe(0)
      expect(h.events.some((entry) => entry.event === "turn.ended")).toBe(true)

      // That completion reached the stream closed at the hand-off as nothing: no
      // second close, no error part, no part after the finish, and no tail.
      expect(parts(delivered, "finish")).toHaveLength(1)
      expect(parts(delivered, "error")).toHaveLength(0)
      expect(delivered[delivered.length - 1]?.type).toBe("finish")
      expect(text(delivered)).not.toContain("a tail no open stream can carry")
      expect(h.prompts()).toHaveLength(1)
    } finally {
      await h.dispose()
    }
  })

  test("a cancel landing in the hand-off window, after the close and before the rebind, fails the park closed", async () => {
    const h = harness(
      {
        turns: [
          [
            { call: { id: "c1", tool: BRIDGED, input: SUBAGENT_INPUT } },
            { permission: { id: "c1" } },
            // Awaited, as Vibe's own bridged call blocks its turn, so the park is
            // certainly injected by the time the stream closes at the hand-off.
            { mcpCall: { tool: "subagent", input: SUBAGENT_INPUT } },
            { text: "a tail behind the cancel" },
          ],
        ],
      },
      { hostTools: ["subagent"], cancelSettleMs: 300 },
    )
    await h.ready()
    try {
      const abort = new AbortController()
      const { model, head, first } = await injecting(h, abort.signal)
      // Returns only once the hand-off closed the stream, so the abort below is
      // strictly inside the window: closed stream, park injected, no rebind yet.
      const delivered = await collect(first)
      const call = handOff(h, delivered)

      // The cancel of the step that just ended. The stream it would have cancelled
      // is closed, so only the request's own signal can carry it — and it must
      // still reach the detached turn, or the park outlives every way to answer it.
      abort.abort()
      // The abort reached the detached turn and failed its park closed there. Vibe's
      // notice is best effort and §3.5 terminates the job in this window, so whether the
      // child read it is not observable — the plugin's own record is what is pinned.
      expect(await abandonedWith(h, "fenced: aborted")).toContain("was stopped")
      expect(h.sessions.parkCount).toBe(0)

      // The close the cancel provoked, and the turn's own end, never touched the
      // already-closed stream.
      expect(parts(delivered, "finish")).toHaveLength(1)
      expect(parts(delivered, "error")).toHaveLength(0)
      expect(text(delivered)).not.toContain("a tail behind the cancel")

      // A continuation that arrives after the abandonment is discarded, never
      // replayed, and no prompt is sent for it.
      const late = (
        await model.doStream({
          prompt: continuation("delegate this", call!.toolCallId, { type: "text", value: "late native result" }),
          headers: head,
        })
      ).stream
      const lateParts = await collect(late)
      expect(String((parts(lateParts, "error")[0]?.error as Error).message)).toContain("adds no user message")
      // Discarded, and no prompt for it: a replayed result would have sent one. Whether
      // Vibe got the first answer at all is not observable — §3.5 killed it — and a second
      // one is impossible from the bridge's side, which drops a park on its first answer.
      expect(h.prompts()).toHaveLength(1)
    } finally {
      await h.dispose()
    }
  })
})

describe("a native call beside a parked bridged call", () => {
  /**
   * One step in which the model calls a native tool and a bridged host tool at once.
   * The native call is announced first and stays open until the test opens its gate;
   * the bridged call is started without awaiting, as Vibe's own call would block the
   * turn, so both are live in the same step.
   */
  const PARALLEL_TURN = [
    { call: { id: "bash-1", tool: "search_tool_functions", input: { query: "ls" } } },
    { call: { id: "c1", tool: BRIDGED, input: SUBAGENT_INPUT } },
    { permission: { id: "c1" } },
    { mcpCallAsync: { tool: "subagent", input: SUBAGENT_INPUT } },
    { gate: "bash-finishes" },
    { update: { id: "bash-1", status: "completed", text: "listing" } },
  ]

  /** The index of a part by kind and id, or -1 when the step does not carry it. */
  function at(turn: LiveTurn, kind: "tool-call" | "tool-result", id: string): number {
    return turn.parts.findIndex((part) => part.type === kind && part.toolCallId === id)
  }

  /** Every named native result is in the step, before the host call that ends it. */
  function settledBeforeHost(turn: LiveTurn, toolCallId: string, ids: readonly string[]): void {
    const hostAt = at(turn, "tool-call", toolCallId)
    for (const id of ids) {
      expect(at(turn, "tool-result", id)).toBeGreaterThanOrEqual(0)
      expect(at(turn, "tool-result", id)).toBeLessThan(hostAt)
    }
    expect(finish(turn.parts)?.finishReason.unified).toBe("tool-calls")
  }

  /** Drives the turn the parallel scripts share until its park exists. */
  async function parkedAgainst(h: Harness, signal?: AbortSignal): Promise<LiveTurn> {
    const turn = h.driveLive({
      prompt: userPrompt("both"),
      tools: PASSED,
      ...(signal === undefined ? {} : { signal }),
    })
    // The bridged call is parked while the native calls are still running.
    await waitFor(() => (h.sessions.parkCount > 0 ? true : undefined))
    return turn
  }

  test("the native result is emitted in the same step as its call, before the host call", async () => {
    const h = harness({ turns: [PARALLEL_TURN] }, { hostTools: ["subagent"] })
    await h.ready()
    try {
      const turn1 = await parkedAgainst(h)
      // Its host call must not end the step before the native result arrives: OpenCode
      // would settle without a result its provider-executed call promised.
      h.open("bash-finishes")
      const toolCallId = await parked(turn1)

      expect(toolCalls(turn1.parts).find((part) => part.toolCallId === "bash-1")?.providerExecuted).toBe(true)
      settledBeforeHost(turn1, toolCallId, ["bash-1"])

      // The continuation carries the rest of the turn and no result for a call it
      // never announced: that is the shape OpenCode rejects.
      const turn2 = await h.settle({
        prompt: continuation("both", toolCallId, { type: "text", value: "child working" }),
      })
      expect(turn2.error).toBeUndefined()
      expect(turn2.parts.some((part) => part.type === "tool-result" && part.toolCallId === "bash-1")).toBe(false)
      expect(turn2.parts.some((part) => part.type === "tool-call" && part.toolCallId === "bash-1")).toBe(false)
      await turn1.done
    } finally {
      await h.dispose()
    }
  }, 30_000)

  test("a native call that already settled does not delay the park", async () => {
    const h = harness(
      {
        turns: [
          [
            { call: { id: "bash-1", tool: "search_tool_functions", input: { query: "ls" } } },
            { update: { id: "bash-1", status: "completed", text: "listing" } },
            { call: { id: "c1", tool: BRIDGED, input: SUBAGENT_INPUT } },
            { permission: { id: "c1" } },
            { mcpCallAsync: { tool: "subagent", input: SUBAGENT_INPUT } },
            { gate: "hold" },
            { text: "after" },
          ],
        ],
      },
      { hostTools: ["subagent"] },
    )
    await h.ready()
    try {
      const turn1 = await parkedAgainst(h)
      const toolCallId = await parked(turn1)
      settledBeforeHost(turn1, toolCallId, ["bash-1"])
      const settling = h.settle({
        prompt: continuation("both", toolCallId, { type: "text", value: "child working" }),
      })
      await waitFor(() => (h.events.some((entry) => entry.event === "turn.continuation") ? true : undefined))
      h.open("hold")
      await settling
      await turn1.done
    } finally {
      await h.dispose()
    }
  }, 30_000)

  test("the park waits for every native call the step announced", async () => {
    const h = harness(
      {
        turns: [
          [
            { call: { id: "bash-1", tool: "search_tool_functions", input: { query: "one" } } },
            { call: { id: "bash-2", tool: "search_tool_functions", input: { query: "two" } } },
            { call: { id: "c1", tool: BRIDGED, input: SUBAGENT_INPUT } },
            { permission: { id: "c1" } },
            { mcpCallAsync: { tool: "subagent", input: SUBAGENT_INPUT } },
            { gate: "bash-one" },
            { update: { id: "bash-1", status: "completed", text: "one" } },
            { gate: "bash-two" },
            { update: { id: "bash-2", status: "completed", text: "two" } },
          ],
        ],
      },
      { hostTools: ["subagent"] },
    )
    await h.ready()
    try {
      const turn1 = await parkedAgainst(h)
      h.open("bash-one")
      // The first result is in the step, but the second call is still open, so the
      // host call must not have been injected yet.
      await waitFor(() => (at(turn1, "tool-result", "bash-1") >= 0 ? true : undefined))
      expect(
        turn1.parts.some((part) => part.type === "tool-call" && part.toolCallId !== undefined && HOST_CALL.test(part.toolCallId)),
      ).toBe(false)
      h.open("bash-two")
      const toolCallId = await parked(turn1)
      settledBeforeHost(turn1, toolCallId, ["bash-1", "bash-2"])
      await h.settle({
        prompt: continuation("both", toolCallId, { type: "text", value: "child working" }),
      })
      await turn1.done
    } finally {
      await h.dispose()
    }
  }, 30_000)

  test("an interrupt while the park waits abandons it without a host call", async () => {
    const h = harness(
      // The same announcement and park as the cases above, held open until the abort.
      { turns: [[...PARALLEL_TURN.slice(0, 4), { gate: "never" }]] },
      { hostTools: ["subagent"], cancelSettleMs: 300 },
    )
    await h.ready()
    try {
      const abort = new AbortController()
      const turn1 = await parkedAgainst(h, abort.signal)
      abort.abort()
      await turn1.done
      // No host call was ever injected, so no native execution outlived the step.
      expect(
        turn1.parts.some((part) => part.type === "tool-call" && part.toolCallId !== undefined && HOST_CALL.test(part.toolCallId)),
      ).toBe(false)
      expect(finish(turn1.parts)?.finishReason.unified).toBe("stop")
      expect(h.sessions.parkCount).toBe(0)
      expect(h.events.some((entry) => entry.event === "park.abandoned")).toBe(true)
    } finally {
      await h.dispose()
    }
  }, 30_000)
})

test("a legacy host result after reload is discarded without sending a new prompt", async () => {
  const h = harness({ turns: [DELEGATE_TURN] }, { hostTools: ["subagent"] })
  try {
    await h.ready()
    const late = await h.settle({
      prompt: continuation("delegate this", "host-1", { type: "text", value: "late native result" }),
    })
    expect(finish(late.parts)?.finishReason.raw).toBe("abandoned")
    expect(h.prompts()).toHaveLength(0)
  } finally {
    await h.dispose()
  }
}, 30_000)

test("a reloaded plugin does not reuse a host call ID in the same conversation", async () => {
  const storage = new MemoryStorage()
  const first = harness({ turns: [DELEGATE_TURN] }, { hostTools: ["subagent"], storage })
  const completed = { type: "text", value: "done" } as const
  let firstId: string
  try {
    await first.ready()
    const turn = first.driveLive({ prompt: userPrompt("delegate this") })
    firstId = await parked(turn)
    await first.settle({ prompt: continuation("delegate this", firstId, completed) })
    await turn.done
  } finally {
    await first.dispose()
  }

  const second = harness({ turns: [DELEGATE_TURN] }, { hostTools: ["subagent"], storage })
  try {
    await second.ready()
    // OpenCode sends earlier tool calls as part of the resumed conversation.
    const turn = second.driveLive({
      prompt: [...continuation("delegate this", firstId, completed), ...userPrompt("again")],
    })
    const nextId = await parked(turn)
    expect(nextId).toMatch(HOST_CALL)
    expect(normalizedForMistral(nextId)).not.toBe(normalizedForMistral(firstId))
  } finally {
    await second.dispose()
  }
}, 30_000)

/**
 * A slow bridged call (ARCHITECTURE §4.6): it gets OpenCode's own
 * rules and dock, waits its bound for the result, and — when the result is slower than that —
 * is answered as still running in OpenCode and delivered back as a wake keyed by its own call
 * id. Every case drives the bound through `backgroundAfterMs`, so no case waits 45 s.
 */
describe("a slow bridged call", () => {
  /**
   * A bridged call Vibe awaits, then the text it writes afterwards. `mcpCall` blocks, as Vibe's
   * own MCP client does, so the bound is what decides whether that text is written before or
   * after the request's stream ends.
   */
  const SLOW = [
    { call: { id: "c1", tool: BRIDGED, input: SUBAGENT_INPUT } },
    { permission: { id: "c1" } },
    { mcpCall: { tool: "subagent", input: SUBAGENT_INPUT } },
    { text: "after" },
  ]

  /** The same call, then a second bridged call in a step of its own. */
  const STEPS = [
    ...SLOW.slice(0, 3),
    { call: { id: "c2", tool: BRIDGED_TODO, input: TODO_INPUT } },
    { permission: { id: "c2" } },
    { mcpCall: { tool: "todowrite", input: TODO_INPUT } },
    { text: "after" },
  ]

  /**
   * Three calls in one turn: the first is answered by a continuation, the second is declined,
   * and the third arrives once the stream it would have been injected into is closed.
   */
  const CASCADE = [
    { call: { id: "c1", tool: BRIDGED, input: SUBAGENT_INPUT } },
    { permission: { id: "c1" } },
    { mcpCall: { tool: "subagent", input: SUBAGENT_INPUT } },
    { call: { id: "c2", tool: BRIDGED_TODO, input: TODO_INPUT } },
    { permission: { id: "c2" } },
    { mcpCall: { tool: "todowrite", input: TODO_INPUT } },
    { call: { id: "c3", tool: BRIDGED_TODO, input: TODO_INPUT } },
    { permission: { id: "c3" } },
  ]

  /** These cases' session id, so the assertions below read as the host's own events. */
  const SESSION = "session-1"

  /** How OpenCode settles a stopped call: `aborted`, or, for a `shell`, a failure it marks interrupted. */
  const ABORTED = { error: { type: "aborted", message: "Tool execution interrupted" } }
  const INTERRUPTED = {
    error: { type: "tool.execution", message: "building\n\nCommand interrupted by the user (shell ID: sh_1)." },
    metadata: { shellID: "sh_1", interrupted: true, truncated: false },
  }
  const STOPS = [
    ["as `aborted`", ABORTED],
    ["as an interrupted command", INTERRUPTED],
  ] as const

  /** One hybrid case's script, its bound, the tools it bridges and the request it carries. */
  interface Rig {
    readonly script: unknown
    readonly bound?: number
    readonly tools?: ReadonlyArray<string>
    readonly passed?: LanguageModelV3CallOptions["tools"]
    readonly cancelSettleMs?: number
    /** Makes the synthetic surface refuse, the way a session that is gone would. */
    readonly fail?: string
    /** Leaves the session without a synthetic surface, as a host that offers none does. */
    readonly bare?: boolean
    /**
     * How long an emitted call waits for the host's first tool event. 0, the default here, is a
     * host that publishes none: the stream ends at the call. The parallel cases below publish
     * the events and name a long wait.
     */
    readonly eventWait?: number
  }

  /** A hybrid session whose first bridged call is already parked. */
  async function hybrid(rig: Rig): Promise<{
    h: Harness
    synthetic: MemorySynthetic
    turn1: LiveTurn
    toolCallId: string
  }> {
    const synthetic = new MemorySynthetic()
    if (rig.fail !== undefined) synthetic.fail = rig.fail
    const h = harness(rig.script, {
      hostTools: rig.tools ?? ["subagent"],
      ...(rig.bare === true ? undefined : { synthetic: synthetic.synthetic }),
      backgroundAfterMs: rig.bound ?? 5_000,
      toolEventWaitMs: rig.eventWait ?? 0,
      // Only the case that measures a fence names a settle bound; the rest take the default.
      ...(rig.cancelSettleMs === undefined ? undefined : { cancelSettleMs: rig.cancelSettleMs }),
    })
    await h.ready()
    const prompt = userPrompt("delegate this")
    const turn1 = h.driveLive(rig.passed === undefined ? { prompt } : { prompt, tools: rig.passed })
    return { h, synthetic, turn1, toolCallId: await parked(turn1) }
  }

  /** The answer the host publishes when the dock declined the call `toolCallId` names. */
  async function declined(h: Harness, toolCallId: string, tool = "subagent"): Promise<void> {
    await h.sessions.permissionAsked({ sessionID: SESSION, requestID: `per_${toolCallId}`, toolCallId })
    h.sessions.permissionReplied({ sessionID: SESSION, requestID: `per_${toolCallId}`, reply: "reject" })
    h.sessions.toolSettled({
      sessionID: SESSION,
      toolCallId,
      error: { type: "aborted", message: "The user declined this tool call" },
    })
  }

  /** Waits for the bound to answer the parked call as still running, and for that turn to end. */
  async function backgrounded(h: Harness, turn1: LiveTurn): Promise<void> {
    await waitFor(() => (h.entries("mcp-result").length > 0 ? true : undefined))
    await turn1.done
  }

  /** The continuation that answers the first park: driven, because it ends at the next one. */
  function answers(h: Harness, toolCallId: string, value: string): LiveTurn {
    return h.driveLive({
      prompt: continuation("delegate this", toolCallId, { type: "text", value }),
      tools: PASSED,
    })
  }

  /** The user stops the session on a call OpenCode is still running: no ask was answered. */
  function stopped(h: Harness, toolCallId: string, as: typeof ABORTED | typeof INTERRUPTED = ABORTED): void {
    h.sessions.toolSettled({ sessionID: SESSION, toolCallId, ...as })
  }

  /** The sentence Vibe is given at the bound, verbatim: it is what the model acts on. */
  function stillRunning(tool: string, id: string): string {
    return (
      `\`${tool}\` is still running, or waiting for the user's approval. Do not call it again. Its result arrives ` +
      `later as a message with id="${id}". Do the work that does not need it; if there is none, end your turn.`
    )
  }

  /** The wake one backgrounded call's result is delivered as, envelope and all. */
  function backgroundResult(state: string, id: string, body: string): string {
    return `<background-result kind="tool" id="${id}" state="${state}" tool="subagent">\n${body}\n</background-result>`
  }

  /** The notice that wakes a session after OpenCode declined a call (§4.6). */
  function carrier(tool: string, id: string): string {
    return `vibe-agent: the user declined ${tool} (${id}); Vibe continues its turn.`
  }

  test("an ask answered inside the bound runs", async () => {
    const { h, turn1, toolCallId } = await hybrid({ script: { turns: [DELEGATE_TURN] } })
    try {
      await h.sessions.permissionAsked({ sessionID: SESSION, requestID: "per_1", toolCallId })
      const turn2 = await h.settle({
        prompt: continuation("delegate this", toolCallId, { type: "text", value: "ok" }),
      })
      await turn1.done
      const result = mcpResult(h)
      expect(result.isError).toBeUndefined()
      expect(result.content).toEqual([{ type: "text", text: "ok" }])
      expect(text(turn2.parts)).toContain("delegated")
    } finally {
      await h.dispose()
    }
  })

  test("no result by the bound: Vibe is told the call is still running, and its later text waits", async () => {
    const { h, turn1, toolCallId } = await hybrid({ script: { turns: [SLOW] }, bound: 100 })
    try {
      const answer = await mcpAnswer(h)
      expect(answer.isError).toBeUndefined()
      expect(answer.content).toEqual([{ type: "text", text: stillRunning("subagent", toolCallId) }])
      // The turn ends normally. Its text after that answer belongs to a stream the host
      // closed at the park, so it is replayed on the next request instead of being dropped.
      await turn1.done
      const next = await h.settle({ prompt: continuation("delegate this", toolCallId, { type: "text", value: "slow" }) })
      expect(next.parts[0]?.type).toBe("text-start")
      expect(text(next.parts)).toBe("after")
      expect(finish(next.parts)?.finishReason.unified).toBe("stop")
      expect(h.prompts()).toHaveLength(1)
    } finally {
      await h.dispose()
    }
  })

  test("a late success becomes one background-result wake keyed by the call id", async () => {
    const { h, synthetic, turn1, toolCallId } = await hybrid({
      script: { turns: [SLOW, [{ text: "woken" }]] },
      bound: 100,
    })
    try {
      await backgrounded(h, turn1)
      // OpenCode finished the tool late: its real outcome is delivered, not discarded.
      h.sessions.toolSettled({ sessionID: SESSION, toolCallId, content: [{ type: "text", text: "late" }] })
      const result = backgroundResult("completed", toolCallId, "late")
      const [posted] = await waitFor(() => (synthetic.calls.length > 0 ? synthetic.calls : undefined))
      expect(posted).toEqual({
        sessionID: SESSION,
        text: result,
        description: "subagent completed",
        metadata: { source: "vibe-agent", callID: toolCallId, state: "completed" },
        resume: true,
      })
      // The item is an inbox item like any other background result (§3.9).
      h.sessions.inboxEvent("session.inbox.enqueued", {
        sessionID: SESSION,
        inboxID: "msg_late",
        item: { type: "synthetic", payload: { metadata: { source: "vibe-agent", callID: toolCallId } } },
      })
      expect(h.sessions.wakeIdsFor(SESSION, ["msg_late"])).toEqual(["msg_late"])
      // The request that carries it is the request Vibe reads it in. What the detached turn
      // left behind is replayed on that same request, first.
      const wake = await h.drive({ prompt: conversation("delegate this", result), wakes: ["msg_late"] })
      expect(h.prompts().at(-1)).toBe(`<user>\n${result}\n</user>`)
      expect(text(wake)).toBe("afterwoken")
    } finally {
      await h.dispose()
    }
  })

  test("a decline inside the bound answers `rejected by the user` and the turn continues", async () => {
    const { h, synthetic, turn1, toolCallId } = await hybrid({ script: { turns: [SLOW] } })
    try {
      await declined(h, toolCallId)
      const answer = await mcpAnswer(h)
      expect(answer.isError).toBe(true)
      expect(answer.content).toEqual([{ type: "text", text: REJECTED }])
      // A decline is not a fence: Vibe's turn carries on from the answer.
      expect(h.events.some((event) => event.event === "turn.fenced")).toBe(false)
      const notice = carrier("subagent", toolCallId)
      const [posted] = await waitFor(() => (synthetic.calls.length > 0 ? synthetic.calls : undefined))
      expect(posted).toEqual({
        sessionID: SESSION,
        text: notice,
        description: notice,
        metadata: { source: "vibe-agent.carrier", callID: toolCallId },
        resume: true,
      })
      // The carrier is what wakes the session; its request replays the turn's remaining text
      // and sends nothing to Vibe, because the notice is the plugin's own.
      await turn1.done
      const attached = await h.settle({ prompt: conversation("delegate this", notice) })
      expect(text(attached.parts)).toContain("after")
      expect(h.prompts()).toHaveLength(1)
    } finally {
      await h.dispose()
    }
  })

  test("three calls, one approved and two declined: only the first ran, and the turn continues", async () => {
    const { h, synthetic, toolCallId: firstId } = await hybrid({
      script: { turns: [[...CASCADE, { mcpCall: { tool: "todowrite", input: TODO_INPUT } }, { text: "sum" }]] },
      tools: ["subagent", "todowrite"],
      passed: [...PASSED],
    })
    try {
      // A is approved: its result arrives in the continuation, which ends at B's park.
      const second = answers(h, firstId, "A")
      const secondId = await parked(second)
      expect(secondId).not.toBe(firstId)
      expect(mcpResult(h).content).toEqual([{ type: "text", text: "A" }])
      expect(finish(second.parts)?.finishReason.unified).toBe("tool-calls")
      // B is declined: that call is answered, and the first carrier wakes the session.
      await declined(h, secondId, "todowrite")
      const first = await mcpAnswer(h, 1)
      expect(first.content).toEqual([{ type: "text", text: REJECTED }])
      // C arrives while the turn is detached, so it waits for the request the carrier opens.
      const waiting = await waitFor(() =>
        h.events.find((event) =>
          event.event === "park.waiting" && event.data?.toolCallId !== firstId && event.data?.toolCallId !== secondId
        ),
      )
      expect(waiting.data?.tool).toBe("todowrite")
      // The notice names the call OpenCode declined, not the one the turn began with.
      const notice = carrier("todowrite", secondId)
      expect(synthetic.calls[0]?.text).toBe(notice)
      const third = h.driveLive({ prompt: conversation("delegate this", notice), tools: [...PASSED] })
      const thirdId = await parked(third)
      expect(waiting.data?.toolCallId).toBe(thirdId)
      expect(thirdId).not.toBe(firstId)
      expect(new Set([firstId, secondId, thirdId].map(normalizedForMistral)).size).toBe(3)
      // C is declined too, and Vibe's last text is left for the next request.
      await declined(h, thirdId, "todowrite")
      const secondDecline = await mcpAnswer(h, 2)
      expect(secondDecline.content).toEqual([{ type: "text", text: REJECTED }])
      await waitFor(() => (synthetic.calls.length > 1 ? true : undefined))
      // The last carrier request replays Vibe's answer and sends nothing to Vibe.
      const fourth = h.driveLive({
        prompt: conversation("delegate this", notice, carrier("todowrite", thirdId)),
        tools: [...PASSED],
      })
      await waitFor(() => (parts(fourth.parts, "finish").length > 0 ? true : undefined))
      expect(text(fourth.parts)).toContain("sum")
      expect(finish(fourth.parts)?.finishReason.unified).toBe("stop")
      expect(h.prompts()).toHaveLength(1)
      expect(h.events.some((event) => event.event === "turn.fenced")).toBe(false)
      expect(h.sessions.parkCount).toBe(0)
    } finally {
      await h.dispose()
    }
  }, 30_000)

  test("a new bridged call while one is backgrounded starts beside it", async () => {
    const { h, turn1, toolCallId } = await hybrid({
      script: { turns: [STEPS] },
      tools: ["subagent", "todowrite"],
      passed: [...PASSED],
      bound: 1_000,
    })
    try {
      await waitFor(() => (h.entries("mcp-result").length > 0 ? true : undefined))
      expect(mcpResult(h, 0).content[0]!.text).toBe(stillRunning("subagent", toolCallId))
      // The stream ended at the first call here, so the second waits for the next request.
      await waitFor(() => h.events.find((event) => event.event === "park.waiting" && event.data?.tool === "todowrite"))
      expect(h.sessions.parkCount).toBe(2)
      expect(h.events.some((event) => event.event === "park.refused")).toBe(false)
      const next = answers(h, toolCallId, "slow")
      expect(await parked(next)).not.toBe(toolCallId)
      await turn1.done
      await next.done
    } finally {
      await h.dispose()
    }
  })

  test.each(STOPS)("a user stop on a backgrounded call, settled %s, leaves a cancelled result, without waking", async (_, stop) => {
    const { h, synthetic, turn1, toolCallId } = await hybrid({ script: { turns: [SLOW] }, bound: 100 })
    try {
      await backgrounded(h, turn1)
      // The user stopped the session: no ask was answered, so no decline was recorded.
      stopped(h, toolCallId, stop)
      const [posted] = await waitFor(() => (synthetic.calls.length > 0 ? synthetic.calls : undefined))
      expect(posted).toEqual({
        sessionID: SESSION,
        text: backgroundResult("cancelled", toolCallId, stop.error.message),
        description: "subagent cancelled",
        metadata: { source: "vibe-agent", callID: toolCallId, state: "cancelled" },
        resume: false,
      })
      // A stop is not a wake: the result rides the user's next prompt.
      expect(h.prompts()).toHaveLength(1)
      expect(h.events.some((event) => event.event === "turn.fenced")).toBe(false)
    } finally {
      await h.dispose()
    }
  })

  test.each(STOPS)("a user stop inside the bound, settled %s, fails the park closed and fences the turn", async (_, stop) => {
    const { h, turn1, toolCallId } = await hybrid({ script: { turns: [SLOW] }, cancelSettleMs: 300 })
    try {
      // No `permission.replied` rejection: this is the stop, not a decline.
      stopped(h, toolCallId, stop)
      expect(await abandonedWith(h, "stopped in OpenCode")).toContain("was stopped")
      expect(h.events.some((event) => event.event === "turn.fenced")).toBe(true)
      await turn1.done
    } finally {
      await h.dispose()
    }
  })

  /** Vibe sends the call, waits for nothing, and then ends the turn as `last` says. */
  const afterCall = (...last: object[]) => [
    ...SLOW.slice(0, 2),
    { mcpCallAsync: { tool: "subagent", input: SUBAGENT_INPUT } },
    { gate: "die" },
    ...last,
  ]
  const result = (toolCallId: string) => continuation("delegate this", toolCallId, { type: "text", value: "ok" })
  /** The message of the error a request failed with; empty when it did not. */
  const failure = (settled: Settled) => (settled.error instanceof Error ? settled.error.message : "")

  /** Lets an `afterCall` turn end once the stream that carried its call has: nobody reads it. */
  async function endsUnread(h: Harness, turn1: LiveTurn): Promise<void> {
    await waitFor(() => finish(turn1.parts))
    h.open("die")
    await waitFor(() => h.events.find((event) => event.event === "turn.ended"))
  }

  test("a turn that fails after the result is given fails the continuation that gave it", async () => {
    const script = { turns: [[...SLOW.slice(0, 3), { text: "partial" }, { failPrompt: "Rate limit exceeded" }]] }
    const { h, turn1, toolCallId } = await hybrid({ script })
    try {
      const next = await h.settle({ prompt: result(toolCallId) })
      expect(failure(next)).toContain("Rate limit exceeded")
      // What the turn wrote before it failed is still shown.
      expect(text(next.parts)).toBe("partial")
      await turn1.done
      // Said once: a repeat of the same request is a late result like any other.
      const again = await h.settle({ prompt: result(toolCallId) })
      expect(again.error).toBeUndefined()
    } finally {
      await h.dispose()
    }
  })

  test.each([
    ["a refused prompt", { failPrompt: "Rate limit exceeded" }, "Rate limit exceeded"],
    ["a crashed child", { exit: 1 }, ""],
  ])("%s that ends a turn nobody is reading fails the continuation that follows", async (_, last, says) => {
    const { h, turn1, toolCallId } = await hybrid({ script: { turns: [afterCall(last)] }, cancelSettleMs: 300 })
    try {
      await endsUnread(h, turn1)
      const next = await h.settle({ prompt: result(toolCallId) })
      expect(next.error).toBeInstanceOf(Error)
      expect(failure(next)).toContain(says)
      expect((await h.settle({ prompt: result(toolCallId) })).error).toBeUndefined()
    } finally {
      await h.dispose()
    }
  })

  test("a continuation with a new message runs its turn, whatever the last one failed with", async () => {
    const script = { turns: [afterCall({ failPrompt: "Rate limit exceeded" }), [{ text: "next" }]] }
    const { h, turn1, toolCallId } = await hybrid({ script })
    try {
      await endsUnread(h, turn1)
      const next = await h.settle({
        prompt: [...result(toolCallId), ...userPrompt("carry on")],
      })
      expect(next.error).toBeUndefined()
      expect(text(next.parts)).toBe("next")
    } finally {
      await h.dispose()
    }
  })

  test("a feedback reject is left to the continuation the host sends", async () => {
    const { h, turn1, toolCallId } = await hybrid({ script: { turns: [SLOW] } })
    try {
      h.sessions.toolSettled({ sessionID: SESSION, toolCallId, error: { type: "tool.execution", message: "No such file" } })
      // Nothing is answered here: a tool that failed still ends its step normally, and the
      // request that follows carries the failure.
      expect(h.entries("mcp-result")).toHaveLength(0)
      const turn2 = await h.settle({
        prompt: continuation("delegate this", toolCallId, { type: "error-text", value: "No such file" }),
      })
      await turn1.done
      const result = mcpResult(h)
      expect(result.isError).toBe(true)
      expect(result.content).toEqual([{ type: "text", text: "No such file" }])
      expect(text(turn2.parts)).toContain("after")
    } finally {
      await h.dispose()
    }
  })

  test("a call never injected within the bound is refused as not started, and the refusal is warned", async () => {
    const { h, turn1, toolCallId } = await hybrid({
      script: { turns: [STEPS] },
      tools: ["subagent", "todowrite"],
      passed: [...PASSED],
      bound: 1_500,
      fail: "the session is gone",
    })
    try {
      await declined(h, toolCallId)
      // The carrier that would have woken the session could not be posted, so the call Vibe
      // sends next is never injected and its own clock runs out. The bound is said as it is:
      // a second and a half is not two seconds.
      const waiting = await waitFor(() =>
        h.events.find((event) => event.event === "park.waiting" && event.data?.tool === "todowrite"),
      )
      const unstarted =
        `vibe-agent: the bridged call todowrite (${waiting.data?.toolCallId}) was not started within 1.5 s; nothing ran. Call it again if it is still needed.`
      const refused = await mcpAnswer(h, 1)
      expect(refused.isError).toBe(true)
      expect(refused.content[0]!.text).toBe(unstarted)
      expect(h.notified.filter((entry) => entry.level === "warning").map((entry) => entry.message)).toEqual([unstarted])
      const failed = h.notified.filter((entry) => entry.level === "error").map((entry) => entry.message)
      expect(failed).toHaveLength(1)
      expect(failed[0]).toContain(`subagent (${toolCallId}) could not be posted to OpenCode`)
      expect(failed[0]).toContain("Vibe will not see it")
      await turn1.done
    } finally {
      await h.dispose()
    }
  })

  test("a call sent while another still runs behind a closed step is told to end the turn, not to retry", async () => {
    const script = {
      turns: [[...SLOW.slice(0, 2), { mcpCallAsync: { tool: "subagent", input: SUBAGENT_INPUT } }, ...STEPS.slice(3, 6)]],
    }
    const { h, turn1, toolCallId } = await hybrid({
      script,
      tools: ["subagent", "todowrite"],
      passed: [...PASSED],
      bound: 1_500,
    })
    try {
      const refused = await mcpAnswer(h, 1)
      const blocked = h.events.find((event) => event.event === "park.rejected")!
      const second = String(blocked.data?.toolCallId)
      expect(refused.isError).toBe(true)
      expect(refused.content[0]!.text).toBe(
        `vibe-agent: the bridged call todowrite (${second}) was not started. Nothing ran. ` +
          `subagent (${toolCallId}) is still running. OpenCode can start nothing until it ends. ` +
          "End your turn now. Do not call todowrite again.",
      )
      expect(h.notified.filter((entry) => entry.level === "warning").map((entry) => entry.message)).toEqual([
        `vibe-agent: todowrite (${second}) was not started, because subagent (${toolCallId}) is still running. ` +
          "Stop that call to free the session.",
      ])
      await turn1.done
    } finally {
      await h.dispose()
    }
  })

  test("dispose with a call still running in OpenCode warns once, naming it and what it swallowed", async () => {
    const { h, turn1, toolCallId } = await hybrid({ script: { turns: [SLOW] }, bound: 100 })
    await backgrounded(h, turn1)
    await h.dispose()
    expect(h.notified.filter((entry) => entry.level === "warning")).toEqual([
      {
        level: "warning",
        message:
          `vibe-agent: the plugin stopped while subagent (${toolCallId}) was still running in OpenCode; its result will ` +
          "not reach Vibe. Vibe's output after that call was not shown.",
      },
    ])
  })

  test("a success that overtakes its continuation keeps the call's clock, and its real result", async () => {
    const { h, turn1, toolCallId } = await hybrid({
      script: {
        turns: [
          SLOW,
          [
            { call: { id: "c2", tool: BRIDGED_TODO, input: TODO_INPUT } },
            { permission: { id: "c2" } },
            { mcpCall: { tool: "todowrite", input: TODO_INPUT } },
            { text: "second" },
          ],
        ],
      },
      tools: ["subagent", "todowrite"],
      passed: [...PASSED],
      bound: 100,
    })
    try {
      // OpenCode finished the tool at once; only the request carrying its result is slow.
      h.sessions.toolSettled({ sessionID: SESSION, toolCallId, content: [{ type: "text", text: "done" }] })
      // Well past the bound: the clock that call was given must no longer answer for it.
      await new Promise((resolve) => setTimeout(resolve, 250))
      const next = await h.settle({
        prompt: continuation("delegate this", toolCallId, { type: "text", value: "done" }),
      })
      await turn1.done
      expect(mcpResult(h).content).toEqual([{ type: "text", text: "done" }])
      expect(h.entries("mcp-result")).toHaveLength(1)
      expect(h.entries("park.background")).toHaveLength(0)
      expect(text(next.parts)).toContain("after")
      expect(h.sessions.parkCount).toBe(0)
      // Nothing stayed behind to answer the next one with a refusal: it parks instead.
      const turn2 = h.driveLive({ prompt: userPrompt("again"), tools: [...PASSED] })
      expect(await parked(turn2)).not.toBe(toolCallId)
    } finally {
      await h.dispose()
    }
  })

  test("a continuation that overtakes the success event still wakes once", async () => {
    const { h, synthetic, turn1, toolCallId } = await hybrid({
      script: { turns: [SLOW] },
      bound: 100,
    })
    try {
      await backgrounded(h, turn1)
      // The request carrying the result reaches the plugin before the host's event does.
      const early = await h.settle({
        prompt: continuation("delegate this", toolCallId, { type: "text", value: "early" }),
      })
      expect(finish(early.parts)?.finishReason.unified).toBe("stop")
      h.sessions.toolSettled({ sessionID: SESSION, toolCallId, content: [{ type: "text", text: "early" }] })
      const [posted] = await waitFor(() => (synthetic.calls.length > 0 ? synthetic.calls : undefined))
      expect(posted?.text).toBe(backgroundResult("completed", toolCallId, "early"))
      // One call, one wake, whichever order the two arrived in.
      expect(synthetic.calls).toHaveLength(1)
      expect(h.sessions.parkCount).toBe(0)
    } finally {
      await h.dispose()
    }
  })

  test("what the detached turn still used rides the request that replays it", async () => {
    const { h, turn1, toolCallId } = await hybrid({
      script: { usages: [{ inputTokens: 3_000, outputTokens: 80 }], turns: [[...USED, { text: "after" }]] },
      bound: 100,
    })
    try {
      await backgrounded(h, turn1)
      const next = await h.settle({
        prompt: continuation("delegate this", toolCallId, { type: "text", value: "slow" }),
      })
      // The request that replays the turn's tail reports what that tail measured.
      expect(finish(next.parts)!.usage.inputTokens.total).toBe(2_000)
      expect(finish(next.parts)!.usage.outputTokens.total).toBe(30)
    } finally {
      await h.dispose()
    }
  })

  test("a native call settling after detachment injects nothing into the closed stream", async () => {
    const { h, synthetic, toolCallId: firstId } = await hybrid({
      script: {
        turns: [
          [
            ...CASCADE,
            // Vibe does not wait for this one: it belongs to a stream that is already closed.
            { mcpCallAsync: { tool: "todowrite", input: TODO_INPUT } },
            // Held until C is known to be waiting there, so the native call settles after
            // the stream that could have injected it ended, never before.
            { gate: "held" },
            { call: { id: "n1", tool: "read_file", input: { filePath: "a" } } },
            { update: { id: "n1", status: "completed", text: "ok" } },
            { text: "sum" },
          ],
        ],
      },
      tools: ["subagent", "todowrite"],
      passed: [...PASSED],
    })
    try {
      // A is answered, which injects B and closes this stream again. B is declined, and C
      // arrives with no stream left: it waits for the request that attaches next.
      const second = answers(h, firstId, "A")
      const secondId = await parked(second)
      await declined(h, secondId, "todowrite")
      await waitFor(() =>
        h.events.find((event) =>
          event.event === "park.waiting" && event.data?.toolCallId !== firstId && event.data?.toolCallId !== secondId
        ),
      )
      // The turn runs to its end with the native call settled: nothing may be injected into
      // the closed stream, so C is still waiting when the next request arrives.
      h.open("held")
      await second.done
      const notice = carrier("todowrite", secondId)
      expect(synthetic.calls[0]?.text).toBe(notice)
      const third = await h.settle({ prompt: conversation("delegate this", notice) })
      expect(toolCalls(third.parts).filter((part) => HOST_CALL.test(part.toolCallId))).toEqual([])
      expect(finish(third.parts)?.finishReason.unified).toBe("stop")
      expect(h.sessions.parkCount).toBe(0)
    } finally {
      await h.dispose()
    }
  }, 30_000)

  test("a deleted session loses its background call with one warning naming it", async () => {
    const { h, turn1, toolCallId } = await hybrid({ script: { turns: [SLOW] }, bound: 100 })
    try {
      await backgrounded(h, turn1)
      await h.sessions.stop(SESSION, "deleted")
      expect(h.notified.filter((entry) => entry.level === "warning").map((entry) => entry.message)).toEqual([
        `vibe-agent: the session stopped while subagent (${toolCallId}) was still running in OpenCode; its result will ` +
          "not reach Vibe.",
      ])
      expect(h.sessions.parkCount).toBe(0)
    } finally {
      await h.dispose()
    }
  })

  test("a stop on a backgrounded call while the turn is still live fences it", async () => {
    const { h, synthetic, turn1, toolCallId } = await hybrid({
      script: { turns: [[...SLOW.slice(0, 3), { gate: "hold" }]] },
      bound: 100,
      cancelSettleMs: 300,
    })
    try {
      await waitFor(() => (h.entries("mcp-result").length > 0 ? true : undefined))
      // No `permission.replied` rejection: this is the user stopping the session.
      stopped(h, toolCallId)
      const [posted] = await waitFor(() => (synthetic.calls.length > 0 ? synthetic.calls : undefined))
      expect(posted?.resume).toBe(false)
      // The turn is still running behind the closed stream, so the stop must end it visibly.
      await waitFor(() => (h.events.some((event) => event.event === "turn.fenced") ? true : undefined))
      h.open("hold")
      await turn1.done
    } finally {
      await h.dispose()
    }
  })

  test("a wake with no synthetic surface is an error the user sees", async () => {
    const { h, turn1, toolCallId } = await hybrid({ script: { turns: [SLOW] }, bound: 100, bare: true })
    try {
      await backgrounded(h, turn1)
      h.sessions.toolSettled({ sessionID: SESSION, toolCallId, content: [{ type: "text", text: "late" }] })
      const errors = await waitFor(() =>
        h.notified.some((entry) => entry.level === "error") ? h.notified : undefined,
      )
      const error = errors.find((entry) => entry.level === "error")
      expect(error).toEqual({
        level: "error",
        message:
          `vibe-agent: the result of the bridged call subagent (${toolCallId}) could not be posted to OpenCode (the ` +
          "plugin was given no synthetic surface), so Vibe will not see it. OpenCode's own tool call still shows it.",
      })
      expect(h.sessions.parkCount).toBe(0)
    } finally {
      await h.dispose()
    }
  })

  // ------------------------------------------------------------ several calls at once

  /** One call's input, distinct per name so its result can be told from a sibling's. */
  const input = (name: string) => ({ agent: "general", prompt: name })

  /** The calls Vibe sends without waiting for one another, announced and admitted in order. */
  const sent = (...names: string[]) =>
    names.flatMap((name) => [
      { call: { id: name, tool: BRIDGED, input: input(name) } },
      { permission: { id: name } },
      { mcpCallAsync: { tool: "subagent", input: input(name) } },
    ])

  /** The host tool-calls a stream carries, call id by the name in its input. */
  function emitted(turn: LiveTurn): Record<string, string> {
    // SAFETY: every host call these cases send carries `input(name)`, which has a `prompt`.
    return Object.fromEntries(
      toolCalls(turn.parts)
        .filter((part) => HOST_CALL.test(part.toolCallId))
        .map((part) => [(JSON.parse(part.input) as { prompt: string }).prompt, part.toolCallId]),
    )
  }

  /** A hybrid session whose named calls are all on its open stream, with the host's events flowing. */
  async function parallel(rig: Rig, ...names: string[]) {
    const synthetic = new MemorySynthetic()
    const h = harness(rig.script, {
      hostTools: ["subagent", ...(rig.tools ?? [])],
      synthetic: synthetic.synthetic,
      backgroundAfterMs: rig.bound ?? 30_000,
      toolEventWaitMs: rig.eventWait ?? 30_000,
      ...(rig.cancelSettleMs === undefined ? undefined : { cancelSettleMs: rig.cancelSettleMs }),
    })
    return { synthetic, ...(await onStream(h, names)) }
  }

  /** The turn once every named call is on its open stream, with the host's events flowing. */
  async function onStream(h: Harness, names: ReadonlyArray<string>) {
    await h.ready()
    const turn1 = h.driveLive({ prompt: userPrompt("delegate this") })
    await waitFor(() => (names.every((name) => name in emitted(turn1)) ? true : undefined))
    const id = emitted(turn1)
    // OpenCode publishes `session.tool.called` as it reads each call off the open stream.
    for (const name of names) h.sessions.toolCalled({ sessionID: SESSION, toolCallId: id[name]! })
    return { h, turn1, id }
  }

  function succeeded(h: Harness, toolCallId: string, value: string): void {
    h.sessions.toolSettled({ sessionID: SESSION, toolCallId, content: [{ type: "text", text: value }] })
  }

  /** The MCP result Vibe got for the call of that name, once it has one. */
  async function resultFor(h: Harness, name: string) {
    const entry = await waitFor(() =>
      // SAFETY: the fake logs the input it sent, which these cases build with `input(name)`.
      h.entries("mcp-result").find((candidate) => (candidate.input as { prompt: string }).prompt === name),
    )
    // SAFETY: an MCP `tools/call` result as the bridge writes it.
    return entry.result as { content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>; isError?: boolean }
  }

  /** What OpenCode sends once a step's tools ended: one tool message per result. */
  function stepResults(
    results: ReadonlyArray<readonly [toolCallId: string, output: LanguageModelV3ToolResultOutput]>,
  ): LanguageModelV3Prompt {
    return [
      ...userPrompt("delegate this"),
      {
        role: "assistant",
        content: results.map(([toolCallId]) => ({
          type: "tool-call" as const,
          toolCallId,
          toolName: "subagent",
          input: SUBAGENT_INPUT,
        })),
      },
      ...results.map(([toolCallId, output]) => ({
        role: "tool" as const,
        content: [{ type: "tool-result" as const, toolCallId, toolName: "subagent", output }],
      })),
    ]
  }

  const said = (value: string) => ({ type: "text" as const, value })
  /** The stream ended: the harness's `done` only resolves when the whole turn does. */
  const closed = (turn: LiveTurn) => waitFor(() => (ended(turn).length > 0 ? true : undefined))
  const ended = (turn: LiveTurn) => parts(turn.parts, "finish").map((part) => part.finishReason.unified)

  test("three calls run at once and each result returns to its own call, in any order", async () => {
    const { h, turn1, id } = await parallel(
      { script: { turns: [[...sent("A", "B", "C"), { gate: "answered" }, { text: "sum" }]] } },
      "A",
      "B",
      "C",
    )
    try {
      expect(ended(turn1)).toEqual([])
      for (const name of ["C", "A", "B"]) succeeded(h, id[name]!, `out-${name}`)
      for (const name of ["A", "B", "C"]) {
        expect((await resultFor(h, name)).content).toEqual([{ type: "text", text: `out-${name}` }])
      }
      // The step's last result closes its stream.
      await closed(turn1)
      expect(ended(turn1)).toEqual(["tool-calls"])
      // The continuation repeats all three results: none is delivered again, and nothing is prompted.
      const next = h.driveLive({ prompt: stepResults(["A", "B", "C"].map((name) => [id[name]!, said(`out-${name}`)])) })
      h.open("answered")
      const settled = await next.done
      expect(text(settled.parts)).toBe("sum")
      expect(ended(next)).toEqual(["stop"])
      expect(h.entries("mcp-result")).toHaveLength(3)
      expect(h.prompts()).toHaveLength(1)
      expect(h.sessions.parkCount).toBe(0)
    } finally {
      await h.dispose()
    }
  })

  test("a message sent while a later call outlives its stream is answered by that call's continuation", async () => {
    // Call A, then a message M in the request that carries A's result; while answering, Vibe
    // calls B, which is still running at the bound, and ends its turn.
    const first = [
      { call: { id: "A", tool: BRIDGED, input: input("A") } },
      { permission: { id: "A" } },
      { mcpCall: { tool: "subagent", input: input("A") } },
      { gate: "attached" },
      { call: { id: "B", tool: BRIDGED, input: input("B") } },
      { permission: { id: "B" } },
      { mcpCall: { tool: "subagent", input: input("B") } },
    ]
    const answer = [...sent("C"), { gate: "answered" }, { text: "answer to M" }]
    const { h, synthetic, turn1, id } = await parallel({ script: { turns: [first, answer] }, bound: 300 }, "A")
    try {
      succeeded(h, id.A!, "out-A")
      await closed(turn1)
      const steered = [...stepResults([[id.A!, said("out-A")]]), ...userPrompt("M: and this")]
      const turn2 = h.driveLive({ prompt: steered })
      await waitFor(() => (h.events.some((event) => event.event === "turn.continuation") ? true : undefined))
      h.open("attached")
      const second = (await waitFor(() => emitted(turn2).B)) as string
      h.sessions.toolCalled({ sessionID: SESSION, toolCallId: second })
      await turn2.done
      // The stream ended at B, so M waits for the stream that carries B's result.
      expect(ended(turn2)).toEqual(["tool-calls"])
      expect(h.prompts()).toHaveLength(1)

      succeeded(h, second, "out-B")
      const turn3 = h.driveLive({
        prompt: [...steered, ...stepResults([[second, said("out-B")]]).slice(1)],
      })
      const third = (await waitFor(() => emitted(turn3).C)) as string
      h.sessions.toolCalled({ sessionID: SESSION, toolCallId: third })
      expect(h.prompts()).toHaveLength(2)
      expect(h.prompts()[1]).toContain("M: and this")
      // M's own call runs: its result reaches Vibe, and the answer reaches this stream.
      succeeded(h, third, "out-C")
      expect((await resultFor(h, "C")).content).toEqual([{ type: "text", text: "out-C" }])
      await closed(turn3)
      h.open("answered")
      const turn4 = await h.settle({ prompt: stepResults([[third, said("out-C")]]) })
      expect(text(turn4.parts)).toBe("answer to M")
      // B's late result went back once, as its own message.
      expect(synthetic.calls.map((call) => call.text)).toEqual([backgroundResult("completed", second, "out-B")])
      expect(h.prompts()).toHaveLength(2)
    } finally {
      await h.dispose()
    }
  })

  test("a fast call returns while a slow one is still running", async () => {
    const { h, turn1, id } = await parallel(
      { script: { turns: [[...sent("slow", "fast"), { gate: "never" }]] }, cancelSettleMs: 300 },
      "slow",
      "fast",
    )
    try {
      succeeded(h, id.fast!, "quick")
      expect((await resultFor(h, "fast")).content).toEqual([{ type: "text", text: "quick" }])
      expect(h.entries("mcp-result")).toHaveLength(1)
      expect(ended(turn1)).toEqual([])
    } finally {
      await h.dispose()
    }
  })

  test("one call backgrounds while its sibling completes and a later one starts on the same stream", async () => {
    const { h, turn1, id } = await parallel(
      {
        script: { turns: [[...sent("slow", "fast"), { gate: "more" }, ...sent("late"), { gate: "end" }]] },
        bound: 300,
      },
      "slow",
      "fast",
    )
    try {
      succeeded(h, id.fast!, "quick")
      expect((await resultFor(h, "slow")).content[0]!.text).toBe(stillRunning("subagent", id.slow!))
      h.open("more")
      await waitFor(() => emitted(turn1).late)
      succeeded(h, emitted(turn1).late!, "later")
      expect((await resultFor(h, "late")).content).toEqual([{ type: "text", text: "later" }])
      expect(ended(turn1)).toEqual([])
      // Vibe's turn ends with a call still in the background, which closes the stream.
      h.open("end")
      await turn1.done
      expect(ended(turn1)).toEqual(["tool-calls"])
      expect(h.sessions.parkCount).toBe(1)
    } finally {
      await h.dispose()
    }
  })

  test("two backgrounded calls wake once each, and the step's continuation repeats neither", async () => {
    const { h, synthetic, turn1, id } = await parallel(
      { script: { turns: [[...sent("A", "B"), { gate: "end" }]] }, bound: 100 },
      "A",
      "B",
    )
    try {
      await resultFor(h, "A")
      await resultFor(h, "B")
      expect(ended(turn1)).toEqual([])
      h.open("end")
      await turn1.done
      expect(ended(turn1)).toEqual(["tool-calls"])
      succeeded(h, id.B!, "out-B")
      succeeded(h, id.A!, "out-A")
      await waitFor(() => (synthetic.calls.length > 1 ? true : undefined))
      expect(synthetic.calls.map((call) => call.text)).toEqual([
        backgroundResult("completed", id.B!, "out-B"),
        backgroundResult("completed", id.A!, "out-A"),
      ])
      const next = await h.settle({ prompt: stepResults([[id.A!, said("out-A")], [id.B!, said("out-B")]]) })
      expect(next.error).toBeUndefined()
      expect(finish(next.parts)?.finishReason.unified).toBe("stop")
      expect(synthetic.calls).toHaveLength(2)
      expect(h.entries("mcp-result")).toHaveLength(2)
      expect(h.prompts()).toHaveLength(1)
      expect(h.sessions.parkCount).toBe(0)
    } finally {
      await h.dispose()
    }
  })

  test("a backgrounded call that finishes while Vibe works on closes the step, and its continuation attaches", async () => {
    const { h, synthetic, turn1, id } = await parallel(
      { script: { turns: [[...sent("A"), { gate: "more" }, { text: "tail" }]] }, bound: 100 },
      "A",
    )
    try {
      await resultFor(h, "A")
      succeeded(h, id.A!, "out-A")
      await closed(turn1)
      expect(ended(turn1)).toEqual(["tool-calls"])
      const next = h.driveLive({ prompt: stepResults([[id.A!, said("out-A")]]) })
      h.open("more")
      expect(text((await next.done).parts)).toBe("tail")
      expect(synthetic.calls).toHaveLength(1)
    } finally {
      await h.dispose()
    }
  })

  test("a turn that finished before the continuation hands it the rest, with no prompt", async () => {
    const { h, turn1, id } = await parallel({ script: { turns: [[...sent("A"), { gate: "go" }, { text: "tail" }]] } }, "A")
    try {
      succeeded(h, id.A!, "out-A")
      await closed(turn1)
      h.open("go")
      await waitFor(() => h.events.find((event) => event.event === "turn.ended"))
      const next = await h.settle({ prompt: stepResults([[id.A!, said("out-A")]]) })
      expect(next.error).toBeUndefined()
      expect(text(next.parts)).toBe("tail")
      expect(h.prompts()).toHaveLength(1)
    } finally {
      await h.dispose()
    }
  })

  test.each(STOPS)("a decline answers the declined call and reports its siblings, settled %s, as stopped by it", async (_, stop) => {
    const { h, synthetic, turn1, id } = await parallel(
      { script: { turns: [[...sent("A", "B", "C"), { gate: "go" }, { text: "sum" }]] } },
      "A",
      "B",
      "C",
    )
    try {
      await h.sessions.permissionAsked({ sessionID: SESSION, requestID: "per_B", toolCallId: id.B! })
      h.sessions.permissionReplied({ sessionID: SESSION, requestID: "per_B", reply: "reject" })
      // OpenCode publishes the failures only after the stream ends, so the reply closes it.
      await closed(turn1)
      expect(ended(turn1)).toEqual(["tool-calls"])
      for (const name of ["B", "A", "C"]) {
        stopped(h, id[name]!, stop)
      }
      expect((await resultFor(h, "B")).content).toEqual([{ type: "text", text: REJECTED }])
      for (const name of ["A", "C"]) {
        const result = await resultFor(h, name)
        expect(result.isError).toBe(true)
        expect(result.content[0]!.text).toBe(
          `vibe-agent: subagent (${id[name]}) was stopped because the user declined another call of the same step; ` +
            "it may have partly run. Check before you call it again.",
        )
      }
      expect(h.events.some((event) => event.event === "turn.fenced")).toBe(false)
      await waitFor(() => (synthetic.calls.length > 0 ? true : undefined))
      expect(synthetic.calls.map((call) => call.text)).toEqual([carrier("subagent", id.B!)])
      h.open("go")
      const next = await h.settle({ prompt: conversation("delegate this", carrier("subagent", id.B!)) })
      expect(text(next.parts)).toBe("sum")
      expect(h.prompts()).toHaveLength(1)
    } finally {
      await h.dispose()
    }
  })

  test("a user stop with several calls in flight fails them all closed and fences the turn", async () => {
    const { h, turn1, id } = await parallel(
      { script: { turns: [[...sent("A", "B"), { gate: "never" }]] }, cancelSettleMs: 300 },
      "A",
      "B",
    )
    try {
      stopped(h, id.A!)
      await turn1.done
      expect(h.events.filter((event) => event.event === "park.abandoned")).toHaveLength(2)
      expect(h.events.filter((event) => event.event === "turn.fenced")).toHaveLength(1)
      expect(h.sessions.parkCount).toBe(0)
    } finally {
      await h.dispose()
    }
  })

  test("Vibe cancelling one of several calls leaves the turn and its siblings alone", async () => {
    const { h, synthetic, turn1, id } = await parallel(
      { script: { turns: [[...sent("A", "B"), { gate: "cancel" }, { mcpCancel: input("A") }, { gate: "never" }]] }, cancelSettleMs: 300 },
      "A",
      "B",
    )
    try {
      h.open("cancel")
      await waitFor(() => h.events.find((event) => event.event === "park.cancelled"))
      expect(h.events.some((event) => event.event === "turn.fenced")).toBe(false)
      succeeded(h, id.B!, "out-B")
      expect((await resultFor(h, "B")).content).toEqual([{ type: "text", text: "out-B" }])
      // OpenCode still runs the cancelled call, so its outcome arrives as a wake.
      succeeded(h, id.A!, "out-A")
      await waitFor(() => (synthetic.calls.length > 0 ? true : undefined))
      expect(synthetic.calls[0]!.text).toBe(backgroundResult("completed", id.A!, "out-A"))
      await turn1.done
    } finally {
      await h.dispose()
    }
  })

  test("an image or a failure is left to the continuation, which delivers it whole", async () => {
    const { h, turn1, id } = await parallel(
      { script: { turns: [[...sent("img", "bad"), { gate: "never" }]] }, cancelSettleMs: 300 },
      "img",
      "bad",
    )
    try {
      h.sessions.toolSettled({
        sessionID: SESSION,
        toolCallId: id.img!,
        content: [{ type: "file", text: undefined }],
      })
      expect(h.entries("mcp-result")).toHaveLength(0)
      h.sessions.toolSettled({ sessionID: SESSION, toolCallId: id.bad!, error: { type: "tool.execution", message: "no" } })
      await closed(turn1)
      expect(ended(turn1)).toEqual(["tool-calls"])
      expect(h.entries("mcp-result")).toHaveLength(0)
      h.driveLive({
        prompt: stepResults([
          [id.img!, { type: "content", value: [{ type: "image-data", data: "aGVsbG8=", mediaType: "image/png" }] }],
          [id.bad!, { type: "error-text", value: "no" }],
        ]),
      })
      expect((await resultFor(h, "img")).content).toEqual([{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }])
      expect(await resultFor(h, "bad")).toEqual({ content: [{ type: "text", text: "no" }], isError: true })
    } finally {
      await h.dispose()
    }
  })

  test("a result only the continuation could carry is answered from the event when a background sibling holds the step", async () => {
    const { h, id } = await parallel(
      { script: { turns: [[...sent("slow"), { gate: "more" }, ...sent("bad"), { gate: "never" }]] }, bound: 300, cancelSettleMs: 300 },
      "slow",
    )
    try {
      await resultFor(h, "slow")
      h.open("more")
      const turn = await waitFor(() => h.events.filter((event) => event.event === "park.injected")[1])
      h.sessions.toolSettled({
        sessionID: SESSION,
        toolCallId: String(turn.data?.toolCallId),
        error: { type: "tool.execution", message: "No such file" },
      })
      expect(await resultFor(h, "bad")).toEqual({ content: [{ type: "text", text: "No such file" }], isError: true })
      expect(id.slow).toBeDefined()
    } finally {
      await h.dispose()
    }
  })

  test("a host that publishes no tool events gets the stream closed, and the continuation resolves every call", async () => {
    const h = harness(
      { turns: [[...sent("A", "B"), { gate: "go" }, { text: "sum" }]] },
      { hostTools: ["subagent"], toolEventWaitMs: 500 },
    )
    await h.ready()
    try {
      const turn1 = h.driveLive({ prompt: userPrompt("delegate this") })
      await closed(turn1)
      expect(ended(turn1)).toEqual(["tool-calls"])
      const id = emitted(turn1)
      expect(Object.keys(id)).toEqual(["A", "B"])
      h.open("go")
      const next = await h.settle({ prompt: stepResults([[id.A!, said("out-A")], [id.B!, said("out-B")]]) })
      for (const name of ["A", "B"]) {
        expect((await resultFor(h, name)).content).toEqual([{ type: "text", text: `out-${name}` }])
      }
      expect(text(next.parts)).toBe("sum")
    } finally {
      await h.dispose()
    }
  })

  test("calls made while a native call is open are all injected when it settles", async () => {
    const h = harness(
      {
        turns: [
          [
            { call: { id: "meta", tool: "search_tool_functions", input: {} } },
            ...sent("A", "B"),
            { gate: "native" },
            { update: { id: "meta", status: "completed", text: "found" } },
            { gate: "never" },
          ],
        ],
      },
      { hostTools: ["subagent"], toolEventWaitMs: 30_000, cancelSettleMs: 300 },
    )
    await h.ready()
    try {
      const turn1 = h.driveLive({ prompt: userPrompt("delegate this") })
      await waitFor(() => (h.sessions.parkCount === 2 ? true : undefined))
      expect(emitted(turn1)).toEqual({})
      h.open("native")
      await waitFor(() => (Object.keys(emitted(turn1)).length === 2 ? true : undefined))
      expect(ended(turn1)).toEqual([])
    } finally {
      await h.dispose()
    }
  })

  test("a step with two calls reports its usage once, on the stream that closes it", async () => {
    const { h, turn1, id } = await parallel(
      {
        script: {
          usages: [{ inputTokens: 3_000, outputTokens: 80 }],
          turns: [
            [
              { usage: { promptTokens: 1_000, completionTokens: 50, used: 1_050 } },
              ...sent("A", "B"),
              { usage: { promptTokens: 3_000, completionTokens: 80, used: 2_030 } },
              { gate: "go" },
            ],
          ],
        },
      },
      "A",
      "B",
    )
    try {
      succeeded(h, id.A!, "a")
      succeeded(h, id.B!, "b")
      await closed(turn1)
      h.open("go")
      const next = await h.settle({ prompt: stepResults([[id.A!, said("a")], [id.B!, said("b")]]) })
      const output = [...parts(turn1.parts, "finish"), ...parts(next.parts, "finish")]
        .map((part) => part.usage.outputTokens.total ?? 0)
        .reduce((sum, value) => sum + value, 0)
      expect(output).toBe(80)
    } finally {
      await h.dispose()
    }
  })

  test("a bridged question ends the stream at once: its dismissal is published only after the stream ends", async () => {
    const h = harness(
      {
        turns: [
          [
            { call: { id: "q", tool: `${BRIDGE_PREFIX}.question`, input: {} } },
            { permission: { id: "q" } },
            { mcpCall: { tool: "question", input: {} } },
          ],
        ],
      },
      { hostTools: [], toolEventWaitMs: 30_000, cancelSettleMs: 300 },
    )
    await h.ready()
    try {
      const turn1 = h.driveLive({
        prompt: userPrompt("ask"),
        tools: [{ type: "function", name: "question", inputSchema: { type: "object" } }],
      })
      await closed(turn1)
      expect(ended(turn1)).toEqual(["tool-calls"])
    } finally {
      await h.dispose()
    }
  })

  // ------------------------------------------------------------ the `parallel` tool

  const PARALLEL = `${BRIDGE_PREFIX}.parallel`
  const sub = (name: string) => ({ tool: "subagent", input: input(name) })

  /** Vibe announcing and sending one `parallel` request. */
  const listOf = (calls: ReadonlyArray<object | string> | string, id = "list") => [
    { call: { id, tool: PARALLEL, input: { calls } } },
    { permission: { id } },
    { mcpCallAsync: { tool: "parallel", input: { calls } } },
  ]

  /** A hybrid session with one `parallel` request whose calls are all on its open stream. */
  async function batched(rig: Omit<Rig, "script"> & { readonly after?: readonly object[] }, ...names: string[]) {
    const synthetic = new MemorySynthetic()
    const h = harness(
      { turns: [[...listOf(names.map(sub)), ...(rig.after ?? [{ gate: "never" }])]] },
      {
        hostTools: ["subagent"],
        synthetic: synthetic.synthetic,
        backgroundAfterMs: rig.bound ?? 30_000,
        toolEventWaitMs: rig.eventWait ?? 30_000,
        cancelSettleMs: 300,
      },
    )
    return { synthetic, ...(await onStream(h, names)) }
  }

  /** One scripted turn in a session that has `subagent` alone. */
  const subagentOnly = (steps: readonly object[]) =>
    harness({ turns: [steps] }, { hostTools: ["subagent"], cancelSettleMs: 300 })

  type McpReply = Awaited<ReturnType<typeof resultFor>>

  /** The one MCP result Vibe got for the whole list. */
  async function listResult(h: Harness): Promise<McpReply> {
    const entry = await waitFor(() => h.entries("mcp-result")[0])
    // SAFETY: an MCP `tools/call` result as the bridge writes it.
    return entry.result as McpReply
  }

  const note = (value: string) => ({ type: "text", text: value })
  const PNG = { type: "file", mime: "image/png", uri: "data:image/png;base64,aGVsbG8=" }
  const image = { type: "image", data: "aGVsbG8=", mimeType: "image/png" }
  const abandoned = (h: Harness) => h.events.filter((event) => event.event === "park.abandoned")

  test("parallel hands every call to OpenCode before any result and lists the results in input order", async () => {
    const { h, turn1, id } = await batched({}, "A", "B")
    try {
      // Both are on the open stream, with nothing settled: OpenCode runs them together.
      expect(Object.keys(emitted(turn1))).toEqual(["A", "B"])
      succeeded(h, id.B!, "out-B")
      expect(h.entries("mcp-result")).toHaveLength(0)
      succeeded(h, id.A!, "out-A")
      expect(await listResult(h)).toEqual({
        content: [note("[1/2] subagent: completed"), note("out-A"), note("[2/2] subagent: completed"), note("out-B")],
      })
      await closed(turn1)
      expect(ended(turn1)).toEqual(["tool-calls"])
    } finally {
      await h.dispose()
    }
  })

  test("a listed name written as a program writes it is the same tool", async () => {
    const calls = [
      { tool: `${BRIDGE_PREFIX}.subagent`, input: input("A") },
      { tool: `tools.${BRIDGE_PREFIX}.subagent`, input: input("B") },
    ]
    const h = subagentOnly([...listOf(calls), { gate: "never" }])
    const { turn1 } = await onStream(h, ["A", "B"])
    try {
      expect(Object.keys(emitted(turn1))).toEqual(["A", "B"])
    } finally {
      await h.dispose()
    }
  })

  test("a failed and a denied call are listed beside the success, not instead of it", async () => {
    const { h, turn1, id } = await batched({}, "A", "B", "C")
    try {
      succeeded(h, id.A!, "out-A")
      h.sessions.toolSettled({ sessionID: SESSION, toolCallId: id.B!, error: { type: "tool.execution", message: "no" } })
      await h.sessions.permissionAsked({ sessionID: SESSION, requestID: "per_C", toolCallId: id.C! })
      h.sessions.permissionReplied({ sessionID: SESSION, requestID: "per_C", reply: "reject" })
      h.sessions.toolSettled({ sessionID: SESSION, toolCallId: id.C!, error: { type: "tool.execution", message: "denied" } })
      await closed(turn1)
      h.driveLive({
        prompt: stepResults([
          [id.A!, said("out-A")],
          [id.B!, { type: "error-text", value: "no" }],
          [id.C!, { type: "error-text", value: "denied" }],
        ]),
      })
      expect(await listResult(h)).toEqual({
        content: [
          note("[1/3] subagent: completed"),
          note("out-A"),
          note("[2/3] subagent: error"),
          note("no"),
          note("[3/3] subagent: error"),
          note("denied"),
        ],
      })
    } finally {
      await h.dispose()
    }
  })

  test("an invalid list is refused whole, naming the entry, and nothing in it runs", async () => {
    const good = sub("A")
    const cases: ReadonlyArray<readonly [calls: ReadonlyArray<object | string> | string, why: string]> = [
      [[], "`parallel` needs a non-empty `calls` array"],
      ["subagent", "`parallel` needs a non-empty `calls` array"],
      [[good, "x"], "call 2 is not a `{ tool, input }` object"],
      [[good, { tool: "subagent", input: "x" }], "call 2 has an `input` that is not an object"],
      [[good, { tool: "shell", input: {} }], 'call 2 names "shell", which is not a tool here. Use one of: subagent'],
      [[good, { tool: "parallel", input: {} }], "call 2 is `parallel` itself: list its calls in this list instead"],
      [
        [good, { tool: "subagent", description: "flat" }],
        "call 2 has arguments beside `input`: put every argument of `subagent` inside `input`",
      ],
    ]
    const h = subagentOnly([...cases.flatMap(([calls], index) => listOf(calls, `l${index}`)), { gate: "never" }])
    await h.ready()
    try {
      const turn1 = h.driveLive({ prompt: userPrompt("delegate this") })
      await waitFor(() => (h.entries("mcp-result").length === cases.length ? true : undefined))
      expect(h.entries("mcp-result").map((entry) => entry.result)).toEqual(
        cases.map(([, why]) => ({
          content: [
            note(
              `vibe-agent: ${why}. Nothing in the list ran. Send it again as \`{ calls: [{ tool: "<name>", input: { ... } }] }\`.`,
            ),
          ],
          isError: true,
        })),
      )
      expect(emitted(turn1)).toEqual({})
      expect(h.sessions.parkCount).toBe(0)
    } finally {
      await h.dispose()
    }
  })

  test("at the bound the list answers with what finished, and each unfinished call arrives exactly once", async () => {
    const { h, synthetic, turn1, id } = await batched({ bound: 300, after: [{ gate: "end" }] }, "A", "B", "C")
    try {
      succeeded(h, id.A!, "out-A")
      expect(await listResult(h)).toEqual({
        content: [
          note("[1/3] subagent: completed"),
          note("out-A"),
          note("[2/3] subagent: running"),
          note(stillRunning("subagent", id.B!)),
          note("[3/3] subagent: running"),
          note(stillRunning("subagent", id.C!)),
        ],
      })
      h.open("end")
      await turn1.done
      succeeded(h, id.C!, "out-C")
      succeeded(h, id.B!, "out-B")
      // OpenCode repeats the finished events at times: neither delivers anything again.
      for (const name of ["A", "B", "C"]) succeeded(h, id[name]!, `out-${name}`)
      await waitFor(() => (synthetic.calls.length > 1 ? true : undefined))
      const next = await h.settle({ prompt: stepResults(["A", "B", "C"].map((name) => [id[name]!, said(`out-${name}`)])) })
      expect(next.error).toBeUndefined()
      expect(synthetic.calls.map((call) => call.text)).toEqual([
        backgroundResult("completed", id.C!, "out-C"),
        backgroundResult("completed", id.B!, "out-B"),
      ])
      expect(h.entries("mcp-result")).toHaveLength(1)
      expect(h.sessions.parkCount).toBe(0)
    } finally {
      await h.dispose()
    }
  })

  test("an image reaches the list under its own call, from the continuation", async () => {
    const { h, turn1, id } = await batched({}, "A", "B")
    try {
      h.sessions.toolSettled({ sessionID: SESSION, toolCallId: id.A!, content: [PNG] })
      succeeded(h, id.B!, "out-B")
      await closed(turn1)
      h.driveLive({
        prompt: stepResults([
          [id.A!, { type: "content", value: [{ type: "image-data", data: "aGVsbG8=", mediaType: "image/png" }] }],
          [id.B!, said("out-B")],
        ]),
      })
      expect(await listResult(h)).toEqual({
        content: [note("[1/2] subagent: completed"), image, note("[2/2] subagent: completed"), note("out-B")],
      })
    } finally {
      await h.dispose()
    }
  })

  test("an image that finished is still in the reply made at the bound", async () => {
    const { h, id } = await batched({ bound: 300 }, "A", "B")
    try {
      h.sessions.toolSettled({ sessionID: SESSION, toolCallId: id.A!, content: [PNG] })
      expect((await listResult(h)).content.slice(0, 2)).toEqual([note("[1/2] subagent: completed"), image])
    } finally {
      await h.dispose()
    }
  })

  const ENDINGS: ReadonlyArray<readonly [how: string, end: (h: Harness, id: Record<string, string>, stop: AbortController) => void]> =
    [
      ["a stop in OpenCode", (h, id) => stopped(h, id.A!)],
      ["a dispose", (h) => void h.sessions.dispose()],
      ["a session stop", (h) => void h.sessions.stop(SESSION, "session.deleted")],
    ]
  for (const [how, end] of ENDINGS) {
    test(`${how} fails every outstanding call of a list closed`, async () => {
      const { h, id } = await batched({}, "A", "B")
      try {
        end(h, id, new AbortController())
        await waitFor(() => (abandoned(h).length === 2 ? true : undefined))
        expect(h.sessions.parkCount).toBe(0)
      } finally {
        await h.dispose()
      }
    })
  }

  test("an abort and a bridge disconnect fail every outstanding call of a list closed", async () => {
    const stop = new AbortController()
    const h = harness(
      { turns: [[...listOf([sub("A"), sub("B")]), { gate: "never" }]] },
      { hostTools: ["subagent"], toolEventWaitMs: 30_000, cancelSettleMs: 300 },
    )
    const dropped = harness(
      { turns: [[...listOf([sub("A"), sub("B")]), { gate: "drop" }, { mcpKill: true }, { gate: "never" }]] },
      { hostTools: ["subagent"], toolEventWaitMs: 30_000, cancelSettleMs: 300 },
    )
    try {
      await h.ready()
      h.driveLive({ prompt: userPrompt("delegate this"), signal: stop.signal })
      await waitFor(() => (h.sessions.parkCount === 2 ? true : undefined))
      stop.abort()
      await waitFor(() => (abandoned(h).length === 2 ? true : undefined))
      expect(abandoned(h).map((event) => event.data?.reason)).toEqual(["fenced: aborted", "fenced: aborted"])

      await dropped.ready()
      dropped.driveLive({ prompt: userPrompt("delegate this") })
      await waitFor(() => (dropped.sessions.parkCount === 2 ? true : undefined))
      dropped.open("drop")
      await waitFor(() => (abandoned(dropped).length === 2 ? true : undefined))
      expect(dropped.sessions.parkCount).toBe(0)
    } finally {
      await h.dispose()
      await dropped.dispose()
    }
  })

  test("a steer while a list is outstanding does not cancel the turn", async () => {
    const { h } = await batched({}, "A", "B")
    try {
      h.sessions.inboxEvent("session.inbox.enqueued", {
        sessionID: SESSION,
        inboxID: "inbox_1",
        item: { type: "user", delivery: "steer", payload: {} },
      })
      expect(h.events.some((event) => event.event === "turn.steered")).toBe(false)
      expect(h.sessions.parkCount).toBe(2)
    } finally {
      await h.dispose()
    }
  })

  // ------------------------------------------------------------ Vibe's own deadline

  /** A call `A` on the open stream, which Vibe cancels once the `cancel` gate opens. */
  const cancelledByVibe = () =>
    parallel(
      { script: { turns: [[...sent("A"), { gate: "cancel" }, { mcpCancel: input("A") }, { gate: "never" }]] }, cancelSettleMs: 300 },
      "A",
    )

  test("Vibe cancelling the only call OpenCode is running backgrounds it, and its result still arrives", async () => {
    const { h, synthetic, id } = await cancelledByVibe()
    try {
      h.open("cancel")
      await waitFor(() => h.events.find((event) => event.event === "park.cancelled"))
      succeeded(h, id.A!, "out-A")
      await waitFor(() => (synthetic.calls.length > 0 ? true : undefined))
      expect(synthetic.calls.map((call) => call.text)).toEqual([backgroundResult("completed", id.A!, "out-A")])
      expect(abandoned(h)).toEqual([])
      expect(h.events.some((event) => event.event === "turn.fenced")).toBe(false)
    } finally {
      await h.dispose()
    }
  })

  test("Vibe cancelling a call whose result waits for a continuation delivers it as a message", async () => {
    const { h, synthetic, id } = await cancelledByVibe()
    try {
      h.sessions.toolSettled({ sessionID: SESSION, toolCallId: id.A!, error: { type: "tool.execution", message: "no" } })
      h.open("cancel")
      await waitFor(() => (synthetic.calls.length > 0 ? true : undefined))
      expect(synthetic.calls.map((call) => call.text)).toEqual([backgroundResult("error", id.A!, "no")])
    } finally {
      await h.dispose()
    }
  })

  test("Vibe cancelling a call not yet handed to OpenCode drops it: it never runs, and the turn goes on", async () => {
    const h = subagentOnly([
      { call: { id: "meta", tool: "search_tool_functions", input: {} } },
      ...sent("A"),
      { gate: "cancel" },
      { mcpCancel: input("A") },
      { gate: "native" },
      { update: { id: "meta", status: "completed", text: "found" } },
      { text: "on" },
    ])
    await h.ready()
    try {
      const turn1 = h.driveLive({ prompt: userPrompt("delegate this") })
      await waitFor(() => (h.sessions.parkCount === 1 ? true : undefined))
      h.open("cancel")
      await waitFor(() => (h.sessions.parkCount === 0 ? true : undefined))
      h.open("native")
      expect(text((await turn1.done).parts)).toBe("on")
      expect(emitted(turn1)).toEqual({})
      expect(h.events.some((event) => event.event === "turn.fenced")).toBe(false)
    } finally {
      await h.dispose()
    }
  })

  test("Vibe cancelling a list delivers each handed call once, finished ones included", async () => {
    const { h, synthetic, id } = await batched(
      { after: [{ gate: "cancel" }, { mcpCancel: { calls: [sub("A"), sub("B")] } }, { gate: "never" }] },
      "A",
      "B",
    )
    try {
      succeeded(h, id.A!, "out-A")
      h.open("cancel")
      await waitFor(() => (synthetic.calls.length > 0 ? true : undefined))
      succeeded(h, id.B!, "out-B")
      await waitFor(() => (synthetic.calls.length > 1 ? true : undefined))
      expect(synthetic.calls.map((call) => call.text)).toEqual([
        backgroundResult("completed", id.A!, "out-A"),
        backgroundResult("completed", id.B!, "out-B"),
      ])
      expect(h.entries("mcp-result")).toHaveLength(0)
      expect(h.events.some((event) => event.event === "turn.fenced")).toBe(false)
    } finally {
      await h.dispose()
    }
  })

  test("parallel is offered beside an allowlist, and never over the host's own", async () => {
    const own = { type: "function" as const, name: "parallel", description: "the host's", inputSchema: { type: "object" as const } }
    const rows: ReadonlyArray<readonly [HarnessOptions, LanguageModelV3CallOptions["tools"], ReadonlyArray<string>]> = [
      [{ hostTools: ["subagent"] }, PASSED, ["subagent", "parallel"]],
      [{ hostTools: ["subagent"] }, [...PASSED!, own], ["subagent"]],
    ]
    for (const [options, tools, names] of rows) {
      const h = harness({ turns: [[{ text: "ok" }]] }, options)
      try {
        await h.ready()
        await h.settle({ prompt: userPrompt("hi"), tools })
        const event = await waitFor(() => h.events.find((entry) => entry.event === "tools.advertised"))
        expect(event.data?.tools).toEqual(names)
      } finally {
        await h.dispose()
      }
    }
  })

  // ------------------------------------------------------------ `shell` inside `parallel`

  const shellTool = (...fields: string[]) => ({
    type: "function" as const,
    name: "shell",
    description: "runs a command",
    inputSchema: { type: "object" as const, properties: Object.fromEntries(fields.map((field) => [field, {}])) },
  })
  const FIELDS = ["command", "timeout", "background"]
  const READ = { type: "function" as const, name: "read", description: "reads", inputSchema: { type: "object" as const } }
  const sh = (command: string, extra: { timeout?: number; background?: boolean; persistent?: boolean } = {}) => ({ tool: "shell", input: { command, ...extra } })

  interface ShellInput {
    readonly command?: string
    readonly filePath?: string
    readonly timeout?: number
    readonly background?: boolean
    readonly persistent?: boolean
  }

  interface ShellRig {
    readonly fields?: readonly string[]
    /** Long by default, so a case that asserts one reply for every result is not raced. */
    readonly grace?: number
    readonly bound?: number
    readonly after?: readonly object[]
    readonly storage?: MemoryStorage
    readonly signal?: AbortSignal
  }

  /** A hybrid session with one `parallel` request on its open stream, its calls named by command. */
  async function shells(rig: ShellRig, ...calls: ReadonlyArray<{ tool: string; input: object }>) {
    const synthetic = new MemorySynthetic()
    const h = harness(
      { turns: [[...listOf(calls), ...(rig.after ?? [{ gate: "never" }])]] },
      {
        hostTools: [],
        synthetic: synthetic.synthetic,
        backgroundAfterMs: rig.bound ?? 30_000,
        parallelGraceMs: rig.grace ?? 30_000,
        toolEventWaitMs: 30_000,
        cancelSettleMs: 300,
        ...(rig.storage === undefined ? undefined : { storage: rig.storage }),
      },
    )
    await h.ready()
    const turn1 = h.driveLive({ prompt: userPrompt("delegate this"), tools: [shellTool(...(rig.fields ?? FIELDS)), READ] })
    const onStream = () => toolCalls(turn1.parts).filter((part) => HOST_CALL.test(part.toolCallId))
    await waitFor(() => (onStream().length === calls.length ? true : undefined))
    const id: Record<string, string> = {}
    const inputs = onStream().map((part, index) => {
      // SAFETY: every call of these cases carries an object with `command` or `filePath`.
      const given = JSON.parse(part.input) as ShellInput
      id[given.command ?? given.filePath ?? String(index)] = part.toolCallId
      h.sessions.toolCalled({ sessionID: SESSION, toolCallId: part.toolCallId })
      return given
    })
    return { h, synthetic, turn1, id, inputs }
  }

  /** What OpenCode publishes when a command starts in the background: the call is over, the command is not. */
  function started(h: Harness, toolCallId: string, shellID: string): void {
    h.sessions.toolSettled({
      sessionID: SESSION,
      toolCallId,
      content: [{ type: "text", text: `Command is running in the background (shell ID: ${shellID}).` }],
      metadata: { shellID, status: "running", truncated: false },
    })
  }

  const envelope = (shellID: string, output: string, state = "completed") =>
    `<background-result kind="shell" id="${shellID}" state="${state}" command="c">\n${output}\n</background-result>`

  /** The inbox item OpenCode admits when a background command ends. */
  function completed(h: Harness, shellID: string, output: string, state = "completed"): void {
    h.sessions.inboxEvent("session.inbox.enqueued", {
      sessionID: SESSION,
      inboxID: `msg_${shellID}`,
      item: {
        type: "synthetic",
        payload: { text: envelope(shellID, output, state), metadata: { source: "shell", shellID, jobID: shellID, state } },
      },
    })
  }

  const listed = (...rows: ReadonlyArray<readonly [tool: string, status: string, text: string]>) =>
    rows.flatMap(([tool, status, value], index) => [note(`[${index + 1}/${rows.length}] ${tool}: ${status}`), note(value)])
  const NEXT = "Do the work that does not need it; if there is none, end your turn."
  const stillInBackground = (shellID: string) =>
    `Still running in the background (shell ${shellID}). Do not run it again. Its result arrives later as a ` +
    `message with id="${shellID}". ${NEXT}`
  const awaitingApproval = (tool: string) =>
    `\`${tool}\` is waiting for the user's approval and has not run yet. Do not call it again. Its result arrives ` +
    `later as a message. ${NEXT}`
  const notYetKnown = (tool: string) =>
    `\`${tool}\` is still starting. Do not call it again. Its result arrives later as a message. ${NEXT}`
  const pending = (h: Harness, ...shellIDs: string[]) =>
    h.sessions.wakeIdsFor(SESSION, shellIDs.map((shellID) => `msg_${shellID}`))

  // ------------------------------------------------------------ a single `shell` call

  /** A hybrid session with one `shell` call of its own on its open stream. */
  async function single(input: ShellInput, rig: ShellRig = {}) {
    const synthetic = new MemorySynthetic()
    const h = harness(
      {
        turns: [
          [
            { call: { id: "c", tool: `${BRIDGE_PREFIX}.shell`, input } },
            { permission: { id: "c" } },
            { mcpCallAsync: { tool: "shell", input } },
            ...(rig.after ?? [{ gate: "never" }]),
          ],
          [{ text: "next" }],
        ],
      },
      {
        hostTools: [],
        synthetic: synthetic.synthetic,
        backgroundAfterMs: rig.bound ?? 30_000,
        toolEventWaitMs: 30_000,
        cancelSettleMs: 300,
      },
    )
    await h.ready()
    const turn1 = h.driveLive({
      prompt: userPrompt("delegate this"),
      tools: [shellTool(...(rig.fields ?? FIELDS))],
      ...(rig.signal === undefined ? undefined : { signal: rig.signal }),
    })
    const call = await waitFor(() => toolCalls(turn1.parts).find((part) => HOST_CALL.test(part.toolCallId)))
    h.sessions.toolCalled({ sessionID: SESSION, toolCallId: call.toolCallId })
    // SAFETY: the input the plugin handed OpenCode, as JSON.
    return { h, synthetic, turn1, toolCallId: call.toolCallId, given: JSON.parse(call.input) as ShellInput }
  }

  const answeredWith = (h: Harness, value: string) => async () =>
    expect(await listResult(h)).toEqual({ content: [note(value)] })

  test.each([
    ["none", {}],
    ["a shorter one", { timeout: 5_000 }],
    ["a longer one", { timeout: 600_000 }],
    // The host reads 0 as its default of 120 s on a foreground call.
    ["zero", { timeout: 0 }],
    ["`background: false`", { background: false }],
  ])("a single shell call with %s is handed over with a timeout of at most 40 s", async (what, extra) => {
    const { h, given } = await single({ command: "a", ...extra })
    try {
      expect(given).toEqual({ command: "a", ...extra, timeout: what === "a shorter one" ? 5_000 : 40_000 })
    } finally {
      await h.dispose()
    }
  })

  test.each([
    ["`background: true`", { command: "a", background: true, timeout: 600_000 }, FIELDS],
    ["`persistent: true`", { command: "a", persistent: true }, [...FIELDS, "persistent"]],
    ["no `background` in the schema", { command: "a", timeout: 600_000 }, ["command", "timeout"]],
    ["no `timeout` in the schema", { command: "a" }, ["command", "background"]],
  ])("a single shell call with %s is handed over as written", async (_, input, fields) => {
    const { h, given } = await single(input, { fields })
    try {
      expect(given).toEqual(input)
    } finally {
      await h.dispose()
    }
  })

  test("a single command that ends in time answers with its own result", async () => {
    const { h, toolCallId } = await single({ command: "a" })
    try {
      h.sessions.toolSettled({
        sessionID: SESSION,
        toolCallId,
        content: [{ type: "text", text: "done" }],
        metadata: { status: "exited", truncated: false },
      })
      await answeredWith(h, "done")()
    } finally {
      await h.dispose()
    }
  })

  test("a single command OpenCode moved to the background is answered as running, and reports once", async () => {
    const { h, synthetic, toolCallId } = await single({ command: "a" })
    try {
      started(h, toolCallId, "sh_1")
      await answeredWith(h, stillInBackground("sh_1"))()
      completed(h, "sh_1", "slept")
      expect(h.entries("mcp-result")).toHaveLength(1)
      // OpenCode's own message carries the result: the plugin posts none.
      expect(synthetic.calls).toEqual([])
    } finally {
      await h.dispose()
    }
  })

  /** What Vibe is told when a command it was told to wait for has started. */
  const nowRunning = (shellID: string): string =>
    `Update: \`shell\` has started and now runs in the background (shell ${shellID}). This is not its result. Its result ` +
    `arrives later as a message with id="${shellID}".`

  test("a move after the plugin's own answer is not delivered as the result", async () => {
    const { h, synthetic, toolCallId } = await single({ command: "a" }, { bound: 300 })
    try {
      // Its result may yet come under OpenCode's shell id, so no id is promised.
      await answeredWith(
        h,
        "`shell` is still running, or waiting for the user's approval. Do not call it again. Its result arrives " +
          `later as a message. ${NEXT}`,
      )()
      started(h, toolCallId, "sh_1")
      completed(h, "sh_1", "slept")
      expect(h.entries("mcp-result")).toHaveLength(1)
      expect(synthetic.calls.map((call) => call.text)).toEqual([nowRunning("sh_1")])
    } finally {
      await h.dispose()
    }
  })

  test("a command that ended before its start was reported is not announced as running", async () => {
    const { h, synthetic, toolCallId } = await single({ command: "a" }, { bound: 300 })
    try {
      await listResult(h)
      completed(h, "sh_1", "slept")
      started(h, toolCallId, "sh_1")
      expect(synthetic.calls).toEqual([])
      // OpenCode's own message still brings the result, once.
      expect(pending(h, "sh_1")).toEqual(["msg_sh_1"])
      expect(h.entries("mcp-result")).toHaveLength(1)
    } finally {
      await h.dispose()
    }
  })

  test("another command's end does not hide that this one has started", async () => {
    const { h, synthetic, toolCallId } = await single({ command: "a" }, { bound: 300 })
    try {
      await listResult(h)
      completed(h, "sh_other", "done")
      started(h, toolCallId, "sh_1")
      expect(synthetic.calls.map((call) => call.text)).toEqual([nowRunning("sh_1")])
    } finally {
      await h.dispose()
    }
  })

  test("a user stop before the move fails a single shell call closed", async () => {
    const { h, toolCallId } = await single({ command: "a" })
    try {
      h.sessions.toolSettled({ sessionID: SESSION, toolCallId, error: { type: "aborted", message: "interrupted" } })
      expect((await listResult(h)).isError).toBe(true)
      expect(await abandonedWith(h, "stopped in OpenCode")).toContain("was stopped")
    } finally {
      await h.dispose()
    }
  })

  test.each([
    ["the failure arrives before the stream is cancelled", false],
    ["the stream is cancelled before the failure arrives", true],
  ])("a stopped foreground command: %s, and the next message runs a turn", async (_, cancelFirst) => {
    const abort = new AbortController()
    const { h, synthetic, turn1, toolCallId } = await single({ command: "a" }, { signal: abort.signal })
    try {
      if (cancelFirst) abort.abort()
      h.sessions.toolSettled({ sessionID: SESSION, toolCallId, ...INTERRUPTED })
      // A stream the plugin already ended is not there to cancel: the host cancels an open one only.
      if (!cancelFirst && finish(turn1.parts) === undefined) abort.abort()
      expect(h.events.some((event) => event.event === "turn.fenced")).toBe(true)
      await turn1.done
      expect(h.events.some((event) => event.event === "park.abandoned")).toBe(true)
      const next = await h.settle({
        prompt: conversation("delegate this", "carry on"),
        tools: [shellTool(...FIELDS)],
      })
      expect(next.error).toBeUndefined()
      expect(text(next.parts)).toBe("next")
      // Nothing wakes the session the user stopped.
      expect(synthetic.calls).toEqual([])
    } finally {
      await h.dispose()
    }
  })

  test("a stopped command fails the call closed as `aborted` does, without the host cancelling the stream", async () => {
    const { h, synthetic, toolCallId } = await single({ command: "a" })
    try {
      h.sessions.toolSettled({ sessionID: SESSION, toolCallId, ...INTERRUPTED })
      expect(await abandonedWith(h, "stopped in OpenCode")).toContain("was stopped")
      expect(h.events.some((event) => event.event === "turn.fenced")).toBe(true)
      expect(synthetic.calls).toEqual([])
    } finally {
      await h.dispose()
    }
  })

  test("a `parallel` shell call is handed over in the background, with no timeout of its own", async () => {
    const { h, inputs } = await shells(
      {},
      sh("plain"),
      sh("timed", { timeout: 600_000 }),
      sh("attached", { background: false, timeout: 5 }),
      sh("detached", { background: true, timeout: 600_000 }),
    )
    try {
      expect(inputs).toEqual([
        { command: "plain", background: true },
        { command: "timed", background: true },
        { command: "attached", background: true },
        { command: "detached", background: true, timeout: 600_000 },
      ])
    } finally {
      await h.dispose()
    }
  })

  test("a shell with no `background` field keeps its input, and the list waits for every call", async () => {
    const { h, inputs, id } = await shells({ fields: ["command", "timeout"], grace: 10 }, sh("A", { timeout: 5 }), sh("B"))
    try {
      expect(inputs).toEqual([{ command: "A", timeout: 5 }, { command: "B" }])
      succeeded(h, id.A!, "out-A")
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(h.entries("mcp-result")).toHaveLength(0)
      succeeded(h, id.B!, "out-B")
      expect((await listResult(h)).content).toEqual(
        listed(["shell", "completed", "out-A"], ["shell", "completed", "out-B"]),
      )
    } finally {
      await h.dispose()
    }
  })

  test("the first command to finish answers the list, and each later one arrives once as OpenCode's message", async () => {
    const { h, synthetic, id } = await shells({ grace: 50, after: [{ gate: "end" }] }, sh("A"), sh("B"), sh("C"))
    try {
      for (const name of ["A", "B", "C"]) started(h, id[name]!, `sh_${name}`)
      await new Promise((resolve) => setTimeout(resolve, 150))
      // A start is not a result.
      expect(h.entries("mcp-result")).toHaveLength(0)
      completed(h, "sh_B", "out-B")
      expect((await listResult(h)).content).toEqual(
        listed(
          ["shell", "running", stillInBackground("sh_A")],
          ["shell", "completed", envelope("sh_B", "out-B")],
          ["shell", "running", stillInBackground("sh_C")],
        ),
      )
      completed(h, "sh_A", "out-A")
      completed(h, "sh_C", "out-C")
      expect(pending(h, "sh_A", "sh_B", "sh_C")).toEqual(["msg_sh_A", "msg_sh_C"])
      expect(synthetic.calls).toEqual([])
      expect(h.entries("mcp-result")).toHaveLength(1)
    } finally {
      await h.dispose()
    }
  })

  test("commands that finish inside the grace come back in one reply", async () => {
    const { h, id } = await shells({ grace: 500 }, sh("A"), sh("B"), sh("C"))
    try {
      for (const name of ["A", "B", "C"]) started(h, id[name]!, `sh_${name}`)
      completed(h, "sh_A", "out-A")
      completed(h, "sh_C", "out-C", "error")
      expect((await listResult(h)).content).toEqual(
        listed(
          ["shell", "completed", envelope("sh_A", "out-A")],
          ["shell", "running", stillInBackground("sh_B")],
          ["shell", "error", envelope("sh_C", "out-C", "error")],
        ),
      )
      expect(pending(h, "sh_A", "sh_C")).toEqual([])
    } finally {
      await h.dispose()
    }
  })

  test("a completion seen before the call's own start event is matched to it", async () => {
    const { h, id } = await shells({}, sh("A"))
    try {
      completed(h, "sh_A", "out-A")
      expect(h.entries("mcp-result")).toHaveLength(0)
      started(h, id.A!, "sh_A")
      expect((await listResult(h)).content).toEqual(listed(["shell", "completed", envelope("sh_A", "out-A")]))
      expect(pending(h, "sh_A")).toEqual([])
    } finally {
      await h.dispose()
    }
  })

  /** The step's continuation, with the completion item OpenCode delivers at that boundary. */
  const boundary = (ids: readonly string[], ...messages: string[]): LanguageModelV3Prompt => [
    ...stepResults(ids.map((toolCallId) => [toolCallId, said("started")])),
    ...messages.map((value) => ({ role: "user" as const, content: [{ type: "text" as const, text: value }] })),
  ]

  test("a returned completion that OpenCode delivers afterwards is not sent to Vibe again", async () => {
    const storage = new MemoryStorage()
    const { h, turn1, id } = await shells({ storage, after: [{ gate: "end" }, { text: "done" }] }, sh("A"))
    try {
      started(h, id.A!, "sh_A")
      completed(h, "sh_A", "out-A")
      await listResult(h)
      h.open("end")
      await closed(turn1)
      const next = await h.settle({ prompt: boundary([id.A!], envelope("sh_A", "out-A")) })
      expect(next.error).toBeUndefined()
      expect(text(next.parts)).toBe("done")
      expect(h.prompts()).toHaveLength(1)
    } finally {
      await h.dispose()
    }
  })

  test("after a reload a returned completion stays out of Vibe's prompt, and a later one reaches it", async () => {
    const storage = new MemoryStorage()
    const { h, turn1, id } = await shells({ storage, grace: 10, after: [{ gate: "end" }, { text: "done" }] }, sh("A"), sh("B"))
    started(h, id.A!, "sh_A")
    started(h, id.B!, "sh_B")
    completed(h, "sh_A", "out-A")
    await listResult(h)
    h.open("end")
    await closed(turn1)
    await h.settle({ prompt: boundary([id.A!, id.B!]) })
    await h.dispose()

    const revived = harness({ turns: [[{ text: "resumed" }]] }, { hostTools: [], storage })
    await revived.ready()
    try {
      // A request that brings only what Vibe already has starts no turn.
      const repeat = await revived.settle({ prompt: boundary([id.A!, id.B!], envelope("sh_A", "out-A")) })
      expect(repeat.error).toBeUndefined()
      expect(revived.prompts()).toHaveLength(0)
      const prompt = boundary([id.A!, id.B!], envelope("sh_A", "out-A"), envelope("sh_B", "out-B"))
      const next = await revived.settle({ prompt })
      expect(next.error).toBeUndefined()
      expect(revived.prompts()).toHaveLength(1)
      expect(revived.prompts()[0]).toContain(`<user>\n${envelope("sh_B", "out-B")}\n</user>`)
      expect(revived.prompts()[0]).not.toContain("out-A")
    } finally {
      await revived.dispose()
    }
  })

  test("the stored hashes of returned completions stop at the newest 256", async () => {
    const storage = new MemoryStorage()
    const commands = Array.from({ length: 257 }, (_, index) => `c${index}`)
    const { h, turn1, id } = await shells(
      { storage, after: [{ gate: "end" }, { text: "done" }] },
      ...commands.map((command) => sh(command)),
    )
    try {
      for (const command of commands) {
        started(h, id[command]!, `sh_${command}`)
        completed(h, `sh_${command}`, `out-${command}`)
      }
      await listResult(h)
      h.open("end")
      await closed(turn1)
      await h.settle({ prompt: boundary(commands.map((command) => id[command]!)) })
      const row = Schema.decodeUnknownOption(Schema.Struct({ heard: Schema.Array(Schema.String) }))
      const rows = [...storage.values.values()].flatMap((value) => Option.toArray(row(value)))
      expect(rows.map((stored) => stored.heard.length)).toEqual([256])
    } finally {
      await h.dispose()
    }
  })

  /** A failed tool event, with the error type OpenCode gives a refusal by rule or a broken call. */
  function failed(h: Harness, toolCallId: string, message: string, type = "tool.execution"): void {
    h.sessions.toolSettled({ sessionID: SESSION, toolCallId, error: { type, message } })
  }

  // A command still running means OpenCode owes no continuation, so only the event can fill the slot.
  for (const { name, settle, expected } of [
    {
      name: "a failure",
      settle: (h: Harness, id: string) => failed(h, id, "File not found"),
      expected: ["read", "error", note("File not found")] as const,
    },
    {
      name: "a refusal by a deny rule",
      settle: (h: Harness, id: string) => failed(h, id, "Permission denied: read", "permission.rejected"),
      expected: ["read", "error", note("Permission denied: read")] as const,
    },
    {
      name: "an image",
      settle: (h: Harness, id: string) =>
        h.sessions.toolSettled({ sessionID: SESSION, toolCallId: id, content: [PNG] }),
      expected: ["read", "completed", image] as const,
    },
    {
      name: "a file Vibe cannot take",
      settle: (h: Harness, id: string) =>
        h.sessions.toolSettled({
          sessionID: SESSION,
          toolCallId: id,
          content: [{ type: "file", mime: "application/pdf", uri: "data:application/pdf;base64,aGVsbG8=" }],
        }),
      expected: ["read", "completed", note("[attachment: application/pdf]")] as const,
    },
  ]) {
    test(`${name} beside a running command is in the reply after the grace`, async () => {
      const { h, id } = await shells({ grace: 200 }, { tool: "read", input: { filePath: "f" } }, sh("long"))
      try {
        const from = Date.now()
        settle(h, id.f!)
        started(h, id.long!, "sh_long")
        const [tool, status, block] = expected
        expect((await listResult(h)).content).toEqual([
          note(`[1/2] ${tool}: ${status}`),
          block,
          note("[2/2] shell: running"),
          note(stillInBackground("sh_long")),
        ])
        expect(Date.now() - from).toBeGreaterThanOrEqual(150)
      } finally {
        await h.dispose()
      }
    })
  }

  test("a failure beside a finished and a running command is in the reply after the grace", async () => {
    const { h, id } = await shells({ grace: 200 }, { tool: "read", input: { filePath: "f" } }, sh("quick"), sh("long"))
    try {
      failed(h, id.f!, "File not found")
      started(h, id.quick!, "sh_q")
      completed(h, "sh_q", "out-q")
      started(h, id.long!, "sh_long")
      expect((await listResult(h)).content).toEqual(
        listed(
          ["read", "error", "File not found"],
          ["shell", "completed", envelope("sh_q", "out-q")],
          ["shell", "running", stillInBackground("sh_long")],
        ),
      )
    } finally {
      await h.dispose()
    }
  })

  test("a call that cannot go to the background holds the reply until it settles", async () => {
    const { h, id } = await shells({ grace: 10 }, sh("A"), { tool: "read", input: { filePath: "f" } })
    try {
      started(h, id.A!, "sh_A")
      completed(h, "sh_A", "out-A")
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(h.entries("mcp-result")).toHaveLength(0)
      succeeded(h, id.f!, "contents")
      expect((await listResult(h)).content).toEqual(
        listed(["shell", "completed", envelope("sh_A", "out-A")], ["read", "completed", "contents"]),
      )
    } finally {
      await h.dispose()
    }
  })

  test("a bridge that closes on an open list commits no completion it held", async () => {
    const after = [{ gate: "drop" }, { mcpKill: true }, { gate: "never" }]
    const { h, id } = await shells({ after }, sh("A"), { tool: "read", input: { filePath: "f" } })
    try {
      started(h, id.A!, "sh_A")
      completed(h, "sh_A", "out-A")
      h.open("drop")
      await waitFor(() => (h.events.some((event) => event.event === "turn.fenced") ? true : undefined))
      expect(h.sessions.parkCount).toBe(0)
      // Vibe never read the list, so OpenCode's own message still has to reach it.
      expect(pending(h, "sh_A")).toEqual(["msg_sh_A"])
    } finally {
      await h.dispose()
    }
  })

  test("a list answered with commands still running ends its stream, so the closing text is the continuation's", async () => {
    const after = [{ gate: "closing" }, { text: "A is done; B and C are still running." }]
    const { h, turn1, id } = await shells({ grace: 20, after }, sh("A"), sh("B"), sh("C"))
    try {
      for (const name of ["A", "B", "C"]) started(h, id[name]!, `sh_${name}`)
      completed(h, "sh_A", "out-A")
      await listResult(h)
      // Every call is answered and settled, so nothing is left to hold the stream open.
      await closed(turn1)
      expect(ended(turn1)).toEqual(["tool-calls"])
      // OpenCode's next step carries the completion the reply already held. An empty step there
      // makes OpenCode 2.7.0 prompt the model again.
      const next = h.driveLive({ prompt: boundary([id.A!, id.B!, id.C!], envelope("sh_A", "out-A")) })
      h.open("closing")
      const settled = await next.done
      expect(text(settled.parts)).toBe("A is done; B and C are still running.")
      expect(ended(next)).toEqual(["stop"])
      expect(h.prompts()).toHaveLength(1)
      expect(h.entries("mcp-result")).toHaveLength(1)
    } finally {
      await h.dispose()
    }
  })

  test("a command the model itself backgrounded is answered by its start and never waited for", async () => {
    const { h, id } = await shells({ grace: 10 }, sh("A", { background: true }), sh("B"))
    try {
      started(h, id.B!, "sh_B")
      started(h, id.A!, "sh_A")
      expect((await listResult(h)).content).toEqual(
        listed(
          ["shell", "completed", "Command is running in the background (shell ID: sh_A)."],
          ["shell", "running", stillInBackground("sh_B")],
        ),
      )
    } finally {
      await h.dispose()
    }
  })

  test("a persistent command keeps its input and is answered by its start", async () => {
    const fields = [...FIELDS, "persistent"]
    const { h, id, inputs } = await shells({ fields }, sh("server", { persistent: true, timeout: 5 }))
    try {
      expect(inputs).toEqual([{ command: "server", persistent: true, timeout: 5 }])
      started(h, id.server!, "sh_server")
      expect((await listResult(h)).content).toEqual(
        listed(["shell", "completed", "Command is running in the background (shell ID: sh_server)."]),
      )
    } finally {
      await h.dispose()
    }
  })

  test("a persistent command beside a quick one is listed as started, with the other's result", async () => {
    const fields = [...FIELDS, "persistent"]
    const { h, id } = await shells({ fields }, sh("server", { persistent: true }), sh("quick"))
    try {
      started(h, id.quick!, "sh_quick")
      started(h, id.server!, "sh_server")
      completed(h, "sh_quick", "out-quick")
      expect((await listResult(h)).content).toEqual(
        listed(
          ["shell", "completed", "Command is running in the background (shell ID: sh_server)."],
          ["shell", "completed", envelope("sh_quick", "out-quick")],
        ),
      )
    } finally {
      await h.dispose()
    }
  })

  test("a command awaiting approval is listed as waiting, and Vibe is told when it starts", async () => {
    const { h, synthetic, id } = await shells({ grace: 50 }, sh("A"), sh("B"))
    try {
      await h.sessions.permissionAsked({ sessionID: SESSION, requestID: "per_B", toolCallId: id.B! })
      started(h, id.A!, "sh_A")
      completed(h, "sh_A", "out-A")
      expect((await listResult(h)).content).toEqual(
        listed(
          ["shell", "completed", envelope("sh_A", "out-A")],
          ["shell", "waiting for approval", awaitingApproval("shell")],
        ),
      )
      h.sessions.permissionReplied({ sessionID: SESSION, requestID: "per_B", reply: "once" })
      started(h, id.B!, "sh_B")
      // Posted before the step can end, so the request that follows has something for Vibe: an
      // empty step there makes OpenCode 2.7.0 prompt the model again.
      expect(synthetic.calls.map((call) => call.text)).toEqual([nowRunning("sh_B")])
      completed(h, "sh_B", "out-B")
      expect(pending(h, "sh_B")).toEqual(["msg_sh_B"])
      expect(synthetic.calls).toHaveLength(1)
      expect(h.entries("mcp-result")).toHaveLength(1)
    } finally {
      await h.dispose()
    }
  })

  test("a command not yet started at the grace that then fails is delivered by the plugin", async () => {
    const { h, synthetic, id } = await shells({ grace: 50 }, sh("A"), sh("B"))
    try {
      started(h, id.A!, "sh_A")
      completed(h, "sh_A", "out-A")
      expect((await listResult(h)).content.slice(2)).toEqual([
        note("[2/2] shell: running"),
        note(notYetKnown("shell")),
      ])
      h.sessions.toolSettled({ sessionID: SESSION, toolCallId: id.B!, error: { type: "tool.execution", message: "no" } })
      await waitFor(() => (synthetic.calls.length > 0 ? true : undefined))
      expect(synthetic.calls.map((call) => call.text)).toEqual([
        `<background-result kind="tool" id="${id.B!}" state="error" tool="shell">\nno\n</background-result>`,
      ])
    } finally {
      await h.dispose()
    }
  })

  test("at the bound, commands that have not ended are listed as running and left to OpenCode", async () => {
    const { h, synthetic, id } = await shells({ bound: 300 }, sh("A"), sh("B"))
    try {
      started(h, id.A!, "sh_A")
      started(h, id.B!, "sh_B")
      expect((await listResult(h)).content).toEqual(
        listed(["shell", "running", stillInBackground("sh_A")], ["shell", "running", stillInBackground("sh_B")]),
      )
      completed(h, "sh_A", "out-A")
      expect(pending(h, "sh_A")).toEqual(["msg_sh_A"])
      expect(synthetic.calls).toEqual([])
    } finally {
      await h.dispose()
    }
  })

  test("a step closed under a waiting list does not answer a command with its start", async () => {
    const { h, turn1, id } = await shells({}, sh("A"), sh("B"))
    try {
      started(h, id.A!, "sh_A")
      await h.sessions.permissionAsked({ sessionID: SESSION, requestID: "per_B", toolCallId: id.B! })
      h.sessions.permissionReplied({ sessionID: SESSION, requestID: "per_B", reply: "reject" })
      h.sessions.toolSettled({ sessionID: SESSION, toolCallId: id.B!, error: { type: "aborted", message: "denied" } })
      await closed(turn1)
      h.driveLive({ prompt: boundary([id.A!, id.B!]) })
      await waitFor(() => h.events.find((event) => event.event === "turn.continuation"))
      expect(h.entries("mcp-result")).toHaveLength(0)
      completed(h, "sh_A", "out-A")
      const result = await listResult(h)
      expect(result.content.slice(0, 2)).toEqual([note("[1/2] shell: completed"), note(envelope("sh_A", "out-A"))])
      expect(result.content[2]).toEqual(note("[2/2] shell: error"))
    } finally {
      await h.dispose()
    }
  })

  test("Vibe cancelling a list leaves its commands' results to OpenCode", async () => {
    const calls = [sh("A"), sh("B")]
    const { h, synthetic, id } = await shells(
      { after: [{ gate: "cancel" }, { mcpCancel: { calls } }, { gate: "never" }] },
      ...calls,
    )
    try {
      started(h, id.A!, "sh_A")
      started(h, id.B!, "sh_B")
      completed(h, "sh_A", "out-A")
      h.open("cancel")
      await waitFor(() => h.events.find((event) => event.event === "park.cancelled") ?? (h.sessions.parkCount === 0 || undefined))
      completed(h, "sh_B", "out-B")
      expect(synthetic.calls).toEqual([])
      expect(pending(h, "sh_A", "sh_B")).toEqual(["msg_sh_A", "msg_sh_B"])
    } finally {
      await h.dispose()
    }
  })

  test.each([
    ["has `background`", ["command", "timeout", "background"], true],
    ["has no `background`", ["command", "timeout"], false],
  ] as const)("the opening note offers `background: true` only where `shell` %s", async (_, fields, offered) => {
    const h = harness({ turns: [[{ text: "a" }]] }, { hostTools: [] })
    await h.ready()
    try {
      await h.drive({ prompt: userPrompt("hi"), tools: [shellTool(...fields)] })
      expect(h.prompts()[0]!.includes("A slow command that ends: give `shell` `background: true`.")).toBe(offered)
    } finally {
      await h.dispose()
    }
  })

  test("a host tool named `parallel` is an ordinary call of the host's own", async () => {
    const h = harness(
      {
        turns: [
          [
            { call: { id: "own", tool: PARALLEL, input: {} } },
            { permission: { id: "own" } },
            { mcpCall: { tool: "parallel", input: {} } },
          ],
        ],
      },
      { hostTools: [], toolEventWaitMs: 0, cancelSettleMs: 300 },
    )
    await h.ready()
    try {
      const turn1 = h.driveLive({
        prompt: userPrompt("go"),
        tools: [{ type: "function", name: "parallel", inputSchema: { type: "object" } }],
      })
      await closed(turn1)
      // Emitted to the host as it stands: our own would have refused an input with no `calls`.
      expect(toolCalls(turn1.parts).map((part) => part.toolName)).toEqual(["parallel"])
      expect(h.entries("mcp-result")).toHaveLength(0)
    } finally {
      await h.dispose()
    }
  })

  test("a stray native call that runs under the attached request ends it with the error", async () => {
    // The first request's stream closed at the park, and the turn ran on: the request that
    // attached to it is the only stream left to carry a native call that ran (D4, §4.6).
    const STRAY = [
      ...BRIDGED_CALL,
      { gate: "stray-runs" },
      { call: { id: "n1", tool: "bash", input: { command: "ls" } } },
      { update: { id: "n1", status: "completed", text: "listing" } },
    ]
    const { h, turn1, toolCallId } = await hybrid({ script: { turns: [STRAY] }, bound: 60_000 })
    const turn2 = h.driveLive({
      prompt: continuation("delegate this", toolCallId, { type: "text", value: "working in the background" }),
    })
    await waitFor(() => (h.events.some((entry) => entry.event === "park.resolved") ? true : undefined))
    // The stray lands while this request is the turn's stream.
    h.open("stray-runs")
    const settled = await turn2.done
    const message = ran("bash")
    surfaces(settled, h, message)
    expect(fences(h)).toHaveLength(1)
    expect(toolResults(settled.parts)).toEqual([
      { type: "tool-result", toolCallId: "n1", toolName: "bash", result: message, isError: true },
    ])
    endsFailed(settled)
    await turn1.done
    await h.dispose()
  })
})
