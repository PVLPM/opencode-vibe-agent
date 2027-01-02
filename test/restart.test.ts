// One restart per message (ARCHITECTURE §3.1): a start, load, settings or compact step past its
// limit ends the child and the message is prepared once more; a second limit fails it. Every case
// counts the children started and the prompts sent.
//
// Every hang is unconditional. A limit is short only for a request that is hung, and long enough
// for the child to have booted; every other request has no limit or plenty of room.

import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { STORAGE_SESSION } from "../src/config.ts"
import { followUp, transcript } from "../src/model/prompt.ts"
import { running } from "../src/runtime/process.ts"
import { StepTimeout, type StepKey } from "../src/timeouts.ts"
import {
  MemoryStorage,
  conversation,
  finish,
  harness,
  notices,
  settleTurn,
  text,
  toolCalls,
  userPrompt,
  waitFor,
  withoutNote,
  type Harness,
  type HarnessOptions,
} from "./lib/harness.ts"

const WINDOWS = process.platform === "win32"

const ROOM = 60_000
/** For a hung request on a child that is still booting. */
const BOOT = 3_000
/** For a hung request on a child that has already answered another one. */
const TIGHT = 500

const SESSION = "session-1"
const TURNS = [[{ text: "one" }], [{ text: "two" }], [{ text: "three" }]]

/** Limits for the requests of each step in the order they are asked, the last one repeating. */
function limits(steps: Partial<Record<StepKey, readonly number[]>> = {}) {
  let queues = new Map<string, number[]>()
  const set = (next: Partial<Record<StepKey, readonly number[]>>) => {
    queues = new Map(Object.entries(next).map(([step, list]) => [step, [...list]]))
  }
  set(steps)
  const limit = (key: string) => {
    const queue = queues.get(key)
    return queue !== undefined && queue.length > 1 ? queue.shift() : queue?.[0]
  }
  return Object.assign(limit, { set })
}

/** Every `vibe-acp` this registry spawned, counted as it spawns rather than once it has booted. */
const children = (h: Harness) =>
  h.events.filter((entry) => entry.event === "child.started" || entry.event === "child.warmed").length

const requests = (h: Harness, method: string) => h.entries("recv").filter((entry) => entry.method === method)

// SAFETY: the only row under this key is the one this plugin wrote for the session.
const row = (h: Harness, sessionID = SESSION) =>
  structuredClone(h.storage.values.get(`session/${sessionID}`)) as
    | { vibeSessionId?: string; seen?: { count?: number }; messages?: number; inflight?: unknown }
    | undefined

/** The Vibe session id the fake hands out first. */
const FIRST = "sess-1"

/**
 * A stored row whose last prompt reached Vibe and was never recorded: the marker names the
 * second message, and the replay holds both messages that Vibe accepted.
 */
function stranded(storage: MemoryStorage): void {
  const users = transcript(conversation("one", "two")).users
  const seen = (count: number) => ({
    count,
    hash: createHash("sha256").update(JSON.stringify(users.slice(0, count))).digest("hex"),
  })
  storage.values.set(STORAGE_SESSION + SESSION, {
    vibeSessionId: FIRST,
    seen: seen(1),
    messages: 1,
    inflight: { ...seen(2), messages: 1 },
  })
}

/** The two user messages a load replays for the marker `stranded` plants. */
function replayed() {
  const second = transcript(conversation("one", "two")).users.slice(1, 2)
  const seed = transcript(conversation("one")).seed
  return [
    { accept: seed, messageId: "u1" },
    { accept: followUp(second), messageId: "u2" },
  ]
}

const failure = (result: { error?: unknown }) => (result.error instanceof Error ? result.error.message : undefined)

interface Rescript {
  hang?: readonly string[]
  hangOnce?: readonly string[]
  load?: { error: string }
}

/** What the next child of this harness reads. */
function rescript(h: Harness, script: Rescript): void {
  writeFileSync(join(h.dir, "script.json"), JSON.stringify({ turns: TURNS, ...script }), "utf8")
}

const none = () => waitFor(() => (running() === 0 ? true : undefined))

const message = (words: string, seconds: number, step: StepKey) =>
  `vibe-agent: ${words} took longer than ${seconds} s, twice, so your message was not sent. ` +
  `It goes to Vibe together with your next message: write "continue" to go on, or change "timeouts.${step}" in ` +
  "vibe-agent.json."

/** One delivered turn, whose child is then ended so the next message has to load the session. */
async function saved(options: HarnessOptions = {}): Promise<Harness> {
  const h = harness({ turns: TURNS }, options)
  expect((await h.settle({ prompt: userPrompt("one") })).error).toBeUndefined()
  expect(await h.sessions.reconnect(SESSION)).toBe("ready")
  await none()
  return h
}

describe("a step that reaches its limit once", () => {
  test.each([
    ["initialize", { start: [BOOT, ROOM] }],
    ["session/new", { start: [ROOM, TIGHT, ROOM] }],
    ["session/set_config_option", { settings: [TIGHT, ROOM] }],
  ] as const)("restarts after %s and sends the message once", async (method, steps) => {
    const h = harness({ hangOnce: [method], turns: TURNS }, { limit: limits(steps) })
    const result = await h.settle({ prompt: userPrompt("one") })
    expect(result.error).toBeUndefined()
    expect(text(result.parts)).toBe("one")
    expect(children(h)).toBe(2)
    expect(h.prompts()).toHaveLength(1)
    // A session the first child made was never prompted, so the second makes its own.
    expect(requests(h, "session/load")).toHaveLength(0)
    expect(row(h)?.vibeSessionId).toBe(String(requests(h, "session/new").at(-1)?.sessionId))
    await h.dispose()
  }, 30_000)

  /**
   * A saved session's next message, with the request `method` hung in its first child only:
   * the message goes through, on the third child, as the second prompt.
   */
  async function resumed(
    method: string,
    steps: Partial<Record<StepKey, readonly number[]>>,
    prompt = conversation("one", "two"),
  ) {
    const limit = limits()
    const h = await saved({ limit })
    const id = row(h)!.vibeSessionId!
    limit.set(steps)
    rescript(h, { hangOnce: [method] })
    expect((await h.settle({ prompt })).error).toBeUndefined()
    expect(children(h)).toBe(3)
    expect(h.prompts()).toHaveLength(2)
    return { h, id }
  }

  test("restarts after session/load and reopens the same session", async () => {
    const { h, id } = await resumed("session/load", { load: [TIGHT, ROOM] })
    expect(requests(h, "session/new")).toHaveLength(1)
    expect(row(h)?.vibeSessionId).toBe(id)
    await h.dispose()
  }, 30_000)

  test.each([
    ["session/set_config_option", { settings: [TIGHT, ROOM] }],
    ["session/load", { load: [TIGHT, ROOM] }],
  ] as const)("settles a stranded marker after %s hangs once", async (method, steps) => {
    const storage = new MemoryStorage()
    stranded(storage)
    const h = harness(
      { hangOnce: [method], load: { replay: replayed() }, turns: [[{ text: "third" }]] },
      { storage, limit: limits(steps) },
    )
    const result = await h.settle({ prompt: conversation("one", "two", "three") })
    expect(result.error).toBeUndefined()
    expect(text(result.parts)).toBe("third")
    expect(children(h)).toBe(2)
    expect(h.prompts()).toHaveLength(1)
    expect(withoutNote(h.prompts()[0])).toBe("<user>\nthree\n</user>")
    expect(row(h)).toMatchObject({ vibeSessionId: FIRST, seen: { count: 3 }, messages: 3 })
    expect(row(h)?.inflight).toBeUndefined()
    await h.dispose()
  }, 30_000)

  test("runs a lineage restart once, and the second attempt sends its seed", async () => {
    const { h } = await resumed("session/set_config_option", { settings: [TIGHT, ROOM] }, userPrompt("another"))
    expect(h.events.filter((entry) => entry.event === "session.restarted")).toHaveLength(1)
    expect(h.prompts().at(-1)).toContain("<user>\nanother\n</user>\n</opencode-transcript>")
    expect(requests(h, "session/load")).toHaveLength(0)
    await h.dispose()
  }, 30_000)
})

describe("a second limit fails the message", () => {
  test.each([
    ["initialize", { start: [BOOT] }, message("starting Vibe", 3, "start")],
    ["session/new", { start: [ROOM, TIGHT, ROOM, TIGHT] }, message("starting Vibe", 0.5, "start")],
    ["session/set_config_option", { settings: [TIGHT] }, message("changing a setting", 0.5, "settings")],
  ] as const)("%s hung in both children", async (method, steps, expected) => {
    const h = harness({ hang: [method], turns: TURNS }, { limit: limits(steps) })
    const result = await h.settle({ prompt: userPrompt("one") })
    expect(result.error).toBeInstanceOf(StepTimeout)
    expect(failure(result)).toBe(expected)
    expect(children(h)).toBe(2)
    expect(h.prompts()).toHaveLength(0)
    expect(row(h)).toBeUndefined()
    await none()
    await h.dispose()
  }, 30_000)

  test("each conversation has its own restart when two time out at once", async () => {
    const h = harness({ hang: ["session/set_config_option"], turns: TURNS }, { limit: limits({ settings: [TIGHT] }) })
    const results = await Promise.all(
      [SESSION, "session-2"].map((sessionID) => h.settle({ sessionID, prompt: userPrompt("one") })),
    )
    for (const result of results) {
      expect(failure(result)).toBe(message("changing a setting", 0.5, "settings"))
    }
    expect(children(h)).toBe(4)
    expect(h.prompts()).toHaveLength(0)
    await none()
    await h.dispose()
  }, 30_000)

  test("two different steps share the one restart", async () => {
    const h = harness(
      { hangOnce: ["initialize"], hang: ["session/set_config_option"], turns: TURNS },
      { limit: limits({ start: [BOOT, ROOM], settings: [TIGHT] }) },
    )
    const result = await h.settle({ prompt: userPrompt("one") })
    expect(failure(result)).toBe(
      "vibe-agent: changing a setting took longer than 0.5 s, after starting Vibe took longer than 3 s, so your " +
        'message was not sent. It goes to Vibe together with your next message: write "continue" to go on, or ' +
        'change "timeouts.settings" in vibe-agent.json.',
    )
    expect(children(h)).toBe(2)
    expect(h.prompts()).toHaveLength(0)
    await h.dispose()
  }, 30_000)

  test("a later message a second limit failed is sent with the next one, once", async () => {
    const limit = limits()
    const h = await saved({ limit })
    try {
      limit.set({ load: [TIGHT] })
      rescript(h, { hang: ["session/load"] })
      const failed = await h.settle({ prompt: conversation("one", "two") })
      expect(failure(failed)).toBe(message("loading the saved session", 0.5, "load"))
      limit.set({})
      rescript(h, {})
      const next = await h.settle({ prompt: conversation("one", "two", "three") })
      expect(next.error).toBeUndefined()
      expect(h.prompts()).toHaveLength(2)
      expect(withoutNote(h.prompts()[1])).toBe("<user>\ntwo\n</user>\n<user>\nthree\n</user>")
    } finally {
      await h.dispose()
    }
  }, 30_000)

  test("the first message a second limit failed is sent with the next one, once", async () => {
    const h = harness({ hang: ["initialize"], turns: TURNS }, { limit: limits({ start: [BOOT] }) })
    try {
      const failed = await h.settle({ prompt: userPrompt("one") })
      expect(failure(failed)).toBe(message("starting Vibe", 3, "start"))
      expect(h.prompts()).toHaveLength(0)
      rescript(h, {})
      const next = await h.settle({ prompt: conversation("one", "two") })
      expect(next.error).toBeUndefined()
      expect(h.prompts()).toHaveLength(1)
      expect(withoutNote(h.prompts()[0])).toBe(
        "<opencode-transcript>\n<user>\none\n</user>\n<user>\ntwo\n</user>\n</opencode-transcript>",
      )
    } finally {
      await h.dispose()
    }
  }, 30_000)
})

describe("a load that reaches its limit keeps the saved session", () => {
  /** Ends the first turn's child the way each case names, with the next load hung. */
  const endings = {
    "idle retirement": async () => {
      const limit = limits({ load: [TIGHT] })
      const h = harness({ turns: TURNS }, { idleTimeoutMs: 200, limit })
      expect((await h.settle({ prompt: userPrompt("one") })).error).toBeUndefined()
      await none()
      return { h, limit }
    },
    "a lost bridge": async () => {
      const input = { agent: "general", prompt: "probe" }
      const first = [{ mcpCall: { tool: "subagent", input } }, { mcpKill: true }, { text: "one" }]
      const limit = limits({ load: [TIGHT] })
      const h = harness({ turns: [first, ...TURNS.slice(1)] }, { limit })
      await h.ready()
      const turn = h.driveLive({ prompt: userPrompt("one") })
      const { toolCallId } = await waitFor(() => toolCalls(turn.parts)[0])
      // The call's result lets the turn run on to where its bridge ends.
      const answered = await h.settle({
        prompt: [
          ...userPrompt("one"),
          { role: "assistant", content: [{ type: "tool-call", toolCallId, toolName: "subagent", input }] },
          {
            role: "tool",
            content: [{ type: "tool-result", toolCallId, toolName: "subagent", output: { type: "text", value: "done" } }],
          },
        ],
      })
      expect(answered.error).toBeUndefined()
      await turn.done
      await waitFor(() => h.events.find((entry) => entry.event === "bridge.lost"))
      return { h, limit }
    },
    "/vibe-reconnect": async () => {
      const limit = limits({ load: [TIGHT] })
      return { h: await saved({ limit }), limit }
    },
  }

  // SAFETY: the keys of the literal above are exactly its endings.
  test.each(Object.keys(endings) as Array<keyof typeof endings>)("after %s", async (ending) => {
    const { h, limit } = await endings[ending]()
    const before = row(h)
    rescript(h, { hang: ["session/load"] })
    const result = await h.settle({ prompt: conversation("one", "two") })
    expect(failure(result)).toBe(message("loading the saved session", 0.5, "load"))
    expect(children(h)).toBe(3)
    expect(h.prompts()).toHaveLength(1)
    expect(requests(h, "session/new")).toHaveLength(1)
    expect(row(h)).toEqual(before!)

    // The plugin ended the child that served this session, and two timeouts do not change that:
    // a load Vibe now refuses still recovers on a seed.
    limit.set({})
    rescript(h, { load: { error: "boom" } })
    expect((await h.settle({ prompt: conversation("one", "two") })).error).toBeUndefined()
    expect(h.prompts()).toHaveLength(2)
    expect(requests(h, "session/new")).toHaveLength(2)
    await h.dispose()
  }, 30_000)

  test("and a load refused on the second attempt is seeded, as it would have been on the first", async () => {
    const h = await saved({ limit: limits({ load: [TIGHT, ROOM] }) })
    const id = row(h)?.vibeSessionId
    rescript(h, { hangOnce: ["session/load"], load: { error: "boom" } })
    const result = await h.settle({ prompt: conversation("one", "two") })
    expect(result.error).toBeUndefined()
    // The first turn's, the hung one, the refused one and the seed's.
    expect(children(h)).toBe(4)
    expect(h.prompts()).toHaveLength(2)
    expect(h.prompts().at(-1)).toContain("<opencode-transcript>")
    expect(requests(h, "session/new")).toHaveLength(2)
    expect(row(h)?.vibeSessionId).not.toBe(id!)
    expect(notices(h).filter((entry) => entry.level === "warning")).toHaveLength(1)
    await h.dispose()
  }, 30_000)
})

describe("nothing is restarted once the turn is over", () => {
  test.each(["Stop", "a closed conversation", "plugin shutdown"])("%s between the kill and the restart", async (how) => {
    const stop = new AbortController()
    let after: Promise<unknown> | undefined
    const h: Harness = harness(
      { hang: ["session/set_config_option"], turns: TURNS },
      {
        limit: limits({ settings: [TIGHT] }),
        onNote: (event) => {
          if (event !== "step.restart") return
          if (how === "Stop") stop.abort()
          else if (how === "a closed conversation") after = h.sessions.stop(SESSION, "deleted")
          else after = h.sessions.dispose()
        },
      },
    )
    const result = await settleTurn(h.sessions, { prompt: userPrompt("one"), directory: h.cwd, signal: stop.signal })
    await after
    expect(children(h)).toBe(1)
    expect(h.prompts()).toHaveLength(0)
    expect(result.error).toBeUndefined()
    expect(finish(result.parts)?.finishReason.raw).toBe("cancelled")
    await none()
    await h.dispose()
  }, 30_000)
})

// Windows only: the fake job is what cannot confirm the exit, and a POSIX stop asks no job.
describe.skipIf(!WINDOWS)("the containment rule holds for the restart", () => {
  test.each(["a spawned child", "the spare"])("%s that cannot be confirmed gone is not replaced", async (which) => {
    let stuck = true
    const job = { active: () => (stuck ? 2 : 0), terminate: () => {}, close: () => {} }
    const h = harness(
      { hang: ["initialize"], turns: TURNS },
      { contain: () => job, limit: limits({ start: [BOOT] }) },
    )
    if (which === "the spare") h.sessions.warm(h.cwd)
    const result = await h.settle({ prompt: userPrompt("one") })
    expect(failure(result)).toContain("could not be confirmed gone")
    expect(children(h)).toBe(1)
    expect(h.prompts()).toHaveLength(0)
    stuck = false
    await h.dispose()
  }, 60_000)
})

describe("a spare a turn is waiting for", () => {
  test("is that turn's first attempt", async () => {
    const h = harness({ hang: ["initialize"], turns: TURNS }, { limit: limits({ start: [BOOT] }) })
    h.sessions.warm(h.cwd)
    const result = await h.settle({ prompt: userPrompt("one") })
    expect(failure(result)).toBe(message("starting Vibe", 3, "start"))
    expect(children(h)).toBe(2)
    expect(h.prompts()).toHaveLength(0)
    await none()
    await h.dispose()
  }, 30_000)
})
