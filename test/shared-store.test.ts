// Two OpenCode processes on one database (ARCHITECTURE §3.1): the desktop app and the background
// service each hold their own registry, and either can move a session's row. Each case runs two
// registries against one storage and one fake Vibe state, and asserts what crossed the wire and
// what the row ends up saying.

import { describe, expect, test } from "bun:test"
import { STORAGE_SESSION } from "../src/config.ts"
import type { HistoryMessage } from "../src/acp/sessions.ts"
import {
  MemoryStorage,
  conversation,
  driveTurn,
  harness,
  userPrompt,
  waitFor,
  type Harness,
  type HarnessOptions,
} from "./lib/harness.ts"

const KEY = STORAGE_SESSION + "session-1"

/** A stored user message and a stored answer this plugin's provider wrote, as the host holds them. */
function said(id: string, text: string): HistoryMessage {
  return { type: "user", id, text }
}
function answered(id: string, text: string): HistoryMessage {
  return { type: "assistant", id, model: { providerID: "vibe-agent" }, content: [{ type: "text", text }] }
}

/** The row, as these cases read it back. */
interface Row {
  readonly vibeSessionId?: string
  readonly seen?: { readonly count: number }
  readonly messages?: number
  readonly inflight?: unknown
  readonly wakes?: readonly string[]
  readonly pending?: readonly string[]
  readonly cost?: { readonly usd: number }
}
function row(storage: MemoryStorage): Row | undefined {
  // SAFETY: the registry wrote this row (§3.1); `MemoryStorage` holds it as unknown.
  return storage.values.get(KEY) as Row | undefined
}

/** The requests of one method a harness's children received. */
function received(h: Harness, method: string) {
  return h.entries("recv").filter((entry) => entry.method === method)
}

/** Two processes: one storage and one Vibe, each with its own registry, child and log. */
function twoProcesses<Script, Other>(script: Script, options: HarnessOptions = {}, other?: Other) {
  const storage = options.storage ?? new MemoryStorage()
  const a = harness(script, { ...options, storage })
  const b = harness(other ?? script, { ...options, storage, state: a.dir })
  return { a, b, storage, done: () => Promise.all([a.dispose(), b.dispose()]) }
}

const TURNS = { turns: [[{ text: "a" }], [{ text: "b" }], [{ text: "c" }], [{ text: "d" }]] }

describe("a row another process moved", () => {
  test("the next turn reloads the session and does not repeat what the other process delivered", async () => {
    const history: HistoryMessage[] = [said("u1", "one")]
    const { a, b, storage, done } = twoProcesses(TURNS, { history: async () => history })
    await driveTurn(a.sessions, { prompt: userPrompt("one") })
    history.push(answered("a1", "a"), said("u2", "two"))
    await driveTurn(b.sessions, { prompt: conversation("one", "two") })
    history.push(answered("a2", "b"), said("u3", "three"))

    await driveTurn(a.sessions, { prompt: conversation("one", "two", "three") })

    // A's Vibe was holding a session without B's turn: it is reopened, and only the new ask travels.
    expect(received(a, "session/load")).toHaveLength(1)
    expect(a.entries("start")).toHaveLength(2)
    expect(a.prompts()[1]).toContain("three")
    expect(a.prompts()[1]).not.toContain("two")
    expect(row(storage)).toMatchObject({ vibeSessionId: "sess-1", seen: { count: 3 }, messages: 3 })
    await done()
  })

  test("a session the other process replaced is followed, not reverted", async () => {
    const { a, b, storage, done } = twoProcesses(TURNS)
    await driveTurn(a.sessions, { prompt: userPrompt("one") })
    // B commits an undo with no session open here, so its next turn restarts the lineage.
    await b.sessions.reverted({ sessionID: "session-1", to: "u9" })
    await driveTurn(b.sessions, { prompt: conversation("one", "two") })
    expect(row(storage)?.vibeSessionId).toBe("sess-2")

    await driveTurn(a.sessions, { prompt: conversation("one", "two", "three") })

    expect(row(storage)?.vibeSessionId).toBe("sess-2")
    expect(received(a, "session/load").map((entry) => entry.sessionId)).toEqual(["sess-2"])
    expect(a.prompts()[1]).not.toContain("two")
    expect(a.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(1)
    await done()
  })

  test("a row the other process removed starts a seeded session", async () => {
    const h = harness(TURNS)
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    h.storage.values.delete(KEY)

    await driveTurn(h.sessions, { prompt: conversation("one", "two") })

    expect(received(h, "session/new")).toHaveLength(2)
    expect(h.prompts()[1]).toContain("one")
    expect(h.prompts()[1]).toContain("two")
    expect(row(h.storage)?.vibeSessionId).toBe("sess-2")
    await h.dispose()
  })

  test("a row that cannot be read keeps the session this process holds", async () => {
    class Unreadable extends MemoryStorage {
      broken = false
      override async get(key: string) {
        if (this.broken) throw new Error("the storage domain is unavailable")
        return super.get(key)
      }
    }
    const storage = new Unreadable()
    const h = harness(TURNS, { storage })
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    storage.broken = true
    await driveTurn(h.sessions, { prompt: conversation("one", "two") })

    expect(received(h, "session/new")).toHaveLength(1)
    expect(h.entries("start")).toHaveLength(1)
    expect(h.events.filter((entry) => entry.event === "session.row.unread")).toHaveLength(1)
    await h.dispose()
  })

  test("a session the other process still holds open is continued on a seed, not refused", async () => {
    // Vibe leases an open session to one process, so A's reload of the one B holds is refused.
    const { a, b, storage, done } = twoProcesses({ ...TURNS, load: { error: "session is already open" } }, {}, TURNS)
    await driveTurn(a.sessions, { prompt: userPrompt("one") })
    await driveTurn(b.sessions, { prompt: conversation("one", "two") })

    await driveTurn(a.sessions, { prompt: conversation("one", "two", "three") })

    for (const message of ["one", "two", "three"]) expect(a.prompts().at(-1)).toContain(message)
    expect(row(storage)).toMatchObject({ vibeSessionId: "sess-2", seen: { count: 3 } })
    await done()
  })

  test("another process mid-turn refuses nothing for good", async () => {
    const script = { turns: [[{ text: "a" }], [{ gate: "b-may-end" }, { text: "b" }], [{ text: "c" }]] }
    // B's Vibe has said nothing yet, so B's row still carries its in-flight marker.
    // Vibe leases an open session to one process, so A cannot load the one B is running in.
    const leased = { ...script, load: { error: "session is already open" } }
    const { a, b, storage, done } = twoProcesses(leased, {}, { ...script, silent: true })
    await driveTurn(a.sessions, { prompt: userPrompt("one") })
    const running = b.driveLive({ prompt: conversation("one", "two") })
    await waitFor(() => (row(storage)?.inflight !== undefined && b.prompts().length === 1 ? true : undefined))

    const marked = row(storage)

    // While B is mid-turn A refuses, whether or not its request carries what B is sending, and
    // leaves B's row alone.
    const carrying = await a.settle({ prompt: conversation("one", "two", "three") })
    expect(String(carrying.error)).toContain("session is already open")
    const diverged = await a.settle({ prompt: conversation("one", "other") })
    expect(String(diverged.error)).toContain("session is already open")
    expect(a.prompts()).toHaveLength(1)
    expect(row(storage)).toEqual(marked!)

    b.open("b-may-end")
    await running.done
    // Once B's turn has settled neither refusal is left over: A follows the settled row.
    // B still holds the session open, so A continues on a seed, as after any such reload.
    await driveTurn(a.sessions, { prompt: conversation("one", "two", "three") })
    for (const message of ["one", "two", "three"]) expect(a.prompts().at(-1)).toContain(message)
    expect(row(storage)).toMatchObject({ seen: { count: 3 } })
    await done()
  })

  test("a pending notification and the spend survive following the other process", async () => {
    const usage = { used: 10, promptTokens: 10, completionTokens: 10, cost: { amount: 0.5, currency: "USD" } }
    const { a, b, storage, done } = twoProcesses(
      {
        turns: [
          [{ usage }, { text: "a" }],
          [{ usage: { ...usage, promptTokens: 20, completionTokens: 20, cost: { amount: 0.75, currency: "USD" } } }, { text: "b" }],
          [{ text: "c" }],
        ],
      },
      { hostTools: [] },
    )
    await Promise.all([a.ready(), b.ready()])
    await driveTurn(a.sessions, { prompt: userPrompt("one") })
    await driveTurn(b.sessions, { prompt: conversation("one", "two") })
    a.sessions.inboxEvent("session.inbox.enqueued", {
      sessionID: "session-1",
      inboxID: "msg_w",
      item: { type: "synthetic", payload: { metadata: { source: "subagent", childID: "ses_child" } } },
    })

    await driveTurn(a.sessions, { prompt: conversation("one", "two", "three"), wakes: ["msg_w"] })

    expect(row(storage)?.wakes).toEqual(["msg_w"])
    expect(row(storage)?.pending).toBeUndefined()
    expect(row(storage)?.cost?.usd).toBe(0.75)
    expect(a.sessions.cost("session-1")).toBe(0.75)
    await done()
  })

  test("a compaction compacts the session as the other process left it", async () => {
    const { a, b, done } = twoProcesses(TURNS)
    await driveTurn(a.sessions, { prompt: userPrompt("one") })
    await driveTurn(b.sessions, { prompt: conversation("one", "two") })

    const attempt = await a.sessions.compact("session-1", [{ role: "user", content: "one" }])

    expect(attempt).toHaveProperty("summary")
    const wire = a.entries("recv").map((entry) => entry.method)
    expect(wire.indexOf("session/load")).toBeGreaterThan(-1)
    expect(wire.lastIndexOf("session/prompt")).toBeGreaterThan(wire.indexOf("session/load"))
    await done()
  })

  test("an undo rewinds the journal as the other process left it", async () => {
    const { a, b, storage, done } = twoProcesses(TURNS)
    await driveTurn(a.sessions, { prompt: userPrompt("one") })
    await driveTurn(b.sessions, { prompt: conversation("one", "two") })
    a.sessions.observeContext("session-1", [
      { id: "u1", role: "user", content: "one" },
      { id: "u2", role: "user", content: "two" },
    ])

    await a.sessions.reverted({ sessionID: "session-1", to: "u2" })

    expect(a.events.filter((entry) => entry.event === "session.rewound")).toHaveLength(1)
    expect(row(storage)).toMatchObject({ vibeSessionId: "sess-1", seen: { count: 1 } })
    await done()
  })
})

// A false "another process moved it" would restart a warm child for nothing, so the paths where
// this process's own writes go wrong or come back changed are the ones tried here.
describe("one process alone", () => {
  /** A host storage: rows round-trip through JSON and come back with their keys reordered. */
  class Roundtrip extends MemoryStorage {
    /** Keep the value of a write that then reports failure, as an ambiguous write does. */
    keepFailedWrites = false
    /** How many writes this storage has taken, which is where `failWritesAfter` counts from. */
    taken = 0
    override async get(key: string) {
      const value = await super.get(key)
      if (value === undefined) return null
      const reordered = <Stored>(_: string, inner: Stored) =>
        inner instanceof Object && !Array.isArray(inner)
          ? Object.fromEntries(Object.entries(inner).reverse())
          : inner
      return JSON.parse(JSON.stringify(value, reordered))
    }
    override async set(...[key, value]: Parameters<MemoryStorage["set"]>): Promise<void> {
      if (this.keepFailedWrites && this.failWrites) this.values.set(key, value)
      await super.set(key, value)
      this.taken += 1
    }
  }

  const cases: ReadonlyArray<readonly [string, (storage: Roundtrip) => void]> = [
    ["every write succeeds", () => {}],
    ["the marker cannot be written", (storage) => (storage.failWrites = true)],
    [
      "the marker is stored and still reported as failed",
      (storage) => {
        storage.failWrites = true
        storage.keepFailedWrites = true
      },
    ],
    ["the settled row cannot be written but is removed", (storage) => (storage.failWritesAfter = 1)],
  ]

  for (const [name, fault] of cases) {
    test(`keeps its warm child when ${name}`, async () => {
      const storage = new Roundtrip()
      const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }], [{ text: "c" }]], silent: true }, { storage })
      await driveTurn(h.sessions, { prompt: userPrompt("one") })
      // `failWritesAfter` counts writes this storage has already taken.
      fault(storage)
      if (storage.failWritesAfter !== undefined) storage.failWritesAfter += storage.taken
      await h.settle({ prompt: conversation("one", "two") })
      storage.failWrites = false
      storage.failWritesAfter = undefined
      storage.keepFailedWrites = false

      const next = await h.settle({ prompt: conversation("one", "two", "three") })

      expect(next.error).toBeUndefined()
      expect(h.events.filter((entry) => entry.event === "session.row.moved")).toEqual([])
      expect(h.entries("start")).toHaveLength(1)
      expect(received(h, "session/new")).toHaveLength(1)
      await h.dispose()
    })
  }
})
