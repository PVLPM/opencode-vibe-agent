// What the plugin answers OpenCode's compaction request with when Vibe's own summary is
// unavailable (ARCHITECTURE §3.3).
//
// From vibe-acp 3.2.2 the `compaction` hook asks Vibe's `/compact` and returns the summary
// the runtime emits (`vibe/acp/commands/controller.py:206-225`,
// `vibe/acp/utils.py:263-296`). An older runtime, a session with no open child, a live turn
// and a compaction that settles without text keep this deterministic fallback, built from
// the request the host would have sent and from nothing else: the objective the conversation
// opened with and the asks it ended on. The plugin stores none of it — the row is the host's
// own.

import { textOf } from "../model/prompt.ts"

/** One request message as the `compaction` hook carries it. */
export interface CompactMessage {
  readonly role?: unknown
  readonly content?: unknown
}

/** The longest objective the summary carries. */
const OBJECTIVE_MAX = 800
/** The longest one recent ask carries. */
const RECENT_MAX = 300
/** How many of the newest asks the summary keeps. */
const RECENT_KEPT = 3
/** The longest earlier summary a later one carries forward. */
const PREVIOUS_MAX = 2_000
/** What one line says when the request carried no user text to draw on. */
const EMPTY = "Earlier conversation, summarized by Mistral Vibe before its own compaction."

/** `text`, cut to `max` characters with an ellipsis when it was longer. */
function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

/**
 * One request message's own text, or none: another role carries no ask, and a compaction
 * checkpoint is the host's earlier summary rather than something the user said.
 */
function asked(message: CompactMessage): string | undefined {
  if (message.role !== "user") return undefined
  const lines = textOf(message.content)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  const first = lines[0]
  if (first === undefined || first.startsWith("<conversation-checkpoint>")) return undefined
  return lines.join("\n")
}

/**
 * A summary's own body: its labels are the shape rather than the content, so a summary carried
 * into the next one does not nest a second copy of them.
 */
function body(summary: string): string {
  const labels = new Set(["Objective:", "Earlier summary:", "Latest requests:"])
  return summary
    .split("\n")
    .filter((line) => {
      const trimmed = line.trim()
      return trimmed.length > 0 && trimmed !== EMPTY && !labels.has(trimmed)
    })
    .join("\n")
}

/**
 * The summary an earlier checkpoint in this request already carries. A checkpoint replaces the
 * history before it, so the request behind one opens with the summary the last compaction wrote:
 * dropping it would let the conversation be forgotten one summarization at a time.
 */
function earlier(messages: ReadonlyArray<CompactMessage>): string | undefined {
  for (const message of messages) {
    if (message.role !== "user") continue
    const text = textOf(message.content).join("\n")
    const open = text.indexOf("<summary>")
    if (open < 0) continue
    const close = text.indexOf("</summary>", open)
    if (close < 0) continue
    const carried = body(cut(text.slice(open + "<summary>".length, close).trim(), PREVIOUS_MAX))
    if (carried.length > 0) return carried
  }
  return undefined
}

/**
 * The summary the plugin hands OpenCode for a compaction it answered itself. Deterministic
 * and bounded: the objective, then the newest asks the conversation ended on, which is what
 * a model reading the checkpoint later needs and what the host's own tail keeps verbatim. A
 * request that already opens with a checkpoint carries that checkpoint's summary forward, so
 * a second compaction deepens the first instead of losing it.
 */
export function compactSummary(messages: ReadonlyArray<CompactMessage>): string {
  const asks: string[] = []
  for (const message of messages) {
    const text = asked(message)
    if (text !== undefined) asks.push(text)
  }
  const previous = earlier(messages)
  const objective = asks[0]
  if (previous === undefined && objective === undefined) return EMPTY
  // Asks behind a carried summary are the ones since it, so none of them is the objective.
  const recent = (previous === undefined ? asks.slice(1) : asks).slice(-RECENT_KEPT)
  const lines = [EMPTY, ""]
  if (previous !== undefined) lines.push("Earlier summary:", previous)
  else lines.push("Objective:", cut(objective ?? "", OBJECTIVE_MAX))
  if (recent.length > 0) {
    lines.push("", "Latest requests:", ...recent.map((text) => `- ${cut(text, RECENT_MAX)}`))
  }
  return lines.join("\n")
}
