// A limit on each step Vibe is asked for (ARCHITECTURE §3.1): a request that is never
// answered ends its child and fails with the step's name, instead of waiting forever.
//
// Every hang here is unconditional, so the one case that depends on a limit being reached
// reaches it however loaded the machine is.

import { describe, expect, spyOn, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AcpClient } from "../src/acp/client.ts"
import type { FormBridge } from "../src/acp/forms.ts"
import { discover } from "../src/catalog.ts"
import { running } from "../src/runtime/process.ts"
import { bounded, StepTimeout, type Clock, type StepKey } from "../src/timeouts.ts"
import {
  AGENT,
  conversation,
  finish,
  harness,
  settleTurn,
  text,
  userPrompt,
  waitFor,
  type Harness,
  type HarnessOptions,
  type Settled,
} from "./lib/harness.ts"

/** A clock a case moves itself: one `tick` is one second of the host being awake. */
function manualClock(): Clock & { tick(seconds?: number): void; stopped: boolean } {
  let now = 0
  let onTick = () => {}
  const clock = {
    stopped: false,
    now: () => now,
    every: (_ms: number, tick: () => void) => {
      onTick = tick
      return () => {
        clock.stopped = true
      }
    },
    tick: (seconds = 1) => {
      now += seconds * 1000
      if (!clock.stopped) onTick()
    },
  }
  return clock
}

/** Holds how a promise settled once it has, and nothing before. */
function watch<T>(promise: Promise<T>): PromiseSettledResult<T>[] {
  const seen: PromiseSettledResult<T>[] = []
  void Promise.allSettled([promise]).then((results) => seen.push(...results))
  return seen
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe("a bounded step", () => {
  test("time asleep does not count", async () => {
    const clock = manualClock()
    const state = watch(bounded("load", 5_000, new Promise(() => {}), clock))
    clock.tick()
    // One tick after an hour asleep: it counts as two seconds at most.
    clock.tick(3_600)
    await flush()
    expect(state).toHaveLength(0)
    clock.tick()
    clock.tick()
    await flush()
    const message = expect.stringContaining('"timeouts.load" in vibe-agent.json')
    expect(state).toMatchObject([{ status: "rejected", reason: { name: "StepTimeout", step: "load", seconds: 5, message } }])
    expect(clock.stopped).toBe(true)
  })

  test("a clock set back does not lengthen the limit", async () => {
    const clock = manualClock()
    const state = watch(bounded("load", 5_000, new Promise(() => {}), clock))
    clock.tick()
    clock.tick(-3_600)
    for (let i = 0; i < 3; i++) clock.tick()
    await flush()
    expect(state).toHaveLength(0)
    clock.tick()
    await flush()
    expect(state).toMatchObject([{ status: "rejected", reason: { name: "StepTimeout" } }])
  })

  test("an answer ends the clock, and a late one after the limit changes nothing", async () => {
    const clock = manualClock()
    let answer = (_value: string) => {}
    const work = new Promise<string>((resolve) => {
      answer = resolve
    })
    const state = watch(bounded("start", 1_000, work, clock))
    clock.tick()
    answer("late")
    await flush()
    expect(state).toMatchObject([{ status: "rejected", reason: { name: "StepTimeout" } }])

    const quick = manualClock()
    expect(await bounded("start", 1_000, Promise.resolve("ok"), quick)).toBe("ok")
    expect(quick.stopped).toBe(true)
  })

  test("no limit is no clock", async () => {
    const clock = manualClock()
    expect(await bounded("start", undefined, Promise.resolve("ok"), clock)).toBe("ok")
    expect(clock.stopped).toBe(false)
  })

  test.each([
    [6, [{ step: "settings", ms: 6_000, limit: 10_000 }]],
    [4, []],
  ])("a step that took %d s of its 10 is reported only past half", async (seconds, expected) => {
    const clock = manualClock()
    const said: unknown[] = []
    let answer = () => {}
    const work = new Promise<void>((resolve) => {
      answer = resolve
    })
    const done = bounded("settings", 10_000, work, clock, (slow) => said.push(slow))
    for (let i = 0; i < seconds; i++) clock.tick()
    answer()
    await done
    expect(said).toEqual(expected)
  })
})

/** The fields of the fake agent's script these tests set besides its turns. */
interface Scripted {
  readonly hang?: readonly string[]
  readonly delayMs?: Readonly<Record<string, number>>
  readonly models?: ReadonlyArray<{ readonly id: string; readonly name: string; readonly thinking: readonly string[] }>
  readonly initialModels?: readonly string[]
}

/** The child is gone and the turn failed with this step's limit. */
async function endedBy(h: Harness, result: Settled, step: StepKey): Promise<void> {
  expect(result.error).toBeInstanceOf(StepTimeout)
  expect(result.error).toMatchObject({ step, message: expect.stringContaining(`"timeouts.${step}" in vibe-agent.json`) })
  expect(await waitFor(() => (running() === 0 ? true : undefined))).toBe(true)
}

function scripted(hang: string[], options: HarnessOptions, script: Scripted = {}): Harness {
  return harness({ hang, turns: [[{ text: "one" }], [{ text: "two" }]], ...script }, options)
}

/** Room for a request that is not hung, however loaded the machine is. */
const ROOM = 60_000

/** Limits for the requests of one step in the order they are asked, the last one repeating. */
function asked(step: StepKey, first: number, ...rest: number[]) {
  const queue = [first, ...rest]
  return (key: string) => (key !== step ? undefined : queue.length > 1 ? queue.shift() : queue[0])
}

describe("each request of a turn is bounded by its step", () => {
  test.each([
    ["initialize", "start", [500]],
    // The handshake shares this key and is not hung, so only `session/new` is held tight, in
    // the first child and in the one that replaces it.
    ["session/new", "start", [ROOM, 500, ROOM, 500]],
    ["session/set_config_option", "settings", [500]],
  ] as const)("%s by %s", async (method, step, [first, ...rest]) => {
    const h = scripted([method], { limit: asked(step, first, ...rest) })
    const result = await h.settle({ prompt: userPrompt("one") })
    await endedBy(h, result, step)
    expect(h.prompts()).toHaveLength(0)
    await h.dispose()
  })

  test("session/load by load, and the saved session is kept", async () => {
    const h = scripted(["session/load"], { timeouts: { load: 300 }, idleTimeoutMs: 200 })
    expect((await h.settle({ prompt: userPrompt("one") })).error).toBeUndefined()
    // SAFETY: the only rows this session writes are its own, which carry the Vibe session id.
    const saved = () => [...h.storage.values.values()] as Array<{ vibeSessionId?: string }>
    const id = saved()[0]?.vibeSessionId
    expect(id).toBeString()
    await waitFor(() => (running() === 0 ? true : undefined))

    const second = await h.settle({ prompt: conversation("one", "two") })
    await endedBy(h, second, "load")
    // A slow load is not a session Vibe will not open: nothing replaces it.
    expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(1)
    expect(h.prompts()).toHaveLength(1)
    expect(saved()[0]?.vibeSessionId).toBe(id!)
    await h.dispose()
  })

  test("a handshake that offered elicitation starts no child of its own after its limit", async () => {
    const forms: FormBridge = {
      usable: () => true,
      create: async () => ({ id: "form-1" }),
      wait: async () => ({ status: "aborted" }),
      cancel: async () => {},
    }
    const h = scripted(["initialize"], { timeouts: { start: 500 }, forms })
    const result = await h.settle({ prompt: userPrompt("one") })
    await endedBy(h, result, "start")
    // The abandoned handshake gets a moment to do the wrong thing.
    await new Promise((resolve) => setTimeout(resolve, 500))
    // The first attempt's child and the restart's.
    expect(h.entries("start")).toHaveLength(2)
    expect(running()).toBe(0)
    await h.dispose()
  })

  // The limit can be reached while the handshake is between the child that refused and its
  // replacement, where there is no request left for the teardown to fail.
  test("a client ended while its handshake is being retried starts no child", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vibe-limit-"))
    const scriptPath = join(dir, "script.json")
    const logPath = join(dir, "fake.jsonl")
    writeFileSync(scriptPath, JSON.stringify({ rejectElicitation: true, closeOnElicitationReject: true }), "utf8")
    writeFileSync(logPath, "", "utf8")
    const client = AcpClient.start({
      binary: process.execPath,
      args: [AGENT, scriptPath, logPath, dir],
      cwd: dir,
      env: process.env,
      elicitation: true,
      onUpdate: () => {},
      onPermission: async () => "cancelled",
    })
    const handshake = client.initialize("start").then(
      () => "answered",
      () => "failed",
    )
    // The refusal has been read once the capability is dropped.
    while (client.elicitationOn()) await new Promise((resolve) => setImmediate(resolve))
    await client.close()
    expect(await handshake).toBe("failed")
    expect(running()).toBe(0)
    expect(readFileSync(logPath, "utf8").split('"ev":"start"')).toHaveLength(2)
    rmSync(dir, { recursive: true, force: true })
  })

  test("the turn that timed out and the one after it run in a new child", async () => {
    const h = harness(
      { hangOnce: ["session/set_config_option"], turns: [[{ text: "one" }], [{ text: "two" }]] },
      { limit: asked("settings", 500, ROOM) },
    )
    const first = await h.settle({ prompt: userPrompt("one") })
    expect(first.error).toBeUndefined()
    const second = await h.settle({ prompt: conversation("one", "two") })
    expect(second.error).toBeUndefined()
    expect(text(second.parts)).toBe("two")
    expect(h.entries("start")).toHaveLength(2)
    await h.dispose()
  })

  test("a spare that timed out is replaced by the turn's own child", async () => {
    const h = harness({ hangOnce: ["initialize"], turns: [[{ text: "one" }]] }, { limit: asked("start", 500, ROOM) })
    h.sessions.warm(h.cwd)
    const result = await h.settle({ prompt: userPrompt("one") })
    expect(result.error).toBeUndefined()
    expect(text(result.parts)).toBe("one")
    expect(h.entries("start").length).toBeGreaterThanOrEqual(2)
    await h.dispose()
  })

  test.each(["Stop", "disposal"])("%s while a step hangs ends the turn as cancelled", async (how) => {
    const h = scripted(["session/set_config_option"], { timeouts: { settings: 2_000 } })
    const stop = new AbortController()
    const turn = settleTurn(h.sessions, { prompt: userPrompt("one"), signal: stop.signal })
    await waitFor(() => h.entries("recv").find((entry) => entry.method === "session/set_config_option"))
    if (how === "Stop") stop.abort()
    else await h.sessions.dispose()
    const result = await turn
    expect(result.error).toBeUndefined()
    expect(finish(result.parts)?.finishReason.raw).toBe("cancelled")
    // Past the limit the hung request was held to.
    await new Promise((resolve) => setTimeout(resolve, 2_500))
    expect(JSON.stringify([h.events, h.notified])).not.toContain("timeouts.settings")
    expect(h.prompts()).toHaveLength(0)
    expect(running()).toBe(0)
    await h.dispose()
  }, 30_000)

  test("a step that used more than half its limit is logged", async () => {
    const h = scripted([], { timeouts: { settings: 3_500 } }, { delayMs: { "session/set_config_option": 2_000 } })
    expect((await h.settle({ prompt: userPrompt("one") })).error).toBeUndefined()
    const slow = h.events.filter((entry) => entry.event === "step.slow")
    expect(slow.length).toBeGreaterThan(0)
    expect(slow[0]?.data).toMatchObject({ step: "settings", limit: 3_500 })
    await h.dispose()
  }, 30_000)
})

/** Two delivered turns, so there is a journal entry for a branch to cut at. */
async function twoTurns(h: Harness): Promise<void> {
  for (const count of [1, 2]) {
    const said = ["one", "two"].slice(0, count)
    h.sessions.observeContext(
      "session-1",
      said.map((value, index) => ({ id: `m${index + 1}`, role: "user" as const, content: [{ type: "text" as const, text: value }] })),
    )
    await h.drive({ prompt: conversation(...said), sessionID: "session-1" })
  }
}

const rewind = (h: Harness) => h.sessions.reverted({ sessionID: "session-1", to: "m2" })
const fork = (h: Harness) =>
  h.sessions.forked({ sessionID: "session-2", parentID: "session-1", boundary: { type: "through", messageID: "m2" } })

describe("each request of an undo or a fork is bounded by its step", () => {
  test.each([
    ["_rewind/to", "history", [500], rewind, "session.rewind.failed"],
    ["session/load", "load", [500], rewind, "session.rewind.failed"],
    ["session/fork", "history", [500], fork, "session.fork.failed"],
    // A close that hangs is retried like any timed-out fork step, so both forks and
    // both closes get their limits; the hung close is bounded each time.
    ["session/close", "history", [ROOM, 500, ROOM, 500], fork, "session.fork.failed"],
  ] as const)("%s by %s", async (method, step, [first, ...rest], branch, event) => {
    const h = scripted([method], { limit: asked(step, first, ...rest) })
    await twoTurns(h)
    await branch(h)
    const failed = await waitFor(() => h.events.find((entry) => entry.event === event))
    expect(failed.data?.reason).toContain(`"timeouts.${step}"`)
    expect(h.entries("recv").some((entry) => entry.method === method)).toBe(true)
    expect(await waitFor(() => (running() === 0 ? true : undefined))).toBe(true)
    await h.dispose()
  })
})

/** Discovery against a scripted runtime, answering with what it failed with. */
async function discovery(script: Scripted, limit: number): Promise<{ error: unknown; log: string }> {
  const dir = mkdtempSync(join(tmpdir(), "vibe-limit-"))
  const scriptPath = join(dir, "script.json")
  const logPath = join(dir, "fake.jsonl")
  writeFileSync(scriptPath, JSON.stringify(script), "utf8")
  writeFileSync(logPath, "", "utf8")
  try {
    const error = await discover({
      binary: process.execPath,
      args: [AGENT, scriptPath, logPath, dir],
      env: process.env,
      limit: () => limit,
    }).then(
      () => undefined,
      (cause: unknown) => cause,
    )
    return { error, log: readFileSync(logPath, "utf8") }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe("discovery is one step, whatever it asks", () => {
  test("its requests share one limit", async () => {
    // Each answer is inside the limit, and the three together are past it.
    const delayMs = { initialize: 800, "session/new": 800, "session/set_config_option": 800 }
    const { error } = await discovery({ delayMs }, 2_000)
    expect(error).toBeInstanceOf(StepTimeout)
    expect(error).toMatchObject({ step: "discovery", seconds: 2 })
    expect(running()).toBe(0)
  })

  test("a model it could not restore is named", async () => {
    const models = [
      { id: "m1", name: "One", thinking: ["low"] },
      { id: "m2", name: "Two", thinking: ["low"] },
    ]
    const writes = spyOn(AcpClient.prototype, "setConfigOption")
    try {
      const { error, log } = await discovery(
        { models, initialModels: ["m1"], hang: ["session/set_config_option=m2"] },
        8_000,
      )
      expect(log).toContain('"value":"m2"')
      expect(error).toBeInstanceOf(StepTimeout)
      expect(error).toHaveProperty(
        "message",
        "vibe-agent: the discovery session could not be returned to m1 (discovery reached its limit). " +
          'vibe-agent: Vibe did not finish the "discovery" step within 8 s, so its process was ended. ' +
          'Set "timeouts.discovery" in vibe-agent.json to change the limit.',
      )
      // The load of the catalogue and the switch that hung: no restore was tried on a dead child.
      expect(writes.mock.calls.map((call) => call[3])).toEqual(["m1", "m2"])
      expect(running()).toBe(0)
    } finally {
      writes.mockRestore()
    }
  }, 30_000)

  test("the limit passing while the restore runs names the model and ends the child", async () => {
    const models = [
      { id: "m1", name: "One", thinking: ["low"] },
      { id: "m2", name: "Two", thinking: ["low"] },
    ]
    const real = AcpClient.prototype.setConfigOption
    let writes = 0
    let restoring: Parameters<typeof real> | undefined
    const spy = spyOn(AcpClient.prototype, "setConfigOption").mockImplementation(function (
      this: AcpClient,
      ...args: Parameters<typeof real>
    ) {
      writes += 1
      if (writes === 3) {
        restoring = args
        return new Promise<never>(() => {})
      }
      return real.apply(this, args)
    })
    try {
      const pending = discovery({ models, initialModels: ["m1"] }, 8_000)
      await waitFor(() => restoring)
      const { error, log } = await pending
      expect(error).toBeInstanceOf(StepTimeout)
      expect(error).toHaveProperty(
        "message",
        "vibe-agent: the discovery session could not be returned to m1 (discovery reached its limit). " +
          'vibe-agent: Vibe did not finish the "discovery" step within 8 s, so its process was ended. ' +
          'Set "timeouts.discovery" in vibe-agent.json to change the limit.',
      )
      expect(log).toContain('"value":"m2"')
      expect(restoring?.slice(2, 4)).toEqual(["model", "m1"])
      expect(await waitFor(() => (running() === 0 ? true : undefined))).toBe(true)
    } finally {
      spy.mockRestore()
    }
  }, 30_000)
})
