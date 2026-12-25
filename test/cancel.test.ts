// Cancellation and cleanup (ARCHITECTURE §3.5; A10).
//
// The cancel path is the one place where the child may have to die: a prompt that
// does not settle, a job that still holds something other than `vibe-acp`, or a
// membership that cannot be read all end with the tree terminated. The next turn
// then respawns and `session/load`s, so the session survives its own cancellation.
//
// Nothing here signals a process this plugin did not start: every kill goes
// through the containment of the child that was spawned for the session.

import { describe, expect, test } from "bun:test"
import { STORAGE_SESSION } from "../src/config.ts"
import { running } from "../src/runtime/process.ts"
import {
  asking,
  conversation,
  driveTurn,
  fakeJob,
  finish,
  harness,
  MemoryStorage,
  settleTurn,
  text,
  userPrompt,
  waitFor,
  type Harness,
  type HarnessOptions,
  type Settled,
} from "./lib/harness.ts"

const WINDOWS = process.platform === "win32"

/**
 * One turn that announces a `bash` call and asks permission for it, then answers. Both
 * cases that hold an ask open script it, one to abort it and one to steer over it.
 */
const ASKING_TURN = [
  { call: { id: "c1", tool: "bash", input: { command: "rm -rf build" } } },
  { permission: { id: "c1" } },
  { text: "done" },
]

describe("A10 cancellation", () => {
  test("a cancel during a native command settles and answers with a cancelled finish", async () => {
    const h = harness({ turns: [[{ text: "starting" }, { afterMs: 5_000 }, { text: "late" }]] }, { cancelSettleMs: 500 })
    const abort = new AbortController()
    const turn = settleTurn(h.sessions, { prompt: userPrompt("run it"), signal: abort.signal })
    await waitFor(() => (h.entries("recv").some((entry) => entry.method === "session/prompt") ? true : undefined))
    abort.abort()
    const result = await turn
    expect(text(result.parts)).not.toContain("late")
    expect(finish(result.parts)?.finishReason.raw).toBe("cancelled")
    // A cancelled turn is a normal stop for the host, not `other`.
    expect(finish(result.parts)?.finishReason.unified).toBe("stop")
    expect(h.entries("cancel")).toHaveLength(1)
    // The session id survives, so the next turn can reopen it.
    expect(h.storage.values.get(STORAGE_SESSION + "session-1")).toMatchObject({ vibeSessionId: "sess-1" })
    await h.dispose()
  })

  test("an abort while the session is still opening retires the child and settles", async () => {
    // The handshake is stalled, so the abort lands in setup: there is no prompt to
    // settle, and waiting would hold the session's queue open.
    const h = harness(
      // One turn list: the aborted setup never prompts, so the next turn's prompt
      // is the first one this fixture answers.
      { stallInitializeMs: 400, turns: [[{ text: "recovered" }]] },
      { cancelSettleMs: 100 },
    )
    const abort = new AbortController()
    const first = settleTurn(h.sessions, { prompt: userPrompt("one"), signal: abort.signal })
    await new Promise((resolve) => setTimeout(resolve, 80))
    abort.abort()
    const result = await first
    expect(result.error).toBeUndefined()
    expect(finish(result.parts)?.finishReason.raw).toBe("cancelled")
    expect(finish(result.parts)?.finishReason.unified).toBe("stop")
    expect(h.events.some((entry) => entry.event === "session.retired" && entry.data?.reason === "setup")).toBe(true)
    await waitFor(() => (running() === 0 ? true : undefined))
    // Nothing was delivered, so the next turn starts a session of its own.
    const second = await settleTurn(h.sessions, { prompt: userPrompt("one") })
    expect(second.error).toBeUndefined()
    expect(text(second.parts)).toBe("recovered")
    // A fresh session, not a load: the aborted setup delivered nothing to reopen.
    expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(1)
    expect(h.prompts()).toHaveLength(1)
    await h.dispose()
  })

  test("an unsettled cancel terminates the tree, and the next turn respawns and loads", async () => {
    const h = harness(
      {
        onCancel: "hang",
        // The first turn is still running when the cancel arrives, and this
        // fixture never answers it: only the tree kill ends it.
        turns: [[{ text: "partial" }, { afterMs: 60_000 }], [{ text: "recovered" }]],
      },
      { cancelSettleMs: 200 },
    )
    const abort = new AbortController()
    const first = settleTurn(h.sessions, { prompt: userPrompt("one"), signal: abort.signal })
    await waitFor(() => (h.entries("recv").some((entry) => entry.method === "session/prompt") ? true : undefined))
    abort.abort()
    await first
    // The retirement left no member of the job behind.
    await waitFor(() => (running() === 0 ? true : undefined))
    expect(running()).toBe(0)
    expect(h.events.some((entry) => entry.event === "session.retired")).toBe(true)

    // The next turn spawns a fresh child and reopens the same Vibe session.
    const second = await settleTurn(h.sessions, { prompt: conversation("one", "two") })
    expect(second.error).toBeUndefined()
    expect(text(second.parts)).toBe("recovered")
    expect(h.entries("start")).toHaveLength(2)
    expect(h.entries("recv").filter((entry) => entry.method === "session/load")).toHaveLength(1)
    // Only the new input is delivered after the load.
    expect(h.prompts()[1]).toContain("two")
    expect(h.prompts()[1]).not.toContain("one")
    await h.dispose()
  })

  test.skipIf(!WINDOWS)("a settled cancel keeps the child when the job holds only vibe-acp", async () => {
    // A job that reports exactly one member is `vibe-acp` alone, which is the case
    // a settled cancel must keep. A real job can briefly count a helper process,
    // so the membership is the fixture here, exactly as the seam intends.
    const members = fakeJob(1)
    const h = harness({ turns: [[{ text: "starting" }, { afterMs: 5_000 }, { text: "late" }]] }, {
      contain: () => members.instance,
    })
    const abort = new AbortController()
    const turn = settleTurn(h.sessions, { prompt: userPrompt("run it"), signal: abort.signal })
    await waitFor(() => (h.entries("recv").some((entry) => entry.method === "session/prompt") ? true : undefined))
    abort.abort()
    await turn
    expect(h.events.some((entry) => entry.event === "session.retired")).toBe(false)
    expect(running()).toBe(1)
    await h.dispose()
  })

  test.skipIf(!WINDOWS)("membership that cannot be read retires the child", async () => {
    // `active()` answering `undefined` is a job whose membership is unknown, which
    // §3.5 treats as unreadable rather than as empty.
    const members = fakeJob(undefined)
    const h = harness({ turns: [[{ text: "starting" }, { afterMs: 5_000 }, { text: "late" }]] }, {
      contain: () => members.instance,
    })
    const abort = new AbortController()
    const turn = settleTurn(h.sessions, { prompt: userPrompt("run it"), signal: abort.signal })
    await waitFor(() => (h.entries("recv").some((entry) => entry.method === "session/prompt") ? true : undefined))
    abort.abort()
    await turn
    expect(h.events.some((entry) => entry.event === "session.retired")).toBe(true)
    expect(h.events.find((entry) => entry.event === "session.retired")?.data?.members).toBe("unreadable")
    await h.dispose()
  })

  test("an abort while awaiting approval settles without a prompt outcome", async () => {
    const seen: Parameters<typeof asking>[0] = []
    const h = harness({ turns: [ASKING_TURN] }, { assert: asking(seen), cancelSettleMs: 300 })
    const abort = new AbortController()
    const turn = settleTurn(h.sessions, { prompt: userPrompt("clean up"), signal: abort.signal })
    await waitFor(() => (seen.length > 0 ? true : undefined))
    abort.abort()
    const result = await turn
    expect(result.error).toBeUndefined()
    expect(finish(result.parts)?.finishReason.raw).toBe("cancelled")
    expect(finish(result.parts)?.finishReason.unified).toBe("stop")
    expect(h.entries("permission-answer").at(-1)?.answer).toEqual({ outcome: { outcome: "cancelled" } })
    await h.dispose()
  })

  test("a failing prompt reports the failure and leaves the session reusable", async () => {
    const h = harness({ turns: [[{ failPrompt: "the model answered an error" }], [{ text: "again" }]] })
    const first = await h.settle({ prompt: userPrompt("one") })
    expect(String((first.error as Error).message)).toContain("the model answered an error")
    // A real failure is not a normal stop: only a fenced turn is, so nothing about
    // this one is hidden behind a clean finish.
    expect(finish(first.parts)?.finishReason.unified).toBe("other")
    // The child stays for the next turn, which reuses the same ACP session.
    const second = await driveTurn(h.sessions, { prompt: conversation("one", "two") })
    expect(text(second)).toBe("again")
    expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(1)
    await h.dispose()
  })

  test.skipIf(!WINDOWS)("an abort during a held retirement never spawns the replacement", async () => {
    // The old tree's job cannot report itself empty until the test says so, so the
    // lineage restart is still retiring it when the abort arrives — a state in
    // which the entry has no child, so a spawn here would start one for a turn
    // nobody is left to use. The fake's `start` log is the proof it does not.
    let members = 1
    const job = {
      active: () => members,
      terminate: () => {},
      close: () => {},
    }
    const h = harness(
      { turns: [[{ text: "first" }], [{ text: "second" }]] },
      { contain: () => job, cancelSettleMs: 100 },
    )
    await driveTurn(h.sessions, { prompt: conversation("original") })
    const abort = new AbortController()
    // An edited history is a lineage restart: the old child is retired first.
    const restarted = settleTurn(h.sessions, { prompt: conversation("edited"), signal: abort.signal })
    const queued = settleTurn(h.sessions, { prompt: userPrompt("queued"), signal: abort.signal })
    await waitFor(() => (h.events.some((entry) => entry.event === "session.restarted") ? true : undefined))
    abort.abort()
    await new Promise((resolve) => setTimeout(resolve, 50))
    // Released only after the abort: the retirement confirms into a fenced turn.
    members = 0
    const [restart, next] = await Promise.all([restarted, queued])
    expect(restart.error).toBeUndefined()
    expect(finish(restart.parts)?.finishReason.raw).toBe("cancelled")
    // The queued turn observes the same abort instead of waiting on the new child.
    expect(next.error).toBeUndefined()
    expect(finish(next.parts)?.finishReason.raw).toBe("aborted before start")
    // One child in the whole test: the replacement was never spawned.
    expect(h.entries("start")).toHaveLength(1)
    await h.dispose()
  })

  test.skipIf(!WINDOWS)("a replacement is refused while the old tree cannot be confirmed gone", async () => {
    // `active()` answering `undefined` is a job whose emptiness cannot be proven, so
    // the teardown ends unconfirmed and the entry has to keep that outcome.
    let members: number | undefined
    const job = {
      active: () => members,
      terminate: () => {},
      close: () => {},
    }
    const h = harness(
      { turns: [[{ text: "partial" }, { afterMs: 5_000 }], [{ text: "recovered" }]] },
      { contain: () => job, cancelSettleMs: 500 },
    )
    const abort = new AbortController()
    const first = settleTurn(h.sessions, { prompt: userPrompt("one"), signal: abort.signal })
    await waitFor(() => (h.entries("recv").some((entry) => entry.method === "session/prompt") ? true : undefined))
    abort.abort()
    await first
    expect(h.events.some((entry) => entry.event === "teardown.unconfirmed")).toBe(true)

    // No replacement starts beside a tree nobody proved gone, and the error says so.
    const refused = await settleTurn(h.sessions, { prompt: conversation("one", "two") })
    expect(String((refused.error as Error).message)).toContain("could not be confirmed gone")
    expect(h.entries("start")).toHaveLength(1)

    // Once the membership can be read, the retry confirms the old teardown.
    members = 0
    const third = await settleTurn(h.sessions, { prompt: conversation("one", "two") })
    expect(third.error).toBeUndefined()
    expect(text(third.parts)).toBe("recovered")
    expect(h.entries("start")).toHaveLength(2)
    expect(h.events.some((entry) => entry.event === "teardown.confirmed")).toBe(true)
    await h.dispose()
  })
})

// Steering (ARCHITECTURE §3.5): a message the host delivers as a `steer` while a turn
// runs cancels that turn and nothing else — no retirement, no settle bound, no replay.
// The turn ends through its own settle path, so the host's next request carries the
// steer to the same child. Everything else the inbox publishes leaves the turn alone:
// a queued delivery, a synthetic item, the turn's own message, and a session whose
// turn has already ended.
describe("a turn cancelled before its prompt left", () => {
  test("does not say the history was re-sent", async () => {
    const storage = new MemoryStorage()
    const h = harness({ turns: [[{ text: "a" }]] }, { storage })
    await h.drive({ prompt: userPrompt("one") })
    let reached = false
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    // The edited message restarts the session, and the in-flight marker is the first write of it.
    storage.holdSet = async () => {
      reached = true
      await held
    }
    const abort = new AbortController()

    const turn = h.settle({ prompt: userPrompt("one edited"), signal: abort.signal })
    await waitFor(() => (reached ? true : undefined))
    storage.holdSet = undefined
    abort.abort()
    release()
    const result = await turn

    expect(h.prompts()).toHaveLength(1)
    expect(finish(result.parts)?.finishReason.raw).toBe("cancelled")
    expect(text(result.parts)).toBe("")
    await h.dispose()
  })
})

describe("A10 steering", () => {
  /** A turn held at its gate, and the turn that answers the steer's own message. */
  const STEERED = {
    turns: [
      [{ text: "starting" }, { gate: "turn-may-end" }, { text: "done" }],
      [{ text: "steered" }],
    ],
  }

  /** One turn running and held at its gate, so an inbox event lands while it is live. */
  async function runningTurn(options: HarnessOptions = {}): Promise<{ h: Harness; turn: Promise<Settled> }> {
    const h = harness(STEERED, { cancelSettleMs: 500, ...options })
    const turn = settleTurn(h.sessions, { prompt: userPrompt("run it") })
    await waitFor(() => (h.entries("recv").some((entry) => entry.method === "session/prompt") ? true : undefined))
    return { h, turn }
  }

  /**
   * One turn whose prompt is out and whose first update is still held: the window in
   * which a steer has nothing Vibe is running to cancel. The fixture holds the acceptance
   * echo behind the `turn-running` gate and drops a cancel that arrives in that window,
   * as the runtime does (`vibe/acp/session.py:40-43`), logging it as `cancel-dropped`.
   */
  async function beforeAcceptance(): Promise<{ h: Harness; turn: Promise<Settled> }> {
    const h = harness({ ...STEERED, deafCancel: true, echoGate: "turn-running" }, { cancelSettleMs: 500 })
    const turn = settleTurn(h.sessions, { prompt: userPrompt("run it") })
    await waitFor(() => h.entries("turn-pending")[0])
    return { h, turn }
  }

  /** One cancelled inbox message, as the host publishes it. */
  function cancelled(inboxID: string) {
    return { sessionID: "session-1", inboxID }
  }

  /** The `item` of an `enqueued` event, as the host publishes it. */
  interface Item {
    readonly type: string
    readonly delivery: string
    readonly payload?: { readonly metadata?: { readonly source?: string } }
  }

  /** The item of a user message the host delivers as a steer. */
  const USER: Item = { type: "user", delivery: "steer", payload: {} }

  /** One enqueued item the host might publish for a message. */
  const ITEMS: ReadonlyArray<[string, Item]> = [
    ["a queued delivery", { type: "user", delivery: "queue", payload: {} }],
    ["a synthetic item", { type: "synthetic", delivery: "steer" }],
  ]

  /** One promotion of a queued message, and the number of cancels it earns. */
  const CHANGES: ReadonlyArray<[string, number]> = [
    ["steer", 1],
    ["queue", 0],
  ]

  /** One enqueued item, as the host publishes it for a message. */
  function enqueued(inboxID: string, item: Item) {
    return { sessionID: "session-1", inboxID, item }
  }

  /** How many steers the plugin decided on, as its own notes recorded them. */
  function steered(h: Harness): number {
    return h.events.filter((entry) => entry.event === "turn.steered").length
  }

  /**
   * One turn running, the inbox events applied while it is live, then the gate released.
   * A case that expects the plugin to steer waits for the cancel before the release, so
   * the fake answers `cancelled` instead of running to its end. The expectation is a
   * parameter rather than a reading of the notes: a steer can arrive before Vibe's first
   * update, and then the plugin sends the cancel only once that update lands.
   */
  async function drivenBy(
    offer: (h: Harness) => void,
    options: HarnessOptions = {},
    cancels = 1,
  ): Promise<{ h: Harness; result: Settled }> {
    const { h, turn } = await runningTurn(options)
    offer(h)
    if (cancels > 0) await waitFor(() => h.entries("cancel")[0])
    h.open("turn-may-end")
    return { h, result: await turn }
  }

  test("a user steer cancels the running turn without retiring the child", async () => {
    const { h, result } = await drivenBy((h) =>
      h.sessions.inboxEvent("session.inbox.enqueued", enqueued("in_1", { type: "user", delivery: "steer", payload: {} })),
    )
    expect(steered(h)).toBe(1)
    expect(h.entries("cancel")).toHaveLength(1)
    expect(finish(result.parts)?.finishReason).toEqual({ unified: "stop", raw: "cancelled" })
    // The child is kept, so the next request carries the steer to the same Vibe session.
    const second = await h.settle({ prompt: conversation("run it", "and this") })
    expect(second.error).toBeUndefined()
    expect(text(second.parts)).toBe("steered")
    expect(h.entries("start")).toHaveLength(1)
    expect(h.entries("recv").filter((entry) => entry.method === "session/load")).toHaveLength(0)
    await h.dispose()
  })

  test.each(ITEMS)("an enqueued item carrying %s does not cancel", async (_name, item) => {
    const { h, result } = await drivenBy(
      (h) => h.sessions.inboxEvent("session.inbox.enqueued", enqueued("in_2", item)),
      {},
      0,
    )
    expect(steered(h)).toBe(0)
    // The turn ends as its own script ended, never as a cancellation.
    expect(finish(result.parts)?.finishReason).toEqual({ unified: "stop", raw: "end_turn" })
    expect(h.entries("cancel")).toHaveLength(0)
    await h.dispose()
  })

  test("a steer for an idle session does nothing", async () => {
    const h = harness(STEERED)
    h.sessions.inboxEvent("session.inbox.enqueued", enqueued("in_3", USER))
    expect(steered(h)).toBe(0)
    expect(h.entries("cancel")).toHaveLength(0)
    await h.dispose()
  })

  test.each(CHANGES)("a delivery changed to %s cancels %i turn(s)", async (delivery, cancels) => {
    const { h, result } = await drivenBy(
      (h) => h.sessions.inboxEvent("session.inbox.delivery.changed", { sessionID: "session-1", inboxID: "in_4", delivery }),
      {},
      cancels,
    )
    expect(steered(h)).toBe(cancels)
    expect(finish(result.parts)?.finishReason.raw).toBe(cancels > 0 ? "cancelled" : "end_turn")
    expect(h.entries("cancel")).toHaveLength(cancels)
    await h.dispose()
  })

  test("the enqueued event of the turn's own message does not cancel it", async () => {
    const { h, result } = await drivenBy((h) => {
      // The host publishes an enqueued event for every prompt, including the one this turn
      // is serving; the ids come from the `context` hook of the request being built.
      h.sessions.requestIds("session-1", ["msg_1"])
      h.sessions.inboxEvent("session.inbox.enqueued", enqueued("msg_1", USER))
      expect(steered(h)).toBe(0)
      // The guard is the id, not the event: another message is a steer like any other.
      h.sessions.inboxEvent("session.inbox.enqueued", enqueued("msg_2", USER))
    })
    expect(steered(h)).toBe(1)
    expect(finish(result.parts)?.finishReason.raw).toBe("cancelled")
    await h.dispose()
  })

  test("a steer answers the permission ask it interrupts with cancelled", async () => {
    // ACP requires every pending `session/request_permission` to be answered `cancelled`
    // once the turn is cancelled. An ask left up is a decision the host may still make:
    // the runtime would take `allow_once` for a turn the user steered away from.
    const seen: Parameters<typeof asking>[0] = []
    const h = harness(
      { turns: [ASKING_TURN, [{ text: "steered" }]] },
      { assert: asking(seen), cancelSettleMs: 500 },
    )
    const turn = settleTurn(h.sessions, { prompt: userPrompt("clean up") })
    await waitFor(() => (seen.length > 0 ? true : undefined))
    h.sessions.inboxEvent("session.inbox.enqueued", enqueued("in_6", USER))
    // The steer joins the ask's fiber, so the host's own approval is withdrawn and the
    // runtime is told the request was cancelled rather than granted.
    await waitFor(() => h.entries("permission-answer")[0], 2_000)
    expect(h.entries("permission-answer").at(-1)?.answer).toEqual({ outcome: { outcome: "cancelled" } })
    const result = await turn
    expect(finish(result.parts)?.finishReason).toEqual({ unified: "stop", raw: "cancelled" })
    // The step the ask belonged to never ran.
    expect(text(result.parts)).not.toContain("done")
    await h.dispose()
  })

  test("a steer during setup waits for Vibe to start the turn, then cancels once", async () => {
    const storage = new MemoryStorage()
    let reached = false
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    // The in-flight marker is the last write before the prompt, so holding it keeps the
    // turn in setup: spawned, loaded, attested, but with no prompt out yet.
    storage.holdSet = async () => {
      reached = true
      await held
    }
    const h = harness(
      // This fixture drops a cancel that arrives before the turn is running, as Vibe does
      // while no turn is active (`vibe/acp/session.py:40-43`), and holds the turn's first
      // update until this test opens the gate — so the window is the test's, never a race
      // against the fixture's own start-up.
      { ...STEERED, deafCancel: true, echoGate: "turn-running" },
      { storage, cancelSettleMs: 500 },
    )
    const turn = settleTurn(h.sessions, { prompt: userPrompt("run it") })
    await waitFor(() => (reached ? true : undefined))
    h.sessions.inboxEvent("session.inbox.enqueued", enqueued("in_5", USER))
    // There is no prompt to cancel yet…
    expect(h.entries("cancel")).toHaveLength(0)
    expect(steered(h)).toBe(0)
    storage.holdSet = undefined
    release()
    // …and once it is out, Vibe has not started its turn: a cancel now is one Vibe
    // ignores, and the turn would close with nothing left to end it.
    await waitFor(() => h.entries("turn-pending")[0])
    expect(h.entries("cancel")).toHaveLength(0)
    h.open("turn-running")
    // The turn's own first update is the evidence that it is running. Only then is the
    // cancel sent, and only then can it end anything.
    await waitFor(() => h.entries("send").find((entry) => entry.update === "user_message_chunk"))
    expect(h.entries("cancel-dropped")).toHaveLength(0)
    await waitFor(() => h.entries("cancel")[0], 2_000)
    expect(h.entries("cancel")).toHaveLength(1)
    expect(steered(h)).toBe(1)
    // The fixture is held at its gate, so it ends on the cancel it has already taken.
    h.open("turn-may-end")
    const result = await turn
    expect(finish(result.parts)?.finishReason).toEqual({ unified: "stop", raw: "cancelled" })
    await h.dispose()
  })

  test("a steer whose message is cancelled before Vibe starts the turn cancels nothing", async () => {
    const { h, turn } = await beforeAcceptance()
    h.sessions.inboxEvent("session.inbox.enqueued", enqueued("in_7", USER))
    // The user took the message back while it had not reached Vibe yet, so the turn it
    // was recorded for has nothing to make room for.
    h.sessions.inboxEvent("session.inbox.cancelled", cancelled("in_7"))
    h.open("turn-running")
    // This update is the evidence a recorded steer fires on. The record is empty, so
    // nothing is sent at all — not even a cancel the runtime would drop…
    await waitFor(() => h.entries("send").find((entry) => entry.update === "user_message_chunk"))
    expect(steered(h)).toBe(0)
    expect(h.entries("cancel")).toHaveLength(0)
    expect(h.entries("cancel-dropped")).toHaveLength(0)
    expect(h.events.find((event) => event.event === "turn.steer_withdrawn")?.data).toEqual({ sessionID: "session-1" })
    // …and the turn runs to its own end with the whole answer it wrote.
    h.open("turn-may-end")
    const result = await turn
    expect(result.error).toBeUndefined()
    expect(text(result.parts)).toBe("startingdone")
    expect(finish(result.parts)?.finishReason).toEqual({ unified: "stop", raw: "end_turn" })
    await h.dispose()
  })

  test("cancelling one of two recorded steers still cancels for the other", async () => {
    const { h, turn } = await beforeAcceptance()
    h.sessions.inboxEvent("session.inbox.enqueued", enqueued("in_8", USER))
    h.sessions.inboxEvent("session.inbox.enqueued", enqueued("in_9", USER))
    // One message is withdrawn; the other still asks for this turn to end, so the record
    // keeps its reason and the cancel is owed.
    h.sessions.inboxEvent("session.inbox.cancelled", cancelled("in_8"))
    h.open("turn-running")
    await waitFor(() => h.entries("cancel")[0], 2_000)
    expect(steered(h)).toBe(1)
    expect(h.entries("cancel")).toHaveLength(1)
    // Nothing was withdrawn: the record still held a steer when the update landed.
    expect(h.events.filter((event) => event.event === "turn.steer_withdrawn")).toHaveLength(0)
    h.open("turn-may-end")
    const result = await turn
    expect(finish(result.parts)?.finishReason).toEqual({ unified: "stop", raw: "cancelled" })
    await h.dispose()
  })

  test("a steer that already fired is not taken back", async () => {
    const { h, turn } = await runningTurn()
    h.sessions.inboxEvent("session.inbox.enqueued", enqueued("in_10", USER))
    await waitFor(() => h.entries("cancel")[0])
    // The host cancels the same message after the cancel went out. The turn is already on
    // its way out through its own settle path, and a second cancel would name a turn Vibe
    // no longer runs, so the fired steer stands and nothing else changes.
    h.sessions.inboxEvent("session.inbox.cancelled", cancelled("in_10"))
    expect(steered(h)).toBe(1)
    expect(h.events.filter((event) => event.event === "turn.steer_withdrawn")).toHaveLength(0)
    h.open("turn-may-end")
    const result = await turn
    expect(h.entries("cancel")).toHaveLength(1)
    expect(finish(result.parts)?.finishReason).toEqual({ unified: "stop", raw: "cancelled" })
    await h.dispose()
  })
})

describe("A10 cleanup", () => {
  test("dispose terminates the child and leaves the registry empty", async () => {
    const h = harness({ turns: [[{ text: "a" }]] })
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    await h.dispose()
    expect(running()).toBe(0)
  })

  test("session.deleted leaves no member and refuses a later request", async () => {
    const h = harness({ turns: [[{ text: "a" }]] })
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    await h.sessions.stop("session-1", "session deleted")
    expect(running()).toBe(0)
    const later = await h.settle({ prompt: conversation("one", "two") })
    expect(String((later.error as Error).message)).toContain("was deleted")
    await h.dispose()
  })

  test("stopping one session leaves another session's child alone", async () => {
    const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]] })
    await driveTurn(h.sessions, { prompt: userPrompt("one"), sessionID: "session-1" })
    await driveTurn(h.sessions, { prompt: userPrompt("two"), sessionID: "session-2" })
    expect(running()).toBe(2)
    await h.sessions.stop("session-1", "session deleted")
    expect(running()).toBe(1)
    await h.dispose()
    expect(running()).toBe(0)
  })

  test("two sessions run concurrently and keep their own settings", async () => {
    const h = harness({
      models: [
        { id: "one", name: "One", thinking: ["low"] },
        { id: "two", name: "Two", thinking: ["high"] },
      ],
      turns: [[{ text: "first", afterMs: 120 }], [{ text: "second" }]],
    })
    const [a, b] = await Promise.all([
      driveTurn(h.sessions, { prompt: userPrompt("a"), sessionID: "session-a", model: "one", thinking: "low" }),
      driveTurn(h.sessions, { prompt: userPrompt("b"), sessionID: "session-b", model: "two", thinking: "high" }),
    ])
    // Which child serves which turn is the fake's own ordering; both answers
    // arrive, in full, from one child each.
    expect([text(a), text(b)].sort()).toEqual(["first", "second"])
    // Two children, one session each, each with its own model.
    expect(h.entries("start")).toHaveLength(2)
    const created = h.entries("recv").filter((entry) => entry.method === "session/new")
    expect(created).toHaveLength(2)
    // Each session read the account answer for the model it actually selected: once for the
    // gate, and once after the turn that spent the allowance (§5).
    const checked = h
      .entries("recv")
      .filter((entry) => entry.method === "_account/read")
      .map((entry) => entry.model)
      .sort()
    expect(checked).toEqual(["one", "one", "two", "two"])
    await h.dispose()
  })
})
