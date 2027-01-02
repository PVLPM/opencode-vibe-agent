// The `<opencode-system>` block beyond a Vibe session's first prompt (ARCHITECTURE §3.2,
// §3.3): OpenCode applies the agent role and instructions on every request, so a session
// whose system content changed receives the new block and is told it replaces the earlier
// one, and a session Vibe compacted receives the block once more. Neither a change nor a
// compaction restarts the session, and a turn that changes nothing carries no block at all.

import { describe, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { Effect, Fiber } from "effect"
import type { LanguageModelV3FunctionTool, LanguageModelV3Prompt } from "@ai-sdk/provider"
import { bridgeNote, STORAGE_SESSION, VIBE_IDENTITY } from "../src/config.ts"
import { SYSTEM_REPLACES } from "../src/model/prompt.ts"
import { compactionAnswer } from "../src/plugin.ts"
import { conversation, harness, text, toolCalls, toolResults, userPrompt, waitFor, type Harness } from "./lib/harness.ts"

const SYSTEM = "You are OpenCode."

/** The block a re-sent system message opens with, after the tag. */
const REOPENED = `<opencode-system>\n${SYSTEM_REPLACES}\n`

/** A request as OpenCode sends it: the system content, then the visible conversation. */
function request(system: string, ...texts: string[]): LanguageModelV3Prompt {
  return [{ role: "system", content: system }, ...conversation(...texts)]
}

/** The visible context hook's user messages, with the ids a revert boundary names. */
function context(...texts: string[]) {
  return texts.map((text, index) => ({
    id: `m${index + 1}`,
    role: "user" as const,
    content: [{ type: "text" as const, text }],
  }))
}

/** The latest prompt carried the block, and the note that names the session's tools. */
function expectBlock(h: Harness, system: string): void {
  const sent = h.prompts().at(-1) ?? ""
  expect(sent).toContain("<opencode-system>")
  expect(sent).toContain(system)
  expect(sent).toContain("Your other tools (`read_file`")
}

/** The edited first message was delivered with its block, and no other reply was expected. */
async function expectEditedReply(
  h: Harness,
  parts: Awaited<ReturnType<Harness["drive"]>>,
): Promise<void> {
  expectBlock(h, SYSTEM)
  expect(h.prompts().at(-1)!.endsWith("<user>\none edited\n</user>")).toBe(true)
  expect(text(parts)).toBe("b")
  await h.dispose()
}

/** Undoes the second turn of `twoSystemTurns` and sends it again, edited. */
async function undoSecondAndEdit(h: Harness): Promise<void> {
  h.sessions.revertStaged({ sessionID: "session-1", to: "m2" })
  await h.sessions.reverted({ sessionID: "session-1", to: "m2" })
  await h.drive({ prompt: request(SYSTEM, "one", "two edited") })
}

/** Two delivered turns, the second under `secondSystem`, for the later-message undo cases. */
async function twoSystemTurns(secondSystem = SYSTEM): Promise<Harness> {
  const h = harness(
    { turns: [[{ text: "a" }], [{ text: "b" }], [{ text: "c" }], [{ text: "d" }]] },
  )
  await h.ready()
  h.sessions.observeContext("session-1", context("one"))
  await h.drive({ prompt: request(SYSTEM, "one") })
  h.sessions.observeContext("session-1", context("one", "two"))
  await h.drive({ prompt: request(secondSystem, "one", "two") })
  return h
}

/**
 * A request whose system message carries OpenCode's text parts, a shape the provider's prompt
 * type does not model for the system role but `RequestContent` accepts.
 */
function partsRequest(parts: readonly string[], ...texts: string[]): LanguageModelV3Prompt {
  const content: unknown = parts.map((text) => ({ type: "text", text }))
  // SAFETY: OpenCode may send system content as text parts; `RequestContent` reads both shapes,
  // so the provider type's string-only system role is narrower than the request this sends.
  const system = { role: "system", content } as LanguageModelV3Prompt[number]
  return [system, ...conversation(...texts)]
}

/** A request carrying two system messages, as a host with two instruction layers sends one. */
function layered(first: string, second: string, ...texts: string[]): LanguageModelV3Prompt {
  return [
    { role: "system", content: first },
    { role: "system", content: second },
    ...conversation(...texts),
  ]
}

/** Drives turns `from`..`count` of one session, each adding one user message, under `system`. */
async function driveTurns(h: Harness, count: number, system = SYSTEM, from = 1): Promise<void> {
  const texts = ["one", "two", "three", "four"]
  for (let turn = from; turn <= count; turn += 1) {
    await h.drive({ prompt: request(system, ...texts.slice(0, turn)) })
  }
}

/** Nothing compacted, so turn three carried the message alone and no note was written. */
function expectNoResend(h: Harness): void {
  expect(h.prompts()[2]).toBe("<user>\nthree\n</user>")
  expect(h.events.some((entry) => entry.event === "system.resent")).toBe(false)
}

/** The prompts after a completed compaction: the block returns once, then only the user message. */
function expectCompactedResend(h: Harness, blockText: string): void {
  const sent = h.prompts()
  expect(sent[2]!.startsWith(REOPENED)).toBe(true)
  expect(sent[2]).toContain(blockText)
  expect(sent[2]!.endsWith("<user>\nthree\n</user>")).toBe(true)
  expect(sent[3]).toBe("<user>\nfour\n</user>")
  // Once: the completion is the count, and the start beside it is not a second one.
  expect(h.events.filter((entry) => entry.event === "system.resent")).toMatchObject([
    { data: { reason: "compacted", replaces: true } },
  ])
}

/** The changed tool list sends one replacing note block, then an unchanged turn sends none. */
function expectToolNoteChange(h: Harness): void {
  const sent = h.prompts()
  expect(sent[1]!.startsWith(REOPENED)).toBe(true)
  expect(sent[1]).toContain("`shell` (not `bash`")
  expect(sent[1]).not.toContain("`read` (not `read_file`)")
  expect(sent[1]!.endsWith("<user>\ntwo\n</user>")).toBe(true)
  expect(sent[2]).toBe("<user>\nthree\n</user>")
}

/** A four-turn session whose second response carries one completed compaction checkpoint. */
function compacting(): Harness {
  return checkpointed(
    { status: "completed", rawOutput: { summaryLength: 40 } },
  )
}

/** A full seed, a bare follow-up, and then the full block again. */
async function driveFullBareFull(h: Harness): Promise<void> {
  await h.drive({ prompt: request(SYSTEM, "one") })
  await h.drive({ prompt: conversation("one", "two") })
  await h.drive({ prompt: request(SYSTEM, "one", "two", "three") })
}

/** What each `system.resent` note said, in order: the reason and whether a block was replaced. */
function resent(h: Harness): unknown[] {
  return h.events
    .filter((entry) => entry.event === "system.resent")
    .map((entry) => ({ reason: entry.data?.reason, replaces: entry.data?.replaces }))
}

/** One host tool, as `options.tools` carries it: only the name reaches the note. */
function tool(name: string): LanguageModelV3FunctionTool {
  return { type: "function", name, description: `${name} tool`, inputSchema: { type: "object", properties: {} } }
}

/** The row this plugin wrote for the session, as a case reads it back. */
function stored(h: Harness): { readonly seen?: { readonly count?: number } } | undefined {
  // SAFETY: the row is this plugin's own, written through the same storage the harness holds.
  return h.storage.values.get(STORAGE_SESSION + "session-1") as
    | { readonly seen?: { readonly count?: number } }
    | undefined
}

/**
 * Runs the plugin's compaction hook on the messages OpenCode summarized, as the host does
 * before it stores a summary: Vibe's `/compact` is sent and its summary captured.
 */
async function compacted(h: Harness, ...texts: string[]): Promise<void> {
  const messages = texts.map((text) => ({ role: "user" as const, content: [{ type: "text" as const, text }] }))
  await Effect.runPromise(compactionAnswer(h.sessions)({ sessionID: "session-1", messages }))
}

/** Four scripted turns and a `/compact` summary, for the cases that compact. */
function scripted(): Harness {
  return harness({
    turns: [[{ text: "a" }], [{ text: "b" }], [{ text: "c" }], [{ text: "d" }]],
    compact: { summary: "Vibe remembered one." },
  })
}

/**
 * A session seeded with `SYSTEM` whose second turn carries Vibe's automatic compaction
 * checkpoint: the start while the summary runs, then the terminal update this case names. No
 * terminal update leaves a checkpoint that only started.
 */
function checkpointed(
  terminal?: { readonly status?: string; readonly carrier?: "tool_call" | "tool_call_update"; readonly rawOutput?: unknown },
  options: Parameters<typeof harness>[1] = {},
): Harness {
  return harness(
    {
      turns: [
        [{ text: "a" }],
        [
          { checkpoint: { id: "cp-1" } },
          ...(terminal === undefined ? [] : [{ checkpoint: { id: "cp-1", ...terminal } }]),
          { text: "b" },
        ],
        [{ text: "c" }],
        [{ text: "d" }],
      ],
    },
    options,
  )
}

describe("the system block after a session's first prompt", () => {
  test("the first prompt carries it, without claiming to replace anything", async () => {
    const h = scripted()
    await h.drive({ prompt: request(SYSTEM, "one") })
    const sent = h.prompts()[0]!
    expect(sent.startsWith("<opencode-transcript>\n<opencode-system>\n")).toBe(true)
    expect(sent).toContain(SYSTEM)
    expect(sent).not.toContain(SYSTEM_REPLACES)
    await h.dispose()
  })

  test("the same system content on the next turn carries no block", async () => {
    const h = scripted()
    await h.drive({ prompt: request(SYSTEM, "one") })
    await h.drive({ prompt: request(SYSTEM, "one", "two") })
    const sent = h.prompts()
    expect(sent[0]).toContain(SYSTEM)
    // Vibe already holds the block, so the second prompt is the message alone.
    expect(sent[1]).toBe("<user>\ntwo\n</user>")
    expect(h.events.some((entry) => entry.event === "system.resent")).toBe(false)
    await h.dispose()
  })

  test(
    "changed system content is sent again and says it replaces the earlier one",
    async () => {
      const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]] })
      await h.ready()
      await h.drive({ prompt: request(SYSTEM, "one") })
      await h.drive({ prompt: request("You are the research subagent.", "one", "two") })
      const sent = h.prompts()[1]!
      expect(sent.startsWith(REOPENED)).toBe(true)
      expect(sent).toContain("You are the research subagent.")
      expect(sent).not.toContain(SYSTEM)
      expect(sent.endsWith("<user>\ntwo\n</user>")).toBe(true)
      // The block changed, not the history: the same child, the same Vibe session, and the
      // delivered lineage still counts both messages.
      expect(h.entries("start")).toHaveLength(1)
      expect(stored(h)?.seen?.count).toBe(2)
      // A change is the reason, and the session did receive the block it replaces.
      expect(resent(h)).toEqual([{ reason: "changed", replaces: true }])
      await h.dispose()
    },
  )

  test("a refused turn does not consume the block, so the retry still carries it", async () => {
    const h = harness({
      // -32602 is JSON-RPC rejecting the request itself: nothing ran, nothing was read.
      turns: [[{ text: "a" }], [{ failPrompt: "the turn was refused", failCode: -32602 }], [{ text: "b" }]],
      silent: true,
    })
    await h.drive({ prompt: request(SYSTEM, "one") })
    const changed = "You are the research subagent."
    const refused = await h.settle({ prompt: request(changed, "one", "two") })
    expect(String(refused.error)).toContain("the turn was refused")
    // A turn Vibe refused sent nothing, so it has nothing to report either.
    expect(resent(h)).toEqual([])

    // The session never received the new block, so the retry announces it again.
    await h.drive({ prompt: request(changed, "one", "two") })
    expect(h.prompts().at(-1)!.startsWith(REOPENED)).toBe(true)
    expect(resent(h)).toEqual([{ reason: "changed", replaces: true }])
    await h.dispose()
  })

  test("a reseed records the block, so the turn after it carries none", async () => {
    const h = scripted()
    await h.drive({ prompt: request(SYSTEM, "one") })
    // An edited first message is a new lineage: its seed carries the block again.
    await h.drive({ prompt: request(SYSTEM, "uno", "two") })
    expect(h.prompts()[1]!.startsWith("<opencode-transcript>\n<opencode-system>\n")).toBe(true)
    await h.drive({ prompt: request(SYSTEM, "uno", "two", "three") })
    expect(h.prompts()[2]).toBe("<user>\nthree\n</user>")
    await h.dispose()
  })

  test("two system messages arrive in one announced block", async () => {
    const h = scripted()
    await h.drive({ prompt: layered(SYSTEM, "Second layer: write tests.", "one") })
    await h.drive({ prompt: layered(SYSTEM, "Second layer: run the tests.", "one", "two") })
    const sent = h.prompts()[1]!
    // One wrapper, so one sentence announces what replaced the earlier block.
    expect(sent.split("<opencode-system>")).toHaveLength(2)
    expect(sent.split("</opencode-system>")).toHaveLength(2)
    expect(sent.split(SYSTEM_REPLACES)).toHaveLength(2)
    expect(sent).toContain("Second layer: run the tests.")
    expect(sent).not.toContain("write tests")
    await h.dispose()
  })

  test("a re-sent block points the skill catalogue at the bridged loader too", async () => {
    const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]] }, { hostTools: [] })
    await h.ready()
    const catalogue = [
      "Use the skill tool to load a skill when a task matches its description.",
      "<available_skills>",
      "  <skill>",
      "    <id>vibe-agent-host-tools</id>",
      "  </skill>",
      "</available_skills>",
    ].join("\n")
    await h.drive({ prompt: request(catalogue, "one"), tools: [tool("skill")] })
    await h.drive({ prompt: request(`${catalogue}\nMore rules.`, "one", "two"), tools: [tool("skill")] })
    const sent = h.prompts()[1]!
    // The re-send carries the same rewritten catalogue the seed carries: the child has no
    // `skill` tool of its own (ARCHITECTURE §4.6), and a bridged one is reached from a
    // `run_typescript` program rather than by a top-level call.
    expect(sent.startsWith(REOPENED)).toBe(true)
    expect(sent).toContain("Load a listed skill by awaiting `tools.mcp_opencode_host.skill({ id: '<skill id>' })` in `run_typescript`.")
    expect(sent).toContain("Use the `tools.mcp_opencode_host.skill({ id })` call to load a skill")
    expect(sent).not.toContain("Use the skill tool")
    await h.dispose()
  })

  test("a reordered tool list is not a change", async () => {
    const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]] }, { hostTools: [] })
    await h.ready()
    await h.drive({ prompt: request(SYSTEM, "one"), tools: [tool("read"), tool("shell")] })
    await h.drive({ prompt: request(SYSTEM, "one", "two"), tools: [tool("shell"), tool("read")] })
    // The note names the same set, so the block it belongs to did not change.
    expect(h.prompts()[1]).toBe("<user>\ntwo\n</user>")
    await h.dispose()
  })

  test("a changed block is not sent a third time when nothing changed after it", async () => {
    const h = scripted()
    const changed = "You are the research subagent."
    await driveTurns(h, 1)
    await driveTurns(h, 3, changed, 2)
    const sent = h.prompts()
    expect(sent[1]!.startsWith(REOPENED)).toBe(true)
    expect(sent[2]).toBe("<user>\nthree\n</user>")
    await h.dispose()
  })
})

describe("the system block after a Vibe compaction", () => {
  test("the next prompt carries it once, and the one after does not", async () => {
    const h = scripted()
    await h.drive({ prompt: request(SYSTEM, "one") })
    await h.drive({ prompt: request(SYSTEM, "one", "two") })
    await compacted(h, "one", "two")
    await h.drive({ prompt: request(SYSTEM, "one", "two", "three") })
    await h.drive({ prompt: request(SYSTEM, "one", "two", "three", "four") })
    const sent = h.prompts()
    expect(sent.filter((prompt) => prompt === "/compact")).toHaveLength(1)
    // The compaction may have dropped the block, so the very next prompt restores it.
    const after = sent[3]!
    expect(after.startsWith(REOPENED)).toBe(true)
    expect(after).toContain(SYSTEM)
    expect(after.endsWith("<user>\nthree\n</user>")).toBe(true)
    expect(sent[4]).toBe("<user>\nfour\n</user>")
    // Exactly one: the hook's `/compact` counted once, and the turn that carried the block
    // after it did not count again.
    expect(h.events.filter((entry) => entry.event === "system.resent")).toMatchObject([
      { data: { reason: "compacted", replaces: true } },
    ])
    // Still one Vibe session: a compaction is not a lineage boundary.
    expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(1)
    await h.dispose()
  })

  test(
    "a successful compaction checkpoint re-sends the block once, and is no part",
    async () => {
      const h = checkpointed(
        {
          status: "completed",
          rawOutput: { summaryLength: 40, oldSessionId: "vibe-1", newSessionId: "vibe-2" },
        },
      )
      await h.ready()
      await driveTurns(h, 1)
      const parts = await h.drive({ prompt: request(SYSTEM, "one", "two") })
      // A wire-shape guard, not this branch's proof: `track` would drop the checkpoint anyway,
      // because it carries no `_meta.tool_name`. The re-send asserted below is what proves the
      // branch ran.
      expect(toolCalls(parts)).toEqual([])
      expect(toolResults(parts)).toEqual([])
      await driveTurns(h, 4, SYSTEM, 3)
      expectCompactedResend(h, SYSTEM)
      await h.dispose()
    },
  )

  test.each([
    ["a checkpoint that only started", undefined],
    [
      "a completion that failed",
      { status: "completed", rawOutput: { outcome: "failed", error: { code: "compaction_failed" } } },
    ],
    ["a completion that was cancelled", { status: "completed", rawOutput: { outcome: "cancelled" } }],
    [
      "a completion carrying an error",
      { status: "completed", rawOutput: { summaryLength: 0, error: { code: "compaction_failed" } } },
    ],
  ] as const)("%s re-sends nothing", async (_label, terminal) => {
    const h = checkpointed(terminal)
    await driveTurns(h, 3)
    // Nothing emptied the context, so the block the seed carried is still the one Vibe holds.
    expectNoResend(h)
    await h.dispose()
  })

  test("a completion delivered twice counts once", async () => {
    const delivered = [
      { checkpoint: { id: "cp-1" } },
      { checkpoint: { id: "cp-1", status: "completed", rawOutput: { summaryLength: 40 } } },
    ]
    const h = harness({
      turns: [[{ text: "a" }], [...delivered, { text: "b" }], [...delivered, { text: "c" }], [{ text: "d" }]],
    })
    await driveTurns(h, 4)
    const sent = h.prompts()
    // One checkpoint, one restored block: the same completion arriving a second time is not a
    // second compaction (§3.3).
    expect(sent[2]!.startsWith(REOPENED)).toBe(true)
    expect(sent[3]).toBe("<user>\nfour\n</user>")
    expect(h.events.filter((entry) => entry.event === "system.resent")).toHaveLength(1)
    await h.dispose()
  })

  test("a completed checkpoint in the replay shape does not count", async () => {
    const h = checkpointed({
      status: "completed",
      carrier: "tool_call",
      rawOutput: { summaryLength: 40, oldSessionId: "vibe-1", newSessionId: "vibe-2" },
    })
    await driveTurns(h, 3)
    // This models the shape a `session/load` replay carries rather than performing a load: one
    // `tool_call` with the row's end status and its details in `rawInput`
    // (`vibe/acp/session_updates.py:142-158`), never a completion update. Only a completion
    // counts, so nothing here owes a re-send.
    expectNoResend(h)
    await h.dispose()
  })

  test("a compaction during the turn that sent the block still owes the next prompt", async () => {
    const h = harness({
      turns: [
        [{ text: "a" }],
        [
          { checkpoint: { id: "cp-1" } },
          {
            checkpoint: {
              id: "cp-1",
              status: "completed",
              rawOutput: { outcome: "compacted", summaryLength: 12 },
            },
          },
          { text: "b" },
        ],
        [{ text: "c" }],
        [{ text: "d" }],
      ],
    })
    const changed = "You are the research subagent."
    await driveTurns(h, 1)
    // The block changed on this turn, so this turn sends it — and the compaction that may drop
    // it runs while this same turn is live, after the block was written into the prompt.
    await driveTurns(h, 4, changed, 2)
    const sent = h.prompts()
    expect(sent[1]!.startsWith(REOPENED)).toBe(true)
    expect(sent[2]!.startsWith(REOPENED)).toBe(true)
    expect(sent[3]).toBe("<user>\nfour\n</user>")
    await h.dispose()
  })

  test("a command prompt stays the command alone, and the block follows on the next one", async () => {
    const h = scripted()
    await h.drive({ prompt: request(SYSTEM, "one") })
    await compacted(h, "one")
    await h.drive({ prompt: request(SYSTEM, "one", "/usage") })
    await h.drive({ prompt: request(SYSTEM, "one", "/usage", "two") })
    const sent = h.prompts()
    // Vibe runs a command only when the prompt opens with it (§3.2).
    expect(sent.at(-2)).toBe("/usage")
    expect(sent.at(-1)!.startsWith(REOPENED)).toBe(true)
    await h.dispose()
  })

  /** A `compact` limit reached once: the first `/compact` times out, the next has no limit. */
  function compactLimitOnce(ms: number): (step: string) => number | undefined {
    let hit = false
    return (step) => {
      if (step !== "compact" || hit) return undefined
      hit = true
      return ms
    }
  }

  /** The seed's `/compact` timed out without compacting, leaving the block possibly lost. */
  async function seededThenTimedOut(h: Harness): Promise<void> {
    await h.drive({ prompt: request(SYSTEM, "one") })
    await compacted(h, "one")
    expect(h.events.some((entry) => entry.event === "session.compacted")).toBe(false)
  }

  /** The prompt at `index` sends the block again; the one after it carries none. */
  function expectBlockResentAfterLimit(h: Harness, index: number): void {
    const sent = h.prompts()
    expect(sent[index]!.startsWith(REOPENED)).toBe(true)
    expect(sent[index]).toContain(SYSTEM)
    expect(sent[index]!.endsWith("<user>\ntwo\n</user>")).toBe(true)
    expect(sent[index + 1]).toBe("<user>\nthree\n</user>")
    expect(resent(h)).toEqual([{ reason: "changed", replaces: true }])
  }

  test("a /compact that reached its limit sends the block again on the next prompt", async () => {
    const h = harness(
      { hangOnce: ["session/prompt=/compact"], turns: [[{ text: "a" }], [{ text: "b" }], [{ text: "c" }]] },
      { limit: compactLimitOnce(500) },
    )
    await seededThenTimedOut(h)
    await h.drive({ prompt: request(SYSTEM, "one", "two") })
    await h.drive({ prompt: request(SYSTEM, "one", "two", "three") })
    // The timed-out `/compact` may still have compacted on disk, so the next prompt carries the block.
    expectBlockResentAfterLimit(h, 2)
    await h.dispose()
  }, 30_000)

  test("a mirror that reached its limit sends the block again with the retried message", async () => {
    const checkpoint = "<conversation-checkpoint>\nEarlier work.\n</conversation-checkpoint>"
    const h = harness(
      { hang: ["session/prompt=/compact"], turns: [[{ text: "a" }], [{ text: "b" }], [{ text: "c" }]] },
      { compaction: false, limit: compactLimitOnce(500) },
    )
    await seededThenTimedOut(h)
    await h.drive({ prompt: request(SYSTEM, checkpoint, "two") })
    await h.drive({ prompt: request(SYSTEM, checkpoint, "two", "three") })
    expect(h.prompts()[1]).toBe("/compact")
    // The retried message carries the block: the mirror that timed out may have dropped it.
    expectBlockResentAfterLimit(h, 2)
    await h.dispose()
  }, 30_000)

  /** What the host's compaction hook carries, as the plugin reads and answers it. */
  interface CompactEvent {
    readonly sessionID: string
    readonly messages: ReadonlyArray<{
      readonly role: string
      readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>
    }>
    result?: { summary: string }
  }
  interface AbortScript {
    readonly hangOnce?: readonly string[]
    readonly compact?: { readonly hold?: boolean; readonly deaf?: boolean }
  }
  const aborted: ReadonlyArray<{
    readonly label: string
    readonly script: AbortScript
    readonly options: Parameters<typeof harness>[1]
    readonly forgotten: boolean
  }> = [
    {
      label: "limit after abort",
      script: { hangOnce: ["session/prompt=/compact"] },
      options: { cancelSettleMs: 2_000, limit: compactLimitOnce(300) },
      forgotten: true,
    },
    {
      label: "retired after abort",
      script: { compact: { hold: true, deaf: true } },
      options: { cancelSettleMs: 100 },
      forgotten: true,
    },
    {
      label: "cancelled in time",
      script: { compact: { hold: true } },
      options: { cancelSettleMs: 2_000 },
      forgotten: false,
    },
  ]
  const NOTE = `${VIBE_IDENTITY}\n${bridgeNote([])}`
  const BLOCK = `<opencode-system>\n${SYSTEM_REPLACES}\n${NOTE}\n${SYSTEM}\n</opencode-system>`
  const NEXT = `${BLOCK}\n\n<user>\ntwo\n</user>`
  test.each(aborted)("an aborted compaction: $label", async ({ script, options, forgotten }) => {
    const h = harness(
      { turns: [[{ text: "a" }], [{ text: "b" }]], ...script },
      options,
    )
    try {
      await h.drive({ prompt: request(SYSTEM, "one"), tools: [] })
      const event: CompactEvent = {
        sessionID: "session-1",
        messages: [{ role: "user", content: [{ type: "text", text: "one" }] }],
      }
      const hook = compactionAnswer(h.sessions)(event)
      const fiber = Effect.runFork(hook)
      await waitFor(() => (h.prompts().includes("/compact") ? true : undefined))
      await Effect.runPromise(Fiber.interrupt(fiber))
      await waitFor(() => (event.result !== undefined ? true : undefined))
      await h.drive({ prompt: request(SYSTEM, "one", "two"), tools: [] })
      expect(h.prompts().at(-1)).toBe(forgotten ? NEXT : "<user>\ntwo\n</user>")
    } finally {
      await h.dispose()
    }
  }, 30_000)
})

describe("a session whose requests carry no system message", () => {
  /** Four scripted turns for a session that never sends a system message. */
  function bare(): Harness {
    return harness(
      { turns: [[{ text: "a" }], [{ text: "b" }], [{ text: "c" }], [{ text: "d" }]] },
    )
  }

  test("the seed carries the note, and an ordinary later turn repeats nothing", async () => {
    const h = bare()
    await h.ready()
    await h.drive({ prompt: userPrompt("one") })
    await h.drive({ prompt: conversation("one", "two") })
    const sent = h.prompts()
    // The seed's leading block is the note, since the request carried no system message.
    expect(sent[0]!.startsWith(`<opencode-transcript>\n<opencode-system>\n${VIBE_IDENTITY}\n`)).toBe(true)
    // The seed recorded that block, so the next ordinary turn carries only its user message.
    expect(sent[1]).toBe("<user>\ntwo\n</user>")
    expect(h.events.some((entry) => entry.event === "system.resent")).toBe(false)
    await h.dispose()
  })

  test("a completed compaction re-sends the note once", async () => {
    const h = compacting()
    await h.ready()
    await h.drive({ prompt: userPrompt("one") })
    await h.drive({ prompt: conversation("one", "two") })
    await h.drive({ prompt: conversation("one", "two", "three") })
    await h.drive({ prompt: conversation("one", "two", "three", "four") })
    expectCompactedResend(h, VIBE_IDENTITY)
    await h.dispose()
  })

  test("a changed tool list sends the changed note once", async () => {
    const h = bare()
    await h.ready()
    await h.drive({ prompt: userPrompt("one"), tools: [tool("read")] })
    await h.drive({ prompt: conversation("one", "two"), tools: [tool("shell")] })
    await h.drive({ prompt: conversation("one", "two", "three"), tools: [tool("shell")] })
    expectToolNoteChange(h)
    await h.dispose()
  })
})

describe("a system message that renders only the note", () => {
  test(
    "an empty message seeds and tracks the note",
    async () => {
      const h = compacting()
      await h.ready()
      await h.drive({ prompt: request("", "one") })
      await h.drive({ prompt: request("", "one", "two") })
      await h.drive({ prompt: request("", "one", "two", "three") })
      await h.drive({ prompt: request("", "one", "two", "three", "four") })
      expect(h.prompts()[0]!.startsWith(`<opencode-transcript>\n<opencode-system>\n${VIBE_IDENTITY}\n`)).toBe(true)
      expectCompactedResend(h, VIBE_IDENTITY)
      await h.dispose()
    },
  )

  test("a message stripped to nothing tracks the note when the tool list changes", async () => {
    const h = harness(
      { trust: "trusted", turns: [[{ text: "a" }], [{ text: "b" }], [{ text: "c" }]] },
      { hostTools: [] },
    )
    await h.ready()
    const agents = join(h.cwd, "AGENTS.md")
    writeFileSync(agents, "UNIQUE-PROJECT-MARKER", "utf8")
    const project = `Instructions from: ${agents}\nUNIQUE-PROJECT-MARKER`
    await h.drive({ prompt: request(project, "one"), tools: [tool("read")] })
    await h.drive({ prompt: request(project, "one", "two"), tools: [tool("shell")] })
    await h.drive({ prompt: request(project, "one", "two", "three"), tools: [tool("shell")] })
    const sent = h.prompts()
    expect(sent[0]!.startsWith(`<opencode-transcript>\n<opencode-system>\n${VIBE_IDENTITY}\n`)).toBe(true)
    expect(sent[0]).not.toContain("UNIQUE-PROJECT-MARKER")
    expectToolNoteChange(h)
    await h.dispose()
  })

  test("a bare request after a compaction leaves the full block to the next request", async () => {
    const h = compacting()
    await h.ready()
    await driveFullBareFull(h)
    await h.drive({ prompt: request(SYSTEM, "one", "two", "three", "four") })
    expect(h.prompts()[1]).toBe("<user>\ntwo\n</user>")
    expectCompactedResend(h, SYSTEM)
    await h.dispose()
  })

  /** A three-turn opencode session whose bridge listener is bound. */
  async function threeTurns(): Promise<Harness> {
    const h = harness(
      { turns: [[{ text: "a" }], [{ text: "b" }], [{ text: "c" }]] },
      { hostTools: [] },
    )
    await h.ready()
    return h
  }

  /** Neither of the two later turns carried a block, and no re-send was logged. */
  function expectUntouched(h: Harness): void {
    const sent = h.prompts()
    expect(sent[1]).toBe("<user>\ntwo\n</user>")
    expect(sent[2]).toBe("<user>\nthree\n</user>")
    expect(h.events.some((entry) => entry.event === "system.resent")).toBe(false)
  }

  test("a bare request never replaces a tracked full block", async () => {
    const h = await threeTurns()
    await driveFullBareFull(h)
    expect(h.prompts()[0]).toContain(VIBE_IDENTITY)
    expect(h.prompts()[0]).toContain(SYSTEM)
    // The bare request carries no replacing block, and leaves the tracked block unchanged.
    expectUntouched(h)
    await h.dispose()
  })

  const emptyBodyCases: ReadonlyArray<readonly [string, (...texts: string[]) => LanguageModelV3Prompt]> = [
    [
      "two empty system messages",
      (...texts: string[]): LanguageModelV3Prompt => [
        { role: "system", content: "" },
        { role: "system", content: "" },
        ...conversation(...texts),
      ],
    ],
    [
      "one system message with two empty text parts",
      (...texts: string[]): LanguageModelV3Prompt => partsRequest(["", ""], ...texts),
    ],
  ]

  test.each(emptyBodyCases)("%s send no block while a full block is tracked", async (_name, build) => {
    const h = await threeTurns()
    await h.drive({ prompt: request(SYSTEM, "one") })
    await h.drive({ prompt: build("one", "two") })
    // The full block is still tracked, so the next matching request sends none either.
    await h.drive({ prompt: request(SYSTEM, "one", "two", "three") })
    expect(h.prompts()[0]).toContain(SYSTEM)
    expectUntouched(h)
    await h.dispose()
  })

  test("a plugin restart sends a note-only block without claiming to replace the earlier one", async () => {
    const first = harness({ turns: [[{ text: "a" }]] }, { hostTools: [] })
    await first.ready()
    await first.drive({ prompt: request(SYSTEM, "one") })
    await first.dispose()

    const restarted = harness(
      { turns: [[{ text: "b" }]] },
      { hostTools: [], storage: first.storage },
    )
    await restarted.ready()
    await restarted.drive({ prompt: conversation("one", "two") })
    const sent = restarted.prompts()
    expect(sent).toHaveLength(1)
    // Nothing is tracked in memory, and the Vibe session may still hold the full block.
    expect(sent[0]!.startsWith("<opencode-system>\n")).toBe(true)
    expect(sent[0]).toContain(VIBE_IDENTITY)
    expect(sent[0]).not.toContain(SYSTEM_REPLACES)
    expect(sent[0]!.endsWith("<user>\ntwo\n</user>")).toBe(true)
    await restarted.dispose()
  })
})

describe("the system block after an undo", () => {
  test(
    "a cancelled first turn and undo while it settles re-send the block on the edit",
    async () => {
      const h = harness(
        {
          loadLeak: true,
          turns: [[{ text: "a" }, { afterMs: 60_000 }], [{ text: "b" }]],
        },
        { cancelSettleMs: 200 },
      )
      await h.ready()
      h.sessions.observeContext("session-1", context("one"))
      const abort = new AbortController()
      const live = h.driveLive({ prompt: request(SYSTEM, "one"), sessionID: "session-1", signal: abort.signal })
      await waitFor(() => (text(live.parts) === "a" ? true : undefined))
      h.sessions.revertStaged({ sessionID: "session-1", to: "m1" })
      const committed = h.sessions.reverted({ sessionID: "session-1", to: "m1" })
      abort.abort()
      await live.done
      await committed

      const parts = await h.drive({ prompt: request(SYSTEM, "one edited"), sessionID: "session-1" })
      await expectEditedReply(h, parts)
    },
    20_000,
  )

  test(
    "undoing the first message of an idle session re-sends the block",
    async () => {
      const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]] })
      await h.ready()
      h.sessions.observeContext("session-1", context("one"))
      await h.drive({ prompt: request(SYSTEM, "one") })

      h.sessions.revertStaged({ sessionID: "session-1", to: "m1" })
      await h.sessions.reverted({ sessionID: "session-1", to: "m1" })
      const parts = await h.drive({ prompt: request(SYSTEM, "one edited") })
      await expectEditedReply(h, parts)
    },
  )

  test(
    "undoing a later prompt that carried a changed block re-sends that block",
    async () => {
      const changed = "You are the research subagent."
      const h = await twoSystemTurns(changed)
      expect(h.prompts()[1]).toContain(changed)

      h.sessions.revertStaged({ sessionID: "session-1", to: "m2" })
      await h.sessions.reverted({ sessionID: "session-1", to: "m2" })
      await h.drive({ prompt: request(changed, "one", "two edited") })

      const sent = h.prompts().at(-1)!
      expectBlock(h, changed)
      expect(sent.endsWith("<user>\ntwo edited\n</user>")).toBe(true)
      await h.dispose()
    },
  )

  test(
    "undoing a later prompt that carried no block re-sends the block once",
    async () => {
      const h = await twoSystemTurns()
      expect(h.prompts()[1]).toBe("<user>\ntwo\n</user>")

      await undoSecondAndEdit(h)
      const resent = h.prompts().at(-1)!
      expect(resent.startsWith("<opencode-system>\n")).toBe(true)
      expect(resent.split("<opencode-system>")).toHaveLength(2)
      expect(resent.endsWith("<user>\ntwo edited\n</user>")).toBe(true)

      await h.drive({ prompt: request(SYSTEM, "one", "two edited", "three") })
      expect(h.prompts().at(-1)).toBe("<user>\nthree\n</user>")
      expect(h.events.filter((entry) => entry.event === "system.resent")).toHaveLength(1)
      await h.dispose()
    },
  )

  /** The second bare request changes the tool list, so it sends a changed note. */
  async function changedNote(h: Harness, turns: ReadonlyArray<ReadonlyArray<string>>): Promise<string> {
    await h.drive({ prompt: conversation(...turns[0]!), tools: [tool("read")] })
    await h.drive({ prompt: conversation(...turns[1]!), tools: [tool("shell")] })
    const sent = h.prompts().at(-1)!
    expect(sent.startsWith(`<opencode-system>\n${VIBE_IDENTITY}\n`)).toBe(true)
    return sent
  }

  test("a note changed after an undo does not claim to replace the block Vibe kept", async () => {
    const h = await twoSystemTurns()
    h.sessions.revertStaged({ sessionID: "session-1", to: "m2" })
    await h.sessions.reverted({ sessionID: "session-1", to: "m2" })

    const sent = await changedNote(h, [
      ["one", "two edited"],
      ["one", "two edited", "three"],
    ])

    expect(sent).not.toContain(SYSTEM_REPLACES)
    await h.dispose()
  })

  test("a note changed after a plugin restart does not claim to replace the block Vibe kept", async () => {
    const first = harness({ turns: [[{ text: "a" }]] })
    await first.ready()
    await first.drive({ prompt: request(SYSTEM, "one") })
    await first.dispose()
    const restarted = harness(
      { turns: [[{ text: "b" }], [{ text: "c" }]] },
      { storage: first.storage },
    )
    await restarted.ready()

    const sent = await changedNote(restarted, [
      ["one", "two"],
      ["one", "two", "three"],
    ])

    expect(sent).not.toContain(SYSTEM_REPLACES)
    await restarted.dispose()
  })

  test("the resend an undo owes is logged as one, with what the block claimed", async () => {
    const h = await twoSystemTurns()

    await undoSecondAndEdit(h)

    expect(h.prompts().at(-1)!.startsWith(REOPENED)).toBe(true)
    expect(resent(h)).toEqual([{ reason: "rewound", replaces: true }])
    await h.dispose()
  })

  test("a restart seed with the note alone leaves the next full block to be sent", async () => {
    const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }], [{ text: "c" }], [{ text: "d" }]] })
    await h.ready()
    await h.drive({ prompt: request(SYSTEM, "one") })

    // Editing the first message restarts the lineage; its request carries no system message.
    await h.drive({ prompt: conversation("one edited") })
    const seeded = h.prompts()[1]!
    expect(seeded).toContain("<opencode-transcript>")
    expect(seeded).toContain(VIBE_IDENTITY)
    expect(seeded).not.toContain(SYSTEM)
    expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(2)

    await h.drive({ prompt: request(SYSTEM, "one edited", "two") })
    const resent = h.prompts()[2]!
    expect(resent.startsWith("<opencode-system>\n")).toBe(true)
    expect(resent).toContain(SYSTEM)
    expect(resent.endsWith("<user>\ntwo\n</user>")).toBe(true)
    // The accepted prompt recorded the block, so the following turn carries none.
    await h.drive({ prompt: request(SYSTEM, "one edited", "two", "three") })
    expect(h.prompts()[3]).toBe("<user>\nthree\n</user>")
    await h.dispose()
  })
})
