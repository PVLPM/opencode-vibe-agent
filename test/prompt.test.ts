// What a later turn's prompt says (ARCHITECTURE §3.2).
//
// Vibe runs a command only when the prompt opens with one: `execute()` strips the text,
// takes the first whitespace-separated token, requires it to start with `/` and looks the
// name up in its own registry (vibe/acp/commands/controller.py:123-135). Every user
// message renders as `<user>…</user>`, so a registered command that travelled that way was
// answered as chat. A lone user message that *is* one of those commands therefore travels
// as the command line alone, and everything else keeps the wrapped render the lineage keys
// and the replay check hash.
//
// These call `transcript` and `followUp` directly: both are pure functions of the prompt,
// so no fake runtime is needed to pin what a follow-up sends.

import { describe, expect, test } from "bun:test"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { followUp, transcript } from "../src/model/prompt.ts"

/** A request of plain user messages, as OpenCode sends one. */
function users(...texts: string[]): LanguageModelV3Prompt {
  return texts.map((text) => ({ role: "user", content: [{ type: "text", text }] }))
}

/** The rendered blocks `followUp` is handed for a request: one per user message. */
function delivered(prompt: LanguageModelV3Prompt): ReadonlyArray<string> {
  return transcript(prompt).users
}

describe("a follow-up that is one of Vibe's commands", () => {
  test.each([
    [["/usage"], "/usage"],
    // Vibe lowercases the name before it looks it up, so the user's own case travels.
    [["/MCP status"], "/MCP status"],
    [["/reload"], "/reload"],
    // The message's own padding is not part of the command: Vibe strips it either way.
    [["  /log  "], "/log"],
    // A label the render added is not something the user typed: it goes with the wrapper,
    // and the command line is all that travels.
    [["/mcp status\n[attachment: text/markdown]"], "/mcp status"],
    // Nor is a blank line below it: nothing on it is lost with the wrapper.
    [["/log\n"], "/log"],
  ])("%p is sent as %p", (texts, sent) => {
    expect(followUp(delivered(users(...texts)))).toBe(sent)
  })

  test("an attachment label under a command is dropped, not read as an argument", () => {
    // `/mcp status [attachment: text/markdown]` would be an argument no command handler
    // reads, and the label is a render artefact rather than something the user typed.
    const attached: LanguageModelV3Prompt = [
      {
        role: "user",
        content: [
          { type: "text", text: "/mcp status" },
          { type: "file", mediaType: "text/markdown", data: "" },
        ],
      },
    ]
    const blocks = delivered(attached)
    expect(blocks[0]).toContain("[attachment: text/markdown]")
    expect(followUp(blocks)).toBe("/mcp status")
  })
})

describe("a follow-up that is not a command Vibe runs", () => {
  test.each([
    // OpenCode runs this one itself, so its text must stay text.
    ["/compact", ["/compact"], "<user>\n/compact\n</user>"],
    // A name that only starts with a registered one is a different name.
    ["/usage-notes", ["/usage-notes"], "<user>\n/usage-notes\n</user>"],
    ["hello /usage", ["hello /usage"], "<user>\nhello /usage\n</user>"],
    ["hello\n/usage", ["hello\n/usage"], "<user>\nhello\n/usage\n</user>"],
    // Two messages delivered together are one prompt, so no single line opens it.
    ["/usage then hello", ["/usage", "hello"], "<user>\n/usage\n</user>\n<user>\nhello\n</user>"],
    // A second line the user typed is not an argument any command handler reads, so
    // sending the command alone would answer the first line and drop the rest.
    ["/log\nexplain this", ["/log\nexplain this"], "<user>\n/log\nexplain this\n</user>"],
  ])("%s stays inside the render it belongs to", (_why, texts, wrapped) => {
    expect(followUp(delivered(users(...texts)))).toBe(wrapped)
  })
})

describe("the seed a first prompt carries", () => {
  /** A first prompt with `content`, whose system block holds the note alone. */
  function noted(name: string, content: string | ReadonlyArray<{ readonly type: "text"; readonly text: string }>) {
    return {
      name,
      prompt: [
        { role: "system", content },
        { role: "user", content: [{ type: "text", text: "hello" }] },
      ],
      note: "NOTE",
      seed: [
        "<opencode-transcript>",
        "<opencode-system>",
        "NOTE",
        "</opencode-system>",
        "<user>",
        "hello",
        "</user>",
        "</opencode-transcript>",
      ].join("\n"),
    }
  }

  /**
   * These are the bytes the renderer produced before it was made lazy, captured from it.
   * A seed is what a Vibe session is started with, and a replay is proven against it
   * (§3.1), so its exact shape is a contract: deferring the work must change what is read
   * and when, never what is written.
   */
  const CASES: ReadonlyArray<{ readonly name: string; readonly prompt: readonly unknown[]; readonly note?: string; readonly seed: string }> = [
    {
      name: "a system message, a tool call and its result, and two user messages",
      prompt: [
        { role: "system", content: "You are OpenCode." },
        { role: "user", content: [{ type: "text", text: "hello" }] },
        { role: "assistant", content: [{ type: "text", text: "hi" }] },
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: "c1", toolName: "read_file", input: { path: "a.ts" } }],
        },
        {
          role: "tool",
          content: [{ type: "tool-result", toolCallId: "c1", toolName: "read_file", output: { type: "text", value: "ok" } }],
        },
        { role: "user", content: [{ type: "text", text: "again" }] },
      ],
      seed: [
        "<opencode-transcript>",
        "<opencode-system>",
        "You are OpenCode.",
        "</opencode-system>",
        "<user>",
        "hello",
        "</user>",
        "<assistant>",
        "hi",
        "</assistant>",
        "<assistant>",
        '<tool-call id="c1" name="read_file">',
        '{"path":"a.ts"}',
        "</tool-call>",
        "</assistant>",
        "<tool>",
        '<tool-result id="c1" name="read_file">',
        '{"type":"text","value":"ok"}',
        "</tool-result>",
        "</tool>",
        "<user>",
        "again",
        "</user>",
        "</opencode-transcript>",
      ].join("\n"),
    },
    {
      name: "system content as parts, and one attachment the runtime takes and one it does not",
      prompt: [
        { role: "system", content: [{ type: "text", text: "first" }, { type: "text", text: "second" }] },
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            { type: "file", mediaType: "image/png", data: "AAAA" },
            { type: "file", mediaType: "text/markdown", data: "notes" },
          ],
        },
      ],
      seed: [
        "<opencode-transcript>",
        "<opencode-system>",
        "first",
        "second",
        "</opencode-system>",
        "<user>",
        "look",
        "[attachment: image/png]",
        "[attachment: text/markdown]",
        "</user>",
        "</opencode-transcript>",
      ].join("\n"),
    },
    noted("an empty system message, which the note alone fills", ""),
    noted("a system message with two empty text parts, which the note alone fills", [
      { type: "text", text: "" },
      { type: "text", text: "" },
    ]),
    {
      name: "a reasoning part, an approval and a JSON tool result with no system message",
      prompt: [
        { role: "assistant", content: [{ type: "reasoning", text: "thinking", signature: "x" }] },
        { role: "assistant", content: [{ type: "tool-approval-response", approvalId: "a1", approved: true }] },
        {
          role: "tool",
          content: [{ type: "tool-result", toolCallId: "c2", toolName: "bash", output: { type: "json", value: { code: 0 } } }],
        },
        { role: "user", content: [{ type: "text", text: "done" }] },
      ],
      seed: [
        "<opencode-transcript>",
        "<assistant>",
        '<tool-approval id="a1" approved="true">',
        "</tool-approval>",
        "</assistant>",
        "<tool>",
        '<tool-result id="c2" name="bash">',
        '{"type":"json","value":{"code":0}}',
        "</tool-result>",
        "</tool>",
        "<user>",
        "done",
        "</user>",
        "</opencode-transcript>",
      ].join("\n"),
    },
  ]

  test.each(CASES.map((entry) => [entry.name, entry] as const))("%s", (_name, entry) => {
    // SAFETY: each fixture is a prompt in the shape the host sends, including the
    // `tool-approval-response` part this provider's `textOf` renders.
    const prompt = entry.prompt as LanguageModelV3Prompt
    expect(transcript(prompt, undefined, entry.note).seed).toBe(entry.seed)
  })

  test("a later turn does not render what only the seed reads", () => {
    // `turn()` reads the users, their images and their keys on every request; the system,
    // assistant and tool blocks are only ever read when a seed is built. A later turn that
    // paid for them was rendering a transcript it then threw away.
    let reads = 0
    // The assistant message's one part is a getter, so reading the block at all is visible.
    const content: Array<{ type: "text"; text: string }> = []
    Object.defineProperty(content, 0, {
      enumerable: true,
      get() {
        reads += 1
        return { type: "text", text: "answer" }
      },
    })
    const prompt: LanguageModelV3Prompt = [
      { role: "system", content: "seed only" },
      { role: "user", content: [{ type: "text", text: "hello" }] },
      { role: "assistant", content },
    ]
    const rendered = transcript(prompt)
    expect(rendered.users).toHaveLength(1)
    expect(rendered.keys).toHaveLength(1)
    expect(rendered.userImages).toHaveLength(1)
    expect(reads).toBe(0)

    // Read once, and remembered: the seed is a value every caller may ask for again.
    const seed = rendered.seed
    expect(seed).toContain("seed only")
    expect(seed).toContain("answer")
    expect(rendered.seed).toBe(seed)
    expect(reads).toBe(1)
  })
})

describe("the note a seed opens with", () => {
  // The note is the plugin's own words, not something the user typed: it opens the system
  // block and never a user block, so what the lineage check hashes — the rendered user
  // messages — is byte for byte the same with and without it (§3.4, §4.6). The text itself
  // is asserted where a seed is sent, against the exact prompt the fake receives.
  const NOTE = "You are a model inside a host."

  const prompt: LanguageModelV3Prompt = [
    { role: "system", content: "You are OpenCode." },
    { role: "user", content: [{ type: "text", text: "hello" }] },
    { role: "user", content: [{ type: "text", text: "again" }] },
  ]

  test.each([
    ["a note", NOTE],
    ["a note of several lines", "ONE LINE\nANOTHER LINE"],
  ])("%s leaves the lineage keys and user blocks untouched", (_what, note) => {
    const bare = transcript(prompt)
    const noted = transcript(prompt, undefined, note)
    expect(noted.keys).toEqual(bare.keys)
    expect(noted.users).toEqual(bare.users)
    expect(noted.userImages).toEqual(bare.userImages)
    // It is inside the system block, ahead of what OpenCode forwarded.
    expect(noted.seed.startsWith(`<opencode-transcript>\n<opencode-system>\n${note}\nYou are OpenCode.\n`)).toBe(true)
  })

  test("an empty system message still gets a block, and the note is all it holds", () => {
    // 0.1.1 rendered that block with an empty body and this keeps its shape: the tags, and
    // now the note where the body was. Dropping the block would drop the only words that
    // say where the model runs.
    const rendered = transcript(
      [
        { role: "system", content: "" },
        { role: "user", content: [{ type: "text", text: "hello" }] },
      ],
      undefined,
      NOTE,
    )
    expect(rendered.seed).toBe(
      ["<opencode-transcript>", "<opencode-system>", NOTE, "</opencode-system>", "<user>", "hello", "</user>", "</opencode-transcript>"].join(
        "\n",
      ),
    )
  })
})

describe("a seed whose request carries no system message", () => {
  // A subagent session can reach the provider with no system message at all. In "opencode" mode
  // the note is the only place a session learns that a call goes through `run_typescript`, so the
  // seed owes it one; measured 2026-12-20, two children seeded bare invented tool denials.
  test("carries the note when the mode owes it one", () => {
    const seed = transcript(users("one"), undefined, "NOTE-LINE", undefined, true).seed
    expect(seed).toContain("<opencode-system>")
    expect(seed).toContain("NOTE-LINE")
    expect(seed.indexOf("<opencode-system>")).toBeLessThan(seed.indexOf("<user>"))
  })

  test("still carries none without that obligation", () => {
    const seed = transcript(users("one"), undefined, "NOTE-LINE").seed
    expect(seed).not.toContain("NOTE-LINE")
    expect(seed).not.toContain("<opencode-system>")
  })

  test("does not add a second block when the request carried one", () => {
    const prompt: LanguageModelV3Prompt = [
      { role: "system", content: "HOST-SYSTEM" },
      { role: "user", content: [{ type: "text", text: "one" }] },
    ]
    const seed = transcript(prompt, undefined, "NOTE-LINE", undefined, true).seed
    expect(seed).toContain("HOST-SYSTEM")
    expect(seed).toContain("NOTE-LINE")
    expect(seed.split("<opencode-system>").length - 1).toBe(1)
  })
})
