// Fencing and teardown (ARCHITECTURE §3.5).
//
// A fence has one job: no child may start after `session.deleted` or dispose, and
// every outstanding assertion fiber of the fenced turn is *joined* — its finalizer
// is what removes a pending approval from the host's UI.

import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { running } from "../src/runtime/process.ts"
import { harness, alive, userPrompt, waitFor } from "./lib/harness.ts"

describe("the fence", () => {
  test("a queued turn never spawns after session.deleted", async () => {
    const h = harness(
      // The first turn stays inside a native command, which is where a cancel
      // finds it; the fixture then never answers the cancelled prompt.
      { turns: [[{ text: "started" }, { afterMs: 60_000 }], [{ text: "second" }]], onCancel: "hang" },
      // The fixture never answers a cancelled prompt, so the fence gives up fast
      // and retires the tree instead of waiting out the real budget.
      { cancelSettleMs: 100 },
    )
    const first = h.drive({ prompt: userPrompt("first") })
    await waitFor(() => (h.entries("recv").some((entry) => entry.method === "session/prompt") ? true : undefined))
    // Queued behind the first turn: it must observe the deletion, not the queue.
    const second = h.drive({ prompt: userPrompt("second") })
    await h.sessions.stop("session-1", "session deleted")
    await first
    await expect(second).rejects.toThrow(/session was deleted/)
    expect(h.entries("recv").filter((entry) => entry.method === "session/prompt").length).toBe(1)
    expect(running()).toBe(0)
    await h.dispose()
  })

  test("a turn that starts after dispose is refused without a child", async () => {
    const h = harness({ turns: [[{ text: "never" }]] })
    await h.dispose()
    await expect(h.drive({ prompt: userPrompt("late") })).rejects.toThrow(/shutting down/)
    expect(h.log()).toEqual([])
  })

  test("dispose terminates a spare no session adopted", async () => {
    // The handshake is still open when dispose arrives, which is the state a cold runtime is
    // in for the first seconds of an activation: a child this instance holds before any
    // session does is still its tree to end, and nothing may be waiting on it (§3.5).
    const h = harness({ stallInitializeMs: 60_000, turns: [[{ text: "never" }]] })
    h.sessions.warm(h.cwd)
    // The spare is contained the moment it starts, so it is one owned child already.
    expect(running()).toBe(1)
    const spare = await waitFor(() => h.entries("start")[0])
    expect(await waitFor(() => h.entries("recv").find((entry) => entry.method === "initialize"))).toBeDefined()
    await h.dispose()

    // Ended and confirmed: the process is gone, not merely asked to leave.
    expect(running()).toBe(0)
    expect(h.events.some((event) => event.event === "teardown.unconfirmed")).toBe(false)
    expect(await waitFor(() => (alive(Number(spare.pid)) ? undefined : true))).toBe(true)
  })

  test("two overlapping assertions are both joined, and each deregisters itself", async () => {
    // The first assertion completes; the second is still pending. A registry that
    // is cleared by the first completion would lose the second, and the fence would
    // then interrupt nothing.
    const started: string[] = []
    let finalizers = 0
    const h = harness(
      {
        turns: [
          [
            {
              permissions: [
                { id: "c1", tool: "read_file", input: { filePath: "a.txt", offset: null, limit: 2000 } },
                { id: "c2", tool: "read_file", input: { filePath: "b.txt", offset: null, limit: 2000 } },
              ],
            },
          ],
        ],
      },
      {
        assert: (input) => {
          const target = String(input.resources[0])
          return Effect.sync(() => {
            started.push(target)
          }).pipe(
            Effect.andThen(target.startsWith("a.txt") ? Effect.void : Effect.never),
            Effect.ensuring(
              Effect.promise(async () => {
                // Delayed on purpose: the fence has to *join* the finalizer, not
                // merely request the interrupt.
                await new Promise((resolve) => setTimeout(resolve, 50))
                finalizers += 1
              }),
            ),
          )
        },
      },
    )
    const turn = h.drive({ prompt: userPrompt("read both") }).catch(() => [])
    await waitFor(() => (started.length >= 2 ? true : undefined))
    // The first assertion has completed and deregistered; the second is outstanding.
    await waitFor(() => (finalizers >= 1 ? true : undefined))
    await h.sessions.stop("session-1", "session deleted")
    await turn
    expect(finalizers).toBe(2)
    expect(running()).toBe(0)
    await h.dispose()
  })

  test("an abort joins the assertion fiber it interrupts", async () => {
    let starts = 0
    let finalizers = 0
    const h = harness(
      {
        turns: [
          [
            { permission: { id: "c1", tool: "read_file", input: { filePath: "a.txt", offset: null, limit: 2000 } } },
          ],
        ],
      },
      {
        assert: () =>
          Effect.sync(() => {
            starts += 1
          }).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(
              Effect.sync(() => {
                finalizers += 1
              }),
            ),
          ),
      },
    )
    const abort = new AbortController()
    const turn = h.drive({ prompt: userPrompt("read"), signal: abort.signal })
    await waitFor(() => (starts > 0 ? true : undefined))
    abort.abort()
    await turn
    // Joined: the turn could not settle before the interrupted fiber's finalizer ran.
    expect(finalizers).toBe(1)
    expect(starts).toBe(1)
    // Whether the child is kept or retired is the membership decision, covered
    // deterministically in cancel.test.ts; here only the join is measured.
    await h.dispose()
    expect(running()).toBe(0)
  })
})
