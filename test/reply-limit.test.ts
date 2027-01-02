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
import type { Clock } from "../src/timeouts.ts"
import {
  MemoryStorage,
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
  type HarnessOptions,
  type Settled,
} from "./lib/harness.ts"

const SESSION = "session-1"
const BRIDGED = `${BRIDGE_PREFIX}.subagent`
const SUBAGENT_INPUT = { agent: "general", description: "probe", prompt: "do the thing" }
const SHELL = {
  type: "function" as const,
  name: "shell",
  description: "runs a command",
  inputSchema: {
    type: "object" as const,
    properties: { command: {}, timeout: {}, background: {} },
  },
}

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

/** How a question form behaves: instant, held at creation, or refusing to be created. */
interface QuestionOptions {
  readonly instant?: boolean
  readonly waitCreate?: boolean
  readonly failCreate?: boolean
}

/** A question form a test controls, answering at once or when the test chooses. */
interface QuestionRig {
  readonly forms: FormBridge
  readonly created: string[]
  answer(): void
  openCreate(): void
}

function questionRig(o: QuestionOptions = {}): QuestionRig {
  const created: string[] = []
  let openCreate = () => {}
  const gate =
    o.waitCreate === true
      ? new Promise<void>((resolve) => {
          openCreate = resolve
        })
      : Promise.resolve()
  let reply: (outcome: FormOutcome) => void = () => {}
  const outcome: FormOutcome = { status: "answered", answer: { q0: "A" } }
  const forms: FormBridge = {
    usable: () => true,
    create: async () => {
      await gate
      if (o.failCreate === true) throw new Error("no form")
      const id = `q-${created.length + 1}`
      created.push(id)
      return { id }
    },
    wait: ({ signal }) =>
      o.instant === true
        ? Promise.resolve(outcome)
        : new Promise((resolve) => {
            reply = resolve
            signal.addEventListener("abort", () => resolve({ status: "aborted" }), { once: true })
          }),
    cancel: async () => {},
  }
  return { forms, created, answer: () => reply(outcome), openCreate: () => openCreate() }
}

/** A clock a case moves itself. */
interface TestClock {
  readonly clock: Clock
  /** Moves the time by `ms` and runs the scheduled tick. */
  advance(ms: number): void
}

function testClock(): TestClock {
  let now = 0
  let tick = () => {}
  return {
    clock: {
      now: () => now,
      every: (_ms, run) => {
        tick = run
        return () => {
          tick = () => {}
        }
      },
    },
    advance: (ms) => {
      now += ms
      tick()
    },
  }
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

/** Proves the prompt was sent once and none followed it. */
async function onlyOnePrompt(h: Harness): Promise<void> {
  await sleep(150)
  expect(h.entries("recv").filter((entry) => entry.method === "session/prompt")).toHaveLength(1)
}

/** Waits `ms` and proves the turn has not settled and the limit has not fired. */
async function stillWaiting(h: Harness, turn: Promise<Settled>, ms: number): Promise<void> {
  let done = false
  void turn.then(() => {
    done = true
  })
  await sleep(ms)
  expect(done).toBe(false)
  expect(h.events.some((entry) => entry.event === "turn.silent")).toBe(false)
}

/** Waits until the fake Vibe has received a prompt. */
async function promptSent(h: Harness): Promise<void> {
  await waitFor(() => (h.entries("recv").some((entry) => entry.method === "session/prompt") ? true : undefined))
}

/** Answers a held question and proves the turn finished with its answer. */
async function answerQuestion(rig: QuestionRig, turn: Promise<Settled>, h: Harness): Promise<void> {
  rig.answer()
  const result = await turn
  expect(result.error).toBeUndefined()
  expect(text(result.parts)).toBe("answered")
  expect(h.prompts()).toHaveLength(1)
}

interface StoredRow {
  readonly vibeSessionId?: string
  readonly inflight?: unknown
}

/** The row the plugin stored for this session. */
function storedRow(h: Harness): StoredRow | undefined {
  // SAFETY: the only row under this key is the one the plugin wrote for this session.
  return h.storage.values.get(STORAGE_SESSION + SESSION) as StoredRow | undefined
}

/** OpenCode's event that a host shell call now runs in the background. */
function movedToBackground(h: Harness, toolCallId: string, shellID: string): void {
  h.sessions.toolCalled({ sessionID: SESSION, toolCallId })
  h.sessions.toolSettled({
    sessionID: SESSION,
    toolCallId,
    content: [{ type: "text", text: `Command is running in the background (shell ID: ${shellID}).` }],
    metadata: { shellID, status: "running", truncated: false },
  })
}

/** The inbox item OpenCode admits when a background command ends. */
function commandCompleted(h: Harness, shellID: string): void {
  h.sessions.inboxEvent("session.inbox.enqueued", {
    sessionID: SESSION,
    inboxID: `msg_${shellID}`,
    item: {
      type: "synthetic",
      payload: {
        text: `<background-result kind="shell" id="${shellID}" state="completed" command="c">\ndone\n</background-result>`,
        metadata: { source: "shell", shellID, jobID: shellID, state: "completed" },
      },
    },
  })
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
      await failedSilently(result, h)
      expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(1)
      expect(h.events.filter((entry) => entry.event === "child.started")).toHaveLength(1)
      const row = storedRow(h)
      expect(row?.vibeSessionId).toBeString()
      expect(row?.inflight).toBeDefined()
      await onlyOnePrompt(h)
    } finally {
      await h.dispose()
    }
  }, 15_000)

  test("output before the silence settles without the inflight marker", async () => {
    const h = harness({ turns: [[{ text: "partial" }, { afterMs: 5_000 }]] }, { timeouts: { reply: 1_000 } })
    try {
      const result = await h.settle({ prompt: userPrompt("go") })
      await failedSilently(result, h)
      const row = storedRow(h)
      expect(row?.vibeSessionId).toBeString()
      expect(row?.inflight).toBeUndefined()
      await onlyOnePrompt(h)
    } finally {
      await h.dispose()
    }
  }, 15_000)

  interface RestartStep {
    readonly afterMs?: number
    readonly text?: string
    readonly thought?: string
    readonly title?: string
    readonly usage?: { readonly promptTokens: number; readonly completionTokens: number }
    readonly retrying?: { readonly category: string; readonly detail: string }
    readonly permission?: { readonly id: string; readonly tool: string; readonly input: { readonly code: string } }
    readonly elicitation?: { readonly message?: string }
    readonly mcpCall?: { readonly tool: string; readonly input: Readonly<Record<string, never>> }
  }
  interface RestartCase {
    readonly forms?: FormBridge
    readonly step: (index: number) => RestartStep
  }
  const restarts: ReadonlyArray<readonly [string, RestartCase]> = [
    [
      "an update from Vibe",
      {
        step: (index) =>
          [
            { text: "a" },
            { thought: "b" },
            { title: "c" },
            { usage: { promptTokens: 10, completionTokens: 2 } },
          ][index % 4]!,
      },
    ],
    ["a retry notice", { step: (index) => ({ retrying: { category: "rate_limit", detail: `wait ${index}` } }) }],
    [
      "a permission request",
      { step: (index) => ({ permission: { id: `p${index}`, tool: "run_typescript", input: { code: "1" } } }) },
    ],
    ["a question", { forms: questionRig({ instant: true }).forms, step: () => ({ elicitation: {} }) }],
  ]
  test.each(restarts)("%s restarts the clock", async (_label, entry) => {
    const steps: RestartStep[] = []
    // Two seconds of signs of life, each inside the 0.8 s limit: past two full limits.
    for (let index = 0; index < 8; index += 1) steps.push({ afterMs: 250 }, entry.step(index))
    steps.push({ text: "done" })
    const h = harness(
      { turns: [steps] },
      {
        timeouts: { reply: 800 },
        ...(entry.forms === undefined ? undefined : { forms: entry.forms }),
      },
    )
    try {
      const result = await h.settle({ prompt: userPrompt("go") })
      expect(result.error).toBeUndefined()
      expect(text(result.parts)).toContain("done")
      expect(h.prompts()).toHaveLength(1)
    } finally {
      await h.dispose()
    }
  }, 15_000)

  test("a bridged call from Vibe restarts the clock", async () => {
    const rounds = 8
    const steps: RestartStep[] = []
    for (let index = 0; index < rounds; index += 1) {
      // A `parallel` call with no list reaches the plugin and is refused at once, so each
      // round is a bridged call from Vibe that neither parks nor waits.
      steps.push({ afterMs: 250 }, { mcpCall: { tool: "parallel", input: {} } })
    }
    steps.push({ text: "done" })
    const h = harness({ turns: [[{ text: "prime" }], steps] }, { timeouts: { reply: 800 } })
    try {
      expect((await h.settle({ prompt: userPrompt("prime") })).error).toBeUndefined()
      await waitFor(() => (h.entries("mcp-tools").length > 0 ? true : undefined))
      const result = await h.settle({ prompt: conversation("prime", "go") })
      expect(result.error).toBeUndefined()
      expect(text(result.parts)).toContain("done")
      expect(h.entries("mcp-result")).toHaveLength(rounds)
    } finally {
      await h.dispose()
    }
  }, 20_000)

  test("an unanswered bridged call pauses the clock", async () => {
    const h = harness({ turns: [delegated({ text: "delegated" })] }, { timeouts: { reply: 800 } })
    try {
      const turn = h.driveLive({ prompt: userPrompt("delegate this") })
      const parked = await waitFor(() => {
        const id = h.events.find((entry) => entry.event === "park.injected")?.data?.toolCallId
        return id === undefined ? undefined : String(id)
      })
      await stillWaiting(h, turn.done, 1_800)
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
      await sleep(1_800)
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
    const question = questionRig()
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
      await sleep(1_800)
      expect(done).toBe(false)
      await answerQuestion(question, turn, h)
    } finally {
      await h.dispose()
    }
  }, 20_000)

  test("a question holds the clock before its form exists", async () => {
    const waiting = questionRig({ waitCreate: true })
    const h = harness(
      { turns: [[{ elicitation: {} }, { text: "answered" }]] },
      { timeouts: { reply: 800 }, forms: waiting.forms },
    )
    try {
      const turn = h.settle({ prompt: userPrompt("ask me") })
      let done = false
      void turn.then(() => {
        done = true
      })
      await promptSent(h)
      await sleep(1_800)
      expect(done).toBe(false)
      waiting.openCreate()
      await waitFor(() => waiting.created[0])
      await answerQuestion(waiting, turn, h)
    } finally {
      await h.dispose()
    }
  }, 20_000)

  test("a question whose form cannot be created lets the clock run again", async () => {
    const failed = questionRig({ failCreate: true })
    const h = harness(
      { turns: [[{ elicitation: {} }, { afterMs: 3_000 }]] },
      { timeouts: { reply: 1_000 }, forms: failed.forms },
    )
    try {
      const result = await h.settle({ prompt: userPrompt("ask me") })
      await failedSilently(result, h)
    } finally {
      await h.dispose()
    }
  }, 15_000)

  test("a bridged call the bound left running does not pause the clock", async () => {
    const h = harness(
      { turns: [delegated({ afterMs: 5_000 })] },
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
    const h = harness(
      {
        turns: [
          [
            { call: { id: "c1", tool: `${BRIDGE_PREFIX}.shell`, input: { command: "a" } } },
            { permission: { id: "c1" } },
            { mcpCall: { tool: "shell", input: { command: "a" } } },
            { afterMs: 5_000 },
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
      const turn = h.driveLive({ prompt: userPrompt("run it"), tools: [SHELL] })
      const call = await waitFor(() => toolCalls(turn.parts).find((part) => part.toolCallId.includes("-host-")))
      movedToBackground(h, call.toolCallId, "sh_1")
      const result = await turn.done
      await failedSilently(result, h)
    } finally {
      await h.dispose()
    }
  }, 15_000)

  test("a list of two background commands keeps the clock paused until Vibe is answered", async () => {
    const calls = [
      { tool: "shell", input: { command: "a" } },
      { tool: "shell", input: { command: "b" } },
    ]
    const h = harness(
      {
        turns: [
          [
            { call: { id: "list", tool: `${BRIDGE_PREFIX}.parallel`, input: { calls } } },
            { permission: { id: "list" } },
            { mcpCall: { tool: "parallel", input: { calls } } },
          ],
        ],
      },
      {
        hostTools: [],
        timeouts: { reply: 800 },
        backgroundAfterMs: 30_000,
        parallelGraceMs: 30_000,
        toolEventWaitMs: 30_000,
      },
    )
    try {
      const turn = h.driveLive({ prompt: userPrompt("run both"), tools: [SHELL] })
      const hostCalls = await waitFor(() =>
        toolCalls(turn.parts).filter((part) => part.toolCallId.includes("-host-")).length === 2
          ? toolCalls(turn.parts).filter((part) => part.toolCallId.includes("-host-"))
          : undefined,
      )
      movedToBackground(h, hostCalls[0]!.toolCallId, "sh_A")
      movedToBackground(h, hostCalls[1]!.toolCallId, "sh_B")
      await stillWaiting(h, turn.done, 1_800)
      commandCompleted(h, "sh_A")
      commandCompleted(h, "sh_B")
      const result = await turn.done
      expect(result.error).toBeUndefined()
      expect(h.prompts()).toHaveLength(1)
      expect(h.entries("mcp-result")).toHaveLength(1)
    } finally {
      await h.dispose()
    }
  }, 20_000)

  test("a steer does not disarm the limit, and the next message works", async () => {
    const h = harness(
      { turns: [[{ text: "working" }, { afterMs: 3_000 }], [{ text: "done" }]], onCancel: "hang" },
      { timeouts: { reply: 1_000 } },
    )
    try {
      const turn = h.settle({ prompt: userPrompt("go") })
      await promptSent(h)
      h.sessions.inboxEvent("session.inbox.enqueued", {
        sessionID: SESSION,
        inboxID: "in_1",
        item: { type: "user", delivery: "steer", payload: {} },
      })
      await waitFor(() => h.entries("cancel")[0])
      await waitFor(() => (h.events.some((entry) => entry.event === "turn.silent") ? true : undefined), 4_000)
      const first = await turn
      expect(failure(first)).toBe(silent(1))
      expect(await waitFor(() => (running() === 0 ? true : undefined))).toBe(true)
      const second = await h.settle({ prompt: conversation("go", "and this") })
      expect(second.error).toBeUndefined()
      expect(text(second.parts)).toContain("done")
    } finally {
      await h.dispose()
    }
  }, 20_000)

  // The jump, and the seconds of silence still missing after it: a tick after sleep counts as two
  // of the five, and a clock set back counts as none and takes none away.
  test.each([
    ["an hour asleep", 3_600_000, 3],
    ["a clock set back an hour", -3_600_000, 5],
  ] as const)("%s does not trip the limit, and the silence after it does", async (_label, jump, missing) => {
    const clock = testClock()
    const h = harness(
      { turns: [[{ afterMs: 30_000 }]], silent: true },
      { timeouts: { reply: 5_000 }, clock: clock.clock },
    )
    try {
      const turn = h.settle({ prompt: userPrompt("go") })
      await promptSent(h)
      let done = false
      void turn.then(() => {
        done = true
      })
      clock.advance(jump)
      expect(done).toBe(false)
      expect(h.events.some((entry) => entry.event === "turn.silent")).toBe(false)
      for (let second = 1; second < missing; second += 1) clock.advance(1_000)
      expect(h.events.some((entry) => entry.event === "turn.silent")).toBe(false)
      clock.advance(1_000)
      await waitFor(() => (h.events.some((entry) => entry.event === "turn.silent") ? true : undefined), 1_000)
      const result = await turn
      expect(failure(result)).toBe(silent(5))
      expect(await waitFor(() => (running() === 0 ? true : undefined))).toBe(true)
      expect(h.prompts()).toHaveLength(1)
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

  /** One scripted step of the crash helper's turns: the fields its cases use. */
  interface CrashStep {
    readonly text?: string
    readonly exit?: number
    readonly afterMs?: number
  }
  interface CrashScript {
    readonly staleTurn: { readonly refusals: number | "always" }
    readonly silent?: boolean
    readonly turns: ReadonlyArray<ReadonlyArray<CrashStep>>
  }

  /** A session whose first turn crashed mid-turn, leaving Vibe reporting it as still running. */
  async function crashed(script: CrashScript, options: HarnessOptions = {}) {
    const h = harness(script, { storage: new MemoryStorage(), ...options })
    const first = await h.settle({ prompt: userPrompt("one") })
    expect(first.error).toBeDefined()
    await waitFor(() => (h.events.some((event) => event.event === "child.exited") ? true : undefined))
    return h
  }

  test("stale-turn recovery longer than the limit succeeds, each refusal restarting the clock", async () => {
    const h = await crashed(
      { staleTurn: { refusals: 2 }, turns: [[{ text: "a" }, { exit: 1 }], [{ text: "b" }]] },
      { timeouts: { reply: 500 } },
    )
    try {
      const second = await h.settle({ prompt: conversation("one", "two") })
      expect(second.error).toBeUndefined()
      expect(text(second.parts)).toBe("b")
      expect(h.events.some((entry) => entry.event === "turn.silent")).toBe(false)
      const retries = h.events.filter((entry) => entry.event === "turn.orphan_retry")
      expect(retries.map((entry) => entry.data?.attempt)).toEqual([1, 2, 3])
      expect(h.entries("stale-refused")).toHaveLength(3)
      // The message crossed the wire four times and was taken, and journalled, once.
      expect(h.prompts()).toHaveLength(5)
      expect(h.prompts().slice(1).every((prompt) => prompt === h.prompts()[1])).toBe(true)
      const journalled = h.entries("journal").filter((entry) => String(entry.text).includes("two"))
      expect(journalled).toHaveLength(1)
    } finally {
      await h.dispose()
    }
  }, 20_000)

  test("a refusal followed by silence on the resend ends the turn at the limit", async () => {
    const h = await crashed(
      { staleTurn: { refusals: 3 }, silent: true, turns: [[{ text: "a" }, { exit: 1 }], [{ afterMs: 30_000 }]] },
      { timeouts: { reply: 1_000 } },
    )
    try {
      const turn = h.settle({ prompt: conversation("one", "two") })
      let done = false
      void turn.then(() => {
        done = true
      })
      // The accepted resend is the one that hangs; the limit counts from it, not from the
      // prompt that left before the recovery.
      await waitFor(() => (h.prompts().length === 6 ? true : undefined), 5_000)
      await sleep(600)
      expect(done).toBe(false)
      const second = await turn
      expect(failure(second)).toBe(silent(1))
      expect(h.entries("stale-refused")).toHaveLength(4)
      expect(h.events.filter((event) => event.event === "turn.orphan_retry").map((event) => event.data?.attempt)).toEqual([
        1, 2, 3, 4,
      ])
      expect(h.prompts()).toHaveLength(6)
      expect(await waitFor(() => (running() === 0 ? true : undefined))).toBe(true)
      await sleep(150)
      expect(h.prompts()).toHaveLength(6)
    } finally {
      await h.dispose()
    }
  }, 20_000)
})
