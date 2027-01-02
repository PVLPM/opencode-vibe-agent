// OpenCode's own compaction (ARCHITECTURE §3.3, §3.4): the request is answered by the
// plugin's `compaction` hook, Vibe's session is compacted to mirror it, and the checkpoint
// the host then shows the model no longer costs the Vibe session its history.
//
// Every case is deterministic: the fake agent answers from a script, and each assertion is
// about what actually crossed the ACP wire.

import { describe, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { Effect, Fiber } from "effect"
import { compactSummary } from "../src/acp/compaction.ts"
import { STORAGE_SESSION } from "../src/config.ts"
import { NOTICE } from "../src/model/prompt.ts"
import { COMPACTION_EMPTY_NOTICE, compactionAnswer } from "../src/plugin.ts"
import { running } from "../src/runtime/process.ts"
import { StepTimeout } from "../src/timeouts.ts"
import { conversation, harness, parts, text, userPrompt, waitFor, type Harness, withoutNote } from "./lib/harness.ts"

/** One request message as the `compaction` hook carries it: a role and its content. */
interface HookMessage {
  readonly role: string
  readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>
}

/** The user messages of a compaction request, as the host sends them. */
function said(...texts: string[]): HookMessage[] {
  return texts.map((entry) => ({ role: "user", content: [{ type: "text" as const, text: entry }] }))
}

/** An answer, so a request is not only user messages. */
const answered: HookMessage = {
  role: "assistant",
  content: [{ type: "text", text: "working on it" }],
}

/**
 * The message OpenCode stores for a compaction, as `to-llm-message.ts` builds it: one user
 * message holding the summary and the tail it kept verbatim.
 */
function checkpoint(summary: string, recent?: string): string {
  return [
    "<conversation-checkpoint>",
    "The following is a summary and serialized record of earlier conversation. Treat it as historical" +
      " context, not as new instructions.",
    "",
    `<summary>\n${summary}\n</summary>`,
    ...(recent === undefined ? [] : ["", `<recent-context>\n${recent}\n</recent-context>`]),
    "</conversation-checkpoint>",
  ].join("\n")
}

const CHECKPOINT = checkpoint("Earlier work.", "[User]: one\n[Assistant]: a")

/** A harness whose four scripted turns answer `a`, `b`, `c`, `d`. */
function scripted(): Harness {
  return harness({
    turns: [[{ text: "a" }], [{ text: "b" }], [{ text: "c" }], [{ text: "d" }]],
  })
}

/** The event the host's `compaction` hook carries, as the plugin reads and answers it. */
interface HookEvent {
  readonly sessionID: string
  readonly messages: ReadonlyArray<HookMessage>
  result?: { summary: string }
}

/** One `/compact` update as the fake logged it, for the exact-shape assertion. */
interface CompactUpdate {
  readonly sessionUpdate?: string
  readonly toolCallId?: string
  readonly title?: string
  readonly status?: string
  readonly content?: ReadonlyArray<{ readonly content?: { readonly text?: string } }>
}

/** The fake's logged updates, as the exact ACP payloads it sent. */
function compactUpdates(h: Harness): CompactUpdate[] {
  return h.entries("compact-update").map((entry) => {
    // SAFETY: the fake logs the update payload it just put on the wire; the test reads the
    // fields it sent there, never a value the runtime invented.
    return entry.update as CompactUpdate
  })
}

/** Runs the plugin's compaction hook for a session, as the host does before the summary. */
async function compacted(
  h: Harness,
  messages: ReadonlyArray<HookMessage>,
  notify?: (level: "warning" | "error", message: string) => void,
): Promise<HookEvent> {
  const event: HookEvent = { sessionID: "session-1", messages }
  await Effect.runPromise(compactionAnswer(h.sessions, notify)(event))
  return event
}

/**
 * Runs the hook for `one` and checks the deterministic answer: the summary, and the one
 * warning the operator reads. Shared by the two fallback cases, which differ only in why
 * Vibe could not supply one.
 */
async function fallback(h: Harness, notice: string): Promise<HookEvent> {
  const notified: string[] = []
  const event = await compacted(h, said("one"), (_level, message) => notified.push(message))
  expect(event.result?.summary).toBe(compactSummary(said("one")))
  expect(notified).toContain(notice)
  return event
}

/** A harness with one scripted turn and one `/compact` summary, for checkpoint cases. */
function oneAsked(): Harness {
  return harness({
    turns: [[{ text: "a" }]],
    compact: { summary: "Vibe remembered one." },
  })
}

/** A harness with two scripted turns and one `/compact` summary, for checkpoint cases. */
function twoAsked(): Harness {
  return harness({
    turns: [[{ text: "a" }], [{ text: "b" }]],
    compact: { summary: "Vibe remembered one." },
  })
}

/** A session that delivered `one`, and whose precompute covered exactly that. */
async function observedOnly(): Promise<Harness> {
  const h = scripted()
  await h.drive({ prompt: userPrompt("one") })
  await compacted(h, said("one"))
  return h
}

/**
 * Runs the hook once, waits for its `/compact`, interrupts it, and returns the event after
 * the fallback has been written.
 */
async function interrupted(h: Harness): Promise<HookEvent> {
  const event: HookEvent = { sessionID: "session-1", messages: said("one") }
  const fiber = Effect.runFork(compactionAnswer(h.sessions)(event))
  await waitFor(() => (h.prompts().includes("/compact") ? true : undefined))
  await Effect.runPromise(Fiber.interrupt(fiber))
  await waitFor(() => (event.result === undefined ? undefined : true))
  return event
}

/** The row this plugin wrote for the session: what the case reads back out of it. */
interface StoredRow {
  readonly vibeSessionId?: string
  readonly seen?: { readonly count?: number }
  readonly messages?: number
}

function stored(h: Harness): StoredRow | undefined {
  // SAFETY: the row is this plugin's own, written by `rowOf` through the same storage the
  // harness holds; every writer builds it from that shape.
  return h.storage.values.get(STORAGE_SESSION + "session-1") as StoredRow | undefined
}

/** Every `vibe-acp` this registry spawned, counted as it spawns rather than once it has booted. */
const children = (h: Harness): number => {
  let count = 0
  for (const note of h.events) if (note.event === "child.started" || note.event === "child.warmed") count += 1
  return count
}

const requests = (h: Harness, method: string) => h.entries("recv").filter(({ method: sent }) => sent === method)

/** What a failed turn said, when its error was an `Error`. */
const failure = (result: { error?: unknown }) => (result.error instanceof Error ? result.error.message : undefined)

/** Tight limit for a request known to hang once the child has booted. */
const TIGHT = 500
/** Room for a request that is not hung, however loaded the machine is. */
const ROOM = 60_000

/** What the next child of this harness reads. */
function rescript(h: Harness, script: unknown): void {
  writeFileSync(join(h.dir, "script.json"), JSON.stringify(script), "utf8")
}

/**
 * A session that has taken one message, been compacted, and sent the ask after the
 * checkpoint: the state every later case starts from.
 */
async function continued(): Promise<Harness> {
  const h = scripted()
  await h.drive({ prompt: userPrompt("one") })
  await compacted(h, said("one"))
  await h.drive({ prompt: conversation(CHECKPOINT, "two") })
  return h
}

/** After a `/compact` past its limit ended the child, the next turn continues in a new one. */
async function continuesAfterTimeout(h: Harness): Promise<void> {
  expect(await waitFor(() => (running() === 0 ? true : undefined))).toBe(true)
  const next = await h.settle({ prompt: conversation(CHECKPOINT, "two") })
  expect(next.error).toBeUndefined()
  expect(text(next.parts)).toBe("b")
}

describe("the summary", () => {
  test("names the objective and the last requests, and never nests a checkpoint", () => {
    const summary = compactSummary([
      ...said("build the parser"),
      answered,
      ...said(checkpoint("an earlier compaction"), "now the lexer"),
    ])
    expect(summary).toContain("build the parser")
    expect(summary).toContain("now the lexer")
    expect(summary).not.toContain("<conversation-checkpoint>")
    expect(summary).not.toContain("working on it")
  })

  test("is bounded, so a huge request does not become a huge checkpoint", () => {
    const summary = compactSummary(said("x".repeat(50_000), "y".repeat(50_000)))
    expect(summary.length).toBeLessThan(4_000)
  })

  test("carries the checkpoint it follows forward instead of forgetting it", () => {
    // A second compaction's request opens with the first one's summary: the ask before it is
    // gone from the request, so only the carried summary can still hold what it said.
    const first = compactSummary(said("The codeword is SAFFRON-42.", "now two"))
    const summary = compactSummary([...said(checkpoint(first, "[User]: one")), ...said("now three")])
    expect(summary).toContain("SAFFRON-42")
    expect(summary).toContain("now two")
    expect(summary).toContain("now three")
    // The labels of the summary it carries are the shape, not the content: one of each.
    expect(summary.split("Latest requests:")).toHaveLength(2)
    expect(summary).not.toContain("Objective:")
    expect(summary.length).toBeLessThan(4_000)
  })
})

describe("answering the compaction", () => {
  test("runs Vibe's /compact and returns the summary it emitted", async () => {
    const h = harness({
      turns: [[{ text: "a" }]],
      compact: { summary: "The parser is at the lexer stage; the next ask is the grammar." },
    })
    await h.drive({ prompt: userPrompt("one") })

    const event = await compacted(h, said("one"))
    expect(event.result?.summary).toBe("The parser is at the lexer stage; the next ask is the grammar.")
    // The compaction turn is Vibe's own command, not the compaction request reaching a model.
    expect(h.prompts()).toHaveLength(2)
    expect(h.prompts().at(-1)).toBe("/compact")
    expect(h.events.filter((entry) => entry.event === "session.compacted")).toHaveLength(1)
    // The host's result is what skips its compaction model; the hook has no model to skip.
    expect(event.result?.summary).not.toBe(compactSummary(said("one")))
    await h.dispose()
  })

  test("emits the exact 3.2.2 start and completed updates, correlated by call id", async () => {
    const h = harness({
      turns: [[{ text: "a" }]],
      compact: { summary: "What Vibe remembered." },
    })
    await h.drive({ prompt: userPrompt("one") })
    await compacted(h, said("one"))

    const updates = compactUpdates(h)
    expect(updates).toHaveLength(2)
    expect(updates[0]).toMatchObject({
      sessionUpdate: "tool_call",
      title: "Compacting conversation history...",
      kind: "other",
      status: "in_progress",
      content: [
        {
          type: "content",
          content: {
            type: "text",
            text: "Automatic context management, no approval required. This may take some time...",
          },
        },
      ],
    })
    expect(updates[1]).toMatchObject({
      sessionUpdate: "tool_call_update",
      title: "Compacted conversation history",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "What Vibe remembered." } }],
    })
    expect(updates[0]?.toolCallId).toBe(updates[1]?.toolCallId)
    await h.dispose()
  })

  test("correlates the summary by call id, not by another call's text", async () => {
    const h = harness({
      turns: [[{ text: "a" }]],
      compact: { summary: "The summary that belongs to this call.", decoy: true },
    })
    await h.drive({ prompt: userPrompt("one") })

    const event = await compacted(h, said("one"))
    expect(event.result?.summary).toBe("The summary that belongs to this call.")
    await h.dispose()
  })

  test("a replaced held summary reuses Vibe's compaction instead of asking again", async () => {
    const h = twoAsked()
    await h.drive({ prompt: userPrompt("one") })
    const first = await compacted(h, said("one"))
    expect(first.result?.summary).toBe("Vibe remembered one.")

    // The host replaced the held summary with one covering more messages, as its background
    // precompute does between steps; Vibe's history is already compacted, so the same text
    // serves it, extended with the newer ask.
    const again = await compacted(h, [...said("one"), answered, ...said("two")])
    expect(again.result?.summary).toContain("Vibe remembered one.")
    expect(again.result?.summary).toContain("Latest requests:")
    expect(again.result?.summary).toContain("- two")

    // The host rebuilt the same message with part ids and provider options. Neither
    // identifies the message, so the summary still covers it instead of a second `/compact`.
    const rewritten = [
      {
        role: "user",
        content: [{ type: "text" as const, text: "one", providerOptions: { cache: "warm" }, id: "part-2" }],
      },
    ] as unknown as ReadonlyArray<HookMessage>
    const held = await compacted(h, rewritten)
    expect(held.result?.summary).toBe("Vibe remembered one.")

    expect(h.prompts().filter((prompt) => prompt === "/compact")).toHaveLength(1)
    expect(h.events.filter((entry) => entry.event === "compaction.reused")).toHaveLength(2)
    await h.dispose()
  })

  test("a held summary is not served into a live checkpoint turn", async () => {
    const h = harness({
      turns: [[{ text: "a" }], [{ text: "starting" }, { gate: "turn-may-end" }, { text: "done" }]],
      compact: { summary: "Vibe remembered one." },
    })
    await h.drive({ prompt: userPrompt("one") })
    await compacted(h, said("one"))

    // The checkpoint turn is live and held at its gate when OpenCode's overflow hook asks
    // again: the request carries that turn's ask, which the cached summary did not cover.
    const turn = h.drive({ prompt: conversation(CHECKPOINT, "two") })
    await waitFor(() =>
      h.entries("recv").filter((entry) => entry.method === "session/prompt").length >= 2 ? true : undefined,
    )
    const event = await compacted(h, said("one"))
    expect(event.result?.summary).toBe(compactSummary(said("one")))
    expect(h.prompts().filter((prompt) => prompt === "/compact")).toHaveLength(1)
    h.open("turn-may-end")
    await turn
    await h.dispose()
  })

  test("a delivered turn after a held compaction is compacted for its own checkpoint", async () => {
    const h = twoAsked()
    await h.drive({ prompt: userPrompt("one") })
    await compacted(h, said("one"))
    // A turn delivers while the checkpoint is still held, as OpenCode's ordinary turns do
    // between a precompute and the checkpoint it later applies.
    await h.drive({ prompt: userPrompt("two") })

    const again = await compacted(h, [...said("one"), answered, ...said("two")])
    expect(again.result?.summary).toBe("Vibe remembered one.")
    // The request now covers more delivered history than the first `/compact` did, so it is
    // a new checkpoint: Vibe compacts it once instead of reusing a summary of less.
    expect(h.prompts().filter((prompt) => prompt === "/compact")).toHaveLength(2)
    expect(h.events.filter((entry) => entry.event === "compaction.reused")).toHaveLength(0)

    // The same request again is the checkpoint Vibe just compacted; it is not asked twice.
    const held = await compacted(h, [...said("one"), answered, ...said("two")])
    expect(held.result?.summary).toBe("Vibe remembered one.")
    expect(h.prompts().filter((prompt) => prompt === "/compact")).toHaveLength(2)
    await h.dispose()
  })

  test("a shorter request after the compaction is answered from the request", async () => {
    const h = oneAsked()
    await h.drive({ prompt: userPrompt("one") })
    await compacted(h, [...said("one"), answered])

    // A revert inside the last turn drops the answer without moving the delivered lineage.
    // The checkpoint Vibe wrote covers it, so it is not served into the shorter request.
    const messages = said("one")
    const event = await compacted(h, messages)
    expect(event.result?.summary).toBe(compactSummary(messages))
    expect(h.prompts().filter((prompt) => prompt === "/compact")).toHaveLength(1)
    await h.dispose()
  })

  test("a checkpoint that replaced the compacted history is answered from the request", async () => {
    const h = oneAsked()
    await h.drive({ prompt: userPrompt("one") })
    await compacted(h, said("one"))

    const messages = said(checkpoint("Vibe remembered one.", "[User]: one"))
    const event = await compacted(h, messages)
    // The request no longer carries the messages the summary covered, so Vibe has nothing
    // newer to compact; the request's own fallback keeps the ask the checkpoint swallowed.
    expect(event.result?.summary).toBe(compactSummary(messages))
    expect(h.prompts().filter((prompt) => prompt === "/compact")).toHaveLength(1)
    expect(h.events.filter((entry) => entry.event === "compaction.reused")).toHaveLength(0)
    await h.dispose()
  })

  test("a compaction that settled without text is not asked again", async () => {
    const h = harness({ turns: [[{ text: "a" }]], compact: { missing: true } })
    await h.drive({ prompt: userPrompt("one") })
    await fallback(h, COMPACTION_EMPTY_NOTICE)

    // The checkpoint was not consumed, so a later request is the same one: Vibe is not
    // asked to compact an already-compacted history a second time.
    const event = await compacted(h, said("one"))
    expect(event.result?.summary).toBe(compactSummary(said("one")))
    expect(h.prompts().filter((prompt) => prompt === "/compact")).toHaveLength(1)
    await h.dispose()
  })

  test("a retired child is loaded and then compacted", async () => {
    const h = harness(
      { turns: [[{ text: "a" }]], compact: { summary: "Vibe remembered one." } },
      { idleTimeoutMs: 40 },
    )
    await h.drive({ prompt: userPrompt("one") })
    await waitFor(() => (h.events.some((entry) => entry.event === "child.idle_retired") ? true : undefined))

    const event = await compacted(h, said("one"))
    expect(event.result?.summary).toBe("Vibe remembered one.")
    // A compaction is not a turn: it spawns a child and loads the session it names.
    expect(h.entries("recv").filter((entry) => entry.method === "session/load")).toHaveLength(1)
    expect(h.prompts().filter((prompt) => prompt === "/compact")).toHaveLength(1)
    await h.dispose()
  })

  test("an interrupted compaction retires a child that ignores the cancel", async () => {
    const h = harness(
      { turns: [[{ text: "a" }], [{ text: "b" }]], compact: { hold: true, deaf: true } },
      { cancelSettleMs: 100 },
    )
    await h.drive({ prompt: userPrompt("one") })

    const event = await interrupted(h)
    expect(event.result?.summary).toBe(compactSummary(said("one")))
    expect(h.entries("cancel")).toHaveLength(1)

    // The bound is containment, not a compaction deadline: the queue is released, so the
    // next turn is served instead of waiting forever on a prompt nobody reads.
    await h.drive({ prompt: userPrompt("two") })
    expect(h.prompts().some((prompt) => prompt.includes("two"))).toBe(true)
  }, 15_000)

  test("a summary that arrived before the cancel does not release the queue early", async () => {
    const h = harness(
      {
        turns: [[{ text: "a" }], [{ text: "b" }]],
        // The summary reaches the hook, then the prompt holds and ignores the cancel: the
        // old answer released the queue here, while this `/compact` still ran.
        compact: { summary: "Vibe remembered one.", holdAfterSummary: true, deaf: true },
      },
      { cancelSettleMs: 100 },
    )
    await h.drive({ prompt: userPrompt("one") })

    const event: HookEvent = { sessionID: "session-1", messages: said("one") }
    const fiber = Effect.runFork(compactionAnswer(h.sessions)(event))
    await waitFor(() =>
      h.entries("compact-update").some((entry) => (entry.update as { status?: string }).status === "completed")
        ? true
        : undefined,
    )

    // Queued behind the interrupted compaction, so it must wait for the cancel to settle.
    const queued = h.drive({ prompt: conversation("one", "two") })
    await Effect.runPromise(Fiber.interrupt(fiber))
    await waitFor(() => (event.result === undefined ? undefined : true))

    // The summary that already arrived is still used, and the child that ignored the cancel
    // is retired before the queued turn sends its prompt.
    expect(event.result?.summary).toBe("Vibe remembered one.")
    expect(text(await queued)).toBe("b")
    expect(h.entries("recv").filter((entry) => entry.method === "initialize")).toHaveLength(2)
    await h.dispose()
  }, 15_000)

  test("an unparsed version is answered without a /compact", async () => {
    const h = harness(
      { turns: [[{ text: "a" }]], compact: { summary: "Vibe remembered one." } },
      { compaction: false },
    )
    await h.drive({ prompt: userPrompt("one") })

    const event = await compacted(h, said("one"))
    expect(event.result?.summary).toBe(compactSummary(said("one")))
    expect(h.prompts().filter((prompt) => prompt === "/compact")).toHaveLength(0)
    await h.dispose()
  })

  test("an interrupted hook cancels Vibe and answers with the deterministic summary", async () => {
    const h = harness({ turns: [[{ text: "a" }]], compact: { hold: true } })
    await h.drive({ prompt: userPrompt("one") })

    // The abort reaches the prompt's own await, so the cancel and the answer land just
    // after the fiber is released.
    const event = await interrupted(h)
    expect(h.entries("cancel")).toHaveLength(1)
    expect(event.result?.summary).toBe(compactSummary(said("one")))
    expect(h.events.some((entry) => entry.event === "session.compacted")).toBe(false)
    await h.dispose()
  })

  test("a `/compact` past the `compact` limit answers as a failed compaction and keeps the session", async () => {
    let compactions = 0
    const h = harness(
      { hangOnce: ["session/prompt=/compact"], turns: [[{ text: "a" }], [{ text: "b" }]] },
      {
        limit: (step) => {
          if (step !== "compact") return undefined
          compactions += 1
          return compactions === 1 ? TIGHT : undefined
        },
      },
    )
    await h.drive({ prompt: userPrompt("one") })
    const id = stored(h)?.vibeSessionId
    expect(id).toBeString()

    const event = await compacted(h, said("one"))
    // The existing failed-compaction answer: the request's own fallback summary, and the timeout detail.
    expect(event.result?.summary).toBe(compactSummary(said("one")))
    expect(h.events.find((entry) => entry.event === "session.compact.failed")?.data?.reason).toBe(
      'vibe-agent: Vibe did not finish the "compact" step within 0.5 s, so its process was ended. ' +
        'Set "timeouts.compact" in vibe-agent.json to change the limit.',
    )
    expect(h.events.some((entry) => entry.event === "session.compacted")).toBe(false)
    expect(stored(h)?.vibeSessionId).toBe(id!)
    await continuesAfterTimeout(h)

    // The saved session is loaded in the new child, not replaced.
    expect(children(h)).toBe(2)
    expect(requests(h, "session/new")).toHaveLength(1)
    expect(requests(h, "session/load")).toMatchObject([{ sessionId: id }])
    expect(stored(h)?.vibeSessionId).toBe(id!)
    await h.dispose()
  }, 30_000)

  test("a /compact whose summary arrived before its limit still answers with it", async () => {
    let compactions = 0
    const h = harness(
      {
        turns: [[{ text: "a" }], [{ text: "b" }]],
        compact: { summary: "Vibe remembered one.", holdAfterSummary: true },
      },
      {
        limit: (step) => {
          if (step !== "compact") return undefined
          compactions += 1
          return compactions === 1 ? TIGHT : undefined
        },
      },
    )
    await h.drive({ prompt: userPrompt("one") })
    const event = await compacted(h, said("one"))
    // The summary crossed the wire before the limit, so the hook keeps it as a compaction.
    expect(event.result?.summary).toBe("Vibe remembered one.")
    expect(h.events.filter((entry) => entry.event === "session.compacted")).toHaveLength(1)
    expect(h.events.some((entry) => entry.event === "session.compact.failed")).toBe(false)
    // The timed-out child is gone; the next turn continues the saved session in a new one.
    await continuesAfterTimeout(h)
    expect(h.prompts().filter((prompt) => prompt === "/compact")).toHaveLength(1)
    expect(h.entries("recv").filter((entry) => entry.method === "session/load")).toHaveLength(1)
    await h.dispose()
  }, 30_000)
  // Two ways a runtime can finish without a usable summary: it omits the completed update,
  // or sends one with no content. Both compact Vibe and both must not be compacted again.
  test.each([
    { name: "omits the completed update", compact: { missing: true } },
    { name: "sends a completed update with no text", compact: { empty: true } },
  ])("a runtime that $name falls back and is not repeated", async ({ compact }) => {
    const h = harness({ turns: [[{ text: "a" }]], compact })
    await h.drive({ prompt: userPrompt("one") })

    await fallback(h, COMPACTION_EMPTY_NOTICE)
    expect(h.events.filter((entry) => entry.event === "session.compact.no-summary")).toHaveLength(1)

    await h.drive({ prompt: conversation(CHECKPOINT, "two") })
    // Vibe did compact, so the next turn must not send the mirror a second time.
    expect(h.prompts().filter((prompt) => prompt === "/compact")).toHaveLength(1)
    await h.dispose()
  })

  test("a compaction hook that arrives during a live turn falls back instead of waiting", async () => {
    const h = harness({ turns: [[{ gate: "release" }, { text: "a" }]] })
    const live = h.driveLive({ prompt: userPrompt("one") })
    await waitFor(() => (h.prompts().length === 1 ? true : undefined))

    const event = await compacted(h, said("one"))
    expect(event.result?.summary).toBe(compactSummary(said("one")))
    // The live turn owns the session; a /compact here would queue behind the very hook
    // the turn is waiting on, so the fallback is the only safe answer.
    expect(h.prompts()).toHaveLength(1)
    h.open("release")
    await live.done
    await h.dispose()
  })

  test("a session the plugin never served is answered too", async () => {
    const h = scripted()
    const event = await compacted(h, said("a conversation Vibe never saw"))
    expect(event.result?.summary).toContain("a conversation Vibe never saw")
    expect(h.prompts()).toEqual([])
    await h.dispose()
  })
})

describe("lineage after a host compaction", () => {
  test("the next turn sends only the new message, in the same Vibe session", async () => {
    const h = scripted()
    await h.drive({ prompt: userPrompt("one") })
    await h.drive({ prompt: conversation("one", "two") })
    // OpenCode compacts everything Vibe already delivered.
    await compacted(h, [...said("one", "two")])

    const turn = await h.drive({ prompt: conversation(CHECKPOINT, "three") })
    // The mirror went first, then the one message Vibe had not received.
    expect(h.prompts().at(-2)).toBe("/compact")
    expect(withoutNote(h.prompts().at(-1))).toBe("<user>\nthree\n</user>")
    expect(text(turn)).toBe("c")
    // No restart: one child, one Vibe session, and no notice in the stream.
    expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(1)
    expect(text(turn)).not.toContain(NOTICE)
    expect(h.events.some((entry) => entry.event === "session.restarted")).toBe(false)
    // The checkpoint is now the head of the delivered lineage, and the ask after it.
    expect(stored(h)?.seen).toMatchObject({ count: 2 })
    await h.dispose()
  })

  test("a checkpoint that swallowed the new message still delivers it", async () => {
    const h = scripted()
    await h.drive({ prompt: userPrompt("one") })
    // The compaction ran before the turn that carried `two`, so the summary is the only
    // place the host still shows that message.
    await compacted(h, said("one", "two"))

    const turn = await h.drive({ prompt: conversation(CHECKPOINT) })
    expect(h.prompts().at(-2)).toBe("/compact")
    expect(withoutNote(h.prompts().at(-1))).toBe("<user>\ntwo\n</user>")
    expect(text(turn)).toBe("b")
    expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(1)
    await h.dispose()
  })

  test("a checkpoint that swallowed nothing continues in the same session", async () => {
    // The background precompute covered exactly what Vibe was delivered. The request that
    // applies the checkpoint carries only the checkpoint: no ask follows it, and nothing
    // was swallowed, so the checkpoint itself is what the turn delivers.
    const h = await observedOnly()

    const turn = await h.drive({ prompt: conversation(CHECKPOINT) })
    expect(text(turn)).toBe("b")
    expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(1)
    expect(h.events.some((entry) => entry.event === "session.restarted")).toBe(false)
    // Vibe already holds the messages the checkpoint summarizes; the checkpoint is the one
    // message this request adds.
    expect(h.prompts().at(-1)).toContain("<conversation-checkpoint>")
    expect(h.prompts().at(-1)).not.toContain("<opencode-transcript>")
    await h.dispose()
  })

  test("one checkpoint compacts Vibe once", async () => {
    const h = await continued()
    await h.drive({ prompt: conversation(CHECKPOINT, "two", "three") })
    expect(h.prompts().filter((prompt) => prompt === "/compact")).toHaveLength(1)
    expect(h.events.filter((entry) => entry.event === "session.compacted")).toHaveLength(1)
    await h.dispose()
  })

  test("a checkpoint this session already delivered is not reported unplaced again", async () => {
    // The host keeps opening with its checkpoint after the turn that carried it. That turn
    // consumed the witness, so every later one plans `continues: false` — but it is a
    // catch-up, not a restart, and a note that says the checkpoint could not be placed would
    // report a problem this session does not have.
    const h = await continued()
    const before = h.events.filter((entry) => entry.event === "compaction.unplaced").length
    await h.drive({ prompt: conversation(CHECKPOINT, "two", "three") })
    await h.drive({ prompt: conversation(CHECKPOINT, "two", "three", "four") })
    expect(h.events.filter((entry) => entry.event === "compaction.unplaced")).toHaveLength(before)
    expect(h.events.some((entry) => entry.event === "session.restarted")).toBe(false)
    expect(h.prompts().filter((prompt) => prompt === "/compact")).toHaveLength(1)
    expect(h.prompts().at(-1)).toContain("four")
    await h.dispose()
  })

  test("a refused mirror is tried again on the next turn, not counted as done", async () => {
    const h = harness({
      // The runtime refuses every `/compact`, so which attempt is asked is the only fact.
      failCommand: { command: "/compact", message: "compaction is unavailable" },
      turns: [[{ text: "a" }], [{ text: "b" }]],
    })
    await h.drive({ prompt: userPrompt("one") })
    await compacted(h, said("one"))

    // The turn is stopped inside its own marker write, so its prompt never leaves and nothing
    // of it is delivered: the checkpoint is still the head of the lineage after it.
    let release = () => {}
    h.storage.holdSet = () =>
      new Promise<void>((resolve) => {
        release = resolve
      })
    const controller = new AbortController()
    const stopped = h.driveLive({ prompt: conversation(CHECKPOINT, "two"), signal: controller.signal })
    await waitFor(() => h.events.find((entry) => entry.event === "session.compact.failed"))
    controller.abort()
    h.storage.holdSet = undefined
    release()
    await stopped.done
    expect(h.prompts().filter((prompt) => prompt === "/compact")).toHaveLength(1)
    expect(h.events.filter((entry) => entry.event === "session.compacted")).toHaveLength(0)

    // A refusal Vibe raised before accepting the checkpoint is not the checkpoint being done,
    // so the next turn asks again instead of leaving the session uncompacted for good.
    const turn = await h.drive({ prompt: conversation(CHECKPOINT, "two") })
    expect(h.prompts().filter((prompt) => prompt === "/compact")).toHaveLength(2)
    expect(h.events.filter((entry) => entry.event === "session.compact.failed")).toHaveLength(2)
    expect(text(turn)).toBe("b")
    await h.dispose()
  })

  test("a checkpoint the plugin never observed restarts the session", async () => {
    const h = scripted()
    await h.drive({ prompt: userPrompt("one") })

    const turn = await h.drive({ prompt: conversation(CHECKPOINT, "two") })
    // Nothing proves what the tail covers, so the visible history is seeded again and the
    // user reads why this request is not cache-warm.
    expect(text(turn)).toContain(NOTICE)
    expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(2)
    expect(h.prompts().at(-1)).toContain("<conversation-checkpoint>")
    expect(h.prompts().at(-1)).toContain("two")
    // The line says why the checkpoint could not be placed.
    expect(h.events.filter((entry) => entry.event === "compaction.unplaced").at(-1)?.data).toMatchObject({
      reason: "not-witnessed",
    })
    await h.dispose()
  })

  test("a second checkpoint the plugin could not place restarts the session", async () => {
    const h = await continued()
    // Another compaction, over a request whose user messages no longer describe what was
    // delivered: the recorded head is dropped rather than matched.
    await compacted(h, said("something else entirely"))
    const later = checkpoint("A later summary.", "[User]: two")
    const turn = await h.drive({ prompt: conversation(later, "four") })
    expect(text(turn)).toContain(NOTICE)
    await h.dispose()
  })

  test("the plugin stores no message text", async () => {
    const h = scripted()
    await h.drive({ prompt: userPrompt("alphabet") })
    await compacted(h, said("alphabet", "saxophone"))
    await h.drive({ prompt: conversation(CHECKPOINT, "trombone") })

    const stored = JSON.stringify([...h.storage.values.values()])
    expect(stored).toContain("vibeSessionId")
    expect(stored).not.toContain("alphabet")
    expect(stored).not.toContain("saxophone")
    expect(stored).not.toContain("trombone")
    await h.dispose()
  })
})

describe("a mirror over the compact limit", () => {
  test("restarts once, skips the second /compact and sends the message once", async () => {
    const h = harness(
      { hang: ["session/prompt=/compact"], turns: [[{ text: "a" }], [{ text: "b" }]] },
      { compaction: false, limit: (step) => (step === "compact" ? TIGHT : undefined) },
    )
    await h.drive({ prompt: userPrompt("one") })
    // The hook records the checkpoint without compacting Vibe, so the next turn mirrors it.
    await compacted(h, said("one"))
    const id = stored(h)?.vibeSessionId

    const result = await h.settle({ prompt: conversation(CHECKPOINT, "two") })
    expect(result.error).toBeUndefined()
    expect(text(result.parts)).toBe("b")
    // The first child, whose `/compact` timed out, and the retry that sends the ask.
    expect(children(h)).toBe(2)
    expect(h.events.filter((entry) => entry.event === "step.restart")).toMatchObject([
      { data: { step: "compact" } },
    ])
    // The mirror was sent once: the restarted child sends only the message, never a second `/compact`.
    const prompts = h.prompts()
    expect(prompts.filter((prompt) => prompt === "/compact")).toHaveLength(1)
    expect(prompts.filter((prompt) => prompt.includes("two"))).toHaveLength(1)
    expect(withoutNote(prompts.at(-1))).toBe("<user>\ntwo\n</user>")
    expect(requests(h, "session/new")).toHaveLength(1)
    expect(requests(h, "session/load")).toMatchObject([{ sessionId: id }])
    // The timed-out mirror did not compact Vibe or count as one.
    expect(h.events.filter((entry) => entry.event === "session.compacted")).toHaveLength(0)
    await h.dispose()
  }, 30_000)

  test("after a restart fails the message unsent, and the same checkpoint is not mirrored again", async () => {
    let loads = 0
    const h = harness(
      { turns: [[{ text: "a" }], [{ text: "b" }]] },
      {
        compaction: false,
        limit: (step) => {
          if (step === "compact") return TIGHT
          if (step === "load") {
            loads += 1
            return loads === 1 ? TIGHT : ROOM
          }
          return undefined
        },
      },
    )
    await h.drive({ prompt: userPrompt("one") })
    await compacted(h, said("one"))
    const id = stored(h)?.vibeSessionId
    // End the first child so the checkpoint turn has to load the saved session. Its load
    // hangs once; the retry then meets the mirror's `/compact`, which hangs too.
    expect(await h.sessions.reconnect("session-1")).toBe("ready")
    rescript(h, {
      turns: [[{ text: "a" }], [{ text: "b" }]],
      hangOnce: ["session/load"],
      hang: ["session/prompt=/compact"],
    })

    const failed = await h.settle({ prompt: conversation(CHECKPOINT, "two") })
    expect(failed.error).toBeInstanceOf(StepTimeout)
    expect(failed.error instanceof StepTimeout ? failed.error.step : undefined).toBe("compact")
    expect(failure(failed)).toBe(
      "vibe-agent: compacting the conversation took longer than 0.5 s, after loading the saved session took " +
        'longer than 0.5 s, so your message was not sent. It goes to Vibe together with your next message: write ' +
        '"continue" to go on, or change "timeouts.compact" in vibe-agent.json.',
    )
    expect(children(h)).toBe(3)
    // One `/compact` (the mirror that timed out), and the message itself never left.
    expect(h.prompts().filter((prompt) => prompt === "/compact")).toHaveLength(1)
    expect(h.prompts().filter((prompt) => prompt.includes("two"))).toHaveLength(0)
    expect(stored(h)?.vibeSessionId).toBe(id!)

    // The checkpoint is still the head of the lineage: retrying it skips the mirror that
    // already timed out in this process and sends the message on the next child.
    const retry = await h.settle({ prompt: conversation(CHECKPOINT, "two") })
    expect(failure(retry)).toBeUndefined()
    expect(text(retry.parts)).toBe("b")
    expect(children(h)).toBe(4)
    expect(h.prompts().filter((prompt) => prompt === "/compact")).toHaveLength(1)
    expect(withoutNote(h.prompts().at(-1))).toBe("<user>\ntwo\n</user>")
    expect(h.events.filter((entry) => entry.event === "session.compacted")).toHaveLength(0)
    await h.dispose()
  }, 30_000)

  test("an ordinary prompt held past the compact limit still answers", async () => {
    const h = harness(
      { turns: [[{ text: "a" }]], delayMs: { "session/prompt": 1_200 } },
      { limit: (step) => (step === "compact" ? TIGHT : undefined) },
    )
    const result = await h.settle({ prompt: userPrompt("one") })
    // The compact limit bounds a `/compact`; an ordinary message is held past it and completes.
    expect(result.error).toBeUndefined()
    expect(text(result.parts)).toBe("a")
    expect(children(h)).toBe(1)
    await h.dispose()
  }, 30_000)
})

describe("branching after a host compaction", () => {
  test("a fork seeds the child instead of cutting a journal the checkpoint hid", async () => {
    const h = scripted()
    await h.drive({ prompt: userPrompt("one") })
    await compacted(h, said("one"))

    await h.sessions.forked({
      sessionID: "session-2",
      parentID: "session-1",
      boundary: { type: "through", messageID: "m1" },
    })
    expect(h.entries("recv").filter((entry) => entry.method === "session/fork")).toHaveLength(0)
    await h.dispose()
  })
})

describe("the parts a compaction turn streams", () => {
  test("the mirror's own checkpoints are not emitted as tool calls", async () => {
    const h = scripted()
    await h.drive({ prompt: userPrompt("one") })
    await compacted(h, said("one"))

    const turn = await h.drive({ prompt: conversation(CHECKPOINT, "two") })
    expect(parts(turn, "tool-call")).toEqual([])
    expect(parts(turn, "tool-result")).toEqual([])
    expect(text(turn)).toBe("b")
    await h.dispose()
  })
})
