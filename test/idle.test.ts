// The idle retirement (ARCHITECTURE §3.1, issue #15).
//
// A child used to be ended only by `session.deleted`, dispose, a fence it could not keep,
// or a crash. `opencode run` ends its turn and exits without deleting its session, so none
// of those fired and one `vibe-acp` stayed resident per run. A session with nothing to do
// now gives its child up after `idleTimeout`, through the same contained teardown every
// other end uses, and the next turn spawns one and reopens the same Vibe session.
//
// The clock is the setting's own, driven at a few hundred milliseconds here: no case waits
// for a minute to pass. What a case reads is the process registry and the fake's log, not
// the note — the note is the diagnostic, and a case that asserted only on it would pass
// while the process was still alive.
//
// "Nothing to do" is the whole contract: no turn running, no parked host-tool call, no open
// question and no notification waiting for the next request. Each of those has its case
// below, because each is a reason the child must be kept.

import { describe, expect, test } from "bun:test"
import { Effect } from "effect"

import type { FormBridge } from "../src/acp/forms.ts"
import { compactionAnswer } from "../src/plugin.ts"
import { running } from "../src/runtime/process.ts"
import {
  alive,
  conversation,
  harness,
  text,
  toolCalls,
  userPrompt,
  waitFor,
  type Harness,
  type LiveTurn,
  type Settled,
  withoutNote,
  notices,
} from "./lib/harness.ts"

/** One bridged `subagent` call, as the host passes it and Vibe asks for it. */
const SUBAGENT = { agent: "general", prompt: "child work" }

/** The OpenCode session every case drives, which is the harness's default id. */
const SESSION = "session-1"

/** A bound generous enough for a real child to boot on a loaded machine. */
const WAIT = 10_000

/** Children this activation started, from the fake's own log. */
function started(h: Harness): number {
  return h.entries("start").length
}

/** Announces a background result waiting for the session's next request. */
function enqueueResult(h: Harness): void {
  h.sessions.inboxEvent("session.inbox.enqueued", {
    sessionID: SESSION,
    inboxID: "in_1",
    item: { type: "synthetic", payload: { metadata: { source: "subagent", childID: "ses_child" } } },
  })
}

/** Whether this activation retired a child for being idle. */
function retired(h: Harness): boolean {
  return h.events.some((entry) => entry.event === "child.idle_retired")
}

/** A form surface whose question stays open: enough of the bridge to hold a form. */
function openForm(): FormBridge & { readonly asked: string[] } {
  const asked: string[] = []
  return {
    asked,
    usable: () => true,
    create: async (input) => {
      asked.push(input.title)
      return { id: "form-1" }
    },
    wait: (input) =>
      new Promise((resolve) => {
        input.signal.addEventListener("abort", () => resolve({ status: "aborted" }), { once: true })
      }),
    cancel: async () => {},
  }
}

/** A pause the case owns, for the clocks it arms on purpose. */
function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Waits out a pause longer than the clock the case armed, and asserts nothing was retired:
 * the process registry still holds the child and no idle retirement is on record. Used
 * where the child must survive something other than a live turn.
 */
async function survivesPause(h: Harness): Promise<void> {
  await pause(400)
  expect(running()).toBe(1)
  expect(retired(h)).toBe(false)
}

/**
 * Holds a busy turn past the idle timeout and asserts its child survived: the session had
 * work, so nothing may have been retired, and disposing ends the turn and the child alike.
 */
async function survivesIdle(h: Harness, live: LiveTurn): Promise<void> {
  await pause(500)
  expect(running()).toBe(1)
  expect(retired(h)).toBe(false)
  await h.dispose()
  await live.done.catch(() => undefined)
}

/**
 * One turn, the retirement that follows it, and the request that comes next. Every case
 * about what a retirement costs starts from this state: the child is gone before the next
 * turn is asked for, which is what makes the reopen the code path under test.
 */
async function afterRetirement(h: Harness): Promise<Settled> {
  const first = await h.settle({ prompt: userPrompt("one") })
  expect(first.error).toBeUndefined()
  expect(await waitFor(() => (running() === 0 ? true : undefined), WAIT)).toBe(true)
  return h.settle({ prompt: conversation("one", "two") })
}

/**
 * Asserts a failed reopen recovered on one fresh seeded session carrying the visible
 * history, and that its single warning is the whole sentence expected.
 */
function seeded(h: Harness, second: Settled, warning: string): void {
  expect(second.error).toBeUndefined()
  expect(text(second.parts)).toBe("two")
  expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(2)
  // The whole visible history was seeded into it, not the one message this request
  // carries: a session that started empty would answer out of nothing.
  expect(h.prompts().map(withoutNote)).toEqual([
    "<opencode-transcript>\n<user>\none\n</user>\n</opencode-transcript>",
    "<opencode-transcript>\n<user>\none\n</user>\n<user>\ntwo\n</user>\n</opencode-transcript>",
  ])
  // What the fallback cost is said once, where the user reads it, and it is not an error:
  // the turn ran and the conversation is intact.
  expect(notices(h)).toHaveLength(1)
  expect(notices(h)[0]?.level).toBe("warning")
  expect(notices(h)[0]?.message).toBe(warning)
}

describe("a session with nothing to do", () => {
  test("has its child retired once the idle timeout passes", async () => {
    const h = harness({ turns: [[{ text: "one" }]] }, { idleTimeoutMs: 200 })
    const result = await h.settle({ prompt: userPrompt("one") })
    expect(result.error).toBeUndefined()
    expect(text(result.parts)).toBe("one")
    // The turn left it running, and the clock has not passed yet.
    expect(running()).toBe(1)

    expect(await waitFor(() => (running() === 0 ? true : undefined), WAIT)).toBe(true)
    // The retirement is the note's claim and the registry's fact, and the teardown it used
    // is the contained one: an unproven one would be recorded as such.
    expect(retired(h)).toBe(true)
    expect(h.events.some((entry) => entry.event === "teardown.unconfirmed")).toBe(false)
    await h.dispose()
  })

  test("restarts the clock with each turn, so a session in use is never retired", async () => {
    const h = harness({ turns: [[{ text: "one" }], [{ text: "two" }]] }, { idleTimeoutMs: 800 })
    await h.settle({ prompt: userPrompt("one") })
    await h.settle({ prompt: conversation("one", "two") })
    const active = Date.now()

    // One child served both turns, so nothing was retired between them.
    expect(started(h)).toBe(1)
    expect(await waitFor(() => (running() === 0 ? true : undefined), WAIT)).toBe(true)
    expect(Date.now() - active).toBeGreaterThanOrEqual(700)
    // The retirement spawned nothing: it is the last thing that happened to this session.
    expect(started(h)).toBe(1)
    await h.dispose()
  })

  test("keeps a child whose turn is still running", async () => {
    const h = harness(
      { turns: [[{ text: "one" }], [{ text: "a" }, { afterMs: 500 }, { text: "b" }]] },
      { idleTimeoutMs: 200 },
    )
    await h.settle({ prompt: userPrompt("one") })
    // The second turn begins with the first turn's clock still running.
    const live = h.driveLive({ prompt: conversation("one", "two") })
    await waitFor(() => (h.prompts().length === 2 ? true : undefined), WAIT)
    expect(await h.sessions.reconnect(SESSION)).toBe("busy")

    // Past the deadline the first turn's end set, while this one is still working.
    await pause(400)
    expect(running()).toBe(1)
    expect(retired(h)).toBe(false)
    // The turn that outlived the deadline finished normally.
    const settled = await live.done
    expect(settled.error).toBeUndefined()
    expect(text(live.parts)).toBe("ab")
    await h.dispose()
  })

  test("keeps a child whose host-tool call is parked, because no deadline bounds a parked call", async () => {
    const h = harness(
      {
        turns: [
          [
            { call: { id: "c1", tool: "subagent", input: SUBAGENT } },
            { mcpCall: { tool: "subagent", input: SUBAGENT } },
          ],
        ],
      },
      { hostTools: ["subagent"], idleTimeoutMs: 200 },
    )
    await h.ready()
    const live = h.driveLive({ prompt: userPrompt("delegate this") })
    // The call is injected and Vibe is waiting on it: the host has not answered yet.
    await waitFor(() => (toolCalls(live.parts).length === 1 ? true : undefined), WAIT)
    await survivesIdle(h, live)
  })

  test("keeps a child whose question is on the dock unanswered", async () => {
    const forms = openForm()
    const h = harness({ turns: [[{ elicitation: { toolCallId: "c1" } }, { text: "answered" }]] }, {
      forms,
      idleTimeoutMs: 200,
      // The fence at dispose waits for a cancelled prompt to settle; this case ends with
      // a question open, so it uses the bound the cancellation cases use rather than 5 s.
      cancelSettleMs: 200,
    })
    await h.ready()
    const live = h.driveLive({ prompt: userPrompt("ask me") })
    await waitFor(() => (forms.asked.length === 1 ? true : undefined), WAIT)
    // The form is open, so the child is doing the session's work, not sitting idle.
    await survivesIdle(h, live)
  })

  test("keeps a child whose notification has not been delivered yet, and retires it once withdrawn", async () => {
    const h = harness({ turns: [[{ text: "one" }]] }, { hostTools: ["subagent"], idleTimeoutMs: 200 })
    await h.settle({ prompt: userPrompt("one") })
    // A background result waiting for the next request: this session has work coming.
    enqueueResult(h)

    await survivesPause(h)

    // The user withdrew it, so nothing is waiting any more: the clock runs again.
    h.sessions.inboxEvent("session.inbox.cancelled", { sessionID: SESSION, inboxID: "in_1" })
    expect(await waitFor(() => (running() === 0 ? true : undefined), WAIT)).toBe(true)
    expect(retired(h)).toBe(true)
    await h.dispose()
  })

  test("retires a child whose pending notification a compaction summarised, and keeps the notification", async () => {
    const h = harness(
      { turns: [[{ text: "one" }]], compact: { summary: "Vibe remembered one." } },
      { hostTools: ["subagent"], idleTimeoutMs: 200 },
    )
    await h.settle({ prompt: userPrompt("one") })
    enqueueResult(h)

    // The host compacts with the notification in the history it summarizes, so its id is gone
    // from the requests that follow.
    await Effect.runPromise(
      compactionAnswer(h.sessions)({
        sessionID: SESSION,
        messages: [{ id: "in_1", role: "user", content: [{ type: "text", text: "the result" }] }],
      }),
    )

    expect(await waitFor(() => (running() === 0 ? true : undefined), WAIT)).toBe(true)
    expect(retired(h)).toBe(true)
    // The host may not have applied that summary, so a request can still carry it.
    expect(h.sessions.wakeIdsFor(SESSION, ["in_1"])).toEqual(["in_1"])
    await h.dispose()
  })

  test("a spare nobody adopted is retired once the idle timeout passes, and the next turn there still runs", async () => {
    // `prestart` keeps one child ahead of the sessions it serves. It belongs to no entry, so the
    // clock it sits on is the spare's own; without one, an app with many activated locations
    // keeps one idle `vibe-acp` per location for as long as it runs.
    const h = harness({ turns: [[{ text: "one" }]] }, { idleTimeoutMs: 150 })
    h.sessions.warm(h.cwd)
    // Read before anything is awaited: the clock may end the spare while it is still booting,
    // so nothing the child itself does is certain to happen.
    expect(running()).toBe(1)

    expect(await waitFor(() => (running() === 0 ? true : undefined), WAIT)).toBe(true)
    // The spare's retirement is its own note: no session existed to have an idle clock.
    expect(h.events.some((entry) => entry.event === "child.spare-idle-retired")).toBe(true)
    expect(retired(h)).toBe(false)
    expect(h.events.some((entry) => entry.event === "teardown.unconfirmed")).toBe(false)

    // The location is not left without a runtime: the next turn spawns its own child there.
    const result = await h.settle({ prompt: userPrompt("one") })
    expect(result.error).toBeUndefined()
    expect(text(result.parts)).toBe("one")
    expect(h.events.filter((entry) => entry.event === "child.started")).toHaveLength(1)
    await h.dispose()
  })

  test("a spare a turn adopts is never the spare's clock to end", async () => {
    const h = harness({ turns: [[{ text: "a" }, { afterMs: 500 }, { text: "b" }]] }, { idleTimeoutMs: 150 })
    h.sessions.warm(h.cwd)
    // The turn runs on the warmed child, and outlives the clock that child arrived with. It is
    // driven before anything is awaited: it reaches adoption without yielding to a timer, so a
    // slow boot cannot let the clock take the spare first.
    const live = h.driveLive({ prompt: userPrompt("one") })
    await waitFor(() => (h.prompts().length === 1 ? true : undefined), WAIT)
    await pause(400)
    const settled = await live.done
    expect(settled.error).toBeUndefined()
    expect(text(live.parts)).toBe("ab")
    // A clock left armed on the adopted child would have ended it mid-turn, and the session
    // would have spawned a second one to finish.
    expect(h.events.filter((entry) => entry.event === "child.adopted")).toHaveLength(1)
    expect(h.events.filter((entry) => entry.event === "child.started")).toHaveLength(0)
    await h.dispose()
  })

  test("a timeout of 0 never retires anything", async () => {
    const h = harness({ turns: [[{ text: "one" }]] }, { idleTimeoutMs: 0 })
    await h.settle({ prompt: userPrompt("one") })
    await survivesPause(h)
    await h.dispose()
    expect(running()).toBe(0)
  })

  test("dispose ends the child before its clock fires, and nothing acts afterwards", async () => {
    const h = harness({ turns: [[{ text: "one" }]] }, { idleTimeoutMs: 150 })
    await h.settle({ prompt: userPrompt("one") })
    // Disposed inside the timeout, so only a timer left behind could still act.
    await h.dispose()
    expect(running()).toBe(0)

    await pause(400)
    expect(retired(h)).toBe(false)
    expect(h.events.some((entry) => entry.event === "teardown.unconfirmed")).toBe(false)
  })
})

describe("the turn after a retirement", () => {
  test("reconnect replaces the session child, skips the spare, and loads the saved session", async () => {
    const h = harness({ turns: [[{ text: "one" }], [{ text: "two" }]] }, { idleTimeoutMs: 0 })
    try {
      h.sessions.warm(h.cwd)
      const first = await h.settle({ prompt: userPrompt("one") })
      expect(first.error).toBeUndefined()
      expect(await waitFor(() => h.entries("start").length === 2 || undefined, WAIT)).toBe(true)

      expect(await h.sessions.reconnect(SESSION)).toBe("ready")
      const second = await h.settle({ prompt: conversation("one", "two") })
      expect(second.error).toBeUndefined()
      expect(text(second.parts)).toBe("two")
      const [oldChild, oldSpare] = h.entries("start")
      const requests = h.entries("recv")
      const created = requests.filter((entry) => entry.method === "session/new")
      const loaded = requests.filter((entry) => entry.method === "session/load")
      expect(created).toHaveLength(1)
      expect(loaded).toHaveLength(1)
      expect(loaded[0]?.sessionId).toBe(created[0]?.sessionId)
      expect(loaded[0]?.pid).toBeNumber()
      expect([oldChild?.pid, oldSpare?.pid]).not.toContain(loaded[0]?.pid)
      expect(started(h)).toBe(3)
      expect(alive(Number(oldSpare?.pid))).toBe(true)
      expect(h.prompts().map(withoutNote).at(-1)).toBe("<user>\ntwo\n</user>")
    } finally {
      await h.dispose()
    }
  })

  test("reconnect before the first turn in this activation leaves a spare in another directory alone", async () => {
    const original = harness({ turns: [[{ text: "one" }]] })
    try {
      expect((await original.settle({ prompt: userPrompt("one") })).error).toBeUndefined()
    } finally {
      await original.dispose()
    }

    const h = harness({ turns: [[{ text: "one" }], [{ text: "two" }]] }, {
      state: original.dir,
      storage: original.storage,
      directory: async () => original.cwd,
    })
    try {
      h.sessions.warm(h.cwd)
      const spare = await waitFor(() => h.entries("start")[0], WAIT)
      expect(await h.sessions.reconnect(SESSION)).toBe("ready")
      const second = await h.settle({ directory: original.cwd, prompt: conversation("one", "two") })
      expect(second.error).toBeUndefined()
      expect(h.entries("recv").filter((entry) => entry.method === "session/load")).toHaveLength(1)
      expect(h.events.some((entry) => entry.event === "child.spare-retired")).toBe(false)
      expect(started(h)).toBe(2)
      expect(alive(Number(spare?.pid))).toBe(true)
    } finally {
      await h.dispose()
    }
  })

  test.each([
    ["while its worker is alive", 0, 1],
    ["after its worker exits", 100, 0],
  ] as const)("reconnect leaves a pending background result alone %s", async (_description, idleTimeoutMs, workers) => {
    const h = harness({ turns: [[{ text: "one" }]] }, { idleTimeoutMs })
    try {
      expect((await h.settle({ prompt: userPrompt("one") })).error).toBeUndefined()
      await waitFor(() => running() === workers || undefined, WAIT)
      enqueueResult(h)
      expect(await h.sessions.reconnect(SESSION)).toBe("busy")
      expect(running()).toBe(workers)
    } finally {
      await h.dispose()
    }
  })

  test("reopens the same Vibe session with session/load instead of seeding a new one", async () => {
    const h = harness({ turns: [[{ text: "one" }], [{ text: "two" }]] }, { idleTimeoutMs: 200 })
    const second = await afterRetirement(h)
    expect(second.error).toBeUndefined()
    expect(text(second.parts)).toBe("two")
    // One session was created and reopened: a seed would have created a second one.
    const created = h.entries("recv").filter((entry) => entry.method === "session/new")
    const loaded = h.entries("recv").filter((entry) => entry.method === "session/load")
    expect(created).toHaveLength(1)
    expect(loaded).toHaveLength(1)
    expect(loaded[0]?.sessionId).toBe(created[0]?.sessionId)
    // The lineage was not re-seeded: the second request carries only the new message,
    // where a seed would have carried the whole transcript again.
    expect(h.prompts().map(withoutNote)).toEqual([
      "<opencode-transcript>\n<user>\none\n</user>\n</opencode-transcript>",
      "<user>\ntwo\n</user>",
    ])
    // It took a new child to reopen it, which is the cold start the retirement costs.
    expect(started(h)).toBe(2)
    await h.dispose()
  })

  test("a reopen that fails is seeded afresh with one warning, never refused", async () => {
    const h = harness(
      { load: { error: "session not found" }, turns: [[{ text: "one" }], [{ text: "two" }]] },
      { idleTimeoutMs: 200 },
    )
    const second = await afterRetirement(h)
    // The user did nothing to earn a refusal: the plugin is the one that ended that child,
    // so a Vibe session the runtime can no longer serve is replaced by a fresh one seeded
    // with the history OpenCode still shows, which is the path a lineage restart uses.
    seeded(
      h,
      second,
      "The Vibe session sess-1 could not be reopened after the plugin closed its child " +
        "(vibe-acp session/load failed: session not found), so this conversation continues in a new Vibe " +
        "session seeded with the history OpenCode still shows. The messages are intact; Vibe's own tool, " +
        "approval and cache state starts over.",
    )
    await h.dispose()
  })

  test("a journal-poisoned load failure recovers on a fresh seeded session, never refuses", async () => {
    // A cross-provider model switch poisoned the journal: vibe's replay hits the same
    // "cannot be reconfigured after session creation" rejection every time, so a load
    // that fails with it can never succeed on retry. The child here dies the way a host
    // exit kills it — not by the plugin's idle retirement — so nothing marks the end as
    // the plugin's own doing, and the recovery this case pins is the poisoned-journal
    // path, not the idle one. The long prefix pushes the rejection past the 600-character
    // excerpt and starts with a word the busy regex matches, so the case pins Vibe's raw
    // message and the poison check ahead of the busy one.
    const h = harness(
      {
        load: {
          error:
            "session/load failed: " +
            "blocked ".repeat(80) +
            "settings.tools.subagents cannot be reconfigured after session creation",
        },
        turns: [[{ text: "one" }], [{ text: "two" }]],
      },
    )
    const first = await h.settle({ prompt: userPrompt("one") })
    expect(first.error).toBeUndefined()
    const child = await waitFor(() => h.entries("start")[0])
    process.kill(Number(child.pid))
    expect(await waitFor(() => (running() === 0 ? true : undefined), WAIT)).toBe(true)

    // The turn recovers on a fresh seeded session carrying the visible history: the chat
    // continues instead of being refused forever.
    const second = await h.settle({ prompt: conversation("one", "two") })
    // The load was attempted once and failed; a fresh session carried the seed.
    expect(h.entries("recv").filter((entry) => entry.method === "session/load")).toHaveLength(1)
    const reason =
      "vibe-acp session/load failed: session/load failed: " + "blocked ".repeat(43) + "block…"
    seeded(
      h,
      second,
      "The Vibe session sess-1 could not be reopened because its saved journal can no longer be replayed " +
        `(${reason}), so this conversation continues in a new Vibe session seeded with the history OpenCode ` +
        "still shows. The messages are intact; Vibe's own tool, approval and cache state starts over.",
    )
    await h.dispose()
  })
})
