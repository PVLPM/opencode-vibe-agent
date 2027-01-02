// Native branch support (ARCHITECTURE §3.4): when OpenCode forks or reverts a
// message, the Vibe session follows with `session/fork` or `rewind/to` instead
// of a text seed. Every case is driven through the same scripted child as the
// rest of the suite; the fake keeps a real user-message journal for these.

import { describe, expect, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Schema } from "effect"
import { NOTICE } from "../src/model/prompt.ts"
import { applyBranchEvent } from "../src/plugin.ts"
import { running } from "../src/runtime/process.ts"
import { StepTimeout, type TimeoutKey } from "../src/timeouts.ts"
import {
  conversation,
  finish,
  harness,
  MemoryStorage,
  notices,
  text,
  waitFor,
  type HarnessOptions,
  type Settled,
  withoutNote,
} from "./lib/harness.ts"

type UserItem = string | { readonly id: string; readonly text: string }

/** Whether a case spelled a user message out with its own id, or with its text alone. */
const isMessage: (value: UserItem) => value is { readonly id: string; readonly text: string } = Schema.is(
  Schema.Struct({ id: Schema.String, text: Schema.String }),
)

function context(...messages: ReadonlyArray<{ readonly id: string; readonly text: string }>) {
  return messages.map((message) => ({
    id: message.id,
    role: "user" as const,
    content: [{ type: "text" as const, text: message.text }],
  }))
}

/** The ids an OpenCode context hook would carry, `m1`, `m2`, ... by position. */
function ctx(...items: ReadonlyArray<UserItem>) {
  return context(
    ...items.map((item, index) => (isMessage(item) ? item : { id: `m${index + 1}`, text: item })),
  )
}

function journal(...items: ReadonlyArray<UserItem>) {
  return conversation(...items.map((item) => (isMessage(item) ? item.text : item)))
}

/** A message the host showed that is not a user message: the answer that ends a turn. */
interface AnswerItem {
  readonly answer: string
}

const isAnswer: (value: UserItem | AnswerItem) => value is AnswerItem = Schema.is(
  Schema.Struct({ answer: Schema.String }),
)

/**
 * The context hook as OpenCode builds it: the user messages a case names, with the answers
 * the host stored after them. A branch boundary may name either — the message that ends a
 * turn is an answer — and both roles reach `observeContext` here (§3.4).
 */
function thread(...items: ReadonlyArray<UserItem | AnswerItem>) {
  const shown: Array<{
    id: string
    role: "user" | "assistant"
    content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>
  }> = []
  let position = 0
  for (const item of items) {
    if (isAnswer(item)) {
      shown.push({ id: item.answer, role: "assistant", content: [{ type: "text", text: "answer" }] })
      continue
    }
    position += 1
    const named = isMessage(item) ? item : { id: `m${position}`, text: item }
    shown.push({ id: named.id, role: "user", content: [{ type: "text", text: named.text }] })
  }
  return shown
}

/** A parent with two delivered turns: two journal entries, and a context of two messages. */
async function boundaryParent() {
  const h = scripted(3)
  await say(h, "session-1", "one")
  await say(h, "session-1", "one", "two")
  return h
}

/**
 * Boundaries that name a message which is not a user message, against a parent whose journal
 * is `u1` then `u2`. `entry` is the Vibe entry the fork must start at, or none when no prompt
 * edge answers the boundary.
 */
const PLACEMENTS: ReadonlyArray<
  readonly [
    what: string,
    boundary: { readonly type: "before" | "through"; readonly messageID: string },
    entry: string | undefined,
  ]
> = [
  ["through the answer that ends the last turn", { type: "through", messageID: "a2" }, "u2"],
  ["through an answer between two prompts", { type: "through", messageID: "a1" }, "u1"],
  ["before the answer that ends the last turn", { type: "before", messageID: "a2" }, "u2"],
  ["through an id the context hook never showed", { type: "through", messageID: "a9" }, undefined],
]

/** Rewinds that name an answer: the entry Vibe must remove, or none when nothing follows it. */
const REWINDS: ReadonlyArray<readonly [what: string, to: string, entry: string | undefined]> = [
  ["the answer between two prompts", "a1", "u2"],
  ["the answer that ends the last turn", "a2", undefined],
]

/** The fake's journal ids are allocated by its own counter: u1, u2, ... */
function received(h: ReturnType<typeof harness>, method: string) {
  return h.entries("recv").filter((entry) => entry.method === method)
}

/** The script knobs these cases set; the fake accepts any of them and the rest of its shape. */
interface ScriptExtra {
  readonly fork?: boolean
  readonly forkError?: { readonly code: number; readonly message: string }
  readonly rewindError?: { readonly code: number; readonly message: string }
  readonly load?: { readonly error: string; readonly errorOnce?: boolean }
  readonly hang?: readonly string[]
  readonly hangFirst?: readonly string[]
  readonly rewindThenHang?: boolean | "drift"
}

/** A row this plugin wrote for a session, as the suite reads it back. */
interface StoredRow {
  readonly vibeSessionId?: string
  readonly seen?: { readonly count?: number }
  readonly messages?: number
  readonly foreign?: readonly string[]
  readonly wakes?: readonly string[]
  journal?: unknown
}

/** One message of the host's stored history, in the shape `ctx.session.context` reports. */
interface StoredTurn {
  readonly type: string
  readonly id: string
  readonly text?: string
  readonly content?: unknown
  readonly model?: { readonly providerID: string }
}

/** This plugin's own provider id, so an answer it wrote is history it already holds. */
const VIBE = "vibe-agent"
/** Another provider's id: its answers are history this Vibe session never wrote. */
const OTHER = "deepseek-v4.1-flash"

/** A stored user message the host's history holds. */
function said(id: string, text: string): StoredTurn {
  return { type: "user", id, text }
}

/** A stored assistant answer, written by `provider`. */
function answered(id: string, provider: string, text: string): StoredTurn {
  return { type: "assistant", id, model: { providerID: provider }, content: [{ type: "text", text }] }
}

/** How many times `needle` appears in `text`, so a prompt can be shown to carry it once. */
function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1
}

/** The script every case starts with: one canned answer per turn, unless a case says otherwise. */
function scriptFor(turns: number, extra: ScriptExtra = {}) {
  return {
    loadLeak: true,
    turns: Array.from({ length: turns }, (_, index) => [{ text: String.fromCharCode(97 + index) }]),
    ...extra,
  }
}

function scripted(turns: number, extra: ScriptExtra = {}, options: HarnessOptions = {}) {
  return harness(scriptFor(turns, extra), options)
}

/** Rewrites what the next child of this harness reads, for a case that changes the script mid-way. */
function rescript(h: ReturnType<typeof harness>, turns: number, extra: ScriptExtra = {}): void {
  writeFileSync(join(h.dir, "script.json"), JSON.stringify(scriptFor(turns, extra)), "utf8")
}

/** One session's stored row, copied so a later write cannot alter what a case compares. */
function rowOf(h: ReturnType<typeof harness>, sessionID = "session-1"): StoredRow | undefined {
  const value = h.storage.values.get(`session/${sessionID}`)
  // SAFETY: this plugin wrote the row; `MemoryStorage` holds it as unknown (§3.1).
  return value === undefined ? undefined : (structuredClone(value) as StoredRow)
}

/** The warning notices the plugin sent, without the bridge's own lines. */
function warnings(h: ReturnType<typeof harness>) {
  return notices(h).filter((entry) => entry.level === "warning")
}

/**
 * A scripted harness whose visible history is the array the case keeps appending to, as
 * OpenCode stores the turns these branches cut.
 */
function withHistory(turns: number, history: StoredTurn[]) {
  return scripted(turns, {}, { history: async () => history })
}

/**
 * A session another provider also answered: a Vibe turn, that provider's answer, then a
 * user message. The catch-up that carries the last two packs them into one Vibe entry, so a
 * branch at that user message takes the answer with it.
 */
async function mixedParent(turns: number) {
  const history: StoredTurn[] = []
  const h = withHistory(turns, history)
  await say(h, "session-1", "one")
  history.push(said("u1", "one"), answered("a1", VIBE, "a"))
  history.push(answered("a2", OTHER, "b"), said("u2", "two"))
  return { history, h }
}

/**
 * What a revert must produce: OpenCode drops the user message the entry started at and keeps
 * the answer stored before it, so the next prompt renders that answer once more — ahead of
 * the user's replacement message — in the session the rewind kept.
 */
async function revertedOnce(h: ReturnType<typeof harness>, history: StoredTurn[]) {
  history.splice(3, 1)
  const parts = await say(h, "session-1", "one", { id: "m2b", text: "two edited" })
  const prompt = h.prompts().at(-1) ?? ""
  expect(occurrences(prompt, "<assistant>\nb\n</assistant>")).toBe(1)
  expect(prompt).toContain("<user>\ntwo edited\n</user>")
  noFreshSession(h)
  expect(text(parts)).toBe("c")
}

/** Sends a request without changing the host's visible context. */
async function send(h: ReturnType<typeof harness>, sessionID: string, ...items: ReadonlyArray<UserItem>) {
  return await h.drive({ prompt: journal(...items), sessionID })
}

/** The context hook, then the request that carries it. */
async function say(h: ReturnType<typeof harness>, sessionID: string, ...items: ReadonlyArray<UserItem>) {
  h.sessions.observeContext(sessionID, ctx(...items))
  return await send(h, sessionID, ...items)
}

async function requestFork(
  h: ReturnType<typeof harness>,
  boundary: { readonly type: "before" | "through"; readonly messageID: string },
) {
  await h.sessions.forked({ sessionID: "session-2", parentID: "session-1", boundary })
}

async function fork(h: ReturnType<typeof harness>, boundary: { readonly type: "before" | "through"; readonly messageID: string }) {
  await requestFork(h, boundary)
  return await waitFor(() => received(h, "session/fork")[0])
}

/**
 * The `_rewind/to` a committed revert sends, with the two fields every rewind must carry:
 * the entry Vibe's journal names, and no file restore of its own.
 */
async function rewoundTo(h: ReturnType<typeof harness>, to: string, messageId: string) {
  await h.sessions.reverted({ sessionID: "session-1", to })
  const rewind = await waitFor(() => received(h, "_rewind/to")[0])
  expect(rewind.messageId).toBe(messageId)
  // OpenCode restores the workspace when it stages the revert, so the rewind must not
  // apply Vibe's own snapshot to the same tree (§3.4).
  expect(rewind.restoreFiles).toBe(false)
  return rewind
}

/**
 * A boundary the plugin cannot cut natively, driven through the child it leaves
 * behind: no `session/fork` is sent and that child opens a fresh seeded session.
 */
async function seedAfterFork(
  h: ReturnType<typeof harness>,
  boundary: { readonly type: "before" | "through"; readonly messageID: string },
) {
  await requestFork(h, boundary)
  expect(received(h, "session/fork")).toHaveLength(0)
  await say(h, "session-2", "one", "two", "three")
  expect(received(h, "session/new")).toHaveLength(2)
}

/** A parent with a seed and one follow-up: two journal entries, two messages. */
async function twoTurns(turns: number, extra: ScriptExtra = {}) {
  const h = scripted(turns, extra)
  await say(h, "session-1", "one")
  await say(h, "session-1", "one", "two")
  return h
}

function noFreshSession(h: ReturnType<typeof harness>) {
  expect(received(h, "session/new")).toHaveLength(1)
}

/**
 * Three delivered turns whose prompts each carry a notice in front of the user's own
 * message, the shape OpenCode 2.4.x sends: three Vibe entries covering two OpenCode
 * messages apiece, so no user message starts or ends one of them (§3.4).
 */
async function noticed(h: ReturnType<typeof harness>) {
  await say(h, "session-1", "recall A", "one")
  await say(h, "session-1", "recall A", "one", "recall B", "two")
  await say(h, "session-1", "recall A", "one", "recall B", "two", "recall C", "three")
}

/** What a branch that could not cut produces: a fresh seed carrying the visible history. */
function seededInstead(h: ReturnType<typeof harness>, parts: Awaited<ReturnType<typeof say>>) {
  expect(text(parts)).toContain("was restarted")
  expect(h.prompts().at(-1)).toContain("one")
  expect(h.prompts().at(-1)).toContain("two")
}

/** The fresh lineage seed a fallback reverted turn sends, carrying the named user messages. */
function seededWith(
  h: ReturnType<typeof harness>,
  parts: Awaited<ReturnType<typeof say>>,
  ...messages: ReadonlyArray<string>
): string {
  expect(text(parts)).toContain("was restarted")
  expect(received(h, "session/new")).toHaveLength(2)
  const seeded = h.prompts().at(-1)!
  expect(seeded).toContain("<opencode-transcript>")
  for (const message of messages) expect(seeded).toContain(`<user>\n${message}\n</user>`)
  return seeded
}

/** What both rewind paths must produce: the edit ran in the same Vibe session. */
function editedInPlace(h: ReturnType<typeof harness>, parts: Awaited<ReturnType<typeof send>>) {
  noFreshSession(h)
  expect(h.prompts().at(-1)).toContain("two edited")
  expect(withoutNote(h.prompts().at(-1))).not.toContain("one")
  expect(text(parts)).toBe("c")
}

/** A rewind that kept the session: the removed Vibe entry and the edited replacement. */
function rewoundInPlace(h: ReturnType<typeof harness>, parts: Awaited<ReturnType<typeof send>>, messageId: string) {
  expect(received(h, "_rewind/to")[0]?.messageId).toBe(messageId)
  editedInPlace(h, parts)
}

/** The journal entry each `_rewind/to` named, in the order they were sent. */
function rewinds(h: ReturnType<typeof harness>) {
  return received(h, "_rewind/to").map((entry) => entry.messageId)
}

/** The two events OpenCode sends for one revert: staged, then committed. */
function revertTo(h: ReturnType<typeof harness>, to: string) {
  h.sessions.revertStaged({ sessionID: "session-1", to })
  return h.sessions.reverted({ sessionID: "session-1", to })
}

/** Two delivered turns, and storage that then holds any rewind until `release`. */
async function twoDeliveredThenHeld() {
  const storage = new MemoryStorage()
  const h = harness({ loadLeak: true, turns: ["a", "b", "c"].map((said) => [{ text: said }]) }, { storage })
  await say(h, "session-1", "one")
  await say(h, "session-1", "one", "two")
  return { h, release: holdWrites(storage) }
}

/** Two delivered turns, and a revert to `m2` whose rewind is sent but held before it finishes. */
async function rewindInFlight() {
  const { h, release } = await twoDeliveredThenHeld()
  const first = revertTo(h, "m2")
  await waitFor(() => received(h, "_rewind/to")[0])
  return { h, first, release }
}

/** Holds the next storage writes, which keeps a rewind running after Vibe has answered it. */
function holdWrites(storage: MemoryStorage) {
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  storage.holdSet = () => held
  return () => release()
}

/**
 * One settled turn and a second turn live, staged for a revert to `m2` while that
 * turn is still settling. The caller commits the revert and aborts the live turn.
 */
async function revertingLiveTurn(turns = 3, storage = new MemoryStorage()) {
  const h = harness(
    {
      loadLeak: true,
      turns: Array.from({ length: turns }, (_, index) =>
        index === 1 ? [{ text: "b" }, { afterMs: 60_000 }] : [{ text: String.fromCharCode(97 + index) }],
      ),
    },
    { cancelSettleMs: 200, storage },
  )
  await say(h, "session-1", "one")
  h.sessions.observeContext("session-1", ctx("one", "two"))
  const abort = new AbortController()
  const live = h.driveLive({ prompt: journal("one", "two"), signal: abort.signal })
  await waitFor(() => (text(live.parts) === "b" ? true : undefined))
  h.sessions.revertStaged({ sessionID: "session-1", to: "m2" })
  return { h, abort, live }
}

/** Storage whose first removal fails once, as a domain that refuses the invalidation does. */
class RemoveOnceFails extends MemoryStorage {
  removals = 0
  override async remove(key: string): Promise<void> {
    this.removals += 1
    if (this.removals === 1) throw new Error("the storage domain is unavailable")
    return super.remove(key)
  }
}

/**
 * One staged-revert turn aborted while its work is held: the hold is released after the
 * abort, and the turn settles cancelled without sending a prompt.
 */
async function abortHeldStagedRevert(
  h: ReturnType<typeof harness>,
  prompt: ReturnType<typeof journal>,
  holding: () => boolean,
  release: () => void,
) {
  const abort = new AbortController()
  const turn = h.settle({ prompt, sessionID: "session-1", signal: abort.signal })
  await waitFor(() => (holding() ? true : undefined))
  const prompts = h.prompts().length
  abort.abort()
  release()
  const result = await turn
  expect(h.prompts()).toHaveLength(prompts)
  expect(result.error).toBeUndefined()
  expect(finish(result.parts)?.finishReason.raw).toBe("cancelled")
  return result
}

/** A form source that holds the second child's spawn until `release` is called. */
function holdSecondSpawn() {
  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  let spawns = 0
  let holding = false
  return {
    forms: async () => {
      spawns += 1
      if (spawns === 2) {
        holding = true
        await held
      }
      return { disabled: "no form service" }
    },
    holds: () => holding,
    release: () => release(),
  }
}

/**
 * Two delivered turns and a staged undo to `m2` whose replay is about to fail, with the
 * replacement child held so a case can stage or commit another undo while it runs.
 */
async function failingDrain(turns: ReadonlyArray<string>) {
  const barrier = holdSecondSpawn()
  const h = harness(
    {
      loadLeak: true,
      turns: turns.map((letter) => [{ text: letter }]),
      load: { error: "the journal read failed", errorOnce: true },
    },
    { forms: barrier.forms },
  )
  await say(h, "session-1", "one")
  await say(h, "session-1", "one", "two")
  h.sessions.revertStaged({ sessionID: "session-1", to: "m2" })
  return { h, barrier }
}

/**
 * A staged revert whose `_rewind/to` fails, with the turn aborted while the rewind
 * work is held: the restart the failed rewind owes runs under the fence before the
 * turn settles. Callers assert what that restart left behind and what follows.
 */
async function abortedFailedRewind(storage = new MemoryStorage()) {
  const barrier = holdSecondSpawn()
  const h = scripted(
    3,
    { rewindError: { code: -32602, message: "unrelated protocol failure" } },
    { storage, forms: barrier.forms },
  )
  await say(h, "session-1", "one")
  await say(h, "session-1", "one", "two")
  h.sessions.revertStaged({ sessionID: "session-1", to: "m2" })
  await abortHeldStagedRevert(h, journal("one", { id: "m2b", text: "two" }), barrier.holds, barrier.release)
  return h
}

/** Two delivered turns and a live third turn on `three`, holding the session queue. */
async function liveOnThree(tail: ReadonlyArray<ReadonlyArray<{ readonly text?: string; readonly afterMs?: number }>>) {
  const h = harness(
    {
      loadLeak: true,
      turns: [[{ text: "a" }], [{ text: "b" }], [{ text: "c" }, { afterMs: 60_000 }], ...tail],
    },
    { cancelSettleMs: 200 },
  )
  await say(h, "session-1", "one")
  await say(h, "session-1", "one", "two")
  h.sessions.observeContext("session-1", ctx("one", "two", "three"))
  const abort = new AbortController()
  const live = h.driveLive({ prompt: journal("one", "two", "three"), signal: abort.signal })
  await waitFor(() => (text(live.parts) === "c" ? true : undefined))
  return { h, abort, live }
}

/**
 * A queued replacement prompt behind a cancelling turn, with a committed revert to
 * `committedTo` arriving before that prompt plans and `stagedTo` staged as the newer revert.
 * The turn is still settling when the revert events and the prompt arrive.
 */
async function queuedReplacementBehindCancel(edited: string, stagedTo: string, committedTo = "m3") {
  const { h, abort, live } = await liveOnThree([[{ text: "d" }, { afterMs: 400 }], [{ text: "e" }]])
  const next = h.settle({ prompt: journal("one", edited), sessionID: "session-1" })
  h.sessions.revertStaged({ sessionID: "session-1", to: committedTo })
  const committed = h.sessions.reverted({ sessionID: "session-1", to: committedTo })
  h.sessions.revertStaged({ sessionID: "session-1", to: stagedTo })
  abort.abort()
  return { h, live, next, committed }
}

/** The queued replacement behind a cancel, settled after both waiting revert events resolve. */
async function settleQueuedReplacement(edited: string, stagedTo: string, committedTo = "m3") {
  const { h, live, next, committed } = await queuedReplacementBehindCancel(edited, stagedTo, committedTo)
  const settled = await next
  await Promise.all([live.done, committed])
  return { h, settled }
}

/**
 * The staged revert to `m2` waits behind the older committed revert and is applied after
 * it; the queued prompt still delivers, and the later `m2` commit neither refuses it nor
 * cuts away the answer that followed.
 */
async function stagedAfterOlderCommitApplied(edited: string): Promise<void> {
  const { h, live, next, committed } = await queuedReplacementBehindCancel(edited, "m2")

  // The queued turn has started once its rewind reaches Vibe; the newer commit then lands
  // after the staged revert was already there for that turn.
  await waitFor(() => received(h, "_rewind/to")[0])
  const late = h.sessions.reverted({ sessionID: "session-1", to: "m2" })
  const settled = await next
  await Promise.all([live.done, committed, late])

  expect(settled.error).toBeUndefined()
  expect(text(settled.parts)).toBe("d")
  // The following turn continues the same Vibe session: the older and staged rewinds ran
  // in order and the replacement's answer is still the history it extends.
  const later = await h.settle({ prompt: journal("one", edited, "after"), sessionID: "session-1" })
  expect(later.error).toBeUndefined()
  expect(text(later.parts)).toBe("e")
  expect(h.prompts().at(-1)).toBe("<user>\nafter\n</user>")
  expect(rewinds(h)).toEqual(["u3", "u2"])
  noFreshSession(h)
  await h.dispose()
}

/** Two delivered turns and an undo of the second one that the host has staged, not committed. */
async function undoStaged() {
  const h = await twoTurns(2)
  h.sessions.revertStaged({ sessionID: "session-1", to: "m2" })
  return h
}

/** Two delivered turns, and an undo of the second that Vibe refused to apply. */
async function undoRefused() {
  const h = await twoTurns(3, { rewindError: { code: -32602, message: "unrelated protocol failure" } })
  await revertTo(h, "m2")
  return h
}

describe("native branch", () => {
  test("fork through a boundary starts from Vibe's own forked session", async () => {
    const h = scripted(3)
    await say(h, "session-1", "one")
    await say(h, "session-1", "one", "two")

    const forkRequest = await fork(h, { type: "through", messageID: "m2" })
    expect(forkRequest.messageId).toBe("u2")
    // Vibe 3.2.0 reads the boundary from the ACP `_meta` bag: its typed
    // `ForkSessionRequest` has no `messageId`, and an unknown top-level field
    // never reaches the handler.
    expect(forkRequest._meta).toEqual({ messageId: "u2" })
    // The forked session is released from the parent connection before the
    // child's own `vibe-acp` loads it.
    expect(received(h, "session/close")).toHaveLength(1)

    const parts = await say(h, "session-2", "one", "two", "three")

    // The child never created a fresh Vibe session: it loaded the fork and sent
    // only the message after the boundary.
    noFreshSession(h)
    expect(h.prompts().at(-1)).toContain("three")
    expect(withoutNote(h.prompts().at(-1))).not.toContain("one")
    expect(h.prompts().at(-1)).not.toContain("two")
    expect(text(parts)).toBe("c")
    // The child's own counts start at the fork: two parent entries plus its own
    // message, with its own coverage and no wake ledger inherited from the parent.
    // SAFETY: this plugin wrote the row (§3.1); `MemoryStorage` holds it as unknown.
    const child = h.storage.values.get("session/session-2") as StoredRow | undefined
    expect(child?.seen?.count).toBe(3)
    expect(child?.messages).toBe(3)
    // One entry per prompt: the two entries the fork copied and the child's own. The
    // replay named the first two; the child's own message has no id until one names it.
    expect(child?.journal).toEqual([{ covers: 1 }, { covers: 1 }, { covers: 1 }])
    expect(child?.wakes).toBeUndefined()
    await h.dispose()
    // The forked session was opened on the parent's connection and then the child's;
    // neither outlives the instance that owns them (§3.5).
    expect(await waitFor(() => (running() === 0 ? true : undefined))).toBe(true)
  })

  test("fork before a boundary starts after the previous journal entry", async () => {
    const h = scripted(4)
    await say(h, "session-1", "one")
    await say(h, "session-1", "one", "two")
    await say(h, "session-1", "one", "two", "three")

    // Forking before m3 drops m3 and everything after it: Vibe has to copy
    // through m2, the journal entry before the boundary.
    const forkRequest = await fork(h, { type: "before", messageID: "m3" })
    expect(forkRequest.messageId).toBe("u2")
    expect(forkRequest._meta).toEqual({ messageId: "u2" })

    const parts = await say(h, "session-2", "one", "two", { id: "m4", text: "four" })
    noFreshSession(h)
    expect(h.prompts().at(-1)).toContain("four")
    expect(withoutNote(h.prompts().at(-1))).not.toContain("one")
    expect(h.prompts().at(-1)).not.toContain("two")
    expect(text(parts)).toBe("d")
    await h.dispose()
  })

  test("fork through the first seeded message includes only that seed entry", async () => {
    const h = scripted(3)
    await say(h, "session-1", "one")
    await say(h, "session-1", "one", "two")

    const forkRequest = await fork(h, { type: "through", messageID: "m1" })
    expect(forkRequest.messageId).toBe("u1")

    await say(h, "session-2", "one", "two", "three")
    noFreshSession(h)
    expect(h.prompts().at(-1)).toContain("two")
    expect(h.prompts().at(-1)).toContain("three")
    expect(withoutNote(h.prompts().at(-1))).not.toContain("one")
    await h.dispose()
  })

  test("rewind removes the target message in place and keeps the Vibe session", async () => {
    const h = scripted(3)
    await say(h, "session-1", "one")
    await say(h, "session-1", "one", "two")

    await rewoundTo(h, "m2", "u2")

    const parts = await say(h, "session-1", "one", { id: "m2b", text: "two edited" })

    // No new session and no replay seed: the same Vibe session accepted the
    // replacement after the removed message.
    editedInPlace(h, parts)
    await h.dispose()
  })

  test("rewind the first message and resend the identical text", async () => {
    const h = scripted(2)
    await say(h, "session-1", "alo")

    await h.sessions.reverted({ sessionID: "session-1", to: "m1" })
    expect(received(h, "_rewind/to")[0]?.messageId).toBe("u1")

    const parts = await say(h, "session-1", "alo")
    expect(text(parts)).toBe("b")
    noFreshSession(h)
    await h.dispose()
  })

  test("a staged revert is applied by the next prompt before it plans", async () => {
    const h = scripted(3)
    await say(h, "session-1", "one")
    await say(h, "session-1", "one", "two")

    // OpenCode's desktop stages a rewind and commits it in the same send that
    // builds the next request. The context hook already reports the shorter
    // history by then, so the staged snapshot is what keeps the boundary alive.
    h.sessions.revertStaged({ sessionID: "session-1", to: "m2" })
    const parts = await say(h, "session-1", "one", { id: "m2b", text: "two edited" })

    rewoundInPlace(h, parts, "u2")
    await h.dispose()
  })

  test("a revert committed while a cancelling turn is live still rewinds when it settles", async () => {
    // OpenChamber's take-prompt-back interrupts the running turn, then stages and
    // commits the revert while the plugin is still settling that cancellation.
    const { h, abort, live } = await revertingLiveTurn()
    const committed = h.sessions.reverted({ sessionID: "session-1", to: "m2" })
    abort.abort()
    await live.done
    await committed

    const parts = await say(h, "session-1", "one", { id: "m2b", text: "two edited" })
    rewoundInPlace(h, parts, "u2")
    await h.dispose()
  })

  test("a revert committed while the next prompt is already queued rewinds before that prompt plans", async () => {
    const { h, abort, live } = await revertingLiveTurn(4)
    // The next prompts reach the plugin before the committed event, so they queue behind
    // the settling turn. The revert must run before any of them plans its lineage.
    h.sessions.observeContext("session-1", ctx("one", { id: "m2b", text: "two edited" }))
    const next = h.driveLive({ prompt: journal("one", { id: "m2b", text: "two edited" }) })
    const after = h.driveLive({ prompt: journal("one", { id: "m2b", text: "two edited" }, "three") })
    const committed = h.sessions.reverted({ sessionID: "session-1", to: "m2" })
    abort.abort()
    await live.done
    await committed
    const settled = await next.done
    expect(settled.error).toBeUndefined()
    expect(received(h, "_rewind/to")[0]?.messageId).toBe("u2")
    expect(text(next.parts)).toBe("c")
    expect(h.prompts().map((p) => withoutNote(p)!).some((prompt) => prompt.includes("two edited") && !prompt.includes("one"))).toBe(true)
    const later = await after.done
    expect(later.error).toBeUndefined()
    expect(text(after.parts)).toBe("d")
    noFreshSession(h)
    await h.dispose()
  })

  test.each([
    ["no prompt", false],
    ["a prompt", true],
  ])("two reverts committed while a turn settles apply in order, with %s queued ahead", async (_, queued) => {
    const { h, abort, live } = await revertingLiveTurn()
    const edited = journal({ id: "m1b", text: "one edited" })
    const next = queued ? h.driveLive({ prompt: edited }) : undefined
    const first = h.sessions.reverted({ sessionID: "session-1", to: "m2" })
    const second = revertTo(h, "m1")
    abort.abort()
    await Promise.all([live.done, first, second])
    const parts = next === undefined ? await send(h, "session-1", { id: "m1b", text: "one edited" }) : next.parts
    await next?.done

    expect(text(parts)).toBe("c")
    expect(rewinds(h)).toEqual(["u2", "u1"])
    noFreshSession(h)
    await h.dispose()
  })

  test("a revert committed while a rewind is running is applied after it", async () => {
    const { h, first, release } = await rewindInFlight()
    const second = revertTo(h, "m1")
    release()
    await Promise.all([first, second])

    const parts = await say(h, "session-1", { id: "m1b", text: "one edited" })

    expect(text(parts)).toBe("c")
    expect(rewinds(h)).toEqual(["u2", "u1"])
    noFreshSession(h)
    await h.dispose()
  })

  test("a revert committed while a queued prompt applies an earlier one is applied before it plans", async () => {
    const storage = new MemoryStorage()
    const { h, abort, live } = await revertingLiveTurn(3, storage)
    const next = h.driveLive({ prompt: journal({ id: "m1b", text: "one edited" }) })
    const first = h.sessions.reverted({ sessionID: "session-1", to: "m2" })
    // The live turn's own row is written before the hold, so only the rewind is held.
    abort.abort()
    await live.done
    const release = holdWrites(storage)
    await waitFor(() => received(h, "_rewind/to")[0])
    const second = revertTo(h, "m1")
    release()
    await Promise.all([first, second, next.done])

    expect(text(next.parts)).toBe("c")
    expect(rewinds(h)).toEqual(["u2", "u1"])
    noFreshSession(h)
    await h.dispose()
  })

  test("the commit of a staged revert arriving while a prompt applies it changes nothing", async () => {
    const { h, release } = await twoDeliveredThenHeld()
    h.sessions.revertStaged({ sessionID: "session-1", to: "m2" })
    h.sessions.observeContext("session-1", ctx("one", { id: "m2b", text: "two edited" }))
    const next = h.driveLive({ prompt: journal("one", { id: "m2b", text: "two edited" }) })
    await waitFor(() => received(h, "_rewind/to")[0])
    const commit = h.sessions.reverted({ sessionID: "session-1", to: "m2" })
    release()
    await Promise.all([commit, next.done])

    expect(rewinds(h)).toEqual(["u2"])
    editedInPlace(h, next.parts)
    await h.dispose()
  })

  test("a new revert to the same message is not taken for the late commit of the one applied", async () => {
    const { h, release } = await twoDeliveredThenHeld()
    h.sessions.revertStaged({ sessionID: "session-1", to: "m2" })
    // The user resends the text of the message the revert removes.
    const next = h.driveLive({ prompt: journal("one", { id: "m2b", text: "two" }) })
    await waitFor(() => received(h, "_rewind/to")[0])
    const late = h.sessions.reverted({ sessionID: "session-1", to: "m2" })
    const again = revertTo(h, "m2")
    release()
    await Promise.all([late, again, next.done])

    // The shortened journal cannot name the second revert, so its mark forces the seed.
    const settled = await next.done
    expect(settled.error).toBeUndefined()
    seededInstead(h, settled.parts)
    expect(received(h, "session/new")).toHaveLength(2)
    expect(h.prompts().at(-1)).toContain("<user>\ntwo\n</user>")
    await h.dispose()
  })

  test("a staged revert waiting behind an older commit is applied after it when a queued prompt sends the same text", async () => {
    await stagedAfterOlderCommitApplied("two")
  }, 30_000)

  test("a staged revert waiting behind an older commit is applied after it when a queued prompt sends edited text", async () => {
    await stagedAfterOlderCommitApplied("two edited")
  }, 30_000)

  test("a staged revert the journal cannot name seeds after the older committed target is applied", async () => {
    const { h, settled } = await settleQueuedReplacement("two edited", "m9")

    expect(settled.error).toBeUndefined()
    // The older committed revert is applied first; the staged boundary can no longer be
    // named by the shortened journal, so its mark forces the seed.
    expect(rewinds(h)).toEqual(["u3"])
    seededWith(h, settled.parts, "one", "two edited")
    await h.dispose()
  }, 30_000)

  test("an older committed revert the journal cannot name stops a newer staged one from cutting and seeds", async () => {
    const { h, settled } = await settleQueuedReplacement("two edited", "m2", "m9")

    expect(settled.error).toBeUndefined()
    // The older target cannot be applied, so the newer staged boundary must not cut by
    // position against the journal the older undo never shortened.
    expect(rewinds(h)).toEqual([])
    seededWith(h, settled.parts, "one", "two edited")
    await h.dispose()
  }, 30_000)

  test("a second committed revert waits behind an older one and seeds when the journal moved", async () => {
    const { h, abort, live } = await liveOnThree([[{ text: "d" }]])

    // Undo A to m2 waits behind the live turn.
    h.sessions.revertStaged({ sessionID: "session-1", to: "m2" })
    const first = h.sessions.reverted({ sessionID: "session-1", to: "m2" })
    // The replacement history exists before undo B, whose boundary names it.
    const replaced = ctx("one", { id: "m2b", text: "two edited" }, { id: "m3b", text: "three edited" })
    h.sessions.observeContext("session-1", replaced)
    h.sessions.revertStaged({ sessionID: "session-1", to: "m3b" })
    const second = h.sessions.reverted({ sessionID: "session-1", to: "m3b" })
    abort.abort()
    await Promise.all([live.done, first, second])

    // A cuts u2; B cannot name m3b in the shortened journal, so the next prompt seeds.
    const parts = await send(h, "session-1", "one", { id: "m2b", text: "two edited" }, "after")
    expect(rewinds(h)).toEqual(["u2"])
    const seeded = seededWith(h, parts, "one", "two edited", "after")
    expect(seeded).not.toContain("<user>\ntwo\n</user>")
    await h.dispose()
  }, 30_000)

  test("a failed earlier undo stops a newer commit arriving during it and seeds the visible history", async () => {
    const { h, barrier } = await failingDrain(["a", "b", "c"])
    h.sessions.observeContext("session-1", ctx("one", { id: "m2b", text: "two edited" }))
    const next = h.settle({
      prompt: journal("one", { id: "m2b", text: "two edited" }),
      sessionID: "session-1",
    })
    await waitFor(() => (barrier.holds() ? true : undefined))
    // The newer commit lands while the staged undo is awaiting its replay, which fails.
    const late = h.sessions.reverted({ sessionID: "session-1", to: "m1" })
    barrier.release()
    const settled = await next
    await late

    expect(settled.error).toBeUndefined()
    // The older rewind never cut, so the newer commit must not cut by position; the mark
    // stays set and the turn seeds the visible history in a fresh session.
    expect(rewinds(h)).toEqual([])
    expect(h.events.filter((entry) => entry.event === "session.rewind.failed")).toHaveLength(1)
    const seeded = seededWith(h, settled.parts, "one", "two edited")
    expect(seeded).not.toContain("<user>\ntwo\n</user>")
    await h.dispose()
  }, 30_000)

  test("an undo staged while a failing drain runs waits for its own commit and seeds", async () => {
    const { h, barrier } = await failingDrain(["a", "b", "c", "d"])
    const edited = { id: "m2b", text: "two edited" }
    h.sessions.observeContext("session-1", ctx("one", edited))
    const next = h.settle({ prompt: journal("one", edited), sessionID: "session-1" })
    await waitFor(() => (barrier.holds() ? true : undefined))
    // The user stages an undo of the replacement while the first rewind is still running.
    h.sessions.revertStaged({ sessionID: "session-1", to: "m2b" })
    barrier.release()
    const first = await next

    expect(first.error).toBeUndefined()
    seededWith(h, first.parts, "one", "two edited")
    // The second undo was not consumed by the failed drain: its commit still counts.
    await h.sessions.reverted({ sessionID: "session-1", to: "m2b" })
    const again = await h.settle({ prompt: journal("one", edited), sessionID: "session-1" })

    expect(again.error).toBeUndefined()
    expect(text(again.parts)).toContain("was restarted")
    expect(text(again.parts)).toContain("d")
    expect(received(h, "session/new")).toHaveLength(3)
    const seeded = h.prompts().at(-1)!
    expect(seeded).toContain("<opencode-transcript>")
    expect(seeded).toContain("<user>\none\n</user>")
    expect(seeded).toContain("<user>\ntwo edited\n</user>")
    await h.dispose()
  }, 30_000)

  test("an undo staged while a committed rewind runs waits for its own commit or clear", async () => {
    const storage = new MemoryStorage()
    const h = harness(
      { loadLeak: true, turns: [[{ text: "a" }], [{ text: "b" }], [{ text: "c" }], [{ text: "d" }]] },
      { storage },
    )
    await say(h, "session-1", "one")
    await say(h, "session-1", "one", "two")
    const edited = { id: "m2b", text: "two edited" }
    h.sessions.revertStaged({ sessionID: "session-1", to: "m2" })
    h.sessions.observeContext("session-1", ctx("one", edited))
    const release = holdWrites(storage)
    const next = h.settle({ prompt: journal("one", edited), sessionID: "session-1" })
    await waitFor(() => received(h, "_rewind/to")[0])
    // The user stages an earlier undo while the first rewind is still running.
    h.sessions.revertStaged({ sessionID: "session-1", to: "m1" })
    release()
    const settled = await next
    h.sessions.revertCleared("session-1")

    expect(settled.error).toBeUndefined()
    expect(text(settled.parts)).toBe("c")
    expect(rewinds(h)).toEqual(["u2"])
    noFreshSession(h)
    expect(withoutNote(h.prompts().at(-1))).toBe("<user>\ntwo edited\n</user>")

    // The cleared undo never cuts a later prompt either.
    const parts = await send(h, "session-1", "one", edited, "three")
    expect(text(parts)).toBe("d")
    expect(rewinds(h)).toEqual(["u2"])
    noFreshSession(h)
    await h.dispose()
  }, 30_000)

  test("the commit of a staged revert arriving after a prompt applied it changes nothing", async () => {
    const h = scripted(4)
    await say(h, "session-1", "one")
    await say(h, "session-1", "one", "two")
    const edited = { id: "m2b", text: "two edited" }
    h.sessions.revertStaged({ sessionID: "session-1", to: "m2" })
    await say(h, "session-1", "one", edited)
    await h.sessions.reverted({ sessionID: "session-1", to: "m2" })

    const parts = await say(h, "session-1", "one", edited, "three")

    expect(text(parts)).toBe("d")
    expect(rewinds(h)).toEqual(["u2"])
    expect(h.prompts().at(-1)).toBe("<user>\nthree\n</user>")
    noFreshSession(h)
    await h.dispose()
  })

  test("a running rewind does not settle a later revert the journal cannot name", async () => {
    const { h, first, release } = await rewindInFlight()
    const second = h.sessions.reverted({ sessionID: "session-1", to: "m9" })
    release()
    await Promise.all([first, second])

    await say(h, "session-1", "one", { id: "m2b", text: "two edited" })

    expect(received(h, "session/new")).toHaveLength(2)
    await h.dispose()
  })

  test("a revert queued behind a live turn does not hold another session's branch events", async () => {
    const { h, abort, live } = await revertingLiveTurn()
    h.sessions.observeContext("session-2", ctx("one"))
    await send(h, "session-2", "one")

    // The subscription hands events over one at a time, so the second waits for the first.
    const events = (async () => {
      await applyBranchEvent(h.sessions, {
        type: "session.revert.committed",
        data: { sessionID: "session-1", to: "m2" },
      })
      await applyBranchEvent(h.sessions, {
        type: "session.forked",
        data: { sessionID: "session-3", parentID: "session-2", boundary: { type: "through", messageID: "m1" } },
      })
    })()
    await waitFor(() => received(h, "session/fork")[0])
    await events
    expect(rewinds(h)).toEqual([])

    abort.abort()
    await live.done
    await waitFor(() => rewinds(h)[0])
    expect(rewinds(h)).toEqual(["u2"])
    await h.dispose()
  })

  test("an abort while the staged rewind is held fences the turn and sends no prompt", async () => {
    // The abort lands after `turn`'s early aborted check, while the staged revert is awaiting
    // the history read that follows `_rewind/to`, before `start` registers its listener. The
    // rewind has already shortened the mapping, and the abort must still fence the turn
    // before the replacement prompt reaches Vibe.
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let holding = false
    let h: ReturnType<typeof harness> | undefined
    h = harness(
      { loadLeak: true, turns: [[{ text: "a" }], [{ text: "b" }], [{ text: "c" }]] },
      {
        history: async () => {
          if (!holding && h !== undefined && h.entries("recv").some((entry) => entry.method === "_rewind/to")) {
            holding = true
            await held
          }
          return []
        },
      },
    )
    await say(h, "session-1", "one")
    await say(h, "session-1", "one", "two")
    // SAFETY: the row the two delivered turns persisted, read back by shape (§3.1).
    const before = h.storage.values.get("session/session-1") as StoredRow
    expect(before.seen?.count).toBe(2)
    h.sessions.revertStaged({ sessionID: "session-1", to: "m2" })
    await abortHeldStagedRevert(
      h,
      journal("one", { id: "m2b", text: "two edited" }),
      () => holding,
      release,
    )
    expect(h.events.filter((entry) => entry.event === "session.rewound")).toHaveLength(1)
    // SAFETY: the row the rewind persisted, read back by shape (§3.1).
    const rewound = h.storage.values.get("session/session-1") as StoredRow
    expect(rewound.vibeSessionId).toBe(before.vibeSessionId)
    expect(rewound.seen?.count).toBe(1)
    expect(rewound.journal).toEqual([{ id: "u1", covers: 1 }])
    noFreshSession(h)
    await h.dispose()
  })

  test("an aborted staged revert whose rewind fails restarts before the next prompt", async () => {
    // A staged revert whose `_rewind/to` fails keeps its mark so the next plan restarts the
    // lineage. An abort while that revert work is running must still perform the owed
    // restart before the turn settles the mark: the next prompt resending the reverted
    // message's own text seeds a fresh session instead of being refused as already
    // delivered by the old one.
    const h = await abortedFailedRewind()
    expect(received(h, "_rewind/to")).toHaveLength(1)
    expect(h.events.filter((entry) => entry.event === "session.rewind.failed")).toHaveLength(1)
    expect(h.events.filter((entry) => entry.event === "session.restarted")).toHaveLength(1)
    expect(h.events.filter((entry) => entry.event === "teardown.unconfirmed")).toHaveLength(0)
    expect(h.storage.values.get("session/session-1")).toBeUndefined()

    const parts = await say(h, "session-1", "one", { id: "m2c", text: "two" })
    // The restart ran under the abort, so the turn that sends its seed is the one that says so.
    expect(text(parts)).toBe(NOTICE + "c")
    expect(received(h, "session/new")).toHaveLength(2)
    expect(h.prompts().at(-1)).toContain("<user>\none\n</user>")
    expect(h.prompts().at(-1)).toContain("<user>\ntwo\n</user>")
    await h.dispose()
  })

  test("a failed restart under an abort keeps the revert mark so the next prompt seeds", async () => {
    // A staged revert whose rewind fails owes a restart. If that restart clears the
    // in-memory mapping and its storage removal fails while the turn is aborted, the
    // stored row survives; keeping the revert mark makes the next extending prompt
    // seed the whole history instead of resuming the old Vibe session with only the
    // new message.
    const storage = new RemoveOnceFails()
    const h = await abortedFailedRewind(storage)
    expect(storage.removals).toBe(1)
    expect(h.storage.values.get("session/session-1")).toBeDefined()

    const parts = await say(h, "session-1", "one", "two", "three")
    expect(received(h, "session/new")).toHaveLength(2)
    seededInstead(h, parts)
    expect(h.prompts().at(-1)).toContain("three")
    await h.dispose()
  })

  test("a cleared staged revert does not rewind the Vibe session", async () => {
    const h = scripted(3)
    await say(h, "session-1", "one")
    await say(h, "session-1", "one", "two")

    h.sessions.revertStaged({ sessionID: "session-1", to: "m2" })
    h.sessions.revertCleared("session-1")
    const parts = await send(h, "session-1", "one", "two", "three")

    expect(received(h, "_rewind/to")).toHaveLength(0)
    noFreshSession(h)
    expect(text(parts)).toBe("c")
    await h.dispose()
  })

  test("a rewind the journal cannot name still forces the lineage seed", async () => {
    const h = scripted(2)
    await say(h, "session-1", "alo")

    // The event is real but the plugin has no OpenCode id to map it to, as after
    // a plugin restart. It must still make the next identical request a new one.
    h.sessions.observeContext("session-1", [])
    await h.sessions.reverted({ sessionID: "session-1", to: "m1" })

    const parts = await say(h, "session-1", "alo")
    expect(text(parts)).toContain("b")
    expect(text(parts)).toContain("was restarted")
    expect(received(h, "session/new")).toHaveLength(2)
    await h.dispose()
  })

  test.each([
    ["owes an undo that could not be applied", undoRefused],
    ["holds a staged undo whose commit has not arrived", undoStaged],
  ])("a compaction is not asked of a session that %s", async (_name, undone) => {
    const h = await undone()

    const attempt = await h.sessions.compact("session-1", [{ role: "user", content: [{ type: "text", text: "one" }] }])

    expect(attempt).toEqual({ reason: "held" })
    expect(h.prompts()).not.toContain("/compact")
    await h.dispose()
  })

  test("a fork is not cut from a session an undo could not be applied to", async () => {
    const h = await undoRefused()
    h.sessions.observeContext("session-1", ctx("one", { id: "m2b", text: "two edited" }))

    await requestFork(h, { type: "through", messageID: "m2b" })

    expect(received(h, "session/fork")).toHaveLength(0)
    expect(h.events.filter((entry) => entry.event === "session.fork.skipped").map((entry) => entry.data?.reason)).toEqual([
      "undo not applied",
    ])
    await h.dispose()
  })

  test("a boundary Vibe cannot name falls back to the lineage seed", async () => {
    const h = scripted(2)
    await say(h, "session-1", "one")
    h.sessions.observeContext("session-1", ctx("one", "two"))

    // `before` the first message is an empty fork, which Vibe does not serve.
    await h.sessions.forked({
      sessionID: "session-2",
      parentID: "session-1",
      boundary: { type: "before", messageID: "m1" },
    })
    expect(received(h, "session/fork")).toHaveLength(0)

    await say(h, "session-2", "one")
    // The ordinary path: a new Vibe session seeded with the visible history.
    expect(received(h, "session/new")).toHaveLength(2)
    expect(h.prompts().at(-1)).toContain("one")
    await h.dispose()
  })

  test("a boundary the visible context does not hold falls back to the seed", async () => {
    const h = await twoTurns(3)
    await seedAfterFork(h, { type: "through", messageID: "m9" })
    await h.dispose()
  })

  test("repeated prompts fork at the boundary's position, not its text", async () => {
    const h = scripted(3)
    await say(h, "session-1", "go")
    await say(h, "session-1", "go", "go")
    await say(h, "session-1", "go", "go", "go")

    // Three identical messages: the second must name the second entry, not the
    // last one whose text ends with "go".
    const forkRequest = await fork(h, { type: "through", messageID: "m2" })
    expect(forkRequest.messageId).toBe("u2")
    await h.dispose()
  })

  test("repeated prompts rewind the entry that starts at the boundary, not its text", async () => {
    const h = scripted(3)
    await say(h, "session-1", "go")
    await say(h, "session-1", "go", "go")
    await say(h, "session-1", "go", "go", "go")

    await h.sessions.reverted({ sessionID: "session-1", to: "m3" })
    const rewind = await waitFor(() => received(h, "_rewind/to")[0])
    expect(rewind.messageId).toBe("u3")
    await h.dispose()
  })

  test("a fork inside a packed entry falls back to the seed", async () => {
    const h = scripted(3)
    // One prompt seeded three OpenCode messages into a single Vibe entry.
    await say(h, "session-1", "one", "two", "three")

    // A boundary inside that entry cannot be named by Vibe's cursor, so nothing is cut.
    await requestFork(h, { type: "through", messageID: "m2" })
    expect(received(h, "session/fork")).toHaveLength(0)

    const parts = await say(h, "session-2", "one", "two", "three", "four")
    expect(received(h, "session/new")).toHaveLength(2)
    expect(h.prompts().at(-1)).toContain("one")
    expect(h.prompts().at(-1)).toContain("three")
    expect(text(parts)).toBe("b")
    await h.dispose()
  })

  test("a fork before a message its own notice shares an entry with cuts at the entry below it", async () => {
    const h = scripted(4)
    // OpenCode stores a host-injected notice before every user message, and both travel in
    // the same prompt, so one Vibe entry covers a pair and the user's own message falls
    // inside it rather than on an edge.
    await noticed(h)

    // The last entry that ends at or before the boundary is the only cut Vibe can make.
    // The child keeps the two full pairs and re-sends the rest of the third itself.
    await requestFork(h, { type: "before", messageID: "m6" })
    expect(received(h, "session/fork")[0]?.messageId).toBe("u2")

    const parts = await say(h, "session-2", "recall A", "one", "recall B", "two", "recall C", "four")
    noFreshSession(h)
    expect(h.prompts().at(-1)).toContain("recall C")
    expect(h.prompts().at(-1)).toContain("four")
    expect(h.prompts().at(-1)).not.toContain("three")
    expect(h.prompts().at(-1)).not.toContain("recall B")
    expect(text(parts)).toBe("d")
    await h.dispose()
  })

  test("a rewind to a message its own notice shares an entry with removes that entry", async () => {
    const h = scripted(4)
    await noticed(h)

    // The boundary starts no entry of its own, so the entry that contains it is the one
    // Vibe can remove. The notice in front of the message goes with it, and the next
    // prompt sends it again beside the replacement.
    await h.sessions.reverted({ sessionID: "session-1", to: "m6" })
    expect(received(h, "_rewind/to")[0]?.messageId).toBe("u3")
    expect(received(h, "_rewind/to")[0]?.restoreFiles).toBe(false)
    // SAFETY: the row this rewind persisted, read back by shape (§3.1).
    const rewound = h.storage.values.get("session/session-1") as StoredRow
    expect(rewound.seen?.count).toBe(4)
    expect(rewound.journal).toEqual([
      { id: "u1", covers: 2 },
      { id: "u2", covers: 2 },
    ])

    const parts = await say(h, "session-1", "recall A", "one", "recall B", "two", "recall C", {
      id: "m6b",
      text: "a different ask",
    })
    noFreshSession(h)
    expect(h.prompts().at(-1)).toContain("recall C")
    expect(h.prompts().at(-1)).toContain("a different ask")
    expect(h.prompts().at(-1)).not.toContain("three")
    expect(text(parts)).toBe("d")
    await h.dispose()
  })

  test("the journal coverage is stored beside the mapping, and no message text is", async () => {
    const h = scripted(2)
    // The first request can carry a whole resumed history: the seed is one entry.
    await say(h, "session-1", "one", "two")
    // SAFETY: the row this turn wrote, read back by shape (§3.1).
    const seeded = h.storage.values.get("session/session-1") as StoredRow
    // A seed opens with `session/new`, so no replay has named its entry yet: the count
    // is what is kept, and the id arrives with the next replay (§3.4).
    expect(seeded?.journal).toEqual([{ covers: 2 }])

    await say(h, "session-1", "one", "two", "three")
    // SAFETY: the same row, one turn later.
    const extended = h.storage.values.get("session/session-1") as StoredRow
    expect(extended?.journal).toEqual([{ covers: 2 }, { covers: 1 }])

    // The row carries ids and counts. The messages themselves stay out of it, which is
    // what docs/TROUBLESHOOTING.md promises for every row this plugin writes.
    const row = JSON.stringify(extended)
    for (const message of ["one", "two", "three"]) expect(row).not.toContain(message)
    await h.dispose()
  })

  test("a runtime that does not advertise the fork capability falls back to the seed", async () => {
    const h = await twoTurns(3, { fork: false })
    await seedAfterFork(h, { type: "through", messageID: "m1" })
    await h.dispose()
  })

  test("a rewind Vibe rejects leaves the lineage seed, whatever its error text", async () => {
    const h = scripted(3, { rewindError: { code: -32602, message: "unrelated protocol failure" } })
    await say(h, "session-1", "one")
    await say(h, "session-1", "one", "two")

    await h.sessions.reverted({ sessionID: "session-1", to: "m1" })
    expect(received(h, "_rewind/to")).toHaveLength(1)
    expect(h.events.filter((event) => event.event === "session.rewind.failed")).toHaveLength(1)

    // Nothing was shortened, so the next request is the ordinary lineage fallback: a new
    // Vibe session carrying the whole visible history.
    const parts = await say(h, "session-1", "one", "two")
    expect(received(h, "session/new")).toHaveLength(2)
    seededInstead(h, parts)
    await h.dispose()
  })

  test("a rewind after a catch-up delta removes the entry that packed it", async () => {
    const history: StoredTurn[] = []
    const h = withHistory(3, history)
    await say(h, "session-1", "one")
    history.push(said("u1", "one"), answered("a1", VIBE, "a"))
    // A turn another provider answered, then two user messages: the catch-up carries
    // both in one prompt, so one Vibe entry covers two OpenCode messages.
    history.push(answered("a2", OTHER, "b"), said("u2", "two"))
    await say(h, "session-1", "one", "two", "three")
    // SAFETY: the row the catch-up wrote, read back by shape (§3.1).
    const caught = h.storage.values.get("session/session-1") as StoredRow
    expect(caught?.journal).toEqual([{ covers: 1 }, { covers: 2 }])

    // The boundary starts that packed entry, so the rewind can still name it.
    await rewoundTo(h, "m2", "u2")
    // The replay named the entry that stays; the one the rewind removed is gone.
    // SAFETY: the row the rewind persisted, read back by shape (§3.1).
    expect((h.storage.values.get("session/session-1") as StoredRow).journal).toEqual([
      { id: "u1", covers: 1 },
    ])
    await h.dispose()
  })

  test("a rewind sends the foreign answer its removed entry carried again", async () => {
    const { history, h } = await mixedParent(3)
    // The catch-up packs the answer and the user message into one Vibe entry, so rewinding
    // to that message removes the answer from Vibe's journal while OpenCode still shows it.
    await say(h, "session-1", "one", "two", "three")
    // SAFETY: the row the catch-up wrote, read back by shape (§3.1).
    expect((h.storage.values.get("session/session-1") as StoredRow).foreign).toEqual(["a2"])

    await rewoundTo(h, "m2", "u2")
    await revertedOnce(h, history)
    await h.dispose()
  })

  test("a staged revert sends the foreign answer its removed entry carried again", async () => {
    const { history, h } = await mixedParent(3)
    await say(h, "session-1", "one", "two", "three")

    // The desktop stages the revert and commits it in the same send that builds the next
    // request, so the rewind is applied by that turn rather than by its own event.
    h.sessions.revertStaged({ sessionID: "session-1", to: "m2" })
    await revertedOnce(h, history)
    await h.dispose()
  })

  test("a fork keeps the foreign answers inside the prefix it copies", async () => {
    const { h } = await mixedParent(3)
    await say(h, "session-1", "one", "two")

    // The forked prefix is both entries, so the catch-up entry that carried the other
    // provider's answer is copied into the child's Vibe session as well.
    const forkRequest = await fork(h, { type: "through", messageID: "m2" })
    expect(forkRequest.messageId).toBe("u2")

    const parts = await say(h, "session-2", "one", "two", "three")

    // The child's history holds that answer too, and the fork already delivered it: the
    // first turn continues the forked session instead of re-seeding it over the answer.
    noFreshSession(h)
    expect(withoutNote(h.prompts().at(-1))).toBe("<user>\nthree\n</user>")
    // SAFETY: the row the child's first turn wrote, read back by shape (§3.1).
    const child = h.storage.values.get("session/session-2") as StoredRow | undefined
    expect(child?.foreign).toEqual(["a2"])
    // Two copied entries and the child's own: no replay has named the copied ones yet.
    expect(child?.journal).toEqual([{ covers: 1 }, { covers: 1 }, { covers: 1 }])
    expect(text(parts)).toBe("c")
    await h.dispose()
  })

  test("a fork through the last message of a notice pair keeps that pair", async () => {
    const h = scripted(4)
    await noticed(h)

    // m4 is the second message of the second pair, so the boundary sits inside that entry
    // rather than on an edge. `through` still keeps it: Vibe can name it, and only the two
    // messages after it are delivered again.
    const forkRequest = await fork(h, { type: "through", messageID: "m4" })
    expect(forkRequest.messageId).toBe("u2")
    expect(forkRequest._meta).toEqual({ messageId: "u2" })

    const parts = await say(h, "session-2", "recall A", "one", "recall B", "two", "recall C", "four")
    noFreshSession(h)
    expect(withoutNote(h.prompts().at(-1))).toBe("<user>\nrecall C\n</user>\n<user>\nfour\n</user>")
    expect(text(parts)).toBe("d")
    await h.dispose()
  })

  test("a row written before the journal was kept cannot map a branch, so the seed runs", async () => {
    // The row a previous build left: the mapping is there, the coverage is not. The
    // second instance is the restart that reads it (§3.1).
    const storage = new MemoryStorage()
    const first = harness({ loadLeak: true, turns: [[{ text: "a" }]] }, { storage })
    await say(first, "session-1", "one")
    // SAFETY: the first instance wrote this row; the second reads it as a restart does.
    delete (storage.values.get("session/session-1") as StoredRow).journal
    await first.dispose()

    const h = harness({ loadLeak: true, turns: [[{ text: "b" }], [{ text: "c" }]] }, { storage })
    await say(h, "session-1", "one", "two")
    // SAFETY: the row the second instance just wrote, read back by shape (§3.1).
    expect((storage.values.get("session/session-1") as StoredRow).journal).toBeUndefined()

    // Neither a fork nor a rewind can name an entry of a journal this row does not
    // describe; both fall back, and nothing is refused.
    await requestFork(h, { type: "through", messageID: "m2" })
    expect(received(h, "session/fork")).toHaveLength(0)
    await h.sessions.reverted({ sessionID: "session-1", to: "m1" })
    expect(received(h, "_rewind/to")).toHaveLength(0)

    // The restarted host reopened the saved session with `session/load`, and this is
    // the one fresh session the fallback starts.
    const parts = await say(h, "session-1", "one", "two")
    expect(received(h, "session/load")).toHaveLength(1)
    expect(received(h, "session/new")).toHaveLength(1)
    seededInstead(h, parts)
    await h.dispose()
  })

  test("a late fork event leaves a child that has already run alone", async () => {
    const h = scripted(3)
    await say(h, "session-1", "one")
    await say(h, "session-1", "one", "two")
    await say(h, "session-2", "one", "two", "three")

    await h.sessions.forked({
      sessionID: "session-2",
      parentID: "session-1",
      boundary: { type: "through", messageID: "m2" },
    })
    expect(received(h, "session/fork")).toHaveLength(0)
    expect(received(h, "session/new")).toHaveLength(2)
    await h.dispose()
  })

  test("a refused fork leaves the lineage seed, whatever its error text", async () => {
    const h = await twoTurns(3, { forkError: { code: -32602, message: "unrelated protocol failure" } })

    await requestFork(h, { type: "through", messageID: "m1" })
    expect(received(h, "session/fork")).toHaveLength(1)

    const parts = await say(h, "session-2", "one", "two", "three")
    expect(received(h, "session/new")).toHaveLength(2)
    expect(h.prompts().at(-1)).toContain("one")
    expect(h.prompts().at(-1)).toContain("two")
    expect(h.prompts().at(-1)).toContain("three")
    expect(text(parts)).toBe("c")
    await h.dispose()
  })

  test("a failed journal read drops the cached options, so the next turn reopens", async () => {
    const h = await twoTurns(4, { load: { error: "the journal read failed", errorOnce: true } })

    // The fork retires the parent's child and the replacement's first load fails.
    // The retry is the point: keeping the old options would prompt a session this
    // child never opened.
    await requestFork(h, { type: "through", messageID: "m1" })
    expect(received(h, "session/fork")).toHaveLength(0)
    expect(received(h, "session/load")).toHaveLength(1)

    const parts = await say(h, "session-1", "one", "two", "three")
    expect(received(h, "session/new")).toHaveLength(1)
    expect(received(h, "session/load")).toHaveLength(2)
    expect(h.prompts().at(-1)).toContain("three")
    expect(h.prompts().at(-1)).not.toContain("one")
    expect(text(parts)).toBe("c")
    await h.dispose()
  })

  test.each(PLACEMENTS)("a boundary that names an answer cuts at the prompt edge %s", async (_what, boundary, entry) => {
    const h = await boundaryParent()
    // The host shows the answers it stored as well as the user's own messages, and the
    // boundary is one of them.
    h.sessions.observeContext("session-1", thread("one", { answer: "a1" }, "two", { answer: "a2" }))

    if (entry === undefined) {
      await requestFork(h, boundary)
      expect(received(h, "session/fork")).toHaveLength(0)
      // An id the snapshot never held names nothing: the lineage seed stays the fallback.
      expect(h.events.find((event) => event.event === "session.fork.skipped")?.data?.reason).toBe("boundary absent")
      await h.dispose()
      return
    }

    await requestFork(h, boundary)
    const sent = received(h, "session/fork")[0]
    expect(sent?.messageId).toBe(entry)
    expect(sent?._meta).toEqual({ messageId: entry })
    await h.dispose()
  })

  test.each(REWINDS)("a rewind to %s keeps the turn that answer ended", async (_what, to, entry) => {
    const h = await boundaryParent()
    h.sessions.observeContext("session-1", thread("one", { answer: "a1" }, "two", { answer: "a2" }))
    await h.sessions.reverted({ sessionID: "session-1", to })

    if (entry === undefined) {
      // Nothing follows that turn, so no prompt can be removed: the next request seeds
      // rather than cutting a message the host still shows.
      expect(received(h, "_rewind/to")).toHaveLength(0)
      seededInstead(h, await say(h, "session-1", "one", "two"))
      await h.dispose()
      return
    }

    expect(received(h, "_rewind/to")[0]?.messageId).toBe(entry)
    expect(received(h, "_rewind/to")[0]?.restoreFiles).toBe(false)
    // The turn the answer ended stays in Vibe, so only the replacement message is sent.
    editedInPlace(h, await say(h, "session-1", "one", { id: "m2b", text: "two edited" }))
    await h.dispose()
  })

  test("a fork through the foreign answer that ends the last turn keeps it delivered", async () => {
    const { history, h } = await mixedParent(3)
    await say(h, "session-1", "one", "two")
    // The catch-up packed the other provider's answer with the user's message into one entry,
    // and the answer to that prompt ends the visible history: that answer is the boundary.
    history.push(answered("a3", VIBE, "b"))
    h.sessions.observeContext(
      "session-1",
      thread("one", { answer: "a1" }, { answer: "a2" }, "two", { answer: "a3" }),
    )

    await requestFork(h, { type: "through", messageID: "a3" })
    expect(received(h, "session/fork")[0]?.messageId).toBe("u2")

    const parts = await say(h, "session-2", "one", "two", "three")
    noFreshSession(h)
    // The copied entry carried that provider's answer, so the child holds it already and its
    // first prompt is the new message alone (§3.4).
    expect(withoutNote(h.prompts().at(-1))).toBe("<user>\nthree\n</user>")
    // SAFETY: the row the child's first turn wrote, read back by shape (§3.1).
    expect((h.storage.values.get("session/session-2") as StoredRow | undefined)?.foreign).toEqual(["a2"])
    expect(text(parts)).toBe("c")
    await h.dispose()
  })
})

/** Room for a request that is not hung, however loaded the machine is. */
const ROOM = 60_000

/** Per-step limits a case can queue and change between phases; the last value of a step repeats. */
function queueLimits() {
  const queues = new Map<TimeoutKey, number[]>()
  return {
    limit: (step: TimeoutKey) => {
      const queue = queues.get(step)
      return queue === undefined ? undefined : queue.length > 1 ? queue.shift() : queue[0]
    },
    set: (step: TimeoutKey, ...values: number[]) => queues.set(step, [...values]),
    clear: () => queues.clear(),
  }
}

/** Storage that counts reads, so a case can tell the turn reached its restore. */
class CountingStorage extends MemoryStorage {
  gets = 0
  override get(key: Parameters<MemoryStorage["get"]>[0]): ReturnType<MemoryStorage["get"]> {
    this.gets += 1
    return super.get(key)
  }
}

/** The events this harness logged under one name. */
function logged(h: ReturnType<typeof harness>, event: string) {
  return h.events.filter((entry) => entry.event === event)
}

/** Two delivered turns on session-1 and the row they stored. */
async function twoSaid(h: ReturnType<typeof harness>): Promise<StoredRow> {
  await say(h, "session-1", "one")
  await say(h, "session-1", "one", "two")
  return rowOf(h)!
}

/** A harness whose step limits a case can queue and change between phases. */
function limitedHarness(options: Omit<HarnessOptions, "limit"> = {}) {
  const limits = queueLimits()
  const h = harness(
    { loadLeak: true, turns: [[{ text: "a" }], [{ text: "b" }], [{ text: "c" }]] },
    { ...options, limit: limits.limit },
  )
  return { h, limits }
}

/** The replacement message sent after an undo of `m2`. */
async function editedAfterUndo(h: ReturnType<typeof harness>) {
  return await say(h, "session-1", "one", { id: "m2b", text: "two edited" })
}

/** Stages an undo of `m2` and sends the replacement message that carries it. */
async function stagedUndoMessage(h: ReturnType<typeof harness>) {
  h.sessions.revertStaged({ sessionID: "session-1", to: "m2" })
  return await editedAfterUndo(h)
}

/** The new session a rebuilt turn opened and the seed it sent from the shortened history. */
function expectRebuiltSeed(h: ReturnType<typeof harness>) {
  expect(received(h, "session/new")).toHaveLength(2)
  expect(h.prompts()).toHaveLength(3)
  const seed = h.prompts().at(-1)!
  expect(seed).toContain("<user>\none\n</user>")
  expect(seed).toContain("<user>\ntwo edited\n</user>")
  expect(seed).not.toContain("<user>\ntwo\n</user>")
}

/** The one warning saying the session was rebuilt. */
function expectWarnedOnce(h: ReturnType<typeof harness>) {
  expect(warnings(h)).toHaveLength(1)
  expect(warnings(h)[0]?.message).toContain("rebuilt")
}

/** What a rebuilt turn leaves: the notice, the warning and a row naming the new session. */
function expectRebuilt(h: ReturnType<typeof harness>, before: StoredRow, parts: Awaited<ReturnType<typeof say>>) {
  expect(text(parts)).toContain("was restarted")
  expect(text(parts)).toEndWith("c")
  expectWarnedOnce(h)
  expect(rowOf(h)!.vibeSessionId).not.toBe(before.vibeSessionId)
}

/** A fork whose first named step hung, and the parent row before it. */
async function hungFork(step: "session/fork" | "session/close") {
  const h = scripted(3, { hangFirst: [step] }, { timeouts: { history: 500 } })
  const before = await twoSaid(h)
  await requestFork(h, { type: "through", messageID: "m2" })
  return { h, before }
}

/** The common tail of a retried fork: the parent unchanged, one restart, then the child continues. */
async function expectForkRetried(h: ReturnType<typeof harness>, before: StoredRow) {
  expect(rowOf(h)).toEqual(before)
  expect(logged(h, "step.restart")).toHaveLength(1)
  expect(warnings(h)).toHaveLength(0)
  return await say(h, "session-2", "one", "two", "three")
}

describe("a frozen undo or fork", () => {
  test.each<readonly [string, ScriptExtra, number]>([
    ["before applying", { hangFirst: ["_rewind/to"] }, 2],
    ["after applying", { rewindThenHang: true }, 1],
  ])("an undo that hung %s is finished from the saved session", async (_, script, sends) => {
    const h = scripted(3, script, { timeouts: { history: 500 } })
    const before = await twoSaid(h)

    await h.sessions.reverted({ sessionID: "session-1", to: "m2" })

    const rewinds = received(h, "_rewind/to")
    expect(rewinds).toHaveLength(sends)
    expect(rewinds[0]?.hung).toBe(true)
    if (sends === 2) expect(rewinds[1]?.messageId).toBe("u2")
    const after = rowOf(h)!
    expect(after.vibeSessionId).toBe(before.vibeSessionId)
    expect(after.seen?.count).toBe(1)
    expect(after.messages).toBe(1)
    expect(after.journal).toEqual([{ id: "u1", covers: 1 }])
    expect(logged(h, "step.restart")).toHaveLength(1)
    expect(logged(h, "session.rewound")).toHaveLength(1)
    expect(warnings(h)).toHaveLength(0)

    const parts = await editedAfterUndo(h)
    editedInPlace(h, parts)
    await h.dispose()
  }, 30_000)

  test("a fork that hung is made again from the parent and leaves the parent's row unchanged", async () => {
    const { h, before } = await hungFork("session/fork")
    const forks = received(h, "session/fork")
    expect(forks).toHaveLength(2)
    expect(forks[0]?.hung).toBe(true)
    expect(forks[1]?.messageId).toBe("u2")
    const parts = await expectForkRetried(h, before)
    noFreshSession(h)
    expect(withoutNote(h.prompts().at(-1))).not.toContain("one")
    expect(forks[1]?.sessionId).toBe(rowOf(h, "session-2")?.vibeSessionId)
    expect(text(parts)).toBe("c")
    await h.dispose()
  }, 30_000)

  test("a fork whose close hung is forked again from the parent", async () => {
    const { h, before } = await hungFork("session/close")
    const closes = received(h, "session/close")
    expect(received(h, "session/fork")).toHaveLength(2)
    expect(closes).toHaveLength(2)
    expect(closes[0]?.hung).toBe(true)
    const parts = await expectForkRetried(h, before)
    noFreshSession(h)
    expect(received(h, "session/fork")[1]?.sessionId).toBe(rowOf(h, "session-2")?.vibeSessionId)
    expect(text(parts)).toBe("c")
    await h.dispose()
  }, 30_000)

  test("a hung load during an undo is retried once and the undo still applies", async () => {
    const h = scripted(3, { hangFirst: ["session/load"] }, { timeouts: { load: 500 } })
    const before = await twoSaid(h)

    await h.sessions.reverted({ sessionID: "session-1", to: "m2" })

    const loads = received(h, "session/load")
    expect(loads).toHaveLength(2)
    expect(loads[0]?.hung).toBe(true)
    expect(received(h, "_rewind/to")).toHaveLength(1)
    const restarts = logged(h, "step.restart")
    expect(restarts).toHaveLength(1)
    expect(restarts[0]?.data).toMatchObject({ step: "load" })
    const after = rowOf(h)!
    expect(after.vibeSessionId).toBe(before.vibeSessionId)
    expect(after.seen?.count).toBe(1)
    expect(after.messages).toBe(1)
    expect(logged(h, "session.rewound")).toHaveLength(1)
    expect(warnings(h)).toHaveLength(0)
    await h.dispose()
  }, 30_000)

  test("an undo that reaches its limit twice rebuilds once, with one prompt and one warning", async () => {
    const h = scripted(4, { hang: ["_rewind/to"] }, { timeouts: { history: 500 } })
    const before = await twoSaid(h)

    await revertTo(h, "m2")

    expect(received(h, "_rewind/to")).toHaveLength(2)
    expect(rowOf(h)).toEqual(before)
    expect(logged(h, "session.rewound")).toHaveLength(0)

    const parts = await editedAfterUndo(h)
    expectRebuiltSeed(h)
    expectRebuilt(h, before, parts)

    // The rebuilt session carries on as the conversation it seeded, with no second warning.
    const later = await say(h, "session-1", "one", { id: "m2b", text: "two edited" }, "three")
    expect(text(later)).toBe("d")
    expect(received(h, "session/new")).toHaveLength(2)
    expect(warnings(h)).toHaveLength(1)
    await h.dispose()
  }, 30_000)

  test("an undo whose saved replay matches neither side is rebuilt with one warning", async () => {
    const h = scripted(3, { rewindThenHang: "drift" }, { timeouts: { history: 500 } })
    const before = await twoSaid(h)

    await h.sessions.reverted({ sessionID: "session-1", to: "m2" })

    expect(received(h, "_rewind/to")).toHaveLength(1)
    expect(rowOf(h)).toEqual(before)
    expect(logged(h, "session.rewound")).toHaveLength(0)

    const parts = await editedAfterUndo(h)
    expectRebuiltSeed(h)
    expectRebuilt(h, before, parts)
    await h.dispose()
  }, 30_000)

  test("a fork that reaches its limit twice seeds the child with one warning", async () => {
    const h = scripted(3, { hang: ["session/fork"] }, { timeouts: { history: 500 } })
    const before = await twoSaid(h)

    await requestFork(h, { type: "through", messageID: "m2" })

    expect(received(h, "session/fork")).toHaveLength(2)
    expect(rowOf(h)).toEqual(before)
    expect(received(h, "session/new")).toHaveLength(1)

    const parts = await say(h, "session-2", "one", "two", "three")
    expect(received(h, "session/new")).toHaveLength(2)
    expect(h.prompts()).toHaveLength(3)
    expect(text(parts)).toEndWith("c")
    expectWarnedOnce(h)
    expect(h.prompts().at(-1)).toContain("<user>\none\n</user>")
    expect(h.prompts().at(-1)).toContain("<user>\nthree\n</user>")
    await h.dispose()
  }, 30_000)

  test("an undo at a message's start uses that message's restart", async () => {
    const h = scripted(3, { hangFirst: ["_rewind/to"] }, { timeouts: { history: 500 } })
    await twoSaid(h)
    const parts = await stagedUndoMessage(h)

    expect(received(h, "_rewind/to")).toHaveLength(2)
    expect(logged(h, "step.restart")).toHaveLength(1)
    expect(received(h, "session/new")).toHaveLength(1)
    expect(warnings(h)).toHaveLength(0)
    editedInPlace(h, parts)
    await h.dispose()
  }, 30_000)

  test("an undo that still fails at a message's start is rebuilt in that message, with one prompt", async () => {
    const h = scripted(3, { hang: ["_rewind/to"] }, { timeouts: { history: 500 } })
    const before = await twoSaid(h)
    const parts = await stagedUndoMessage(h)

    expect(received(h, "_rewind/to")).toHaveLength(2)
    expect(logged(h, "step.restart")).toHaveLength(1)
    expectRebuiltSeed(h)
    expectRebuilt(h, before, parts)
    await h.dispose()
  }, 30_000)

  test("a later limit after the undo used the message's restart fails the message unsent", async () => {
    const { h, limits } = limitedHarness()
    const before = await twoSaid(h)
    limits.set("history", 500)
    limits.set("settings", 500)
    rescript(h, 3, { hangFirst: ["_rewind/to"], hang: ["session/set_config_option"] })
    h.sessions.revertStaged({ sessionID: "session-1", to: "m2" })
    h.sessions.observeContext("session-1", ctx("one", { id: "m2b", text: "two edited" }))

    const result = await h.settle({
      prompt: journal("one", { id: "m2b", text: "two edited" }),
      sessionID: "session-1",
    })

    if (!(result.error instanceof StepTimeout)) throw new Error("expected a settings StepTimeout")
    expect(result.error.step).toBe("settings")
    expect(result.error.message).toContain("changing a setting took longer than 0.5 s")
    expect(result.error.message).toContain("after rewinding or forking the conversation took longer than 0.5 s")
    expect(result.error.message).toContain('"timeouts.settings"')
    expect(h.prompts()).toHaveLength(2)
    expect(received(h, "session/new")).toHaveLength(1)
    expect(logged(h, "session.rewound")).toHaveLength(1)
    expect(warnings(h)).toHaveLength(0)
    const after = rowOf(h)!
    expect(after.vibeSessionId).toBe(before.vibeSessionId)
    expect(after.seen?.count).toBe(1)
    await waitFor(() => (running() === 0 ? true : undefined))
    await h.dispose()
  }, 30_000)

  test("Stop ends a turn that is waiting for its fork, with no prompt and no child", async () => {
    const barrier = holdSecondSpawn()
    const storage = new CountingStorage()
    const h = harness(
      { loadLeak: true, turns: [[{ text: "a" }], [{ text: "b" }], [{ text: "c" }]] },
      { forms: barrier.forms, storage },
    )
    await twoSaid(h)
    const forked = h.sessions.forked({
      sessionID: "session-2",
      parentID: "session-1",
      boundary: { type: "through", messageID: "m2" },
    })
    await waitFor(() => (barrier.holds() ? true : undefined))
    const reads = storage.gets
    const abort = new AbortController()
    const turn = h.settle({
      prompt: conversation("one", "two", "three"),
      sessionID: "session-2",
      signal: abort.signal,
    })
    await waitFor(() => (storage.gets > reads ? true : undefined))
    await new Promise((resolve) => setTimeout(resolve, 25))
    abort.abort()
    const early = await Promise.race([
      turn.then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 1_500)),
    ])
    barrier.release()
    const settled = await turn
    await forked

    expect(early).toBe(true)
    expect(settled.error).toBeUndefined()
    expect(finish(settled.parts)?.finishReason.unified).toBe("stop")
    expect(h.prompts()).toHaveLength(2)
    expect(received(h, "session/new")).toHaveLength(1)
    await h.dispose()
  }, 30_000)

  test("a new session that hangs after a failed undo keeps the old row and still owes the undo", async () => {
    const { h, limits } = limitedHarness({ storage: new MemoryStorage() })
    const before = await twoSaid(h)

    limits.set("history", 500)
    rescript(h, 3, { hang: ["_rewind/to"] })
    await revertTo(h, "m2")
    expect(received(h, "_rewind/to")).toHaveLength(2)
    expect(rowOf(h)).toEqual(before)

    limits.clear()
    limits.set("start", ROOM, 500, ROOM, 500)
    rescript(h, 3, { hang: ["session/new"] })
    h.sessions.observeContext("session-1", ctx("one", { id: "m2b", text: "two edited" }))
    const failed = await h.settle({
      prompt: journal("one", { id: "m2b", text: "two edited" }),
      sessionID: "session-1",
    })
    if (!(failed.error instanceof StepTimeout)) throw new Error("expected a start StepTimeout")
    expect(failed.error.step).toBe("start")
    expect(failed.error.message).toContain("starting Vibe took longer than 0.5 s, twice")
    expect(failed.error.message).toContain('"timeouts.start"')
    expect(h.prompts()).toHaveLength(2)
    expect(rowOf(h)).toEqual(before)
    expect(received(h, "session/new").filter((entry) => entry.hung !== true)).toHaveLength(1)

    // With a runtime that answers again, the owed undo is rebuilt and warned once.
    limits.clear()
    rescript(h, 3)
    const parts = await editedAfterUndo(h)
    expect(text(parts)).toContain("was restarted")
    expect(text(parts)).toEndWith("c")
    expectWarnedOnce(h)
    expect(rowOf(h)!.vibeSessionId).not.toBe(before.vibeSessionId)
    expect(h.prompts()).toHaveLength(3)
    await h.dispose()
    expect(running()).toBe(0)
  }, 30_000)

  test.each(["stop", "disposal"])("%s during a hung undo starts no second child", async (how) => {
    let ending: Promise<void> | undefined
    const h: ReturnType<typeof harness> = harness(
      { loadLeak: true, turns: [[{ text: "a" }], [{ text: "b" }], [{ text: "c" }]], hang: ["_rewind/to"] },
      {
        timeouts: { history: 500 },
        onNote: (event) => {
          if (event !== "step.restart") return
          ending = how === "stop" ? h.sessions.stop("session-1", "deleted") : h.sessions.dispose()
        },
      },
    )
    await say(h, "session-1", "one")
    await say(h, "session-1", "one", "two")
    const undo = h.sessions.reverted({ sessionID: "session-1", to: "m2" })
    await undo
    await ending

    // The child the first attempt spawned is the last one: the second attempt was never made.
    expect(h.entries("start")).toHaveLength(2)
    expect(received(h, "_rewind/to")).toHaveLength(1)
    expect(received(h, "session/load")).toHaveLength(1)
    expect(h.events.filter((entry) => entry.event === "session.rewound")).toHaveLength(0)
    // No second attempt was even tried: one would end in a refusal the undo records.
    expect(logged(h, "session.rewind.failed")).toHaveLength(0)
    expect(warnings(h)).toHaveLength(0)
    expect(await waitFor(() => (running() === 0 ? true : undefined))).toBe(true)
    await h.dispose()
  }, 30_000)

  /** A staged undo of `m2` and the replacement message that applies it, stopped by `signal`. */
  function undoMessage(h: ReturnType<typeof harness>, signal: AbortSignal) {
    h.sessions.revertStaged({ sessionID: "session-1", to: "m2" })
    h.sessions.observeContext("session-1", ctx("one", { id: "m2b", text: "two edited" }))
    return h.settle({ prompt: journal("one", { id: "m2b", text: "two edited" }), sessionID: "session-1", signal })
  }

  /** A staged undo of `m2` whose first attempt hangs at `hung`, with Stop pressed while it hangs. */
  async function stoppedHungUndo(
    script: ScriptExtra = { hangFirst: ["_rewind/to"] },
    hung = "_rewind/to",
    timeouts: Partial<Record<TimeoutKey, number>> = {},
    beforeStop: (h: ReturnType<typeof harness>) => void = () => {},
  ) {
    const h = scripted(3, script, { timeouts: { history: 500, ...timeouts } })
    const before = await twoSaid(h)
    const abort = new AbortController()
    const turn = undoMessage(h, abort.signal)
    await waitFor(() => received(h, hung)[0])
    beforeStop(h)
    abort.abort()
    return { h, before, settled: await turn }
  }

  /** The stopped turn after one hung `_rewind/to`: no error, stopped before a start. */
  function expectStoppedUndo(h: ReturnType<typeof harness>, settled: Settled) {
    expect(settled.error).toBeUndefined()
    expect(finish(settled.parts)?.finishReason).toEqual({ unified: "stop", raw: "aborted before start" })
    expect(received(h, "_rewind/to")).toHaveLength(1)
  }

  /** The next prompt after a stopped undo settled it in place, with no warning. */
  function expectUndoFinished(
    h: ReturnType<typeof harness>,
    before: StoredRow,
    parts: Awaited<ReturnType<typeof say>>,
  ) {
    expect(rowOf(h)?.vibeSessionId).toBe(before.vibeSessionId)
    expect(logged(h, "session.rewound")).toHaveLength(1)
    expect(warnings(h)).toHaveLength(0)
    editedInPlace(h, parts)
  }

  test("Stop during a hung undo leaves it owed and the next prompt tries it once more", async () => {
    const { h, before, settled } = await stoppedHungUndo()
    expectStoppedUndo(h, settled)
    expect(h.entries("start")).toHaveLength(2)
    expect(received(h, "session/load")).toHaveLength(1)
    expect(h.prompts()).toHaveLength(2)
    expect(rowOf(h)).toEqual(before)
    expect(logged(h, "session.rewound")).toHaveLength(0)

    const parts = await editedAfterUndo(h)
    const sent = received(h, "_rewind/to")
    expect(sent).toHaveLength(2)
    expect(sent[0]?.hung).toBe(true)
    expect(sent[1]?.messageId).toBe("u2")
    expect(h.prompts()).toHaveLength(3)
    expectUndoFinished(h, before, parts)
    await h.dispose()
  }, 30_000)

  test("Stop during an undo Vibe already applied accepts the cut on the next prompt", async () => {
    const { h, before, settled } = await stoppedHungUndo({ rewindThenHang: true })
    expectStoppedUndo(h, settled)
    expect(h.entries("start")).toHaveLength(2)
    expect(h.prompts()).toHaveLength(2)
    expect(rowOf(h)).toEqual(before)

    const parts = await editedAfterUndo(h)
    expect(received(h, "_rewind/to")).toHaveLength(1)
    expectUndoFinished(h, before, parts)
    await h.dispose()
  }, 30_000)

  test("the commit of the staged undo arriving after its Stop does not apply it twice", async () => {
    const { h, before, settled } = await stoppedHungUndo()
    expectStoppedUndo(h, settled)

    await h.sessions.reverted({ sessionID: "session-1", to: "m2" })
    expect(received(h, "_rewind/to")).toHaveLength(1)
    expect(received(h, "session/load")).toHaveLength(1)
    expect(h.prompts()).toHaveLength(2)
    expect(rowOf(h)).toEqual(before)

    const parts = await editedAfterUndo(h)
    const sent = received(h, "_rewind/to")
    expect(sent).toHaveLength(2)
    expect(sent[1]?.messageId).toBe("u2")
    expectUndoFinished(h, before, parts)
    await h.dispose()
  }, 30_000)

  test("a second undo committed after that Stop applies after the undo it stopped", async () => {
    const { h, settled } = await stoppedHungUndo()
    expectStoppedUndo(h, settled)

    await h.sessions.reverted({ sessionID: "session-1", to: "m1" })

    const sent = received(h, "_rewind/to")
    expect(sent).toHaveLength(3)
    expect(sent[1]?.messageId).toBe("u2")
    expect(sent[2]?.messageId).toBe("u1")
    expect(logged(h, "session.rewound")).toHaveLength(2)
    expect(rowOf(h)?.seen?.count).toBe(0)
    expect(rowOf(h)?.messages).toBe(0)
    expect(h.prompts()).toHaveLength(2)
    expect(warnings(h)).toHaveLength(0)
    await h.dispose()
  }, 30_000)

  test("a staged undo the host clears before it reached Vibe leaves the session as it was", async () => {
    const { h, settled } = await stoppedHungUndo(
      { hangFirst: ["session/load"] },
      "session/load",
      { load: 500 },
    )
    expect(finish(settled.parts)?.finishReason.raw).toBe("aborted before start")
    expect(received(h, "_rewind/to")).toHaveLength(0)

    h.sessions.revertCleared("session-1")
    const parts = await say(h, "session-1", "one", "two", "three")

    expect(received(h, "_rewind/to")).toHaveLength(0)
    expect(logged(h, "session.rewound")).toHaveLength(0)
    expect(text(parts)).toBe("c")
    expect(h.prompts().at(-1)).toBe("<user>\nthree\n</user>")
    noFreshSession(h)
    expect(warnings(h)).toHaveLength(0)
    await h.dispose()
  }, 30_000)

  test("a staged undo the host clears after Vibe may have applied it rebuilds", async () => {
    const { h, before, settled } = await stoppedHungUndo({ rewindThenHang: true })
    expect(finish(settled.parts)?.finishReason.raw).toBe("aborted before start")

    h.sessions.revertCleared("session-1")
    const parts = await say(h, "session-1", "one", "two", "three")

    expect(received(h, "_rewind/to")).toHaveLength(1)
    expect(logged(h, "session.rewound")).toHaveLength(0)
    expect(received(h, "session/new")).toHaveLength(2)
    expectWarnedOnce(h)
    expect(text(parts)).toContain("was restarted")
    expect(text(parts)).toEndWith("c")
    expect(h.prompts().at(-1)).toContain("<user>\none\n</user>")
    expect(h.prompts().at(-1)).toContain("<user>\ntwo\n</user>")
    expect(h.prompts().at(-1)).toContain("<user>\nthree\n</user>")
    expect(rowOf(h)?.vibeSessionId).not.toBe(before.vibeSessionId)
    await h.dispose()
  }, 30_000)

  test("an undo committed after a cleared cut seeds once and leaves no warning behind", async () => {
    // `_rewind/to` was sent and never applied, so a newer undo still has its entry to cut.
    const { h, settled } = await stoppedHungUndo()
    expectStoppedUndo(h, settled)
    h.sessions.revertCleared("session-1")

    await h.sessions.reverted({ sessionID: "session-1", to: "m1" })
    expect(received(h, "_rewind/to")).toHaveLength(1)

    await say(h, "session-1", { id: "m1b", text: "one edited" })
    expect(received(h, "session/new")).toHaveLength(2)
    expectWarnedOnce(h)

    // A later change of history is an ordinary restart, not the rebuild again.
    await say(h, "session-1", { id: "m9", text: "something else" })
    expect(received(h, "session/new")).toHaveLength(3)
    expect(warnings(h)).toHaveLength(1)
    await h.dispose()
  }, 30_000)

  test("a fork that fails after its child opened its own session leaves the child unwarned", async () => {
    const barrier = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    let hold = false
    const h = harness(
      { loadLeak: true, turns: [[{ text: "a" }], [{ gate: "parent" }, { text: "b" }], [{ text: "c" }]], hang: ["session/fork"] },
      {
        timeouts: { history: 500 },
        history: async (sessionID) => {
          if (hold && sessionID === "session-2") {
            held.resolve()
            await barrier.promise
          }
          return []
        },
      },
    )
    await say(h, "session-1", "one")
    const parent = say(h, "session-1", "one", "two")
    await waitFor(() => (h.prompts().length === 2 ? true : undefined))
    hold = true
    const child = say(h, "session-2", "one")
    await held.promise
    const forked = requestFork(h, { type: "through", messageID: "m1" })
    barrier.resolve()
    await child
    h.open("parent")
    await parent
    await forked
    expect(received(h, "session/fork")).toHaveLength(2)

    await say(h, "session-2", { id: "m9", text: "something else" })
    expect(warnings(h)).toHaveLength(0)
    await h.dispose()
  }, 30_000)

  /** A staged undo of `m2` that hangs at `hung`, cleared by the host, stopped, then followed by a message. */
  async function clearedWhileApplying(script: ScriptExtra, hung: string, timeouts: Partial<Record<TimeoutKey, number>>) {
    const { h, before, settled } = await stoppedHungUndo(script, hung, timeouts, (rig) => {
      rig.sessions.revertCleared("session-1")
    })
    expect(finish(settled.parts)?.finishReason.raw).toBe("aborted before start")
    return { h, before, parts: await say(h, "session-1", "one", "two", "three") }
  }

  test("a clear during the undo, then Stop, rebuilds when `_rewind/to` was sent", async () => {
    const { h, parts } = await clearedWhileApplying({ hangFirst: ["_rewind/to"] }, "_rewind/to", { history: 500 })
    expect(received(h, "_rewind/to")).toHaveLength(1)
    expect(received(h, "session/new")).toHaveLength(2)
    expectWarnedOnce(h)
    expect(text(parts)).toEndWith("c")
    expect(h.prompts().at(-1)).toContain("<user>\ntwo\n</user>")
    await h.dispose()
  }, 30_000)

  test("a clear during the undo, then Stop, drops it when `_rewind/to` was never sent", async () => {
    const { h, before, parts } = await clearedWhileApplying({ hangFirst: ["session/load"] }, "session/load", {
      load: 500,
    })
    expect(received(h, "_rewind/to")).toHaveLength(0)
    expect(h.prompts().at(-1)).toBe("<user>\nthree\n</user>")
    expect(text(parts)).toBe("c")
    expect(rowOf(h)?.vibeSessionId).toBe(before.vibeSessionId)
    noFreshSession(h)
    expect(warnings(h)).toHaveLength(0)
    await h.dispose()
  }, 30_000)

  test("Stop between the second attempt's load and its `_rewind/to` sends none", async () => {
    const abort = new AbortController()
    let restarted = false
    const h: ReturnType<typeof harness> = scripted(
      3,
      { hangFirst: ["_rewind/to"] },
      {
        timeouts: { history: 500 },
        onNote: (event) => {
          if (event === "step.restart") restarted = true
          else if (restarted && event === "child.started") abort.abort()
        },
      },
    )
    const before = await twoSaid(h)

    const settled = await undoMessage(h, abort.signal)

    expectStoppedUndo(h, settled)
    expect(received(h, "session/load")).toHaveLength(2)
    const parts = await editedAfterUndo(h)
    expect(received(h, "_rewind/to")).toHaveLength(2)
    expectUndoFinished(h, before, parts)
    await h.dispose()
  }, 30_000)

  // Windows only: a POSIX stop never asks the fake job, so the teardown is confirmed there.
  test.skipIf(process.platform !== "win32").each(["_rewind/to", "session/fork"])(
    "a teardown left unconfirmed by the retry of %s still carries the rebuild warning",
    async (method) => {
      let stuck = false
      const job = { active: () => (stuck ? 2 : 0), terminate: () => {}, close: () => {} }
      const h = scripted(3, { hangFirst: [method] }, { contain: () => job, timeouts: { history: 1_500 } })
      await twoSaid(h)
      const undo = method === "_rewind/to"
      const branch = undo
        ? revertTo(h, "m2")
        : requestFork(h, { type: "through", messageID: "m2" })
      await waitFor(() => received(h, method)[0])
      stuck = true
      await branch
      expect(logged(h, "teardown.unconfirmed").length).toBeGreaterThan(0)
      stuck = false

      if (undo) await editedAfterUndo(h)
      else await say(h, "session-2", "one", "two", "three")

      expect(received(h, "session/new")).toHaveLength(2)
      expectWarnedOnce(h)
      await h.dispose()
    },
    30_000,
  )

  test("a fork whose parent changed during the retry seeds the child with one warning", async () => {
    const h: ReturnType<typeof harness> = scripted(
      3,
      { hangFirst: ["session/fork"] },
      {
        timeouts: { history: 500 },
        onNote: (event) => {
          if (event !== "step.restart") return
          const path = join(h.dir, "journal.jsonl")
          writeFileSync(path, readFileSync(path, "utf8").replaceAll('"u1"', '"z1"'), "utf8")
        },
      },
    )
    const before = await twoSaid(h)
    await requestFork(h, { type: "through", messageID: "m2" })

    expect(received(h, "session/fork")).toHaveLength(1)
    expect(rowOf(h)).toEqual(before)
    await say(h, "session-2", "one", "two", "three")
    expect(received(h, "session/new")).toHaveLength(2)
    expectWarnedOnce(h)
    await h.dispose()
  }, 30_000)

  test.each(["undo", "fork"])("a hung start inside a %s is retried once", async (branch) => {
    const { h, limits } = limitedHarness()
    await twoSaid(h)
    limits.set("start", 500, ROOM)
    rescript(h, 3, { hangFirst: ["initialize"] })

    if (branch === "undo") await revertTo(h, "m2")
    else await requestFork(h, { type: "through", messageID: "m2" })

    expect(logged(h, "step.restart")).toHaveLength(1)
    expect(logged(h, "step.restart")[0]?.data).toMatchObject({ step: "start" })
    expect(logged(h, branch === "undo" ? "session.rewound" : "session.forked")).toHaveLength(1)
    expect(warnings(h)).toHaveLength(0)
    await h.dispose()
  }, 30_000)

  test("the late commit of a stopped undo, after a new one is staged, applies neither twice", async () => {
    const { h, settled } = await stoppedHungUndo()
    expectStoppedUndo(h, settled)
    h.sessions.revertStaged({ sessionID: "session-1", to: "m1" })

    await h.sessions.reverted({ sessionID: "session-1", to: "m2" })
    expect(received(h, "_rewind/to")).toHaveLength(1)

    await say(h, "session-1", { id: "m1b", text: "one edited" })
    expect(rewinds(h).slice(1)).toEqual(["u2", "u1"])
    expect(h.prompts()).toHaveLength(3)
    expect(warnings(h)).toHaveLength(0)
    noFreshSession(h)
    await h.dispose()
  }, 30_000)

  test("Stop while the undo reads its row makes no attempt and leaves it owed", async () => {
    const read = Promise.withResolvers<void>()
    const reading = Promise.withResolvers<void>()
    let reads = -1
    class HeldStorage extends MemoryStorage {
      override async get(key: Parameters<MemoryStorage["get"]>[0]): ReturnType<MemoryStorage["get"]> {
        // The turn reads its row first; the undo's own read is the second.
        if (reads >= 0 && key === "session/session-1" && ++reads === 2) {
          reading.resolve()
          await read.promise
        }
        return await super.get(key)
      }
    }
    const h = scripted(3, {}, { storage: new HeldStorage() })
    const before = await twoSaid(h)
    const abort = new AbortController()
    reads = 0
    const turn = undoMessage(h, abort.signal)
    await reading.promise
    abort.abort()
    read.resolve()

    expect(finish((await turn).parts)?.finishReason.raw).toBe("aborted before start")
    expect(received(h, "session/load")).toHaveLength(0)
    expect(received(h, "_rewind/to")).toHaveLength(0)
    const parts = await editedAfterUndo(h)
    expectUndoFinished(h, before, parts)
    await h.dispose()
  }, 30_000)
})
