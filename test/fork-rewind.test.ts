// Native branch support (ARCHITECTURE Â§3.4): when OpenCode forks or reverts a
// message, the Vibe session follows with `session/fork` or `rewind/to` instead
// of a text seed. Every case is driven through the same scripted child as the
// rest of the suite; the fake keeps a real user-message journal for these.

import { describe, expect, test } from "bun:test"
import { conversation, harness, text, waitFor } from "./lib/harness.ts"

function context(...messages: ReadonlyArray<{ readonly id: string; readonly text: string }>) {
  return messages.map((message) => ({
    id: message.id,
    role: "user" as const,
    content: [{ type: "text" as const, text: message.text }],
  }))
}

/** The fake's journal ids are allocated by its own counter: u1, u2, ... */
function received(h: ReturnType<typeof harness>, method: string) {
  return h.entries("recv").filter((entry) => entry.method === method)
}

describe("native branch", () => {
  test("fork through a boundary starts from Vibe's own forked session", async () => {
    const h = harness(
      {
        history: true,
        turns: [[{ text: "a" }], [{ text: "b" }], [{ text: "c" }]],
      },
    )
    // The context hook is OpenCode's; these ids are what its messages carry.
    h.sessions.observeContext("session-1", context({ id: "m1", text: "one" }))
    await h.drive({ prompt: conversation("one") })
    h.sessions.observeContext("session-1", context({ id: "m1", text: "one" }, { id: "m2", text: "two" }))
    await h.drive({ prompt: conversation("one", "two") })

    await h.sessions.forked({
      sessionID: "session-2",
      parentID: "session-1",
      boundary: { type: "through", messageID: "m2" },
    })
    const fork = await waitFor(() => received(h, "session/fork")[0])
    expect(fork.messageId).toBe("u2")
    // The forked session is released from the parent connection before the
    // child's own `vibe-acp` loads it.
    expect(received(h, "session/close")).toHaveLength(1)

    h.sessions.observeContext("session-2", context({ id: "m1", text: "one" }, { id: "m2", text: "two" }, { id: "m3", text: "three" }))
    const parts = await h.drive({ prompt: conversation("one", "two", "three"), sessionID: "session-2" })

    // The child never created a fresh Vibe session: it loaded the fork and sent
    // only the message after the boundary.
    expect(received(h, "session/new")).toHaveLength(1)
    expect(h.prompts().at(-1)).toContain("three")
    expect(h.prompts().at(-1)).not.toContain("one")
    expect(h.prompts().at(-1)).not.toContain("two")
    expect(text(parts)).toBe("c")
    await h.dispose()
  })

  test("fork through the first seeded message includes only that seed entry", async () => {
    const h = harness(
      {
        history: true,
        turns: [[{ text: "a" }], [{ text: "b" }], [{ text: "c" }]],
      },
    )
    h.sessions.observeContext("session-1", context({ id: "m1", text: "one" }))
    await h.drive({ prompt: conversation("one") })
    h.sessions.observeContext("session-1", context({ id: "m1", text: "one" }, { id: "m2", text: "two" }))
    await h.drive({ prompt: conversation("one", "two") })

    await h.sessions.forked({
      sessionID: "session-2",
      parentID: "session-1",
      boundary: { type: "through", messageID: "m1" },
    })
    const fork = await waitFor(() => received(h, "session/fork")[0])
    expect(fork.messageId).toBe("u1")

    h.sessions.observeContext(
      "session-2",
      context({ id: "m1", text: "one" }, { id: "m2", text: "two" }, { id: "m3", text: "three" }),
    )
    await h.drive({ prompt: conversation("one", "two", "three"), sessionID: "session-2" })
    expect(received(h, "session/new")).toHaveLength(1)
    expect(h.prompts().at(-1)).toContain("two")
    expect(h.prompts().at(-1)).toContain("three")
    expect(h.prompts().at(-1)).not.toContain("one")
    await h.dispose()
  })

  test("rewind removes the target message in place and keeps the Vibe session", async () => {
    const h = harness(
      {
        history: true,
        turns: [[{ text: "a" }], [{ text: "b" }], [{ text: "c" }]],
      },
    )
    h.sessions.observeContext("session-1", context({ id: "m1", text: "one" }))
    await h.drive({ prompt: conversation("one") })
    h.sessions.observeContext("session-1", context({ id: "m1", text: "one" }, { id: "m2", text: "two" }))
    await h.drive({ prompt: conversation("one", "two") })

    await h.sessions.reverted({ sessionID: "session-1", to: "m2" })
    const rewind = await waitFor(() => received(h, "_rewind/to")[0])
    expect(rewind.messageId).toBe("u2")

    h.sessions.observeContext("session-1", context({ id: "m1", text: "one" }, { id: "m2b", text: "two edited" }))
    const parts = await h.drive({ prompt: conversation("one", "two edited") })

    // No new session and no replay seed: the same Vibe session accepted the
    // replacement after the removed message.
    expect(received(h, "session/new")).toHaveLength(1)
    expect(h.prompts().at(-1)).toContain("two edited")
    expect(h.prompts().at(-1)).not.toContain("one")
    expect(text(parts)).toBe("c")
    await h.dispose()
  })

  test("rewind the first message and resend the identical text", async () => {
    const h = harness(
      {
        history: true,
        turns: [[{ text: "a" }], [{ text: "b" }]],
      },
    )
    h.sessions.observeContext("session-1", context({ id: "m1", text: "alo" }))
    await h.drive({ prompt: conversation("alo") })

    await h.sessions.reverted({ sessionID: "session-1", to: "m1" })
    expect(received(h, "_rewind/to")[0]?.messageId).toBe("u1")

    h.sessions.observeContext("session-1", context({ id: "m1", text: "alo" }))
    const parts = await h.drive({ prompt: conversation("alo") })
    expect(text(parts)).toBe("b")
    expect(received(h, "session/new")).toHaveLength(1)
    await h.dispose()
  })

  test("a staged revert is applied by the next prompt before it plans", async () => {
    const h = harness(
      {
        history: true,
        turns: [[{ text: "a" }], [{ text: "b" }], [{ text: "c" }]],
      },
    )
    h.sessions.observeContext("session-1", context({ id: "m1", text: "one" }))
    await h.drive({ prompt: conversation("one") })
    h.sessions.observeContext("session-1", context({ id: "m1", text: "one" }, { id: "m2", text: "two" }))
    await h.drive({ prompt: conversation("one", "two") })

    // OpenCode's desktop stages a rewind and commits it in the same send that
    // builds the next request. The context hook already reports the shorter
    // history by then, so the staged snapshot is what keeps the boundary alive.
    h.sessions.revertStaged({ sessionID: "session-1", to: "m2" })
    h.sessions.observeContext(
      "session-1",
      context({ id: "m1", text: "one" }, { id: "m2b", text: "two edited" }),
    )
    const parts = await h.drive({ prompt: conversation("one", "two edited") })

    expect(received(h, "_rewind/to")[0]?.messageId).toBe("u2")
    expect(received(h, "session/new")).toHaveLength(1)
    expect(h.prompts().at(-1)).toContain("two edited")
    expect(h.prompts().at(-1)).not.toContain("one")
    expect(text(parts)).toBe("c")
    await h.dispose()
  })

  test("a cleared staged revert does not rewind the Vibe session", async () => {
    const h = harness(
      {
        history: true,
        turns: [[{ text: "a" }], [{ text: "b" }], [{ text: "c" }]],
      },
    )
    h.sessions.observeContext("session-1", context({ id: "m1", text: "one" }))
    await h.drive({ prompt: conversation("one") })
    h.sessions.observeContext("session-1", context({ id: "m1", text: "one" }, { id: "m2", text: "two" }))
    await h.drive({ prompt: conversation("one", "two") })

    h.sessions.revertStaged({ sessionID: "session-1", to: "m2" })
    h.sessions.revertCleared("session-1")
    const parts = await h.drive({ prompt: conversation("one", "two", "three") })

    expect(received(h, "_rewind/to")).toHaveLength(0)
    expect(received(h, "session/new")).toHaveLength(1)
    expect(text(parts)).toBe("c")
    await h.dispose()
  })

  test("a rewind the journal cannot name still forces the lineage seed", async () => {
    const h = harness(
      {
        history: true,
        turns: [[{ text: "a" }], [{ text: "b" }]],
      },
    )
    h.sessions.observeContext("session-1", context({ id: "m1", text: "alo" }))
    await h.drive({ prompt: conversation("alo") })

    // The event is real but the plugin has no OpenCode id to map it to, as after
    // a plugin restart. It must still make the next identical request a new one.
    h.sessions.observeContext("session-1", [])
    await h.sessions.reverted({ sessionID: "session-1", to: "m1" })

    h.sessions.observeContext("session-1", context({ id: "m1", text: "alo" }))
    const parts = await h.drive({ prompt: conversation("alo") })
    expect(text(parts)).toContain("b")
    expect(text(parts)).toContain("was restarted")
    expect(received(h, "session/new")).toHaveLength(2)
    await h.dispose()
  })

  test("a boundary Vibe cannot name falls back to the lineage seed", async () => {
    const h = harness(
      {
        history: true,
        turns: [[{ text: "a" }], [{ text: "b" }]],
      },
    )
    h.sessions.observeContext("session-1", context({ id: "m1", text: "one" }))
    await h.drive({ prompt: conversation("one") })
    h.sessions.observeContext("session-1", context({ id: "m1", text: "one" }, { id: "m2", text: "two" }))

    // `before` the first message is an empty fork, which Vibe does not serve.
    await h.sessions.forked({
      sessionID: "session-2",
      parentID: "session-1",
      boundary: { type: "before", messageID: "m1" },
    })
    expect(received(h, "session/fork")).toHaveLength(0)

    h.sessions.observeContext("session-2", context({ id: "m1", text: "one" }))
    await h.drive({ prompt: conversation("one"), sessionID: "session-2" })
    // The ordinary path: a new Vibe session seeded with the visible history.
    expect(received(h, "session/new")).toHaveLength(2)
    expect(h.prompts().at(-1)).toContain("one")
    await h.dispose()
  })
})

