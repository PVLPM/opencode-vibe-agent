// The `reply` limit (ARCHITECTURE §3.1): silence from Vibe during a turn ends the child
// and fails the turn without sending the prompt again. Any update or retry notice restarts
// the clock, an unanswered call, permission or question pauses it, a backgrounded command
// does not, and `reply: 0` schedules nothing.

import { describe, expect, test } from "bun:test"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { Effect } from "effect"
import type { FormBridge, FormOutcome } from "../src/acp/forms.ts"
import type { Assert } from "../src/acp/permission.ts"
import { BRIDGE_PREFIX, STORAGE_SESSION } from "../src/config.ts"
import { running } from "../src/runtime/process.ts"
import {
  conversation,
  finish,
  harness,
  notices,
  parts,
  settleTurn,
  text,
  toolCalls,
  userPrompt,
  waitFor,
  type Harness,
  type Settled,
} from "./lib/harness.ts"

const SESSION = "session-1"
const BRIDGED = `${BRIDGE_PREFIX}.subagent`
const SUBAGENT_INPUT = { agent: "general", description: "probe", prompt: "do the thing" }

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** The exact error a turn fails with once Vibe has sent nothing for `seconds`. */
const silent = (seconds: number) =>
  `vibe-agent: Vibe sent nothing for ${seconds} s, so it was stopped. ` +
  "Your message was not sent again: write a message to continue."

/** A continuation request carrying the result of the parked host call. */
function answered(toolCallId: string): LanguageModelV3Prompt {
  const call = {
    role: "assistant" as const,
    content: [{ type: "tool-call" as const, toolCallId, toolName: "subagent", input: SUBAGENT_INPUT }],
  }
  const result = {
    role: "tool" as const,
    content: [
      { type: "tool-result" as const, toolCallId, toolName: "subagent", output: { type: "text" as const, value: "ok" } },
    ],
  }
  return [...conversation("delegate this"), call, result]
}

/** A question form a test answers when it chooses. */
interface HeldQuestion {
  readonly forms: FormBridge
  readonly created: string[]
  answer(): void
}

function heldQuestion(): HeldQuestion {
  const created: string[] = []
  let reply: (outcome: FormOutcome) => void = () => {}
  const forms: FormBridge = {
    usable: () => true,
    create: async () => {
      const id = `q-${created.length + 1}`
      created.push(id)
      return { id }
    },
    wait: ({ signal }) =>
      new Promise((resolve) => {
        reply = resolve
        signal.addEventListener("abort", () => resolve({ status: "aborted" }), { once: true })
      }),
    cancel: async () => {},
  }
  return { forms, created, answer: () => reply({ status: "answered", answer: { q0: "A" } }) }
}

/** The failure a settled turn reported, as its message, if it failed. */
function failure(result: Settled): string | undefined {
  return result.error instanceof Error ? result.error.message : undefined
}

/** A silent turn's shared outcome: the exact error, one prompt, no child left. */
async function failedSilently(result: Settled, h: Harness): Promise<void> {
  expect(failure(result)).toBe(silent(1))
  expect(h.prompts()).toHaveLength(1)
  expect(await waitFor(() => (running() === 0 ? true : undefined))).toBe(true)
}

/** Waits past the limit and proves no silent-limit note came, with the prompt sent once. */
async function noLimitLater(h: Harness, ms: number): Promise<void> {
  await sleep(ms)
  expect(h.events.some((entry) => entry.event === "turn.silent")).toBe(false)
  expect(h.prompts()).toHaveLength(1)
}

/** The `subagent` arguments the delegated turn carries. */
interface SubagentInput {
  readonly agent: string
  readonly description: string
  readonly prompt: string
}

/** One step of a turn that calls the bridged `subagent` tool and waits for its result. */
interface DelegatedStep {
  readonly call?: { readonly id: string; readonly tool: string; readonly input: SubagentInput }
  readonly permission?: { readonly id: string }
  readonly mcpCall?: { readonly tool: string; readonly input: SubagentInput }
  readonly text?: string
  readonly afterMs?: number
}

/** A turn in which Vibe calls the bridged `subagent` tool and waits for its result. */
const delegated = (...tail: ReadonlyArray<DelegatedStep>): DelegatedStep[] => [
  { call: { id: "c1", tool: BRIDGED, input: SUBAGENT_INPUT } },
  { permission: { id: "c1" } },
  { mcpCall: { tool: "subagent", input: SUBAGENT_INPUT } },
  ...tail,
]

describe("the reply limit", () => {
  test("silence past the limit ends the child and fails the turn without sending the prompt again", async () => {
    const h = harness({ turns: [[{ afterMs: 5_000 }]], silent: true }, { timeouts: { reply: 1_000 } })
    try {
      const result = await h.settle({ prompt: userPrompt("go") })
      expect(failure(result)).toBe(silent(1))
      expect(h.prompts()).toHaveLength(1)
      expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(1)
      expect(h.events.filter((entry) => entry.event === "child.started")).toHaveLength(1)
      expect(await waitFor(() => (running() === 0 ? true : undefined))).toBe(true)
      // SAFETY: the only row under this key is the one the plugin wrote for this session.
      const row = h.storage.values.get(STORAGE_SESSION + SESSION) as
        | { readonly vibeSessionId?: string; readonly inflight?: unknown }
        | undefined
      expect(row?.vibeSessionId).toBeString()
      expect(row?.inflight).toBeDefined()
    } finally {
      await h.dispose()
    }
  }, 15_000)

  interface RestartStep {
    readonly text?: string
    readonly thought?: string
    readonly title?: string
    readonly usage?: { readonly promptTokens: number; readonly completionTokens: number }
    readonly retrying?: { readonly category: string; readonly detail: string }
  }
  const restarts: ReadonlyArray<readonly [string, (index: number) => RestartStep]> = [
    [
      "an update from Vibe",
      (index) =>
        [
          { text: "a" },
          { thought: "b" },
          { title: "c" },
          { usage: { promptTokens: 10, completionTokens: 2 } },
        ][index % 4]!,
    ],
    ["a retry notice", (index) => ({ retrying: { category: "rate_limit", detail: `wait ${index}` } })],
  ]
  test.each(restarts)("%s restarts the clock", async (_label, pick) => {
    const steps: unknown[] = []
    for (let index = 0; index < 8; index += 1) steps.push({ afterMs: 150 }, pick(index))
    steps.push({ text: "done" })
    const h = harness({ turns: [steps] }, { timeouts: { reply: 1_000 } })
    try {
      const result = await h.settle({ prompt: userPrompt("go") })
      expect(result.error).toBeUndefined()
      expect(text(result.parts)).toContain("done")
      expect(h.prompts()).toHaveLength(1)
    } finally {
      await h.dispose()
    }
  }, 15_000)

  test("an unanswered bridged call pauses the clock", async () => {
    const h = harness({ turns: [delegated({ text: "delegated" })] }, { timeouts: { reply: 800 } })
    try {
      const turn = h.driveLive({ prompt: userPrompt("delegate this") })
      const parked = await waitFor(() => {
        const id = h.events.find((entry) => entry.event === "park.injected")?.data?.toolCallId
        return id === undefined ? undefined : String(id)
      })
      let done = false
      void turn.done.then(() => {
        done = true
      })
      await sleep(1_500)
      expect(done).toBe(false)
      expect(h.events.some((entry) => entry.event === "turn.silent")).toBe(false)
      const next = await h.settle({ prompt: answered(parked) })
      await turn.done
      expect(next.error).toBeUndefined()
      expect(text(next.parts)).toContain("delegated")
      expect(h.prompts()).toHaveLength(1)
    } finally {
      await h.dispose()
    }
  }, 20_000)

  test("a pending permission pauses the clock", async () => {
    let allow = () => {}
    const gate = new Promise<void>((resolve) => {
      allow = resolve
    })
    const seen: unknown[] = []
    const assert: Assert = (input) =>
      Effect.promise(async () => {
        seen.push(input)
        await gate
      })
    const h = harness(
      { turns: [[{ permission: { id: "c1", tool: "run_typescript", input: { code: "1" } } }, { text: "done" }]] },
      { timeouts: { reply: 800 }, assert },
    )
    try {
      const turn = h.settle({ prompt: userPrompt("go") })
      let done = false
      void turn.then(() => {
        done = true
      })
      await waitFor(() => (seen.length > 0 ? true : undefined))
      await sleep(1_500)
      expect(done).toBe(false)
      allow()
      const result = await turn
      expect(result.error).toBeUndefined()
      expect(text(result.parts)).toBe("done")
      expect(h.prompts()).toHaveLength(1)
    } finally {
      await h.dispose()
    }
  }, 20_000)

  test("a pending question pauses the clock", async () => {
    const question = heldQuestion()
    const h = harness(
      { turns: [[{ elicitation: {} }, { text: "answered" }]] },
      { timeouts: { reply: 800 }, forms: question.forms },
    )
    try {
      const turn = h.settle({ prompt: userPrompt("ask me") })
      let done = false
      void turn.then(() => {
        done = true
      })
      await waitFor(() => question.created[0])
      await sleep(1_500)
      expect(done).toBe(false)
      question.answer()
      const result = await turn
      expect(result.error).toBeUndefined()
      expect(text(result.parts)).toBe("answered")
      expect(h.prompts()).toHaveLength(1)
    } finally {
      await h.dispose()
    }
  }, 20_000)

  test("a bridged call the bound left running does not pause the clock", async () => {
    const h = harness(
      { turns: [delegated({ afterMs: 2_000 })] },
      { timeouts: { reply: 1_000 }, backgroundAfterMs: 100 },
    )
    try {
      const result = await h.settle({ prompt: userPrompt("delegate this") })
      await failedSilently(result, h)
    } finally {
      await h.dispose()
    }
  }, 15_000)

  test("a command already moved to the background does not pause the clock", async () => {
    const shellTool = {
      type: "function" as const,
      name: "shell",
      description: "runs a command",
      inputSchema: {
        type: "object" as const,
        properties: { command: {}, timeout: {}, background: {} },
      },
    }
    const h = harness(
      {
        turns: [
          [
            { call: { id: "c1", tool: `${BRIDGE_PREFIX}.shell`, input: { command: "a" } } },
            { permission: { id: "c1" } },
            { mcpCall: { tool: "shell", input: { command: "a" } } },
            { afterMs: 2_000 },
          ],
        ],
      },
      {
        hostTools: [],
        timeouts: { reply: 1_000 },
        backgroundAfterMs: 30_000,
        toolEventWaitMs: 30_000,
      },
    )
    try {
      const turn = h.driveLive({ prompt: userPrompt("run it"), tools: [shellTool] })
      const call = await waitFor(() => toolCalls(turn.parts).find((part) => part.toolCallId.includes("-host-")))
      h.sessions.toolCalled({ sessionID: SESSION, toolCallId: call.toolCallId })
      h.sessions.toolSettled({
        sessionID: SESSION,
        toolCallId: call.toolCallId,
        content: [{ type: "text", text: "Command is running in the background (shell ID: sh_1)." }],
        metadata: { shellID: "sh_1", status: "running", truncated: false },
      })
      const result = await turn.done
      await failedSilently(result, h)
    } finally {
      await h.dispose()
    }
  }, 15_000)

  test("reply does not cover /compact", async () => {
    const h = harness(
      { turns: [[{ text: "a" }]], compact: { hold: true } },
      { timeouts: { reply: 300 }, cancelSettleMs: 200 },
    )
    try {
      const first = await h.settle({ prompt: userPrompt("one") })
      expect(first.error).toBeUndefined()
      const stop = new AbortController()
      const compacting = h.sessions.compact(
        SESSION,
        [{ role: "user", content: [{ type: "text", text: "one" }] }],
        stop.signal,
      )
      await waitFor(() => (h.prompts().includes("/compact") ? true : undefined))
      await sleep(700)
      expect(h.events.some((entry) => entry.event === "turn.silent")).toBe(false)
      stop.abort()
      expect(await compacting).toEqual({ reason: "interrupted" })
    } finally {
      await h.dispose()
    }
  }, 15_000)

  test.each([
    ["default", undefined],
    ["zero", 0],
  ] as const)("a %s reply limit never fires", async (_label, reply) => {
    const options = reply === undefined ? {} : { timeouts: { reply } }
    const h = harness({ turns: [[{ afterMs: 500 }, { text: "done" }]] }, options)
    try {
      const result = await h.settle({ prompt: userPrompt("go") })
      expect(result.error).toBeUndefined()
      expect(text(result.parts)).toBe("done")
      expect(h.events.some((entry) => entry.event === "turn.silent")).toBe(false)
    } finally {
      await h.dispose()
    }
  }, 15_000)

  test("Stop before the limit ends the turn as cancelled and the limit never fires later", async () => {
    const h = harness({ turns: [[{ afterMs: 5_000 }]] }, { timeouts: { reply: 400 } })
    try {
      const stop = new AbortController()
      const turn = settleTurn(h.sessions, { prompt: userPrompt("go"), signal: stop.signal })
      await waitFor(() => h.entries("recv").find((entry) => entry.method === "session/prompt"))
      stop.abort()
      const result = await turn
      expect(result.error).toBeUndefined()
      expect(finish(result.parts)?.finishReason.raw).toBe("cancelled")
      await noLimitLater(h, 700)
      expect(notices(h)).toEqual([])
    } finally {
      await h.dispose()
    }
  }, 15_000)

  test.each(["close", "dispose"] as const)("%s before the limit ends the turn and the limit never fires later", async (how) => {
    const h = harness({ turns: [[{ afterMs: 5_000 }]] }, { timeouts: { reply: 400 } })
    try {
      const turn = h.settle({ prompt: userPrompt("go") })
      await waitFor(() => h.entries("recv").find((entry) => entry.method === "session/prompt"))
      if (how === "close") await h.sessions.stop(SESSION, "deleted")
      else await h.sessions.dispose()
      const result = await turn
      expect(result.error).toBeUndefined()
      await noLimitLater(h, 700)
    } finally {
      await h.dispose()
    }
  }, 15_000)

  test.each(["Stop", "close"] as const)("%s at the moment the limit fires ends the turn once", async (how) => {
    const stop = new AbortController()
    let h: Harness
    h = harness(
      { turns: [[{ afterMs: 5_000 }]] },
      {
        timeouts: { reply: 1_000 },
        onNote: (event) => {
          if (event !== "turn.silent") return
          if (how === "Stop") stop.abort()
          else void h.sessions.stop(SESSION, "deleted")
        },
      },
    )
    try {
      const result = await settleTurn(h.sessions, { prompt: userPrompt("go"), signal: stop.signal })
      expect(parts(result.parts, "finish")).toHaveLength(1)
      await failedSilently(result, h)
    } finally {
      await h.dispose()
    }
  }, 15_000)

  test("a child that exits is not left with a limit that fires later", async () => {
    const h = harness({ turns: [[{ text: "a" }, { exit: 1 }]] }, { timeouts: { reply: 800 } })
    try {
      const result = await h.settle({ prompt: userPrompt("go") })
      expect(result.error).toBeInstanceOf(Error)
      expect(failure(result) ?? "").not.toContain("Vibe sent nothing")
      await noLimitLater(h, 1_000)
    } finally {
      await h.dispose()
    }
  }, 15_000)
})
