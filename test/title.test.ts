// The title bridge (ARCHITECTURE §3.3): the fallback OpenCode gets before Vibe
// has named a session, the cached Vibe title that replaces it, and the rule that
// a title this plugin did not write is never overwritten.

import { describe, expect, test } from "bun:test"
import type { SessionTitle } from "@opencode/plugin/effect/session"
import { Effect } from "effect"
import { cleanTitle, fallbackTitle, titleRequest } from "../src/title.ts"
import { harness, userPrompt } from "./lib/harness.ts"

function titleEvent(text: string, result?: string): SessionTitle {
  return {
    sessionID: "session-1",
    model: { providerID: "vibe-agent", id: "test-model" },
    system: [],
    messages: [{ role: "user", content: [{ type: "text", text }] }],
    options: {},
    ...(result === undefined ? {} : { result }),
  } as unknown as SessionTitle
}

describe("the title fallback", () => {
  test("names the first message the title request wraps", () => {
    expect(fallbackTitle(titleEvent("Here is the first message of the conversation:\n\n<message>\nFix login bug\n</message>\n\nReply with only the title.").messages)).toBe(
      "Fix login bug",
    )
  })

  test("takes the original request from a conversation prompt", () => {
    const messages = titleEvent(
      "Here is the conversation so far:\n\n<conversation>\nOriginal request:\nDebug the retry logic\n\nRecent conversation:\nAssistant: ...\n</conversation>\n\nCurrent title: Debugging\nReply with only a different title.",
    ).messages
    expect(fallbackTitle(messages)).toBe("Debug the retry logic")
  })

  test("a message without the prompt's wrapper still names its first line", () => {
    expect(fallbackTitle(titleEvent("Explain the cache layer").messages)).toBe("Explain the cache layer")
  })

  test("never empty, even when the request carries no user text", () => {
    expect(fallbackTitle([])).toBe("Vibe session")
    expect(fallbackTitle(titleEvent("Here is the first message:\n\n<message>\n\n</message>").messages)).toBe("Vibe session")
  })

  test("one line, no wrapping quotes, and at most OpenCode's title length", () => {
    expect(cleanTitle('  "  Fix   the bug "  ')).toBe("Fix the bug")
    expect(cleanTitle("## Heading")).toBe("Heading")
    expect(cleanTitle("untitled")).toBeUndefined()
    expect(cleanTitle("   ")).toBeUndefined()
    expect(cleanTitle("<opencode-transcript> <opencode-system> Tools and skills")).toBeUndefined()
    expect(cleanTitle("x".repeat(200))).toHaveLength(100)
    expect(cleanTitle("x".repeat(200))!.endsWith("...")).toBe(true)
  })
})

describe("the title hook", () => {
  test("sets result and claims the fallback when Vibe has not named the session", async () => {
    const claimed: string[] = []
    const event = titleEvent("Here is the first message of the conversation:\n\n<message>\nFix login bug\n</message>")
    await Effect.runPromise(
      titleRequest({ title: () => undefined, claim: (_sessionID, title) => claimed.push(title) })(event),
    )
    expect(event.result).toBe("Fix login bug")
    expect(claimed).toEqual(["Fix login bug"])
  })

  test("prefers a title Vibe already reported", async () => {
    const claimed: string[] = []
    const event = titleEvent("Here is the first message of the conversation:\n\n<message>\nFix login bug\n</message>")
    await Effect.runPromise(
      titleRequest({ title: () => "Code word ORCHID", claim: (_sessionID, title) => claimed.push(title) })(event),
    )
    expect(event.result).toBe("Code word ORCHID")
    expect(claimed).toEqual(["Code word ORCHID"])
  })
})

describe("Vibe title updates", () => {
  test("a Vibe title replaces only the title this plugin wrote", async () => {
    const seen: Array<{ sessionID: string; title: string; previous: string }> = []
    const h = harness(
      {
        turns: [[{ accept: "hello", messageId: "u1" }, { text: "hi" }, { title: "Code word ORCHID" }]],
      },
      {
        onTitle: (input) => {
          seen.push(input)
          return true
        },
      },
    )
    h.sessions.claim("session-1", "Remember the code word")
    await h.drive({ prompt: userPrompt("Remember the code word ORCHID") })
    // The adoption callback is asynchronous by design; let its microtask run.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(seen).toEqual([{ sessionID: "session-1", title: "Code word ORCHID", previous: "Remember the code word" }])
    expect(h.sessions.title("session-1")).toBe("Code word ORCHID")
    await h.dispose()
  })

  test("a Vibe title is ignored when the plugin did not write the session's title", async () => {
    const seen: Array<{ sessionID: string; title: string; previous: string }> = []
    const h = harness(
      { turns: [[{ accept: "hello", messageId: "u1" }, { text: "hi" }, { title: "Code word ORCHID" }]] },
      { onTitle: (input) => (seen.push(input), true) },
    )
    await h.drive({ prompt: userPrompt("Remember the code word ORCHID") })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(seen).toEqual([])
    expect(h.sessions.title("session-1")).toBe("Code word ORCHID")
    await h.dispose()
  })

  test("a Vibe preview of the wrapped transcript is not a title", async () => {
    let calls = 0
    const h = harness(
      {
        turns: [[{ title: "<opencode-transcript> <opencode-system> Tools and skills named here" }, { text: "hi" }]],
      },
      { onTitle: () => (calls++, true) },
    )
    h.sessions.claim("session-1", "Fallback")
    await h.drive({ prompt: userPrompt("hello") })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(calls).toBe(0)
    expect(h.sessions.title("session-1")).toBeUndefined()
    await h.dispose()
  })

  test("a title already applied is not offered again", async () => {
    let calls = 0
    const h = harness(
      {
        turns: [
          [{ title: "One" }, { text: "first" }],
          [{ title: "One" }, { text: "second" }],
        ],
      },
      { onTitle: () => (calls++, true) },
    )
    h.sessions.claim("session-1", "Fallback")
    await h.drive({ prompt: userPrompt("one") })
    await h.drive({ prompt: userPrompt("two") })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(calls).toBe(1)
    await h.dispose()
  })
})
