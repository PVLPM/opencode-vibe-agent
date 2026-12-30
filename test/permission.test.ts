// The permission relay (ARCHITECTURE §4.1, §4.2; A11).
//
// Two layers: `map()` decides what one ask means for OpenCode, and the session
// layer runs the assertion and answers Vibe. Both are deterministic — the fake
// agent asks exactly what the script says, and the assertion is a fake Effect.

import { describe, expect, test } from "bun:test"
import { map, saveFor, type AnnouncedCall } from "../src/acp/permission.ts"
import type { PermissionRequest } from "../src/acp/client.ts"
import {
  asking,
  allowing,
  denying,
  driveTurn,
  finish,
  harness,
  rejecting,
  userPrompt,
  waitFor,
} from "./lib/harness.ts"

const WINDOWS = process.platform === "win32"
const CWD = WINDOWS ? "C:\\work\\tree" : "/work/tree"
const ABSENT = WINDOWS ? "C:\\elsewhere\\target.txt" : "/elsewhere/target.txt"
const ABSENT_GLOB = WINDOWS ? "C:/elsewhere/*" : "/elsewhere/*"
const ABSENT_SLASH = WINDOWS ? "C:/elsewhere/target.txt" : "/elsewhere/target.txt"

/** One announced call, as the stream delivers it before the ask. */
function call(id: string, tool: string, rawInput: unknown): Map<string, AnnouncedCall> {
  return new Map([[id, { id, tool, rawInput }]])
}

function ask(id: string, options: PermissionRequest["options"] = [{ optionId: "allow_once" }]): PermissionRequest {
  return { sessionId: "sess-1", toolCall: { toolCallId: id }, options }
}

function request(input: {
  tool: string
  rawInput: unknown
  options?: PermissionRequest["options"]
  id?: string
  sessionId?: string
  calls?: Map<string, AnnouncedCall>
}): PermissionRequest {
  const id = input.id ?? "c1"
  const base = ask(id, input.options)
  return {
    sessionId: input.sessionId ?? "sess-1",
    toolCall: { toolCallId: id },
    options: base.options,
  }
}

function mapped(input: {
  tool: string
  rawInput: unknown
  options?: PermissionRequest["options"]
  location?: string
}): ReturnType<typeof map> {
  const id = "c1"
  return map({
    request: request({ tool: input.tool, rawInput: input.rawInput, ...(input.options ? { options: input.options } : {}) }),
    acpSessionId: "sess-1",
    calls: call(id, input.tool, input.rawInput),
    location: input.location ?? CWD,
  })
}

describe("the §4.2 mapping", () => {
  test("write_file and edit are the native edit action on a relative path", () => {
    expect(mapped({ tool: "write_file", rawInput: { filePath: "src/a.ts", content: "x" } })).toEqual({
      kind: "assert",
      tool: "write_file",
      checks: [{ action: "edit", resources: ["src/a.ts"] }],
    })
    expect(mapped({ tool: "edit", rawInput: { filePath: "src\\b.ts", oldString: "a", newString: "b" } })).toEqual({
      kind: "assert",
      tool: "edit",
      checks: [{ action: "edit", resources: ["src/b.ts"] }],
    })
  })

  test("bash, git_bash, powershell and process.start are the native shell action", () => {
    expect(mapped({ tool: "bash", rawInput: { command: "npm test" } })).toEqual({
      kind: "assert",
      tool: "bash",
      checks: [{ action: "shell", resources: ["npm test"] }],
    })
    // The three shell names a model's call carries (`_effect_models.py:13`), plus
    // the runtime's own `process.start`, all reach the one shell check.
    for (const tool of ["git_bash", "powershell"]) {
      expect(mapped({ tool, rawInput: { command: "git status" } })).toEqual({
        kind: "assert",
        tool,
        checks: [{ action: "shell", resources: ["git status"] }],
      })
    }
    expect(mapped({ tool: "process.start", rawInput: { command: "sleep 5 && rm -rf build" } })).toEqual({
      kind: "assert",
      tool: "process.start",
      checks: [{ action: "shell", resources: ["sleep 5 && rm -rf build"] }],
    })
  })

  test("grep, read, webfetch and websearch map to their own actions", () => {
    expect(mapped({ tool: "grep", rawInput: { pattern: "TODO", path: "." } })).toEqual({
      kind: "assert",
      tool: "grep",
      checks: [{ action: "grep", resources: ["TODO"] }],
    })
    expect(mapped({ tool: "read_file", rawInput: { filePath: "docs/ARCHITECTURE.md" } })).toEqual({
      kind: "assert",
      tool: "read_file",
      checks: [{ action: "read", resources: ["docs/ARCHITECTURE.md"] }],
    })
    expect(mapped({ tool: "web_fetch", rawInput: { url: "https://example.invalid/a" } })).toEqual({
      kind: "assert",
      tool: "web_fetch",
      checks: [{ action: "webfetch", resources: ["https://example.invalid/a"] }],
    })
    expect(mapped({ tool: "web_search", rawInput: { query: "acp schema" } })).toEqual({
      kind: "assert",
      tool: "web_search",
      checks: [{ action: "websearch", resources: ["acp schema"] }],
    })
  })

  test("any other tool is relayed as the generic vibe action with its name", () => {
    expect(mapped({ tool: "task", rawInput: { agent: "explore", task: "look" } })).toEqual({
      kind: "assert",
      tool: "task",
      checks: [{ action: "vibe", resources: ["task"] }],
    })
    expect(mapped({ tool: "mcp__docs__search", rawInput: {} })).toEqual({
      kind: "assert",
      tool: "mcp__docs__search",
      checks: [{ action: "vibe", resources: ["mcp__docs__search"] }],
    })
  })

  test("an outside_directory scope becomes external_directory first, for any tool", () => {
    const options = [
      { optionId: "allow_once" },
      {
        optionId: "allow_always",
        _meta: {
          required_permissions: [
            { scope: "outside_directory", invocation_pattern: "/etc/passwd", session_pattern: "/etc/*" },
          ],
        },
      },
    ]
    expect(mapped({ tool: "read_file", rawInput: { filePath: ABSENT }, options })).toEqual({
      kind: "assert",
      tool: "read_file",
      checks: [
        { action: "external_directory", resources: ["/etc/*"] },
        { action: "read", resources: [ABSENT_SLASH] },
      ],
    })
    // A relayed tool is not exempt: its scope is checked before the generic action.
    expect(mapped({ tool: "mcp__docs__search", rawInput: { query: "x" }, options })).toEqual({
      kind: "assert",
      tool: "mcp__docs__search",
      checks: [
        { action: "external_directory", resources: ["/etc/*"] },
        { action: "vibe", resources: ["mcp__docs__search"] },
      ],
    })
  })

  test("a path outside the session directory is external and absolute", () => {
    const absolute = process.platform === "win32" ? "C:\\elsewhere\\target.txt" : "/elsewhere/target.txt"
    const directory = process.platform === "win32" ? "C:\\work\\tree" : "/work/tree"
    expect(mapped({ tool: "edit", rawInput: { filePath: absolute }, location: directory })).toEqual({
      kind: "assert",
      tool: "edit",
      checks: [
        { action: "external_directory", resources: [`${absolute.replaceAll("\\", "/").replace(/\/[^/]+$/, "")}/*`] },
        { action: "edit", resources: [absolute.replaceAll("\\", "/")] },
      ],
    })
  })

  test("a known action with no resource is refused, never downgraded", () => {
    const missing = mapped({ tool: "bash", rawInput: {} })
    expect(missing.kind).toBe("refuse")
    expect(mapped({ tool: "write_file", rawInput: { content: "x" } }).kind).toBe("refuse")
    expect(mapped({ tool: "process.start", rawInput: { cwd: "." } }).kind).toBe("refuse")
    expect(mapped({ tool: "web_fetch", rawInput: { url: "" } }).kind).toBe("refuse")
  })

  test("another session, an unannounced call and a consumed call are refused", () => {
    const announced = call("c1", "bash", { command: "ls" })
    const binding = { acpSessionId: "sess-1", calls: announced, location: CWD }
    expect(map({ request: request({ tool: "bash", rawInput: {}, sessionId: "sess-2" }), ...binding }).kind).toBe(
      "refuse",
    )
    expect(
      map({
        request: { sessionId: "sess-1", toolCall: { toolCallId: "other" }, options: [] },
        ...binding,
      }).kind,
    ).toBe("refuse")
    // A call an ask already consumed cannot be mapped again.
    announced.set("c1", { id: "c1", tool: "bash", rawInput: { command: "ls" }, consumed: true })
    expect(map({ request: request({ tool: "bash", rawInput: {} }), ...binding }).kind).toBe("refuse")
    announced.delete("c1")
    expect(map({ request: request({ tool: "bash", rawInput: {} }), ...binding }).kind).toBe("refuse")
  })

  test("an unannounced sub-agent ask maps the invocation Vibe carries on it", () => {
    // Vibe does not stream a sub-agent's tool calls, so the permission request is the
    // only place the invocation appears (`vibe/acp/agent.py:_answer_callback`).
    const sub: PermissionRequest = {
      sessionId: "sess-1",
      toolCall: {
        toolCallId: "sub-1",
        _meta: { tool_name: "read_file" },
        rawInput: { filePath: "src/a.ts" },
      },
      options: [{ optionId: "allow_once" }],
    }
    expect(map({ request: sub, acpSessionId: "sess-1", calls: new Map(), location: CWD })).toEqual({
      kind: "assert",
      tool: "read_file",
      checks: [{ action: "read", resources: ["src/a.ts"] }],
    })
  })

  test("a request whose tool name disagrees with the announcement is refused", () => {
    const announced = call("c1", "bash", { command: "ls" })
    const mismatched: PermissionRequest = {
      sessionId: "sess-1",
      toolCall: { toolCallId: "c1", _meta: { tool_name: "write_file" } },
      options: [],
    }
    expect(map({ request: mismatched, acpSessionId: "sess-1", calls: announced, location: CWD }).kind).toBe("refuse")
  })
})

describe("the resources an approval may save (§4.2)", () => {
  test("a resource with no rule wildcard is saved as itself", () => {
    expect(saveFor({ action: "shell", resources: ["npm test"] })).toEqual(["npm test"])
    expect(saveFor({ action: "edit", resources: ["src/a.ts"] })).toEqual(["src/a.ts"])
    expect(saveFor({ action: "vibe", resources: ["mcp__docs__search"] })).toEqual(["mcp__docs__search"])
  })

  test("a resource a rule wildcard could widen saves nothing", () => {
    // `*` and `?` are rule wildcards, so persisting either would grant more than
    // the prompt named.
    expect(saveFor({ action: "shell", resources: ["rm -rf build/*"] })).toBeUndefined()
    expect(saveFor({ action: "grep", resources: ["TODO?"] })).toBeUndefined()
  })

  test("an external-directory glob is saved as that glob", () => {
    // The ask declared this directory itself, so "always" means that directory.
    expect(saveFor({ action: "external_directory", resources: ["/elsewhere/*"] })).toEqual(["/elsewhere/*"])
  })
})

/**
 * What can still reach the relay while Vibe's own tools are off (§4.6): the two tools Vibe keeps,
 * and a request that carries its own call because nothing announced it.
 */
describe("what still reaches the relay", () => {
  test("an ask for a meta tool is relayed as the generic action", async () => {
    const h = harness(
      {
        turns: [
          [
            { call: { id: "m1", tool: "run_typescript", input: { code: "1" } } },
            { permission: { id: "m1" } },
            { text: "done" },
          ],
        ],
      },
      { hostTools: [] },
    )
    await h.ready()
    await driveTurn(h.sessions, { prompt: userPrompt("go") })
    expect(h.assertions.map((seen) => [seen.input.action, seen.input.resources])).toEqual([["vibe", ["run_typescript"]]])
    expect(answered(h, "m1")).toBe("allow_once")
    await h.dispose()
  })

  test("an unannounced ask for a native tool is put to OpenCode's rules, and a denial is a reject", async () => {
    const h = harness(
      { turns: [[{ permission: { id: "s1", tool: "bash", input: { command: "ls" } } }, { text: "done" }]] },
      { hostTools: [], assert: denying },
    )
    await h.ready()
    await driveTurn(h.sessions, { prompt: userPrompt("go") })
    expect(answered(h, "s1")).toBe("reject_once")
    await h.dispose()
  })
})

describe("the relay end to end", () => {
  // Nothing announced these calls, so each request carries its own (§4.1): the one shape in
  // which a native tool's ask is still put to OpenCode.
  const askPermission = { permission: { id: "c1", tool: "bash", input: { command: "npm test" } } }

  test("an allowed ask is answered allow_once, with the session's own binding", async () => {
    const h = harness({ turns: [[askPermission, { text: "done" }]] })
    const sent = await driveTurn(h.sessions, { prompt: userPrompt("run the tests"), agent: "build" })
    expect(sent.length).toBeGreaterThan(0)
    const assertion = h.assertions[0]!.input
    expect(assertion.sessionID).toBe("session-1")
    expect(assertion.agent).toBe("build")
    expect(assertion.action).toBe("shell")
    expect(assertion.resources).toEqual(["npm test"])
    expect(answered(h, "c1")).toBe("allow_once")
    await h.dispose()
  })

  test("an allowed ask offers its exact resource to \"always\"", async () => {
    const h = harness({ turns: [[askPermission, { text: "done" }]] })
    await driveTurn(h.sessions, { prompt: userPrompt("run the tests") })
    // What the host persists on "always" is the resource the prompt shows, and
    // the answer to Vibe is still a one-time grant.
    expect(h.assertions[0]!.input.save).toEqual(["npm test"])
    expect(answered(h, "c1")).toBe("allow_once")
    await h.dispose()
  })

  test("an ask whose resource a wildcard could widen offers no \"always\"", async () => {
    const h = harness({
      turns: [
        [
          { permission: { id: "c1", tool: "bash", input: { command: "rm -rf build/*" } } },
          { text: "done" },
        ],
      ],
    })
    await driveTurn(h.sessions, { prompt: userPrompt("clean up") })
    // Saving `rm -rf build/*` would allow `build/` plus anything the glob matches,
    // which is more than the prompt shows; the host's own unanalyzed shell requests
    // take the same position.
    expect(h.assertions[0]!.input.save).toBeUndefined()
    expect(answered(h, "c1")).toBe("allow_once")
    await h.dispose()
  })

  test("a deny rule answers the reject option", async () => {
    const h = harness({ turns: [[askPermission, { text: "done" }]] }, { assert: denying })
    await driveTurn(h.sessions, { prompt: userPrompt("run the tests") }).catch(() => undefined)
    expect(answered(h, "c1")).toBe("reject_once")
    await h.dispose()
  })

  test("a plain rejection answers the reject option and fences the step", async () => {
    const h = harness({ turns: [[askPermission, { afterMs: 5_000 }, { text: "done" }]] }, { assert: rejecting, cancelSettleMs: 300 })
    const result = await h.settle({ prompt: userPrompt("run the tests") })
    expect(answered(h, "c1")).toBe("reject_once")
    expect(h.events.some((entry) => entry.event === "turn.fenced")).toBe(true)
    // A decision the user just made is a normal stop for the host, not an unknown
    // finish reason it reports as a provider failure.
    expect(finish(result.parts)?.finishReason.raw).toBe("cancelled")
    expect(finish(result.parts)?.finishReason.unified).toBe("stop")
    await h.dispose()
  })

  test("an abort while asking removes the pending request", async () => {
    // An assertion that never answers is what a pending OpenCode prompt is.
    const seen: Parameters<typeof asking>[0] = []
    const h = harness({ turns: [[askPermission, { afterMs: 10_000 }, { text: "done" }]] }, {
      assert: asking(seen),
      cancelSettleMs: 300,
    })
    const abort = new AbortController()
    const turn = driveTurn(h.sessions, { prompt: userPrompt("run the tests"), signal: abort.signal }).catch(
      () => undefined,
    )
    // The ask is outstanding: the assertion was called and never returned.
    await waitFor(() => (seen.length > 0 ? true : undefined))
    abort.abort()
    await turn
    expect(answered(h, "c1")).toBe("cancelled")
    await h.dispose()
  })

  test("no grant option is ever selected", async () => {
    // Every request offers the Vibe grant options; the relay may not pick one.
    const h = harness(
      {
        turns: [
          [
            askPermission,
            { permission: { id: "c2", tool: "write_file", input: { filePath: "a.txt", content: "x" } } },
            { text: "done" },
          ],
        ],
      },
    )
    await driveTurn(h.sessions, { prompt: userPrompt("go") })
    const answers = h.entries("permission-answer")
    expect(answers).toHaveLength(2)
    for (const entry of answers) {
      const option = (entry.answer as { outcome: { optionId: string } }).outcome.optionId
      expect(option).toBe("allow_once")
      expect(option).not.toContain("always")
    }
    await h.dispose()
  })

  test("an outside-directory ask asserts the directory before the action", async () => {
    const h = harness(
      {
        turns: [
          [
            {
              permission: {
                id: "c1",
                scope: ["outside_directory"],
                tool: "read_file",
                input: { filePath: "/elsewhere/target.txt" },
              },
            },
            { text: "done" },
          ],
        ],
      },
    )
    await driveTurn(h.sessions, { prompt: userPrompt("read it") })
    expect(h.assertions.map((entry) => entry.input.action)).toEqual(["external_directory", "read"])
    expect(h.assertions[0]!.input.resources).toEqual(["/elsewhere/*"])
    expect(h.assertions[0]!.input.save).toEqual(["/elsewhere/*"])
    expect(h.assertions[1]!.input.action).toBe("read")
    await h.dispose()
  })

  test("an ask with no announced call is cancelled without an assertion", async () => {
    const h = harness({ turns: [[{ permission: { id: "ghost" } }, { text: "done" }]] })
    await driveTurn(h.sessions, { prompt: userPrompt("go") })
    expect(h.assertions).toHaveLength(0)
    expect(answered(h, "ghost")).toBe("cancelled")
    expect(h.events.some((entry) => entry.event === "permission.refused")).toBe(true)
    await h.dispose()
  })

  test("a second ask for one call is cancelled instead of asserted twice", async () => {
    const h = harness({
      turns: [
        [
          { call: { id: "c1", tool: "run_typescript", input: { code: "1" } } },
          // Two asks for the same announcement: one maps, the other cannot.
          { permissions: [{ id: "c1" }, { id: "c1" }] },
          { text: "done" },
        ],
      ],
    })
    await driveTurn(h.sessions, { prompt: userPrompt("run it") })
    expect(h.assertions).toHaveLength(1)
    const outcomes = h
      .entries("permission-answer")
      .map((entry) => (entry.answer as { outcome?: { outcome?: string; optionId?: string } }).outcome)
    expect(outcomes.filter((outcome) => outcome?.optionId === "allow_once")).toHaveLength(1)
    expect(outcomes.filter((outcome) => outcome?.outcome === "cancelled")).toHaveLength(1)
    await h.dispose()
  })
})

/** The option id the fake was answered with for one call. */
function answered(h: ReturnType<typeof harness>, id: string): string | undefined {
  const entry = h.entries("permission-answer").find((candidate) => candidate.id === id)
  if (!entry) return undefined
  const outcome = (entry.answer as { outcome?: { outcome?: string; optionId?: string } }).outcome
  return outcome?.optionId ?? outcome?.outcome
}
