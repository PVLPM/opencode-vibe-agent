// The persistent session: what a later turn delivers, what a restart reopens,
// what a lineage change restarts, what a crash leaves behind, and what one turn
// reports (ARCHITECTURE §3.1, §3.2, §3.4, §3.6).
//
// Every case is deterministic: the fake agent answers from a script, and each
// assertion is about what actually crossed the ACP wire.

import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AGENT_HEADER, KIND_HEADER, ROUTE_HEADER, SESSION_HEADER, STORAGE_SESSION } from "../src/config.ts"
import { NOTICE, followUp, transcript } from "../src/model/prompt.ts"
import type { HistoryMessage } from "../src/acp/sessions.ts"
import { VibeLanguageModel } from "../src/model/language-model.ts"
import { running } from "../src/runtime/process.ts"
import { register, retire } from "../src/runtime/router.ts"
import { workspaceTrust } from "../src/acp/client.ts"
import {
  MemoryStorage,
  alive,
  asking,
  conversation,
  driveTurn,
  fakeJob,
  finish,
  harness,
  parts,
  settleTurn,
  systemPrompt,
  text,
  toolCalls,
  toolResults,
  userPrompt,
  waitFor,
  type Harness,
} from "./lib/harness.ts"
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider"

const WINDOWS = process.platform === "win32"

/** How many notifications of one kind the fake has sent so far. */
function count(h: Harness, kind: string): number {
  return h.entries("send").filter((entry) => entry.update === kind).length
}

/** The session id the fake hands out first. */
const FIRST = "sess-1"

/** The `seen` value the registry would store after delivering one prompt. */
function seenOf(prompt: LanguageModelV3Prompt, count: number) {
  const users = transcript(prompt).users
  return { count, hash: createHash("sha256").update(JSON.stringify(users.slice(0, count))).digest("hex") }
}

/**
 * The reopen the marker-recovery cases share: the seed, then the second message as the
 * follow-up prompt that carried it. Two user messages for one accepted before.
 */
function replayedPair() {
  const users = transcript(conversation("one", "two")).users
  return [
    { accept: transcript(conversation("one")).seed, messageId: "u1" },
    { accept: followUp(users.slice(1, 2)), messageId: "u2" },
  ]
}

/** A fixture's written pid, or `undefined` while it has not written one yet. */
function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8").trim() || undefined
  } catch {
    return undefined
  }
}

function seeded(storage: MemoryStorage, prompt: LanguageModelV3Prompt, count = 1, id = FIRST): void {
  storage.values.set(STORAGE_SESSION + "session-1", { vibeSessionId: id, seen: seenOf(prompt, count) })
}

describe("delivery accounting", () => {
  // A prompt Vibe answered with an error was never taken. The counts must not move, and
  // the next attempt has to send that message again instead of skipping it.
  test("a prompt Vibe refused is not recorded as delivered", async () => {
    const storage = new MemoryStorage()
    const h = harness(
      {
        // -32602 is JSON-RPC rejecting the request itself, so nothing ran.
        turns: [[{ text: "a" }], [{ failPrompt: "the turn was refused", failCode: -32602 }], [{ text: "b" }]],
        // Silent, so acceptance can only come from the answer itself.
        silent: true,
      },
      { storage },
    )
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    const second = await h.settle({ prompt: conversation("one", "two") })
    expect(String((second.error as Error).message)).toContain("the turn was refused")

    const row = storage.values.get(STORAGE_SESSION + "session-1") as {
      seen?: { count: number }
      messages?: number
      inflight?: unknown
    }
    // One message reached Vibe, the refused one did not, and no marker is left: the
    // refusal is not the ambiguous case.
    expect(row.seen?.count).toBe(1)
    expect(row.messages).toBe(1)
    expect(row.inflight).toBeUndefined()

    // The next turn sends the refused message again rather than assuming it arrived.
    const third = await driveTurn(h.sessions, { prompt: conversation("one", "two", "three") })
    expect(text(third)).toBe("b")
    expect(h.prompts()).toHaveLength(3)
    expect(h.prompts()[2]).toContain("two")
    expect(h.prompts()[2]).toContain("three")
    await h.dispose()
  })

  test("an internal or application error keeps the marker, because it may follow acceptance", async () => {
    // Vibe raises these inside a turn (vibe/acp/exceptions.py:1-30): internal errors,
    // rate limits, refusals. None of them proves the prompt was never taken.
    for (const code of [-32603, -31005, -32000]) {
      const storage = new MemoryStorage()
      const h = harness(
        { turns: [[{ text: "a" }], [{ failPrompt: "it broke", failCode: code }]], silent: true },
        { storage },
      )
      await driveTurn(h.sessions, { prompt: userPrompt("one") })
      await h.settle({ prompt: conversation("one", "two") })

      const row = storage.values.get(STORAGE_SESSION + "session-1") as {
        seen?: { count: number }
        inflight?: { count?: number }
      }
      expect(row.seen?.count).toBe(1)
      expect(row.inflight?.count).toBe(2)

      // The session is not continued on a guess: it is reopened and refused, because the
      // replay cannot show the message arrived.
      const next = await h.settle({ prompt: conversation("one", "two", "three") })
      expect(String((next.error as Error).message)).toContain("does not contain the message")
      expect(h.entries("recv").filter((entry) => entry.method === "session/load")).toHaveLength(1)
      expect(h.prompts()).toHaveLength(2)
      await h.dispose()
    }
  })

  test("a recovery that cannot be recorded does not run the request", async () => {
    const storage = new MemoryStorage()
    // A marker the reopened session can prove: the seed, then the follow-up it describes.
    storage.values.set(STORAGE_SESSION + "session-1", {
      vibeSessionId: FIRST,
      seen: seenOf(conversation("one", "two"), 1),
      messages: 1,
      inflight: { ...seenOf(conversation("one", "two"), 2), messages: 1 },
    })
    const replayed = replayedPair()
    const h = harness({ load: { replay: replayed }, turns: [[{ text: "third" }]] }, { storage })

    // The recovery is proven but cannot be written: nothing may be sent on it. Every
    // write fails, so a run that ignored this error would fail on the marker instead and
    // report that, which is what the assertion below distinguishes.
    storage.failWritesAfter = 0
    const refused = await h.settle({ prompt: conversation("one", "two", "three") })
    expect(String((refused.error as Error).message)).toContain("recovery could not be recorded")
    expect(h.prompts()).toEqual([])

    // Once storage is back the same request is admitted, which is only true because the
    // unsettled reading survived the failure.
    storage.failWritesAfter = undefined
    const retry = await h.settle({ prompt: conversation("one", "two", "three") })
    expect(retry.error).toBeUndefined()
    expect(h.prompts()).toHaveLength(1)
    expect(h.prompts()[0]).toContain("three")
    expect(h.prompts()[0]).not.toContain("two")
    await h.dispose()
  })

  test("a child that dies before any evidence leaves the marker for the replay", async () => {
    const storage = new MemoryStorage()
    // The prompt is dispatched and the runtime dies without echoing it: whether Vibe
    // took it is unknown, so nothing may be recorded either way.
    const h = harness({ turns: [[{ text: "a" }], [{ exit: 1 }]], silent: true }, { storage })
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    await h.settle({ prompt: conversation("one", "two") })

    const row = storage.values.get(STORAGE_SESSION + "session-1") as {
      seen?: { count: number }
      inflight?: { count?: number }
    }
    expect(row.seen?.count).toBe(1)
    expect(row.inflight?.count).toBe(2)

    // The exit handler retires the dead child before anything else starts.
    await waitFor(() => (h.events.some((event) => event.event === "child.exited") ? true : undefined))
    // Nothing may continue on that session until `confirm` settles it against a replay,
    // and this process reads it exactly as a restarted one would.
    const next = await h.settle({ prompt: conversation("one", "two", "three") })
    expect(String((next.error as Error).message)).toContain("does not contain the message")
    expect(h.prompts()).toHaveLength(2)
    expect(h.entries("recv").filter((entry) => entry.method === "session/load")).toHaveLength(1)
    await h.dispose()
  })

  test("a turn Vibe still calls running is cancelled and the same prompt sent once more", async () => {
    // A child killed mid-turn leaves Vibe's own turn running, and the session it is
    // reopened in keeps reporting it as active. Nothing of the refused prompt was
    // admitted — the runtime raises before its turn starts — so the same text can be
    // sent again without duplicating a user message.
    const h = harness(
      {
        turns: [
          [{ text: "a" }],
          [{ failPrompt: "A turn is already running", failCode: -32603 }],
          [{ text: "b" }],
        ],
        silent: true,
      },
      { storage: new MemoryStorage() },
    )
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    const second = await h.settle({ prompt: conversation("one", "two") })
    // The refused prompt is retried instead of being handed to the user as a failure.
    expect(text(second.parts)).toBe("b")
    expect(second.error).toBeUndefined()

    // The abandoned turn is cancelled before the retry, and the retry is the same
    // request: no new prompt text, no second attempt.
    expect(h.entries("cancel")).toHaveLength(1)
    expect(h.prompts()).toHaveLength(3)
    expect(h.prompts()[2]).toBe(h.prompts()[1])
    expect(h.prompts()[2]).toContain("two")
    expect(h.events.filter((event) => event.event === "turn.orphaned")).toHaveLength(1)

    // The retried prompt was taken, so the turn counts as delivered: the session is
    // continued rather than reopened and refused against a replay.
    const third = await driveTurn(h.sessions, { prompt: conversation("one", "two", "three") })
    expect(third.length).toBeGreaterThan(0)
    expect(h.prompts()).toHaveLength(4)
    expect(h.prompts()[3]).toContain("three")
    expect(h.prompts()[3]).not.toContain("two")
    expect(h.entries("recv").filter((entry) => entry.method === "session/load")).toHaveLength(0)
    await h.dispose()
  })
})

/**
 * One turn whose system message is OpenCode's render of the session directory's own
 * `AGENTS.md`, and the text Vibe actually received. The file is written before the turn,
 * because a block is matched against what the file holds now, and `trust` scripts what the
 * runtime answers about that directory.
 */
async function driveProjectBlock(trust?: string): Promise<string> {
  const h = harness({ ...(trust === undefined ? {} : { trust }), turns: [[{ text: "a" }]] })
  await h.ready()
  const agents = join(h.cwd, "AGENTS.md")
  writeFileSync(agents, "UNIQUE-PROJECT-MARKER", "utf8")
  await driveTurn(h.sessions, {
    prompt: [
      { role: "system", content: `Instructions from: ${agents}
UNIQUE-PROJECT-MARKER

DATE-MARKER` },
      { role: "user", content: [{ type: "text", text: "one" }] },
    ],
  })
  const sent = h.prompts()[0]!
  await h.dispose()
  return sent
}

describe("A6 persistence", () => {
  test("a later turn delivers only the input it adds to the same Vibe session", async () => {
    const h = harness({ turns: [[{ text: "first" }], [{ text: "second" }]] })
    await driveTurn(h.sessions, { prompt: userPrompt("read the tests") })
    await driveTurn(h.sessions, { prompt: conversation("read the tests", "now run them") })

    const sent = h.prompts()
    expect(sent).toHaveLength(2)
    expect(sent[0]).toContain("read the tests")
    expect(sent[1]).toContain("now run them")
    // The first message is not re-sent: the agent keeps its own history.
    expect(sent[1]).not.toContain("read the tests")
    // One session, one child, and the mapping is stored.
    expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(1)
    expect(h.entries("start")).toHaveLength(1)
    expect(h.storage.values.get(STORAGE_SESSION + "session-1")).toEqual({
      vibeSessionId: FIRST,
      seen: { count: 2, hash: expect.any(String) },
      // Two prompts reached Vibe, so its history holds two user messages.
      messages: 2,
    })
    await h.dispose()
  })

  test("the first prompt carries the system instructions and every input", async () => {
    const h = harness({ turns: [[{ text: "ok" }]] })
    await driveTurn(h.sessions, { prompt: systemPrompt("You are the research subagent.", "find the spec") })
    const sent = h.prompts()[0]!
    expect(sent).toContain("<opencode-system>")
    expect(sent).toContain("You are the research subagent.")
    expect(sent).toContain("find the spec")
    await h.dispose()
  })

  test("Vibe receives one copy of the project instructions, not two", async () => {
    // Trusted, so Vibe reads `<cwd>/AGENTS.md` itself and OpenCode's render is the copy
    // that has to go (vibe/core/config/harness_files/_harness_manager.py:140-153).
    const h = harness({ trust: "trusted", turns: [[{ text: "a" }]] })
    await h.ready()
    // Inside the session directory the harness reports as `directory`, which is what
    // `instructionSources` compares against: `join(tmpdir(), "…")` would be a sibling of
    // the harness cwd, so nothing would be stripped and the test would prove nothing. The
    // block is dropped only where it is exactly the file's own content, so the file is
    // written before the prompt is built.
    const agents = join(h.cwd, "AGENTS.md")
    writeFileSync(agents, "UNIQUE-PROJECT-MARKER", "utf8")
    const system = `You are OpenCode.\n\nInstructions from: ${agents}\nUNIQUE-PROJECT-MARKER${
      `\n\nInstructions from: ${join(h.dir, "AGENTS.md")}\nUNIQUE-ABOVE-MARKER`
    }${`\n\nInstructions from: ${join(tmpdir(), "shared", "CLAUDE.md")}\nUNIQUE-CLAUDE-MARKER`}`
    await driveTurn(h.sessions, {
      prompt: [
        { role: "system", content: system },
        { role: "user", content: [{ type: "text", text: "one" }] },
      ],
    })
    const sent = h.prompts()[0]!
    // The session directory's own AGENTS.md is Vibe's, so it goes.
    expect(sent).not.toContain("UNIQUE-PROJECT-MARKER")
    // The one above it is not certainly Vibe's — that needs a trusted ancestor — so it stays.
    expect(sent).toContain("UNIQUE-ABOVE-MARKER")
    // The CLAUDE.md is not, so it stays.
    expect(sent).toContain("UNIQUE-CLAUDE-MARKER")
    await h.dispose()
  })

  test("an untrusted directory keeps OpenCode's copy, because Vibe never loaded its own", async () => {
    // Task 9's loss: with the directory untrusted Vibe loads no `<cwd>/AGENTS.md`, so
    // stripping OpenCode's block erased the project's instructions from the only copy
    // that reached the model. Doubt goes to the model (§2.4).
    for (const trust of ["untrusted", "session"]) {
      const sent = await driveProjectBlock(trust)
      expect(sent).toContain("UNIQUE-PROJECT-MARKER")
      expect(sent).toContain("DATE-MARKER")
    }
  })

  test("a runtime that reports no workspace trust at all keeps the copy too", async () => {
    expect(await driveProjectBlock()).toContain("UNIQUE-PROJECT-MARKER")
  })

  test("the latest answer decides: a session/load that says untrusted replaces the new's trusted", async () => {
    // The cancel has to hang, or the child survives it and nothing reopens. The reopen
    // answers `untrusted` where the new said `trusted`, and the entry follows the newest
    // answer — the status a seed is rendered under (§3.2). A load is never followed by a
    // seed, so the note is what this asserts; the strip itself is covered above.
    const h = harness(
      {
        onCancel: "hang",
        trust: "trusted",
        load: { trust: "untrusted" },
        turns: [[{ text: "partial" }, { afterMs: 60_000 }], [{ text: "recovered" }]],
      },
      { cancelSettleMs: 200 },
    )
    await h.ready()
    const abort = new AbortController()
    const first = h.settle({ prompt: userPrompt("one"), signal: abort.signal })
    await waitFor(() => (h.entries("recv").some((step) => step.method === "session/prompt") ? true : undefined))
    abort.abort()
    await first
    const second = await h.settle({ prompt: conversation("one", "two") })
    expect(second.error).toBeUndefined()
    expect(h.entries("recv").filter((entry) => entry.method === "session/load")).toHaveLength(1)
    const statuses = h.events.filter((entry) => entry.event === "session.trust").map((entry) => entry.data?.status)
    expect(statuses).toEqual(["trusted", "untrusted"])
    await h.dispose()
  })

  test("after a plugin restart session/load resumes with no replay and correct usage", async () => {
    const storage = new MemoryStorage()
    seeded(storage, userPrompt("one"))
    const h = harness(
      {
        // The replay and the cumulative counters arrive during the load.
        load: {
          replay: [
            { text: "replayed answer" },
            { call: { id: "r1", tool: "read_file", input: { filePath: "a" } } },
          ],
        },
        usages: [{ inputTokens: 950, outputTokens: 120 }],
        turns: [[{ usage: { promptTokens: 950, completionTokens: 120, used: 70 } }, { text: "recovered" }]],
      },
      { storage },
    )
    const result = await h.settle({ prompt: conversation("one", "two") })
    expect(result.error).toBeUndefined()
    expect(h.entries("recv").find((entry) => entry.method === "session/load")?.sessionId).toBe(FIRST)
    // No replay duplication.
    expect(text(result.parts)).toBe("recovered")
    expect(toolCalls(result.parts)).toHaveLength(0)
    expect(h.prompts()[0]).toContain("two")
    expect(h.prompts()[0]).not.toContain("replayed answer")
    // Per-turn usage is the difference from the baseline the load carried.
    expect(finish(result.parts)!.usage.inputTokens.total).toBe(50)
    expect(finish(result.parts)!.usage.outputTokens.total).toBe(20)
    await h.dispose()
  })

  test("counters that arrive after the session/load reply are still the baseline", async () => {
    const storage = new MemoryStorage()
    seeded(storage, userPrompt("one"))
    const h = harness(
      { load: { usageAfterReply: true }, usages: [{ inputTokens: 950, outputTokens: 120 }], turns: [[{ usage: { promptTokens: 950, completionTokens: 120, used: 70 } }, { text: "ok" }]] },
      { storage },
    )
    const result = await h.settle({ prompt: conversation("one", "two") })
    expect(result.error).toBeUndefined()
    expect(finish(result.parts)!.usage.inputTokens.total).toBe(50)
    expect(finish(result.parts)!.usage.outputTokens.total).toBe(20)
    await h.dispose()
  })

  test("a busy lease is reported as a clear error", async () => {
    const storage = new MemoryStorage()
    seeded(storage, userPrompt("one"))
    const h = harness({ load: { error: "HarnessSessionBusyError: session is leased" }, turns: [] }, { storage })
    const result = await h.settle({ prompt: userPrompt("one") })
    expect(String((result.error as Error).message)).toContain("owned by another live process")
    expect(h.prompts()).toHaveLength(0)
    await h.dispose()
  })

  test("a missing saved session is reported instead of silently replaced", async () => {
    const storage = new MemoryStorage()
    seeded(storage, userPrompt("one"), 1, "gone")
    const h = harness({ load: { error: "session not found" }, turns: [] }, { storage })
    const result = await h.settle({ prompt: userPrompt("one") })
    expect(String((result.error as Error).message)).toContain("could not be reopened")
    expect(h.prompts()).toHaveLength(0)
    await h.dispose()
  })

  test("prompts of one session are serialised", async () => {
    const h = harness({ turns: [[{ text: "a", afterMs: 120 }], [{ text: "b" }]] })
    const [one, two] = await Promise.all([
      driveTurn(h.sessions, { prompt: userPrompt("one") }),
      driveTurn(h.sessions, { prompt: conversation("one", "two") }),
    ])
    expect(text(one)).toBe("a")
    expect(text(two)).toBe("b")
    // The second prompt started only after the first settled.
    const prompts = h.entries("recv").filter((entry) => entry.method === "session/prompt")
    expect(prompts).toHaveLength(2)
    expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(1)
    await h.dispose()
  })

  test("a request that adds no user message is refused instead of prompting an empty turn", async () => {
    const h = harness({ turns: [[{ text: "a" }, { text: "b" }]] })
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    // The same visible history again: nothing new to deliver, and an empty prompt
    // is not a retry.
    const again = await h.settle({ prompt: userPrompt("one") })
    expect(String((again.error as Error).message)).toContain("adds no user message")
    expect(h.prompts()).toHaveLength(1)
    await h.dispose()
  })

  test("a mapping that cannot be stored fails the turn and leaves nothing to resume", async () => {
    // The in-flight marker is written before the prompt; the write that records the
    // delivered count is the one that fails here.
    const storage = new MemoryStorage()
    storage.failWritesAfter = 1
    const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]] }, { storage })
    const first = await h.settle({ prompt: userPrompt("one") })
    expect(String((first.error as Error).message)).toContain("was not stored")
    // The stored mapping was invalidated, so a restart cannot resume a session
    // whose delivery count it never learned.
    expect(storage.values.has(STORAGE_SESSION + "session-1")).toBe(false)
    // The session itself is intact: the next turn reuses it in this process.
    storage.failWritesAfter = undefined
    const second = await driveTurn(h.sessions, { prompt: conversation("one", "two") })
    expect(text(second)).toBe("b")
    expect(h.storage.values.get(STORAGE_SESSION + "session-1")).toMatchObject({ seen: { count: 2 } })
    await h.dispose()
  })

  test("a write and its invalidation both failing refuses the session here too", async () => {
    const storage = new MemoryStorage()
    storage.failWritesAfter = 1
    storage.failRemoves = true
    const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]] }, { storage })
    const first = await h.settle({ prompt: userPrompt("one") })
    const message = String((first.error as Error).message)
    expect(message).toContain("could not be stored")
    expect(message).toContain("automatic resume is unsafe")
    expect(message).toContain("fresh OpenCode session")
    // The row still carries the marker, so the outcome is unknown exactly as it
    // would be after a restart. With storage working again this host must reach the
    // same answer: no seeded copy, no replay of messages Vibe may already have run.
    storage.failWritesAfter = undefined
    storage.failRemoves = false
    const second = await h.settle({ prompt: conversation("one", "two") })
    expect(String((second.error as Error).message)).toContain("cannot be resumed")
    expect(text(second.parts)).toBe("")
    expect(h.prompts()).toHaveLength(1)
    expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(1)
    expect(h.entries("recv").filter((entry) => entry.method === "session/load")).toHaveLength(0)
    await h.dispose()
  })
})

describe("an unsafe mapping", () => {
  test("a stale saved row is never reloaded after its write and invalidation both failed", async () => {
    const storage = new MemoryStorage()
    const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }], [{ text: "c" }]] }, { storage })
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    expect(storage.values.get(STORAGE_SESSION + "session-1")).toMatchObject({ seen: { count: 1 } })
    // Turn two is delivered, but its count cannot be stored and the old row stays.
    // Turn one used three writes (the marker, the acknowledgement and the delivered
    // count), so turn two writes its marker, then fails to acknowledge and to record
    // the delivered count, and the marker is what is left.
    storage.failWritesAfter = 4
    storage.failRemoves = true
    const second = await h.settle({ prompt: conversation("one", "two") })
    expect(String((second.error as Error).message)).toContain("automatic resume is unsafe")
    expect(storage.values.get(STORAGE_SESSION + "session-1")).toMatchObject({ seen: { count: 1 } })
    storage.failWritesAfter = undefined
    storage.failRemoves = false
    // Turn three must not load the stale row (seen 1) either — and must not open a
    // fresh session seeded with "two" instead, which would run the same messages
    // again. The session is refused until the user starts a new one.
    const third = await h.settle({ prompt: conversation("one", "two", "three") })
    expect(String((third.error as Error).message)).toContain("cannot be resumed")
    expect(text(third.parts)).toBe("")
    expect(h.prompts()).toHaveLength(2)
    expect(h.entries("recv").filter((entry) => entry.method === "session/load")).toHaveLength(0)
    expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(1)
    expect(storage.values.get(STORAGE_SESSION + "session-1")).toMatchObject({
      seen: { count: 1 },
      inflight: { count: 2 },
    })
    await h.dispose()
  })
})

describe("crash-safe admission", () => {
  // The persisted count advances only after the turn settles, so a host that dies
  // while a prompt is in Vibe leaves the row one message behind. What must not
  // happen next is a resend: whether Vibe ran those messages is unknown.
  test("a host that dies before Vibe's first notification never resends the message", async () => {
    const storage = new MemoryStorage()
    // Turn two reaches Vibe and says nothing back before the host dies, so nothing
    // proves it was accepted: no step of this turn emits an update.
    const h = harness(
      // Silent: this is the window before Vibe has echoed anything, which is the only
      // one where dispatch is uncertain rather than accepted.
      { turns: [[{ text: "a" }], [{ afterMs: 60_000 }]], silent: true, onCancel: "hang" },
      { storage, cancelSettleMs: 100 },
    )
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    // Turn two reaches Vibe, and the host dies before its `finally` can record it.
    const second = h.settle({ prompt: conversation("one", "two") })
    await waitFor(() => (h.prompts().length === 2 ? true : undefined))
    expect(h.prompts()[1]).toContain("two")
    const row = storage.values.get(STORAGE_SESSION + "session-1") as {
      seen: { count: number }
      inflight?: { count: number }
    }
    // The persisted delivery count still describes A, and the marker names B.
    expect(row.seen.count).toBe(1)
    expect(row.inflight?.count).toBe(2)

    // A fresh host on the same storage: the marker is checked against the reopened
    // session's replay, and a replay this one cannot check refuses instead of sending
    // C on top of a session that may already hold B.
    const revived = harness({ turns: [[{ text: "wrong" }]] }, { storage })
    const resumed = await revived.settle({ prompt: conversation("one", "two", "three") })
    expect(String((resumed.error as Error).message)).toContain("does not contain the message")
    expect(revived.prompts()).toEqual([])
    await revived.dispose()

    await h.dispose()
    await second
  })

  // The marker is written through an await, so a cancel can land between the write
  // starting and finishing. Nothing is sent in that window, and the marker must not
  // be left claiming a request was admitted.
  test("a cancel during the in-flight marker write sends nothing", async () => {
    const storage = new MemoryStorage()
    const h = harness({ turns: [[{ text: "a" }], [{ text: "c" }]] }, { storage, cancelSettleMs: 100 })
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    const row = () => storage.values.get(STORAGE_SESSION + "session-1") as Record<string, unknown>
    expect(row()).toMatchObject({ seen: { count: 1 } })

    let pending = false
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    storage.holdSet = async () => {
      pending = true
      await held
    }

    const abort = new AbortController()
    const second = h.settle({ prompt: conversation("one", "two"), signal: abort.signal })
    await waitFor(() => (pending ? true : undefined))
    abort.abort()
    await waitFor(() => (h.events.some((entry) => entry.event === "turn.fenced") ? true : undefined))
    release()

    const cancelled = await second
    // The turn ends as a clean stop, not `other`, which the host reads as a failure.
    expect(finish(cancelled.parts)?.finishReason.unified).toBe("stop")
    // Nothing was sent, and the row is back to the delivered count it had: no
    // marker, so this session is still resumable.
    expect(h.prompts()).toHaveLength(1)
    storage.holdSet = undefined
    expect(row()).toMatchObject({ seen: { count: 1 } })
    expect(row().inflight).toBeUndefined()

    // Normal recovery: "two" was never delivered, so the next turn carries it.
    const third = await driveTurn(h.sessions, { prompt: conversation("one", "two", "three") })
    expect(text(third)).toBe("c")
    expect(h.prompts()).toHaveLength(2)
    expect(h.prompts()[1]).toContain("two")
    await h.dispose()
  })

  // The marker cannot be cleared when the write that closes the turn and its
  // invalidation both fail. The row therefore still carries it, and the guarantee
  // has to hold in a *new* host: an in-memory flag would not survive the restart.
  test("a marker that could not be cleared makes the next host refuse, not replay", async () => {
    const storage = new MemoryStorage()
    const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]] }, { storage })
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    // Turn one wrote three times (marker, acknowledgement, delivered count); turn two
    // writes its marker and then fails both to acknowledge and to record the
    // delivery, and the removal fails too.
    storage.failWritesAfter = 4
    storage.failRemoves = true
    const second = await h.settle({ prompt: conversation("one", "two") })
    expect(String((second.error as Error).message)).toContain("automatic resume is unsafe")
    const row = storage.values.get(STORAGE_SESSION + "session-1") as {
      seen: { count: number }
      inflight?: { count: number }
    }
    expect(row.seen.count).toBe(1)
    expect(row.inflight?.count).toBe(2)
    await h.dispose()

    const revived = harness({ turns: [[{ text: "wrong" }]] }, { storage })
    const third = await revived.settle({ prompt: conversation("one", "two", "three") })
    expect(String((third.error as Error).message)).toContain("does not contain the message")
    expect(revived.prompts()).toEqual([])
    await revived.dispose()
  })
})

describe("A10 child exit", () => {
  test("a crash mid-turn is retired with its descendants, and the next turn loads", async () => {
    // The fixture's own grandchild: a process the plugin can only reach through
    // the crashed child's containment.
    const root = mkdtempSync(join(tmpdir(), "vibe-crash-"))
    const pidFile = join(root, "descendant.pid")
    const h = harness({
      turns: [
        [{ text: "starting" }, { spawnDescendant: pidFile, afterMs: 400 }, { exit: 1 }],
        [{ text: "recovered" }],
      ],
    })
    const first = h.settle({ prompt: userPrompt("one") })
    const pid = Number(await waitFor(() => readText(pidFile)))
    // A live descendant while the turn runs: nothing but the tree kill can end it.
    expect(await waitFor(() => (alive(pid) ? true : undefined))).toBe(true)
    expect((await first).error).toBeDefined()
    expect(await waitFor(() => (!alive(pid) ? true : undefined))).toBe(true)
    // The retirement ends the tree and releases it: no owned child is left.
    expect(await waitFor(() => (running() === 0 ? true : undefined))).toBe(true)
    expect(h.events.some((entry) => entry.event === "child.exited")).toBe(true)

    // The failure is not retried; the next turn respawns and reopens the session.
    const second = await settleTurn(h.sessions, { prompt: conversation("one", "two") })
    expect(second.error).toBeUndefined()
    expect(text(second.parts)).toBe("recovered")
    expect(h.entries("start")).toHaveLength(2)
    expect(h.entries("recv").filter((entry) => entry.method === "session/load")).toHaveLength(1)
    expect(h.prompts()).toHaveLength(2)
    expect(h.prompts()[1]).toContain("two")
    await h.dispose()
  })
})

describe("workspace trust from the wire", () => {
  // What `session/new` and `session/load` answers carry (vibe/acp/agent.py:1840-1851). The
  // parser is where a status the plugin does not understand stops: it answers `undefined`,
  // and the instruction strip then keeps the block (§3.2).
  test("the status is read from either answer, and anything malformed is no answer", () => {
    expect(workspaceTrust({ sessionId: "s", _meta: { workspace_trust: { status: "trusted", details: null } } })).toBe(
      "trusted",
    )
    expect(workspaceTrust({ sessionId: "s", _meta: { workspace_trust: { status: "untrusted" } } })).toBe("untrusted")
    expect(workspaceTrust({ sessionId: "s", _meta: { workspace_trust: { status: "session" } } })).toBe("session")
    // No `_meta`, no bag, a bag that is not an object, a status that is not a string, and
    // a word Vibe does not report: none of these is Vibe saying `trusted`.
    for (const response of [
      { sessionId: "s" },
      { sessionId: "s", _meta: null },
      { sessionId: "s", _meta: "trusted" },
      { sessionId: "s", _meta: {} },
      { sessionId: "s", _meta: { workspace_trust: null } },
      { sessionId: "s", _meta: { workspace_trust: "trusted" } },
      { sessionId: "s", _meta: { workspace_trust: { status: 1 } } },
      { sessionId: "s", _meta: { workspace_trust: { status: "TRUSTED" } } },
      { sessionId: "s", _meta: { workspace_trust: { status: "trusted " } } },
      { sessionId: "s", _meta: { workspace_trust: { status: "" } } },
      { sessionId: "s", _meta: { workspace_trust: {} } },
    ]) {
      expect(workspaceTrust(response)).toBeUndefined()
    }
  })
})

describe("A7 lineage", () => {
  test("an edited history starts a seeded session with a visible notice", async () => {
    const h = harness({ turns: [[{ text: "first" }], [{ text: "second" }]] })
    await driveTurn(h.sessions, { prompt: conversation("original") })
    // The host rewrote the history: same length, different content.
    const result = await h.settle({ prompt: conversation("edited") })

    expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(2)
    // The old Vibe session's child was retired before the seeded one opened.
    expect(h.entries("start")).toHaveLength(2)
    // The stream begins with the notice, then the answer.
    expect(parts(result.parts, "text-delta")[0]!.delta).toBe(NOTICE)
    expect(text(result.parts)).toContain("second")
    // The new Vibe session is seeded with the whole visible history, once.
    const second = h.prompts()[1]!
    expect(occurrences(second, "<user>")).toBe(1)
    expect(second).toContain("edited")
    expect(second).not.toContain("original")
    expect(h.events.some((entry) => entry.event === "session.restarted")).toBe(true)
    await h.dispose()
  })

  test("a shorter history also restarts, and the stored mapping follows the new session", async () => {
    const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]] })
    await driveTurn(h.sessions, { prompt: conversation("one", "two") })
    const before = h.storage.values.get(STORAGE_SESSION + "session-1") as { vibeSessionId: string }
    const result = await h.settle({ prompt: conversation("one") })
    expect(result.error).toBeUndefined()
    const stored = h.storage.values.get(STORAGE_SESSION + "session-1") as {
      vibeSessionId: string
      seen: { count: number }
    }
    expect(stored.vibeSessionId).not.toBe(before.vibeSessionId)
    expect(stored.seen.count).toBe(1)
    await h.dispose()
  })

  test("an appended message that reads the same is still an appended turn", async () => {
    const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]] })
    await driveTurn(h.sessions, { prompt: conversation("same") })
    await driveTurn(h.sessions, { prompt: conversation("same", "same") })
    expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(1)
    expect(h.prompts()[1]).toContain("same")
    await h.dispose()
  })
})

type AssistantTurn = Extract<LanguageModelV3Prompt[number], { role: "assistant" }>

/** One assistant history row another provider produced, as `ctx.session.context` reports it. */
function assistantInfo(id: string, providerID = "deepseek-v4.1-flash"): HistoryMessage {
  return { type: "assistant", id, model: { providerID } }
}

/** An answer as OpenCode replays it into a provider prompt. */
function answer(text: string): AssistantTurn {
  return { role: "assistant", content: [{ type: "text", text }] }
}

/** One assistant round with the tool call and result Vibe never received. */
function foreignRound(text: string, call = "call-1"): AssistantTurn {
  return {
    role: "assistant",
    content: [
      { type: "text", text },
      { type: "tool-call", toolCallId: call, toolName: "read_file", input: { filePath: "a.txt" } },
      { type: "tool-result", toolCallId: call, toolName: "read_file", output: { type: "text", value: "file contents" } },
    ],
  }
}

describe("A7 foreign provider history", () => {
  const ROW = STORAGE_SESSION + "session-1"

  test("a foreign assistant added to a seeded session restarts and seeds its tool round", async () => {
    const history: HistoryMessage[] = [{ type: "user", id: "u1" }]
    const h = harness(
      { turns: [[{ text: "first" }], [{ text: "second" }], [{ text: "third" }]] },
      { history: async () => history },
    )
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    history.push(assistantInfo("a1"))
    const prompt = [
      ...userPrompt("one"),
      foreignRound("The number is 4729."),
      ...userPrompt("What number did you pick?"),
    ]
    const result = await driveTurn(h.sessions, { prompt })

    expect(text(result)).toContain("second")
    expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(2)
    const seed = h.prompts()[1]!
    expect(seed).toContain("<assistant>")
    expect(seed).toContain("The number is 4729.")
    expect(seed).toContain('<tool-call id="call-1" name="read_file">')
    expect(seed).toContain('<tool-result id="call-1" name="read_file">')
    expect(seed).toContain("file contents")
    expect(occurrences(seed, "<user>")).toBe(2)
    expect(h.storage.values.get(ROW)).toMatchObject({ seen: { count: 2 }, foreign: ["a1"] })

    // The turn after the reseed is a continuation: no second seed, and no assistant
    // history in the prompt at all.
    history.push({ type: "user", id: "u2" }, assistantInfo("a2", "vibe-agent"))
    const next = [...prompt, answer("second"), ...userPrompt("and now?")]
    await driveTurn(h.sessions, { prompt: next })
    expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(2)
    const follow = h.prompts()[2]!
    expect(follow).toContain("and now?")
    expect(follow).not.toContain("The number is 4729.")
    expect(follow).not.toContain("<opencode-transcript>")
    expect(h.storage.values.get(ROW)).toMatchObject({ seen: { count: 3 }, foreign: ["a1"] })
    await h.dispose()
  })

  test("a Vibe assistant in the history does not reseed", async () => {
    const history: HistoryMessage[] = [{ type: "user", id: "u1" }]
    const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]] }, { history: async () => history })
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    history.push({ type: "user", id: "u2" }, assistantInfo("a1", "vibe-agent"))
    await driveTurn(h.sessions, {
      prompt: [...userPrompt("one"), answer("a vibe answer"), ...userPrompt("two")],
    })

    expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(1)
    const second = h.prompts()[1]!
    expect(second).toContain("two")
    expect(second).not.toContain("a vibe answer")
    expect(h.storage.values.get(ROW)).toMatchObject({ seen: { count: 2 } })
    expect((h.storage.values.get(ROW) as { foreign?: unknown }).foreign).toBeUndefined()
    await h.dispose()
  })

  test("a first seed that already carries foreign history records it", async () => {
    const history: HistoryMessage[] = [{ type: "user", id: "u1" }, assistantInfo("a1")]
    const h = harness({ turns: [[{ text: "first" }], [{ text: "second" }]] }, { history: async () => history })
    const prompt = [...userPrompt("one"), foreignRound("a fact only in the answer"), ...userPrompt("two")]
    await driveTurn(h.sessions, { prompt })

    expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(1)
    expect(h.prompts()[0]).toContain("a fact only in the answer")
    expect(h.storage.values.get(ROW)).toMatchObject({ seen: { count: 2 }, foreign: ["a1"] })

    history.push({ type: "user", id: "u3" }, assistantInfo("a2", "vibe-agent"))
    await driveTurn(h.sessions, { prompt: [...prompt, answer("first"), ...userPrompt("three")] })
    expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(1)
    expect(h.prompts()[1]).not.toContain("a fact only in the answer")
    await h.dispose()
  })

  test("the foreign set survives a new Sessions and only a new id reseeds", async () => {
    const history: HistoryMessage[] = [{ type: "user", id: "u1" }]
    const first = harness(
      { turns: [[{ text: "first" }], [{ text: "second" }]] },
      { history: async () => history },
    )
    await driveTurn(first.sessions, { prompt: userPrompt("one") })
    history.push(assistantInfo("a1"), { type: "user", id: "u2" })
    const seeded = [...userPrompt("one"), foreignRound("fact one"), ...userPrompt("two")]
    await driveTurn(first.sessions, { prompt: seeded })
    await first.dispose()
    expect((first.storage.values.get(ROW) as { foreign?: string[] }).foreign).toEqual(["a1"])

    history.push(assistantInfo("a2", "vibe-agent"))
    const revived = harness(
      { turns: [[{ text: "third" }], [{ text: "fourth" }]] },
      { storage: first.storage, history: async () => history },
    )
    // Same foreign set: a plugin restart reopens the simulated Vibe session and sends
    // only the new user message.
    const next = [...seeded, answer("second"), ...userPrompt("three")]
    await driveTurn(revived.sessions, { prompt: next })
    expect(revived.entries("recv").filter((entry) => entry.method === "session/load")).toHaveLength(1)
    expect(revived.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(0)
    expect(revived.prompts()[0]).not.toContain("fact one")
    expect(revived.storage.values.get(ROW)).toMatchObject({ seen: { count: 3 }, foreign: ["a1"] })

    // A second foreign answer is not in the stored set, so the next turn seeds again
    // with every visible assistant, including the one from the first reseed.
    history.push({ type: "user", id: "u3" }, assistantInfo("a3"))
    await driveTurn(revived.sessions, {
      prompt: [...next, foreignRound("fact two", "call-2"), ...userPrompt("four")],
    })
    expect(revived.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(1)
    const last = revived.prompts()[1]!
    expect(last).toContain("fact one")
    expect(last).toContain("fact two")
    expect(occurrences(last, "<assistant>")).toBe(3)
    expect(revived.storage.values.get(ROW)).toMatchObject({
      seen: { count: 4 },
      foreign: ["a1", "a3"],
    })
    await revived.dispose()
  })
})

describe("A9 streaming and usage", () => {
  test("text, reasoning and one call are streamed once each", async () => {
    const h = harness({
      turns: [
        [
          { thought: "thinking" },
          { text: "answer" },
          { call: { id: "c1", tool: "read_file", input: { filePath: "a.txt" } } },
          { update: { id: "c1", status: "completed", text: "contents" } },
          // A duplicate terminal update must not settle the call twice.
          { update: { id: "c1", status: "completed", text: "contents" } },
        ],
      ],
    })
    const result = await driveTurn(h.sessions, { prompt: userPrompt("go") })
    expect(text(result)).toBe("answer")
    expect(toolCalls(result)).toHaveLength(1)
    expect(toolResults(result)).toHaveLength(1)
    expect(parts(result, "reasoning-delta").map((part) => part.delta).join("")).toBe("thinking")
    await h.dispose()
  })

  test("a call whose first sight is already terminal keeps its result", async () => {
    const h = harness({
      turns: [
        [
          // Vibe announces a finished call as one update: `_effect_start` carries the
          // terminal status, its display content and its raw output
          // (`vibe/acp/session_updates.py:335-347`).
          {
            call: {
              id: "c1",
              tool: "read_file",
              input: { filePath: "a.txt" },
              status: "completed",
              text: "the contents",
            },
          },
          // A shell's terminal content is empty; its transcript is only in rawOutput.
          {
            call: {
              id: "c2",
              tool: "bash",
              input: { command: "ls" },
              status: "completed",
              rawOutput: { stdout: "", stderr: "", output: "a.txt\nb.txt", truncated: false },
            },
          },
          { call: { id: "c3", tool: "bash", input: { command: "false" }, status: "failed" } },
        ],
      ],
    })
    const result = await driveTurn(h.sessions, { prompt: userPrompt("go") })
    expect(toolCalls(result).map((part) => part.toolCallId)).toEqual(["c1", "c2", "c3"])
    const results = toolResults(result)
    expect(results).toHaveLength(3)
    expect(results[0]).toMatchObject({ toolCallId: "c1", result: "the contents", isError: false })
    expect(results[1]).toMatchObject({ toolCallId: "c2", result: "a.txt\nb.txt", isError: false })
    expect(results[2]).toMatchObject({ toolCallId: "c3", isError: true })
    await h.dispose()
  })

  test("per-turn output is the difference from the baseline, and input the final call's prompt", async () => {
    const h = harness({
      usages: [
        { inputTokens: 100, outputTokens: 10 },
        { inputTokens: 160, outputTokens: 40 },
      ],
      turns: [
        [{ usage: { promptTokens: 100, completionTokens: 10, used: 110 } }, { text: "a" }],
        [{ usage: { promptTokens: 160, completionTokens: 40, used: 90 } }, { text: "b" }],
      ],
    })
    const first = await driveTurn(h.sessions, { prompt: userPrompt("one") })
    const second = await driveTurn(h.sessions, { prompt: conversation("one", "two") })
    // One call per turn: the session delta and the final call's prompt coincide.
    expect(finish(first)!.usage.inputTokens.total).toBe(100)
    expect(finish(second)!.usage.inputTokens.total).toBe(60)
    expect(finish(second)!.usage.outputTokens.total).toBe(30)
    expect(finish(second)!.usage.inputTokens.cacheRead).toBeUndefined()
    await h.dispose()
  })

  test("an absent usage stays absent instead of becoming zero", async () => {
    const h = harness({ usage: null, turns: [[{ text: "a" }]] })
    const result = await driveTurn(h.sessions, { prompt: userPrompt("one") })
    expect(finish(result)!.usage.inputTokens.total).toBeUndefined()
    expect(finish(result)!.usage.outputTokens.total).toBeUndefined()
    await h.dispose()
  })

  test("a failed turn's counters advance the baseline, so the next turn is not charged", async () => {
    const h = harness({
      usages: [{ inputTokens: 100, outputTokens: 10 }, null, { inputTokens: 200, outputTokens: 50 }],
      turns: [
        [{ usage: { promptTokens: 100, completionTokens: 10, used: 110 } }, { text: "a" }],
        // The summary arrives, then the prompt fails: the turn consumed it.
        [
          { usage: { promptTokens: 160, completionTokens: 40, used: 90 } },
          { failPrompt: "the model answered an error" },
        ],
        [{ usage: { promptTokens: 200, completionTokens: 50, used: 50 } }, { text: "c" }],
      ],
    })
    const first = await driveTurn(h.sessions, { prompt: userPrompt("one") })
    expect(finish(first)!.usage.inputTokens.total).toBe(100)
    const second = await h.settle({ prompt: conversation("one", "two") })
    expect(second.error).toBeDefined()
    // The counters the failed turn did report still reach the host: nothing is
    // invented, and nothing observed is dropped because the turn ended early.
    expect(finish(second.parts)!.usage.inputTokens.total).toBe(60)
    expect(finish(second.parts)!.usage.outputTokens.total).toBe(30)
    const third = await driveTurn(h.sessions, { prompt: conversation("one", "two", "three") })
    expect(finish(third)!.usage.inputTokens.total).toBe(40)
    expect(finish(third)!.usage.outputTokens.total).toBe(10)
    await h.dispose()
  })

  test.skipIf(!WINDOWS)("a cancelled turn that settled with counters advances the baseline too", async () => {
    // A job that reports exactly one member is `vibe-acp` alone, so a settled
    // cancel keeps the child and the next turn reuses the same Vibe session.
    const members = fakeJob(1)
    const h = harness(
      {
        onCancel: "answer",
        usages: [{ inputTokens: 160, outputTokens: 40 }, { inputTokens: 200, outputTokens: 50 }],
        turns: [
          [{ usage: { promptTokens: 160, completionTokens: 40, used: 200 } }, { text: "starting" }, { afterMs: 5_000 }],
          [{ usage: { promptTokens: 200, completionTokens: 50, used: 50 } }, { text: "b" }],
        ],
      },
      { contain: () => members.instance, cancelSettleMs: 500 },
    )
    const abort = new AbortController()
    const first = settleTurn(h.sessions, { prompt: userPrompt("one"), signal: abort.signal })
    await waitFor(() => (h.entries("recv").some((entry) => entry.method === "session/prompt") ? true : undefined))
    abort.abort()
    const cancelled = await first
    expect(finish(cancelled.parts)?.finishReason.raw).toBe("cancelled")
    // A cancelled turn ends the way a clean stop does, not as `other`, which the
    // host reads as an unknown finish reason and reports as a provider failure.
    expect(finish(cancelled.parts)?.finishReason.unified).toBe("stop")
    // What the cancelled turn's own call measured still reaches the host.
    expect(finish(cancelled.parts)!.usage.inputTokens.total).toBe(160)
    expect(finish(cancelled.parts)!.usage.outputTokens.total).toBe(40)
    // The child was kept, so this is a later turn on the same Vibe session.
    const second = await driveTurn(h.sessions, { prompt: conversation("one", "two") })
    expect(finish(second)!.usage.inputTokens.total).toBe(40)
    expect(finish(second)!.usage.outputTokens.total).toBe(10)
    await h.dispose()
  })

  test("a counter that went backwards cannot bracket a call, so the prompt stays unknown", async () => {
    const h = harness({
      usages: [
        { inputTokens: 500, outputTokens: 10 },
        { inputTokens: 40, outputTokens: 5 },
      ],
      turns: [
        [{ usage: { promptTokens: 500, completionTokens: 10, used: 510 } }, { text: "a" }],
        [{ usage: { promptTokens: 40, completionTokens: 5, used: 45 } }, { text: "b" }],
      ],
    })
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    const second = await driveTurn(h.sessions, { prompt: conversation("one", "two") })
    // The counters restarted, so no delta describes the final call: the prompt is
    // left unknown rather than reported as the whole reset count. Output is still a
    // reading of its own, and a reset still reports that reading whole.
    expect(finish(second)!.usage.inputTokens.total).toBeUndefined()
    expect(finish(second)!.usage.outputTokens.total).toBe(5)
    await h.dispose()
  })

  test("a cached count is reported as observed", async () => {
    const h = harness({
      usages: [{ inputTokens: 100, cachedReadTokens: 60, outputTokens: 10 }],
      turns: [
        [
          { usage: { promptTokens: 100, completionTokens: 10, cachedTokens: 60, used: 110 } },
          { text: "a" },
        ],
      ],
    })
    const result = await driveTurn(h.sessions, { prompt: userPrompt("one") })
    expect(finish(result)!.usage.inputTokens.total).toBe(100)
    expect(finish(result)!.usage.inputTokens.cacheRead).toBe(60)
    expect(finish(result)!.usage.inputTokens.noCache).toBe(40)
    await h.dispose()
  })

  // The live row that looked contradictory: `input 69519 / cache.read 499712`.
  // A cache read is part of the prompt Vibe reported, and OpenCode stores the
  // non-cached part as `tokens.input`, so the two numbers are disjoint halves of
  // one 569231-token prompt, not a counter above its own total.
  test("the observed one-turn counter shape is one prompt split in two", async () => {
    const h = harness({
      usages: [{ inputTokens: 569_231, cachedReadTokens: 499_712, outputTokens: 2_638 }],
      turns: [
        [
          {
            usage: {
              promptTokens: 569_231,
              completionTokens: 2_638,
              cachedTokens: 499_712,
              used: 571_869,
            },
          },
          { text: "a" },
        ],
      ],
    })
    const result = await driveTurn(h.sessions, { prompt: userPrompt("one") })
    const usage = finish(result)!.usage.inputTokens
    expect(usage.total).toBe(569_231)
    expect(usage.cacheRead).toBe(499_712)
    expect(usage.noCache).toBe(69_519)
    expect(usage.noCache! + usage.cacheRead!).toBe(usage.total!)
    await h.dispose()
  })

  // `cachedReadTokens` is absent when it is zero (Vibe maps it with `or None`).
  // An omission must not move the baseline for that counter, or the next turn
  // would report every cache read of the session as its own.
  test("a counter a later snapshot leaves out keeps its baseline", async () => {
    const h = harness({
      usages: [
        { inputTokens: 100, cachedReadTokens: 60, outputTokens: 10 },
        { inputTokens: 200, outputTokens: 20 },
        { inputTokens: 300, cachedReadTokens: 90, outputTokens: 30 },
      ],
      turns: [
        [
          { usage: { promptTokens: 100, completionTokens: 10, cachedTokens: 60, used: 110 } },
          { text: "a" },
        ],
        // Vibe omits a zero cache read, which must not read as "the session has no
        // cache reads now": the omitted counter keeps the value it last had.
        [{ usage: { promptTokens: 200, completionTokens: 20, used: 110 } }, { text: "b" }],
        [
          { usage: { promptTokens: 300, completionTokens: 30, cachedTokens: 90, used: 110 } },
          { text: "c" },
        ],
      ],
    })
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    await driveTurn(h.sessions, { prompt: conversation("one", "two") })
    const third = await driveTurn(h.sessions, { prompt: conversation("one", "two", "three") })
    expect(finish(third)!.usage.inputTokens.total).toBe(100)
    expect(finish(third)!.usage.inputTokens.cacheRead).toBe(30)
    expect(finish(third)!.usage.inputTokens.noCache).toBe(70)
    await h.dispose()
  })

  test("a cached count above the input leaves the split unknown, not zero", async () => {
    const h = harness({
      usages: [{ inputTokens: 10, cachedReadTokens: 60, outputTokens: 1 }],
      turns: [
        [
          { usage: { promptTokens: 10, completionTokens: 1, cachedTokens: 60, used: 11 } },
          { text: "a" },
        ],
      ],
    })
    const result = await driveTurn(h.sessions, { prompt: userPrompt("one") })
    expect(finish(result)!.usage.inputTokens.total).toBe(10)
    expect(finish(result)!.usage.inputTokens.cacheRead).toBe(60)
    expect(finish(result)!.usage.inputTokens.noCache).toBeUndefined()
    await h.dispose()
  })
})

// OpenCode reads context occupancy from one message's token sum and compacts on
// the same number, so a turn must report the final inference call's prompt there
// and not the turn's accumulated input (ARCHITECTURE §3.6). These cases replay the
// frames recorded during acceptance runs.
describe("context occupancy", () => {
  test("a turn of six model calls reports the final call's prompt, not their sum", async () => {
    // `n2-acp.log`, one turn: six calls, each `(prompt, completion, cached, used)`.
    // The last two frames are the same snapshot, as Vibe repeats one after a turn.
    const h = harness({
      usages: [{ inputTokens: 172_295, cachedReadTokens: 107_136, outputTokens: 300 }],
      turns: [
        [
          { usage: { promptTokens: 28_374, completionTokens: 83, cachedTokens: 0, used: 28_457 } },
          { usage: { promptTokens: 56_945, completionTokens: 104, cachedTokens: 0, used: 28_592 } },
          { usage: { promptTokens: 85_621, completionTokens: 134, cachedTokens: 26_496, used: 28_706 } },
          { usage: { promptTokens: 114_408, completionTokens: 148, cachedTokens: 52_992, used: 28_801 } },
          { usage: { promptTokens: 143_324, completionTokens: 163, cachedTokens: 79_488, used: 28_931 } },
          { usage: { promptTokens: 143_324, completionTokens: 163, cachedTokens: 79_488, used: 28_931 } },
          { usage: { promptTokens: 172_295, completionTokens: 300, cachedTokens: 107_136, used: 29_108 } },
          { text: "answer" },
        ],
      ],
    })
    const result = await driveTurn(h.sessions, { prompt: userPrompt("go") })
    const usage = finish(result)!.usage
    // The last call's prompt (172,295 − 143,324 = 28,971), split by its own cache
    // read (107,136 − 79,488 = 27,648).
    expect(usage.inputTokens.total).toBe(28_971)
    expect(usage.inputTokens.cacheRead).toBe(27_648)
    expect(usage.inputTokens.noCache).toBe(1_323)
    // Output does not repeat from call to call, so the turn's growth is kept whole.
    expect(usage.outputTokens.total).toBe(300)
    // What OpenCode sums for the meter: `tokens.input` is the *non-cached* part
    // (`core/src/session/usage.ts:11-20`), so the cached share is not counted twice
    // by adding `total`. 1,323 + 300 + 27,648, not the 172,595 of the turn.
    const shown =
      usage.inputTokens.noCache! +
      usage.outputTokens.total! +
      (usage.inputTokens.cacheRead ?? 0) +
      (usage.inputTokens.cacheWrite ?? 0)
    expect(shown).toBe(29_271)
    await h.dispose()
  })

  test("a session whose cumulative cache read reaches millions still reports one context", async () => {
    // Synthetic regression data, not a measurement of one session. The stored row of
    // the reported session carries OpenCode's *normalized* totals — uncached input
    // 157,736, cache read 9,316,736, output 50,177 — which the meter summed as
    // 9,524,649. Vibe's ACP counters are *inclusive* of cached input and its model
    // refuses `cached > input`, so those become prompt 9,474,472 with cached
    // 9,316,736. That row keeps no final call; the delta used here (28,971 prompt,
    // 27,648 cached, 137 output, `used` 29,108) is the one recorded for the last of
    // the six calls in that acceptance run. The previous conversion reported the
    // whole turn as 9,474,472; this reports the one call the row cannot show.
    const h = harness({
      usages: [{ inputTokens: 9_474_472, cachedReadTokens: 9_316_736, outputTokens: 50_177 }],
      turns: [
        [
          { usage: { promptTokens: 9_445_501, completionTokens: 50_040, cachedTokens: 9_289_088, used: 29_000 } },
          { usage: { promptTokens: 9_474_472, completionTokens: 50_177, cachedTokens: 9_316_736, used: 29_108 } },
          { text: "done" },
        ],
      ],
    })
    const result = await driveTurn(h.sessions, { prompt: userPrompt("go") })
    const usage = finish(result)!.usage
    expect(usage.inputTokens.total).toBe(28_971)
    expect(usage.inputTokens.cacheRead).toBe(27_648)
    expect(usage.inputTokens.noCache).toBe(1_323)
    // Output does not repeat, so the turn's 50,177 stays whole.
    expect(usage.outputTokens.total).toBe(50_177)
    const shown =
      usage.inputTokens.noCache! +
      usage.outputTokens.total! +
      (usage.inputTokens.cacheRead ?? 0) +
      (usage.inputTokens.cacheWrite ?? 0)
    expect(shown).toBe(79_148)
    expect(shown).toBeLessThan(1_000_000)
    await h.dispose()
  })

  test("a repeated snapshot during a compaction does not move the bracket", async () => {
    // A compaction's own calls are not counted in the session's counters
    // (`vibe/app_server/models.py:458-464`), so it repeats the snapshot. The next
    // call must still bracket against the last *distinct* one.
    const h = harness({
      usages: [{ inputTokens: 200, outputTokens: 20 }],
      turns: [
        [
          { usage: { promptTokens: 100, completionTokens: 10, used: 110 } },
          { usage: { promptTokens: 100, completionTokens: 10, used: 110 } },
          { usage: { promptTokens: 200, completionTokens: 20, used: 110 } },
          { text: "a" },
        ],
      ],
    })
    const result = await driveTurn(h.sessions, { prompt: userPrompt("one") })
    expect(finish(result)!.usage.inputTokens.total).toBe(100)
    expect(finish(result)!.usage.outputTokens.total).toBe(20)
    await h.dispose()
  })

  test("a distinct snapshot without `used` cannot inherit the previous measurement", async () => {
    // The second snapshot moves the counters but omits `used`. The stale 110
    // measured the call that ended at the first snapshot, and the growth from
    // that snapshot to the response happens to be 100 + 10 again: keeping the
    // old measurement would validate the wrong call and report 100. The prompt
    // stays unknown; only the turn's own output growth is reported.
    const h = harness({
      usages: [{ inputTokens: 200, outputTokens: 20 }],
      turns: [
        [
          { usage: { promptTokens: 100, completionTokens: 10, used: 110 } },
          { usage: { promptTokens: 200, completionTokens: 20 } },
          { text: "a" },
        ],
      ],
    })
    const result = await driveTurn(h.sessions, { prompt: userPrompt("one") })
    expect(finish(result)!.usage.inputTokens.total).toBeUndefined()
    expect(finish(result)!.usage.outputTokens.total).toBe(20)
    await h.dispose()
  })

  test("a coalesced pair of calls cannot bracket one call, so the prompt stays unknown", async () => {
    // Two calls between one pair of snapshots: the delta (220) is not the final
    // call's own (200), so the split is unknown rather than reported as 220.
    const h = harness({
      usages: [{ inputTokens: 300, outputTokens: 30 }],
      turns: [
        [
          { usage: { promptTokens: 100, completionTokens: 10, used: 110 } },
          { usage: { promptTokens: 300, completionTokens: 30, used: 200 } },
          { text: "a" },
        ],
      ],
    })
    const result = await driveTurn(h.sessions, { prompt: userPrompt("one") })
    expect(finish(result)!.usage.inputTokens.total).toBeUndefined()
    expect(finish(result)!.usage.inputTokens.cacheRead).toBeUndefined()
    // What the turn itself reported is still accounted.
    expect(finish(result)!.usage.outputTokens.total).toBe(30)
    await h.dispose()
  })

  test("no measured context leaves the prompt unknown while output is still counted", async () => {
    // Vibe reports no `usage_update` at all, only the reply's cumulative counters.
    // Nothing brackets a final call, so no prompt is reported.
    const h = harness({ usages: [{ inputTokens: 900, outputTokens: 12 }], turns: [[{ text: "a" }]] })
    const result = await driveTurn(h.sessions, { prompt: userPrompt("one") })
    expect(finish(result)!.usage.inputTokens.total).toBeUndefined()
    expect(finish(result)!.usage.outputTokens.total).toBe(12)
    await h.dispose()
  })

  test("a counter with no measured call is not a bracket", async () => {
    // `used: 0` is Vibe reporting that no call was measured, not an empty context.
    const h = harness({
      usages: [{ inputTokens: 120, outputTokens: 12 }],
      turns: [[{ usage: { promptTokens: 120, completionTokens: 12 } }, { text: "a" }]],
    })
    const result = await driveTurn(h.sessions, { prompt: userPrompt("one") })
    expect(finish(result)!.usage.inputTokens.total).toBeUndefined()
    expect(finish(result)!.usage.outputTokens.total).toBe(12)
    await h.dispose()
  })
})

describe("A12 utility routing", () => {
  const cases = [
    ["title", "agents.title.model"],
    ["compaction", "agents.compaction.model"],
    ["generate", "the model of the caller"],
  ] as const
  for (const [kind, setting] of cases) {
    test(`a ${kind} request fails with the setting to change`, async () => {
      const h = harness({ turns: [] })
      const result = await h.settle({ prompt: userPrompt("summarise this"), kind })
      const message = String((result.error as Error).message)
      expect(message).toContain(kind)
      expect(message).toContain(setting)
      // Nothing was sent to Vibe: no child was started and no prompt arrived.
      expect(h.entries("start")).toHaveLength(0)
      expect(h.prompts()).toHaveLength(0)
      await h.dispose()
    })
  }
})

describe("session control", () => {
  test("the child runs in the session directory OpenCode reports", async () => {
    const h = harness({ turns: [[{ text: "a" }]] })
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    expect(h.entries("recv").find((entry) => entry.method === "session/new")?.cwd).toBe(h.cwd)
    await h.dispose()
  })

  test("the child receives the user's environment minus MISTRAL_API_KEY", async () => {
    const h = harness({ turns: [[{ text: "a" }]] })
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    const env = h.childEnv()
    expect(env.MISTRAL_API_KEY).toBeNull()
    expect(env.PATH).toBe("set")
    await h.dispose()
  })

  test("a directory that is not local and existing is refused before the spawn", async () => {
    const h = harness({ turns: [] }, { directory: async () => "relative/nowhere" })
    const result = await h.settle({ prompt: userPrompt("one") })
    expect(String((result.error as Error).message)).toContain("not an existing local directory")
    expect(h.entries("start")).toHaveLength(0)
    await h.dispose()
  })

  test("the mode is written only when it differs, and model and thinking once per session", async () => {
    const h = harness({
      models: [{ id: "test-model", name: "Test", thinking: ["low", "high"] }],
      turns: [[{ text: "a" }], [{ text: "b" }]],
    })
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    // The first turn writes the model even though the effective value matches: an
    // unwritten value is inherited from the shared configuration, not owned
    // (ARCHITECTURE §3.2). Vibe's own default mode is `accept-edits`, so it must set `ask`.
    expect(writes(h, "model")).toEqual(["test-model"])
    expect(writes(h, "mode")).toEqual(["ask"])

    await driveTurn(h.sessions, { prompt: conversation("one", "two"), mode: "auto-approve", thinking: "high" })
    expect(writes(h, "thinking")).toEqual(["high"])
    expect(writes(h, "mode")).toEqual(["ask", "auto-approve"])
    // The model is this session's own by now: a matching value needs no write.
    expect(writes(h, "model")).toEqual(["test-model"])
    await h.dispose()
  })

  test("a matching model is written before thinking, so an inherited pick cannot carry the turn away", async () => {
    // Another session saved `other` for itself. Vibe keeps model and thinking in the
    // shared user configuration, so a session that has not written its own model
    // reports that one as effective, and this adapter refuses to run on it.
    const h = harness({
      models: [
        { id: "test-model", name: "Test", thinking: ["low", "high"] },
        { id: "other", name: "Other", thinking: ["low", "high"] },
      ],
      inheritForeign: { model: "other" },
      turns: [[{ text: "a" }]],
    })
    await driveTurn(h.sessions, { prompt: userPrompt("one"), thinking: "high" })
    expect(selections(h)).toEqual(["model:test-model", "thinking:high", "mode:ask"])
    expect(h.prompts()).toHaveLength(1)
    await h.dispose()
  })

  test("the level selector is found by its thought_level category, not by its id", async () => {
    // Vibe 3.2.0 advertises the selector with `category: "thought_level"`. A build that
    // keys on the id alone writes an option Vibe does not have and refuses the turn.
    const h = harness({
      models: [{ id: "test-model", name: "Test", thinking: ["low", "high"] }],
      levelId: "reasoning_effort",
      turns: [[{ text: "a" }]],
    })
    await driveTurn(h.sessions, { prompt: userPrompt("one"), thinking: "high" })
    expect(selections(h)).toEqual(["model:test-model", "reasoning_effort:high", "mode:ask"])
    // Confirmed, not assumed: the turn ran only after Vibe echoed the value back.
    expect(writes(h, "reasoning_effort")).toEqual(["high"])
    expect(h.prompts()).toHaveLength(1)
    await h.dispose()
  })

  test("a matching thinking level is written for the model the session runs", async () => {
    const h = harness({
      models: [{ id: "test-model", name: "Test", thinking: ["low", "high"] }],
      inheritForeign: { thinking: "high" },
      turns: [[{ text: "a" }]],
    })
    await driveTurn(h.sessions, { prompt: userPrompt("one"), thinking: "low" })
    expect(writes(h, "thinking")).toEqual(["low"])
    expect(h.prompts()).toHaveLength(1)
    await h.dispose()
  })

  test("both matching values are pinned before the prompt is admitted", async () => {
    const h = harness({
      models: [
        { id: "test-model", name: "Test", thinking: ["low", "high"] },
        { id: "other", name: "Other", thinking: ["low", "high"] },
      ],
      inheritForeign: { model: "other", thinking: "high" },
      turns: [[{ text: "a" }]],
    })
    await driveTurn(h.sessions, { prompt: userPrompt("one"), thinking: "low" })
    expect(selections(h)).toEqual(["model:test-model", "thinking:low", "mode:ask"])
    expect(h.prompts()).toHaveLength(1)
    await h.dispose()
  })

  test("unchanged later turns write nothing again", async () => {
    const h = harness({
      models: [{ id: "test-model", name: "Test", thinking: ["low", "high"] }],
      turns: [[{ text: "a" }], [{ text: "b" }], [{ text: "c" }]],
    })
    await driveTurn(h.sessions, { prompt: userPrompt("one"), thinking: "low" })
    await driveTurn(h.sessions, { prompt: conversation("one", "two"), thinking: "low" })
    await driveTurn(h.sessions, { prompt: conversation("one", "two", "three"), thinking: "low" })
    expect(selections(h)).toEqual(["model:test-model", "thinking:low", "mode:ask"])
    expect(h.prompts()).toHaveLength(3)
    await h.dispose()
  })

  test("a respawned child re-establishes both pins on the reopened session", async () => {
    const h = harness({
      models: [{ id: "test-model", name: "Test", thinking: ["low", "high"] }],
      turns: [[{ exit: 1 }], [{ text: "b" }]],
    })
    expect((await h.settle({ prompt: userPrompt("one"), thinking: "low" })).error).toBeDefined()
    // The crashed child is retired before anything replaces it (§3.5).
    expect(await waitFor(() => (running() === 0 ? true : undefined))).toBe(true)
    await driveTurn(h.sessions, { prompt: conversation("one", "two"), thinking: "low" })
    expect(h.entries("recv").filter((entry) => entry.method === "session/load")).toHaveLength(1)
    expect(writes(h, "model")).toEqual(["test-model", "test-model"])
    expect(writes(h, "thinking")).toEqual(["low", "low"])
    await h.dispose()
  })

  test("a model switch writes its level instead of reusing the old model's pin", async () => {
    const h = harness({
      models: [
        { id: "test-model", name: "Test", thinking: ["low", "high"] },
        { id: "other", name: "Other", thinking: ["low", "high"] },
      ],
      turns: [[{ text: "a" }], [{ text: "b" }]],
    })
    await driveTurn(h.sessions, { prompt: userPrompt("one"), thinking: "low" })
    // The same level, on another model: the pin belongs to `test-model`, so it says
    // nothing about what `other` runs on.
    await driveTurn(h.sessions, { prompt: conversation("one", "two"), model: "other", thinking: "low" })
    expect(writes(h, "model")).toEqual(["test-model", "other"])
    expect(writes(h, "thinking")).toEqual(["low", "low"])
    expect(selections(h).slice(-2)).toEqual(["model:other", "thinking:low"])
    await h.dispose()
  })

  test("a mode Vibe rejects fails the request instead of being ignored", async () => {
    const h = harness({ turns: [[{ text: "a" }]], rejectMode: true })
    const result = await h.settle({ prompt: userPrompt("one") })
    expect(String((result.error as Error).message)).toContain("rejected the mode option")
    expect(h.prompts()).toHaveLength(0)
    await h.dispose()
  })

  test("an effective value that disagrees with the request is refused", async () => {
    const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]], stickyMode: true })
    const result = await h.settle({ prompt: userPrompt("one") })
    expect(String((result.error as Error).message)).toContain("reports the effective mode option")
    expect(h.prompts()).toHaveLength(0)
    // The session's settings are now unknown, so the child was retired: the next
    // turn cannot reuse a session whose mode nobody confirmed.
    expect(h.entries("start")).toHaveLength(1)
    await h.settle({ prompt: conversation("one", "two") })
    expect(h.entries("start")).toHaveLength(2)
    await h.dispose()
  })

  test("an answer that omits the effective value is a failure too", async () => {
    const h = harness({ turns: [[{ text: "a" }]], omitConfigOptions: true })
    const result = await h.settle({ prompt: userPrompt("one") })
    // The model is written first, so its answer is the one that cannot be verified.
    expect(String((result.error as Error).message)).toContain("reports the effective model option as unknown")
    expect(h.prompts()).toHaveLength(0)
    await h.dispose()
  })

  test("a mode reply that reports another model refuses the request", async () => {
    // The mode write lands last, and a profile carries its own model: the reply
    // confirms the mode while the model the user chose is no longer in force.
    // `ask` differs from Vibe's own default mode, so the write does happen.
    const h = harness({
      models: [
        { id: "test-model", name: "Test", thinking: ["low"] },
        { id: "other", name: "Other", thinking: ["low"] },
      ],
      modeSelectsModel: "other",
      turns: [[{ text: "a" }]],
    })
    const result = await h.settle({ prompt: userPrompt("one"), mode: "ask" })
    expect(String((result.error as Error).message)).toContain("final settings report the effective model option")
    expect(String((result.error as Error).message)).toContain('"other"')
    // Nothing was dispatched on a setting the user did not choose.
    expect(h.prompts()).toHaveLength(0)
    // The session's settings are unknown, so the child was retired.
    expect(h.entries("start")).toHaveLength(1)
    await h.dispose()
  })

  test("an unsolicited profile switch is re-applied on the next turn, and the gate re-read", async () => {
    const h = harness({
      models: [
        { id: "test-model", name: "Test", thinking: ["low"] },
        { id: "other", name: "Other", thinking: ["low"] },
      ],
      turns: [
        // Vibe moves itself off this provider's selection while the turn runs.
        [{ text: "a" }, { profile: { model: "other", mode: "auto-approve" } }],
        [{ text: "b" }],
      ],
    })
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    expect(h.entries("recv").filter((entry) => entry.method === "_account/read")).toHaveLength(1)

    await driveTurn(h.sessions, { prompt: conversation("one", "two") })
    // The snapshot, not the old cache, decided what had to be written again, and a
    // switch Vibe made on its own leaves this session owning nothing: the model is
    // written although it now matches, and `ask` is re-applied.
    expect(writes(h, "model")).toEqual(["test-model", "test-model"])
    expect(writes(h, "mode")).toEqual(["ask", "ask"])
    // The effective model may have changed under the attestation, so it is re-read.
    expect(h.entries("recv").filter((entry) => entry.method === "_account/read")).toHaveLength(2)
    expect(h.entries("recv").filter((entry) => entry.method === "_identity/read")).toHaveLength(2)
    await h.dispose()
  })

  test("the credential gate uses the `_`-prefixed extension wire names", async () => {
    const h = harness({ turns: [[{ text: "a" }]] })
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    const methods = h.entries("recv").map((entry) => entry.method)
    expect(methods).toContain("_identity/read")
    expect(methods).toContain("_account/read")
    // A bare name is not an extension method on the wire, and the fake logs any
    // method it does not implement: nothing was sent that way.
    expect(h.entries("unsupported")).toHaveLength(0)
    await h.dispose()
  })

  test("an effective model change re-reads the credential gate", async () => {
    const h = harness({
      models: [
        { id: "test-model", name: "Test", thinking: ["low"] },
        { id: "other", name: "Other", thinking: ["low"] },
      ],
      turns: [[{ text: "a" }], [{ text: "b" }]],
    })
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    await driveTurn(h.sessions, { prompt: conversation("one", "two"), model: "other" })
    expect(h.entries("recv").filter((entry) => entry.method === "_account/read")).toHaveLength(2)
    expect(h.entries("recv").filter((entry) => entry.method === "_identity/read")).toHaveLength(2)
    await h.dispose()
  })
})

describe("early acknowledgement", () => {
  // Vibe's first notification after a prompt is proof that it took the request, so
  // the delivered count is durable while the turn that delivered it still runs. A
  // reload then resumes the session instead of finding a marker nothing can settle.
  test("the delivered count is stored while the turn that delivered it still runs", async () => {
    const storage = new MemoryStorage()
    const h = harness(
      {
        turns: [
          [{ text: "a" }],
          // It takes the second prompt, says something, then stalls with the turn
          // still in flight.
          [{ accept: "two" }, { text: "working" }, { afterMs: 60_000 }],
        ],
        onCancel: "hang",
      },
      { storage, cancelSettleMs: 100 },
    )
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    const second = h.settle({ prompt: conversation("one", "two") })
    await waitFor(() => (h.prompts().length === 2 ? true : undefined))

    const row = () =>
      storage.values.get(STORAGE_SESSION + "session-1") as { seen?: { count: number }; inflight?: unknown }
    await waitFor(() => (row()?.seen?.count === 2 ? true : undefined))
    // The marker is gone: the row describes exactly what Vibe was given.
    expect(row().inflight).toBeUndefined()

    // A reload on the same storage resumes the session with only the message it
    // adds; nothing already delivered is sent again.
    await h.dispose()
    await second
    const revived = harness({ turns: [[{ text: "third" }]] }, { storage })
    const third = await revived.settle({ prompt: conversation("one", "two", "three") })
    expect(third.error).toBeUndefined()
    expect(revived.entries("recv").filter((entry) => entry.method === "session/load")).toHaveLength(1)
    expect(revived.prompts()).toHaveLength(1)
    expect(revived.prompts()[0]).toContain("three")
    expect(revived.prompts()[0]).not.toContain("two")
    await revived.dispose()
  })

  test("a settings push from Vibe is not acceptance evidence", async () => {
    const storage = new MemoryStorage()
    const h = harness(
      {
        // Vibe re-pushes its selector on its own initiative and then says nothing
        // about the prompt: bookkeeping, not an answer.
        turns: [[{ text: "a" }], [{ profile: { model: "m1" } }, { afterMs: 60_000 }]],
        // Silent, so the push really is the only thing that arrives.
        silent: true,
        onCancel: "hang",
      },
      { storage, cancelSettleMs: 100 },
    )
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    // Vibe already pushed its selector while the session was opening, so the push
    // this turn waits for is the next one, not any on the wire.
    const before = count(h, "config_option_update")
    const second = h.settle({ prompt: conversation("one", "two") })
    await waitFor(() => (h.prompts().length === 2 ? true : undefined))
    await waitFor(() => (count(h, "config_option_update") > before ? true : undefined))

    // The push proves nothing about the request it arrived with, so the marker stays:
    // recording delivery here would silently drop a message Vibe may never have taken.
    const row = storage.values.get(STORAGE_SESSION + "session-1") as {
      seen?: { count: number }
      inflight?: { count: number }
    }
    expect(row.seen?.count).toBe(1)
    expect(row.inflight?.count).toBe(2)

    await h.dispose()
    await second
  })

  test("a usage update is not acceptance evidence either", async () => {
    const storage = new MemoryStorage()
    const h = harness(
      {
        // Vibe also reports counters after a cancel, a stats flush and a session load,
        // so a usage update can arrive for a prompt it has not journaled.
        turns: [[{ text: "a" }], [{ usage: { promptTokens: 9, completionTokens: 1 } }, { afterMs: 60_000 }]],
        silent: true,
        onCancel: "hang",
      },
      { storage, cancelSettleMs: 100 },
    )
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    // Opening a session reports counters too, so this waits for the turn's own.
    const before = count(h, "usage_update")
    const second = h.settle({ prompt: conversation("one", "two") })
    await waitFor(() => (h.prompts().length === 2 ? true : undefined))
    await waitFor(() => (count(h, "usage_update") > before ? true : undefined))

    const row = storage.values.get(STORAGE_SESSION + "session-1") as {
      seen?: { count: number }
      inflight?: { count: number }
    }
    expect(row.seen?.count).toBe(1)
    expect(row.inflight?.count).toBe(2)

    await h.dispose()
    await second
  })

  test("a reload during an active turn resumes without delivering anything twice", async () => {
    const storage = new MemoryStorage()
    const h = harness(
      { turns: [[{ text: "a" }], [{ text: "b" }, { accept: "two" }, { afterMs: 60_000 }]], onCancel: "hang" },
      { storage, cancelSettleMs: 100 },
    )
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    const second = h.settle({ prompt: conversation("one", "two") })
    await waitFor(() => (h.prompts().length === 2 ? true : undefined))
    // The plugin is reloaded with that prompt still in flight.
    await h.dispose()
    await second

    const revived = harness({ turns: [[{ text: "c" }]] }, { storage })
    const third = await revived.settle({ prompt: conversation("one", "two", "three") })
    expect(third.error).toBeUndefined()
    expect(revived.entries("recv").filter((entry) => entry.method === "session/load")).toHaveLength(1)
    // One prompt per user message across the fake's log, each carrying only the
    // message it adds.
    expect(h.prompts()).toHaveLength(2)
    expect(h.prompts()[0]).toContain("one")
    expect(h.prompts()[1]).toContain("two")
    expect(h.prompts()[1]).not.toContain("one")
    expect(revived.prompts()).toHaveLength(1)
    expect(revived.prompts()[0]).toContain("three")
    expect(revived.prompts()[0]).not.toContain("two")
    await revived.dispose()
  })

  test("a reload while a permission ask is pending answers it cancelled and resumes", async () => {
    const storage = new MemoryStorage()
    const asked: Parameters<typeof asking>[0] = []
    const h = harness(
      {
        turns: [
          [{ text: "a" }],
          [
            { call: { id: "c1", tool: "read_file", input: { filePath: "/elsewhere/target.txt" } } },
            { backgroundPermission: { id: "c1", scope: ["outside_directory"] } },
            { afterMs: 60_000 },
          ],
        ],
        onCancel: "hang",
      },
      { storage, assert: asking(asked), cancelSettleMs: 300 },
    )
    await driveTurn(h.sessions, { prompt: userPrompt("one") })
    const second = h.settle({ prompt: conversation("one", "two") })
    await waitFor(() => (asked.length > 0 ? true : undefined))
    // Reloaded while OpenCode still owns the approval prompt.
    await h.dispose()
    await second

    // The ask is answered, never left hanging: a disposed turn removes its prompt.
    const answers = h.entries("permission-answer")
    expect(answers).toHaveLength(1)
    expect((answers[0]!.answer as { outcome: { outcome: string } }).outcome.outcome).toBe("cancelled")

    const revived = harness({ turns: [[{ text: "c" }]] }, { storage })
    const third = await revived.settle({ prompt: conversation("one", "two", "three") })
    expect(third.error).toBeUndefined()
    expect(revived.entries("recv").filter((entry) => entry.method === "session/load")).toHaveLength(1)
    expect(revived.prompts()).toHaveLength(1)
    expect(revived.prompts()[0]).toContain("three")
    expect(revived.prompts()[0]).not.toContain("two")
    await revived.dispose()
  })
})

describe("reconciling a stranded marker", () => {
  /**
   * The row a host leaves behind when it died between accepting and recording.
   * `messages` is how many user messages Vibe had accepted when the marker was written.
   */
  function stranded(storage: MemoryStorage, prior: number, inflight: number, messages: number): void {
    const users = conversation("one", "two")
    storage.values.set(STORAGE_SESSION + "session-1", {
      vibeSessionId: FIRST,
      ...(prior === 0 ? {} : { seen: seenOf(users, prior) }),
      messages,
      inflight: { ...seenOf(users, inflight), messages },
    })
  }

  test("a replay that ends with the marker's payload admits the turn and sends only what follows", async () => {
    const storage = new MemoryStorage()
    // The session was seeded, so one user message was accepted before the marker.
    stranded(storage, 1, 2, 1)
    const replayed = replayedPair()
    const h = harness({ load: { replay: replayed }, turns: [[{ text: "third" }]] }, { storage })

    const third = await h.settle({ prompt: conversation("one", "two", "three") })
    expect(third.error).toBeUndefined()
    expect(h.entries("recv").filter((entry) => entry.method === "session/load")).toHaveLength(1)
    expect(h.prompts()).toHaveLength(1)
    expect(h.prompts()[0]).toContain("three")
    expect(h.prompts()[0]).not.toContain("two")
    // The delivered count caught up with the marker and then followed the turn.
    expect(storage.values.get(STORAGE_SESSION + "session-1")).toEqual({
      vibeSessionId: FIRST,
      seen: { count: 3, hash: expect.any(String) },
      messages: 3,
    })
    await h.dispose()
  })

  test("a replay that does not prove the marker's payload keeps the refusal and sends nothing", async () => {
    const cases: ReadonlyArray<ReadonlyArray<{ readonly accept: string }>> = [
      // A different message: the history was rewritten somewhere else.
      [{ accept: "<user>\nsomething else\n</user>" }],
      // No user message at all: a compacted or trimmed replay.
      [],
    ]
    for (const replay of cases) {
      const storage = new MemoryStorage()
      stranded(storage, 1, 2, 1)
      const h = harness({ load: { replay }, turns: [[{ text: "never" }]] }, { storage })

      const result = await h.settle({ prompt: conversation("one", "two", "three") })
      expect(String((result.error as Error).message)).toContain("does not contain the message")
      expect(h.prompts()).toEqual([])
      // The marker stays: what the previous request did is still unknown here.
      expect(storage.values.get(STORAGE_SESSION + "session-1")).toMatchObject({ inflight: { count: 2 } })
      await h.dispose()
    }
  })

  test("an identical message cannot stand in for the request that never arrived", async () => {
    // "Fix the bug", then "Continue" accepted, then a second "Continue" marked and
    // never accepted. Both follow-ups render to exactly the same text, so the replay's
    // last message is indistinguishable from the pending one by content alone.
    const users = transcript(conversation("Fix the bug", "Continue", "Continue")).users
    const pending = conversation("Fix the bug", "Continue", "Continue")
    const row = (messages: number) => ({
      vibeSessionId: FIRST,
      seen: seenOf(pending, 2),
      messages,
      inflight: { ...seenOf(pending, 3), messages },
    })
    const replayed = [
      { accept: transcript(conversation("Fix the bug")).seed, messageId: "u1" },
      { accept: followUp(users.slice(1, 2)), messageId: "u2" },
    ]

    // Vibe holds two user messages: the payload of the marker is not among them, even
    // though the last one reads the same, so the session stays refused.
    const refusedStorage = new MemoryStorage()
    refusedStorage.values.set(STORAGE_SESSION + "session-1", row(2))
    const refused = harness({ load: { replay: replayed }, turns: [[{ text: "never" }]] }, { storage: refusedStorage })
    const result = await refused.settle({ prompt: conversation("Fix the bug", "Continue", "Continue", "Go on") })
    expect(String((result.error as Error).message)).toContain("does not contain the message")
    expect(refused.prompts()).toEqual([])
    expect(refusedStorage.values.get(STORAGE_SESSION + "session-1")).toMatchObject({ messages: 2 })
    await refused.dispose()

    // The same row, once Vibe really holds the third message, is admitted.
    const provedStorage = new MemoryStorage()
    provedStorage.values.set(STORAGE_SESSION + "session-1", row(2))
    const proved = harness(
      { load: { replay: [...replayed, { accept: users[2], messageId: "u3" }] }, turns: [[{ text: "went on" }]] },
      { storage: provedStorage },
    )
    const third = await proved.settle({ prompt: conversation("Fix the bug", "Continue", "Continue", "Go on") })
    expect(third.error).toBeUndefined()
    expect(proved.prompts()).toHaveLength(1)
    expect(proved.prompts()[0]).toContain("Go on")
    expect(proved.prompts()[0]).not.toContain("Continue")
    expect(provedStorage.values.get(STORAGE_SESSION + "session-1")).toMatchObject({
      seen: { count: 4 },
      messages: 4,
    })
    await proved.dispose()
  })

  test("a seed row is recovered only when the replay ends with the seed's own tail", async () => {
    const request = conversation("one", "two", "three")
    // A marker written for the seed of a new session: no delivered count, and nothing
    // accepted before it.
    const seed = transcript(conversation("one", "two")).seed

    const carrying = new MemoryStorage()
    stranded(carrying, 0, 2, 0)
    const h = harness({ load: { replay: [{ accept: seed }] }, turns: [[{ text: "third" }]] }, { storage: carrying })
    const third = await h.settle({ prompt: request })
    expect(third.error).toBeUndefined()
    expect(h.prompts()).toHaveLength(1)
    // The seed's own messages are the first two, so only the third is sent.
    expect(h.prompts()[0]).toContain("three")
    expect(h.prompts()[0]).not.toContain("two")
    await h.dispose()

    const trimmed = new MemoryStorage()
    stranded(trimmed, 0, 2, 0)
    const other = harness(
      { load: { replay: [{ accept: "<user>\none\n</user>" }] }, turns: [[{ text: "never" }]] },
      { storage: trimmed },
    )
    const refused = await other.settle({ prompt: request })
    expect(String((refused.error as Error).message)).toContain("does not contain the message")
    expect(other.prompts()).toEqual([])
    await other.dispose()
  })

  test("a marker that carried a wake commits it on a proven recovery, and leaves nothing pending", async () => {
    const storage = new MemoryStorage()
    const marked = conversation("one", "two")
    // The row `mark` leaves when the host dies before the prompt was accepted: the id
    // that request carried travels inside the marker, and is still pending because no
    // acceptance has removed it yet.
    storage.values.set(STORAGE_SESSION + "session-1", {
      vibeSessionId: FIRST,
      seen: seenOf(marked, 1),
      messages: 1,
      pending: ["msg_p"],
      inflight: { ...seenOf(marked, 2), wakes: ["msg_p"], messages: 1 },
    })
    // The reopened session holds both user messages, so the marker's payload is proven.
    const replayed = replayedPair()
    const h = harness({ load: { replay: replayed }, turns: [[{ text: "third" }]] }, { hostTools: [], storage })

    const third = await h.settle({ prompt: conversation("one", "two", "three") })
    expect(third.error).toBeUndefined()
    expect(h.prompts()).toHaveLength(1)
    // The recovered marker committed the id it carried, and the settled row says so in
    // one place only: the ledger. Nothing is left pending.
    expect(storage.values.get(STORAGE_SESSION + "session-1")).toEqual({
      vibeSessionId: FIRST,
      seen: { count: 3, hash: expect.any(String) },
      messages: 3,
      wakes: ["msg_p"],
    })
    // Committed for good: the same id offered again is refused, not delivered twice.
    const again = await h.settle({ prompt: conversation("one", "two", "three", "again"), wakes: ["msg_p"] })
    expect(String(again.error)).toContain("already delivered")
    expect(h.prompts()).toHaveLength(1)
    await h.dispose()
  })
})

describe("generation routing", () => {
  test("a cached model of a retired generation runs on the live one, and refuses without one", async () => {
    const first = harness({ turns: [[{ text: "first" }]] })
    const second = harness({ turns: [[{ text: "second" }]] })
    register("generation-one", first.sessions)
    register("generation-two", second.sessions)
    // The model OpenCode cached while the first generation was live.
    const cached = new VibeLanguageModel("test-model")
    retire("generation-one", first.sessions)

    const live = await collect(
      (await cached.doStream({ prompt: userPrompt("hello"), headers: headersFor("generation-two") })).stream,
    )
    expect(text(live)).toBe("second")
    expect(first.log()).toEqual([])
    expect(second.prompts()).toHaveLength(1)

    // No generation at all: nothing backs the model, and no child is started.
    const refused = await collect((await cached.doStream({ prompt: userPrompt("hello"), headers: headersFor() })).stream)
    expect(parts(refused, "error")).toHaveLength(1)
    expect(String(parts(refused, "error")[0]?.error)).toContain("no live plugin generation")
    expect(second.prompts()).toHaveLength(1)

    retire("generation-two", second.sessions)
    await first.dispose()
    await second.dispose()
  })
})

/** The provider headers core sends, with the generation a test wants routed. */
function headersFor(generation?: string): Record<string, string> {
  return {
    [SESSION_HEADER]: "session-1",
    [KIND_HEADER]: "primary",
    [AGENT_HEADER]: "build",
    ...(generation === undefined ? {} : { [ROUTE_HEADER]: generation }),
  }
}

/** Everything a stream produced, as the language model's own tests collect it. */
async function collect(stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> {
  const list: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (;;) {
    const next = await reader.read()
    if (next.done) return list
    list.push(next.value)
  }
}

/** Every config write, in the order it crossed the wire, as `id:value`. */
function selections(h: ReturnType<typeof harness>): string[] {
  return h.entries("config").map((entry) => `${String(entry.configId)}:${String(entry.value)}`)
}

/** The values written to one config option, in order. */
function writes(h: ReturnType<typeof harness>, configId: string): unknown[] {
  return h
    .entries("config")
    .filter((entry) => entry.configId === configId)
    .map((entry) => entry.value)
}

/** Counts non-overlapping occurrences of `needle` in `haystack`. */
function occurrences(haystack: string, needle: string): number {
  let total = 0
  let index = haystack.indexOf(needle)
  while (index >= 0) {
    total += 1
    index = haystack.indexOf(needle, index + needle.length)
  }
  return total
}

// An attached image is a prompt content block, not a filename and not a hint
// (ARCHITECTURE §3.2). What a prompt may carry is the runtime's own answer, so the
// capability decides between a real block and today's text placeholder.
describe("attached images", () => {
  const PNG =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="

  const withImage = (text: string, mediaType = "image/png", data: string = PNG): LanguageModelV3Prompt => [
    { role: "user", content: [{ type: "text", text }, { type: "file", mediaType, data }] },
  ]

  const sent = (h: Harness, index = 0) => {
    const prompts = h.entries("recv").filter((entry) => entry.method === "session/prompt")
    return (prompts[index]?.prompt ?? []) as Array<Record<string, unknown>>
  }

  test("an image the runtime advertises travels as its own ACP block", async () => {
    const h = harness({ imageCapability: true, turns: [[{ text: "seen" }]] })
    await h.settle({ prompt: withImage("what is this") })

    const blocks = sent(h)
    expect(blocks.map((block) => block.type)).toEqual(["text", "image"])
    // Byte for byte what OpenCode handed over: no re-encoding, no path.
    expect(blocks[1]).toMatchObject({ type: "image", mimeType: "image/png", data: PNG })
    // The text render keeps its label either way, so the lineage hash does not
    // depend on what the installed runtime happens to support.
    expect(String(blocks[0]!.text)).toContain("[attachment: image/png]")
    await h.dispose()
  })

  test("a runtime that advertises no image keeps the placeholder and sends text only", async () => {
    const h = harness({ turns: [[{ text: "seen" }]] })
    await h.settle({ prompt: withImage("what is this") })

    const blocks = sent(h)
    expect(blocks.map((block) => block.type)).toEqual(["text"])
    expect(String(blocks[0]!.text)).toContain("[attachment: image/png]")
    await h.dispose()
  })

  test("an image is delivered once, not again on the next turn", async () => {
    const h = harness({ imageCapability: true, turns: [[{ text: "a" }], [{ text: "b" }]] })
    await h.settle({ prompt: withImage("first") })
    await h.settle({
      prompt: [...withImage("first"), { role: "user", content: [{ type: "text", text: "second" }] }],
    })

    expect(sent(h, 0).map((block) => block.type)).toEqual(["text", "image"])
    // The replayed heart of this file's contract: only the newly admitted message.
    expect(sent(h, 1).map((block) => block.type)).toEqual(["text"])
    expect(String(sent(h, 1)[0]!.text)).toContain("second")
    await h.dispose()
  })

  test("a non-image attachment stays a text placeholder", async () => {
    const h = harness({ imageCapability: true, turns: [[{ text: "seen" }]] })
    await h.settle({ prompt: withImage("a document", "application/pdf", "JVBERi0=") })

    const blocks = sent(h)
    expect(blocks.map((block) => block.type)).toEqual(["text"])
    expect(String(blocks[0]!.text)).toContain("[attachment: application/pdf]")
    await h.dispose()
  })

  // A real 1x1 blue PNG, byte-different from `PNG` (a 1x1 red one) and the same media
  // type, so the two messages render to identical text and only the payload differs.
  const OTHER_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mNgYPgPAAEDAQA2dBFAAAAAAElFTkSuQmCC"

  test("the same text carrying a different image is not the message already delivered", async () => {
    // The text render can only say `[attachment: image/png]`, so the lineage check
    // needs the payload's fingerprint: without it the second message hashes exactly
    // like the first, reads as already delivered, and its image is never sent.
    const h = harness({ imageCapability: true, turns: [[{ text: "a" }], [{ text: "b" }]] })
    const first = await h.settle({ prompt: withImage("what is this") })
    expect(first.error).toBeUndefined()

    const swapped = await h.settle({ prompt: withImage("what is this", "image/png", OTHER_PNG) })
    expect(swapped.error).toBeUndefined()

    // A changed payload is a different conversation, so this restarts and seeds the
    // visible history rather than being dropped as a duplicate.
    expect(h.events.some((entry) => entry.event === "session.restarted")).toBe(true)
    const blocks = sent(h, 1)
    expect(blocks.map((block) => block.type)).toEqual(["text", "image"])
    expect(blocks[1]).toMatchObject({ type: "image", mimeType: "image/png", data: OTHER_PNG })
    await h.dispose()
  })

  test("a text-only conversation keeps extending, so older records still match", async () => {
    // A message with no image keys to its own rendered text, which is exactly what a
    // record written before fingerprints existed hashed. If that changed, every
    // existing session would restart on its next turn.
    const h = harness({ imageCapability: true, turns: [[{ text: "a" }], [{ text: "b" }], [{ text: "c" }]] })
    const text = (value: string): LanguageModelV3Prompt => [
      { role: "user", content: [{ type: "text", text: value }] },
    ]
    await h.settle({ prompt: text("one") })
    await h.settle({ prompt: [...text("one"), ...text("two")] })
    await h.settle({ prompt: [...text("one"), ...text("two"), ...text("three")] })

    expect(h.events.some((entry) => entry.event === "session.restarted")).toBe(false)
    // Only the newly admitted message of each turn, which is the reuse being proven.
    expect(sent(h, 1).map((block) => block.type)).toEqual(["text"])
    expect(String(sent(h, 1)[0]!.text)).toContain("two")
    expect(String(sent(h, 1)[0]!.text)).not.toContain("one")
    expect(String(sent(h, 2)[0]!.text)).toContain("three")
    await h.dispose()
  })

  test("a prompt never carries more image blocks than the runtime accepts", async () => {
    // Vibe refuses a ninth image block while preparing the prompt, with the code it
    // also uses for an in-turn failure, so a cap that regressed would not be visible
    // as an error — it would leave the session uncertain. Nine in, eight sent.
    const h = harness({ imageCapability: true, turns: [[{ text: "seen" }]] })
    const many: LanguageModelV3Prompt = [
      {
        role: "user",
        content: [
          { type: "text", text: "many" },
          ...Array.from({ length: 9 }, () => ({ type: "file" as const, mediaType: "image/png", data: PNG })),
        ],
      },
    ]
    const result = await h.settle({ prompt: many })

    expect(result.error).toBeUndefined()
    const blocks = sent(h)
    expect(blocks.filter((block) => block.type === "image")).toHaveLength(8)
    // Every attachment is still named in the text, so the ninth is degraded to its
    // label rather than lost: nine labels means ten split parts.
    expect(String(blocks[0]!.text).split("[attachment: image/png]")).toHaveLength(10)
    await h.dispose()
  })

  test("a restart re-carries the images still visible in the history it re-seeds", async () => {
    // The host rewrote the text of the message but kept the attachment, so the new
    // session is seeded with a history that still shows an image: that image travels
    // again, because this session has never seen it.
    const h = harness({ imageCapability: true, turns: [[{ text: "a" }], [{ text: "b" }]] })
    await h.settle({ prompt: withImage("original") })
    await h.settle({ prompt: withImage("rewritten") })

    expect(h.events.some((entry) => entry.event === "session.restarted")).toBe(true)
    const blocks = sent(h, 1)
    expect(blocks.map((block) => block.type)).toEqual(["text", "image"])
    expect(blocks[1]).toMatchObject({ type: "image", mimeType: "image/png", data: PNG })
    expect(String(blocks[0]!.text)).toContain("<opencode-transcript>")
    await h.dispose()
  })

  test("a lineage restart carries the new message and replays no delivered image", async () => {
    const h = harness({ imageCapability: true, turns: [[{ text: "a" }], [{ text: "b" }]] })
    await h.settle({ prompt: withImage("original") })
    // The host rewrote the history, so the next request seeds a new Vibe session
    // from the visible transcript — and carries no image, because this message has
    // none: an image already delivered is not fed in again.
    await h.settle({ prompt: [{ role: "user", content: [{ type: "text", text: "edited" }] }] })

    const blocks = sent(h, 1)
    expect(blocks.map((block) => block.type)).toEqual(["text"])
    // The seed is the rewritten history and nothing else: the delivered image is
    // not replayed into the new session.
    expect(String(blocks[0]!.text)).toContain("<opencode-transcript>")
    expect(String(blocks[0]!.text)).not.toContain("[attachment:")
    await h.dispose()
  })
})
