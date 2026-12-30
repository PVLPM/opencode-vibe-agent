// The permission relay (ARCHITECTURE §4.1, §4.2; A11).
//
// Two layers: `map()` decides what one ask means for OpenCode, and the session
// layer runs the assertion and answers Vibe. Both are deterministic — the fake
// agent asks exactly what the script says, and the assertion is a fake Effect.

import { describe, expect, test } from "bun:test"
import { map, type AnnouncedCall } from "../src/acp/permission.ts"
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

function ask(id: string, extra: Partial<PermissionRequest["toolCall"]> = {}, sessionId = "sess-1"): PermissionRequest {
  return { sessionId, toolCall: { toolCallId: id, ...extra }, options: [{ optionId: "allow_once" }] }
}

/** One announced call, as the stream delivers it before the ask. */
function call(id: string, tool: string): Map<string, AnnouncedCall> {
  return new Map([[id, { id, tool, rawInput: {} }]])
}

describe("the §4.2 mapping", () => {
  const binding = () => ({ acpSessionId: "sess-1", calls: call("c1", "run_typescript") })

  test("a tool that is not bridged is the generic vibe action with its name", () => {
    expect(map({ request: ask("c1"), ...binding() })).toEqual({ kind: "assert", tool: "run_typescript" })
    // Unannounced, the request names the tool itself.
    const unannounced = ask("s1", { _meta: { tool_name: "search_tool_functions" } })
    expect(map({ request: unannounced, ...binding() })).toEqual({ kind: "assert", tool: "search_tool_functions" })
  })

  test("another session, an unknown call and a consumed call are refused", () => {
    expect(map({ request: ask("c1", {}, "sess-2"), ...binding() }).kind).toBe("refuse")
    expect(map({ request: ask("other"), ...binding() }).kind).toBe("refuse")
    const consumed = new Map([["c1", { id: "c1", tool: "run_typescript", rawInput: {}, consumed: true }]])
    expect(map({ request: ask("c1"), acpSessionId: "sess-1", calls: consumed }).kind).toBe("refuse")
  })

  test("a request whose tool name disagrees with the announcement is refused", () => {
    const mismatched = ask("c1", { _meta: { tool_name: "search_tool_functions" } })
    expect(map({ request: mismatched, ...binding() }).kind).toBe("refuse")
  })
})

/** What can still reach the relay while Vibe's own tools are off (§4.6): the tools Vibe keeps. */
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

  test.each(["bash", "read_file"])("an unannounced ask for %s is refused like an announced one", async (tool) => {
    const h = harness(
      { turns: [[{ permission: { id: "s1", tool, input: { command: "ls" } } }, { text: "must not be emitted" }]] },
      { hostTools: [] },
    )
    await h.ready()
    const settled = await h.settle({ prompt: userPrompt("go") })
    expect(String(settled.error)).toContain(`Vibe asked to run its own \`${tool}\``)
    expect(h.assertions).toEqual([])
    expect(answered(h, "s1")).toBe("reject_once")
    await h.dispose()
  })
})

describe("the relay end to end", () => {
  // Nothing announced these calls, so each request carries its own (§4.1).
  const askPermission = { permission: { id: "c1", tool: "run_typescript", input: { code: "1" } } }

  test("an allowed ask is answered allow_once, with the session's own binding", async () => {
    const h = harness({ turns: [[askPermission, { text: "done" }]] })
    const sent = await driveTurn(h.sessions, { prompt: userPrompt("run the tests"), agent: "build" })
    expect(sent.length).toBeGreaterThan(0)
    const assertion = h.assertions[0]!.input
    expect(assertion.sessionID).toBe("session-1")
    expect(assertion.agent).toBe("build")
    expect(assertion.action).toBe("vibe")
    expect(assertion.resources).toEqual(["run_typescript"])
    expect(answered(h, "c1")).toBe("allow_once")
    await h.dispose()
  })

  test("an allowed ask offers its exact resource to \"always\"", async () => {
    const h = harness({ turns: [[askPermission, { text: "done" }]] })
    await driveTurn(h.sessions, { prompt: userPrompt("run the tests") })
    // What the host persists on "always" is the resource the prompt shows, and
    // the answer to Vibe is still a one-time grant.
    expect(h.assertions[0]!.input.save).toEqual(["run_typescript"])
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
            { permission: { id: "c2", tool: "search_tool_functions", input: { query: "x" } } },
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
