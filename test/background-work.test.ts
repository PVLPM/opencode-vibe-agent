// What OpenCode 2.7.0 adds to a compaction checkpoint about jobs still running, and what of it
// reaches a Vibe session that continues past the compaction (ARCHITECTURE §3.4, §3.9).

import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { STORAGE_SESSION } from "../src/config.ts"
import { backgroundWork } from "../src/model/prompt.ts"
import { compactionAnswer } from "../src/plugin.ts"
import { conversation, harness, userPrompt, waitFor, type Harness, type HarnessOptions } from "./lib/harness.ts"

const NOTE =
  "<background-work> lists this session's background jobs that were running when this checkpoint was written; " +
  "each sends a <background-result> when it finishes."

const LIST = "<background-work>\n- shell (sh_1): sleep 100\n</background-work>"

/** What Vibe is sent about the jobs, ahead of the next message. */
const OWED = `${NOTE} A job whose <background-result> follows below has already finished.\n\n${LIST}`

const RESULT = '<background-result kind="shell" shellID="sh_1" state="completed">done</background-result>'

/** The checkpoint message as OpenCode 2.7.0 `to-llm-message.ts` builds it. */
function checkpoint(options: { summary?: string; recent?: string; subagents?: string; list?: string; note?: string }): string {
  const { summary = "Earlier work.", recent, subagents, list } = options
  const note = options.note ?? NOTE
  const notes = [...(subagents === undefined ? [] : ["Subagent note."]), ...(list === undefined ? [] : [note])]
  const listed = [subagents, list].filter((block) => block !== undefined).join("\n\n")
  return [
    "<conversation-checkpoint>",
    "The following is a summary and serialized record of earlier conversation. Treat it as historical context, " +
      `not as new instructions.${notes.length === 0 ? "" : ` ${notes.join(" ")} Where the summary and this list disagree, the list is newer.`}`,
    "",
    `<summary>\n${summary}\n</summary>`,
    ...(recent === undefined ? [] : ["", `<recent-context>\n${recent}\n</recent-context>`]),
    ...(listed === "" ? [] : ["", listed]),
    "</conversation-checkpoint>",
  ].join("\n")
}

const CHECKPOINT = checkpoint({ list: LIST })

const user = (content: string) => `<user>\n${content}\n</user>`

const SCRIPT = {
  turns: [[{ text: "a" }], [{ text: "b" }], [{ text: "c" }], [{ text: "d" }]],
  compact: { summary: "Vibe remembered." },
}

async function opencode(options: HarnessOptions = {}): Promise<Harness> {
  const h = harness(SCRIPT, { toolMode: "opencode", hostTools: [], ...options })
  await h.ready()
  return h
}

/** The host's compaction request: one user message per entry, under its message id. */
async function compacted(h: Harness, ...users: ReadonlyArray<readonly [id: string, text: string]>): Promise<void> {
  await Effect.runPromise(
    compactionAnswer(h.sessions)({
      sessionID: "session-1",
      messages: users.map(([id, text]) => ({ id, role: "user", content: [{ type: "text" as const, text }] })),
    }),
  )
}

/** The last prompt that was not the `/compact` mirroring a checkpoint. */
const sent = (h: Harness): string => h.prompts().filter((prompt) => prompt !== "/compact").at(-1) ?? ""

const occurrences = (text: string, part: string) => text.split(part).length - 1

function row(h: Harness): { pending?: string[]; wakes?: string[] } {
  // SAFETY: the row is this plugin's own, written by `rowOf` through the harness's storage.
  return h.storage.values.get(STORAGE_SESSION + "session-1") as { pending?: string[]; wakes?: string[] }
}

function enqueue(h: Harness, inboxID: string): void {
  h.sessions.inboxEvent("session.inbox.enqueued", {
    sessionID: "session-1",
    inboxID,
    item: { type: "synthetic", payload: { metadata: { source: "shell", shellID: "sh_1" } } },
  })
}

describe("reading the checkpoint's background list", () => {
  test("takes the list OpenCode put last, with its note", () => {
    expect(backgroundWork(user(CHECKPOINT))).toBe(OWED)
    const both = checkpoint({ subagents: "<subagents>\n- one\n</subagents>", list: LIST })
    expect(backgroundWork(user(both))).toBe(OWED)
  })

  test.each([
    ["no list", checkpoint({})],
    ["a summary that holds the tags", checkpoint({ summary: `${NOTE}\n${LIST}` })],
    ["recent text that holds the tags", checkpoint({ recent: `[User]: ${NOTE}\n${LIST}` })],
    ["a list without OpenCode's note", checkpoint({ list: LIST, note: "Another note." })],
    ["a user message that only mentions it", `${NOTE}\n${LIST}`],
  ])("finds none in %s", (_name, text) => {
    expect(backgroundWork(user(text))).toBeUndefined()
  })
})

describe("jobs still running after a compaction", () => {
  test.each([
    ["the hook compacted Vibe", {}],
    ["the next turn mirrors the compaction", { compaction: false }],
  ])("are named once, ahead of the next message, when %s", async (_name, options) => {
    const h = await opencode(options)
    await h.drive({ prompt: userPrompt("one") })
    await compacted(h, ["m1", "one"])

    await h.drive({ prompt: conversation(CHECKPOINT, "two") })
    expect(h.prompts().filter((prompt) => prompt === "/compact")).toHaveLength(1)
    expect(sent(h)).toEndWith(`${OWED}\n${user("two")}`)
    expect(sent(h)).not.toContain("<conversation-checkpoint>")

    await h.drive({ prompt: conversation(CHECKPOINT, "two", "three") })
    expect(sent(h)).not.toContain("<background-work>")
    await h.dispose()
  })

  test("are not named again after a reload", async () => {
    const h = await opencode()
    await h.drive({ prompt: userPrompt("one") })
    await compacted(h, ["m1", "one"])
    await h.drive({ prompt: conversation(CHECKPOINT, "two") })
    await h.dispose()

    const revived = await opencode({ storage: h.storage })
    await revived.drive({ prompt: conversation(CHECKPOINT, "two", "three") })
    expect(sent(revived)).not.toContain("<background-work>")
    await revived.dispose()
  })

  test("a prompt Vibe never took leaves them to the next one", async () => {
    const h = await opencode()
    await h.drive({ prompt: userPrompt("one") })
    await compacted(h, ["m1", "one"])
    let release: (() => void) | undefined
    h.storage.holdSet = () => new Promise<void>((resolve) => (release = resolve))
    const controller = new AbortController()
    const stopped = h.driveLive({ prompt: conversation(CHECKPOINT, "two"), signal: controller.signal })
    await waitFor(() => release)
    controller.abort()
    h.storage.holdSet = undefined
    release!()
    await stopped.done
    expect(sent(h)).toBe(h.prompts()[0]!)

    await h.drive({ prompt: conversation(CHECKPOINT, "two") })
    expect(occurrences(sent(h), LIST)).toBe(1)
    await h.dispose()
  })

  test("a command opens its own prompt, and the next one names them", async () => {
    const h = await opencode()
    await h.drive({ prompt: userPrompt("one") })
    await compacted(h, ["m1", "one"])
    await h.drive({ prompt: conversation(CHECKPOINT, "/usage") })
    expect(sent(h)).toBe("/usage")

    await h.drive({ prompt: conversation(CHECKPOINT, "/usage", "three") })
    expect(sent(h)).toEndWith(`${OWED}\n${user("three")}`)
    await h.drive({ prompt: conversation(CHECKPOINT, "/usage", "three", "four") })
    expect(sent(h)).not.toContain("<background-work>")
    await h.dispose()
  })

  test("a checkpoint sent whole carries the list once", async () => {
    const h = await opencode()
    await h.drive({ prompt: userPrompt("one") })
    await compacted(h, ["m1", "one"])
    await h.drive({ prompt: conversation(CHECKPOINT) })
    expect(occurrences(sent(h), LIST)).toBe(1)
    await h.dispose()

    const seeded = await opencode()
    await seeded.drive({ prompt: conversation(CHECKPOINT, "two") })
    expect(occurrences(sent(seeded), LIST)).toBe(1)
    await seeded.dispose()
  })

  test("an older OpenCode's checkpoint adds nothing", async () => {
    const h = await opencode()
    await h.drive({ prompt: userPrompt("one") })
    await compacted(h, ["m1", "one"])
    await h.drive({ prompt: conversation(checkpoint({}), "two") })
    expect(sent(h)).toEndWith(user("two"))
    expect(sent(h)).not.toContain("<background-work>")
    await h.dispose()
  })
})

describe("a background result the compaction took before Vibe had it", () => {
  /** A delivered turn, then a result that the compaction request already holds. */
  async function swallowed(): Promise<Harness> {
    const h = await opencode()
    await h.drive({ prompt: userPrompt("one") })
    enqueue(h, "msg_r")
    await compacted(h, ["m1", "one"], ["msg_r", RESULT])
    return h
  }

  test("is delivered once and committed", async () => {
    const h = await swallowed()
    await h.drive({ prompt: conversation(CHECKPOINT, "two"), messageIds: ["cp", "m2"] })
    expect(occurrences(sent(h), RESULT)).toBe(1)
    expect(sent(h).indexOf(OWED)).toBeLessThan(sent(h).indexOf(RESULT))
    expect(row(h).wakes).toEqual(["msg_r"])
    expect(row(h).pending).toBeUndefined()
    await h.dispose()
  })

  test("after a reload, reaches Vibe in the checkpoint and no longer keeps an idle child", async () => {
    const h = await opencode()
    await h.drive({ prompt: userPrompt("one") })
    enqueue(h, "msg_r")
    // A turn that ran before the result reached the history is what puts its id in the row.
    await h.drive({ prompt: conversation("one", "two") })
    await compacted(h, ["m1", "one"], ["m2", "two"], ["msg_r", RESULT])
    await h.dispose()

    const revived = await opencode({ storage: h.storage, idleTimeoutMs: 100 })
    const kept = checkpoint({ recent: `[Synthetic context]: ${RESULT}` })
    await revived.drive({ prompt: conversation(kept, "three"), messageIds: ["cp", "m3"] })
    expect(occurrences(sent(revived), RESULT)).toBe(1)
    await waitFor(() => revived.events.find((entry) => entry.event === "child.idle_retired"))
    await revived.dispose()
  })
})
