// The session registry and the turn runner (ARCHITECTURE §3).
//
// One `vibe-acp` child per OpenCode session, spawned lazily and contained before
// the first ACP byte; one persistent ACP session inside it, whose mapping
// `opencodeSessionId → {vibeSessionId, seen}` is persisted so a plugin restart
// reopens it with `session/load`. Every ask Vibe makes reaches OpenCode as a
// session-owned fiber, so a cancel interrupts a pending approval too.
//
// What this object starts it also ends, through one retirement: `session.deleted`,
// dispose, a lineage restart, a fence that cannot keep the child, a child that exits on
// its own, and one whose session has had nothing to do for `idleTimeout` all terminate
// that child's tree, and the next turn joins the retirement before it respawns. The idle
// retirement keeps the Vibe session id, so that turn reopens it with `session/load`. A
// process this plugin did not start is never signalled.

import { createHash, randomBytes, randomInt } from "node:crypto"
import { statSync } from "node:fs"
import { isAbsolute, resolve } from "node:path"
import type { LanguageModelV3Prompt, LanguageModelV3Usage } from "@ai-sdk/provider"
import type { CreateElicitationRequest, CreateElicitationResponse } from "@agentclientprotocol/sdk"
import { Effect, Fiber, Option, Schema } from "effect"
import {
  BACKGROUND_SOURCES,
  BRIDGE_PREFIX,
  COMPACT_COMMAND,
  OPENCODE_META_TOOLS,
  PARALLEL_TOOL,
  PROVIDER_ID,
  STORAGE_SESSION,
  UTILITY_SETTING,
  VIBE_IDENTITY,
  bridgeNote,
  bridgeRefusal,
  hasField,
  parseMode,
  subagentSteer,
  type ApprovalMode,
  type SessionKind,
} from "../config.ts"
import { sanitize } from "../redact.ts"
import type { NoticeOptions } from "../notify.ts"
import type { NoticeLevel } from "../notices.ts"
import { cleanTitle } from "../title.ts"
import {
  awakeBetween,
  HOST_CLOCK,
  StepTimeout,
  type Clock,
  type SlowStep,
  type StepKey,
  type TimeoutKey,
} from "../timeouts.ts"
import { extendSummary, type CompactMessage } from "./compaction.ts"
import { settles, stopAll, type SpawnSeam, type Teardown } from "../runtime/process.ts"
import {
  AcpClient,
  levelId,
  rawFailureMessage,
  UNAUTHENTICATED,
  type ConfigOption,
  type PermissionAnswer,
  type PermissionRequest,
  type PromptResponse,
  type RetryingNotification,
  type SessionResponse,
  type WorkspaceTrust,
  workspaceTrust,
} from "./client.ts"
import {
  Bridge,
  type BridgeBlock,
  type BridgeCall,
  type BridgeContent,
  type BridgeOptions,
  type BridgeTool,
  type BridgeTransport,
} from "./bridge.ts"
import { answer, decide, map, type AnnouncedCall, type Assert, type AssertRequest } from "./permission.ts"
import { answerOf, mapElicitation } from "./elicitation.ts"
import type { FormBridge, FormSource, FormSurface } from "./forms.ts"
import { instructionSources } from "../model/instructions.ts"
import {
  MAX_IMAGES_PER_PROMPT,
  MAX_IMAGE_BYTES,
  NOTICE,
  ACP_IMAGE_TYPES,
  canonicalBase64,
  backgroundWork,
  commandPrompt,
  content,
  decodedBytes,
  followUp,
  isCheckpoint,
  noteBlock,
  renderBranchHistory,
  renderRequestUser,
  renderUser,
  requestKey,
  replacingBlock,
  seedEndsWith,
  storedUser,
  systemBlock,
  textOf,
  transcript,
  userBlock,
  type BranchHistoryMessage,
  type ImageBlock,
  type RequestContent,
} from "../model/prompt.ts"
import {
  EMPTY_USAGE,
  carryCounters,
  contextFromUpdate,
  countsFromResponse,
  countsFromUpdate,
  finishReason,
  lastCallUsage,
  sameCounts,
  withOutput,
  type Counts,
  type TurnEvent,
} from "../model/convert.ts"
import { NOTHING, advance, apiEquiv, costFromUpdate, isFree, round, type Spend } from "../model/cost.ts"
import type { Prices } from "../model/pricing.ts"

/** One request the plugin admits and runs. */
export interface RunInput {
  readonly sessionID: string
  readonly agent: string
  readonly kind: SessionKind
  readonly model: string
  readonly thinking?: string
  readonly mode?: ApprovalMode
  readonly prompt: LanguageModelV3Prompt
  /**
   * The tools the host passed this request, as its provider call carried them
   * (ARCHITECTURE §4.6). Absent means the request carried none; the bridge
   * advertises exactly this set, minus Vibe's native equivalents.
   */
  readonly tools?: readonly BridgeTool[]
  readonly signal: AbortSignal
  readonly emit: (event: TurnEvent) => void
  /**
   * The background-notification ids this request carries, read from the
   * `context` hook's provider-option channel (ARCHITECTURE §3.9). Only meaningful
   * when `hostTools` is on; ignored otherwise.
   */
  readonly wakes?: readonly string[]
  /**
   * The message ids of this very request, read from the same provider-option
   * channel (ARCHITECTURE §3.9): the ids the `context` hook showed for the
   * request it built, bound to this `RunInput` rather than a per-session slot.
   */
  readonly messageIds?: readonly string[]
}

/** Public plugin storage, as the host exposes it. */
export interface SessionStore {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
}

/** The session directory OpenCode reports, or a refusal. */
export type DirectorySource = (sessionID: string) => Promise<string>

/**
 * The fields of one OpenCode session message this registry reads from
 * `ctx.session.context` (§3.4). An assistant message carries the model that produced it,
 * and one from another provider is history Vibe never saw even when the user messages
 * still extend what it delivered.
 */
export interface HistoryMessage extends BranchHistoryMessage {
  readonly id: string
  readonly model?: { readonly providerID: string }
}

/** A request message the host may have stamped with the id of the message it stored. */
interface IdentifiedMessage {
  readonly id?: string
}

/** The visible history of an OpenCode session, as the host reports it. */
export type HistorySource = (sessionID: string) => Promise<ReadonlyArray<HistoryMessage>>

/**
 * The slice of a request message the branch map reads: the context hook reports the
 * request's own messages, whose ids and rendered content are the only place an OpenCode
 * boundary can be named (§3.4).
 */
export interface RequestMessageInput {
  readonly id?: unknown
  readonly role?: unknown
  readonly content?: unknown
}

/** Where OpenCode cut a fork: before a message, or through it. */
export interface ForkBoundary {
  readonly type: "before" | "through"
  readonly messageID: string
}

/**
 * One Vibe journal entry as storage keeps it (§3.4): the id the last `session/load`
 * replay named it by, and how many OpenCode user messages it carries. Ids and counts
 * only; a seed packs several messages into one entry, which is why the count is what
 * is kept, and an entry added since the last replay carries its count alone.
 */
interface JournalCover {
  readonly id?: string
  readonly covers: number
}

/** One OpenCode user message the branch map can anchor to. */
interface ContextMessage {
  readonly id: string
  /** The lineage key, identical to the one `transcript` stored for text-only messages. */
  readonly key: string
}

/**
 * Where one message the host showed sits among the user messages of the same `context`
 * hook (§3.4). A boundary is named by an OpenCode message id and the id OpenCode 2.4.x
 * hands a fork is the answer that ends the last turn, so a message that is not a user
 * message needs a position too: how many user messages the host showed before it.
 */
interface ContextPlace {
  /** Whether this id named a user message, the only role a lineage key is built from. */
  readonly user: boolean
  /** How many user messages the hook showed before this one. */
  readonly before: number
}

/**
 * One `context` hook's snapshot of a session: the user messages the lineage and the journal
 * coverage are built from, and the place of every id it showed, so a boundary can name an
 * answer as well as a prompt (§3.4).
 */
interface ContextSnapshot {
  readonly users: ReadonlyArray<ContextMessage>
  readonly places: ReadonlyMap<string, ContextPlace>
}

/** What an undo had cut when its first attempt sent `_rewind/to` (§3.4). */
interface RewindCut {
  readonly ids: ReadonlyArray<string | undefined>
  readonly messageId: string
  readonly kept: ReadonlyArray<number>
  readonly count: number
}

/** One staged or committed revert still waiting to be applied, with its boundary snapshot. */
interface RevertTarget {
  readonly to: string
  readonly context?: ContextSnapshot
  /** What a first attempt cut before Stop ended its turn; the next drain compares the replay against it (§3.4). */
  readonly cut?: RewindCut
}

/** How one attempt to apply an undo ended (§3.4). */
type RewindResult =
  | { readonly outcome: "applied" }
  | { readonly outcome: "failed" }
  | { readonly outcome: "stopped"; readonly cut: RewindCut | undefined }

interface Launcher {
  readonly binary: string | undefined
  readonly args?: readonly string[]
  readonly env: NodeJS.ProcessEnv
  /** Windows containment mode (ARCHITECTURE §3.5); absent is the Job Object. */
  readonly containment?: "job" | "taskkill"
  /** Test seam for the containment refusal path. */
  readonly seam?: SpawnSeam
}

export interface SessionOptions {
  readonly launcher: Launcher
  readonly store: SessionStore
  /** The public Effect assertion, `ctx.permission.assert`. */
  readonly assert: Assert
  /** `ctx.session.get`'s location, read once per session (ARCHITECTURE §3.1). */
  readonly directory: DirectorySource
  /** The session's visible history, read once per turn for foreign assistant messages (§3.4). */
  readonly history: HistorySource
  /**
   * A title Vibe reported for a session whose OpenCode title this plugin wrote
   * (§3.3). `owned` is every title this plugin is known to have put on the session,
   * so the host applies the new one only while the session still carries one of
   * them; a user's rename wins. True means the host applied it, which is what lets
   * the next Vibe title replace it.
   */
  readonly onTitle?: (input: {
    readonly sessionID: string
    readonly title: string
    readonly owned: ReadonlyArray<string>
  }) => boolean | Promise<boolean>
  /** Decision trace: used by tests and by the packaged gates, never for secrets. */
  readonly note?: (event: string, data?: Record<string, unknown>) => void
  /** A step's or the reply's limit in milliseconds, asked as each one starts; absent bounds none (§3.1). */
  readonly limit?: (step: TimeoutKey) => number | undefined
  /** The clock the reply limit reads and ticks on (§3.1); absent is the host's. */
  readonly clock?: Clock
  /** Hears of a step that used more than half of its limit, from every child started here. */
  readonly onSlow?: (step: SlowStep) => void
  /**
   * What a refusal a user has to act on is reported through as well as thrown: the one
   * sender that keeps the log line and the toast together (ARCHITECTURE §3.11).
   *
   * `line` overrides the log line alone: a `Refused` sentence opens with `vibe-agent:` for
   * the stream error it becomes, and that marker is `Notifier`'s to compose, not a refusal's
   * to repeat.
   */
  readonly notify?: (level: NoticeLevel, message: string, options?: NoticeOptions) => void
  /**
   * The `allowPayg` setting from `vibe-agent.json` (§5, §3.12). `false` refuses a turn before it
   * is sent while the last reading of the account says the allowance is spent; absent follows
   * the account, which is what Mistral does anyway.
   */
  readonly allowPayg?: boolean
  /** The `paidUsageWarning` setting (§5): `false` silences both paid-use notices; refusals are unaffected. */
  readonly paidUsageWarning?: boolean
  /** A test seam in the same way as `cancelSettleMs`: absent is `ACCOUNT_READ_MS`. */
  readonly accountReadMs?: number
  /**
   * The Mistral API price list, for the sessions whose runtime reports no charge of its own
   * (§3.6). Absent prices nothing, so a session's spend stays unmeasured rather than being
   * invented from a rate this plugin was not given.
   */
  readonly prices?: Prices
  /**
   * Called whenever a session's spend moves (§3.6), with the new total in USD. A surface shows the
   * figure from this; nothing is reported when a reading measured nothing.
   */
  readonly onCost?: (sessionID: string, usd: number) => void
  /** Bounded wait for `session/cancel` to settle its prompt (§3.5). */
  readonly cancelSettleMs?: number
  /**
   * Whether this runtime can serve `/compact` with a summary. False only when the
   * `--version` probe could not be parsed: the floor was already enforced for a parsed
   * version, and an unparsed one is answered with the deterministic fallback.
   */
  readonly compaction?: boolean
  /**
   * How long a session may have nothing to do before its child is retired (§3.1), in
   * milliseconds as the setting resolved to; absent or `0` never retires. What counts as
   * nothing to do is `idle`, and it is read again when the clock fires, so a session that
   * picked up work in the meantime keeps its child.
   */
  readonly idleTimeoutMs?: number
  /**
   * The host tools to bridge into Vibe (ARCHITECTURE §4.6). Absent means off: no
   * bridge, no park, no hooks. An empty array means automatic — whatever the host
   * passes — and a non-empty array is an allowlist.
   *
   * Note this is the *opposite* of the `hostTools` plugin option, where `[]` is the off
   * switch: the plugin never forwards that value, it resolves it to absent before this
   * layer, so an empty array here can only mean automatic.
   */
  readonly hostTools?: readonly string[]
  /** How the private bridge is run; required when `hostTools` is set. */
  readonly bridge?: BridgeOptions
  /**
   * Why there is no bridge (its `hostTools` option is off, or no JavaScript
   * runtime runs the script). Absent while the bridge is expected: a session that never gets
   * a hello refuses on that instead.
   */
  readonly bridgeUnavailable?: string
  /**
   * Windows containment (ARCHITECTURE §3.5): absent and `"job"` own the child with
   * a Job Object, where a child that cannot be contained is refused; `"taskkill"`
   * is the explicit job-less opt-in. POSIX ignores it either way.
   */
  readonly containment?: "job" | "taskkill"
  /**
   * Where a session asks for OpenCode's form surface (ARCHITECTURE §4.7). The
   * source answers with a bridge when this activation proved it is the same
   * process as the local OpenCode service, so `elicitation.form` is advertised
   * and the native `ask_user_question` is enabled; with no bridge, `question`
   * stays on the host-tool bridge. It is asked per session, because a host whose
   * service went away (or came back) must not keep a dead surface for the life of
   * the activation.
   */
  readonly forms?: FormSource
  /** How long a question may wait for the user; defaults to thirty minutes. */
  readonly elicitationTimeoutMs?: number
  /**
   * How long a bridged call waits for OpenCode's own result before Vibe is told the call is
   * still running there (§4.6). A test seam in the same way as `cancelSettleMs`.
   */
  readonly backgroundAfterMs?: number
  /**
   * How long a step keeps its stream open for the host's first event about a call it
   * carries, before closing it at the call (§4.6). A test seam like `cancelSettleMs`.
   */
  readonly toolEventWaitMs?: number
  /** `PARALLEL_GRACE_MS`, as a test seam like `cancelSettleMs`. */
  readonly parallelGraceMs?: number
  /** `SHELL_FOREGROUND_MS`, as a test seam like `cancelSettleMs`. */
  readonly shellForegroundMs?: number
  /**
   * How long a turn waits for the bridge's hello once a session opens (§4.6);
   * absent uses `BRIDGE_HELLO_GRACE_MS`. A test seam in the same way as `cancelSettleMs`.
   */
  readonly bridgeHelloGraceMs?: number
  /**
   * The host's `ctx.session.synthetic`: the one channel a backgrounded call's result reaches
   * Vibe through, as an inbox item that wakes the session (§3.9, §4.6).
   */
  readonly synthetic?: SyntheticSurface
}

/** The host's `ctx.session.synthetic`, as far as this registry reads it. */
export type SyntheticSurface = (message: SyntheticMessage) => Promise<void>

/** One `synthetic` inbox message (§3.9): the text, and what it reports. */
export interface SyntheticMessage {
  readonly sessionID: string
  readonly text: string
  readonly description: string
  readonly metadata: Record<string, string>
  /** Whether the host wakes the session for it; `false` leaves it for the user's next prompt. */
  readonly resume: boolean
}

/** How long `session/cancel` gets before the tree is retired. */
const CANCEL_SETTLE_MS = 5_000

/**
 * How long a bridged call waits for OpenCode's own result before Vibe is told the call is
 * still running there (§4.6). Vibe abandons a bridged MCP call 60.08 s after it starts and
 * injection takes up to ~1.9 s, so 45 s keeps a 15 s margin.
 */
const BACKGROUND_AFTER_MS = 45_000

/**
 * The longest a `shell` call of its own stays in the foreground (§4.6): OpenCode then moves the
 * command to its background, which settles the call and lets the step end. Under
 * `BACKGROUND_AFTER_MS`, so the move comes before the plugin's own answer.
 */
const SHELL_FOREGROUND_MS = 40_000

/**
 * How long a `parallel` reply waits, after the first result, for the calls that finish just
 * behind it, so they come back together (§4.6).
 */
const PARALLEL_GRACE_MS = 1_000

/**
 * How many returned completions keep their hash. A hash stays after its item has been left out
 * once, because OpenCode can send the same request again; the oldest are far past any such repeat.
 */
const HEARD_LIMIT = 256

/** How long an open stream waits for the host's first event about a call it carries (§4.6). */
const TOOL_EVENT_WAIT_MS = 5_000

/** What a declined call answers Vibe (§4.6): D5's literal, on the MCP result and in the wake. */
const REJECTED = "rejected by the user. Do not call it again; carry on without it, or ask the user what to do."

/**
 * How long a turn waits for the bridge's hello once a session is open (§4.6).
 * The hello is not ordered against `session/new`'s answer: Vibe can answer that request
 * before its background MCP discovery spawns the bridge, so the wait covers the loaded
 * host's process spawn and pipe connect. The bridge's own `HOLD_MS` in `src/bridge.mjs`
 * bounds only `tools/list`, never when the hello is sent.
 */
const BRIDGE_HELLO_GRACE_MS = 10_000

/**
 * How long a `/compact` that already answered waits for the completed update carrying its
 * summary. The update is ordered before the reply, so this only covers a notification
 * delivered a moment later; it is not a deadline for the compaction itself.
 */
const COMPACT_UPDATE_GRACE_MS = 250

/** The title Vibe gives the call while it compacts. The id it carries is what a later update is matched by. */
const COMPACT_START_TITLE = "Compacting conversation history..."

/**
 * The block a completed `/compact` update carries its summary in
 * (`vibe/acp/utils.py:285-296`): `[{ type: "content", content: { type: "text", text } }]`.
 * Decoded rather than probed, because the content is wire data from another process.
 */
const COMPACT_CONTENT = Schema.Struct({
  content: Schema.optional(
    Schema.Struct({
      text: Schema.optional(Schema.String),
    }),
  ),
})

/**
 * The metadata a synthetic background notification carries (`shell/result.ts:85`,
 * `session/subagent-completion.ts:92`, `codemode/job.ts:19`, `tool/plugin/image-generate.ts:211-219`,
 * `tool/plugin/video-generate.ts:168` in the v2.4.2 checkout): the source of the work, and the id
 * it is reported under. Decoded rather than probed, because the item is wire data from another
 * process; excess properties are stripped, and the real items carry several.
 */
const BACKGROUND_METADATA = Schema.Struct({
  source: Schema.String,
  /**
   * The parked bridged call a `vibe-agent` item reports (§4.6): that source names no job,
   * child or shell, because the work it reports is a call of this session's own turn.
   */
  callID: Schema.optional(Schema.String),
  jobID: Schema.optional(Schema.String),
  childID: Schema.optional(Schema.String),
  shellID: Schema.optional(Schema.String),
  /** How a shell command ended. */
  state: Schema.optional(Schema.String),
})

/**
 * What asking Vibe to compact its session produced (§3.3). `summary` is the only answer
 * that may become OpenCode's checkpoint; every other reason is answered with the
 * deterministic fallback, and the reason is worded for the operator where it matters.
 */
export interface CompactAttempt {
  readonly summary?: string
  readonly reason?: "no-session" | "busy" | "missing-summary" | "failed" | "interrupted" | "held"
  /** A bounded description of a failure, for the line the plugin writes. */
  readonly detail?: string
}

/** How long a fork event waits for the parent turn it raced to finish settling. */
const FORK_SETTLE_MS = 5_000

/** How long a fork child's first turn waits for the durable `session.forked` event. */
const FORK_NOTICE_GRACE_MS = 2_000
/** A question is human-paced; thirty minutes is a bound, not a deadline. */
const DEFAULT_ELICITATION_TIMEOUT_MS = 30 * 60_000

/**
 * The waits before each resend of a prompt a stale turn refused (§3.1). Cancelling that
 * turn is a notification, so its teardown answers the first resends with the same
 * refusal; the waits outlast a teardown that only needs a moment, and the five of them
 * are the whole budget this recovery gets: 7.75 s.
 */
const ORPHAN_BACKOFF_MS: readonly number[] = [250, 500, 1_000, 2_000, 4_000]

/**
 * The updates Vibe emits only after it has taken a prompt (§3.1). Anything absent
 * here is bookkeeping it sends on its own schedule — `usage_update` also follows a
 * cancel, a stats flush and a session load, `available_commands_update` follows
 * `session/new`, `config_option_update` follows a profile switch, and
 * `session_info_update` a title change — so none of them says the prompt arrived.
 */
const ACCEPTANCE = new Set([
  "user_message_chunk",
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
])

/**
 * The updates that describe a turn rather than the session (§3.1): what a prompt accepted
 * makes Vibe stream, and the counters it reports for it. `session/update` also carries
 * session-level bookkeeping — a pushed selector, a title, the command list — which belongs
 * to no turn and is read even while one is being recovered from.
 */
const TURN_UPDATES = new Set([...ACCEPTANCE, "usage_update"])

/**
 * What storage keeps for one OpenCode session (§3.1): the Vibe session id and
 * `seen` — the number of user messages already delivered and the hash of exactly
 * those. No user text is stored.
 */
export interface Seen {
  readonly count: number
  readonly hash: string
}

/**
 * One ACP `session/update` as the wire delivered it: a bag this plugin reads by name, decoded
 * field by field where a value is used. Named once so its readers describe the same thing.
 */
type Notification = Record<string, unknown> & { sessionUpdate?: string }

/**
 * One session row as storage holds it (§3.1). Every writer builds it through `rowOf`,
 * so the four of them agree on the field order and on the rule that a count storage
 * never took is absent rather than zero.
 */
interface SessionRow {
  vibeSessionId: string
  seen?: Seen
  messages?: number
  /**
   * The assistant message ids from other providers already in this Vibe session's seed
   * (§3.4). A new one means the visible history gained an answer or tool round Vibe
   * never received, so the session must be seeded again.
   */
  foreign?: string[]
  /**
   * The Vibe journal this row describes, entry by entry (§3.4): the id the last replay
   * named it by, and how many OpenCode user messages it carries. Ids and counts only,
   * never message text.
   */
  journal?: JournalCover[]
  wakes?: string[]
  /** Hashes of command completions a `parallel` reply already gave Vibe (§4.6). */
  heard?: string[]
  pending?: string[]
  /**
   * What this Vibe session has spent, in USD (§3.6), and the cumulative meter reading that
   * produced it. Cumulative for the Vibe session, added up from the meter the runtime reports or,
   * when it reports none, from Vibe's own counters at the host's API price. Absent means nothing
   * has measured this session — not that it was free.
   *
   * The reading travels with the total because the two are not the same number: after a restart
   * the reopened session reports its meter again, and turning that into a delta needs the reading
   * this plugin last saw, not what it has charged.
   */
  cost?: { readonly usd: number; readonly reading: number }
  /** The request in flight, until a replay proves its delivery and the row settles. */
  inflight?: Seen & { wakes?: string[]; messages?: number; sentHash?: string; after?: string }
}

/** One ACP call announced in the stream; the permission request carries only its id. */
interface Call extends AnnouncedCall {
  /** An ask has used it; a second ask for the same call can never be mapped. */
  consumed: boolean
  /** A terminal update settled it; a second one is ignored. */
  settled: boolean
  /**
   * A bridged host tool: its announcement and result are not streamed, because
   * the parked call is injected as its own host tool-call and its result
   * travels through the continuation request, not the stream (§4.6).
   */
  bridged: boolean
}

/** What pauses a turn's silence clock: an unanswered call, a permission, a question or the stale-turn backoff (§3.1). */
type QuietHold = Park | { readonly kind: "permission" | "question" | "backoff" }

/** One call's announcement, as the permission relay sees it. */
interface Live {
  readonly sessionID: string
  readonly agent: string
  /**
   * The sink the turn's events go to. A parked bridged call ends the first
   * stream with `tool-calls`; the continuation request rebinds this to its own
   * stream, so the rest of the turn (including its real finish) lands there.
   */
  emit: (event: TurnEvent) => void
  readonly fenced: { value: boolean }
  readonly finished: { value: boolean }
  /** Set when the turn starts closing: every later ask is cancelled, never asserted. */
  readonly closing: { value: boolean }
  /**
   * Whether this turn's stream already ended at a parked call and no request has attached to
   * it since (§4.6). Everything it emits while detached goes to its entry's `backlog`, because
   * the host closed the stream it was writing to.
   */
  detached: boolean
  /** The host calls the open stream carries, which the step ends with (§4.6). */
  readonly step: Set<Park>
  /** Every call of this turn, by ACP call id: announced, consumed and settled. */
  readonly calls: Map<string, Call>
  readonly fibers: Set<Fiber.Fiber<void, unknown>>
  /** Set once this turn's prompt was sent; later usage updates are its own. */
  delivered: boolean
  /** Set for a command turn, whose messages never enter Vibe's history. */
  command?: true
  /** Set once this turn gave up an unproven message's session for a seeded one (§3.1). */
  unproven?: true
  /** The count this turn's prompt delivers, which is what an acknowledgement records. */
  seen?: Seen
  /** Set once Vibe showed it took this prompt: evidence, or a successful response. */
  accepted?: boolean
  /** The background list still owed once this prompt is accepted. */
  background?: string
  /** The accepted-message count this prompt leaves behind, when the count is known. */
  messages?: number
  /** The journal coverage this accepted prompt leaves behind, when it is known. */
  covers?: number[]
  /** The marker this turn wrote, kept so an unsettled turn blocks the next one here too. */
  marker?: {
    readonly inflight: Seen & { readonly wakes?: readonly string[]; readonly sentHash?: string; readonly after?: string }
    readonly prior?: Seen
    readonly messages?: number
  }
  /**
   * Where the entry stood before this turn's prompt left: the counts and the notification
   * ids the row had already committed. A request Vibe never admitted is put back here,
   * because the abandoned turn's teardown can otherwise leave the entry counting a message
   * that was never sent (§3.1).
   */
  prior?: { readonly seen?: Seen; readonly messages?: number; readonly covers?: readonly number[]; readonly wakes?: readonly string[] }
  /**
   * Set while this turn waits out a refusal a stale turn has to finish paying for. That
   * turn's own teardown arrives as this session's updates, so until an attempt is admitted
   * none of them is evidence for this turn (§3.1).
   */
  recovering?: boolean
  /** Set by the first notification after the prompt: Vibe took the request. */
  acknowledged?: boolean
  /** The durable write that acknowledgement issued, joined before the turn records. */
  ack?: Promise<void>
  /** What that write stored, so the settle can tell whether its own row says anything new. */
  ackRow?: string
  /** The prompt this turn waits on, so a cancel can be raced against it. */
  pending?: Promise<unknown>
  /** The turn's one join: every terminal path awaits this exact promise. */
  join?: Promise<void>
  /** The turn's one stop: a second fence awaits it instead of returning early. */
  stop?: Promise<void>
  /**
   * The error this turn owes a session even though its fence swallowed it: a native Vibe
   * call that ran. A plain cancel leaves it absent, so a turn the user
   * ended stays silent, and a turn this plugin stopped still says why.
   */
  violation?: Refused
  /**
   * Set when a restart this turn owed threw: the in-memory mapping was already
   * cleared, but the stored row could not be removed. A fenced turn returns quietly,
   * so `turn` reads this to keep the revert mark rather than settle it without a
   * completed restart.
   */
  restartFailed?: true
  /**
   * When the current silence from Vibe began, on the session's clock: the moment this turn's
   * prompt left or the last message arrived, moved while a call or ask pauses it (§3.1). Read
   * through `quiet`.
   */
  quietSince?: number
  /** When the pause currently holding the silence clock began, if any. */
  quietPause?: number
  /** The last moment the silence clock counted from, so a tick after sleep counts for at most two. */
  quietLast?: number
  /** The `reply` limit this turn was armed with, in milliseconds; absent is no limit. */
  quietLimit?: number
  /** Stops the repeating clock that ends a silent reply; cleared on every way the turn ends. */
  quietStop?: () => void
  /** The unanswered calls and asks that pause the silence clock. */
  holds?: Set<QuietHold>
  /** The last cumulative counters seen while this turn's prompt was in flight. */
  usage?: Counts
  /**
   * The `<opencode-system>` block this turn's prompt carried, and the compaction count it was
   * sent at (§3.2). Committed to the entry only when Vibe takes the prompt: a refused, fenced
   * or unproven turn left the session nothing, so its block is sent again rather than assumed —
   * and `resent`, when the block was a re-send, is reported then too, so a turn that never ran
   * logs nothing.
   */
  system?: {
    readonly hash: string
    readonly at: number
    readonly noteOnly: boolean
    readonly resent?: { readonly reason: "changed" | "compacted" | "rewound"; readonly replaces: boolean }
  }
  /** The snapshot immediately before `usage`, so the final call's prompt is a delta. */
  before?: Counts
  /** Vibe's measurement of its newest model call (`usage_update.used`), if any. */
  context?: number
  /**
   * The baseline this turn's counters are measured from, set only when a retirement took
   * the entry's copy away with the child: the turn still reports against it, while the
   * entry starts the next turn from whatever it loads (§3.6).
   */
  baseline?: Counts
  /**
   * Resolves when a cancelled turn abandons its prompt: a retired child may never
   * answer it, so the turn must not wait for a reply that cannot come (§3.5).
   */
  readonly abandoned: Promise<void>
  readonly abandon: () => void
  /** Resolves when the turn has fully ended, after its finish was emitted. */
  readonly done: Promise<void>
  /** The background-notification ids this turn's prompt delivers (§3.9). */
  wakes?: readonly string[]
  /**
   * The inbox ids of the steers this turn recorded because a steer arrived before Vibe
   * had taken it: there was nothing to cancel yet, so the turn cancels on the first
   * evidence that Vibe is running it (§3.5). An id the host cancels leaves the set, and a
   * set that empties is the record gone: the turn fires nothing for a message nobody will
   * send. Present only while it holds something.
   */
  steer?: Set<string>
}

interface Entry {
  readonly sessionID: string
  /** The session directory; the child's cwd and the resource base. */
  cwd: string
  /**
   * `_meta.workspace_trust.status` from this session's latest `session/new` or
   * `session/load` answer (ARCHITECTURE §3.2): only `"trusted"` lets the instruction
   * strip drop `<cwd>/AGENTS.md`, because only then does Vibe read it itself. Absent
   * until an answer carries it, and cleared by an answer that carries none.
   */
  trust?: WorkspaceTrust
  child?: AcpClient
  /**
   * The form surface this entry's child asks through (§4.7). Set once the child
   * handshake advertised `elicitation.form` and clear when the session has none,
   * which is what keeps `question` on the host-tool bridge for exactly that
   * session instead of overriding the operator's `hostTools` list everywhere.
   */
  forms?: FormBridge
  /** The retirement of the child this entry last owned, joined before a respawn. */
  closing?: Promise<void>
  /**
   * The idle clock this session is on (§3.1): armed while it has nothing to do, cleared by
   * anything that gives it work, and cleared again by the retirement it fires. A session
   * that is never armed — no setting, or one that says never — keeps its child for as long
   * as the plugin runs.
   */
  idle?: ReturnType<typeof setTimeout>
  /**
   * Whether the last child this entry owned was ended for being idle, or to follow a row
   * another process moved (§3.1). A `session/load` that fails afterwards is the plugin's own
   * doing rather than the user's, so that turn recovers on a seeded session instead of refusing; every other end of a
   * child clears it, and a load that fails after one of those keeps its refusal.
   */
  idleRetired?: true
  /** The connection Vibe makes this child's calls on (§4.6), known once it has carried one. */
  caller?: BridgeTransport["id"]
  /** That connection closed (§4.6): the child has no tools, so the next turn opens a new one. */
  bridgeLost?: true
  /**
   * A retirement whose tree could not be confirmed gone (§3.5). Nothing new starts
   * beside it: the next turn retries the teardown and refuses while it still cannot
   * be proven.
   */
  unconfirmed?: { readonly client: AcpClient; readonly note: string }
  /** The persistent ACP session, reopened with `session/load` after a restart. */
  vibeSessionId?: string
  /**
   * A lineage restart dropped a session that had received history, and no prompt has said so
   * yet (§3.4). The turn that sends the seed says it, even when an earlier one was stopped
   * before sending. Memory only.
   */
  unannounced?: boolean
  /**
   * What storage holds for this session as far as this process knows: the row it last read or
   * wrote, as `rowKey` renders it. While a write is in flight, and after one that failed, both the
   * old row and the new one are in the set. A stored row outside it was written by another process
   * (§3.1). Absent means this process has never read the row successfully.
   */
  known?: ReadonlySet<string>
  seen?: Seen
  /**
   * The foreign assistant message ids the current Vibe session was seeded with (§3.4).
   * Present only when the history held at least one; an empty set is absent.
   */
  foreign?: string[]
  /** Cumulative counters as of `session/new` or `session/load` (ARCHITECTURE §3.6). */
  baseline?: Counts
  /**
   * What this Vibe session has spent so far (§3.6), added up as the meter arrives and restored
   * from the row. Absent until something measured it: a model with no known price reports no
   * figure rather than a zero that would read as free.
   */
  spend?: Spend
  /** The model whose §5 gate passed on this ACP session. */
  checkedModel?: string
  /**
   * The allowance as the account last reported it (§5): what the gate read before this session's
   * first prompt, and what the read after each turn replaced it with. `allowPayg: false` refuses
   * on it, and the notice a spent allowance earns is decided from it.
   */
  balance?: Balance
  /**
   * Why the session may not be resumed at all (§3.1). Present when a row's
   * in-flight marker cannot be checked against a reopened session's replay, and when
   * the mapping could neither be written nor invalidated: whether that request ran
   * is unknown, so no turn may run on that session again.
   */
  stale?: string
  /**
   * How many user messages this Vibe session has accepted (§3.1): one per accepted
   * prompt — seed or follow-up — except a command prompt, which the runtime answers from
   * its own handler and journals no user message for (`start`). A full replay shows
   * exactly that many. It is what tells two identical messages apart, and it is
   * `undefined` for a row written before the count was kept.
   */
  messages?: number
  /**
   * How many OpenCode user messages each journal entry of the current Vibe
   * session carries, parallel to `replayedIds`. The seed packs every message
   * visible when it opened into one entry; a follow-up packs the messages not
   * delivered yet. Persisted because a seed's coverage cannot be read back from
   * a replay, and it is what makes the branch anchor positional (§3.4).
   */
  covers?: number[]
  /**
   * A row whose in-flight marker outlived its turn, kept instead of refused outright:
   * the reopened session's replay decides whether those messages arrived (§3.1).
   * `prior` is the delivered count the marker was written over, absent for a row that
   * describes a seed, and `messages` the accepted count it started from, absent when
   * the row predates that count.
   */
  unverified?: {
    readonly inflight: Seen & { readonly wakes?: readonly string[]; readonly sentHash?: string; readonly after?: string }
    readonly prior?: Seen
    readonly messages?: number
    /** Every wake id the row claims, committed plus in-flight. */
    readonly wakes?: string[]
  }
  /** The user messages a `session/load` replay carried, in arrival order. */
  replayed?: string[]
  /** Vibe's journal id for each entry of `replayed`, parallel to it. */
  replayedIds?: Array<string | undefined>
  /** The `messageId` `replayed` ends with, so that message's chunks concatenate. */
  replayId?: string
  /**
   * Vibe's id for the last message this session holds, `""` for none; absent when unknown.
   * A marker records it, and a replay that still ends there never took the message.
   */
  tail?: string
  /** Set while a `session/load` replay is arriving, so its updates are dropped. */
  loading: boolean
  /** The config options in force: present while the session is open in this child. */
  options?: ReadonlyArray<ConfigOption>
  /**
   * What this child's session wrote itself, so a matching value can be trusted as
   * ownership rather than inheritance (§3.2). `thinking` belongs to `model`: a level
   * written for one model says nothing about the next.
   */
  pinned?: { readonly model: string; readonly thinking?: string }
  /**
   * The background-notification ids already delivered to Vibe, persisted in the
   * session row (§3.9). A request carrying one of them again is refused rather
   * than replayed — never keyed on child session, state or text, only on the id.
   */
  wakes?: string[]
  /** Hashes of command completions a `parallel` reply already gave Vibe (§4.6). */
  heard?: string[]
  /**
   * What OpenCode's last compaction covered (§3.4), recorded by the hook that answered it:
   * the delivered count the host summarized, and the user messages it swallowed before Vibe
   * received them. Memory only — a checkpoint this process cannot place restarts the session
   * exactly as it always did — and the messages leave with the turn that delivers them.
   */
  checkpoint?: {
    readonly seen: Seen
    readonly users: ReadonlyArray<{ readonly text: string; readonly images: ReadonlyArray<ImageBlock> }>
    /** The pending notification ids the compaction request held (§3.9). */
    readonly wakes: ReadonlyArray<string>
  }
  /**
   * The checkpoint this session's Vibe session was last compacted for (§3.3): Vibe is asked
   * once per checkpoint, so a turn that re-sends the same one does not compact it again.
   */
  mirrored?: string
  /**
   * The checkpoint whose mirror reached the `compact` limit in this process (§3.3). The
   * mirror is not tried again for it: every message that opens with it would wait out the
   * limit. Memory only; Vibe's history stays uncompacted until a later checkpoint.
   */
  mirrorTimedOut?: string
  /**
   * The in-flight `/compact` whose updates the registry is reading (§3.3). Present only
   * while a compaction hook is waiting; its updates never enter a turn's stream.
   */
  compact?: CompactCapture
  /**
   * The delivered lineage a `/compact` already covered (§3.3). A checkpoint whose recorded
   * `seen` is this one is the checkpoint that compaction answered, so the next turn does not
   * send `/compact` a second time. Memory only, like the checkpoint it names.
   */
  compactedSeen?: Seen
  /**
   * The text and coverage of the `/compact` that answered this checkpoint (§3.3). While
   * the checkpoint has not been consumed by a turn, a later request reuses it instead of
   * compacting a Vibe session whose history is already compacted.
   */
  compacted?: { readonly summary: string; readonly keys: ReadonlyArray<string>; readonly covered: number }
  /**
   * The hash of the `<opencode-system>` block this Vibe session last received (§3.2), taken over
   * the merged form every later request is rendered and compared in: the seed renders one block
   * per system message, a re-send merges them into one. OpenCode applies the agent role and
   * instructions on every request, so a turn whose block hashes differently sends it again; the
   * hash is kept, never the text. Memory only: a restart sends one block at most, and claims
   * nothing about replacing what it cannot prove the session holds.
   */
  system?: string
  /**
   * Whether `system` is the note-only block a seed or a re-send carried. A note-only block
   * never replaces one that carried OpenCode's instructions, so a bare request leaves this,
   * `system` and `systemSentAt` alone (§3.2).
   */
  systemNoteOnly?: boolean
  /**
   * The Vibe session may hold a full block that `system` does not describe, because it was
   * reopened from storage or a fork, or a rewind dropped what was tracked. While set, a
   * note-only block never claims to replace one (§3.2).
   */
  systemUntracked?: "reopened" | "rewound"
  /**
   * How many times Vibe was seen to compact this session (§3.3): the hook's `/compact`, the
   * mirror's, and Vibe's own checkpoint each count. A block sent before one may be gone with
   * the context, which is what `systemSentAt` tells apart from a block sent after it.
   */
  compactions?: number
  /**
   * OpenCode's background list this Vibe session has not been sent yet: a command opened the
   * prompt after the checkpoint (§3.4). Memory only.
   */
  background?: string
  /** The `compactions` count at which `system` was sent to the session. */
  systemSentAt?: number
  /**
   * The compaction checkpoints already counted (§3.3), by the `toolCallId` Vibe announced one
   * with: the start and the completion share that id, so a completion delivered twice counts
   * once. A `session/load` replay carries the row as a single `tool_call` with its end status
   * (`vibe/acp/session_updates.py:142-158`), which is never counted. Memory only, and that
   * costs nothing: after a restart the block a compaction may have dropped is sent again
   * anyway, because this entry's `system` is gone with it (§3.2).
   */
  compactedCheckpoints?: Set<string>
  /**
   * The dropped pictures this session has already named, keyed by file and reason. A later
   * turn that re-sends the same history finds them here and says nothing again (§3.2).
   */
  warnedImages?: Set<string>
  /**
   * A detached turn's output after its stream ended (§4.6), kept until a request attaches and
   * replays it. Memory only: a reload loses it, which is what `dispose` warns about.
   */
  backlog?: TurnEvent[]
  /**
   * What a turn failed with after its own stream had ended (§4.6). The request that continues
   * the turn throws it once; without this the failure would reach nobody.
   */
  failed?: unknown
  /**
   * The texts of the notices this plugin itself enqueued to wake a session (§4.6). A request
   * that carries nothing but them is not sent to Vibe: it exists to hand the detached turn
   * the stream, and the call, it was waiting for.
   */
  carriers?: string[]
  live?: Live
}

/**
 * One request message's identity, for telling the checkpoint Vibe compacted from a later one.
 * Only the role and the lines the message renders to are hashed: `content` also carries
 * metadata a host may rewrite between requests (provider options, part ids), and a key that
 * moved with it would read the same message as a new one and compact the session twice.
 */
function messageKey(message: CompactMessage): string {
  return createHash("sha1").update(JSON.stringify([message.role, textOf(message.content)])).digest("hex")
}

/** Whether a request still opens with the messages a summary covered. */
function coversPrefix(keys: ReadonlyArray<string>, messages: ReadonlyArray<CompactMessage>): boolean {
  const width = Math.min(keys.length, messages.length)
  for (let index = 0; index < width; index += 1) {
    const message = messages[index]
    const key = keys[index]
    if (message === undefined || key === undefined || messageKey(message) !== key) return false
  }
  return true
}

/** One `/compact` call the registry reads, correlated by the id Vibe announced it with. */
interface CompactCapture {
  /** The id from `compact_start_update`; an update from another call is not this one. */
  callId?: string
  /** The text of the completed update, once it arrives. */
  summary?: string
  /** Why the runtime settled the call without a summary, when it did. */
  failure?: string
  /** Resolves when the completed or failed update arrives. */
  readonly settled: Promise<void>
  readonly settle: () => void
}

/**
 * One child started before any session asked for it (ARCHITECTURE §3.1), so a session's
 * first turn does not pay the runtime's cold start. It is contained the moment it
 * starts, like every other child, and it never opens a Vibe session: it waits for the
 * entry that adopts it, and `dispose` ends it with the rest of this owner's trees.
 *
 * The callbacks `warm` binds read `target` rather than the registry, because the spare is
 * cleared the moment it is adopted: an update, a retry notice or a permission that
 * arrived before adoption has no session to belong to and is dropped, and every one that
 * arrives afterwards reaches exactly the entry that adopted it.
 */
interface Spare {
  readonly client: AcpClient
  /** The directory it was warmed for; a session elsewhere never adopts it. */
  readonly cwd: string
  /** The handshake, awaited by the adopter instead of a second process being started. */
  readonly ready: Promise<void>
  /** Conversations that requested a worker newer than this spare (§3.1). */
  readonly reconnecting: Set<string>
  /**
   * The clock this spare sits on while it waits (§3.1), cleared the moment the slot stops being
   * a spare's — adopted, displaced, exited or disposed. An idle spare is one process per
   * activated location, and nothing would ever end it without this.
   */
  idle?: ReturnType<typeof setTimeout>
  target?: Entry
  /** The form surface its handshake advertises, handed to the entry that adopts it. */
  forms?: FormBridge
}

/**
 * One bridged `tools/call`, parked until OpenCode's own execution of the
 * native tool answers it (ARCHITECTURE §4.6). Bound to the served session and
 * the transport that carried it; keyed `(sessionID, rpcId)` in the registry.
 */
interface Park {
  readonly key: string
  readonly sessionID: string
  readonly rpcId: string
  /** The id of the injected host tool-call in the provider stream. */
  readonly toolCallId: string
  /** The native tool name, e.g. `subagent`. */
  readonly tool: string
  readonly input: unknown
  readonly transport: BridgeTransport
  /**
   * `waiting` is a park whose host call has not been emitted yet, because a native call this
   * step announced is still running, or because the turn's stream already ended at an earlier
   * park and no request has attached since. It becomes `injected` when one does.
   *
   * `background` is the bound passing with the call still running in OpenCode (§4.6): Vibe was
   * told the result will arrive as a message, and it does, as a wake keyed by `toolCallId`.
   */
  /**
   * `answered` is a call Vibe already has its result for, from the host's
   * own tool event, kept so the continuation that repeats the result is recognised.
   */
  state: "waiting" | "injected" | "background" | "answered" | "resolved" | "failed"
  failure?: string
  /** The host's wait for a first tool event, after which the stream is closed at the call. */
  ack?: ReturnType<typeof setTimeout>
  /** An outcome the host published that only the continuation can carry whole. */
  outcome?: Outcome
  /** The user declined another call of this step, which is what stops this one. */
  swept?: boolean
  /** The bound's clock, while this park has one. Always cleared on the way out. */
  timer?: ReturnType<typeof setTimeout>
  /** The request OpenCode published for this call (`permission.asked`'s own id). */
  askID?: string
  /** Whether that request is still unanswered: the call has not started. */
  asking?: boolean
  /** Set on a call of a `parallel` list. */
  member?: Member
  /** A `shell` call whose command OpenCode can run on without it: `background` is in the host's schema. */
  detachable?: boolean
  /** Its input was changed here so that the command goes to the background: a start is not its result. */
  converted?: boolean
  /** The background command this call started: OpenCode reports its end. */
  shellID?: string
  /** Background commands that ended while this call had not yet said which one it started. */
  ended?: Set<string>
  /** Whether the user declined that request, which is what makes a failure a decline. */
  declined?: boolean
}

/** One content part of a host tool event: text, or a file as a URI. */
export interface EventPart {
  readonly type?: string
  readonly text?: string
  readonly uri?: string
  readonly mime?: string
}

interface Slot {
  readonly status: "completed" | "error" | "running" | "waiting for approval"
  readonly content: BridgeContent
  /** The command completion this slot carries, which OpenCode must then not deliver to Vibe again. */
  readonly completion?: Completion
}

/** The inbox item OpenCode admits when a background command ends. */
interface Completion {
  readonly inboxID: string
  readonly text: string
  readonly state: string | undefined
}

/** One `parallel` request: its calls in input order, and what each has answered so far. */
interface Batch {
  readonly key: string
  readonly sessionID: string
  readonly parks: Park[]
  readonly slots: Array<Slot | undefined>
  readonly reply: (content: BridgeContent) => void
  /** Started by the first result; `expired` once it has run out. */
  grace?: ReturnType<typeof setTimeout>
  expired?: boolean
}

/** A park's place in its list. */
interface Member {
  readonly batch: Batch
  readonly index: number
}

/** What one of the host's tool events says became of a call. */
interface Outcome {
  readonly content?: ReadonlyArray<EventPart>
  readonly metadata?: unknown
  /** The failure the host published; absent means the call succeeded. */
  readonly error?: { readonly type?: string; readonly message?: string }
}

/** A tool event's content as text, one string per part; what is not text is named, never dropped silently. */
function eventTexts(content: Outcome["content"]): string[] {
  return (content ?? []).map((part) => (part.type === "text" ? (part.text ?? "") : `[${part.type ?? "content"} omitted]`))
}

/** The image block a base64 payload becomes, when Vibe's own decoder would take it. */
function imageBlock(mimeType: string, data: string): BridgeBlock | undefined {
  if (!ACP_IMAGE_TYPES.has(mimeType) || !canonicalBase64(data) || decodedBytes(data) > MAX_IMAGE_BYTES) return undefined
  return { type: "image", data, mimeType }
}

const DATA_URI = /^data:[^,]*;base64,/

/** A tool event's content as MCP blocks: an image the event carries inline stays an image. */
function eventBlocks(content: Outcome["content"]): BridgeBlock[] {
  return (content ?? []).map((part) => {
    const head = part.type === "file" ? DATA_URI.exec(part.uri ?? "")?.[0] : undefined
    const image = head === undefined ? undefined : imageBlock(part.mime ?? "", part.uri!.slice(head.length))
    if (image !== undefined) return image
    if (part.type !== "file") return { type: "text", text: eventTexts([part])[0]! }
    return { type: "text", text: `[attachment: ${attachmentLabel({ type: "file", mediaType: part.mime })}]` }
  })
}

/**
 * The calls one `parallel` request lists, or why the whole list is refused. Every entry is judged
 * before any of them runs (§4.6).
 */
function listedCalls(
  input: BridgeCall["input"],
  advertised: ReadonlySet<string>,
): ReadonlyArray<{ readonly tool: string; readonly input: BridgeCall["input"] }> | string {
  const calls = isRecord(input) && Array.isArray(input.calls) ? input.calls : []
  if (calls.length === 0) return "`parallel` needs a non-empty `calls` array"
  const listed: Array<{ tool: string; input: BridgeCall["input"] }> = []
  for (const [index, entry] of calls.entries()) {
    const name = `call ${index + 1}`
    if (!isRecord(entry) || !isString(entry.tool)) return `${name} is not a \`{ tool, input }\` object`
    // The name as a program writes it is the same tool.
    const tool = entry.tool.replace(PREFIXED, "")
    if (Object.keys(entry).some((key) => key !== "tool" && key !== "input")) {
      return `${name} has arguments beside \`input\`: put every argument of \`${tool}\` inside \`input\``
    }
    if (entry.input !== undefined && !isRecord(entry.input)) return `${name} has an \`input\` that is not an object`
    if (tool === PARALLEL_TOOL.name) return `${name} is \`parallel\` itself: list its calls in this list instead`
    if (!advertised.has(tool)) {
      return `${name} names ${JSON.stringify(tool)}, which is not a tool here. Use one of: ${[...advertised].filter((other) => other !== PARALLEL_TOOL.name).join(", ")}`
    }
    listed.push({ tool, input: entry.input ?? {} })
  }
  return listed
}

/** A tool name written with the bridge's prefix. */
const PREFIXED = new RegExp(`^(?:tools\\.)?${BRIDGE_PREFIX}[._]`)

/** Whether a success event holds exactly what the continuation would: text, and nothing else. */
function textOnly(outcome: Outcome): boolean {
  return (
    outcome.error === undefined &&
    outcome.content !== undefined &&
    outcome.content.length > 0 &&
    outcome.content.every((part) => part.type === "text")
  )
}

/** MCP's own tool-name rule: what Vibe can announce back to the model. */
const MCP_TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/

/** Whether a request message carries media, whose lineage key includes a fingerprint. */
function hasMedia(content: RequestContent): boolean {
  if (!Array.isArray(content)) return false
  const parts: ReadonlyArray<{ readonly type?: string }> = content
  return parts.some((part) => part.type === "file" || part.type === "media")
}

/** A string value, decoded rather than probed. */
const isString: (value: unknown) => value is string = Schema.is(Schema.String)

/** A number, decoded rather than probed. */
const isNumber = Schema.is(Schema.Number)

/** A JSON object: not `null`, not an array. */
const isRecord = Schema.is(Schema.Record(Schema.String, Schema.Unknown))

/** Whether a host-supplied schema is the object schema MCP can publish. */
function objectSchema(schema: unknown): boolean {
  return isRecord(schema) && schema.type === "object"
}

/** A command's start as OpenCode reports it, when it went to the background. */
const decodeRunningShell = Schema.decodeUnknownOption(
  Schema.Struct({ status: Schema.Literal("running"), shellID: Schema.String }),
)

/** The mark the host's `shell` puts on a command a user stop ended: a failure, not `aborted`. */
const decodeInterrupted = Schema.decodeUnknownOption(Schema.Struct({ interrupted: Schema.Literal(true) }))

/** Whether the host ended this call because the user stopped it (§4.6). */
function stoppedByUser(outcome: Outcome): boolean {
  if (outcome.error === undefined) return false
  return outcome.error.type === "aborted" || Option.isSome(decodeInterrupted(outcome.metadata))
}

/** What Vibe is told about a call the host has not finished (§4.6). */
function unfinished(park: Park): string {
  const next = "Do the work that does not need it; if there is none, end your turn."
  if (park.shellID !== undefined) {
    return (
      `Still running in the background (shell ${park.shellID}). Do not run it again. Its result arrives later as a ` +
      `message with id="${park.shellID}". ${next}`
    )
  }
  if (park.member !== undefined && park.detachable === true) {
    const state = park.asking === true ? "is waiting for the user's approval and has not run yet" : "is still starting"
    return `\`${park.tool}\` ${state}. Do not call it again. Its result arrives later as a message. ${next}`
  }
  // A `shell` command may move to the background, and then reports under OpenCode's own shell id.
  const id = park.detachable === true ? "" : ` with id="${park.toolCallId}"`
  return (
    `\`${park.tool}\` is still running, or waiting for the user's approval. Do not call it again. Its result arrives ` +
    `later as a message${id}. ${next}`
  )
}

/** The one restart a message or a branch operation may spend after a step timed out (§3.1). */
interface Restarts {
  /** The timeout that spent it; set means the next timeout fails instead of restarting. */
  first?: StepTimeout
}

/** What a replay shows of a marked message (§3.1). */
type Verdict = "delivered" | "unsent" | "unknown"

/** What one turn sends: the seed of a new session, or the inputs not yet delivered. */
interface Plan {
  readonly seedSession: boolean
  readonly restart: boolean
  /**
   * A seed this turn sends for an undo or fork that reached its limit twice or whose saved
   * session matched neither side (§3.4). The old row stays until the new session opens,
   * and the prompt that leaves carries the one warning saying the session was rebuilt.
   */
  readonly rebuild?: boolean
  /**
   * The seed of a new session, rendered when it is sent: the instruction strip depends on
   * a trust status only the `session/new` answer carries (§3.2), so it cannot be decided
   * before the session is open.
   */
  readonly seed: () => string
  /** The foreign turns this prompt renders before the new user input, when it catches up. */
  readonly catchUp: CatchUp | undefined
  /** The catch-up an unproven message's prompt renders, once the replay shows it never arrived. */
  readonly resend?: CatchUp | undefined
  /** The foreign assistant ids the seed carries, recorded once Vibe accepts it. */
  readonly foreign: ReadonlyArray<string>
  /**
   * The foreign assistant ids a seed of this request would carry, whether or not this turn
   * ends up seeding. A reopen that fails after an idle retirement falls back to that seed
   * inside the turn that has to start it (§3.1), and the history it renders is the one
   * OpenCode still shows, so the ids it carries are read here.
   */
  readonly seedForeign: ReadonlyArray<string>
  /** Every user message of this request, which becomes the new `seen`. */
  readonly all: ReadonlyArray<string>
  /** The images those messages carry, parallel to `all`. */
  readonly images: ReadonlyArray<ReadonlyArray<ImageBlock>>
  /**
   * The lineage key of each of those messages, parallel to `all`. What `seen` counts
   * and hashes: the text render is what the model reads, but two images of one media
   * type render alike, so the key carries their fingerprints too (§3.4).
   */
  readonly keys: ReadonlyArray<string>
  /**
   * Whether this request opens with OpenCode's own compaction checkpoint, whose coverage the
   * plugin recorded. Everything after it is what Vibe has not been given, whatever the
   * delivered count says, because the checkpoint stands for the messages before it (§3.4).
   */
  readonly checkpoint: boolean
  /** Whether this turn compacts the Vibe session to mirror that checkpoint first (§3.3). */
  readonly mirror: boolean
  /**
   * The user messages that checkpoint swallowed before Vibe received them, delivered ahead of
   * what the request shows after it. Held in memory only, from the hook that answered the
   * compaction, so a session this process cannot place restarts instead of guessing.
   */
  readonly behind: ReadonlyArray<{ readonly text: string; readonly images: ReadonlyArray<ImageBlock> }>
}

/**
 * Why an OpenCode session is refused for good (§3.1): a request reached Vibe and
 * whether it ran was never recorded, so no prompt may be sent on that session
 * again. The same sentence answers a restart and the process that hit the failure,
 * because the outcome does not depend on which host asks.
 */
const CANNOT_RESUME =
  "vibe-agent: this OpenCode session cannot be resumed. Its previous request reached Vibe, but the " +
  "plugin was not able to record that the request was accepted, so whether it ran is unknown. Nothing " +
  "was sent again: start a new OpenCode session and send the message there rather than replaying a " +
  "prompt that may already have taken effect."

/**
 * The hash an in-flight marker records of what it dispatched (§3.1). The text itself never
 * enters the row: a marker is proof that a request left, not a copy of it.
 */
function textHash(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

function hash(keys: ReadonlyArray<string>): string {
  return createHash("sha256").update(JSON.stringify(keys)).digest("hex")
}

function seenOf(keys: ReadonlyArray<string>): Seen {
  return { count: keys.length, hash: hash(keys) }
}

/** One JSON value, as a stored row carries it. */
type Json = typeof Schema.Json.Type

/**
 * One stored row as a comparable string, keys sorted: a host may hand a row back with its keys in
 * another order, and that is the same row (§3.1). No row and an empty answer read the same.
 */
function rowKey<Stored>(value: Stored): string {
  return JSON.stringify(value ?? null, (_, inner: Json) =>
    inner instanceof Object && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([left], [right]) => (left < right ? -1 : 1)))
      : inner,
  )
}

function isSeen(value: unknown): value is Seen {
  if (!value || typeof value !== "object") return false
  const seen = value as Record<string, unknown>
  return (
    typeof seen.count === "number" && Number.isInteger(seen.count) && seen.count >= 0 && typeof seen.hash === "string"
  )
}

/** Whether a stored value is an accepted-message count. */
function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
}

/**
 * A session's spend as storage holds it (§3.6): a total and the meter reading it was counted
 * from, both finite and non-negative. A row from a build that wrote one number does not decode,
 * and that session starts unmeasured rather than being charged twice for what it already ran.
 */
const STORED_SPEND = Schema.Struct({
  usd: Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  reading: Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
})

/**
 * The lineage rule of §3.4 as data: the request extends what was delivered when the
 * first `seen.count` user-message keys hash to `seen.hash` and at least that many are
 * present. Anything else — an edit, a revert, a fork, a provider switch, a host
 * compaction, or the same text carrying a different image — is a restart.
 */
function extendsDelivered(seen: Seen | undefined, keys: ReadonlyArray<string>): boolean {
  if (seen === undefined) return false
  if (keys.length < seen.count) return false
  return hash(keys.slice(0, seen.count)) === seen.hash
}

/** Whether two counts describe the same delivered prefix, hash included. */
function sameSeen(left: Seen | undefined, right: Seen | undefined): boolean {
  return left !== undefined && right !== undefined && left.count === right.count && left.hash === right.hash
}

/** Where a branch cuts: before a message, through it, or removing it in place. */
type BranchEdge = "before" | "through" | "rewind"

/**
 * Whether an edge cuts at this journal entry, by position rather than by text.
 *
 * `covers[i]` is how many OpenCode user messages journal entry i carries: a seed packs
 * every message visible when it opened, a follow-up packs the messages not delivered
 * yet, and a host that stores a notice before each user message makes every prompt carry
 * two. `through` keeps the entry the boundary falls in, `before` the last entry that
 * ends before it, and `rewind` the entry that contains it, which is the one it removes.
 * The last entry that answers true is the cut, so a boundary inside a packed entry cuts
 * at that entry's own edge and the messages between the cut and the boundary are
 * delivered again by the next prompt (§3.4).
 */
const EDGE_CUTS: Readonly<Record<BranchEdge, (start: number, end: number, index: number) => boolean>> = {
  before: (_start, end, index) => end <= index,
  through: (_start, end, index) => end <= index + 1,
  rewind: (start, end, index) => start <= index && index < end,
}

/**
 * The journal entry a branch edge cuts at. An edge that no entry reaches — a fork before
 * the first prompt, or a rewind of a message no prompt has carried yet — answers
 * undefined, and the lineage seed stays the fallback (§3.4).
 */
function journalEntryAt(covers: ReadonlyArray<number>, index: number, edge: BranchEdge): number | undefined {
  const cuts = EDGE_CUTS[edge]
  let start = 0
  let at: number | undefined
  for (let entry = 0; entry < covers.length; entry += 1) {
    const end = start + covers[entry]!
    if (cuts(start, end, index)) at = entry
    start = end
  }
  return at
}

/**
 * The user-message position a boundary names, or undefined when the snapshot this session
 * last showed never held that id (§3.4).
 *
 * A user message names itself. A boundary that names an answer sits at the prompt edge
 * before it: `through` keeps the turn that answer ended, and `before`/`rewind` keep
 * everything the host showed before it, which is the same edge — no message between the
 * cut and the boundary is dropped. A trailing answer leaves `rewind` no entry to remove,
 * so the caller's own fallback runs instead.
 */
function contextIndex(snapshot: ContextSnapshot, id: string, edge: BranchEdge): number | undefined {
  const place = snapshot.places.get(id)
  if (place === undefined) return undefined
  if (place.user) return place.before
  return edge === "through" ? place.before - 1 : place.before
}

/** A count that can only be one prompt's coverage: a whole number above zero. */
const COVERED = Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0)))

/** One journal entry as storage holds it: an id a replay named, and what it covers. */
const JOURNAL_ENTRY = Schema.Struct({ id: Schema.optional(Schema.String), covers: COVERED })

/**
 * Whether a stored value is a journal list: one `{ id?, covers }` per Vibe entry, each a
 * whole positive count (§3.4).
 */
const isJournal: (value: unknown) => value is ReadonlyArray<JournalCover> = Schema.is(Schema.Array(JOURNAL_ENTRY))

/**
 * The journal as the row keeps it: the counts the positional anchor walks, paired
 * with the ids the last replay named each entry by. A replay supplies those ids
 * again on the next branch, and an entry accepted since the last one has its count
 * alone until a replay names it (§3.4).
 */
function journalOf(covers: ReadonlyArray<number>, ids: ReadonlyArray<string | undefined> | undefined): JournalCover[] {
  // A replay that does not describe this journal names nothing: its ids are parallel to
  // the entries it carried, so only an equal-length list can label these counts.
  const named = ids !== undefined && ids.length === covers.length ? ids : undefined
  return covers.map((width, entry) => {
    const id = named?.[entry]
    return id === undefined ? { covers: width } : { id, covers: width }
  })
}

/** Whether this prompt is a fork child's first request, which OpenCode marks with a notice. */
function hasForkNotice(prompt: LanguageModelV3Prompt): boolean {
  for (const message of prompt) {
    const content = message.content
    if (!Array.isArray(content)) {
      if (content.includes("<fork-notice>")) return true
      continue
    }
    for (const part of content) {
      if (part.type === "text" && part.text?.includes("<fork-notice>")) return true
    }
  }
  return false
}

/** Whether `message` is an answer another provider wrote, which this session never saw. */
function isForeignAnswer(message: HistoryMessage): boolean {
  return (
    message.type === "assistant" &&
    message.model?.providerID !== PROVIDER_ID &&
    renderBranchHistory([message]).length > 0
  )
}

/** Whether `message` is an answer this Vibe session wrote itself. */
function isOwnAnswer(message: HistoryMessage): boolean {
  return message.type === "assistant" && message.model?.providerID === PROVIDER_ID
}

/**
 * The assistant message ids another provider produced (§3.4), in history order. An
 * assistant message carries its producing model, so this is the only signal that tells a
 * Vibe-written answer from one Vibe has never seen — the user-message lineage cannot: a
 * provider switch that adds an answer and a tool round leaves that sequence unchanged.
 *
 * An answer with nothing to read — a reasoning part alone — is not history to deliver:
 * counting it would re-seed a session on every turn over a turn Vibe could never take.
 */
function foreignOf(messages: Iterable<HistoryMessage>): string[] {
  const ids: string[] = []
  for (const message of messages) {
    if (isForeignAnswer(message)) ids.push(message.id)
  }
  return ids
}

/** Whether every foreign assistant in `current` was part of what the Vibe session delivered. */
function seededForeign(stored: ReadonlyArray<string> | undefined, current: ReadonlyArray<string>): boolean {
  if (current.length === 0) return true
  if (stored === undefined) return false
  const known = new Set(stored)
  return current.every((id) => known.has(id))
}

/**
 * The foreign assistant ids a branch leaves inside the prefix it keeps (§3.4).
 *
 * A cut removes whole Vibe journal entries, and an entry that packed another provider's
 * answer into its catch-up takes that answer out of the journal with it. The message is
 * still in OpenCode's history, so the next prompt has to render it again; an id counted as
 * delivered would drop it from Vibe's context instead. `anchor` is the first OpenCode
 * message the cut left out: an answer stored before it is still in the journal, and one at
 * or after it went with the removed entry, or was never carried. No anchor means the cut
 * left nothing out, so every id the session holds is still delivered. An anchor the history
 * does not place at all — a stale read — keeps nothing, because an answer that may be gone
 * is worse to lose than to render twice.
 */
function foreignWithin(
  stored: ReadonlyArray<string> | undefined,
  history: ReadonlyArray<HistoryMessage>,
  anchor: string | undefined,
): string[] {
  const ids = stored ?? []
  if (ids.length === 0) return []
  if (anchor === undefined) return [...ids]
  const at = history.findIndex((message) => message.id === anchor)
  if (at < 0) return []
  const inside = new Set(history.slice(0, at).map((message) => message.id))
  return ids.filter((id) => inside.has(id))
}

/** The turns another provider produced for this session, rendered for a catch-up prompt. */
interface CatchUp {
  readonly text: string
  readonly foreign: string[]
  /** How many of the request's user messages the catch-up carried, in history order. */
  readonly users: number
}

/** The user messages of a history, rendered as the request prompt renders them. */
function renderedUsersOf(history: ReadonlyArray<HistoryMessage>): Array<string | undefined> {
  const users: Array<string | undefined> = []
  for (const message of history) {
    if (storedUser(message)) users.push(renderUser(message))
  }
  return users
}

/** Whether a history's rendered users are a prefix of the request's; `strict` also asks that it is short. */
function usersPrefix(rendered: ReadonlyArray<string | undefined>, users: ReadonlyArray<string>, strict: boolean) {
  if (rendered.length === 0 || rendered.length > users.length) return false
  if (strict && rendered.length === users.length) return false
  return rendered.every((text, index) => text === users[index])
}

/** The index of the `delivered`-th user message of a history, or `-1`. */
function deliveredUserAt(history: ReadonlyArray<HistoryMessage>, delivered: number): number {
  let users = 0
  for (let index = 0; index < history.length; index += 1) {
    if (!storedUser(history[index]!)) continue
    users += 1
    if (users === delivered) return index
  }
  return -1
}

/**
 * The history this Vibe session did not receive: everything after the last user message
 * it delivered, rendered for one catch-up prompt (§3.4). The request's own new message is
 * left out — it is the prompt's tail — and the caller records only the ids this returns.
 *
 * The visible users are what the boundary is proven against: every user message of the
 * history must render as the request renders it, in order. Anything else — an edit, a
 * revert, a fork, a compaction that dropped messages, a history the context no longer
 * reaches back to — answers undefined, and the caller falls back to the seed §3.4 already
 * describes instead of inventing a boundary.
 */
function catchUpOf(
  history: ReadonlyArray<HistoryMessage>,
  delivered: number,
  visibleUsers: ReadonlyArray<string>,
): CatchUp | undefined {
  if (delivered <= 0 || visibleUsers.length === 0) return undefined
  const rendered = renderedUsersOf(history)
  // The request may carry messages the host's context has not stored yet, never the
  // other way round: a history that reaches further is one this prompt cannot carry.
  if (!usersPrefix(rendered, visibleUsers, false)) return undefined
  const lastDelivered = deliveredUserAt(history, delivered)
  if (lastDelivered < 0) return undefined
  // A reply Vibe wrote itself is already in its session; the delta starts at the first
  // turn it did not write.
  let start = lastDelivered + 1
  while (start < history.length && isOwnAnswer(history[start]!)) start += 1
  // The request's new message is the prompt's tail: the delta ends before it. A history
  // that has not stored it yet already ends before it.
  const trailing =
    rendered.length === visibleUsers.length && history[history.length - 1] !== undefined &&
    storedUser(history[history.length - 1]!)
      ? 1
      : 0
  const segment = history.slice(start, history.length - trailing)
  const foreign = foreignOf(segment)
  if (foreign.length === 0) return undefined
  const text = renderBranchHistory(segment)
  if (text.length === 0) return undefined
  return { text, foreign, users: rendered.length - trailing }
}

/**
 * The foreign assistant ids a seed carried (§3.4). A seed renders the whole request
 * prompt: an answer the prompt places before its last user message is in it, and one
 * stored after that message is not, so it stays undelivered and travels as the next turn's
 * catch-up.
 *
 * The history places that message only once the host has stored it. A history that lags
 * the request — the prompt carries user messages after every one it holds, the message
 * being sent at least — leaves nothing after that edge, so every answer in it was rendered;
 * cutting at the history's own last user message would record none of them and the next
 * turn would send the same answers again. A history that ends on a stored user message
 * places that edge itself, so both cuts are the same one.
 *
 * When the host's request messages carry their stored ids, only the ids this plugin can
 * see in both are recorded — a message the request no longer renders was never delivered,
 * whatever the context still lists.
 */
function seedCarried(
  history: ReadonlyArray<HistoryMessage>,
  promptUsers: ReadonlyArray<string>,
  promptIds: ReadonlySet<string>,
): string[] {
  const tail = history[history.length - 1]
  const lags = tail !== undefined && !storedUser(tail) && usersPrefix(renderedUsersOf(history), promptUsers, true)
  const last = lags ? history.length - 1 : lastUserAt(history)
  if (last < 0) return []
  const carried = foreignOf(history.slice(0, last + 1))
  return promptIds.size === 0 ? carried : carried.filter((id) => promptIds.has(id))
}

/**
 * What one turn sends: the seed of a new session, the user messages Vibe has not received,
 * or a catch-up prompt with those messages after it (§3.4).
 */
function promptText(plan: Plan, carried: ReadonlyArray<string>): string {
  if (plan.seedSession) return plan.seed()
  const sent = followUp(carried)
  if (plan.catchUp === undefined) return sent
  return sent.length === 0 ? plan.catchUp.text : `${plan.catchUp.text}\n\n${sent}`
}

/** The index of the last user message of a history, or `-1`. */
function lastUserAt(history: ReadonlyArray<HistoryMessage>): number {
  for (let index = history.length - 1; index >= 0; index -= 1) {
    if (storedUser(history[index]!)) return index
  }
  return -1
}

/** Why a request was refused before it could act; every one is a fail-closed path. */
export class Refused extends Error {
  constructor(message: string) {
    super(message)
    this.name = "Refused"
  }
}

/**
 * Why a reopen that failed is replaced by a seed (§3.1): this plugin ended the child, the journal
 * can never replay, or another process has the session open.
 */
type ReopenCause = "idle" | "poison" | "held"

/** A `session/load` refusal: Vibe's sanitised reason, and the cause when the refusal itself names one (§3.1). */
class ReopenRefused extends Refused {
  readonly reason: string
  readonly cause: ReopenCause | undefined
  constructor(message: string, reason: string, cause?: ReopenCause) {
    super(message)
    this.reason = reason
    this.cause = cause
  }
}

/** The one refusal of a turn the fence already stopped. */
function cancelled(): Refused {
  return new Refused("vibe-agent: the request was cancelled")
}

/**
 * The log line a refusal earns: its own sentence without the `vibe-agent:` marker it opens
 * with. That marker is in the sentence because the same text is the stream error, where the
 * plugin has to name itself; a line is `Notifier`'s to compose, so passing the sentence
 * through unchanged logs the marker twice (§3.11).
 */
function refusedLine(message: string): NoticeOptions {
  return { line: message.replace(/^vibe-agent: /, "") }
}

/** The one plan kind whose budget view is a usage figure (§5). */
const SUBSCRIPTION_PLAN = "chat"
/** The plan kind that is billed per turn at API rates, which is what the warning is about (§5). */
const API_PLAN = "api"

/**
 * What one `account/read` answer says about the allowance (§5): the share of the subscription
 * allowance spent, the day that period resets, and whether usage past it is billed to the
 * top-up. `vibe/app_server/models.py:127-130` is the view Vibe serialises as `budget`, and a
 * field the answer does not carry stays absent rather than being guessed.
 */
interface Balance {
  /** `budget.usagePercentage`: percent of the allowance spent. Fractional, and past 100 on top-up. */
  usage?: number
  /** `budget.resetAt` as `YYYY-MM-DD`: the day the allowance period resets. */
  reset?: string
  /** `budget.paygEnabled`: whether usage past the allowance is billed to the top-up. */
  payg?: boolean
  /** The plan kind of a `ready` account that is not on a subscription, which has no allowance here. */
  otherPlan?: string
}

/**
 * The `budget` view decoded at the wire boundary, which is where §5 reads it. Each field is
 * decoded on its own in `readingOf`, so one of another type does not cost the others.
 */
const BUDGET_VIEW = Schema.Struct({
  usagePercentage: Schema.optional(Schema.Json),
  resetAt: Schema.optional(Schema.Json),
  paygEnabled: Schema.optional(Schema.Json),
})

type BudgetView = typeof BUDGET_VIEW.Type

/** The reading one budget view states: a number, an ISO timestamp and a literal boolean (§5). */
function readingOf(view: BudgetView): Balance {
  const balance: Balance = {}
  const usage = Option.getOrUndefined(Schema.decodeUnknownOption(Schema.Number)(view.usagePercentage))
  if (usage !== undefined && Number.isFinite(usage)) balance.usage = usage
  const reset = Option.getOrUndefined(Schema.decodeUnknownOption(Schema.String)(view.resetAt))
  // An ISO 8601 timestamp's calendar day is the part a user is told; anything else is no date.
  if (reset !== undefined && /^\d{4}-\d{2}-\d{2}/.test(reset)) balance.reset = reset.slice(0, 10)
  const payg = Option.getOrUndefined(Schema.decodeUnknownOption(Schema.Boolean)(view.paygEnabled))
  if (payg !== undefined) balance.payg = payg
  return balance
}

/**
 * Whether a reading's allowance period has already reset (§5): `resetAt`'s calendar day is
 * past. Both sides are `YYYY-MM-DD` strings compared as strings, in UTC, so no locale or
 * timezone enters the decision.
 */
function resetPassed(balance: Balance | undefined): boolean {
  const reset = balance?.reset
  return reset !== undefined && reset < new Date().toISOString().slice(0, 10)
}

/**
 * Vibe's usage-limit sentence (`vibe/acp/exceptions.py:124-137`). Its code (`-31001`) is shared
 * with the plain rate limit, whose sentence is `Rate limit exceeded …`, and the client keeps the
 * code while dropping the error's data — so the sentence is what tells the two apart.
 */
const OUT_OF_ALLOWANCE = /out of vibe allowance/i

/**
 * What one `account/read` answer says about the allowance, as data (§5). Nothing is refused here:
 * Vibe runs the turn or raises its own error. Only a `ready` chat account's budget view is a
 * usage figure. Vibe answers `budget: null` to an organisation member without the permission to
 * read usage, to a plan with no budget and to a billing read that failed; any other status
 * (`vibe/app_server/_account.py:402-421`) states nothing.
 */
export function balanceOf(account: Record<string, unknown>): Balance {
  if (account.status !== "ready") return {}
  const plan = account.plan
  const kind = plan && typeof plan === "object" ? (plan as Record<string, unknown>).kind : undefined
  if (typeof kind !== "string") return {}
  if (kind !== SUBSCRIPTION_PLAN) return { otherPlan: kind }
  // A view that is absent, or no object, reads as one that states nothing.
  return readingOf(Option.getOrElse(Schema.decodeUnknownOption(BUDGET_VIEW)(account.budget), () => ({})))
}

/** The one notice a spent allowance earns with the top-up on, once per period (§5). */
const SPENT_NOTICE = "Your Vibe allowance is used up; turns are now paid from your top-up credit."

/**
 * What `allowPayg: false` refuses with (§5): the reading, the setting that decided it, and the
 * day the allowance comes back. An account that names no reset day loses that clause rather
 * than being given an invented one.
 */
function paygOff(reset: string | undefined): string {
  return (
    "vibe-agent: your Vibe allowance is used up and pay-as-you-go is off in vibe-agent.json. " +
    (reset === undefined ? "Remove that setting." : `Remove that setting, or wait for the reset on ${reset}.`)
  )
}

/**
 * What `allowPayg: false` refuses with when no reading carries a usage figure (§5): the limit
 * cannot be applied to a figure Vibe does not report.
 */
const PAYG_OFF_UNREADABLE =
  "vibe-agent: Vibe reports no usage for this account or model, so the `allowPayg: false` limit in vibe-agent.json " +
  "cannot be applied. The read may have failed, so try sending the message again. If your sign-in was rejected, run " +
  "`vibe --setup`. If your organisation hides usage, or the model is not on Mistral, turns run only without that setting."

/** What `allowPayg: false` refuses with on an API plan (§5), which has no allowance to stop at. */
const PAYG_OFF_API =
  "vibe-agent: Vibe is using a Mistral API plan, which has no allowance to measure and bills every turn, so " +
  "`allowPayg: false` in vibe-agent.json refuses it. Remove that setting to run the turn."

/** The one warning a paid API plan earns per plugin generation (§5). */
const API_NOTICE =
  "Vibe is using a Mistral API plan, so turns may be billed at API rates, not to a Vibe subscription. " +
  'Set "paidUsageWarning": false in vibe-agent.json to turn this warning off.'

/**
 * How long one account read may take. Vibe bounds its own network calls at a few seconds, but not
 * the reads around them, so a reply that never comes is given up on rather than holding a turn.
 * The read after a turn holds that turn's stream open, which is why this is short.
 */
const ACCOUNT_READ_MS = 10_000

/**
 * What Vibe's usage-limit error is translated into (§5): the error says the allowance is out
 * and not what changes it. The dashboard switch and the reset day are the two things a user can
 * act on, and the raw sentence names neither.
 */
function outOfAllowance(reset: string | undefined): string {
  return (
    "vibe-agent: the Vibe allowance on this account is used up, so Vibe refused the turn. Turn " +
    "pay-as-you-go on for Vibe in the Mistral dashboard at admin.mistral.ai to bill the next one to your " +
    "top-up credit" +
    (reset === undefined ? "." : `, or wait for the reset on ${reset}.`)
  )
}

export class Sessions {
  private readonly entries = new Map<string, Entry>()
  private readonly queues = new Map<string, Promise<void>>()
  private readonly pending = new Set<Promise<void>>()
  /**
   * Allowance periods whose crossing was already noticed (§5). One notice per period, not one
   * per turn, and one per plugin generation when the account names no reset day — a reload
   * notices the current period once more, which is the only reading a fresh process can have.
   */
  private readonly spentPeriods = new Set<string>()
  /** Whether the API plan warning was raised (§5): once per plugin generation. */
  private apiNoticed = false
  /** Sessions that were deleted: nothing may spawn for them again. */
  private readonly closed = new Set<string>()
  /**
   * What this instance's children are registered under. Disposal stops the trees
   * of this owner only, so a second instance — or model discovery — keeps its own.
   */
  private readonly owner = Symbol("vibe-agent.sessions")
  /**
   * The private host-tool bridge, only when `hostTools` is non-empty. It lives
   * here, on the generation's own registry, never module-global, so a reload
   * never inherits another generation's parks or pipe (ARCHITECTURE §4.6, §3.8).
   * Cleared when the listener cannot bind: a bridge it cannot have is a disabled
   * capability, and no session may declare a server nothing is listening on.
   */
  private bridge?: Bridge
  /**
   * Sessions whose bridge has said hello (§4.6): the pipe is bound and the tool list handed
   * over. Kept while the child lives: Vibe closes the connection it discovered the tools on and
   * opens another at its first call, and a hello is not waited for twice.
   */
  private readonly hellos = new Set<string>()
  /** The one turn of a session waiting on that hello, so it stops waiting when it arrives. */
  private readonly helloWaiters = new Map<string, () => void>()
  /** Parked bridged calls, keyed `sessionID|rpcId`. */
  private readonly parks = new Map<string, Park>()
  /** `parallel` requests not yet answered, keyed `sessionID|rpcId`. */
  private readonly batches = new Map<string, Batch>()
  /** Command completions seen before the call that started them said which command it was. */
  private readonly completions = new Map<string, Map<string, Completion>>()
  private parkSeq = 0
  /**
   * Forms this activation is waiting on, keyed `sessionID|formID` (§4.7). They
   * are cancelled when the session or the plugin goes away, so a closed turn
   * never leaves a dead question in the OpenCode dock. Each one names the bridge
   * it was created on, because the surface a session asks through is settled per
   * child rather than for the whole activation.
   */
  private readonly elicitations = new Map<
    string,
    { readonly sessionID: string; readonly formID: string; readonly forms: FormBridge }
  >()
  /**
   * Plans published so far, so no two `todowrite` ids repeat within one plugin
   * instance (§3.6). It lives on `Sessions`, not on the turn, for the same reason
   * `parkSeq` does: the panel outlives the turn that last wrote it.
   */
  private planSeq = 0
  /**
   * This instance's half of a plan id. `planSeq` starts at 1 again after a reload, and a
   * reload goes on serving the same OpenCode session, so the counter alone would hand the
   * host an id it has already seen. Six hex characters keep that out of reach; the id is
   * only ever an identifier the panel settles.
   */
  private readonly planTag = randomBytes(3).toString("hex")
  /**
   * Background-notification ids seen on the bus but not yet delivered, per
   * OpenCode session (§3.9). The `context` hook intersects this with a
   * request's message ids; the turn that delivers them commits and removes them.
   */
  private readonly pendingWakes = new Map<string, Set<string>>()
  /**
   * Pending ids whose messages a compaction summarised (§3.9). They stay pending, and
   * publishable, and no longer keep an idle child.
   */
  private readonly summarised = new Set<string>()
  /**
   * The message ids of the request the host is building, per OpenCode session (§3.5).
   * The `context` hook writes it before the turn exists, and a steer whose inbox id is
   * in it is that turn's own message, never a reason to cancel.
   */
  private readonly serving = new Map<string, readonly string[]>()
  /** The tools the host offered each session, as the last request carried them. */
  private readonly tools = new Map<string, readonly BridgeTool[]>()
  /**
   * OpenCode's own messages per session, as its `context` hook last showed
   * them. This is the only place an OpenCode message id exists: the provider
   * request carries text, not ids, so a fork/revert event is matched here.
   */
  private readonly contexts = new Map<string, ContextSnapshot>()
  /**
   * Native forks that completed before the child session's first request. The
   * child maps to the forked Vibe session on that request; a plugin restart in
   * between falls back to the ordinary lineage seed because this map is memory.
   */
  private readonly pendingForks = new Map<
    string,
    {
      readonly vibeSessionId: string
      readonly seen: Seen
      readonly covers?: readonly number[]
      readonly messages?: number
      /** The parent's foreign assistant ids the forked prefix carries (§3.4). */
      readonly foreign?: readonly string[]
      readonly cwd: string
    }
  >()
  /** A fork still resolving when its child's first request arrives. */
  private readonly forking = new Map<string, Promise<void>>()
  /**
   * Sessions owed the one warning a rebuilt session earns (§3.4): an undo or fork whose
   * retry timed out or whose saved replay matched neither side. Written on the prompt that
   * sends the seed, so a failed start sends no warning early.
   */
  private readonly rebuilt = new Set<string>()
  /**
   * OpenCode reverted this session and the next request must not be treated as
   * an extension of what Vibe already holds. The event is recorded here before
   * any journal read, so a prompt that arrives while the native attempt is
   * running still sees it; the flag is cleared only when the rewrite or the
   * seeded fallback succeeded. Each revert leaves its own mark, so work that
   * started before a later one cannot clear it.
   */
  private readonly revertPending = new Map<string, symbol>()
  /**
   * Sessions whose revert was left to the fallback seed rather than a native cut:
   * one committed before any session was open, one queued behind a parked bridged
   * call, or a rewind that could not be applied.
   * No later undo may cut by position against the journal it left, and the next
   * turn seeds the visible history; that seed settles this with the mark.
   */
  private readonly revertFallback = new Set<string>()
  /** The undo target each session's drain is applying now, and whether the host cleared it. */
  private readonly applying = new Map<string, { readonly to: string; cleared: boolean }>()
  /**
   * The revert the host staged but has not committed, with the context that was
   * visible when it staged. The desktop stages a rewind and commits it in the
   * same send that follows; the commit event can arrive after the new truncated
   * context has replaced the old one, so the boundary and its context are kept
   * here until a prompt or the commit event consumes them.
   */
  private readonly stagedReverts = new Map<string, RevertTarget>()
  /**
   * The boundary of the staged revert a prompt consumed, so that revert's own commit
   * is recognised when it arrives. A newly staged or cleared revert forgets it.
   */
  private readonly consumedReverts = new Map<string, string>()
  /**
   * Committed reverts nothing has applied yet, oldest first. A later one appends
   * behind the earlier ones; whoever reaches the session queue first drains them
   * in order — the work a revert queued, or a prompt queued ahead of that work,
   * before it plans.
   */
  private readonly rewindTargets = new Map<string, RevertTarget[]>()
  /** Sessions whose passed tools already carried no `subagent`, so it is said once. */
  private readonly noDelegation = new Set<string>()
  /** Host tools already reported as not advertisable, keyed `sessionID|name`. */
  private readonly skipped = new Set<string>()
  /**
   * The title Vibe last reported for each OpenCode session (§3.3), from a live
   * `session_info_update` or the replay a `session/load` carries. Kept beside the
   * entry because a title can arrive before the entry has a turn, and it is what
   * the title hook prefers over its own first-message fallback.
   */
  private readonly titles = new Map<string, string>()
  /**
   * The title the title hook last answered with, per OpenCode session. OpenCode
   * publishes a hook's `result` only after the hook returns, so the session may
   * carry this title, or none at all, while a Vibe title is being adopted (§3.3).
   */
  private readonly claimed = new Map<string, string>()
  /**
   * The last Vibe title the host confirmed it applied. A Vibe title may replace only
   * a title this plugin is known to have written; once the user renames the session,
   * the host carries neither of these and later Vibe titles stay cached only.
   */
  private readonly adopted = new Map<string, string>()
  /**
   * The skill this activation registered on the host's registry, if it did (§4.6). Only
   * the seed's bridge note reads it: the note names the skill, so it may name it only
   * when `skill` can serve it.
   */
  private skill?: string
  private disposed = false
  /** The one pre-started child this instance holds, until a session adopts it (§3.1). */
  private spare?: Spare
  /**
   * The spare whose tree is still being closed. The instance holds one idle child at a time, so
   * the replacement waits for the tree it displaced rather than standing beside it (§3.1).
   */
  private displaced?: Promise<void>
  /**
   * The directory of the last child this instance actually spawned, if any. The pre-start belongs
   * where the sessions are, so a later ask warms this place instead of the one it names: the
   * plugin asks at activation, and a catalogue refresh can defer that ask until after a first
   * turn has spawned somewhere else (§3.1).
   */
  private spawned?: string
  /**
   * Whether this instance was asked for a pre-started child at all. The plugin asks once, at
   * activation and only while its `prestart` option is on, so an instance nobody asked never
   * starts a spare on any path — a session's own spawn included (§3.1).
   */
  private spareWanted = false
  private readonly options: SessionOptions
  private readonly clock: Clock
  constructor(options: SessionOptions) {
    this.options = options
    this.clock = options.clock ?? HOST_CLOCK
    if (options.hostTools !== undefined) {
      if (!options.bridge) throw new Error("vibe-agent: `hostTools` is set but no bridge runtime was provided")
      this.bridge = new Bridge(options.bridge, {
        onHello: (sessionID, transport) => this.onBridgeHello(sessionID, transport),
        onCall: (sessionID, call, transport) => this.onBridgeCall(sessionID, call, transport),
        onCancel: (sessionID, rpcId) => this.onBridgeCancel(sessionID, rpcId),
        onClose: (transport) => this.onBridgeClose(transport),
      })
    }
  }

  /** The last title Vibe reported for this OpenCode session (§3.3). */
  title(sessionID: string): string | undefined {
    return this.titles.get(sessionID)
  }

  /** Records a title this plugin wrote to the OpenCode session (§3.3). */
  claim(sessionID: string, title: string): void {
    this.claimed.set(sessionID, title)
  }

  private note(event: string, data?: Record<string, unknown>): void {
    this.options.note?.(event, data)
  }

  /**
   * Binds the bridge listener. One that cannot bind is a disabled capability, not a
   * failed activation (ARCHITECTURE §2.4): the reason comes back for the caller to log,
   * the bridge is closed, and nothing declares its server again.
   */
  async ready(): Promise<string | undefined> {
    const bridge = this.bridge
    if (bridge === undefined) return undefined
    try {
      await bridge.start()
      return undefined
    } catch (error) {
      this.bridge = undefined
      await bridge.stop()
      return (
        `the private host bridge could not listen on ${bridge.path} ` +
        `(${error instanceof Error ? error.message : String(error)}), so host tools are off for this activation`
      )
    }
  }

  /**
   * Records the skill this activation registered, so the next seed's bridge note can name
   * it (§4.6). Called between activation and the first turn; a session that starts before
   * it still gets the note, naming the bridge and no skill.
   */
  skillRegistered(id: string): void {
    this.skill = id
  }

  /**
   * Asks Vibe to compact its own session, for OpenCode's compaction hook (§3.3).
   *
   * It runs on the session's own queue, like a turn, and only while that session is idle:
   * a compaction hook that arrives during a live turn is a background summary, and waiting
   * for that turn would deadlock the step whose hook asks. A child that was retired is
   * reopened through the normal `session/load` path and then compacted; a session with no
   * Vibe session at all has nothing to compact.
   *
   * The summary is read from the completed `tool_call_update` whose id matches the start
   * update, never from the text of the summary itself. A runtime that settles the call
   * without one is `missing-summary`; a failed call is `failed`; neither is reported as an
   * empty summary. An aborted hook sends `session/cancel` and answers `interrupted`, so the
   * caller stores the deterministic fallback instead of waiting on a compaction nobody
   * reads. The signal ends an abandoned hook early; otherwise the `compact` limit bounds the
   * `/compact` itself (§3.1).
   */
  async compact(
    sessionID: string,
    messages: ReadonlyArray<CompactMessage>,
    signal?: AbortSignal,
  ): Promise<CompactAttempt> {
    if (this.disposed || this.closed.has(sessionID)) return { reason: "no-session" }
    const entry = this.entries.get(sessionID)
    if (entry === undefined || entry.vibeSessionId === undefined) return { reason: "no-session" }
    // A runtime whose version did not parse is served like an older one for this hook
    // only: its `/compact` detail may be the length alone, which is not a summary. The
    // deterministic fallback is the answer; the rest of the session is untouched.
    if (this.options.compaction === false) return { reason: "held" }
    if (entry.loading) return { reason: "busy" }
    // A queued turn would be delivered before this compaction if it were enqueued first;
    // the checkpoint this hook is answering describes the history before it, so the two
    // must not be reordered. No wait: the caller answers with the deterministic fallback.
    // This is also why a held summary is not served during a live turn: the request that
    // triggered it carries newer messages than the summary covered, and the fallback keeps
    // them while the cached text would drop them.
    if (entry.live !== undefined || this.queues.has(sessionID)) return { reason: "busy" }
    // An undo still owed means Vibe's session, and any summary held from it, may carry the
    // undone messages. Nothing is queued here, so a committed undo has been drained (§3.4). A
    // staged one counts too: the host commits it before compacting, and that event can still
    // be on its way when the hook runs.
    if (this.revertPending.has(sessionID) || this.stagedReverts.has(sessionID)) return { reason: "held" }
    let outcome: CompactAttempt = { reason: "busy" }
    await this.serialised(sessionID, async () => {
      // Another process may have moved the session: neither a held summary nor a `/compact`
      // may describe the state this one left behind (§3.1).
      await this.restore(entry)
      // OpenCode asks again when it replaces or discards a held background summary. While the
      // request is still the checkpoint Vibe compacted, that text serves it; once a turn has
      // delivered newer history, the request is a new checkpoint and Vibe is asked again.
      const held = this.heldCompaction(entry, messages)
      if (held !== undefined) outcome = held
      else if (signal?.aborted) outcome = { reason: "interrupted" }
      else outcome = await this.compactIn(entry, messages, signal)
    })
    return outcome
  }

  /** The queue body of one `/compact`; see `compact` for what it may answer. */
  private async compactIn(
    entry: Entry,
    messages: ReadonlyArray<CompactMessage>,
    signal?: AbortSignal,
  ): Promise<CompactAttempt> {
    this.stopIdle(entry)
    if (this.disposed || this.closed.has(entry.sessionID)) return { reason: "no-session" }
    const sessionId = entry.vibeSessionId
    if (sessionId === undefined) return { reason: "no-session" }
    if (entry.live !== undefined || entry.loading) return { reason: "busy" }
    // A compaction is not a turn, so it has no `Live` of its own: its interrupt path is the
    // signal below. A retired child is opened the way a branch operation opens one — spawn,
    // then `session/load` the Vibe session this entry already names.
    let client = entry.child
    if (client === undefined || entry.options === undefined) {
      try {
        client ??= await this.ensureClient(entry)
        await this.open(client, entry)
      } catch (error) {
        if (signal?.aborted) return { reason: "interrupted" }
        this.note("session.compact.failed", { sessionID: entry.sessionID, reason: sanitize(error, 300) })
        return { reason: "failed", detail: sanitize(error, 300) }
      }
    }
    if (signal?.aborted) return { reason: "interrupted" }
    const capture = compactionCapture()
    entry.compact = capture
    let abortSettled = () => {}
    const aborted = new Promise<void>((resolve) => {
      abortSettled = resolve
    })
    let cancelled = false
    const cancel = () => {
      if (cancelled) return
      cancelled = true
      void client.cancel(sessionId)
      abortSettled()
    }
    signal?.addEventListener("abort", cancel, { once: true })
    if (signal?.aborted) cancel()
    const prompt = client.compact(sessionId, content(COMPACT_COMMAND))
    try {
      try {
        const first = await Promise.race([
          prompt.then((answer) => ({ settled: true as const, answer })),
          aborted.then(() => ({ settled: false as const })),
        ])
        if (!first.settled) {
          // The host is gone: the cancelled prompt must settle before this queue body ends.
          // Returning a summary that already arrived would release the queue while the
          // `/compact` still runs, so a turn queued behind it can meet the orphan-refusal
          // backoff and its trailing updates are read by no capture. A child that ignores
          // the cancel is retired at the containment bound, which is containment alone; the
          // summary that already arrived is still used.
          let timedOut = false
          void prompt.then(
            () => undefined,
            (error) => {
              timedOut = error instanceof StepTimeout
            },
          )
          const answered = await settles(prompt, this.options.cancelSettleMs ?? CANCEL_SETTLE_MS)
          if (!answered) await this.retire(entry, "immediate")
          const captured = this.compactedSummary(entry, capture, messages)
          if (captured !== undefined) return captured
          // A limit or a retirement means the `/compact` may still have finished on disk; a
          // cancellation Vibe answered in time left the session as it was (§3.2).
          if (!answered || timedOut) this.forgetSystem(entry, "reopened")
          return { reason: "interrupted" }
        }
      } catch (error) {
        // A summary that arrived before the failure is still what Vibe wrote; use it,
        // even when the hook was interrupted after the summary reached the capture.
        const captured = this.compactedSummary(entry, capture, messages)
        if (captured !== undefined) return captured
        // The timed-out `/compact` may still have finished on disk, so the reloaded session
        // may have lost the block the first prompt carried (§3.2).
        if (error instanceof StepTimeout) this.forgetSystem(entry, "reopened")
        if (signal?.aborted) return { reason: "interrupted" }
        this.note("session.compact.failed", { sessionID: entry.sessionID, reason: sanitize(error, 300) })
        return { reason: "failed", detail: sanitize(error, 300) }
      }
      if (signal?.aborted) {
        const captured = this.compactedSummary(entry, capture, messages)
        if (captured !== undefined) return captured
        return { reason: "interrupted" }
      }
      // The updates are ordered before the reply, so this only covers one delivered a
      // moment later. It is not a deadline for the compaction, which has already ended.
      await Promise.race([capture.settled, after(COMPACT_UPDATE_GRACE_MS)])
      if (capture.failure !== undefined) {
        this.note("session.compact.failed", { sessionID: entry.sessionID, reason: sanitize(capture.failure, 300) })
        return { reason: "failed", detail: capture.failure }
      }
      const captured = this.compactedSummary(entry, capture, messages)
      if (captured !== undefined) return captured
      // The command answered, so Vibe did compact: record it even though the runtime did
      // not disclose the text. The next turn must not compact the session a second time.
      this.markCompacted(entry, capture.callId)
      this.note("session.compact.no-summary", { sessionID: entry.sessionID })
      return { reason: "missing-summary" }
    } finally {
      signal?.removeEventListener("abort", cancel)
      if (entry.compact === capture) entry.compact = undefined
    }
  }

  /** The answer a capture with summary text earns, or undefined when it carried none. */
  private compactedSummary(
    entry: Entry,
    capture: CompactCapture,
    messages: ReadonlyArray<CompactMessage>,
  ): CompactAttempt | undefined {
    const summary = capture.summary?.trim()
    if (summary === undefined || summary.length === 0) return undefined
    this.markCompacted(entry, capture.callId)
    entry.compacted = { summary, keys: messages.map(messageKey), covered: messages.length }
    this.note("session.compacted", { sessionID: entry.sessionID, covered: messages.length })
    return { summary }
  }

  /**
   * The answer a checkpoint Vibe already compacted earns for a later request (§3.3).
   * `compactedSeen` is cleared only when a turn consumes the checkpoint, so while it is
   * set the text serves every request for it: the same summary when the request covers no
   * more, and that summary extended with the newer asks when OpenCode replaced the held one
   * with a longer request. A compaction that settled without text is `held` too: the caller
   * answers from the request rather than asking Vibe to compact a second time.
   */
  private heldCompaction(entry: Entry, messages: ReadonlyArray<CompactMessage>): CompactAttempt | undefined {
    if (entry.compactedSeen === undefined) return undefined
    const held = entry.compacted
    // No text was captured, so the request still owes its own fallback: asking Vibe to
    // compact an already-compacted history would only repeat that answer.
    if (held === undefined) return { reason: "held" }
    // A checkpoint is the delivered history it was built from. Once a turn has delivered
    // more, the request describes a newer checkpoint and a second `/compact` is the one
    // Vibe owes it, not a repeat.
    if (!sameSeen(entry.compactedSeen, entry.seen)) return undefined
    // A shorter request no longer carries the history the summary covered: a revert inside
    // the last turn drops its parts without moving the delivered lineage. The request's own
    // fallback describes what the host shows now; the cached text may describe work that was
    // reverted.
    if (messages.length < held.keys.length) return { reason: "held" }
    // The request must still open with the messages the summary covered. OpenCode replaces
    // a checkpoint's history with the summary itself; extending that text with asks it no
    // longer carries by index would describe a conversation Vibe never had.
    if (!coversPrefix(held.keys, messages)) {
      return entry.checkpoint === undefined ? { reason: "held" } : undefined
    }
    this.note("compaction.reused", {
      sessionID: entry.sessionID,
      covered: held.covered,
      asked: messages.length,
    })
    if (messages.length <= held.covered) return { summary: held.summary }
    return { summary: extendSummary(held.summary, messages.slice(held.covered)) }
  }

  /** Records the delivered lineage a successful `/compact` covered (§3.3). */
  private markCompacted(entry: Entry, checkpointId?: string): void {
    if (entry.seen !== undefined) entry.compactedSeen = entry.seen
    // Vibe compacted, so the context may no longer hold the block the first prompt carried:
    // the next prompt sends it again (§3.2).
    this.vibeCompacted(entry, checkpointId)
  }

  /**
   * Reads one `/compact` update while the hook waits for its summary. The start update is
   * recognised by its title and its id is then the only key a later update is matched by;
   * a progress update from another call, or a terminal update without text, is ignored.
   */
  private captureCompaction(entry: Entry, capture: CompactCapture, update: Notification): void {
    const kind = update.sessionUpdate
    if (kind !== "tool_call" && kind !== "tool_call_update") return
    const id = isString(update.toolCallId) ? update.toolCallId : undefined
    if (id === undefined) return
    if (kind === "tool_call") {
      if (capture.callId === undefined && update.title === COMPACT_START_TITLE) {
        capture.callId = id
        this.note("compaction.update", {
          sessionID: entry.sessionID,
          update: kind,
          toolCallId: id,
          title: sanitize(update.title, 200),
        })
      }
      return
    }
    if (capture.callId === undefined || id !== capture.callId) return
    const status = isString(update.status) ? update.status : undefined
    if (status === "completed") {
      const text = compactionText(update)
      if (text !== undefined) capture.summary = text
      const detail = { sessionID: entry.sessionID, update: kind, toolCallId: id, status }
      this.note("compaction.update", text === undefined ? detail : { ...detail, summaryLength: text.length })
      capture.settle()
      return
    }
    if (status === "failed") {
      capture.failure = resultText(update, true)
      this.note("compaction.update", { sessionID: entry.sessionID, update: kind, toolCallId: id, status })
      capture.settle()
    }
  }

  /**
   * What a new session's system block opens with: the identity paragraph every seed
   * carries, then the bridge note while the bridge is on (§4.6). With no bridge there is
   * nothing to reach, so naming those tools would name tools the session does not have.
   * The note names the set advertised right now, with the call form, because a name the model does
   * not already hold is one it would look up or guess, and a guess at the top level is refused.
   */
  private seedNote(sessionID: string): string {
    if (this.bridge === undefined) return VIBE_IDENTITY
    // Sorted, so a host that reorders the tools it offers renders the same note, and the
    // block that note belongs to is not read as changed (§3.2).
    const tools = [...this.advertised(sessionID)].sort((a, b) => (a.name < b.name ? -1 : 1))
    return `${VIBE_IDENTITY}\n${bridgeNote(tools, this.skill)}`
  }

  /**
   * The bridged skill loader a seed's forwarded system block names (§4.6): OpenCode's own
   * catalogue points at its `skill` tool, which the child does not have. A request that did not
   * carry `skill` has none to name.
   */
  private skillTool(sessionID: string): string | undefined {
    const offered = this.advertised(sessionID).some((tool) => tool.name === "skill")
    return offered ? `${BRIDGE_PREFIX}.skill` : undefined
  }

  /**
   * Records that Vibe compacted this session (§3.3), which is what makes the next prompt send
   * the `<opencode-system>` block again (§3.2). Counted rather than flagged: a turn that sent
   * the block before this compaction must not be read as having covered it. A checkpoint id is
   * counted once: its start and its completion share it, and a completion delivered twice must
   * not count twice. A replay on `session/load` is one `tool_call`, which does not count.
   */
  private vibeCompacted(entry: Entry, checkpointId?: string): void {
    if (checkpointId !== undefined) {
      const counted = (entry.compactedCheckpoints ??= new Set())
      if (counted.has(checkpointId)) return
      counted.add(checkpointId)
    }
    entry.compactions = (entry.compactions ?? 0) + 1
    // A compacted history no longer ends where it did.
    entry.tail = undefined
  }

  /**
   * Counts the compaction one checkpoint update reports (§3.3), when it reached a terminal
   * success: a start has run nothing, a replay is a `tool_call`, and a failure left the
   * context as it was. `vibeCompacted` keys the count by the id both updates carry.
   */
  private recordCheckpoint(entry: Entry, update: Notification): void {
    const checkpointId = isString(update.toolCallId) ? update.toolCallId : undefined
    if (checkpointId !== undefined && checkpointSucceeded(update)) this.vibeCompacted(entry, checkpointId)
  }

  /**
   * The text this prompt sends: the user inputs it delivers, with the `<opencode-system>` block
   * ahead of them when the session has to receive that block again. OpenCode applies the agent
   * role and instructions on every request, so a block that changed since the last one was sent
   * goes out now (§3.2), and one a compaction may have dropped goes out once more (§3.3). Only
   * a change re-sends, and the sentence that says the new block replaces the earlier one is
   * written only when the session did receive one; a note-only block with nothing tracked in
   * memory goes out plain, because the session may still hold a full block. A seed carries its
   * own block; a command prompt cannot, because it has to open with its command; and a prompt
   * that delivers no user message is refused below — those leave the re-send to the next prompt
   * that can carry it.
   * No lineage key moves for any of it: a key is the user render alone (§3.4). The block and the
   * note it owes are recorded on the turn, never here, so a prompt Vibe does not take sends both
   * again.
   */
  private systemText(
    entry: Entry,
    live: Live,
    prompt: LanguageModelV3Prompt,
    plan: Plan,
    carried: ReadonlyArray<string>,
    command: string | undefined,
  ): string {
    const sent = promptText(plan, carried)
    const note = this.seedNote(entry.sessionID)
    const sources = instructionSources(this.options.launcher.env, entry.cwd, entry.trust)
    const skillTool = this.skillTool(entry.sessionID)
    // The same loader the seed's block names, so a re-sent catalogue points at the tool the
    // session can call (§4.6). A bare request's note is the one block it renders,
    // so the seed records it and a later turn re-sends it when it changed or was compacted away.
    const block = systemBlock(prompt, sources, note, skillTool)
    if (block === undefined) return sent
    const hash = textHash(block)
    const noteOnly = block === noteBlock(note, skillTool)
    const at = entry.compactions ?? 0
    const stale = at > (entry.systemSentAt ?? 0)
    if (plan.seedSession) {
      // The seed carried the block itself, so the session holds this one from now on.
      live.system = { hash, at, noteOnly }
      return sent
    }
    if (command !== undefined || sent.length === 0) return sent
    // A note-only block never replaces one that carried OpenCode's instructions: a bare request
    // while a full block is tracked sends none and leaves the tracked hash and count alone.
    if (noteOnly && entry.system !== undefined && entry.systemNoteOnly !== true) return sent
    if (!stale && entry.system === hash) return sent
    const known = entry.system !== undefined
    // A note-only block goes out plain while the Vibe session may hold a full block that is
    // not tracked here, or nothing is tracked at all: it must not claim to replace one.
    const plain = noteOnly && (!known || entry.systemUntracked !== undefined)
    // The first block after a rewind is owed to the rewind, whatever compactions preceded it.
    const rewound = !known && entry.systemUntracked === "rewound"
    live.system = {
      hash,
      at,
      noteOnly,
      resent: { reason: rewound ? "rewound" : stale ? "compacted" : "changed", replaces: !plain },
    }
    return `${plain ? block : replacingBlock(block)}\n\n${sent}`
  }

  /**
   * Forgets the block this Vibe session was tracked as holding, so the next prompt carries it
   * again: a native rewind may remove the entry that held it, and a restart starts a session
   * that never received it (§3.2). `held` says why the session may still carry one.
   */
  private forgetSystem(entry: Entry, held?: Entry["systemUntracked"]): void {
    entry.systemUntracked = held
    entry.system = undefined
    entry.systemSentAt = undefined
    entry.systemNoteOnly = undefined
  }

  /**
   * How many parks are retained. A park leaves the registry when its
   * continuation resolves it or when it is abandoned, so this is the number of
   * injected parks — never a growing pile of retired ones.
   */
  get parkCount(): number {
    return this.parks.size
  }

  /**
   * Records the messages OpenCode itself holds, from the `context` hook — the
   * same rows `ctx.session.context` reports, so the ids and the render are the ones
   * the boundary is proven against. Only a user message carries a lineage key, but
   * every id the hook showed keeps its place among them, because a boundary may name
   * the answer that ends a turn. A message carrying media makes the whole snapshot
   * unusable for native branching: a text-only block would not match the lineage key
   * that carries an image fingerprint, and a guessed anchor is worse than the lineage
   * restart it would replace. The provider request's own `transcript` remains the
   * source of truth for what is sent.
   */
  observeContext(sessionID: string, messages: ReadonlyArray<RequestMessageInput>): void {
    const users: ContextMessage[] = []
    const places = new Map<string, ContextPlace>()
    for (const message of messages) {
      const { id, content } = message
      if (message.role !== "user") {
        // An answer is not history this registry renders; only its position is kept.
        if (isString(id)) places.set(id, { user: false, before: users.length })
        continue
      }
      const usable = isString(content) || Array.isArray(content)
      const block = usable ? renderRequestUser(content) : undefined
      if (!isString(id) || !usable || block === undefined || hasMedia(content)) {
        this.contexts.delete(sessionID)
        return
      }
      places.set(id, { user: true, before: users.length })
      users.push({ id, key: block })
    }
    if (users.length === 0) this.contexts.delete(sessionID)
    else this.contexts.set(sessionID, { users, places })
  }

  /**
   * What OpenCode's compaction covered, read from the request the host asked to summarize
   * (§3.4). Its user messages are lined up against the delivered lineage the same way a
   * request is: when they extend it, the delivered messages are provably behind the
   * checkpoint, so the ones after them are the only user messages the host still shows
   * beside it — and the ones a checkpoint swallowed are exactly what Vibe never received.
   * Anything else is a checkpoint this plugin cannot place, and the turn after it restarts
   * as it always did. Counts and a hash are what gets kept; the swallowed messages live in
   * memory until the turn that delivers them.
   */
  observeCompaction(sessionID: string, users: ReadonlyArray<RequestContent>, ids: ReadonlyArray<unknown> = []): void {
    // A notification in the history being summarised reaches later requests as the checkpoint's
    // text, without its id, so nothing would ever clear it. It is not dropped: the host may
    // not apply this summary, and a later request can then still carry it (§3.9).
    const folded = this.wakeIdsFor(sessionID, ids)
    if (folded.length > 0) {
      for (const id of folded) this.summarised.add(id)
      this.clockOn(sessionID)
    }
    const entry = this.entries.get(sessionID)
    if (entry === undefined) return
    if (entry.vibeSessionId === undefined || entry.seen === undefined) {
      entry.checkpoint = undefined
      return
    }
    const keys: string[] = []
    const messages: Array<{ readonly text: string; readonly images: ReadonlyArray<ImageBlock> }> = []
    for (const user of users) {
      const key = requestKey(user)
      if (key === undefined) continue
      keys.push(key.key)
      messages.push({ text: key.text, images: key.images })
    }
    if (!extendsDelivered(entry.seen, keys)) {
      entry.checkpoint = undefined
      // The host's request does not carry the lineage this session has delivered, so the
      // checkpoint describes a history Vibe does not hold and nothing is remembered. It is
      // the same event a plan reports, so it carries the same field.
      this.note("compaction.unplaced", { sessionID, delivered: entry.seen.count, reason: "not-extended" })
      return
    }
    entry.checkpoint = { seen: entry.seen, users: messages.slice(entry.seen.count), wakes: folded }
    this.note("compaction.observed", {
      sessionID,
      delivered: entry.seen.count,
      behind: entry.checkpoint.users.length,
    })
  }

  /** Runs one request; a non-primary kind is refused with its setting (§3.3). */
  async run(input: RunInput): Promise<void> {
    if (input.kind !== "primary") {
      throw new Refused(
        `vibe-agent: a ${input.kind} request is not served by Vibe. Vibe keeps its own title, OpenCode's ` +
          "compaction is answered by this plugin's own hook rather than by a model, and a second Vibe session is " +
          `still an agent session. Point ${UTILITY_SETTING[input.kind]} in your OpenCode configuration; ` +
          "nothing was sent to Vibe.",
      )
    }
    this.launchable(input.sessionID)
    // Every tool is a bridged one (§4.6): a bridge that is not there leaves the session with
    // nothing to call, so the turn is refused before a child is spawned, and the sentence names
    // the cause.
    if (this.bridge === undefined) {
      throw this.refuseBridge(this.options.bridgeUnavailable ?? "the bridge is not running")
    }
    // What the host offered this request; the bridge advertises the same set.
    if (input.tools !== undefined) {
      this.tools.set(input.sessionID, input.tools)
      this.note("tools.received", { sessionID: input.sessionID, tools: input.tools.map((tool) => tool.name) })
      // Delegation follows the host: a request that carries no `subagent` leaves this
      // session with no delegation tool at all, so its absence is said out loud once
      // instead of showing up as a capability that quietly disappeared.
      if (!this.noDelegation.has(input.sessionID) && !input.tools.some((tool) => tool.name === "subagent")) {
        this.noDelegation.add(input.sessionID)
        this.note("tools.no-delegation", {
          sessionID: input.sessionID,
          tools: input.tools.map((tool) => tool.name),
        })
      }
    }
    // A request that carries the native result of a parked bridged call is a
    // continuation of the running turn: it resolves inside that turn and never
    // re-enters the serialised queue, which the running turn still holds (§4.6).
    // The result is read from the request's last tool message, wherever it sits —
    // the host replays the injected call and its result in every later request, so
    // a tool result in any earlier message is history, not a continuation, and a
    // steer promoted into the running turn is recorded as a user message after the
    // just-written tool result.
    const parks = this.parksToResolve(input.sessionID, input.prompt)
    if (parks.length > 0) return this.attach(input, parks)
    const late = hostResultIds(input.prompt)
    // A turn still running behind a closed stream takes this request instead: it may hold
    // output, or a call waiting for a stream.
    const detached = this.entries.get(input.sessionID)?.live?.detached === true
    if (late.length > 0 && !detached) return this.discardLate(input, late)
    // A request that meets a turn whose stream already ended at a park is attached to that
    // turn, never queued behind it: the turn is still running in Vibe, and this request is
    // where its output goes (§4.6).
    if (this.meetsDetached(input)) return this.attach(input, [])
    this.note("turn.queued", { sessionID: input.sessionID })
    return this.serialised(input.sessionID, () => this.turn(input))
  }

  /** `session.deleted` and every other external stop. Idempotent. */
  async stop(sessionID: string, reason: string): Promise<void> {
    this.closed.add(sessionID)
    // A backgrounded call has no request here to answer it, and this session takes no more:
    // a wake posted into it would land where nothing is listening (§4.6).
    for (const park of this.parks.values()) {
      if (park.sessionID === sessionID && park.state === "background") this.lose(park, "the session stopped")
    }
    await this.cancelElicitations(sessionID)
    this.abandonParks(sessionID, `session stopped: ${reason}`)
    this.pendingWakes.delete(sessionID)
    this.hellos.delete(sessionID)
    this.wakeHello(sessionID)
    this.serving.delete(sessionID)
    this.tools.delete(sessionID)
    this.contexts.delete(sessionID)
    this.pendingForks.delete(sessionID)
    this.forking.delete(sessionID)
    this.rebuilt.delete(sessionID)
    this.revertPending.delete(sessionID)
    this.revertFallback.delete(sessionID)
    this.stagedReverts.delete(sessionID)
    this.consumedReverts.delete(sessionID)
    this.rewindTargets.delete(sessionID)
    const entry = this.entries.get(sessionID)
    if (!entry) return
    if (entry.live) await this.fence(entry.live, reason)
    await this.retire(entry, "graceful")
    this.titles.delete(sessionID)
    this.claimed.delete(sessionID)
    this.adopted.delete(sessionID)
    if (this.entries.get(sessionID) === entry) this.entries.delete(sessionID)
  }

  /**
   * A fork that could not be cut owes the child's seed the rebuild warning. A child that has
   * its own session by now never seeds for this, and the mark would surface on a later,
   * unrelated restart.
   */
  private owesRebuild(childID: string): void {
    const child = this.entries.get(childID)
    if (child?.vibeSessionId === undefined && child?.live === undefined) this.rebuilt.add(childID)
  }

  /**
   * OpenCode forked a session. When its parent is open and its boundary is a
   * Vibe journal id this plugin can identify, the child starts from Vibe's own
   * `session/fork` instead of a text seed. Anything uncertain is left to the
   * existing lineage fallback: a wrong native fork would hide history, while a
   * seed only loses native state.
   */
  async forked(input: { readonly sessionID: string; readonly parentID: string; readonly boundary: ForkBoundary }): Promise<void> {
    const parent = this.entries.get(input.parentID)
    // A fork while the parent is mid-turn has no idle journal to read, but the event
    // can arrive while the turn is still settling the reply the user already saw. The
    // child's first request waits on `forking`, so this work waits for that turn's own
    // end instead of dropping the only signal that makes the fork native.
    if (parent === undefined) {
      this.note("session.fork.skipped", { sessionID: input.sessionID, reason: "parent absent" })
      return
    }
    // A late event must not replace the Vibe session of a child that has already
    // run a turn: its own row and journal are what its next prompt extends.
    const child = this.entries.get(input.sessionID)
    if (child !== undefined && (child.seen !== undefined || child.vibeSessionId !== undefined)) {
      this.note("session.fork.skipped", { sessionID: input.sessionID, reason: "child already ran" })
      return
    }
    if (this.pendingForks.has(input.sessionID)) return
    // The boundary is placed before any child is retired: an event the registry
    // cannot point at a journal entry must not cost a restart and a full replay.
    const snapshot = this.contexts.get(input.parentID)
    const index =
      snapshot === undefined
        ? undefined
        : contextIndex(snapshot, input.boundary.messageID, input.boundary.type)
    if (snapshot === undefined || index === undefined) {
      this.note("session.fork.skipped", { sessionID: input.sessionID, reason: "boundary absent" })
      return
    }
    const work = this.serialised(input.parentID, async () => {
      let first: StepTimeout | undefined
      try {
        const live = parent.live
        if (live !== undefined) {
          let timer: NodeJS.Timeout | undefined
          await Promise.race([
            live.done,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, FORK_SETTLE_MS)
              timer.unref?.()
            }),
          ])
          if (timer !== undefined) clearTimeout(timer)
        }
        if (parent.live !== undefined || this.disposed || this.closed.has(input.parentID)) return
        // Read on the queue, behind any committed undo's own work: one still owed leaves
        // the journal holding what the user took back (§3.4).
        if (this.revertPending.has(input.parentID)) {
          this.note("session.fork.skipped", { sessionID: input.sessionID, reason: "undo not applied" })
          return
        }
        await this.restore(parent)
        if (parent.vibeSessionId === undefined) return
        const at = this.branchAt(parent, index, input.boundary.type)
        if (at === undefined) {
          this.note("session.fork.skipped", { sessionID: input.sessionID, reason: "no journal edge" })
          return
        }
        /** The parent journal ids this fork was first asked for; a fork does not change them. */
        let before: ReadonlyArray<string | undefined> | undefined
        for (;;) {
          // Stop, a closed conversation and shutdown are read again before the second
          // attempt, and no child starts past any of them (§3.1).
          if (this.disposed || this.closed.has(input.parentID) || this.closed.has(input.sessionID)) return
          try {
            if (this.revertPending.has(input.parentID)) {
              this.note("session.fork.skipped", { sessionID: input.sessionID, reason: "undo not applied" })
              return
            }
            const client = await this.ensureClient(parent)
            if (!client.capabilities.fork) {
              this.note("session.fork.skipped", { sessionID: input.sessionID, reason: "runtime has no fork" })
              return
            }
            const reopened = await this.refreshReplay(parent, client)
            const ids: Array<string | undefined> | undefined = parent.replayedIds
            const covers: number[] | undefined = parent.covers
            if (ids === undefined || covers === undefined || ids.length !== covers.length) {
              this.note("session.fork.skipped", { sessionID: input.sessionID, reason: "replay does not match coverage" })
              return
            }
            const messageId = ids[at]
            if (messageId === undefined) {
              this.note("session.fork.skipped", { sessionID: input.sessionID, reason: "no journal id" })
              return
            }
            if (before !== undefined && !sameIds(before, ids)) {
              this.owesRebuild(input.sessionID)
              this.note("session.fork.failed", {
                sessionID: input.sessionID,
                reason: "the saved parent session changed while the fork was retried",
              })
              return
            }
            before ??= [...ids]
            const forked = await reopened.forkSession(
              "history",
              parent.vibeSessionId,
              parent.cwd,
              messageId,
              this.bridge?.servers(input.parentID) ?? [],
            )
            // The fork is opened on the parent's connection. Release it there so the
            // child's own `vibe-acp` can load the durable journal; skipping this is
            // "Session is already open" on the child's first turn. A close that reaches
            // its limit is retried like any timed-out fork step (§3.4).
            try {
              await reopened.closeSession("history", forked.sessionId)
            } catch (error) {
              if (error instanceof StepTimeout) throw error
              this.note("session.fork.close-failed", { sessionID: input.sessionID, reason: sanitize(error, 300) })
              return
            }
            const kept: number[] = covers.slice(0, at + 1)
            const count = kept.reduce((sum: number, width: number) => sum + width, 0)
            if (count > snapshot.users.length) return
            const seen = seenOf(snapshot.users.slice(0, count).map((message) => message.key))
            // The catch-up entries the fork copies may have carried another provider's answer,
            // and the child inherits them: its own history holds those answers, so recording
            // them as delivered keeps it continuing the forked session instead of judging them
            // unseen and seeding over it. The ones the fork left behind are not carried (§3.4).
            const foreign = foreignWithin(
              parent.foreign,
              await this.visibleHistory(parent),
              snapshot.users[count]?.id,
            )
            this.pendingForks.set(input.sessionID, {
              vibeSessionId: forked.sessionId,
              seen,
              covers: kept,
              messages: kept.length,
              foreign,
              cwd: parent.cwd,
            })
            this.note("session.forked", {
              sessionID: input.sessionID,
              parentID: input.parentID,
              vibeSessionId: forked.sessionId,
              boundary: input.boundary.type,
            })
            return
          } catch (error) {
            if (!(error instanceof StepTimeout) || !BRANCH_STEPS.has(error.step)) throw error
            if (first !== undefined) {
              this.owesRebuild(input.sessionID)
              this.note("session.fork.failed", { sessionID: input.sessionID, reason: sanitize(error, 300) })
              return
            }
            first = error
            this.note("step.restart", { sessionID: input.parentID, step: error.step, seconds: error.seconds })
          }
        }
      } catch (error) {
        // A native fork is an optimization over the seed, never a new failure
        // surface: the child's first turn still distinguishes its own errors.
        if (first !== undefined && parent.unconfirmed !== undefined) this.owesRebuild(input.sessionID)
        this.note("session.fork.failed", { sessionID: input.sessionID, reason: sanitize(error, 300) })
      }
    })
    this.forking.set(input.sessionID, work)
    try {
      await work
    } finally {
      if (this.forking.get(input.sessionID) === work) this.forking.delete(input.sessionID)
    }
  }

  /**
   * OpenCode staged a revert. The target may only be addressable while the old
   * context is still in memory; the context hook that follows a committed revert
   * replaces it with the shorter one before the next prompt reaches this
   * registry. Keep that snapshot until the commit event or the prompt consumes it.
   */
  revertStaged(input: { readonly sessionID: string; readonly to: string }): void {
    const context = this.contexts.get(input.sessionID)
    // Only a new revert to the same message supersedes the record that a prompt already
    // applied one to it; the late commit of a different staged undo stays recognised.
    if (this.consumedReverts.get(input.sessionID) === input.to) this.consumedReverts.delete(input.sessionID)
    this.stagedReverts.set(input.sessionID, {
      to: input.to,
      ...(context === undefined ? {} : { context }),
    })
  }

  /**
   * The host cleared a staged revert, so no prompt may treat it as committed. A target a
   * prompt already took into its queue for that revert is dropped with it; if `_rewind/to`
   * was already sent, Vibe may hold the cut while the host restored its history, so the
   * next prompt rebuilds from the visible history instead (§3.4).
   */
  revertCleared(sessionID: string): void {
    const staged = this.stagedReverts.get(sessionID)
    this.stagedReverts.delete(sessionID)
    const consumed = this.consumedReverts.get(sessionID)
    // The cleared revert is the staged one, or the one a prompt already consumed when none
    // is staged; an older waiting target behind a new staged revert is not it.
    const cleared = staged?.to ?? consumed
    if (cleared === undefined) return
    if (consumed === cleared) this.consumedReverts.delete(sessionID)
    const waiting = this.rewindTargets.get(sessionID)
    const index = waiting?.findIndex((target) => target.to === cleared) ?? -1
    if (waiting === undefined || index < 0) {
      // The drain took it out of the queue and is applying it now: the drain reads this if
      // a Stop would otherwise put it back.
      const applying = this.applying.get(sessionID)
      if (applying?.to === cleared) applying.cleared = true
      return
    }
    const [target] = waiting.splice(index, 1)
    this.dropCleared(sessionID, target?.cut)
  }

  /**
   * What is left once a cleared target is out of the queue. With `_rewind/to` already sent
   * for it, no other waiting cut can be trusted and the next prompt seeds with the warning.
   */
  private dropCleared(sessionID: string, cut: RewindCut | undefined): void {
    if (cut !== undefined) {
      this.rewindTargets.delete(sessionID)
      this.rebuilt.add(sessionID)
      // A newer undo must not settle the revert this one leaves owed a seed.
      this.revertFallback.add(sessionID)
      return
    }
    if ((this.rewindTargets.get(sessionID)?.length ?? 0) > 0) return
    this.rewindTargets.delete(sessionID)
    if (!this.revertFallback.has(sessionID)) this.settleRevert(sessionID, this.revertPending.get(sessionID))
  }

  /**
   * OpenCode reverted a session to `to`. Vibe's `rewind/to` removes that user
   * message and everything after it in place, which is the same cut, so the
   * retained history keeps its native tool, approval and cache state. A message
   * that shares its prompt with another — the notice a host stores in front of
   * every user message, a catch-up packing several turns — is removed with the
   * entry that contains it, and the rest of that entry is delivered again by the
   * next prompt (§3.4).
   */
  async reverted(input: { readonly sessionID: string; readonly to: string }): Promise<void> {
    const sessionID = input.sessionID
    // The commit of a staged revert a prompt already dealt with owes nothing: the
    // journal was cut, or the flag that prompt set is still there and seeds.
    const consumed = this.consumedReverts.get(sessionID)
    if (consumed === input.to) {
      this.consumedReverts.delete(sessionID)
      return
    }
    // Recorded before any await: a prompt that arrives while the journal is
    // being read must not be judged against the old delivered count.
    this.revertPending.set(sessionID, Symbol())
    // The staged snapshot is the one that still holds the boundary after the
    // host has replaced its context with the shorter, post-revert one; a direct
    // commit keeps the context snapshot it finds when it arrives.
    const staged = this.stagedReverts.get(sessionID)
    this.stagedReverts.delete(sessionID)
    const context = staged?.context ?? this.contexts.get(sessionID)
    const entry = this.entries.get(sessionID)
    if (entry === undefined) {
      // Nothing is open yet, so there is no journal to cut: the next turn seeds.
      this.revertFallback.add(sessionID)
      this.rewindTargets.delete(sessionID)
      return
    }
    // A parked bridged call holds the session queue until OpenCode returns its result.
    // Waiting here could deadlock that call, so it keeps the fallback path (§4.6).
    if (entry.live !== undefined && [...this.parks.values()].some((park) => park.sessionID === sessionID)) {
      this.revertFallback.add(sessionID)
      this.rewindTargets.delete(sessionID)
      return
    }
    const target: RevertTarget = { to: input.to, ...(context === undefined ? {} : { context }) }
    const waiting = this.rewindTargets.get(sessionID)
    if (waiting === undefined) this.rewindTargets.set(sessionID, [target])
    else waiting.push(target)
    // Host events arrive one at a time for every session, so only an idle session's
    // rewind is awaited: behind a turn it would hold all of them until that turn ends.
    const busy = this.queues.has(sessionID)
    const work = this.serialised(sessionID, async () => {
      await this.drainRewinds(entry)
    }).catch((error: unknown) => {
      this.note("session.rewind.failed", { sessionID, reason: sanitize(error, 300) })
    })
    if (!busy) await work
  }

  /**
   * Drops the revert flag once the history it guards has been dealt with: `mark` is
   * the mark the caller is settling, and a revert committed since set a newer one
   * that keeps the flag (§3.4). A successful fallback seed clears the fallback set
   * with it.
   */
  private settleRevert(sessionID: string, mark: symbol | undefined): void {
    if (mark === undefined || this.revertPending.get(sessionID) !== mark) return
    this.revertPending.delete(sessionID)
    this.revertFallback.delete(sessionID)
  }

  /**
   * Applies the committed reverts waiting for this session in arrival order and
   * drops the rest at the first target that cannot be applied: a later cut by
   * position would land on the journal the missing one left. Settles the revert
   * mark once every target found cut; a failure leaves it set (with the fallback)
   * so the next prompt seeds the visible history. A revert staged while the drain
   * runs waits for its own commit or the next prompt. `restarts` is the message's
   * shared restart when a prompt drained these (§3.1); each undo gets its own otherwise.
   * Answers whether a message's Stop ended the drain: the target it stopped is put
   * back at the front with the cut its first attempt asked for, and the turn ends as
   * stopped instead of planning (§3.4).
   */
  private async drainRewinds(entry: Entry, restarts?: Restarts, signal?: AbortSignal): Promise<boolean> {
    const sessionID = entry.sessionID
    let applied = false
    while (!this.revertFallback.has(sessionID)) {
      const target = this.rewindTargets.get(sessionID)?.shift()
      if (target === undefined) {
        this.rewindTargets.delete(sessionID)
        if (applied) this.settleRevert(sessionID, this.revertPending.get(sessionID))
        return false
      }
      const applying = { to: target.to, cleared: false }
      this.applying.set(sessionID, applying)
      const result = await this.applyRevert(entry, target, restarts ?? {}, signal).finally(() => {
        this.applying.delete(sessionID)
      })
      if (result.outcome === "applied") {
        applied = true
        continue
      }
      if (result.outcome === "stopped") {
        if (!this.disposed && !this.closed.has(sessionID)) {
          if (applying.cleared) {
            this.dropCleared(sessionID, result.cut)
            return true
          }
          const waiting = this.rewindTargets.get(sessionID)
          const restored: RevertTarget = result.cut === undefined ? target : { ...target, cut: result.cut }
          if (waiting === undefined) this.rewindTargets.set(sessionID, [restored])
          else waiting.unshift(restored)
        }
        return true
      }
      // A stopped or closed session has nothing left to seed; anything else falls back.
      if (this.disposed || this.closed.has(sessionID)) return false
      this.revertFallback.add(sessionID)
    }
    this.rewindTargets.delete(sessionID)
    return false
  }

  /**
   * The one rewind body. The event path reaches it through `drainRewinds` and the
   * session queue; a prompt that finds waiting reverts calls it through the same
   * drain, because that turn already holds the queue. Answers whether the journal
   * was cut and recorded; an early return or a failure leaves the revert mark set
   * so the next prompt seeds the visible history instead. A timeout in start, load
   * or history spends the one restart, after which the saved session is compared
   * with the cut the first attempt asked for (§3.4). A Stop carried by the message
   * is read before the second attempt: it ends as stopped with the cut, without a
   * rebuild, so the target stays owed for the next prompt (§3.4).
   */
  private async applyRevert(
    entry: Entry,
    target: RevertTarget,
    restarts: Restarts = {},
    signal?: AbortSignal,
  ): Promise<RewindResult> {
    const sessionID = entry.sessionID
    const { to } = target
    let cut: RewindCut | undefined = target.cut
    try {
      if (this.disposed || this.closed.has(sessionID)) return { outcome: "failed" }
      if (entry.live !== undefined) return { outcome: "failed" }
      if (signal?.aborted) return { outcome: "stopped", cut }
      // The boundary is read before the child is retired or the journal replayed: an
      // event no journal entry can name must not cost either.
      const snapshot = target.context ?? this.contexts.get(sessionID)
      if (snapshot === undefined) return { outcome: "failed" }
      const index = contextIndex(snapshot, to, "rewind")
      if (index === undefined) return { outcome: "failed" }
      await this.restore(entry)
      if (entry.vibeSessionId === undefined) return { outcome: "failed" }
      const at = this.branchAt(entry, index, "rewind")
      if (at === undefined) return { outcome: "failed" }
      for (;;) {
        // Stop, a closed conversation and shutdown are read again before the second
        // attempt, and no child starts past any of them (§3.1).
        if (this.disposed || this.closed.has(sessionID)) return { outcome: "failed" }
        if (signal?.aborted) return { outcome: "stopped", cut }
        try {
          const client = await this.ensureClient(entry)
          const reopened = await this.refreshReplay(entry, client)
          // The cut `_rewind/to` was already sent for; one worked out below is not yet.
          const asked = cut
          if (cut === undefined) {
            const ids = entry.replayedIds
            const covers = entry.covers
            if (ids === undefined || covers === undefined || ids.length !== covers.length) {
              return { outcome: "failed" }
            }
            const messageId = ids[at]
            if (messageId === undefined) return { outcome: "failed" }
            const kept = covers.slice(0, at)
            const count = kept.reduce((sum, width) => sum + width, 0)
            cut = { ids: [...ids], messageId, kept, count }
          } else {
            const verdict = rewindVerdict(cut.ids, entry.replayedIds ?? [], cut.messageId, at)
            if (verdict === "neither") {
              this.rebuilt.add(sessionID)
              this.note("session.rewind.failed", {
                sessionID,
                reason: "the saved session matched neither the undo nor the state before it",
              })
              return { outcome: "failed" }
            }
            if (verdict === "applied") {
              const applied = await this.finishRewind(entry, snapshot, to, at, cut)
              return { outcome: applied ? "applied" : "failed" }
            }
          }
          // The second attempt reads Stop once more: its start and load can take a while.
          if (restarts.first !== undefined && signal?.aborted) return { outcome: "stopped", cut: asked }
          await reopened.rewindTo("history", entry.vibeSessionId, cut.messageId, false)
          const applied = await this.finishRewind(entry, snapshot, to, at, cut)
          return { outcome: applied ? "applied" : "failed" }
        } catch (error) {
          if (!(error instanceof StepTimeout) || !BRANCH_STEPS.has(error.step)) throw error
          if (this.disposed || this.closed.has(sessionID)) return { outcome: "failed" }
          if (signal?.aborted) return { outcome: "stopped", cut }
          if (restarts.first !== undefined) {
            this.rebuilt.add(sessionID)
            this.note("session.rewind.failed", { sessionID, reason: sanitize(error, 300) })
            return { outcome: "failed" }
          }
          restarts.first = error
          this.note("step.restart", { sessionID, step: error.step, seconds: error.seconds })
        }
      }
    } catch (error) {
      // The flag stays set: the next turn forces the lineage seed rather
      // than judging a shorter history as already delivered.
      // A retry refused because the old child is not proven gone still ends in a rebuild.
      if (restarts.first !== undefined && entry.unconfirmed !== undefined) this.rebuilt.add(sessionID)
      this.note("session.rewind.failed", { sessionID, reason: sanitize(error, 300) })
      return { outcome: "failed" }
    }
  }

  /**
   * The bookkeeping an applied undo leaves behind, whether the first `_rewind/to`
   * answered or the saved replay showed the cut after a restart (§3.4).
   */
  private async finishRewind(
    entry: Entry,
    snapshot: ContextSnapshot,
    to: string,
    at: number,
    cut: RewindCut,
  ): Promise<boolean> {
    const sessionID = entry.sessionID
    // The rewind may have removed the entry that carried the block, so the next prompt
    // sends it again; this happens before the bookkeeping below can fail or return.
    this.forgetSystem(entry, "rewound")
    // The entries before the removed one stay: they are the OpenCode messages before the
    // entry that contains `to`. A packed entry — the notice a host stores in front of each
    // user message, a catch-up carrying several turns — goes as a whole, so its messages
    // ahead of the boundary are no longer in Vibe and the next prompt sends them again;
    // that is why the count only has to stay at or below the boundary.
    //
    // The rewind edge only answers for the entry that contains the boundary, and that
    // entry starts at or before it: `count <= index`, always.
    entry.seen = seenOf(snapshot.users.slice(0, cut.count).map((message) => message.key))
    // The checkpoint a `/compact` answered described the history before this rewind, so
    // neither the served summary nor its marker describes what the host shows now.
    entry.compactedSeen = undefined
    entry.compacted = undefined
    entry.covers = [...cut.kept]
    entry.messages = cut.kept.length
    entry.tail = undefined
    // The replay above already opened the shortened session on this child;
    // keeping its options lets the next turn reuse that one wrapper instead
    // of loading the same id a second time (which Vibe would subscribe again).
    entry.pinned = undefined
    entry.checkedModel = undefined
    entry.unverified = undefined
    entry.replayed = undefined
    // The entries before the removed one are still Vibe's, with the ids the replay
    // just gave them, so the row keeps naming them (§3.4).
    entry.replayedIds = cut.ids.slice(0, at)
    // A removed entry may have carried another provider's answer in its catch-up, and
    // that answer left the journal with it while OpenCode still shows it. The ids the
    // retained prefix keeps are the delivered ones; the rest go, so the next prompt
    // renders them again instead of reading them as already sent (§3.4).
    const rewound = await this.visibleHistory(entry)
    const edge = snapshot.users[cut.count]?.id
    // The first OpenCode message the cut left out is the edge in the history. A cut that
    // removed the entry starting at the boundary took that message with it, and the last
    // message it kept then names the same edge.
    const anchor = rewound.some((message) => message.id === edge) ? edge : snapshot.users[cut.count - 1]?.id
    const foreign = foreignWithin(entry.foreign, rewound, anchor)
    entry.foreign = foreign.length === 0 ? undefined : foreign
    const stored = await this.persist(entry, entry.seen, entry.messages)
    if (stored !== undefined) {
      this.note("session.rewind.persist-failed", { sessionID, reason: stored.message })
      return false
    }
    // The journal is now genuinely shorter, so the next request is a new
    // prompt even when its text is identical to the one OpenCode restored.
    this.note("session.rewound", {
      sessionID,
      vibeSessionId: entry.vibeSessionId,
      boundary: to,
    })
    return true
  }

  /**
   * The journal entry an OpenCode boundary names, by position. The coverage list
   * and the delivered count have to describe the same journal: a turn that added
   * no entry (a command) leaves a gap, and a replay Vibe trimmed cannot be lined
   * up at all, so both answer undefined and the lineage seed remains the fallback.
   */
  private branchAt(entry: Entry, index: number, edge: BranchEdge): number | undefined {
    const covers = entry.covers
    const seen = entry.seen
    if (covers === undefined || seen === undefined) return undefined
    if (entry.messages !== undefined && entry.messages !== covers.length) return undefined
    let total = 0
    for (const width of covers) total += width
    if (total !== seen.count) return undefined
    return journalEntryAt(covers, index, edge)
  }

  /**
   * What one OpenCode session has spent, in USD (§3.6), or `undefined` when nothing has measured
   * it yet: a session that has not run a turn, one whose model has no known price, and one whose
   * row predates this field all answer the same way, which is that there is no figure to show.
   */
  cost(sessionID: string): number | undefined {
    const spend = this.entries.get(sessionID)?.spend
    return spend === undefined ? undefined : round(spend.usd, 6)
  }

  /** Fences every live turn and terminates every child this object started. */
  async dispose(): Promise<void> {
    this.disposed = true
    // A call OpenCode is still running has no way back once this object is gone: the request
    // that would have carried its result is never answered here. That is said once per call,
    // naming what the session also loses with it (§4.6).
    for (const park of this.parks.values()) {
      if (park.state !== "background") continue
      const entry = this.entries.get(park.sessionID)
      const swallowed = (entry?.backlog?.length ?? 0) > 0
      this.lose(park, "the plugin stopped", swallowed)
    }
    this.abandonParks(undefined, "dispose")
    await this.cancelElicitations()
    const entries = [...this.entries.values()]
    await Promise.all(entries.map((entry) => (entry.live ? this.fence(entry.live, "dispose") : undefined)))
    await Promise.all(entries.map((entry) => this.retire(entry, "graceful")))
    this.entries.clear()
    // No session owns the spare, so it is not in `entries`: `stopAll` below ends it with
    // every other tree of this owner (§3.5), and the reference goes with them — and its clock
    // with the reference, so dispose leaves nothing scheduled.
    const spare = this.spare
    this.spare = undefined
    if (spare !== undefined) this.stopSpareIdle(spare)
    this.contexts.clear()
    this.pendingForks.clear()
    this.forking.clear()
    this.rebuilt.clear()
    this.revertPending.clear()
    this.revertFallback.clear()
    this.stagedReverts.clear()
    this.consumedReverts.clear()
    this.rewindTargets.clear()
    this.summarised.clear()
    this.titles.clear()
    this.claimed.clear()
    this.adopted.clear()
    await Promise.allSettled(this.pending)
    const results = await stopAll(this.owner).catch(() => undefined)
    for (const result of results?.values() ?? []) {
      if (!result.confirmed) this.note("teardown.unconfirmed", { note: result.note })
    }
    await this.bridge?.stop()
  }

  /** Whether this plugin instance may still start a child for a session. */
  private launchable(sessionID: string): void {
    if (this.disposed) throw new Refused("vibe-agent: the plugin is shutting down")
    if (this.closed.has(sessionID)) throw new Refused("vibe-agent: the session was deleted, so this request is refused")
  }

  /** A per-session queue, so two prompts of one session never interleave (§3.1). */
  private serialised(sessionID: string, work: () => Promise<void>): Promise<void> {
    const previous = this.queues.get(sessionID) ?? Promise.resolve()
    const next = previous.then(work, work)
    const tracked = next.finally(() => {
      // The queue entry leaves before the clock is reconsidered: a session has nothing to
      // do when no turn is running *and* none is waiting, and this is the moment the second
      // half becomes true. A turn of the same session still queued keeps it unarmed (§3.1).
      if (this.queues.get(sessionID) === tracked) this.queues.delete(sessionID)
      this.clockOn(sessionID)
    })
    this.queues.set(sessionID, tracked)
    this.pending.add(tracked)
    void tracked.finally(() => this.pending.delete(tracked)).catch(() => {})
    return tracked
  }

  // --------------------------------------------------------------------- turn

  private async turn(input: RunInput): Promise<void> {
    const sessionID = input.sessionID
    this.launchable(sessionID)
    const cwd = await this.options.directory(sessionID)
    if (!isAbsolute(cwd) || !isDirectory(cwd)) {
      throw new Refused(
        `vibe-agent: the session directory ${cwd} is not an existing local directory, so the request is refused`,
      )
    }
    const entry = this.entry(sessionID, cwd)
    // A request that reaches the session is the one thing its idle clock may not outlive:
    // the child it would retire is the child this turn is about to use (§3.1).
    this.stopIdle(entry)
    // The system prompt is rendered once the session is open, because whether Vibe reads
    // `<cwd>/AGENTS.md` itself is only known from that answer (§3.2). Everything else this
    // request decides — which user messages it carries, in which order, with which lineage
    // keys — is read here, before anything is spawned.
    const visible = transcript(input.prompt)
    // A picture the prompt cannot carry is named once, with the reason, while the
    // transcript keeps its exact label: that label is part of the lineage hash, so it
    // cannot hold a reason drawn from the payload (§3.4). The session remembers what it
    // named, so a later turn that re-sends the same history says nothing again.
    for (const drop of visible.userDropped.flat()) this.droppedImage(entry, drop.name, drop.reason)
    const sources = (trust: WorkspaceTrust | undefined) =>
      instructionSources(this.options.launcher.env, cwd, trust)
    await this.restore(entry)
    // After a reload this is the first reading of what Vibe already has: a request that brings
    // nothing else starts no turn (§4.6).
    if (await this.settleCarriers(entry, visible, input)) return
    // A fork child's first request carries OpenCode's `<fork-notice>` and no copied
    // messages: the parent's turn may still be settling when the durable
    // `session.forked` event arrives. Give that event a moment to register `forking`
    // before this turn plans a seed from the child's otherwise empty history.
    if (entry.vibeSessionId === undefined && hasForkNotice(input.prompt)) {
      const until = Date.now() + FORK_NOTICE_GRACE_MS
      while (
        !input.signal.aborted &&
        Date.now() < until &&
        !this.forking.has(sessionID) &&
        !this.pendingForks.has(sessionID)
      ) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 25)
          timer.unref?.()
        })
      }
    }
    // A fork that completed before this child's first request replaces the
    // seeded copy: the forked Vibe session already holds the history through the
    // boundary, so only the visible keys up to it count as delivered. If the
    // event is still resolving, wait for it instead of racing into a seed, and
    // let Stop end the turn without waiting the fork out (§3.1).
    const forking = this.forking.get(sessionID)
    if (forking !== undefined) await untilAborted(forking, input.signal)
    if (input.signal.aborted) {
      input.emit({ type: "finish", reason: "stop", raw: "aborted before start" })
      return
    }
    const pending = this.pendingForks.get(sessionID)
    if (pending !== undefined) {
      this.pendingForks.delete(sessionID)
      if (pending.cwd === cwd) {
        entry.vibeSessionId = pending.vibeSessionId
        entry.systemUntracked = "reopened"
        entry.seen = pending.seen
        entry.covers = pending.covers === undefined ? undefined : [...pending.covers]
        entry.messages = pending.messages
        // The forked session already carries the foreign answers inside the prefix, so the
        // child's first turn reads them as delivered rather than as history it never saw.
        if (pending.foreign !== undefined && pending.foreign.length > 0) entry.foreign = [...pending.foreign]
        entry.options = undefined
        entry.pinned = undefined
        entry.checkedModel = undefined
        entry.unverified = undefined
        this.note("session.fork.applied", { sessionID, vibeSessionId: pending.vibeSessionId })
      } else {
        this.note("session.fork.skipped", { sessionID, reason: "directory changed" })
      }
    }
    if (entry.stale !== undefined) throw new Refused(entry.stale)
    // The provider that wrote each assistant message is not in the prompt's lineage
    // keys, so the host's own history is read here: a new foreign answer or tool round
    // means the Vibe session is missing history even when the user sequence extends
    // (§3.4). A history this plugin cannot read is logged and treated as unknown, so
    // the turn still runs; only a credential or containment failure is fatal.
    const history = await this.visibleHistory(entry)
    const foreign = foreignOf(history)
    // Only the turns the prompt actually carries may be recorded as delivered: a seed
    // renders what the request holds, a catch-up renders the segment it measured. The
    // provider prompt type carries no id, so this reads a field a host may stamp and a
    // host that does not leaves absent — the filters below fall back to the other
    // evidence when nothing is stamped.
    const promptIds = new Set<string>()
    for (const message of input.prompt) {
      // SAFETY: the provider prompt type carries no id, so this reads a field a host may
      // stamp and a host that does not leaves absent.
      const id = (message as IdentifiedMessage).id
      if (id !== undefined) promptIds.add(id)
    }
    // A background notification already delivered to Vibe is never delivered
    // again: the ledger is keyed on the notification id alone, never on child
    // session, state or text, so a second round of the same child is a new id
    // and still delivers (§3.9). An id the ledger already commits is dropped from
    // the request rather than refusing the whole turn; a request that adds no
    // user message still refuses in `start`.
    let wakes = input.wakes
    if (this.bridge !== undefined) {
      const committed = new Set(entry.wakes ?? [])
      const dropped = (input.wakes ?? []).filter((id) => committed.has(id))
      if (dropped.length > 0) this.note("wake.dropped", { sessionID, wakes: dropped })
      // A pending id this request's own message ids carry — restored after the hook
      // published wakes, or published with them — is committed when Vibe accepts
      // the prompt, so an accepted delivery cannot be published as a wake later.
      // The ids come from this request's provider option, never a shared slot, so
      // another request's hook cannot make this turn commit an id it did not carry.
      // Where the host stamps the prompt's messages with ids, the id must also be
      // among those the request still renders (§3.9).
      const pending = this.pendingWakes.get(sessionID)
      const carried = (input.messageIds ?? []).filter(
        (id) =>
          pending !== undefined &&
          pending.has(id) &&
          !committed.has(id) &&
          (promptIds.size === 0 || promptIds.has(id)),
      )
      if (dropped.length > 0 || carried.length > 0) {
        const kept = (input.wakes ?? []).filter((id) => !committed.has(id))
        const next = [...new Set([...kept, ...carried])]
        wakes = next.length === 0 ? undefined : next
      }
    }
    // Checked after the restore, so a request aborted while the mapping was being
    // read never spawns a child and never leaves one to join.
    if (input.signal.aborted) {
      input.emit({ type: "finish", reason: "stop", raw: "aborted before start" })
      return
    }
    // Lineage (§3.4): a request that does not extend what was delivered starts a
    // new Vibe session seeded with the whole visible history. A row whose outcome is
    // unverified is never reseeded: a seeded copy would run messages the reopened
    // session may already hold, so that row keeps its own session and `confirm`
    // decides, after the replay, what was delivered.
    // A committed revert still waiting for its queued work is applied here, before
    // the plan reads `seen`: this turn was queued ahead of that work, so waiting for
    // it would deadlock. A rewind already running finished before this turn started.
    // A staged revert whose commit event has not run yet is applied here too, with
    // the context snapshot from when it was staged; the desktop commits it in the
    // same send that builds this request. Waiting reverts are applied oldest to
    // newest, each with its own snapshot: the committed targets already queued come
    // first, then the staged one, then any committed target that arrives while they
    // run; a revert staged while they run waits for its own commit or the next
    // prompt. This turn already holds the session queue, so it calls the rewind
    // body directly instead of re-entering that queue.
    const staged = this.stagedReverts.get(sessionID)
    if (staged !== undefined) {
      this.stagedReverts.delete(sessionID)
      // Recorded before the apply: this revert's commit can arrive while it runs.
      this.consumedReverts.set(sessionID, staged.to)
      this.revertPending.set(sessionID, Symbol())
      const waiting = this.rewindTargets.get(sessionID)
      if (waiting === undefined) this.rewindTargets.set(sessionID, [staged])
      else waiting.push(staged)
    }
    // An undo drained here shares this message's one restart (§3.1). A Stop while it
    // waits ends the message here: the undo is still owed, and the mark it keeps must
    // not make a stopped turn run its lineage restart (§3.4).
    const restarts: Restarts = {}
    if (await this.drainRewinds(entry, restarts, input.signal)) {
      input.emit({ type: "finish", reason: "stop", raw: "aborted before start" })
      return
    }
    // The drain settles the mark when every waiting revert cut; a failure keeps it
    // (and the fallback set) so the plan seeds the visible history.
    const unverified = entry.unverified !== undefined
    const mark = this.revertPending.get(sessionID)
    const reverted = mark !== undefined
    const fresh = !seededForeign(entry.foreign, foreign)
    if (fresh) this.note("lineage.foreign", { sessionID, assistants: foreign.length })
    // A host compaction this process witnessed is the one request that may open with a
    // checkpoint and still continue the session it has (§3.4): the delivered lineage is
    // provably behind it, so what follows it — plus whatever it swallowed — is all Vibe has
    // not been given. A request that carries none of those still has one message to deliver:
    // the checkpoint itself, which is what the host now shows in place of the history Vibe
    // already holds. A checkpoint this plugin cannot place is the lineage restart it always
    // was: a fresh session seeded with the checkpoint's own text is the only context that
    // cannot be wrong, and the line says why the checkpoint could not be placed.
    const opening = visible.users[0]
    const checkpoint = opening !== undefined && isCheckpoint(opening)
    const witnessed =
      checkpoint && entry.checkpoint !== undefined && sameSeen(entry.checkpoint.seen, entry.seen)
        ? entry.checkpoint
        : undefined
    const follows = checkpoint ? visible.users.length - 1 : 0
    const continues = !unverified && !reverted && !fresh && witnessed !== undefined
    // Why this checkpoint could not be placed, when it was not. Reported only if the turn
    // then has to restart: a checkpoint this plugin already delivered is no longer the one
    // `entry.checkpoint` names — it leaves with the turn that carried it — so every later
    // turn of the same conversation opens with it and would otherwise report a problem that
    // does not exist (§3.4).
    const unplaced =
      !continues && checkpoint
        ? unverified
          ? "unverified"
          : reverted
            ? "reverted"
            : fresh
              ? "foreign"
              : entry.checkpoint === undefined
                ? "not-witnessed"
                : "lineage-moved"
        : undefined
    if (checkpoint) {
      // A result the request no longer shows was folded into the checkpoint. It stays pending,
      // and after a reload it must again not keep an idle child (§3.9).
      for (const id of this.pendingWakes.get(sessionID) ?? []) {
        if (input.messageIds?.includes(id) === false) this.summarised.add(id)
      }
      // One Vibe never had travels in `behind`, so this prompt is the one that delivers it.
      if (continues) {
        const folded = witnessed.wakes.filter((id) => this.pendingWakes.get(sessionID)?.has(id))
        if (folded.length > 0) wakes = [...new Set([...(wakes ?? []), ...folded])]
      }
      this.note("compaction.planned", {
        sessionID,
        delivered: entry.seen?.count ?? 0,
        visible: visible.users.length,
        ...(witnessed === undefined ? {} : { behind: witnessed.users.length }),
        follows,
        continues,
      })
    }
    // What Vibe missed can often be caught up in the session it still has: the other
    // provider's turns after the last user message Vibe received, rendered before the
    // new input. A fresh session has nothing to catch up with, so it seeds instead.
    // An unproven message is caught up from the count before it, and only once the replay
    // shows it never arrived (`resend`).
    const behindFrom = unverified ? entry.unverified?.prior?.count : entry.seen?.count
    const caught =
      entry.vibeSessionId !== undefined && fresh ? catchUpOf(history, behindFrom ?? 0, visible.users) : undefined
    const missed = unverified ? undefined : caught
    // A command prompt must open with the command for Vibe to run it (§3.2), so a delta
    // cannot carry one. That command is answered alone and the turns stay undelivered,
    // which is what keeps a delta Vibe never read out of the record.
    const held = caught !== undefined && commandPrompt(visible.users.slice(caught.users)) !== undefined
    const catchUp = missed !== undefined && !held && !continues ? missed : undefined
    // A held delta is neither a catch-up nor a reason to reseed: the command adds no
    // message to Vibe's history, so the session is still the one to catch up in.
    //
    // A revert keeps its flag until a rewind has really shortened the journal: the
    // history OpenCode now shows is shorter, and reading it as already delivered would
    // drop the turns the user went back to.
    const restart =
      !unverified &&
      !continues &&
      (reverted ||
        (entry.vibeSessionId !== undefined &&
          catchUp === undefined &&
          ((fresh && !held) || !extendsDelivered(entry.seen, visible.keys))))
    const seedSession = !unverified && (entry.vibeSessionId === undefined || restart)
    // The line the restart is owed: only a turn that reseeds loses the session, so only that
    // turn reports a checkpoint it could not place.
    if (unplaced !== undefined && restart) {
      this.note("compaction.unplaced", { sessionID, delivered: entry.seen?.count ?? 0, reason: unplaced })
    }
    // The foreign answers a seed of this request would carry, read whether or not this
    // turn seeds: a reopen that fails after an idle retirement falls back to that seed
    // later, inside `start`, and would otherwise record no foreign history at all and
    // reseed on every turn after it.
    const seedForeign = seedCarried(history, visible.users, promptIds)
    const carried = seedSession ? seedForeign : (catchUp?.foreign ?? [])
    const plan: Plan = {
      seedSession,
      restart,
      rebuild: seedSession && this.rebuilt.has(sessionID),
      seed: () =>
        transcript(
          input.prompt,
          sources(entry.trust),
          this.seedNote(sessionID),
          this.skillTool(sessionID),
        ).seed,
      catchUp,
      resend: unverified && !held ? caught : undefined,
      foreign: carried,
      seedForeign,
      all: visible.users,
      images: visible.userImages,
      keys: visible.keys,
      checkpoint: continues,
      // Vibe compacts once per checkpoint, and only in the session that has one to mirror.
      // A `/compact` the compaction hook already ran for this very checkpoint is that
      // once: the summary the host stored came from it, so the turn must not repeat it.
      mirror:
        continues &&
        entry.mirrored !== opening &&
        entry.mirrorTimedOut !== opening &&
        entry.compactedSeen === undefined,
      behind: continues && witnessed !== undefined ? witnessed.users : [],
    }

    let abandon = () => {}
    const abandoned = new Promise<void>((resolve) => {
      abandon = resolve
    })
    let resolveDone = () => {}
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve
    })
    const live: Live = {
      sessionID,
      agent: input.agent,
      abandoned,
      abandon,
      done,
      emit: input.emit,
      fenced: { value: false },
      finished: { value: false },
      closing: { value: false },
      calls: new Map(),
      fibers: new Set(),
      delivered: false,
      detached: false,
      step: new Set(),
    }
    // A turn that carries no notification ids has no `wakes` at all, rather than an empty one.
    if (wakes !== undefined && wakes.length > 0) live.wakes = wakes
    entry.live = live
    // This request starts a turn of its own: an earlier failure nobody asked about is past.
    entry.failed = undefined
    try {
      await this.start(entry, live, input, plan, restarts)
      // The fallback consumed the revert; a failure above keeps the flag so the
      // next request still refuses to read the shorter history as delivered. A
      // restart that threw under a fence keeps it too: its stored row survived the
      // in-memory clear, so the next turn would restore the old Vibe session.
      if (reverted && live.restartFailed !== true) this.settleRevert(sessionID, mark)
    } finally {
      this.stopQuiet(live)
      if (entry.live === live) entry.live = undefined
      // A turn that ends with a park still live never answers it: the park
      // is failed closed rather than left for a caller that is gone.
      this.abandonParks(sessionID, "turn ended")
      resolveDone()
    }
  }

  private entry(sessionID: string, cwd: string): Entry {
    const existing = this.entries.get(sessionID)
    if (existing) {
      existing.cwd = cwd
      return existing
    }
    const created: Entry = { sessionID, cwd, loading: false }
    this.entries.set(sessionID, created)
    return created
  }

  /**
   * The session's visible history (§3.4), read from the host on every turn. The read
   * is what distinguishes an assistant this Vibe session produced from one another
   * provider did; without it the user-message lineage cannot see the difference. A
   * failed read is logged and treated as no foreign history: it is a soft failure, not
   * one of the fail-closed cases, and the turn still runs.
   */
  private async visibleHistory(entry: Entry): Promise<ReadonlyArray<HistoryMessage>> {
    try {
      return await this.options.history(entry.sessionID)
    } catch (error) {
      this.note("history.read-failed", { sessionID: entry.sessionID, reason: sanitize(error, 300) })
      return []
    }
  }

  /**
   * Brings the entry up to the stored row (ARCHITECTURE §3.1). An entry with no Vibe session
   * takes what storage holds. One that has a session keeps it while the row is the one this
   * process last read or wrote; a row another process wrote, or removed, replaces what is held
   * here, and the child holding the stale Vibe session is retired. A read that fails keeps what
   * is held.
   */
  private async restore(entry: Entry): Promise<void> {
    const before = entry.known
    let value: unknown
    try {
      value = await this.options.store.get(STORAGE_SESSION + entry.sessionID)
    } catch (error) {
      if (entry.vibeSessionId !== undefined) {
        this.note("session.row.unread", { sessionID: entry.sessionID, reason: sanitize(error, 300) })
      }
      return
    }
    const stored = rowKey(value)
    if (entry.vibeSessionId !== undefined) {
      // Both sets count: a write of this process may have started or settled during the read.
      if (before === undefined || before.has(stored) || entry.known?.has(stored) === true) return
      this.note("session.row.moved", { sessionID: entry.sessionID })
      this.dropSession(entry)
      // This process ends the child itself, as the idle clock does: the other process may still
      // hold the session's lease, and a reload it blocks recovers on a seed, not a refusal.
      await this.retire(entry, "graceful", true)
    }
    entry.known = new Set([stored])
    if (!value || typeof value !== "object") return
    const record = value as Record<string, unknown>
    if (typeof record.vibeSessionId !== "string" || record.vibeSessionId.length === 0) return
    // A stored session was sent blocks this process has no record of (§3.2).
    entry.systemUntracked = "reopened"
    // Added to what this process committed, never replacing it: a delivered id stays delivered.
    if (isStringArray(record.wakes) && record.wakes.length > 0) {
      entry.wakes = [...new Set([...record.wakes, ...(entry.wakes ?? [])])]
    }
    if (isStringArray(record.heard)) entry.heard = [...new Set([...record.heard, ...(entry.heard ?? [])])].slice(-HEARD_LIMIT)
    // An id the row already commits was delivered, so it is never pending: the `context`
    // hook publishes from the pending set alone, and a published-but-committed id makes
    // the admission gate refuse every later request that still carries it. The
    // subtraction also clears an id enqueued before this row was read — the hook runs
    // before `turn()`, so an enqueue can fill the set ahead of this guard.
    const committed = new Set(entry.wakes ?? [])
    const enqueued = this.pendingWakes.get(entry.sessionID)
    if (enqueued !== undefined) {
      for (const id of committed) enqueued.delete(id)
    }
    // Ids enqueued but not yet carried by any request (§3.9). Restored before the
    // in-flight branch, because a row can hold both: a wake that arrived while a
    // request was already in flight is still pending after that request settles.
    if (isStringArray(record.pending) && record.pending.length > 0) {
      const set = enqueued ?? new Set<string>()
      for (const id of record.pending) {
        if (!committed.has(id)) set.add(id)
      }
      this.pendingWakes.set(entry.sessionID, set)
    }
    // The foreign assistant ids this Vibe session already received (§3.4). A row
    // written before they were kept has none, so the next turn seeds the history
    // again instead of continuing on an answer the session never saw.
    if (isStringArray(record.foreign) && record.foreign.length > 0) entry.foreign = [...record.foreign]
    // What the row already counted (§3.6), with the meter reading it was counted from, so the
    // next update this plugin sees is a delta from there rather than a second charge for the same
    // spend. A row written before cost existed carries none, and that session starts unmeasured.
    const spend = Option.getOrUndefined(Schema.decodeUnknownOption(STORED_SPEND)(record.cost))
    // The larger total stands, so following another process never takes back a counted charge.
    if (spend !== undefined) entry.spend = { usd: Math.max(spend.usd, entry.spend?.usd ?? 0), reading: spend.reading }
    if (isSeen(record.inflight)) {
      // The host died — or the write that closes the turn failed and so did its
      // invalidation — between Vibe accepting these messages and the count being
      // recorded, so this row is not resumed on trust. Whether they ran is decided
      // by the reopened session's own replay: `confirm` accepts the marker only when
      // that replay ends with the message it describes *and* shows one message more
      // than the marker started from, and refuses the session when the replay cannot
      // prove either way. `seen` keeps the delivered count the marker was written
      // over, absent for a seed, and `messages` the accepted count it started from,
      // absent when the row predates that count. The marker's `wakes` are the
      // notification ids the request carried, so a proven recovery commits them.
      const marker = record.inflight as { readonly messages?: unknown; readonly wakes?: unknown }
      // A row written before the marker recorded a hash carries the prompt itself. It is
      // hashed here and dropped, so no message text stays in memory, and every later write
      // through `rowOf` leaves the row without it (§3.1). A row that carries both keeps the
      // hash: the newer field is the one the newer version wrote.
      const { sent: dispatched, sentHash: stored, ...kept } = record.inflight as Seen & {
        readonly sent?: unknown
        readonly sentHash?: unknown
      }
      const carried = typeof stored === "string" ? stored : typeof dispatched === "string" ? textHash(dispatched) : undefined
      const wakes = [...(isStringArray(record.wakes) ? record.wakes : []), ...(isStringArray(marker.wakes) ? marker.wakes : [])]
      entry.vibeSessionId = record.vibeSessionId
      entry.unverified = {
        // What the request dispatched is the only thing that proves it arrived when the
        // marker's own count cannot describe it — a checkpoint replaces the visible prefix
        // it opens with, so the messages it carried are not a slice of the new request.
        inflight: carried === undefined ? kept : { ...kept, sentHash: carried },
        ...(isSeen(record.seen) ? { prior: record.seen } : undefined),
        ...(isCount(marker.messages) ? { messages: marker.messages } : undefined),
        ...(wakes.length > 0 ? { wakes } : undefined),
      }
      const journal = isJournal(record.journal) ? record.journal.map((entry) => entry.covers) : undefined
      if (journal !== undefined && (!isCount(marker.messages) || journal.length === marker.messages)) {
        entry.covers = journal
      }
      return
    }
    entry.vibeSessionId = record.vibeSessionId
    if (isSeen(record.seen)) entry.seen = record.seen
    if (isCount(record.messages)) entry.messages = record.messages
    const journal = isJournal(record.journal) ? record.journal.map((entry) => entry.covers) : undefined
    if (journal !== undefined && (!isCount(record.messages) || journal.length === record.messages)) {
      entry.covers = journal
    }
  }

  /**
   * Commits the notification ids a turn's accepted prompt delivered: appended
   * once to the in-memory ledger, removed from the pending set (§3.9).
   */
  private commitWakes(entry: Entry, live: Live): void {
    if (live.wakes === undefined) return
    const known = new Set(entry.wakes ?? [])
    const fresh = live.wakes.filter((id) => !known.has(id))
    if (fresh.length === 0) return
    entry.wakes = [...(entry.wakes ?? []), ...fresh]
    for (const id of fresh) this.pendingWakes.get(entry.sessionID)?.delete(id)
  }

  /**
   * The notification ids no request has carried yet, as a row carries them (§3.9).
   * Written by every row writer, so a reload between the enqueue and the next request
   * can still publish the id; an id leaves this set only where an accepted prompt
   * commits it (`commitWakes`, `confirm`).
   */
  private pendingRow(sessionID: string): readonly string[] {
    return [...(this.pendingWakes.get(sessionID) ?? [])]
  }

  /**
   * One stored row (§3.1), the way all four writers build it. The order is the one
   * storage has always been given — mapping, delivered counts, then the ids no request
   * has carried yet — and a count storage never took is absent rather than zero, so a
   * reader can tell "not delivered" from "delivered none". `messages` is taken from the
   * caller because `acknowledge` and `persist` write the count this turn accepted,
   * which is not always the one the entry already holds.
   */
  private rowOf(
    entry: Entry,
    vibeSessionId: string,
    seen: Seen | undefined,
    messages: number | undefined,
  ): SessionRow {
    const pending = this.pendingRow(entry.sessionID)
    const row: SessionRow = { vibeSessionId }
    if (seen !== undefined) row.seen = seen
    if (messages !== undefined) row.messages = messages
    if (entry.covers !== undefined) row.journal = journalOf(entry.covers, entry.replayedIds)
    if (entry.foreign !== undefined) row.foreign = [...entry.foreign]
    if (entry.wakes !== undefined) row.wakes = [...entry.wakes]
    if (entry.heard !== undefined) row.heard = [...entry.heard]
    if (pending.length > 0) row.pending = [...pending]
    // Six places, which is more precision than a surface shows and less than a float carries
    // noise in: a session that made a hundred small calls must not drift upward on write.
    if (entry.spend !== undefined) row.cost = { usd: round(entry.spend.usd, 6), reading: round(entry.spend.reading, 6) }
    return row
  }

  /**
   * Every row write and removal, so `known` follows what this process put in storage (§3.1). The
   * new row is expected from the moment the write starts and is the only one once it succeeds; a
   * write that fails may or may not have landed, so both stay expected.
   */
  private async write(entry: Entry, row: SessionRow | undefined): Promise<void> {
    const key = STORAGE_SESSION + entry.sessionID
    const next = rowKey(row)
    if (entry.known !== undefined) entry.known = new Set([...entry.known, next])
    if (row === undefined) await this.options.store.remove(key)
    else await this.options.store.set(key, row)
    entry.known = new Set([next])
  }

  /**
   * Adds what one `usage_update` says the session has spent (ARCHITECTURE §3.6).
   *
   * The runtime's own charge wins: it is what the account was billed, priced by Vibe at the
   * active model's rates. A runtime that reports none is reconstructed from its cumulative
   * counters at the host's API price, which is a close reading and not the same statement — the
   * whole meter is re-priced at today's rate, so a session that switched model mid-way is charged
   * the new rate for calls the old one made. Nothing is reported for a model with no price, and a
   * free model reports the zero it costs.
   *
   * Every update counts, including the last snapshot of a turn, which Vibe sends
   * fire-and-forget and can land after the answer: it is still the session's newest measurement.
   */
  private bill(entry: Entry, update: Notification): void {
    const before = entry.spend?.usd
    const model = entry.checkedModel ?? ""
    // A model that costs nothing is reported, and reported as nothing: an absence would read as
    // "not measured", which is a different fact from "free".
    if (isFree(model)) {
      entry.spend ??= { usd: 0, reading: 0 }
      this.report(entry, before)
      return
    }
    const charged = costFromUpdate(update)
    if (charged !== undefined) {
      entry.spend = advance(entry.spend ?? NOTHING, charged)
      this.report(entry, before)
      return
    }
    const price = this.options.prices?.price(model)
    if (price === undefined) return
    const counts = countsFromUpdate(update)
    if (counts === undefined) return
    entry.spend = advance(entry.spend ?? NOTHING, apiEquiv(counts, price))
    this.report(entry, before)
  }

  /** Tells a surface that this session's spend moved, and only when it moved (§3.6). */
  private report(entry: Entry, before: number | undefined): void {
    const after = entry.spend?.usd
    if (after === undefined || after === before) return
    if (round(after, 6) === (before === undefined ? undefined : round(before, 6))) return
    this.options.onCost?.(entry.sessionID, after)
  }

  /**
   * Records the delivered count as soon as Vibe shows it took the prompt (§3.1): its
   * first notification that can only follow an accepted prompt is that evidence, so a
   * host that dies later leaves a resumable row instead of a marker nothing can settle.
   * A write that fails changes nothing — the turn's own `persist` retries it and the
   * marker keeps the session refused until then — and `entry.seen` is not moved from
   * here.
   */
  private acknowledge(entry: Entry, live: Live | undefined): void {
    // A turn that is already closing has run (or is running) its own record, and a
    // write issued from here would land after it — on the next turn's row.
    if (live === undefined || live.accepted !== true || live.closing.value || live.acknowledged === true) return
    live.acknowledged = true
    const seen = live.seen
    const vibeSessionId = entry.vibeSessionId
    if (seen === undefined || vibeSessionId === undefined) return
    if (live.messages !== undefined) entry.messages = live.messages
    if (live.covers !== undefined) entry.covers = [...live.covers]
    this.commitWakes(entry, live)
    entry.unverified = undefined
    // The row is built once and what storage took is remembered as the text it took, so the
    // settle can tell a row that says exactly this from one a wake moved (§3.1).
    const row = this.rowOf(entry, vibeSessionId, seen, live.messages)
    live.ack = this.write(entry, row).then(
      () => {
        live.ackRow = JSON.stringify(row)
      },
      () => {},
    )
  }

  /**
   * The titles this plugin is known to have put on a session (§3.3): the one the hook
   * answered with, and the last Vibe title the host applied. A title in neither was
   * written by someone else - the user, or another title model - and stands.
   */
  private ownedTitles(sessionID: string): string[] {
    const written = [this.claimed.get(sessionID), this.adopted.get(sessionID)]
    return [...new Set(written.filter((title): title is string => title !== undefined))]
  }

  /**
   * A title Vibe reported. It is cached for the next title request (and for a
   * regenerated OpenCode title); only a title this plugin wrote is offered to the
   * host, so a user's rename and a non-Vibe title model are never overwritten.
   *
   * The offer carries every title this plugin owns rather than the one it last
   * applied: OpenCode publishes a hook's `result` after the hook returns, so the
   * session can still carry the hook's own title when a Vibe title arrives in that
   * window, and that title is the plugin's to replace too. Carrying both is what
   * keeps the next Vibe title from being refused for good; the cached title itself
   * is offered again by the next title request either way.
   */
  private observeTitle(sessionID: string, title: string): void {
    this.titles.set(sessionID, title)
    const owned = this.ownedTitles(sessionID)
    // Already the plugin's: the host has applied this title, or the hook answered with
    // it, so there is nothing to replace.
    if (owned.includes(title)) {
      this.adopted.set(sessionID, title)
      return
    }
    if (owned.length === 0) return
    void Promise.resolve()
      .then(() => this.options.onTitle?.({ sessionID, title, owned }) ?? false)
      .then((applied) => {
        if (applied) {
          this.adopted.set(sessionID, title)
          return
        }
        // Renamed elsewhere, or the host could not read its session: nothing here is
        // this plugin's to replace any more, so later Vibe titles stay cached only.
        this.claimed.delete(sessionID)
        this.adopted.delete(sessionID)
      })
      .catch(() => {})
  }

  /**
   * Collects the user messages of a `session/load` replay (§3.1). Vibe replays what
   * it emitted, one journal entry under one `messageId`, so consecutive chunks that
   * share an id are one message. A block that is not text says nothing about what the
   * user sent and is ignored.
   */
  private replay(entry: Entry, update: Notification): void {
    if (update.sessionUpdate !== "user_message_chunk") return
    const text = contentOf(update)
    if (text === undefined) return
    const id = typeof update.messageId === "string" ? update.messageId : undefined
    const replayed = (entry.replayed ??= [])
    const ids = (entry.replayedIds ??= [])
    const last = replayed[replayed.length - 1]
    if (last !== undefined && entry.replayId === id) {
      replayed[replayed.length - 1] = last + text
      return
    }
    replayed.push(text)
    ids.push(id)
    entry.replayId = id
  }

  /**
   * Reconciles a row whose in-flight marker outlived its turn (§3.1), on the replay
   * the reopened session just carried. A replay that ends with exactly the message
   * the marker describes proves Vibe took those messages, so the delivered count
   * catches up and this turn continues on that very session. One that ends where the
   * session did before the message proves it never arrived, so it goes out again with
   * the new one. A replay that shows neither is no proof of either — a compacted or
   * trimmed one lacks what would show the message arrived — so the message is never
   * sent again and the caller moves to a seeded session.
   */
  private async confirm(entry: Entry, users: ReadonlyArray<string>, keys: ReadonlyArray<string>): Promise<Verdict> {
    const unverified = entry.unverified
    if (unverified === undefined) return "delivered"
    const { inflight, prior } = unverified
    const last = entry.replayed?.[entry.replayed.length - 1]
    const seeded = users[inflight.count - 1]
    // A row with a delivered count was a follow-up: its payload is the messages the
    // marker added. A row without one describes a seed, whose text is the transcript.
    const payload = prior === undefined ? undefined : users.slice(prior.count, inflight.count)
    // What the marker actually dispatched, when it recorded that. A checkpoint continues the
    // session without adding anything the new request shows — it replaces the visible prefix
    // it opens with — so the messages between the two counts are empty. A catch-up prefixes
    // the payload with text no message holds. In both the payload alone cannot describe the
    // prompt, which is why the marker keeps a hash of what it sent and the replay is compared
    // against that hash — never text — whenever it has one.
    //
    // A seed's text is the transcript it opens with, so the replay proves it by ending with
    // the seed's own tail. A row written before the hash existed has no proof but the payload,
    // and a non-empty one is compared as it always was.
    const proves = (last: string): boolean =>
      payload === undefined
        ? seeded !== undefined && seedEndsWith(last, seeded)
        : inflight.sentHash !== undefined
          ? textHash(last) === inflight.sentHash
          : payload.length > 0 && last === followUp(payload)
    // What that payload added to the history, recomputed from the same prompt: a command
    // turn adds nothing (`start`, `commandPrompt`), every other one adds exactly one user
    // message.
    const command = payload === undefined ? undefined : commandPrompt(payload)
    const adds = command === undefined ? 1 : 0
    // The text alone cannot tell a repeat apart: "Continue" sent twice renders the
    // same, so a replay ending with the *earlier* occurrence would look like proof.
    // So the replay has to show what the payload added as well — and for a command, that
    // is nothing: no history entry exists to end it, only the count it started from.
    const replayed = entry.replayed?.length ?? 0
    const proven =
      extendsDelivered(inflight, keys) &&
      unverified.messages !== undefined &&
      replayed === unverified.messages + adds &&
      (command !== undefined || (last !== undefined && proves(last)))
    if (!proven) {
      // The message never arrived only if the session ends exactly where it did before it:
      // the same count and the same last entry, which a compaction or a trim would change.
      // Every doubt is "unknown": the message is then never sent again (§3.1).
      const unread =
        unverified.messages !== undefined &&
        replayed === unverified.messages &&
        inflight.after !== undefined &&
        inflight.after === entry.tail &&
        command === undefined &&
        (prior === undefined || (inflight.count > prior.count && extendsDelivered(prior, keys)))
      if (!unread) return "unknown"
      await this.unread(entry, unverified)
      return "unsent"
    }
    entry.seen = inflight
    entry.unverified = undefined
    // The journal entry the marker added, by position: a seed is the whole replay,
    // a follow-up is the messages the marker carried, and a command adds no entry.
    if (prior === undefined) entry.covers = [inflight.count]
    else if (entry.covers !== undefined && adds > 0) {
      entry.covers = [...entry.covers, inflight.count - prior.count]
    }
    // The replay proved the marker's messages arrived, so the notification ids
    // that request carried are committed with them.
    // A marker read from a row lists them beside the committed ones; one this process built
    // carries them inside `inflight` alone.
    const committed = entry.wakes
    const delivered = unverified.wakes ?? inflight.wakes
    if (delivered !== undefined && delivered.length > 0) {
      entry.wakes = [...new Set([...(committed ?? []), ...delivered])]
      for (const id of delivered) this.pendingWakes.get(entry.sessionID)?.delete(id)
    }
    const stored = await this.persist(entry, inflight, unverified.messages + adds)
    if (stored !== undefined) {
      // The recovery could not be recorded, so this session is still unproven: the turn
      // must not run on it, and this process keeps reading it as unsettled instead of
      // continuing on a count storage never took.
      entry.seen = undefined
      entry.unverified = unverified
      entry.messages = unverified.messages
      entry.wakes = committed
      throw unrecorded(stored)
    }
    return "delivered"
  }

  /**
   * Takes the marker of a message that never arrived out of storage, before anything is
   * sent: a process that dies between this and the next marker has neither sent it twice
   * nor recorded it as delivered (§3.1).
   */
  private async unread(entry: Entry, unverified: NonNullable<Entry["unverified"]>): Promise<void> {
    if (entry.vibeSessionId === undefined) return
    const seen = entry.seen
    entry.seen = unverified.prior
    entry.messages = unverified.messages
    entry.unverified = undefined
    try {
      await this.write(entry, this.rowOf(entry, entry.vibeSessionId, entry.seen, entry.messages))
    } catch (error) {
      entry.seen = seen
      entry.unverified = unverified
      throw unrecorded(new Error(sanitize(error, 300)))
    }
  }

  /**
   * The background notices an unproven message carried are part of what goes out now, in the
   * message resent or the history seeded, so the prompt that takes it commits them (§3.9).
   */
  private carryWakes(entry: Entry, live: Live, unverified: NonNullable<Entry["unverified"]>): void {
    const committed = new Set(entry.wakes ?? [])
    const owed = (unverified.wakes ?? unverified.inflight.wakes ?? []).filter((id) => !committed.has(id))
    if (owed.length > 0) live.wakes = [...new Set([...(live.wakes ?? []), ...owed])]
  }

  /**
   * Records the messages this turn is about to send, before it sends them (§3.1).
   * The row keeps its delivered count and gains `inflight`, so whoever finds it next
   * cannot assume the request was delivered: only a replay that proves the arrival
   * lets the session continue (`confirm`). A settled turn overwrites it with the
   * delivered count in `persist`, and Vibe's first notification already did.
   */
  private async mark(entry: Entry, delivering: Seen, wakes?: readonly string[], sentHash?: string): Promise<void> {
    if (entry.vibeSessionId === undefined) return
    // The count this request started from: recovery needs it to tell this request
    // apart from an earlier one that carried the same text. The notification ids
    // the request carries travel inside the marker, so a proven recovery commits
    // exactly them (§3.9). `sentHash` stands for the prompt, recorded only when the
    // request adds a journal entry: it is what proves the arrival when the two counts
    // cannot, and it is a hash because a row holds no message text.
    const inflight: Seen & { wakes?: string[]; messages?: number; sentHash?: string; after?: string } = { ...delivering }
    if (wakes !== undefined && wakes.length > 0) inflight.wakes = [...wakes]
    if (entry.messages !== undefined) inflight.messages = entry.messages
    if (sentHash !== undefined) inflight.sentHash = sentHash
    if (entry.tail !== undefined) inflight.after = entry.tail
    const row = this.rowOf(entry, entry.vibeSessionId, entry.seen, entry.messages)
    row.inflight = inflight
    try {
      await this.write(entry, row)
    } catch (error) {
      // Fail closed: nothing is sent, and no child is started for it.
      throw new Refused(
        `vibe-agent: the request could not be recorded before it was sent (${sanitize(error, 200)}), so ` +
          "nothing was sent to Vibe. Send the message again once storage is available.",
      )
    }
  }

  /**
   * Puts the entry back where this turn's prompt found it (§3.1). A request Vibe never
   * admitted delivered nothing, so nothing of it may stay: the counts it advanced, and the
   * notification ids an acknowledgement it provoked committed. Without this the row would
   * claim a message the user never got, and — worse than a wrong count — the next turn
   * would treat that message as sent and never send it.
   *
   * The row itself is put back by `unmark`, which writes the entry this restores.
   */
  private rewind(entry: Entry, live: Live): void {
    const prior = live.prior
    if (prior === undefined) return
    entry.seen = prior.seen
    entry.messages = prior.messages
    entry.covers = prior.covers === undefined ? undefined : [...prior.covers]
    if (live.wakes === undefined || live.wakes.length === 0) return
    // An id this request carried that the row had already committed stays committed; one it
    // did not goes back to the pending set the `context` hook publishes from, because the
    // delivery it was recorded for never happened (§3.9).
    const known = new Set(prior.wakes ?? [])
    const pending = this.pendingWakes.get(entry.sessionID) ?? new Set<string>()
    for (const id of live.wakes) if (!known.has(id)) pending.add(id)
    if (pending.size > 0) this.pendingWakes.set(entry.sessionID, pending)
    entry.wakes = prior.wakes === undefined ? undefined : [...prior.wakes]
  }

  /**
   * Takes back a marker written for a prompt that was never sent (§3.1). The row
   * goes back to the delivered count it had, or is removed when there was none. A
   * clear that fails is left alone: the marker then keeps the session refused,
   * which is the safe reading of a storage domain that will not take the write.
   */
  private async unmark(entry: Entry): Promise<void> {
    if (entry.vibeSessionId === undefined) return
    try {
      // The Vibe session exists whatever the request did, so its id stays: only the
      // counts go back to what they were, and a session that has delivered nothing
      // simply carries neither.
      await this.write(entry, this.rowOf(entry, entry.vibeSessionId, entry.seen, entry.messages))
    } catch {
      // The marker stays, and the session stays refused.
    }
  }

  /**
   * Stores the delivered count and hash (§3.1). The in-memory value moves even when
   * the write fails, so this process stays consistent. What storage still holds is
   * then tried for removal: a mapping that disagrees with what Vibe was delivered
   * would make the next restart resend messages the loaded session already has.
   * When the removal fails as well, the row keeps its in-flight marker and the
   * session is refused in this process and after a restart alike.
   *
   * A row the acknowledgement already wrote exactly is not written again: the
   * admission and the acceptance are the two facts a turn has, and repeating the second
   * one durably would cost a write without recording anything (`live.ackRow`). The
   * comparison is on what the row says, so anything that moved in the meantime — a
   * background result enqueued, a pending id taken up — is written as it always was.
   */
  private async persist(entry: Entry, seen: Seen, messages?: number, live?: Live): Promise<Error | undefined> {
    // Disposal awaits every queued turn, so this write always lands before this
    // generation is gone: a newer one cannot mark the same row in between.
    if (entry.vibeSessionId === undefined) return undefined
    entry.seen = seen
    entry.unverified = undefined
    if (messages !== undefined) entry.messages = messages
    const row = this.rowOf(entry, entry.vibeSessionId, seen, messages)
    if (live !== undefined && JSON.stringify(row) === live.ackRow) return undefined
    try {
      await this.write(entry, row)
      return undefined
    } catch (error) {
      try {
        await this.write(entry, undefined)
      } catch (removal) {
        // Neither the write nor its invalidation holds, so the row still carries
        // the in-flight marker and there is no way to learn what Vibe ran. That is
        // the same fact a restart would find, so it gets the same answer here:
        // this session is refused for good rather than continued on a seeded copy.
        entry.stale = CANNOT_RESUME
        return new Error(
          `vibe-agent: the session mapping for this OpenCode session could not be stored ` +
            `(${sanitize(error, 200)}) or invalidated (${sanitize(removal, 200)}), so automatic resume is unsafe: ` +
            "start a fresh OpenCode session to continue, and treat this one as finished",
          { cause: error },
        )
      }
      return new Error(
        `vibe-agent: the session mapping for this OpenCode session was not stored ` +
          `(${sanitize(error, 300)}), so the next plugin restart starts a fresh Vibe session instead of resuming ` +
          "this one",
        { cause: error },
      )
    }
  }

  /**
   * Compacts the Vibe session to mirror a host compaction (§3.3): a checkpoint the hook did
   * not serve leaves Vibe's history uncompacted, so this asks for the compaction and nothing
   * more. The summary OpenCode stores is its own; Vibe's is Vibe's. A prompt it refuses costs
   * the mirror and not the turn: the session still holds its history, and the next prompt
   * answers from it. A `/compact` past the compact limit ends the child and takes the
   * message's one restart (§3.1), which sends the message without a second mirror; the same
   * checkpoint is not mirrored again in this process.
   */
  private async mirror(client: AcpClient, entry: Entry, sessionId: string, checkpoint: string | undefined): Promise<void> {
    try {
      await client.compact(sessionId, content(COMPACT_COMMAND))
      // Recorded once Vibe took the command, and only then: a refusal that marked the
      // checkpoint done would leave a session that was never compacted standing as one that
      // was, for as long as the host kept showing that checkpoint.
      entry.mirrored = checkpoint
      // The compaction may drop the block the first prompt carried (§3.2).
      this.vibeCompacted(entry)
      this.note("session.compacted", { sessionID: entry.sessionID })
    } catch (error) {
      if (error instanceof StepTimeout) {
        entry.mirrorTimedOut = checkpoint
        // The timed-out `/compact` may still have finished on disk, so the reloaded session
        // may have lost the block the first prompt carried (§3.2).
        this.forgetSystem(entry, "reopened")
        throw error
      }
      this.note("session.compact.failed", { sessionID: entry.sessionID, reason: sanitize(error, 300) })
    }
  }

  private async start(entry: Entry, live: Live, input: RunInput, planned: Plan, restarts: Restarts): Promise<void> {
    // What this turn sends, and the one thing that can still change it: a saved session
    // Vibe will not reopen, which `prepared` replaces with a seed.
    let plan = planned
    const onAbort = () => {
      void this.fence(live, "aborted")
    }
    input.signal.addEventListener("abort", onAbort, { once: true })
    if (input.signal.aborted) onAbort()
    let failure: unknown
    let response: PromptResponse | undefined
    /** The child this turn's prompt went to, so a retirement is visible at settle time. */
    let child: AcpClient | undefined
    try {
      // A lineage restart begins on a child of its own: the old Vibe session's
      // child is retired before the seeded session opens (§3.4). It runs even when
      // the signal was already aborted: `turn` settles the revert mark that forced
      // it only once `start` returns, so an aborted turn that owed a restart must
      // perform it before the fence check below stops the turn without a spawn.
      // A rebuild after a failed undo keeps the stored row until the new session
      // opens, so a failed open leaves the old row and the undo owed (§3.4).
      if (plan.restart) await this.restartForTurn(live, entry, "lineage", plan.rebuild === true)
      // The abort may have arrived while that lineage teardown held the turn: an
      // aborted turn never spawns, so the wait is followed by a fresh check.
      if (live.fenced.value) throw cancelled()
      // Vibe never starts a stdio server again once its connection is gone, so a child without
      // its bridge has no tools for good: the session moves to a new one. The plugin ends this
      // child itself, as the idle clock does, so a load Vibe refuses recovers on a seed (§4.6).
      if (entry.bridgeLost === true) await this.retire(entry, "graceful", true)
      const ready = await this.prepared(entry, live, input, plan, restarts)
      const { client, opened, options } = ready
      plan = ready.plan
      this.attested(entry, options, input)
      // What is still undelivered is derived here, not in `turn`: `confirm` can move
      // the delivered count after that plan was made. A checkpoint stands for every message
      // before it, so what a continuation delivers starts right after it instead.
      const delivered = entry.seen?.count ?? 0
      const undelivered = plan.all.slice(plan.checkpoint ? 1 : delivered)
      // A catch-up prompt carries the turns Vibe missed and then the user messages it has
      // not received; the delta already holds the ones before its own tail. What a
      // checkpoint swallowed is carried ahead of both, in the order the user wrote them.
      const carried = [
        ...plan.behind.map((message) => message.text),
        ...(plan.catchUp === undefined ? undelivered : plan.all.slice(plan.catchUp.users)),
      ]
      // A completion a `parallel` reply already gave Vibe is not sent twice; a new session
      // never had that reply, so its seed keeps it (§4.6).
      if (!plan.seedSession) {
        const fresh = carried.filter((block) => entry.heard?.includes(hash([block])) !== true)
        carried.splice(0, carried.length, ...fresh)
      }
      // The jobs OpenCode listed as running are sent once to a session that continues past the
      // checkpoint, unless the checkpoint itself is what is sent (§3.4).
      let owed = plan.seedSession ? undefined : entry.background
      if (plan.checkpoint) owed = carried.length === 0 ? undefined : backgroundWork(plan.all[0]!)
      // A witnessed checkpoint that swallowed nothing and has no ask after it still has
      // one message to deliver: the checkpoint itself, which is what the host now shows in
      // place of the history Vibe already holds (§3.4). Without it the request adds no user
      // message and could only be refused.
      if (plan.checkpoint && carried.length === 0) carried.push(plan.all[0]!)
      // A command prompt must open with the command for Vibe to run it (§3.2), so it carries
      // no system block; the re-send waits for the prompt after it.
      const command = plan.seedSession ? undefined : commandPrompt(carried)
      const listed = command === undefined && carried.length > 0 ? owed : undefined
      live.background = listed === undefined ? owed : undefined
      if (listed !== undefined) carried.unshift(listed)
      // The system content OpenCode applies on every request reaches Vibe again only when it
      // changed, or when a compaction may have dropped it (§3.2, §3.3).
      const text = this.systemText(entry, live, input.prompt, plan, carried, command)
      // The images of exactly the messages this prompt delivers, and only when the
      // runtime advertised that it takes them (ARCHITECTURE §3.2). It is the same
      // slice as the text above: a new session carries the images of the messages that
      // seeded it, a later turn carries only its own, and a lineage restart starts from
      // a cleared count, so its seed carries the images still visible in the history
      // it re-sends — never one the host has already dropped from that history.
      //
      // A command prompt carries none: the text is the bare command line, so the label
      // that stood for the attachment is gone with the wrapper, and a command handler
      // reads no attachments. A seed keeps them — its text is never a command prompt.
      const from = plan.checkpoint ? 1 : plan.catchUp === undefined ? delivered : plan.catchUp.users
      // Every image this prompt would carry, before the runtime's own per-prompt ceiling.
      // What the ceiling leaves out is named instead of silently dropped, because the
      // message it belonged to is delivered either way.
      const eligible =
        !client.capabilities.image || command !== undefined
          ? []
          : [...plan.behind.flatMap((message) => message.images), ...plan.images.slice(from).flat()]
      const images = eligible.slice(0, MAX_IMAGES_PER_PROMPT)
      for (const extra of eligible.slice(MAX_IMAGES_PER_PROMPT)) {
        this.droppedImage(entry, extra.filename ?? extra.mimeType, `over the ${MAX_IMAGES_PER_PROMPT}-image limit for one prompt`)
      }
      if (text.length === 0) {
        throw new Refused(
          "vibe-agent: this request adds no user message to the conversation, so nothing was sent to Vibe. If the " +
            "previous turn ended with an unknown outcome, send the message again rather than retrying it.",
        )
      }
      // The in-flight marker is durable *before* the prompt leaves, so a host that
      // dies between Vibe accepting these messages and the turn's own bookkeeping
      // leaves a row that says so. A marker that cannot be written fails closed:
      // an admitted prompt whose arrival could not be recorded is exactly the
      // replay this guards against.
      const delivering = seenOf(plan.keys)
      live.seen = delivering
      // A command prompt adds no user message to Vibe's history: the runtime answers it from
      // its own handler, and only a prompt that became a journal entry is what a
      // `session/load` replay carries. The count is what `confirm` proves a stranded marker
      // against, so it stays where the history is — `seen` still advances, because the
      // message was delivered.
      const adds = command === undefined ? 1 : 0
      if (command !== undefined) live.command = true
      live.messages = entry.messages === undefined ? undefined : entry.messages + adds
      // Which journal entry this prompt adds, by position. A command adds none; a seed
      // covers every visible message, and a follow-up covers exactly the ones it carries. A
      // checkpoint covers messages the host no longer shows, so the mapping stops here.
      const added = command === undefined ? undelivered.length : 0
      live.covers =
        plan.seedSession
          ? [plan.all.length]
          : plan.checkpoint || entry.covers === undefined
            ? undefined
            : added === 0
              ? [...entry.covers]
              : [...entry.covers, added]
      // The in-flight marker exactly as `mark` writes it into the row, so the in-memory
      // reading and the durable one agree. `pending` is not part of it: that set lives in
      // `pendingWakes`, and `mark` writes the row's copy from there. What stands for the
      // prompt is its hash (§3.1), and only when the prompt adds a journal entry a replay
      // could end with.
      const sentHash = adds === 0 ? undefined : textHash(text)
      live.marker = {
        inflight: {
          ...delivering,
          ...(live.wakes === undefined || live.wakes.length === 0 ? undefined : { wakes: [...live.wakes] }),
          ...(entry.messages === undefined ? undefined : { messages: entry.messages }),
          ...(sentHash === undefined ? undefined : { sentHash }),
          ...(entry.tail === undefined ? undefined : { after: entry.tail }),
        },
        ...(entry.seen === undefined ? undefined : { prior: entry.seen }),
        ...(entry.messages === undefined ? undefined : { messages: entry.messages }),
      }
      // Where the entry stands before this prompt. `marker` above is the row's shape and
      // only this one carries the ids the row had already committed, which a request Vibe
      // never admitted has to give back (§3.1).
      live.prior = { seen: entry.seen, messages: entry.messages, covers: entry.covers, wakes: entry.wakes }
      // Said before the marker: on a new session that write replaces the only record of the
      // earlier message, so a Stop or a dead host during it must not take the warning (§3.1).
      if (live.unproven === true) this.options.notify?.("warning", unprovenNotice())
      await this.mark(entry, delivering, live.wakes, sentHash)
      try {
        // The mark is the last wait before the prompt, and a cancel can land inside
        // it: nothing is sent then, so the marker must not claim a request was
        // admitted. The attestation is re-asserted across that boundary too — the
        // model, mode and account reads happened before it.
        if (live.fenced.value) throw cancelled()
        this.attested(entry, options, input)
      } catch (error) {
        await this.unmark(entry)
        throw error
      }
      // The child this turn's prompt goes to, so the settle block can tell a kept child
      // from a retired one: `retire` clears the entry's child (§3.6).
      child = client
      // Said only now that the prompt leaves: a turn stopped before this re-sent nothing (§3.4).
      // A session that never received anything had no history to re-send.
      if (entry.unannounced && plan.seedSession) {
        entry.unannounced = undefined
        live.emit({ type: "text", text: NOTICE })
      }
      if (planned.rebuild === true && plan.seedSession) {
        this.rebuilt.delete(entry.sessionID)
        this.options.notify?.("warning", rebuiltNotice())
      }
      const pending = this.dispatch(client, entry, opened.sessionId, content(text, images), live)
      // Dispatched from here on: the prompt is out, but only Vibe's evidence — or its
      // answer — establishes that it was taken, which is what the record follows. A steer
      // recorded before this point is not cancelled here: a cancel now would race the
      // turn's own start and be dropped, so `update` sends it when Vibe shows it is
      // running (§3.5).
      live.delivered = true
      live.pending = pending
      this.armQuiet(live)
      // A prompt the client abandons never answers, so the turn races its own
      // cancellation instead of waiting for a reply that cannot come.
      const settle = pending.then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      )
      const raced = await Promise.race([
        settle,
        live.abandoned.then(() => ({ ok: false as const, error: cancelled() })),
      ])
      // The prompt settled, whether it answered or failed: the silence clock has no turn left
      // to end (§3.1).
      this.stopQuiet(live)
      if (raced.ok) {
        response = raced.value
        // A prompt that answered was taken, whatever it reported: a turn with no
        // text still ran.
        live.accepted = true
      } else throw raced.error
    } catch (error) {
      failure = error
    } finally {
      input.signal.removeEventListener("abort", onAbort)
      // Every terminal path joins the outstanding assertions before anything else.
      await this.joinFibers(live)
      // The acknowledgement's write is joined before this turn records its own: a
      // late one must never land on top of a newer row.
      if (live.ack) await live.ack
      // A request Vibe refused before a turn started never ran — a protocol error, or the
      // stale-turn refusal the resends could not outlast — so its record is taken back
      // rather than counted: the messages stay undelivered and the next attempt sends
      // them. Anything else — an abort, a fence, a child that died — leaves the marker for
      // `confirm` to settle against a replay.
      //
      // That stale-turn refusal is taken back on its own evidence, whatever this turn looks
      // like by then: it is raised before Vibe starts a turn, so the abandoned turn's
      // teardown may have set `accepted` and written a row that claims the message, and
      // neither is true. The entry goes back to where the prompt found it and the row with
      // it, so nothing is recorded as delivered that the next turn would then skip (§3.1).
      const spent = live.delivered && turnStillRunning(failure)
      if (spent) {
        this.rewind(entry, live)
        await this.unmark(entry)
      } else if (live.delivered && live.accepted !== true && !live.fenced.value && refusedBeforeAdmission(failure)) {
        await this.unmark(entry)
      }
      // Anything else that was dispatched without being accepted keeps its marker, and
      // this process has to read it exactly as a restarted one would: `confirm` settles
      // it against a replay before another turn may run.
      else if (live.delivered && live.accepted !== true && live.marker !== undefined) {
        entry.unverified = live.marker
      }
      // A session opened for an unproven message that never got the prompt is let go: the
      // row still holds the old one and its marker, and the next message decides again.
      if (live.unproven === true && !live.delivered) {
        this.dropSession(entry)
        await this.retire(entry, "immediate")
      }
      // An accepted prompt delivered the notification ids it carried: they are
      // committed to the in-memory ledger and persisted with the turn's row. A request
      // taken back above accepted nothing, whatever the teardown made `accepted` say.
      const taken = live.accepted === true && !spent
      if (taken) this.commitWakes(entry, live)
      if (taken && live.covers !== undefined) entry.covers = [...live.covers]
      if (taken) entry.background = live.background
      // The block this prompt carried belongs to the session only when Vibe took the prompt:
      // a refused, fenced or unproven turn left it nothing, so the retry sends it again. The
      // count it was sent at is kept too, so a compaction that landed during the turn is not
      // read as covered by a block sent before it (§3.2, §3.3).
      if (taken && live.system !== undefined) {
        entry.system = live.system.hash
        entry.systemSentAt = live.system.at
        entry.systemNoteOnly = live.system.noteOnly
        if (live.system.resent !== undefined) {
          this.note("system.resent", { sessionID: entry.sessionID, ...live.system.resent })
        }
      }
      // A checkpoint's own turn consumes it: the checkpoint is the head of the delivered
      // lineage now, and what it swallowed has been delivered. The journal stops mapping
      // onto the visible messages at that point — the host dropped the ones the checkpoint
      // replaced — so a later fork or revert seeds instead of cutting (§3.4).
      if (taken && plan.checkpoint) {
        entry.checkpoint = undefined
        entry.covers = undefined
        entry.compactedSeen = undefined
        entry.compacted = undefined
      }
      // The foreign assistant ids this prompt actually carried are recorded only when
      // the prompt was taken: an answer or tool round rendered into a refused request
      // was never delivered to Vibe (§3.4).
      if (taken && plan.foreign.length > 0) {
        entry.foreign = [...new Set([...(entry.foreign ?? []), ...plan.foreign])]
      }
      // What `mark` wrote and the acknowledgement recorded, reused instead of hashing the
      // same lineage keys a second time. `taken` implies it: only the prompt's own answer or
      // an update that follows the dispatch sets `accepted`, and both follow `live.seen`.
      const stored = taken ? await this.persist(entry, live.seen ?? seenOf(plan.keys), live.messages, live) : undefined
      // A fenced turn is not over until its cancellation path has decided whether
      // the child is kept: otherwise the next turn on this session could start
      // while the retirement is in flight and reuse a child being terminated.
      if (live.stop) await live.stop
      // Then, and only then, what the turn counted. Vibe sends `usage_update`
      // fire-and-forget (`vibe/acp/agent.py:1947`), so a snapshot that lands across the
      // fence above is absorbed by `update` while the turn is still the live one; reading
      // it here keeps the finish and the next baseline on that snapshot, and leaves only
      // the synchronous emit between the baseline write and `finished`.
      //
      // A turn that settled for any reason still consumed what Vibe counted: the
      // next turn's delta starts where this one ended (§3.6).
      const cumulative = live.usage
      // The baseline this turn's counters are measured from. A retirement takes the
      // entry's copy away with the child, so `retire` leaves it on the turn (§3.6).
      const baseline = live.baseline ?? entry.baseline
      // The reply holds that turn's own delta, never the session's counters
      // (`vibe/acp/agent.py:1906-1914`), so output is the only number it can speak for — and it
      // is the only measurement of that number when the snapshot has none. A turn after a
      // retirement keeps the final call's prompt from its bracket while the counters it was
      // loaded with said nothing to subtract from, and reporting one without the other drops a
      // number the reply carried (§3.6).
      const reply = countsFromResponse(response?.usage)
      const snapshot = lastCallUsage(cumulative, live.before, live.context, baseline)
      const fromReply = snapshot?.outputTokens.total === undefined ? reply?.output : undefined
      const usage = withOutput(snapshot, fromReply) ?? EMPTY_USAGE
      // What the reply counted is measured from the same cumulative counters as a snapshot,
      // so it is accounted for in the baseline: the snapshot that arrives next then finds
      // those tokens already reported instead of charging them a second time (§3.6).
      const advanced =
        // A baseline with no output counter stays without one: a reply measures one turn, and
        // standing it in for the session's count would turn the first reported total into a delta.
        fromReply === undefined || baseline?.output === undefined
          ? baseline
          : { ...baseline, output: baseline.output + fromReply }
      // A snapshot that omits a counter leaves that counter's baseline where it
      // was, so the omission never becomes a spike in a later turn. Only a child that is
      // still there keeps this turn's counters: a retirement reset the baseline on
      // purpose, and writing a dead child's counters back would override that reset.
      if (child !== undefined && entry.child === child) entry.baseline = carryCounters(cumulative, advanced)
      // The finish is emitted from the state the turn ended in: a fence that raced
      // the closing path still reports a normal stop, never `other`, which OpenCode
      // reads as an unknown finish reason and reports as a provider failure. A fence
      // this plugin had to make over its own violation is that failure, so it says so.
      if (live.violation !== undefined) this.stopped(live, "failed", usage)
      else if (live.fenced.value) this.stopped(live, "cancelled", usage)
      else if (failure !== undefined || stored !== undefined) this.stopped(live, "failed", usage)
      else if (response !== undefined) this.finish(live, usage, response)
      failure ??= stored
      // The allowance this turn spent, read back from the child the prompt went to (§5). The
      // figure only moves when a turn runs, so this reading is what notices the allowance running
      // out and what the next turn's guard reads. A turn that never dispatched has no child to
      // ask, a failed one has nothing to report — Mistral's own refusal is what that turn is, and
      // the reading it left behind is the next turn's to take — and a child that is gone fails
      // the read and keeps the last reading.
      if (child !== undefined && failure === undefined) await this.follow(child, entry, live)
      // Then Mistral's own refusal, when this is the one it made: with the top-up off an
      // exhausted allowance answers the turn with an error that says nothing about the switch
      // that changes it, and that explanation is what the turn fails with.
      if (failure instanceof Error) failure = this.explained(failure, entry)
    }
    this.note("turn.ended", { sessionID: entry.sessionID, fenced: live.fenced.value })
    // A rebuild whose new session never opened keeps the undo owed for another turn (§3.4).
    if (failure !== undefined && planned.rebuild === true && !live.delivered) live.restartFailed = true
    // The stream this turn was given has ended once the sink moved off it: what is thrown
    // below reaches nobody, so the continuation gets it (§4.6). A fence stays silent.
    const lost = live.violation ?? (live.fenced.value ? undefined : failure)
    if (live.emit !== input.emit) entry.failed = lost
    // A fence the user asked for stays silent, which is what makes a cancel silent. One
    // this turn had to make still says why: its violation outlives the fence (D4).
    if (live.fenced.value && live.violation === undefined) return
    if (live.violation !== undefined) throw live.violation
    if (failure !== undefined) throw failure
  }

  /**
   * Everything a prompt needs first: the child, its Vibe session, the bridge, the settings,
   * the account gate and the mirror of a host compaction. A start, load, settings or compact
   * step past its limit ends the child and this is run once more (§3.1). The only prompt sent
   * here is the mirror, and a mirror that timed out is not sent again, so running this again
   * repeats no prompt.
   */
  private async prepared(
    entry: Entry,
    live: Live,
    input: RunInput,
    planned: Plan,
    restarts: Restarts,
  ): Promise<{ client: AcpClient; opened: SessionResponse; options: ReadonlyArray<ConfigOption>; plan: Plan }> {
    let plan = planned
    /** The Vibe session this message found; absent once it has to make one. */
    let saved = entry.vibeSessionId
    /** Why the last child was ended, which ending one over a timeout must not replace. */
    let idled = entry.idleRetired
    for (;;) {
      try {
        let client = await this.connection(entry, live)
        let opened: SessionResponse
        try {
          opened = await this.open(client, entry, live)
        } catch (error) {
          // A saved session Vibe will not reopen — after this plugin ended its child for
          // being idle, or with the journal-poison rejection ("cannot be reconfigured after
          // session creation") whose replay fails identically on every retry, or while
          // another OpenCode process has it open, which lasts until that one goes idle —
          // never recovers by retrying. The turn restarts the lineage and sends the seed a first
          // turn would have sent, the visible history and nothing else, and says what that
          // cost (§3.1, §2.4). A row whose in-flight marker is still unproven keeps its
          // refusal, because a seeded copy would run messages the reopened session may
          // already hold.
          const reopening = entry.vibeSessionId
          const reopen = error instanceof ReopenRefused ? error : undefined
          const cause = reopen?.cause ?? (entry.idleRetired === true ? "idle" : undefined)
          if (reopening === undefined || entry.unverified !== undefined || cause === undefined) throw error
          if (live.fenced.value || error instanceof StepTimeout) throw error
          const reason = reopen?.reason ?? sanitize(error, 300)
          this.note("session.reopen.failed", { sessionID: entry.sessionID, reason })
          this.options.notify?.("warning", replacedNotice(reopening, reason, cause))
          await this.restartForTurn(live, entry, "reopen")
          // The seed has no saved session, and no earlier end of a child left to answer for.
          saved = undefined
          idled = undefined
          plan = asSeed(plan)
          client = await this.connection(entry, live)
          opened = await this.open(client, entry, live)
        }
        // The session is open; the bridge has to have said hello before a
        // prompt can be sent, because that hello is what the tools arrived on (§4.6).
        await this.requireBridge(entry, client, live)
        // A row storage still marks in flight is reconciled against the replay this
        // very load carried, before any setting is written and before anything is sent.
        const unverified = entry.unverified
        if (unverified !== undefined) {
          const verdict = await this.confirm(entry, plan.all, plan.keys)
          if (verdict !== "delivered") this.carryWakes(entry, live, unverified)
          if (verdict === "unsent") {
            // A session that never received anything takes the history as its seed.
            plan =
              unverified.prior === undefined
                ? { ...plan, seedSession: true, foreign: plan.seedForeign }
                : { ...plan, catchUp: plan.resend, foreign: plan.resend?.foreign ?? [] }
          }
          if (verdict === "unknown") {
            // Neither side of the message: the history OpenCode shows seeds a new session.
            // The row keeps the old one until the new marker replaces it.
            this.rebuilt.delete(entry.sessionID)
            live.unproven = true
            await this.restartForTurn(live, entry, "unproven", true)
            saved = undefined
            idled = undefined
            plan = asSeed(plan)
            continue
          }
        }
        const options = await this.control(client, entry, live, input)
        const gated = await this.allowance(client, entry, live, input.model, options)
        // With `allowPayg: false` the guard refuses on a reading whose reset day has passed, and on
        // one with no usage figure (§5). A refused turn earns no follow read, so either would hold for
        // the rest of the session: read again first. A figure the gate has just failed to get is not
        // asked for twice in one turn.
        const missing = !gated && entry.balance?.usage === undefined
        if (this.options.allowPayg === false && (missing || resetPassed(entry.balance))) {
          await this.follow(client, entry, live)
        }
        // The allowance the gate read is what `allowPayg: false` refuses on (§5): after the
        // settings above are written and before anything is sent, so a refused turn dispatches
        // no prompt and leaves no more trace than the gate's own refusal does.
        // A turn stopped during that read is over, and has no refusal to report.
        if (live.fenced.value) throw cancelled()
        this.guard(entry)
        // The mirror of the host's own compaction (§3.3): Vibe compacts the session before
        // this prompt, so what answers is a session that survives the checkpoint instead of
        // one rebuilding its context from the host's summary.
        if (plan.mirror) await this.mirror(client, entry, opened.sessionId, plan.all[0])
        return { client, opened, options, plan }
      } catch (error) {
        if (!(error instanceof StepTimeout) || !(error.step in RESTARTED_STEPS)) throw error
        // A mirror that timed out is not sent again: the retry prepares the same message
        // without it (§3.3).
        if (error.step === "compact") plan = { ...plan, mirror: false }
        // A session made for this message has received no prompt, and Vibe may not reopen
        // one: the next attempt, or the next message, makes its own.
        if (saved === undefined) {
          entry.vibeSessionId = undefined
          entry.messages = undefined
        }
        const closing = this.retire(entry, "immediate")
        entry.idleRetired = idled
        if (live.fenced.value) throw cancelled()
        if (restarts.first !== undefined) throw gaveUp(restarts.first, error)
        restarts.first = error
        this.note("step.restart", { sessionID: entry.sessionID, step: error.step, seconds: error.seconds })
        await closing
        await this.reap(entry)
        if (live.fenced.value || this.disposed || this.closed.has(entry.sessionID)) throw cancelled()
      }
    }
  }

  /**
   * Sends this turn's prompt, and recovers the one refusal that would otherwise wedge
   * the session for good (§3.1). A child killed mid-turn leaves Vibe's own turn
   * running, and the session it is reopened in still reports that turn as active, so
   * every later prompt is refused with the same stale-turn message. Nothing of such a
   * prompt was admitted — Vibe raises before its turn starts — so cancelling the turn
   * nobody is waiting for and sending the identical prompt is safe, and cannot
   * duplicate a user message. The cancel happens once: it starts the turn's teardown,
   * and repeating it cannot end that teardown any sooner. The resends wait it out,
   * because `session/cancel` is asynchronous and Vibe refuses a prompt that arrives
   * before it finishes with the very same message; a refusal that outlasts the bounded
   * waits is the user's to read.
   */
  private async dispatch(
    client: AcpClient,
    entry: Entry,
    sessionId: string,
    prompt: ReadonlyArray<Record<string, unknown>>,
    live: Live,
  ): Promise<PromptResponse> {
    try {
      return await client.prompt(sessionId, prompt)
    } catch (error) {
      // A fenced turn is already being torn down, so its prompt is not resent; any
      // other refusal is what the user has to read.
      if (live.fenced.value || live.violation !== undefined || !turnStillRunning(error)) throw error
      // A refusal is Vibe's answer, so it restarts the silence clock (§3.1).
      this.touchQuiet(live)
      this.note("turn.orphaned", { sessionID: entry.sessionID })
      // A refusal is Vibe's word that no turn started, so no acceptance this turn has read is
      // its own: the teardown of the abandoned turn lands inside a refused attempt, before the
      // refusal answers, and §3.1 drops it only from the refusal onward. Retracting it here is
      // what keeps a steer arriving during the wait from cancelling a turn nothing runs.
      live.accepted = false
      // From here until an attempt is admitted, this session's updates belong to the turn
      // the cancel is ending, not to this one: the runtime forwards a turn no prompt waits
      // on as ordinary updates of the same session (`vibe/acp/agent.py:857-861`), and none
      // of them names the turn it came from, so `update` drops them while this holds (§3.1).
      live.recovering = true
      await client.cancel(sessionId)
      // A stop that landed while the stale turn was being retired fences this turn,
      // so it is not answered with a prompt the user already asked to abandon.
      if (live.fenced.value || live.violation !== undefined) throw error
      // The teardown the cancel started takes a moment, and the prompt that reaches Vibe
      // before it ends is refused the same way, so the resend waits it out. Each attempt
      // follows a bounded wait, and one that a fence ends is not attempted at all. Every
      // refusal is raised before Vibe starts a turn, so no attempt can duplicate the
      // user's message; the last one is thrown once the waits are spent.
      let refusal: unknown = error
      for (const [index, wait] of ORPHAN_BACKOFF_MS.entries()) {
        // The plugin's own wait is not silence from Vibe (§3.1).
        const hold: QuietHold = { kind: "backoff" }
        this.holdQuiet(live, hold)
        try {
          await this.pause(live, wait)
        } finally {
          this.releaseQuiet(live, hold)
        }
        if (live.fenced.value || live.violation !== undefined) throw refusal
        this.note("turn.orphan_retry", { sessionID: entry.sessionID, attempt: index + 1 })
        // Cleared before the resend is issued, never after it resolves: an attempt Vibe
        // admits emits its own updates before it answers, so waiting for the answer would
        // drop the turn that is actually running. A refusal sets it again for the next wait,
        // which is where the teardown keeps arriving — so the only window left is the
        // instant of one refused attempt, and a teardown update that lands inside it is
        // undone with the turn, which is put back to where it stood (§3.1).
        live.recovering = false
        // The resend is the prompt Vibe answers next, so its silence is counted from here.
        this.touchQuiet(live)
        try {
          return await client.prompt(sessionId, prompt)
        } catch (retry) {
          if (live.fenced.value || live.violation !== undefined || !turnStillRunning(retry)) throw retry
          this.touchQuiet(live)
          // This attempt was refused too, so whatever it was read as accepting belongs to the
          // turn being torn down: the same retraction as the first refusal, for the one window
          // §3.1 leaves — the instant of a refused attempt, between its recovery and this.
          live.accepted = false
          live.recovering = true
          refusal = retry
        }
      }
      throw refusal
    }
  }

  /**
   * Waits out one step of a stale turn's teardown, ending the moment this turn is fenced.
   * The wait is polled in slices rather than slept whole, so a stop that lands inside it
   * costs a slice instead of the rest of the backoff (§3.1, §3.5).
   */
  private async pause(live: Live, ms: number): Promise<void> {
    const end = Date.now() + ms
    while (!live.fenced.value) {
      const left = end - Date.now()
      if (left <= 0) return
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(25, left))
        timer.unref?.()
      })
    }
  }

  // -------------------------------------------------------------- connection

  /** Spawns the child on first use and keeps it for later turns (§3.1). */
  private async connection(entry: Entry, live: Live): Promise<AcpClient> {
    // A retirement still in flight owns the old tree: no child starts before it is
    // gone, and the reopened session is loaded in the new one (§3.5).
    if (entry.closing) await entry.closing
    await this.reap(entry)
    // Both waits above can hold the turn for a while, and a fenced entry has no
    // child: without this check the replacement would spawn and wait on a handshake
    // for a turn nobody is waiting for. Nothing starts or is reused past a fence.
    if (live.fenced.value) throw cancelled()
    return this.ensureClient(entry, live)
  }

  /**
   * The child, spawned and initialized if this entry has none. Branch operations
   * need one without a turn (they run from an event), so the spawn lives here
   * rather than in `connection`; the turn path still owns its fence check and
   * passes `live` so a warmed spare can be adopted.
   */
  private async ensureClient(entry: Entry, live?: Live): Promise<AcpClient> {
    const existing = entry.child
    if (existing) return existing
    if (entry.closing) await entry.closing
    await this.reap(entry)
    if (live?.fenced.value === true) throw cancelled()
    const launcher = this.options.launcher
    if (!launcher.binary) {
      throw new Refused(
        "vibe-agent: no `vibe-acp` was found. Set the plugin option `binary` to its absolute path, or " +
          "install the official Vibe runtime so it is on PATH.",
      )
    }
    if (this.disposed || this.closed.has(entry.sessionID)) throw new Refused("vibe-agent: the session is closed")
    // A spare warmed for this very directory is this entry's child, already contained
    // and already initializing: adopting it is what the pre-start is for (§3.1). A branch
    // operation runs with no turn, so it spawns its own child rather than adopting one.
    const bypassSpare = this.spare?.reconnecting.has(entry.sessionID) === true
    if (live !== undefined && !bypassSpare) {
      const adopted = await this.adopt(entry, live)
      if (adopted !== undefined) return adopted
    }
    const client = AcpClient.start({
      binary: launcher.binary,
      args: launcher.args,
      cwd: entry.cwd,
      env: launcher.env,
      containment: launcher.containment ?? this.options.containment,
      owner: this.owner,
      seam: launcher.seam,
      onUpdate: (notification) => this.update(entry, notification.sessionId, notification.update),
      onRetrying: (notice) => this.retrying(entry, notice),
      onPermission: (request) => this.permission(entry, request),
      onElicitation: (request, signal) => this.elicitation(entry, request, signal),
      limit: this.options.limit,
      onSlow: this.options.onSlow,
    })
    entry.child = client
    this.note("child.started", { sessionID: entry.sessionID })
    // The child's own exit goes through the same retirement as every other end.
    client.onExit(() => this.exited(entry, client))
    // The form surface is asked for after the spawn, never before it: the runtime's
    // cold start (seconds) and the surface's discovery (milliseconds, more when the
    // host's service is slow) run beside each other, and the capability is only
    // needed in the handshake below (§3.1, §4.7).
    const forms = await this.formSurface(entry.sessionID)
    client.advertiseElicitation(forms !== undefined)
    try {
      await client.initialize("start")
    } catch (error) {
      await this.retire(entry, "immediate")
      throw error
    }
    entry.forms = this.settledForms(entry, client, forms)
    // The child is established, so this turn's directory is where this instance is serving: the
    // idle spare follows it (§3.1). Never before that point — a spare warmed beside a spawn that
    // then fails its handshake would be a second process next to a refusal. A reconnect keeps
    // the unassigned worker where it is for other conversations. Otherwise the directory is
    // kept even when no spare is wanted yet: a deferred ask will warm this place.
    if (!bypassSpare) {
      this.spawned = entry.cwd
      this.followSpare(entry.cwd)
    }
    return client
  }

  /**
   * Keeps the one spare where sessions actually spawn (§3.1). A session whose directory has no
   * spare spawns — and this is what keeps the next one from having to: a spare warmed for another
   * directory is ended through the same termination a session's child gets, and one is started for
   * the directory that just spawned once that teardown has settled. A spare that exits, or whose
   * handshake fails, is not replaced here: that is the next real spawn's job, so a runtime that
   * keeps dying is not restarted in a loop.
   */
  private followSpare(cwd: string): void {
    if (!this.spareWanted) return
    const spare = this.spare
    if (spare !== undefined && !sameDirectory(spare.cwd, cwd)) {
      this.stopSpareIdle(spare)
      this.spare = undefined
      this.note("child.spare-retired", { cwd: spare.cwd, for: cwd })
      this.displace(spare, cwd)
      return
    }
    this.warm(cwd)
  }

  /**
   * Ends a displaced spare and starts the replacement only after its close has settled, either
   * outcome (§3.1, §3.5): two trees standing beside each other for as long as a teardown takes is
   * what one idle child is not. The wait costs the turn nothing — its spawn already returned — and
   * it is the same wait a session's next child takes on `entry.closing`.
   */
  private displace(spare: Spare, cwd: string): void {
    const closing = this.endSpare(spare)
    this.displaced = closing
    void closing.then(() => {
      if (this.displaced === closing) this.displaced = undefined
      // An ask that arrived during the gap is answered here, out of the directory the last spawn
      // left behind, and never beside the tree this close was ending.
      this.warm(cwd)
    })
  }

  /**
   * Starts one spare child for `cwd`, so the first turn of a session there does not wait
   * for the runtime to boot (§3.1). Nothing happens while this instance already holds a
   * spare, after dispose, or with no runtime to start.
   *
   * `cwd` is where the ask came from — the location's directory, at activation — and a child
   * this instance spawned since then is where its sessions actually are, so that directory wins:
   * a catalogue refresh can defer the ask until after a first turn has spawned elsewhere (§3.1).
   * An ask that arrives while a displaced spare is still closing starts nothing either; that
   * close's continuation warms the place above instead, so the instance never holds two.
   *
   * The child is contained by `AcpClient.start` before anything is sent, exactly as a
   * spawned child is, and `stopAll(this.owner)` in `dispose` ends it. A child that cannot
   * be contained is refused and killed there (§3.5); that refusal takes the spare with it
   * and nothing else, because the pre-start is an optimisation — the turn that needs a
   * child meets the same refusal itself, and it is the one that must fail closed.
   */
  warm(cwd: string): void {
    // The call is the ask (`prestart`), so an instance that never gets one starts no spare
    // anywhere: `followSpare` reads this.
    this.spareWanted = true
    // Where the sessions actually are, once one has spawned here. The ask names the location's
    // directory, and a deferred one can arrive after a first turn spawned somewhere else (§3.1).
    const place = this.spawned ?? cwd
    // A displaced spare's tree is still being closed. This ask is answered by that close's own
    // continuation, which reads `spawned` then: starting here would stand a second idle child
    // beside the one being ended, and the continuation is what keeps it to one.
    if (this.displaced !== undefined) return
    const launcher = this.options.launcher
    if (this.spare !== undefined || this.disposed || launcher.binary === undefined) return
    // Declared before the client so its callbacks can name it: they read `spare.target`,
    // which adoption sets, and do nothing until it is.
    let spare: Spare | undefined
    try {
      const client = AcpClient.start({
        binary: launcher.binary,
        args: launcher.args,
        cwd: place,
        env: launcher.env,
        containment: launcher.containment ?? this.options.containment,
        owner: this.owner,
        seam: launcher.seam,
        limit: this.options.limit,
        onSlow: this.options.onSlow,
        onUpdate: (notification) => {
          const target = spare?.target
          if (target !== undefined) this.update(target, notification.sessionId, notification.update)
        },
        onRetrying: (notice) => {
          const target = spare?.target
          if (target !== undefined) this.retrying(target, notice)
        },
        onPermission: (request) => {
          const target = spare?.target
          // A spare opens no session, so an ask on one names no session of ours: it is
          // cancelled rather than answered for some other entry. The fixture never asks
          // before adoption, so no test reaches this branch — it is here because a
          // `session/request_permission` needs an answer, and Vibe could send one at any
          // time, including while the spare is still initializing.
          return target === undefined ? Promise.resolve<PermissionAnswer>("cancelled") : this.permission(target, request)
        },
        onElicitation: (request, signal) => {
          const target = spare?.target
          // The same reading as the permission answer above, for the capability this
          // child advertised in its own handshake: an ask before adoption has no entry
          // to create a form for, so it is declined. After adoption it is the session's,
          // and `entry.forms` travelled with the child that answered here.
          return target === undefined
            ? Promise.resolve<CreateElicitationResponse>({ action: "decline" })
            : this.elicitation(target, request, signal)
        },
      })
      // The spare's capability is settled while it boots, exactly as a session's is
      // (§4.7): the surface is asked for after the spawn, so its discovery never delays
      // the runtime's cold start, and the adopter reads what this child really advertised.
      const ready = this
        .formSurface(undefined)
        .then(async (found) => {
          client.advertiseElicitation(found !== undefined)
          await client.initialize("start")
          if (found !== undefined && !client.elicitationOn()) {
            this.note("elicitation.refused", { cwd: place })
            return undefined
          }
          return found
        })
        .then((advertised) => {
          // A spare has no entry yet; what it advertised travels with it to the adopter.
          if (spare !== undefined) spare.forms = advertised
        })
      // An adopted spare's failure is reported by `adopt`; one still in the slot has
      // nobody to read it, and a child that never started never emits an exit, so the
      // slot would stay occupied forever: it is cleared and reported here, once.
      void ready.catch((error) => {
        const held = spare
        if (held === undefined || this.spare !== held) return
        this.spare = undefined
        this.stopSpareIdle(held)
        this.note("child.spare-failed", {
          cwd: held.cwd,
          reason: error instanceof Error ? error.message : String(error),
        })
        void this.endSpare(held)
      })
      spare = { client, cwd: place, ready, reconnecting: new Set() }
      this.spare = spare
      this.armSpareIdle(spare)
      this.note("child.warmed", { cwd: place })
      client.onExit(() => this.spareExited(client))
    } catch (error) {
      this.note("child.spare-failed", { cwd: place, reason: error instanceof Error ? error.message : String(error) })
    }
  }

  /**
   * Reopens this entry's Vibe session just to read its journal ids. A fork or a
   * revert needs the id Vibe gave a user message, and 3.2.0 does not echo live
   * prompts to a non-VS-Code client (`vibe/acp/agent.py:964-1000`); `session/load`
   * is the only protocol read that carries them. The session is idle when the
   * event runs, so reopening it here is safe and leaves it usable.
   *
   * The child is retired first. Vibe 3.2.0 keeps every `session/load` wrapper
   * subscribed to the session id, and `session/close` only closes the newest one,
   * so a second load in the same child would make every later notification
   * arrive once per wrapper. A fresh child has exactly the wrapper this load
   * creates, and its replay is still the same durable journal.
   */
  private async refreshReplay(entry: Entry, client: AcpClient): Promise<AcpClient> {
    if (entry.vibeSessionId === undefined) return client
    if (entry.child === client) {
      await this.retire(entry, "immediate")
      client = await this.ensureClient(entry)
    }
    entry.loading = true
    entry.replayed = []
    entry.replayedIds = []
    entry.replayId = undefined
    entry.tail = ""
    try {
      const loaded = await client.loadSession("load", entry.vibeSessionId, entry.cwd, this.bridge?.servers(entry.sessionID) ?? [])
      this.trust(entry, loaded)
      entry.options = loaded.configOptions ?? []
      entry.messages = entry.replayed?.length ?? 0
    } catch (error) {
      // The replacement child has no session open, so the old options no longer
      // describe anything this entry may reuse. Dropping them sends the next turn
      // through `open`, which loads the session again; keeping them would prompt an
      // id this child never loaded.
      entry.options = undefined
      entry.pinned = undefined
      entry.checkedModel = undefined
      entry.replayed = undefined
      entry.replayedIds = undefined
      entry.replayId = undefined
      // A child whose load failed may have left a wrapper behind; retiring it is the
      // one way to be sure the next turn opens exactly one. The next turn spawns a
      // replacement and loads the session again.
      await this.retire(entry, "immediate")
      throw error
    } finally {
      entry.loading = false
    }
    return client
  }

  /**
   * Adopts the spare for this entry, or answers `undefined` when there is nothing this
   * session may take (§3.1): a spare warmed for another directory, one that already
   * exited, and one whose handshake failed all leave the turn to spawn as it always did.
   * A spare that is still initializing is awaited rather than skipped, so a turn that
   * arrives during its cold start never starts a second process beside it.
   */
  private async adopt(entry: Entry, live: Live): Promise<AcpClient | undefined> {
    const spare = this.spare
    if (spare === undefined || !sameDirectory(spare.cwd, entry.cwd)) return undefined
    // It is this entry's child from here: a fence during the handshake retires it with
    // `entry.child`, exactly as it retires a freshly spawned one. The child is a session's from
    // here too, so the spare's clock stops before the handshake is awaited.
    this.stopSpareIdle(spare)
    this.spare = undefined
    spare.target = entry
    entry.child = spare.client
    spare.client.onExit(() => this.exited(entry, spare.client))
    try {
      await spare.ready
    } catch (error) {
      // The handshake is the spare's problem, never the turn's: it is discarded and the
      // session spawns as before. Its tree is ended first, because containment is not the
      // soft part (§3.5).
      this.note("child.spare-failed", {
        sessionID: entry.sessionID,
        reason: error instanceof Error ? error.message : String(error),
      })
      await this.retire(entry, "immediate")
      // Containment is the one thing a spare never softens (§3.5): a tree that cannot be
      // proven gone refuses the replacement instead of starting beside it.
      await this.reap(entry)
      if (live.fenced.value) throw cancelled()
      // A turn that waited on a handshake past its limit has had its first attempt (§3.1).
      if (error instanceof StepTimeout) throw error
      return undefined
    }
    // The spare settled this in its own handshake, before it had an entry to hand it to.
    entry.forms = spare.forms
    this.note("child.adopted", { sessionID: entry.sessionID })
    // One behind it, so the next session's first turn is warm too.
    this.warm(entry.cwd)
    return spare.client
  }

  /** A spare that exits before adoption is dropped: the next turn spawns as usual. */
  private spareExited(client: AcpClient): void {
    const spare = this.spare
    if (spare?.client !== client) return
    this.stopSpareIdle(spare)
    this.spare = undefined
    this.note("child.spare-exited", { cwd: spare.cwd })
    void this.endSpare(spare)
  }

  /**
   * Ends one spare's tree, the way a session's child is retired (§3.5): a dead child can still
   * leave a tree behind, and one this instance will not adopt is a tree it has to end. The
   * outcome is reported as a session's is, so a teardown that cannot be confirmed is visible
   * wherever it happens.
   *
   * The answer is that teardown, settled either way, so a caller that must not start a
   * replacement beside it can wait: a pile of trees that could not be confirmed is still more
   * than the one idle child this instance keeps, and two starting at once only obscures it.
   */
  private endSpare(spare: Spare): Promise<void> {
    spare.client.terminate()
    return spare.client.close().then(
      (teardown) => {
        if (!teardown.confirmed) this.note("teardown.unconfirmed", { cwd: spare.cwd, note: teardown.note })
      },
      () => this.note("teardown.unconfirmed", { cwd: spare.cwd, note: "the close call threw" }),
    )
  }

  /**
   * Puts a spare on the clock a session's child already sits on (§3.1): the same `idleTimeout`,
   * off when it is unset or `0`. A spare nobody adopts is the most idle child there is, and one
   * is kept per activated location, so without this an app with many locations holds a
   * `vibe-acp` per location for as long as it runs.
   */
  private armSpareIdle(spare: Spare): void {
    const timeout = this.options.idleTimeoutMs
    if (timeout === undefined || timeout <= 0) return
    const timer = setTimeout(() => {
      spare.idle = undefined
      this.retireSpareIdle(spare)
    }, timeout)
    // A clock is never a reason for the host to stay up, exactly as a session's is not.
    timer.unref?.()
    spare.idle = timer
  }

  /** Clears a spare's clock. Safe on one that has none, so every end of the slot may call it. */
  private stopSpareIdle(spare: Spare): void {
    if (spare.idle === undefined) return
    clearTimeout(spare.idle)
    spare.idle = undefined
  }

  /**
   * Ends a spare whose clock ran out, through the same contained teardown a session's child gets
   * (§3.1, §3.5). The slot is read again here, because the clock fires on its own schedule: a
   * spare a turn adopted in the meantime is that session's child, and one already displaced is
   * being closed by its own continuation.
   *
   * Nothing is warmed behind it. The next request in that location spawns a child, or asks for a
   * spare again, exactly as it does after a spare that exited: one that armed a replacement here
   * would rebuild the pile this clock exists to end.
   */
  private retireSpareIdle(spare: Spare): void {
    if (this.disposed || this.spare !== spare) return
    this.spare = undefined
    this.note("child.spare-idle-retired", { cwd: spare.cwd })
    void this.endSpare(spare)
  }

  /**
   * Records what a `session/new` or `session/load` answer said about the directory's
   * trust, and says it once so the instruction strip's decision is traceable (§3.2). The
   * answer replaces the one before it, including with `undefined`: a later answer that
   * reports nothing is not the earlier answer's status carried forward.
   */
  private trust(entry: Entry, response: SessionResponse): void {
    entry.trust = workspaceTrust(response)
    this.note("session.trust", { sessionID: entry.sessionID, status: entry.trust ?? "unreported" })
  }

  /**
   * Opens the ACP session: `session/new` for a session this plugin has not seen,
   * `session/load` for one it has (ARCHITECTURE §3.1). The replay a load carries is
   * suppressed; its cumulative usage becomes the baseline (§3.6).
   */
  /**
   * The one fence over the bridge (§4.6): every tool the model has is an
   * `mcp_opencode_host.*` tool, so a bridge that never said hello leaves the session with none.
   * The wait is bounded at the grace and paid once per session — Vibe can answer before its
   * background MCP discovery spawns the bridge, so the hello is not ordered against that answer
   * — and a miss refuses that turn and retires the child, so the next turn opens a new one with
   * a wait of its own. A fence ends the wait as the cancellation it is, and a retirement wakes
   * it so only the child that is still current is refused.
   */
  private async requireBridge(entry: Entry, client: AcpClient, live: Live): Promise<void> {
    if (this.hellos.has(entry.sessionID)) return
    const grace = this.options.bridgeHelloGraceMs ?? BRIDGE_HELLO_GRACE_MS
    await new Promise<void>((resolve) => {
      const waiter = () => {
        clearTimeout(timer)
        if (this.helloWaiters.get(entry.sessionID) === waiter) this.helloWaiters.delete(entry.sessionID)
        resolve()
      }
      const timer = setTimeout(waiter, grace)
      timer.unref?.()
      this.helloWaiters.set(entry.sessionID, waiter)
    })
    if (live.fenced.value) throw cancelled()
    // A child that exited or was replaced while the wait ran leaves this turn to fail on the
    // dead pipe, never as a bridge refusal, and the replacement waits for a hello of its own.
    if (entry.child !== client) return
    if (this.hellos.has(entry.sessionID)) return
    // A child whose bridge stayed silent never gets its tools: kept, it would refuse every retry.
    await this.retire(entry, "immediate")
    throw this.refuseBridge("the bridge did not say hello after `session/new`")
  }

  /** Wakes the one turn of this session waiting for the bridge's hello, if one is. */
  private wakeHello(sessionID: string): void {
    const waiter = this.helloWaiters.get(sessionID)
    if (waiter === undefined) return
    this.helloWaiters.delete(sessionID)
    waiter()
  }

  /**
   * A fail-closed refusal: the sentence as the stream error a user reads, and the same one as
   * a toast, whose line drops the marker only a log line would repeat (§3.11).
   */
  private refuse(text: string): Refused {
    const refusal = new Refused(text)
    this.options.notify?.("error", text, refusedLine(text))
    return refusal
  }

  /** The refusal a turn earns when the bridge cannot serve it. */
  private refuseBridge(cause: string): Refused {
    return this.refuse(bridgeRefusal(cause))
  }

  private async open(client: AcpClient, entry: Entry, live?: Live): Promise<SessionResponse> {
    // Already open in this child: a later turn reuses it as it is (§3.1). A session
    // whose marker still has to be settled is the exception — that needs the replay, so
    // it is reopened rather than trusted, exactly as a restarted host would find it.
    if (entry.options !== undefined && entry.vibeSessionId !== undefined && entry.unverified === undefined) {
      this.note("session.reused", { sessionID: entry.sessionID })
      return { sessionId: entry.vibeSessionId, configOptions: entry.options ?? [] }
    }
    if (entry.vibeSessionId === undefined) {
      // The host-tool bridge is declared here when the option is on; otherwise
      // the wire is exactly what it always was: `mcpServers: []`.
      const servers = this.bridge?.servers(entry.sessionID) ?? []
      const created = await client.newSession("start", entry.cwd, servers)
      this.trust(entry, created)
      entry.vibeSessionId = created.sessionId
      // A new session has consumed nothing and accepted nothing: those are known
      // zeros, not unknowns, so the first call still has a bracket to measure
      // against and the first marker a count to start from.
      entry.baseline = { input: 0, cached: 0, output: 0 }
      entry.messages = 0
      entry.tail = ""
      entry.options = created.configOptions ?? []
      this.note("session.created", { sessionID: entry.sessionID })
      this.logBridged(entry)
      return created
    }
    const sessionId = entry.vibeSessionId
    entry.loading = true
    // The replay this load carries is the only evidence a stranded marker can be
    // reconciled against, so what it says about the user's messages is collected
    // from here on instead of dropped (`replay`).
    entry.replayed = []
    entry.replayedIds = []
    entry.replayId = undefined
    entry.tail = ""
    // A reopened session carries its saved pins into the next turn boundary, not
    // into this snapshot: nothing here is a write this child has made (§3.2).
    entry.pinned = undefined
    try {
      const loaded = await client.loadSession("load", sessionId, entry.cwd, this.bridge?.servers(entry.sessionID) ?? [])
      // The latest answer is the word, whether or not it reports anything: a load that
      // carries no `_meta` clears a status an earlier answer gave (§3.2).
      this.trust(entry, loaded)
      entry.options = loaded.configOptions ?? []
      // The whole history is replayed, one user message per accepted prompt, so it is
      // also the count — the only place a row written before the count was kept can
      // learn it.
      if (entry.messages === undefined) entry.messages = entry.replayed?.length
      this.note("session.loaded", { sessionID: entry.sessionID })
      this.logBridged(entry)
      return { ...loaded, sessionId }
    } catch (error) {
      if (live?.fenced.value === true) throw cancelled()
      // A slow load says nothing about the saved session, which is kept (§3.1).
      if (error instanceof StepTimeout) throw error
      throw loadFailure(sessionId, error)
    } finally {
      entry.loading = false
    }
  }

  /** Forgets everything this entry knows about its Vibe session, which is no longer the session to use. */
  private dropSession(entry: Entry): void {
    entry.vibeSessionId = undefined
    entry.seen = undefined
    entry.messages = undefined
    entry.tail = undefined
    entry.covers = undefined
    entry.foreign = undefined
    entry.unverified = undefined
    entry.stale = undefined
    entry.replayed = undefined
    entry.replayedIds = undefined
    entry.replayId = undefined
    this.forgetSystem(entry)
    // A checkpoint is a fact about the session being dropped: the seeded session carries
    // the host's text as a prompt instead, and is compacted for none of it (§3.4).
    entry.checkpoint = undefined
    entry.background = undefined
    entry.mirrored = undefined
    entry.compactedSeen = undefined
    entry.compacted = undefined
  }

  /**
   * A lineage change: the stored mapping is dropped and the child that served it is
   * retired, so the seeded session starts on a child that has seen nothing (§3.4). A
   * `reopen` reason is the same drop for a Vibe session the runtime will not load again:
   * the seeded session starts over from the history OpenCode still shows (§3.1).
   * `keepRow` leaves the stored row naming the old Vibe session until `session/new`
   * opens the replacement, so a start that never opens it leaves the row and the undo
   * owed (§3.4).
   */
  private async restart(
    entry: Entry,
    reason: "lineage" | "reopen" | "unproven" = "lineage",
    keepRow = false,
  ): Promise<void> {
    this.note("session.restarted", { sessionID: entry.sessionID, reason })
    // A reopen carries its own warning, which covers any restart still unannounced.
    entry.unannounced = reason === "lineage" && (entry.unannounced === true || (entry.seen?.count ?? 0) > 0)
    this.dropSession(entry)
    if (!keepRow) {
      try {
        await this.write(entry, undefined)
      } catch (error) {
        throw new Error(
          `vibe-agent: the dropped session mapping could not be removed ` +
            `(${sanitize(error, 300)}), so the next turn would reopen the old Vibe session`,
          { cause: error },
        )
      }
    }
    await this.retire(entry, "graceful")
  }

  /**
   * Runs one restart for this turn. A throw leaves the stored row behind after the
   * mapping was cleared; a fenced turn swallows it, so the failure stays on `live`
   * for `turn` to keep the revert mark until a later turn restarts.
   */
  private async restartForTurn(
    live: Live,
    entry: Entry,
    reason: "lineage" | "reopen" | "unproven" = "lineage",
    keepRow = false,
  ): Promise<void> {
    try {
      await this.restart(entry, reason, keepRow)
    } catch (error) {
      live.restartFailed = true
      throw error
    }
  }

  // ------------------------------------------------------------------ controls

  /**
   * model, then thinking, then mode, each checked against the answer Vibe returns
   * and the whole snapshot verified afterwards (§3.2). The last full snapshot is
   * verified as a whole, because a later write can carry an earlier one away (a
   * mode switch re-selects a profile's model). Any doubt about what the session
   * now holds retires the child and drops the cached options, so the next turn
   * re-applies every setting from scratch instead of trusting half a sequence.
   */
  private async control(client: AcpClient, entry: Entry, live: Live, input: RunInput): Promise<ReadonlyArray<ConfigOption>> {
    try {
      let current = entry.options ?? []
      const pinned = entry.pinned
      const { signal } = input
      current = await this.select(client, entry, live, current, "model", input.model, pinned?.model === input.model, signal)
      if (input.thinking !== undefined) {
        current = await this.select(
          client,
          entry,
          live,
          current,
          levelId(current),
          input.thinking,
          pinned?.model === input.model && pinned.thinking === input.thinking,
          signal,
        )
      }
      // The mode is the session's own: a matching value needs no write.
      current = await this.select(client, entry, live, current, "mode", parseMode(input.mode), true, signal)
      this.verify(current, input)
      return current
    } catch (error) {
      entry.options = undefined
      await this.retire(entry, "immediate")
      throw error
    }
  }

  /** The whole effective snapshot, checked against what the turn asked for (§3.2). */
  /**
   * What the prompt is admitted on: the attestation the account reads made, checked
   * against the settings Vibe last reported. An unsolicited profile switch that
   * landed while a write or a read was pending drops it, and nothing is sent.
   */
  private attested(entry: Entry, options: ReadonlyArray<ConfigOption>, input: RunInput): void {
    const latest = entry.options ?? options
    if (option(latest, "model")?.currentValue !== option(options, "model")?.currentValue) {
      entry.checkedModel = undefined
    }
    try {
      this.verify(latest, input)
    } catch (error) {
      entry.options = undefined
      entry.pinned = undefined
      throw error
    }
    if (entry.checkedModel === undefined) {
      throw new Refused(
        "vibe-agent: Vibe switched the active model while the account was being checked, so nothing was sent. " +
          "Send the message again; the next turn re-applies the chosen model and re-checks the account.",
      )
    }
  }

  private verify(options: ReadonlyArray<ConfigOption>, input: RunInput): void {
    const wanted: Array<readonly [string, string]> = [
      ["model", input.model],
      ["mode", parseMode(input.mode)],
    ]
    if (input.thinking !== undefined) wanted.push([levelId(options), input.thinking])
    for (const [configId, value] of wanted) {
      const effective = option(options, configId)?.currentValue
      if (effective === value) continue
      throw new Refused(
        `vibe-agent: Vibe's final settings report the effective ${configId} option as ` +
          `${typeof effective === "string" ? `"${effective}"` : "unknown"} instead of "${value}", so the request ` +
          "is refused rather than run on a setting the user did not choose.",
      )
    }
  }

  /**
   * Writes one option and requires the answer to confirm it. `settled` says a
   * matching value needs no write: true for the mode, which is the session's own,
   * and for a model or level this session already wrote. Before 3.2.5 Vibe keeps model and
   * thinking in the shared user configuration, so a session that never wrote a
   * field inherits whatever another process saved there, and that pick can move
   * before this turn runs (§3.2, §6).
   */
  private async select(
    client: AcpClient,
    entry: Entry,
    live: Live,
    options: ReadonlyArray<ConfigOption>,
    configId: string,
    value: string,
    settled: boolean,
    signal: AbortSignal,
  ): Promise<ReadonlyArray<ConfigOption>> {
    if (settled && option(options, configId)?.currentValue === value) return options
    if (live.fenced.value) throw cancelled()
    let response
    try {
      response = await client.setConfigOption("settings", entry.vibeSessionId ?? "", configId, value, {
        signal,
        stopped: () => live.fenced.value,
        onRetry: (attempt, delayMs) =>
          this.note("config.retry", { sessionID: entry.sessionID, configId, value, attempt, delayMs }),
      })
    } catch (error) {
      if (live.fenced.value) throw cancelled()
      if (error instanceof StepTimeout) throw error
      throw new Refused(
        `vibe-agent: Vibe rejected the ${configId} option "${value}", so the request is refused ` +
          `(${sanitize(error, 300)})`,
      )
    }
    const next = response.configOptions ?? undefined
    const effective = next === undefined ? undefined : option(next, configId)?.currentValue
    // The answer has to confirm the write: a missing effective value is as
    // unverified as a different one, and neither may run a request (§3.2).
    if (next === undefined || effective !== value) {
      throw new Refused(
        `vibe-agent: Vibe reports the effective ${configId} option as ` +
          `${typeof effective === "string" ? `"${effective}"` : "unknown"} after selecting "${value}", ` +
          "so the request is refused rather than run on a setting the user did not choose.",
      )
    }
    this.note("config.selected", { sessionID: entry.sessionID, configId, value })
    entry.options = next
    this.own(entry, configId, value, options, next)
    return next
  }

  /**
   * What a confirmed write leaves this session owning (§3.2). A model write pins
   * the model and no level: the level reported for a model this session has not
   * written yet may be inherited, so it is written before it can be skipped. A
   * level write pins only when it landed on the model the session was running;
   * otherwise the model moved under it and the session owns nothing.
   */
  private own(
    entry: Entry,
    configId: string,
    value: string,
    before: ReadonlyArray<ConfigOption>,
    after: ReadonlyArray<ConfigOption>,
  ): void {
    if (configId === "model") {
      entry.pinned = { model: value }
      return
    }
    if (configId !== levelId(after)) return
    const active = option(after, "model")?.currentValue
    const previous = option(before, "model")?.currentValue
    entry.pinned =
      typeof active === "string" && active === previous ? { model: active, thinking: value } : undefined
  }

  /**
   * The account read before the first prompt of each Vibe session and after any effective model
   * change (§5). It runs after the model selection, so the answer describes the session's active
   * model. It refuses nothing: a read that fails leaves no usage figure, which only
   * `allowPayg: false` acts on. Answers whether it read the account on this call.
   */
  private async allowance(
    client: AcpClient,
    entry: Entry,
    live: Live,
    model: string,
    options: ReadonlyArray<ConfigOption>,
  ): Promise<boolean> {
    const effective = option(options, "model")?.currentValue
    const key = typeof effective === "string" && effective.length > 0 ? effective : model
    if (entry.checkedModel === key) return false
    // An earlier figure is dropped first: it may be another account's, and `allowPayg: false`
    // must not pass on it.
    entry.balance = undefined
    try {
      this.record(entry, balanceOf(await this.readAccount(client, entry.vibeSessionId ?? "")))
      this.note("allowance.checked", { sessionID: entry.sessionID, model: key })
    } catch (error) {
      if (live.fenced.value) throw cancelled()
      this.note("allowance.unread", { sessionID: entry.sessionID, reason: sanitize(error, 400) })
    }
    entry.checkedModel = key
    return true
  }

  /** One `account/read`, bounded by `ACCOUNT_READ_MS`. */
  private async readAccount(client: AcpClient, sessionId: string): Promise<Record<string, unknown>> {
    const read = client.readAccount(sessionId)
    if (await settles(read, this.options.accountReadMs ?? ACCOUNT_READ_MS)) return read
    throw new Error("vibe-acp did not answer _account/read in time")
  }

  /**
   * Keeps the reading one account answer produced, and reports the crossing it shows (§5). Both
   * readings go through here — the gate's, and the one after a turn — so a session that opens
   * past the allowance is noticed as well as one that crosses it, and the notice itself stays
   * once per period.
   *
   * Under `allowPayg: false` the last answer is the one that counts, so the limit never passes on
   * a figure that may be another account's. Otherwise a reading with no usage figure and no other
   * plan leaves the earlier one, whose reset day `explained` still names.
   */
  private record(entry: Entry, balance: Balance): void {
    const silent = balance.usage === undefined && balance.otherPlan === undefined
    if (silent && entry.balance?.usage !== undefined && this.options.allowPayg !== false) return
    entry.balance = balance
    if (this.options.paidUsageWarning === false) return
    this.apiNotice(balance)
    this.spentNotice(balance)
  }

  /** The API plan warning. `allowPayg: false` refuses those turns, so there is no bill to warn of. */
  private apiNotice(balance: Balance): void {
    if (balance.otherPlan !== API_PLAN || this.apiNoticed || this.options.allowPayg === false) return
    this.apiNoticed = true
    this.options.notify?.("warning", API_NOTICE)
  }

  /**
   * The notice a spent allowance earns with the top-up on (§5): one log line and one toast per
   * allowance period, never one per turn. The period is `budget.resetAt`; an account that names
   * none is noticed once per plugin generation, because nothing else tells one period from the
   * next. A reading with the top-up off says nothing: Mistral refuses that turn, which
   * `explained` is what translates.
   */
  private spentNotice(balance: Balance): void {
    if (balance.payg !== true || balance.usage === undefined || balance.usage < 100) return
    const period = balance.reset ?? "unnamed"
    if (this.spentPeriods.has(period)) return
    this.spentPeriods.add(period)
    this.options.notify?.("warning", SPENT_NOTICE)
  }

  /**
   * `allowPayg: false` (§5): the turn is refused before anything is sent while the last reading
   * of the account says the allowance is spent, or while the last read gave no usage figure — an
   * API plan and a failed read included. That reading is the previous turn's follow read, or the
   * re-read before this guard, so a turn admitted just under 100% can still cross it, once per
   * period. The refusal names the setting and the reset day instead of promising a bound it
   * cannot keep.
   */
  private guard(entry: Entry): void {
    if (this.options.allowPayg !== false) return
    const balance = entry.balance
    if (balance?.otherPlan === API_PLAN) throw this.refuse(PAYG_OFF_API)
    if (balance?.usage === undefined) throw this.refuse(PAYG_OFF_UNREADABLE)
    if (balance.usage < 100) return
    throw this.refuse(paygOff(balance.reset))
  }

  /**
   * The account again, after a turn that dispatched a prompt (§5): what a turn spent is only
   * visible in the allowance afterwards, so this is the reading that notices the allowance
   * running out, and it is the one the next turn's guard reads. Best-effort by design — a fenced
   * turn, a child that is gone or a read that failed never fails the turn (§2.4). A failed read
   * leaves the previous reading, except under `allowPayg: false`, where the next turn reads again.
   */
  private async follow(client: AcpClient, entry: Entry, live: Live): Promise<void> {
    if (live.fenced.value) return
    const sessionId = entry.vibeSessionId
    if (sessionId === undefined) return
    try {
      this.record(entry, balanceOf(await this.readAccount(client, sessionId)))
    } catch {
      if (this.options.allowPayg === false) entry.balance = undefined
    }
  }

  /**
   * Vibe's own usage-limit refusal, explained (§5). With the top-up off Mistral enforces the
   * allowance and raises `You're out of Vibe allowance.` inside the turn, which says what
   * happened and not what to do about it. The translation names the dashboard switch and the
   * reset day the account reports, and it is what the turn fails with and what a surface shows.
   */
  private explained(failure: Error, entry: Entry): Error {
    if (!OUT_OF_ALLOWANCE.test(failure.message)) return failure
    return this.refuse(outOfAllowance(entry.balance?.reset))
  }

  // -------------------------------------------------------------------- stream

  /**
   * The silence clock of one live turn (ARCHITECTURE §3.1): the moment the current silence
   * began and whether an unanswered call or ask pauses it. `clock.now() - since` is the silence
   * counted so far: a running timer discounts time asleep, and while paused `since` moves ahead
   * with the clock so the difference stays frozen. With `reply: 0` no timer runs, so time asleep
   * is counted like any other silence.
   */
  private quiet(live: Live): { readonly since: number; readonly paused: boolean } {
    const paused = (live.holds?.size ?? 0) > 0
    const now = this.clock.now()
    const since = live.quietSince ?? now
    if (paused && live.quietPause !== undefined) return { since: since + (now - live.quietPause), paused }
    return { since, paused }
  }

  /** Vibe showed it is alive: the reply's silence clock starts over at `now` (§3.1). */
  private touchQuiet(live: Live): void {
    const now = this.clock.now()
    live.quietSince = now
    live.quietLast = now
    if (live.holds !== undefined && live.holds.size > 0) live.quietPause = now
  }

  /** Pauses the reply's silence clock for one unanswered call or ask (§3.1). */
  private holdQuiet(live: Live, token: QuietHold): void {
    const holds = (live.holds ??= new Set())
    if (holds.has(token)) return
    if (holds.size === 0 && live.quietSince !== undefined && live.quietPause === undefined) {
      const now = this.clock.now()
      live.quietPause = now
      live.quietLast = now
    }
    holds.add(token)
  }

  /** Lets the silence clock move again once nothing waits; the time it counted stays (§3.1). */
  private releaseQuiet(live: Live, token: QuietHold): void {
    const holds = live.holds
    if (holds === undefined || !holds.delete(token) || holds.size > 0) return
    if (live.quietPause === undefined) return
    const now = this.clock.now()
    live.quietSince = (live.quietSince ?? now) + (now - live.quietPause)
    live.quietPause = undefined
    live.quietLast = now
  }

  /** A park no longer waits for its result: its turn's silence clock may move again (§3.1). */
  private unhold(park: Park): void {
    const live = this.entries.get(park.sessionID)?.live
    if (live !== undefined) this.releaseQuiet(live, park)
  }

  /** Starts the reply's silence clock and, when `reply` is set, its timer (§3.1). */
  private armQuiet(live: Live): void {
    const now = this.clock.now()
    live.quietSince = now
    live.quietLast = now
    if (live.holds !== undefined && live.holds.size > 0) live.quietPause = now
    const limit = this.options.limit?.("reply")
    if (limit === undefined || limit <= 0) return
    live.quietLimit = limit
    // `HOST_CLOCK.every` leaves an unref'd timer: a clock is never a reason to stay up (§3.1).
    live.quietStop = this.clock.every(Math.min(1_000, limit), () => this.tickQuiet(live))
  }

  /** Clears the reply's silence timer. Safe on a turn that has none. */
  private stopQuiet(live: Live): void {
    live.quietStop?.()
    live.quietStop = undefined
  }

  /** One tick of the reply's silence clock; past `reply` the turn is ended and the child retired (§3.1). */
  private tickQuiet(live: Live): void {
    const limit = live.quietLimit
    if (limit === undefined) return
    const entry = this.entryOf(live)
    if (
      entry === undefined ||
      live.fenced.value ||
      live.finished.value ||
      live.violation !== undefined ||
      this.disposed ||
      this.closed.has(live.sessionID)
    ) {
      this.stopQuiet(live)
      return
    }
    if (this.quiet(live).paused) {
      live.quietLast = this.clock.now()
      return
    }
    // One tick after the computer slept counts for at most two, as every step limit does (§3.1).
    const every = Math.min(1_000, limit)
    const last = live.quietLast ?? this.clock.now()
    const { now, skipped } = awakeBetween(this.clock, last, 2 * every)
    live.quietSince = (live.quietSince ?? now) + skipped
    live.quietLast = now
    if (now - live.quietSince < limit) return
    this.stopQuiet(live)
    const seconds = limit / 1_000
    live.violation = new Refused(
      `vibe-agent: Vibe sent nothing for ${seconds} s, so it was stopped. ` +
        "Your message was not sent again: write a message to continue.",
    )
    this.note("turn.silent", { sessionID: entry.sessionID, seconds })
    void this.retire(entry, "immediate")
  }

  /**
   * Vibe's own retry notice (`_session/retrying`): a text part in the turn it belongs to,
   * the way §3.4's restart notice is one, so a retry has a reason on screen where the wait
   * is spent. Only the turn that prompted into that session is its reader: a lineage
   * restart retires the old child under a turn that is already live and has not prompted
   * yet, so a notice still on that child's wire names the session the restart left behind.
   */
  private retrying(entry: Entry, notice: RetryingNotification): void {
    const live = entry.live
    // The rule the stream follows: a fenced, finished, recovering or not-yet-delivered turn is
    // not the one a notice from this session belongs to (§3.5). A recovering one has no turn
    // of its own yet, so the notice can only be the abandoned turn's.
    if (
      live === undefined ||
      live.fenced.value ||
      live.finished.value ||
      live.recovering === true ||
      !live.delivered
    ) {
      return
    }
    if (entry.vibeSessionId !== undefined && notice.sessionId !== entry.vibeSessionId) return
    // A retry notice is a message from Vibe for this turn: it restarts the silence clock even
    // while a steered turn is closing (§3.1).
    this.touchQuiet(live)
    // A steered turn is closing, and its retry is not something the user is waiting for any
    // more, so its notice is not shown.
    if (live.closing.value) return
    // Only a string category and detail are the notice; anything else would print as junk.
    const category = valueOf(notice, "category")
    const detail = valueOf(notice, "detail")
    if (category === undefined || detail === undefined) return
    live.emit({ type: "text", text: `\n[Vibe is retrying: ${category}: ${detail}]\n` })
  }

  private update(entry: Entry, sessionId: string, update: Notification): void {
    if (entry.vibeSessionId !== undefined && sessionId !== entry.vibeSessionId) return
    // A `/compact` the compaction hook asked for has no turn to report into: its two
    // updates are read here by call id, and the summary they carry is OpenCode's
    // checkpoint rather than a tool call the user's stream should show (§3.3).
    if (entry.compact !== undefined) this.captureCompaction(entry, entry.compact, update)
    const live = entry.live
    const kind = update.sessionUpdate
    // Vibe's own compaction checkpoint is bookkeeping about the session rather than a call of
    // a turn (§3.3): it is read here, before the title and usage branches, the load replay and
    // `track`, so a compaction outside a turn is recorded and no tool part is ever streamed for
    // it. Only the count moves — the checkpoint is Vibe's, not a host checkpoint this session
    // has consumed, so what `/compact` booked for a later request stays as it was.
    const checkpoint = isCompactionCheckpoint(update)
    // A session reopened on a turn Vibe still calls running keeps forwarding that abandoned
    // turn while it is torn down — its chunks, its tool calls, its plan and its counters
    // (`vibe/acp/agent.py:857-861,898-901`) — and nothing in an ACP update names the turn it
    // belongs to. So while this turn waits out a refusal, every update about a turn is
    // dropped: it is not taken as acceptance, it fires no steer, it moves no counters, and
    // it is not emitted into this turn's stream (§3.1, §3.5). Session-level bookkeeping
    // still lands, because it describes the session and neither turn. The load replay is
    // behind us by then, so nothing this turn needs is dropped with them.
    if (live?.recovering === true && (kind === undefined || TURN_UPDATES.has(kind))) {
      // A checkpoint is exempt from the drop for what it says about the session, and not from
      // what the recovery is still deciding: the turn this window is waiting out may be the one
      // it came from, so its arrival is no acceptance of the prompt, it settles no durable
      // acknowledgement and it fires no steer. The compaction itself is real either way.
      if (checkpoint) this.recordCheckpoint(entry, update)
      else this.note("turn.orphan_update", { sessionID: entry.sessionID, update: kind })
      return
    }
    // Any update from Vibe for this turn restarts the reply's silence clock (§3.1), even a
    // steered turn's: the limit is what ends a turn Vibe never answers the cancel for.
    if (live?.delivered === true && !live.fenced.value && !live.finished.value) {
      this.touchQuiet(live)
    }
    // The first notification that can only follow an accepted prompt is Vibe's own
    // evidence that it took the request, so the delivered count is recorded durably
    // right here — not only when the turn's bookkeeping finally runs.
    if (live?.delivered === true && kind !== undefined && ACCEPTANCE.has(kind)) live.accepted = true
    this.acknowledge(entry, live)
    // A steer that arrived while this turn had nothing Vibe was running: this update is
    // the first evidence that it is running the turn, so the cancel lands now (§3.5). It
    // comes after `acknowledge`, which a closing turn would skip — and the acceptance this
    // notification proves is exactly what makes the cancel safe to send. A steer the host
    // cancelled in the meantime left the record, and an empty one fires nothing.
    if (live?.steer !== undefined) this.steer(live)
    if (checkpoint) {
      this.recordCheckpoint(entry, update)
      return
    }
    // A title Vibe reports for its own session (§3.3). It is decoded here, at the
    // notification boundary, so an update that carries no title text says nothing.
    if (update.sessionUpdate === "session_info_update") {
      const title = cleanTitle(Option.getOrUndefined(Schema.decodeUnknownOption(Schema.String)(update.title)) ?? "")
      if (title !== undefined) this.observeTitle(entry.sessionID, title)
      return
    }
    if (update.sessionUpdate === "usage_update") {
      this.bill(entry, update)
      const counts = countsFromUpdate(update)
      if (counts === undefined) return
      // A `usage_update` carries the session's cumulative counters. Before this
      // turn's prompt — and the load reply may land either side of it — that is the
      // baseline; once the prompt is out it is this turn's last snapshot, with the one
      // it displaced kept so the final call's prompt is their delta (§3.6). A repeat of
      // the counters it already holds says nothing new and must not move that bracket.
      if (live?.delivered === true) {
        // Vibe sends `usage_update` fire-and-forget (`vibe/acp/agent.py:1947`), so a
        // turn's last snapshot can land after its reply, when nothing is prompting.
        // Until the turn has reported it is still that turn's newest snapshot, and
        // afterwards only the baseline the next turn starts from can move.
        if (live.finished.value) {
          entry.baseline = carryCounters(counts, entry.baseline)
          return
        }
        // An omission says that counter did not move, so it keeps the value the
        // turn already had: reading it as a zero would break the bracket.
        const next = carryCounters(counts, live.usage ?? entry.baseline) ?? counts
        const seen = live.usage
        // A measurement describes the snapshot it arrived with. Once another
        // snapshot is newest, the call the old `used` measured is no longer the
        // newest one, so it cannot anchor this bracket. A repeat of the same
        // counters is still the same call and keeps its measurement.
        if (seen === undefined) {
          live.before = entry.baseline
          live.context = undefined
        } else if (!sameCounts(seen, next)) {
          live.before = seen
          live.context = undefined
        }
        live.usage = next
        const measured = contextFromUpdate(update)
        if (measured !== undefined) live.context = measured
        return
      }
      entry.baseline = carryCounters(counts, entry.baseline)
      return
    }
    // The last message this session holds, by Vibe's own entry id: what a marker records
    // and a replay is compared with. A command's messages never enter that history (§3.1).
    if (
      (update.sessionUpdate === "user_message_chunk" ||
        update.sessionUpdate === "agent_message_chunk" ||
        update.sessionUpdate === "agent_thought_chunk") &&
      isString(update.messageId) &&
      entry.live?.command !== true
    ) {
      entry.tail = update.messageId
    }
    if (entry.loading) {
      this.replay(entry, update)
      return
    }
    if (update.sessionUpdate === "config_option_update") {
      // An unsolicited profile switch: Vibe re-pushes the whole selector when its
      // own agent changes, with no request pending (`vibe/acp/agent.py:748-757,1813-1821`).
      // A snapshot that differs from what the open session holds becomes the cache,
      // so the next turn re-applies what the user asked for, and the account
      // attestation is dropped when the active model moved with it (§3.2, §5).
      const options = update.configOptions
      if (!Array.isArray(options)) return
      const current = entry.options
      if (current === undefined) return
      const pushed = options as ReadonlyArray<ConfigOption>
      if (sameOptions(pushed, current)) return
      if (option(pushed, "model")?.currentValue !== option(current, "model")?.currentValue) {
        entry.checkedModel = undefined
      }
      // A switch Vibe made on its own can outrank the session's own write (an agent
      // profile does), so nothing is owned until the next turn writes it again.
      entry.pinned = undefined
      entry.options = pushed
      return
    }
    if (!live || live.fenced.value) return
    switch (update.sessionUpdate) {
      case "user_message_chunk":
        // Vibe's own copy of a message the user sent: acceptance evidence only, which
        // the acknowledgement above already took. OpenCode renders the user's turn
        // itself, so this is never emitted as an answer.
        return
      case "agent_message_chunk": {
        const text = contentOf(update)
        if (text) live.emit({ type: "text", text })
        return
      }
      case "agent_thought_chunk": {
        const text = contentOf(update)
        if (text) live.emit({ type: "reasoning", text })
        return
      }
      case "tool_call":
      case "tool_call_update": {
        this.track(live, update)
        return
      }
      case "plan": {
        // A plan has no stream part of its own: OpenCode's panel reads a host
        // `todowrite` and nothing else (`packages/tui/src/util/todo.ts`), so it
        // arrives as that call and is settled in the same breath — a todo write the
        // host must not run itself (§3.6). Only the two fields that panel reads
        // travel; a plan entry's `priority` has no reader on that side.
        //
        // A closing turn publishes none: a steer ends the turn whose panel this was, and
        // a todo write the turn did not finish would outlive it, like the text it sends.
        if (live.closing.value) return
        const entries = update.entries
        if (!Array.isArray(entries)) return
        const todos = entries.map(({ content, status }) => ({ content, status }))
        const id = `vibe-plan-${this.planTag}-${++this.planSeq}`
        live.emit({ type: "tool-call", id, tool: "todowrite", input: { todos } })
        live.emit({ type: "tool-result", id, tool: "todowrite", text: "", isError: false })
        return
      }
      default:
        return
    }
  }

  /**
   * One call's whole life: the `tool-call` part the first time it is announced, the
   * `tool-result` part when it reaches a terminal state, each exactly once. An
   * update that arrives before its announcement carries the call instead, so
   * nothing is lost and nothing is emitted twice, and a call whose first sight is
   * already terminal still reports its result.
   */
  private track(live: Live, update: Record<string, unknown>): void {
    const id = typeof update.toolCallId === "string" ? update.toolCallId : undefined
    if (id === undefined) return
    const tool = toolName(update)
    const rawInput = update.rawInput
    let call = live.calls.get(id)
    if (!call) {
      // Vibe announces a call with its input before it asks; an update without an
      // input is not enough to publish a call whose arguments OpenCode must judge. A
      // compaction's own tool calls carry no `_meta.tool_name` either, which is why they
      // never reach `isStray` — their summary is read by `captureCompaction` instead.
      if (tool === undefined || rawInput === undefined) return
      call = { id, tool, rawInput, consumed: false, settled: false, bridged: this.isBridged(tool) }
      live.calls.set(id, call)
      // A bridged call is not streamed: the park injects it as a host tool-call
      // and its result comes back through the continuation, not the stream.
      if (!call.bridged) live.emit({ type: "tool-call", id, tool, input: rawInput })
    }
    const status = typeof update.status === "string" ? update.status : undefined
    if (call.settled || (status !== "completed" && status !== "failed")) return
    call.settled = true
    if (call.bridged) return
    const failure = status === "failed"
    if (this.isStray(call.tool)) this.stray(live, call, failure && refused(update))
    else live.emit({ type: "tool-result", id, tool: call.tool, text: resultText(update, failure), isError: failure })
    // A park waiting on this call may now end the step: its result is in the same
    // stream as the call it answers, and nothing of this step is left unsettled.
    this.release(live)
  }

  /**
   * Whether this call is one of Vibe's own tools, which are switched off: any native tool but the
   * two meta tools, a denial or a success alike. A bridged name is never one, so the ask path can
   * judge a call before `track` has told the two apart.
   */
  private isStray(tool: string): boolean {
    return !OPENCODE_META_TOOLS.has(tool) && !this.isBridged(tool)
  }

  /**
   * A native Vibe call, while Vibe's own tools are off. At its first
   * sighting it is indistinguishable from one on its way to a refusal — `in_progress`, no
   * permission ask — so it is judged here, where the outcome says which it was.
   * A refusal is the model's mistake and costs the call a failed part: either the policy's
   * (`tool_denied`) or the runtime's own argument check (`invalid_tool_call`), both of which
   * happen before the call runs. A call that ran means a layer above this plugin re-enabled
   * it, and the turn cannot continue: the part says what happened, the sentence reaches the
   * session as its error and a surface as a toast.
   */
  private stray(live: Live, call: Call, wasRefused: boolean): void {
    const text = wasRefused ? strayRefused(call.tool) : strayRan(call.tool)
    live.emit({ type: "tool-result", id: call.id, tool: call.tool, text, isError: true })
    if (wasRefused) return
    // One error and one toast for the first such call: the sentence travels as the stream
    // error, whose line drops the marker only a log line would repeat (§3.11).
    if (live.violation === undefined) live.violation = this.refuse(text)
    // A turn that already reported its finish has nothing left to stop; its error is
    // still owed, and `start` throws it after the reply.
    if (!live.finished.value) void this.fence(live, `native ${call.tool} ran`)
  }

  /**
   * What this session advertises to Vibe: the tools the host passed, in its order, minus the
   * ones an explicit allowlist excludes. Empty is a legitimate answer — a first turn that passed
   * no tools advertises none — and there is no fallback list: what the host does not pass, Vibe
   * cannot call.
   */
  private advertised(sessionID: string): BridgeTool[] {
    const passed = this.tools.get(sessionID) ?? []
    const allow = this.options.hostTools ?? []
    const seen = new Set<string>()
    const tools: BridgeTool[] = []
    for (const tool of passed) {
      if (tool.name.length === 0 || seen.has(tool.name)) continue
      if (allow.length > 0 && !allow.includes(tool.name)) continue
      // One unusable descriptor would otherwise cost the whole list, so it is skipped on
      // its own — loudly, because the model simply never sees that tool.
      if (!MCP_TOOL_NAME.test(tool.name)) {
        this.skip(sessionID, tool.name, "its name is not an MCP tool name")
        continue
      }
      if (tool.inputSchema !== undefined && !objectSchema(tool.inputSchema)) {
        this.skip(sessionID, tool.name, "its inputSchema is not an object schema")
        continue
      }
      seen.add(tool.name)
      const steer =
        tool.name === "subagent"
          ? subagentSteer(passed.some((other) => other.name === "execute" && (allow.length === 0 || allow.includes("execute"))))
          : undefined
      const description =
        steer === undefined
          ? tool.description
          : tool.description === undefined || tool.description.length === 0
            ? steer
            : `${steer} ${tool.description}`
      tools.push({
        name: tool.name,
        ...(description === undefined ? undefined : { description }),
        // MCP requires an object schema, and a tool without one is still callable.
        inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
      })
    }
    // It runs only the tools listed above, so an allowlist limits it without naming it.
    if (tools.length > 0 && this.offersParallel(sessionID)) tools.push(PARALLEL_TOOL)
    return tools
  }

  /** Whether this plugin's `parallel` is this session's: no host tool of that name. */
  private offersParallel(sessionID: string): boolean {
    return !(this.tools.get(sessionID) ?? []).some((tool) => tool.name === PARALLEL_TOOL.name)
  }

  /** Says once per session why one host tool is not advertised. */
  private skip(sessionID: string, name: string, reason: string): void {
    const key = `${sessionID}|${name}`
    if (this.skipped.has(key)) return
    this.skipped.add(key)
    this.note("tools.skipped", { sessionID, name, reason })
  }

  /** Hands the bridge the set it advertises for this session, once it says hello. */
  private onBridgeHello(sessionID: string, transport: BridgeTransport): void {
    const tools = this.advertised(sessionID)
    this.note("tools.advertised", { sessionID, tools: tools.map((tool) => tool.name) })
    transport.tools(tools)
    // The bridge fence reads this (§4.6): until a hello, the session has no tools.
    this.hellos.add(sessionID)
    this.wakeHello(sessionID)
  }

  /**
   * One log line per Vibe session opened, naming the host tools the bridge advertises to
   * it (§4.6). The set differs per session — a subagent may receive a narrower one than
   * the root — so this is the reading a report needs; it is an `info` notice and never a
   * toast (§3.11).
   */
  private logBridged(entry: Entry): void {
    if (this.bridge === undefined) return
    const names = this.advertised(entry.sessionID).map((tool) => tool.name)
    this.options.notify?.(
      "info",
      `tools.bridged ${entry.sessionID} ${names.length === 0 ? "(none)" : names.join(", ")}`,
    )
  }

  /**
   * One warning per picture the prompt could not send, naming the file and the reason
   * (§3.2, §3.11). The session remembers the name and reason, so a later turn that
   * re-sends the same history says nothing again; the transcript label itself stays exactly
   * as it is, because the lineage hash covers it (§3.4).
   */
  private droppedImage(entry: Entry, name: string, reason: string): void {
    entry.warnedImages ??= new Set()
    const key = `${name}\u0000${reason}`
    if (entry.warnedImages.has(key)) return
    entry.warnedImages.add(key)
    this.options.notify?.("warning", `The image ${JSON.stringify(name)} was not sent to Vibe: ${reason}.`)
  }

  /**
   * Whether an announced tool belongs to the bridge. Every name under its prefix counts,
   * never only the ones this request advertises: the bridge's list is frozen when the
   * connection opens, so Vibe can still call a tool a later request no longer passes —
   * and that stale call must be refused by `onBridgeCall`, not surface as a
   * provider-executed native call the host would then run.
   */
  private isBridged(tool: string): boolean {
    if (this.bridge === undefined) return false
    return tool.startsWith(this.bridge.prefix)
  }

  /** The finish of one turn: settle open calls as errors, then report per-turn usage. */
  private finish(live: Live, usage: LanguageModelV3Usage, response: PromptResponse): void {
    if (live.finished.value) return
    live.finished.value = true
    for (const call of live.calls.values()) {
      if (call.settled || call.bridged) continue
      call.settled = true
      // Announced and never settled still means it started, which is
      // the configuration error a call that ran leaves (D4).
      if (this.isStray(call.tool)) {
        this.stray(live, call, false)
        continue
      }
      live.emit({
        type: "tool-result",
        id: call.id,
        tool: call.tool,
        text: "The call ended without a result before the turn finished.",
        isError: true,
      })
    }
    // A turn that owes an error ends the way a failed one does: the reply's own stop would
    // read as the answer, with the failure arriving behind it (`stopped`'s mapping is the
    // same one, so `other` is what a failed turn reports).
    if (live.violation !== undefined) {
      live.emit({ type: "usage", usage })
      live.emit({ type: "finish", reason: finishReason("failed"), raw: "failed" })
      return
    }
    live.emit({ type: "usage", usage })
    // A stream that carries host calls ends as `tool-calls` whatever Vibe's turn ended in, or the
    // host would not send their results back (§4.6).
    if (live.step.size > 0 && !live.detached) live.emit({ type: "finish", reason: "tool-calls", raw: "tool-calls" })
    else live.emit({ type: "finish", reason: finishReason(response.stopReason), raw: response.stopReason })
  }

  /**
   * The finish of a turn that never answered a prompt. A cancelled one ended the
   * way a stop does — `stop` is the reason the host treats as a clean end, while
   * `other` becomes `unknown` and is reported as invalid output
   * (`core/src/aisdk.ts:895-897`, `core/src/session/runner/step.ts:212-222`) — and a
   * failed one stays `other` because its error is thrown separately and must not be
   * hidden behind a normal stop. Both come from `finishReason`, so this path and a
   * turn that answered share one mapping.
   */
  private stopped(live: Live, reason: "cancelled" | "failed", usage: LanguageModelV3Usage): void {
    if (live.finished.value) return
    live.finished.value = true
    // What Vibe already counted is not lost because the turn ended early: the
    // counters the turn did report travel with its finish.
    if (usage !== EMPTY_USAGE) live.emit({ type: "usage", usage })
    live.emit({ type: "finish", reason: finishReason(reason), raw: reason })
  }

  // --------------------------------------------------------------- permissions

  /**
   * One ask, admitted for a bridged tool and otherwise asserted through the public
   * Effect entry, with the session's effective agent. Anything unmapped or
   * mismatched is answered cancelled; a granted request is `allow_once`, a denied
   * one is `reject_once`, and a plain rejection also stops the step.
   */
  private async permission(entry: Entry, request: PermissionRequest): Promise<PermissionAnswer> {
    const live = entry.live
    if (!live || live.closing.value || live.fenced.value) return "cancelled"
    // A permission request is a message from Vibe for this turn: it restarts the reply's
    // silence clock, and the ask pauses it while the user decides (§3.1).
    this.touchQuiet(live)
    const bare = { request, acpSessionId: entry.vibeSessionId ?? "", calls: live.calls }
    const bridge = this.bridge
    const mapping =
      bridge === undefined
        ? map(bare)
        : map({
            ...bare,
            bridge: { prefix: bridge.prefix, tools: new Set(this.advertised(entry.sessionID).map((tool) => tool.name)) },
          })
    const id = request.toolCall.toolCallId
    const call = id === undefined ? undefined : live.calls.get(id)
    // A request consumes its announcement: a second ask for the same call can
    // never be mapped again.
    if (call) call.consumed = true
    // A native tool asking is the configuration error a call that ran is, one step
    // earlier: nothing about it may reach the user's approval flow, and the turn
    // stops here rather than at the call's terminal update (D4, §4.6). The announcement
    // names the tool, or the request itself does when nothing announced it.
    const tool = call?.tool ?? (mapping.kind === "assert" ? mapping.tool : undefined)
    if (tool !== undefined && this.isStray(tool)) {
      this.note("permission.stray", { sessionID: entry.sessionID, tool })
      if (live.violation === undefined) live.violation = this.refuse(strayAsked(tool))
      void this.fence(live, `native ${tool} asked`)
      return answer(request.options, "rejected")
    }
    if (mapping.kind === "refuse") {
      this.note("permission.refused", { sessionID: entry.sessionID, reason: mapping.reason })
      return "cancelled"
    }
    if (mapping.kind === "admit") {
      // Admission is not authorization (ARCHITECTURE §4.6): the ask is answered
      // with the unique `allow_once` and no policy is read here — no assert, no
      // pending watcher, no reply. The native tool's own `assert` at execution
      // is the single authority, and its denial crosses back as an `isError`
      // MCP result, never a JSON-RPC error.
      this.note("permission.admitted", { sessionID: entry.sessionID, tool: mapping.tool, local: mapping.local })
      return answer(request.options, "allowed")
    }
    // No `source` is sent: the host uses it to attribute a rejection to the
    // OpenCode tool call that asked, and no such id reaches a provider.
    // `save` only decides what the host's "always" persists; the answer to Vibe stays
    // `allow_once` below.
    const asserted: AssertRequest = {
      sessionID: entry.sessionID,
      agent: live.agent,
      action: "vibe",
      resources: [mapping.tool],
      save: [mapping.tool],
      metadata: { provider: "vibe-agent", tool: mapping.tool },
    }
    // An approval waiting for the user pauses the reply's silence clock (§3.1).
    const hold: QuietHold = { kind: "permission" }
    this.holdQuiet(live, hold)
    let outcome: Awaited<ReturnType<typeof decide>>
    try {
      outcome = await decide(this.options.assert, asserted, live.fibers)
    } finally {
      this.releaseQuiet(live, hold)
    }
    // A steer or a fence that landed while this decision ran closes the turn, and a grant
    // must not reach a runtime nobody is waiting for: the ask is answered `cancelled` even
    // though the assertion itself allowed (§3.5, §4.6).
    if (outcome === "interrupted" || live.fenced.value || live.closing.value) return "cancelled"
    if (outcome === "rejected") {
      // A plain rejection ends the step: fence the turn before answering, so the
      // rejection reaches a Vibe that is already being cancelled.
      void this.fence(live, `rejected ${mapping.tool}`)
    }
    this.note("permission.answered", { sessionID: entry.sessionID, tool: mapping.tool, outcome })
    return answer(request.options, outcome)
  }

  // ------------------------------------------------------------- elicitation

  /**
   * One `elicitation/create` from Vibe (§4.7). The schema is mapped to an
   * OpenCode form, the turn waits for the user's answer, and the answer travels
   * back as ACP content. A refusal or a failed form is a decline, never an
   * error: the model can continue without the answer. A dismissed form is a
   * cancel, and the form is cancelled in OpenCode so the dock does not keep a
   * question nobody is waiting for.
   */
  private async elicitation(
    entry: Entry,
    request: CreateElicitationRequest,
    signal: AbortSignal,
  ): Promise<CreateElicitationResponse> {
    const forms = entry.forms
    if (forms === undefined) return { action: "decline" }

    let mapped: ReturnType<typeof mapElicitation>
    try {
      mapped = mapElicitation(request)
    } catch (error) {
      this.note("elicitation.refused", { sessionID: entry.sessionID, reason: sanitize(error, 300) })
      return { action: "decline" }
    }
    if (mapped.kind === "refuse") {
      this.note("elicitation.refused", { sessionID: entry.sessionID, reason: mapped.reason })
      return { action: "decline" }
    }

    const live = entry.live
    const hold: QuietHold = { kind: "question" }
    if (live !== undefined) {
      // A question from Vibe restarts the reply's silence clock and pauses it while its form
      // is created and answered (§3.1).
      this.touchQuiet(live)
      this.holdQuiet(live, hold)
    }
    try {
      let form: { readonly id: string }
      try {
        form = await forms.create({ sessionID: entry.sessionID, ...mapped.form })
      } catch (error) {
        this.note("elicitation.create-failed", { sessionID: entry.sessionID, reason: sanitize(error, 300) })
        return { action: "decline" }
      }
      const key = `${entry.sessionID}|${form.id}`
      this.elicitations.set(key, { sessionID: entry.sessionID, formID: form.id, forms })
      this.note("elicitation.created", { sessionID: entry.sessionID, formID: form.id })

      const controller = new AbortController()
      const forward = () => controller.abort()
      signal.addEventListener("abort", forward, { once: true })
      if (signal.aborted) forward()
      const timer = setTimeout(
        () => controller.abort(),
        this.options.elicitationTimeoutMs ?? DEFAULT_ELICITATION_TIMEOUT_MS,
      )
      timer.unref?.()
      try {
        const outcome = await forms.wait({
          sessionID: entry.sessionID,
          formID: form.id,
          signal: controller.signal,
        })
        if (outcome.status === "answered") {
          const content = answerOf(mapped.form.fields, outcome.answer)
          if (content === undefined) {
            this.note("elicitation.incomplete", { sessionID: entry.sessionID, formID: form.id })
            return { action: "decline" }
          }
          this.note("elicitation.answered", { sessionID: entry.sessionID, formID: form.id })
          return { action: "accept", content }
        }
        this.note("elicitation.ended", {
          sessionID: entry.sessionID,
          formID: form.id,
          reason: outcome.status,
        })
        await forms
          .cancel({
            sessionID: entry.sessionID,
            formID: form.id,
            ...(outcome.status === "aborted" ? { message: "The question was cancelled." } : undefined),
          })
          .catch(() => undefined)
        return { action: outcome.status === "failed" ? "decline" : "cancel" }
      } catch (error) {
        this.note("elicitation.wait-failed", { sessionID: entry.sessionID, reason: sanitize(error, 300) })
        await forms
          .cancel({
            sessionID: entry.sessionID,
            formID: form.id,
            message: "The question could not be read.",
          })
          .catch(() => undefined)
        return { action: "decline" }
      } finally {
        clearTimeout(timer)
        signal.removeEventListener("abort", forward)
        this.elicitations.delete(key)
      }
    } finally {
      if (live !== undefined) this.releaseQuiet(live, hold)
    }
  }

  /** Cancels every form this activation still waits on, optionally one session's. */
  private async cancelElicitations(sessionID?: string): Promise<void> {
    // Deleting the entry being visited is defined for a Map iterator, so one pass suffices.
    for (const [key, pending] of this.elicitations) {
      if (sessionID !== undefined && pending.sessionID !== sessionID) continue
      this.elicitations.delete(key)
      await pending.forms
        .cancel({
          sessionID: pending.sessionID,
          formID: pending.formID,
          message: "The Vibe session ended before this question was answered.",
        })
        .catch(() => undefined)
    }
  }

  /**
   * The form surface this session asks through (§4.7), or nothing when the plugin has
   * no source or the source answers with a disable. The source keeps a working bridge
   * and probes again after a failure, so a host whose service went away — or came
   * back — changes only the next child's answer.
   */
  private async formSurface(sessionID: string | undefined): Promise<FormBridge | undefined> {
    const source = this.options.forms
    if (source === undefined) return undefined
    const where = sessionID === undefined ? {} : { sessionID }
    let surface: FormSurface
    try {
      surface = await source()
    } catch (error) {
      this.note("elicitation.disabled", { ...where, reason: sanitize(error, 300) })
      return undefined
    }
    if (surface.forms === undefined) {
      this.note("elicitation.disabled", { ...where, reason: surface.disabled ?? "no form surface was found" })
      return undefined
    }
    return surface.forms
  }

  /**
   * What the handshake settled (§4.7): the surface the child actually advertised, or
   * none when this runtime refused the capability. Clearing it is what keeps
   * `question` on the host-tool bridge for that session, exactly as it is without a
   * surface at all.
   */
  private settledForms(entry: Entry, client: AcpClient, forms: FormBridge | undefined): FormBridge | undefined {
    if (forms === undefined) return undefined
    if (client.elicitationOn()) {
      this.note("elicitation.ready", { sessionID: entry.sessionID })
      return forms
    }
    this.note("elicitation.refused", { sessionID: entry.sessionID })
    return undefined
  }

  // ----------------------------------------------------------- host-tool bridge

  /**
   * One parked bridged `tools/call`. It is injected into the live turn as a
   * `host-call` — `providerExecuted` unset, so OpenCode's own dispatch runs the
   * native tool — and the turn finishes with `tool-calls`, which is what makes
   * the host execute it before the next request (ARCHITECTURE §4.6). The park
   * is resolved in-turn when that next request carries the native result.
   */
  private onBridgeCall(sessionID: string, call: BridgeCall, transport: BridgeTransport): void {
    const entry = this.entries.get(sessionID)
    const live = entry?.live
    if (entry !== undefined) entry.caller = transport.id
    // A bridged call is a message from Vibe for its turn: it restarts the reply's silence
    // clock, and a call that parks pauses it until answered (§3.1).
    if (live !== undefined) this.touchQuiet(live)
    const name = JSON.stringify(call.tool)
    if (this.bridge === undefined || !this.advertised(sessionID).some((tool) => tool.name === call.tool)) {
      this.refuseCall(
        sessionID,
        call,
        transport,
        "not advertised",
        `vibe-agent: there is no tool ${name} here, so nothing ran. ` +
          `Use one of: ${this.advertised(sessionID).map((tool) => tool.name).join(", ")}.`,
      )
      return
    }
    // A turn that is closing takes no new park: a steer closes it while the call that
    // passed its ask is still on its way here, and injecting into it would end a stream
    // the host is already abandoning (§3.5, §4.6).
    if (!live || live.fenced.value || live.finished.value || live.closing.value) {
      this.refuseCall(
        sessionID,
        call,
        transport,
        "no live turn",
        `vibe-agent: this turn is ending, so \`${call.tool}\` did not run. Do not call it again in this turn.`,
      )
      return
    }
    // Ours only while the host passes no tool of that name: the host's own is an ordinary call.
    if (call.tool === PARALLEL_TOOL.name && this.offersParallel(sessionID)) {
      this.parallel(sessionID, call, transport, live)
      return
    }
    this.handOver([this.single(sessionID, call, transport, live)], live)
  }

  /**
   * One call of its own. A foreground `shell` call is handed over with a `timeout` of at most
   * `SHELL_FOREGROUND_MS`, after which OpenCode moves the command to the background (§4.6). With
   * `background: true` or `persistent: true` a `timeout` stops the command, so it stays as written.
   */
  private single(sessionID: string, call: BridgeCall, transport: BridgeTransport, live: Live): Park {
    const schema = this.advertised(sessionID).find((tool) => tool.name === "shell")?.inputSchema
    const { input } = call
    const moves =
      call.tool === "shell" &&
      hasField(schema, "timeout") &&
      hasField(schema, "background") &&
      isRecord(input) &&
      input.background !== true &&
      !(hasField(schema, "persistent") && input.persistent === true)
    if (!moves) return this.park(sessionID, call, transport, live)
    const limit = this.options.shellForegroundMs ?? SHELL_FOREGROUND_MS
    // OpenCode reads an absent or zero timeout as its own default of two minutes.
    const timeout = isNumber(input.timeout) && input.timeout > 0 ? Math.min(input.timeout, limit) : limit
    const park = this.park(sessionID, { ...call, input: { ...input, timeout } }, transport, live)
    park.detachable = true
    park.converted = true
    return park
  }

  private refuseCall(
    sessionID: string,
    call: BridgeCall,
    transport: BridgeTransport,
    reason: string,
    text: string,
  ): void {
    transport.reply(call.rpcId, { ok: false, isError: true, content: [{ type: "text", text }] })
    this.note("park.refused", { sessionID, tool: call.tool, reason })
  }

  /**
   * One `parallel` request (§4.6): each listed call is an ordinary park, all handed to the host
   * together. A `shell` command is started in OpenCode's background, so the request can be
   * answered at the first result and the commands still running reported by OpenCode itself.
   */
  private parallel(sessionID: string, call: BridgeCall, transport: BridgeTransport, live: Live): void {
    const advertised = this.advertised(sessionID)
    const calls = listedCalls(call.input, new Set(advertised.map((tool) => tool.name)))
    if (typeof calls === "string") {
      const text =
        `vibe-agent: ${calls}. Nothing in the list ran. Send it again as ` +
        '`{ calls: [{ tool: "<name>", input: { ... } }] }`.'
      this.refuseCall(sessionID, call, transport, "invalid list", text)
      return
    }
    const key = `${sessionID}|${call.rpcId}`
    const batch: Batch = {
      key,
      sessionID,
      parks: [],
      slots: calls.map(() => undefined),
      reply: (content) => transport.reply(call.rpcId, { ok: true, content }),
    }
    this.batches.set(key, batch)
    const shell = advertised.find((tool) => tool.name === "shell")
    const detaches = hasField(shell?.inputSchema, "background")
    const persists = hasField(shell?.inputSchema, "persistent")
    for (const [index, listed] of calls.entries()) {
      const detachable = detaches && listed.tool === "shell"
      // A command the model sent to the background itself, `persistent` implying it, stays as written.
      const converted =
        detachable &&
        isRecord(listed.input) &&
        listed.input.background !== true &&
        !(persists && listed.input.persistent === true)
      const reply: BridgeTransport["reply"] = (_, result) => {
        const running = park.asking === true ? "waiting for approval" : "running"
        const status = park.state === "background" ? running : result.ok ? "completed" : "error"
        this.fill(park, { status, content: result.content })
      }
      // `background: true` makes a `timeout` stop the command, so the model's own is dropped
      // (an undefined field is not serialised).
      const input =
        converted && isRecord(listed.input) ? { ...listed.input, timeout: undefined, background: true } : listed.input
      const member = { rpcId: `${call.rpcId}#${index}`, tool: listed.tool, input }
      const park = this.park(sessionID, member, { ...transport, reply }, live)
      Object.assign(park, { member: { batch, index }, detachable, converted })
      batch.parks.push(park)
    }
    this.handOver(batch.parks, live)
  }

  /**
   * One call of a list has answered. The list is answered once all have, or a grace after the
   * first result, unless a call that cannot go to the background is still out.
   */
  private fill(park: Park, slot: Slot): void {
    const { batch, index } = park.member!
    if (this.batches.get(batch.key) !== batch) return
    batch.slots[index] = slot
    if (!batch.slots.includes(undefined)) return this.answerList(batch)
    if (batch.expired === true) return this.expire(batch)
    if (slot.status !== "completed" && slot.status !== "error") return
    batch.grace ??= setTimeout(() => {
      batch.expired = true
      this.expire(batch)
    }, this.options.parallelGraceMs ?? PARALLEL_GRACE_MS)
    batch.grace.unref?.()
  }

  /** The grace is over: whatever can go on without the reply is reported as not finished. */
  private expire(batch: Batch): void {
    const open = batch.parks.filter((park) => batch.slots[park.member!.index] === undefined)
    if (open.some((park) => !park.detachable)) return
    for (const park of open) this.background(park)
  }

  private answerList(batch: Batch): void {
    this.forget(batch)
    const slots = batch.slots.map((slot) => slot!)
    batch.reply(
      slots.flatMap((slot, at): BridgeBlock[] => [
        { type: "text", text: `[${at + 1}/${slots.length}] ${batch.parks[at]!.tool}: ${slot.status}` },
        ...slot.content,
      ]),
    )
    const { sessionID } = batch
    const entry = this.entries.get(sessionID)
    // A turn that is ending reads no reply, so OpenCode still owes Vibe these.
    if (entry?.live && !entry.live.fenced.value && !entry.live.closing.value) {
      this.hear(entry, slots.flatMap((slot) => slot.completion ?? []))
    }
    this.maybeClose(sessionID)
  }

  /** A list that is answered, or that Vibe no longer waits for. */
  private forget(batch: Batch): void {
    this.batches.delete(batch.key)
    clearTimeout(batch.grace)
    const open = [...this.batches.values()].some((other) => other.sessionID === batch.sessionID)
    if (!open) this.completions.delete(batch.sessionID)
  }

  /**
   * Commits completions a reply carried: their ids as delivered wakes, and their text, which
   * OpenCode still puts into the session's next request, as one that is not sent again (§3.9).
   */
  private hear(entry: Entry, completions: ReadonlyArray<Completion>): void {
    if (completions.length === 0) return
    for (const { inboxID } of completions) this.pendingWakes.get(entry.sessionID)?.delete(inboxID)
    entry.wakes = [...new Set([...(entry.wakes ?? []), ...completions.map((item) => item.inboxID)])]
    entry.heard = [...(entry.heard ?? []), ...completions.map((item) => hash([userBlock(item.text)]))].slice(-HEARD_LIMIT)
  }

  /**
   * A background command ended: the call of a list that started it now has its result. A call
   * Vibe was answered without keeps only the id, so that its late start is not announced.
   */
  private commandEnded(sessionID: string, shellID: string, completion: Completion): void {
    for (const park of this.parks.values()) {
      if (park.sessionID === sessionID && park.state === "background") (park.ended ??= new Set()).add(shellID)
    }
    const batches = [...this.batches.values()].filter((batch) => batch.sessionID === sessionID)
    if (batches.length === 0) return
    const park = batches.flatMap((batch) => batch.parks).find((candidate) => candidate.shellID === shellID)
    if (park !== undefined) return this.complete(park, completion)
    const early = this.completions.get(sessionID) ?? new Map<string, Completion>()
    this.completions.set(sessionID, early.set(shellID, completion))
  }

  private complete(park: Park, completion: Completion): void {
    if (park.member!.batch.slots[park.member!.index] !== undefined) return
    this.conclude(park)
    this.fill(park, {
      status: completion.state === "completed" ? "completed" : "error",
      content: [{ type: "text", text: completion.text }],
      completion,
    })
  }

  /** OpenCode is done with a call; on the open stream the step's continuation still repeats it. */
  private conclude(park: Park): void {
    this.unhold(park)
    if (this.entries.get(park.sessionID)?.live?.step.has(park) !== true) return this.drop(park)
    this.stopClock(park)
    this.stopAck(park)
    park.state = "answered"
  }

  /** The command of a call is now OpenCode's background job: only its completion is its result. */
  private detached(park: Park, shellID: string): void {
    // A call of its own is answered below, which releases its hold on the silence clock; a
    // listed call still waits for its result, so its hold stays until `complete` (§3.1).
    park.asking = false
    // Vibe was answered without it, so OpenCode's own message will report the result. The start is
    // news to Vibe, and it keeps the step that follows from being an empty one (§4.6). Once the
    // command has ended, that message is already there and does both.
    if (park.state !== "injected") {
      this.conclude(park)
      if (park.ended?.has(shellID) === true) return this.maybeClose(park.sessionID)
      const text =
        `Update: \`${park.tool}\` has started and now runs in the background (shell ${shellID}). This is not its result. ` +
        `Its result arrives later as a message with id="${shellID}".`
      void this.publish(park, {
        text,
        description: `${park.tool} started`,
        metadata: { source: "vibe-agent", callID: park.toolCallId, state: "running" },
        resume: true,
      })
      this.maybeClose(park.sessionID)
      return
    }
    park.shellID = shellID
    // A call of its own has no list to hold: Vibe is told at once, and OpenCode reports the end.
    if (park.member === undefined) {
      this.background(park)
      this.maybeClose(park.sessionID)
      return
    }
    const early = this.completions.get(park.sessionID)?.get(shellID)
    if (early !== undefined) this.complete(park, early)
  }

  /** Registers one call, with its own bound. */
  private park(sessionID: string, call: BridgeCall, transport: BridgeTransport, live: Live): Park {
    const park: Park = {
      key: `${sessionID}|${call.rpcId}`,
      sessionID,
      rpcId: call.rpcId,
      toolCallId: hostCallId(++this.parkSeq),
      tool: call.tool,
      input: call.input,
      transport,
      state: this.openNative(live) || live.detached ? "waiting" : "injected",
    }
    this.parks.set(park.key, park)
    // A call waiting for its result pauses the reply's silence clock (§3.1).
    this.holdQuiet(live, park)
    // Vibe abandons a bridged call 60.08 s after it starts, so the answer has to leave before
    // that: the clock is this park's own, and no fence hangs off it (§4.6).
    park.timer = setTimeout(() => this.background(park), this.options.backgroundAfterMs ?? BACKGROUND_AFTER_MS)
    // A clock is never a reason for the host to stay up.
    park.timer.unref?.()
    return park
  }

  /** Emits new calls into the open stream, or leaves them waiting for one that can take them. */
  private handOver(parks: ReadonlyArray<Park>, live: Live): void {
    if (parks[0]!.state === "injected") {
      this.inject(parks, live, this.entries.get(live.sessionID))
      return
    }
    for (const { sessionID, toolCallId, tool, rpcId } of parks) {
      this.note("park.waiting", { sessionID, toolCallId, tool, rpcId })
    }
  }

  /**
   * Whether a native call this turn announced has no terminal update yet. A park
   * waits for every one of them before ending the step: a provider-executed call
   * whose result never reached the stream that announced it is a shape OpenCode
   * refuses, and the result would arrive in a later step for a call that step never
   * saw. A bridged call is not waited on: it is the park itself.
   */
  private openNative(live: Live): boolean {
    for (const call of live.calls.values()) {
      if (!call.settled && !call.bridged) return true
    }
    return false
  }

  /**
   * Emits host calls into this request's stream, once nothing native is still open. The stream
   * stays open: the host runs each call as its event arrives, so later calls run beside it, and
   * `maybeClose` ends the step (§4.6).
   */
  private inject(parks: ReadonlyArray<Park>, live: Live, entry: Entry | undefined): void {
    for (const park of parks) {
      park.state = "injected"
      live.step.add(park)
      live.emit({ type: "host-call", id: park.toolCallId, tool: park.tool, input: park.input })
      this.note("park.injected", { sessionID: park.sessionID, toolCallId: park.toolCallId, tool: park.tool, rpcId: park.rpcId })
    }
    const wait = this.options.toolEventWaitMs ?? TOOL_EVENT_WAIT_MS
    // The host publishes a question's dismissal only after the stream ends, so it ends at once.
    if (wait <= 0 || parks.some((park) => park.tool === "question")) {
      this.closeStep(live, entry)
      return
    }
    for (const park of parks) {
      // No event at all means a host that will not report this call: the stream is closed at it,
      // and the continuation resolves it.
      park.ack = setTimeout(() => this.closeStep(live, entry), wait)
      park.ack.unref?.()
    }
  }

  /**
   * Ends the open stream with the host calls it carries: the `tool-calls` finish is what makes
   * the host send their results back.
   */
  private closeStep(live: Live, entry: Entry | undefined): void {
    if (live.detached || live.fenced.value || live.finished.value || live.step.size === 0) return
    // What the turn has already used travels with this stream: the continuation re-derives the
    // turn from here, and its own report is then only the remainder (§3.6).
    const usage = lastCallUsage(live.usage, live.before, live.context, entry?.baseline)
    if (usage !== undefined) live.emit({ type: "usage", usage })
    if (entry !== undefined) entry.baseline = carryCounters(live.usage, entry.baseline)
    live.emit({ type: "finish", reason: "tool-calls", raw: "tool-calls" })
    const running = [...live.step].some((park) => this.running(park))
    for (const park of live.step) {
      this.stopAck(park)
      // The continuation that carries the rest is next, so no clock may answer in its place.
      // With a call of the step still running it is not, and the clock stays.
      if (!running && park.outcome !== undefined) this.stopClock(park)
    }
    live.step.clear()
    // From here the turn's output is buffered for whichever request attaches next (§4.6).
    this.detach(entry, live)
  }

  /** A call the host has not finished with, as far as this process was told. */
  private running(park: Park): boolean {
    return park.state === "background" || (park.state === "injected" && park.outcome === undefined)
  }

  /** Ends the step once nothing in it is running or natively open (§4.6). */
  private maybeClose(sessionID: string): void {
    const entry = this.entries.get(sessionID)
    const live = entry?.live
    if (!live || live.closing.value || this.openNative(live)) return
    if ([...live.step].some((park) => this.running(park))) return
    this.closeStep(live, entry)
  }

  /** Hands the rest of a detached turn to its backlog, which the next request replays (§4.6). */
  private detach(entry: Entry | undefined, live: Live): void {
    live.detached = true
    live.emit = (event) => {
      if (entry !== undefined) (entry.backlog ??= []).push(event)
    }
  }

  /**
   * A native call reached its terminal update: when that was the last one the park
   * was waiting for, the step ends here, with every call it announced settled. A
   * fenced or closing turn emits nothing; its parks are abandoned by `stopping`.
   */
  private release(live: Live): void {
    if (live.fenced.value || live.finished.value || live.closing.value) return
    // A detached turn has no stream to inject into: a waiting call belongs to the request
    // that attaches next, which is where this turn's own output is going (§4.6).
    if (live.detached) return
    if (this.openNative(live)) return
    this.injectWaiting(live, this.entries.get(live.sessionID))
    this.maybeClose(live.sessionID)
  }

  /** Every call that could not be emitted when it arrived. */
  private injectWaiting(live: Live, entry: Entry | undefined): void {
    const waiting = [...this.parks.values()].filter(
      (park) => park.sessionID === live.sessionID && park.state === "waiting",
    )
    if (waiting.length > 0) this.inject(waiting, live, entry)
  }

  /**
   * Vibe abandoned a request (`notifications/cancelled`): its own 60 s bound, counted from when
   * the request was queued. The plugin marks a turn it ends before it sends `session/cancel`, so
   * a frame that finds the turn unmarked is that bound and not a user's stop. The turn then
   * stays, and what OpenCode was already given arrives as messages (§4.6).
   */
  private onBridgeCancel(sessionID: string, rpcId: string): void {
    const key = `${sessionID}|${rpcId}`
    const batch = this.batches.get(key)
    const single = this.parks.get(key)
    const parks = batch?.parks ?? (single === undefined ? [] : [single])
    const live = this.entries.get(sessionID)?.live
    if (!live || live.fenced.value || live.closing.value) {
      for (const park of parks) this.onAbandon(park, "cancelled")
      return
    }
    if (batch !== undefined) this.forget(batch)
    for (const [index, park] of parks.entries()) {
      if (park.state === "injected") {
        this.letGo(park)
        continue
      }
      if (park.state === "waiting") {
        this.note("park.cancelled", { sessionID, toolCallId: park.toolCallId, tool: park.tool })
        this.drop(park)
        continue
      }
      // A finished call of a list: the reply that held its result is never read. A command's
      // completion was not committed, so OpenCode's own message still carries it.
      const slot = batch?.slots[index]
      if (slot === undefined || slot.completion !== undefined) continue
      if (slot.status !== "completed" && slot.status !== "error") continue
      const body = slot.content.map((block) => (block.type === "text" ? block.text : "[image omitted]")).join("\n")
      void this.deliver(park, slot.status, body, true)
    }
  }

  /** A call the host was given and Vibe no longer waits for: its outcome goes back as a message. */
  private letGo(park: Park): void {
    // Vibe no longer waits for this call: it pauses the silence clock no longer (§3.1).
    this.unhold(park)
    this.note("park.cancelled", { sessionID: park.sessionID, toolCallId: park.toolCallId, tool: park.tool })
    // A command already in OpenCode's background reports itself.
    if (park.shellID !== undefined) return this.conclude(park)
    this.stopClock(park)
    this.stopAck(park)
    park.state = "background"
    // The host already published it, so no later event will.
    if (park.outcome !== undefined) {
      this.toolSettled({ sessionID: park.sessionID, toolCallId: park.toolCallId, ...park.outcome })
    }
    this.answerSettled(park.sessionID)
    this.maybeClose(park.sessionID)
  }

  /** A running call holds the stream open, so a settled sibling has no continuation due. */
  private answerSettled(sessionID: string): void {
    for (const park of this.parks.values()) {
      if (park.sessionID === sessionID && park.state === "injected" && park.outcome !== undefined) {
        this.answer(park, park.outcome)
      }
    }
  }

  /** The bridge's transport closed: its parks die with it, nobody else's. */
  private onBridgeClose(transport: BridgeTransport): void {
    for (const park of [...this.parks.values()]) {
      if (park.transport.id === transport.id) this.onAbandon(park, "client_disconnect")
    }
    // Only the connection that carried a call counts: Vibe closes the one it discovered the
    // tools on as a matter of course, and a retirement forgets the child's before it closes.
    for (const entry of this.entries.values()) {
      if (entry.caller !== transport.id) continue
      entry.caller = undefined
      entry.bridgeLost = true
      this.note("bridge.lost", { sessionID: entry.sessionID })
    }
  }

  /**
   * The one signal-agnostic abandonment: the park is failed closed with an
   * `isError` MCP result, the OpenCode step is aborted (so an interrupted
   * native assert withdraws its pending ask instead of leaving a ghost), and
   * any late native result is discarded — the park stays failed, never replayed.
   * The turn is fenced before the reply: a reply that completes a `parallel` list
   * on an open turn would commit completions Vibe never reads.
   */
  private onAbandon(park: Park, reason: string, text?: string): void {
    if (park.state !== "injected" && park.state !== "waiting") return
    park.state = "failed"
    park.failure = reason
    // The park leaves the registry when it leaves the injected state, resolved
    // or failed, so the map never grows without bound.
    this.drop(park)
    const entry = this.entries.get(park.sessionID)
    if (entry?.live && !entry.live.fenced.value) void this.fence(entry.live, `bridged call abandoned (${reason})`)
    const message =
      text ??
      `vibe-agent: \`${park.tool}\` (${park.toolCallId}) was stopped (${reason}) and its result is discarded. ` +
        "It may not have run: check before you call it again."
    park.transport.reply(park.rpcId, {
      ok: false,
      isError: true,
      content: [{ type: "text", text: message }],
    })
    this.note("park.abandoned", { sessionID: park.sessionID, toolCallId: park.toolCallId, reason, text: message })
  }

  /** Fails every still-injected park of one session (or all, when undefined). */
  private abandonParks(sessionID: string | undefined, reason: string): void {
    for (const park of [...this.parks.values()]) {
      if (sessionID !== undefined && park.sessionID !== sessionID) continue
      if (park.state === "answered") this.drop(park)
      else this.onAbandon(park, reason)
    }
  }

  /** Stops a park's clock, leaving the park where the registry can still answer it. */
  private stopClock(park: Park): void {
    if (park.timer !== undefined) clearTimeout(park.timer)
    park.timer = undefined
  }

  private stopAck(park: Park): void {
    if (park.ack !== undefined) clearTimeout(park.ack)
    park.ack = undefined
  }

  /** Takes a park out of the registry, with its clocks. */
  private drop(park: Park): void {
    this.unhold(park)
    this.stopClock(park)
    this.stopAck(park)
    this.parks.delete(park.key)
  }

  /**
   * A backgrounded call whose wake can no longer reach Vibe: the session it belongs to or this
   * whole object is going. Said once per call, naming it, because nothing else will (§4.6).
   */
  private lose(park: Park, subject: string, swallowed = false): void {
    this.drop(park)
    this.options.notify?.(
      "warning",
      `vibe-agent: ${subject} while ${park.tool} (${park.toolCallId}) was still running in OpenCode; ` +
        `its result will not reach Vibe.${swallowed ? " Vibe's output after that call was not shown." : ""}`,
    )
    this.note("park.lost", { sessionID: park.sessionID, toolCallId: park.toolCallId, tool: park.tool })
  }

  /**
   * The park one host event points at: the call of this session the event names, while that
   * call is still a park — injected, or already backgrounded (§4.6). Matched by call id alone,
   * never by tool, action or text, so a similar call is never answered with another's result.
   */
  private parkOf(sessionID: string, toolCallId: string): Park | undefined {
    return [...this.parks.values()].find(
      (candidate) =>
        candidate.sessionID === sessionID &&
        candidate.toolCallId === toolCallId &&
        (candidate.state === "injected" || candidate.state === "background"),
    )
  }

  /**
   * Answers a parked call without running it (§4.6): a decline, or a call the bound caught
   * before it started. The answer is an MCP result, never a JSON-RPC error, so Vibe keeps the
   * sentence — and a decline leaves its turn running, because OpenCode's own decline is what
   * the user saw on the tool part.
   */
  private declined(park: Park, text: string, reason: string): void {
    this.drop(park)
    park.state = "failed"
    park.failure = reason
    park.transport.reply(park.rpcId, { ok: false, isError: true, content: [{ type: "text", text }] })
    this.note("park.rejected", { sessionID: park.sessionID, toolCallId: park.toolCallId, tool: park.tool, reason })
  }

  /**
   * The bound passed with the call unanswered (§4.6). An injected call is answered as still
   * running in OpenCode, and everything that turn produces afterwards goes to its backlog
   * until a request attaches. A call that was never injected cannot have run at all, so it is
   * answered as not started and said out loud: nothing else would ever tell the user why.
   */
  private background(park: Park): void {
    // Vibe is told the call is still running; nothing waits for its result any more (§3.1).
    this.unhold(park)
    park.timer = undefined
    // The host already finished with it: the bound only says the continuation is not coming yet.
    if (park.state === "injected" && park.outcome !== undefined) {
      this.answer(park, park.outcome)
      this.maybeClose(park.sessionID)
      return
    }
    if (park.state === "injected") {
      this.stopAck(park)
      park.state = "background"
      park.transport.reply(park.rpcId, { ok: true, content: [{ type: "text", text: unfinished(park) }] })
      // OpenCode reports a command it already runs in the background, so nothing waits here.
      // When this was the last open call the step ends now: what Vibe writes next belongs to
      // the continuation, which would otherwise be an empty step (§4.6).
      if (park.shellID !== undefined) {
        this.conclude(park)
        this.maybeClose(park.sessionID)
      }
      this.note("park.background", {
        sessionID: park.sessionID,
        toolCallId: park.toolCallId,
        tool: park.tool,
        rpcId: park.rpcId,
      })
      this.answerSettled(park.sessionID)
      return
    }
    if (park.state !== "waiting") return
    // The bound is said as it is measured: a second and a half is not two seconds.
    const seconds = (this.options.backgroundAfterMs ?? BACKGROUND_AFTER_MS) / 1_000
    const blocker = this.blocker(park)
    if (blocker === undefined) {
      const text =
        `vibe-agent: the bridged call ${park.tool} (${park.toolCallId}) was not started within ${seconds} s; ` +
        `nothing ran. Call it again if it is still needed.`
      this.declined(park, text, "not started")
      this.options.notify?.("warning", text)
      return
    }
    // OpenCode sends no request until that call ends, so a retry could only be refused again.
    const running = `${blocker.tool} (${blocker.toolCallId}) is still running`
    this.declined(
      park,
      `vibe-agent: the bridged call ${park.tool} (${park.toolCallId}) was not started. Nothing ran. ${running}. ` +
        `OpenCode can start nothing until it ends. End your turn now. Do not call ${park.tool} again.`,
      "not started",
    )
    this.options.notify?.(
      "warning",
      `vibe-agent: ${park.tool} (${park.toolCallId}) was not started, because ${running}. ` +
        "Stop that call to free the session.",
    )
  }

  /** The other host call a closed step is still waiting on, which holds back every further one (§4.6). */
  private blocker(park: Park): Park | undefined {
    if (this.entries.get(park.sessionID)?.live?.detached !== true) return undefined
    return [...this.parks.values()].find(
      (other) => other !== park && other.sessionID === park.sessionID && this.running(other),
    )
  }

  /** The host took a call off the open stream: its events are flowing, and the stream may stay open. */
  toolCalled(data: { readonly sessionID: string; readonly toolCallId: string }): void {
    const park = this.parkOf(data.sessionID, data.toolCallId)
    if (park !== undefined) this.stopAck(park)
  }

  /** Answers Vibe from the host's tool event, keeping the call for the continuation to repeat. */
  private answer(park: Park, outcome: Outcome): void {
    // Vibe has its result: the call no longer pauses the silence clock (§3.1).
    this.unhold(park)
    this.stopClock(park)
    this.stopAck(park)
    park.state = "answered"
    const isError = outcome.error !== undefined
    const content: BridgeBlock[] = isError
      ? [{ type: "text", text: outcome.error?.message ?? "" }]
      : eventBlocks(outcome.content)
    park.transport.reply(park.rpcId, isError ? { ok: false, isError, content } : { ok: true, content })
    this.note("park.resolved", { sessionID: park.sessionID, toolCallId: park.toolCallId, rpcId: park.rpcId, isError })
  }

  /**
   * One bridged call's outcome, as the host publishes it (§4.6). While the stream that carries the
   * call is open, or a sibling is still running, a text result answers Vibe at once; anything the
   * event cannot carry whole waits for the continuation. With neither, the continuation is due and
   * resolves it. A backgrounded call has no continuation left to carry its result, so every
   * outcome is delivered as a wake.
   */
  toolSettled(data: { readonly sessionID: string; readonly toolCallId: string } & Outcome): void {
    const park = this.parkOf(data.sessionID, data.toolCallId)
    if (park === undefined) return
    this.stopAck(park)
    const shellID = park.detachable === true && data.error === undefined
        ? Option.getOrUndefined(decodeRunningShell(data.metadata))?.shellID
        : undefined
    if (shellID !== undefined && (park.converted === true || park.state === "background")) {
      this.detached(park, shellID)
      return
    }
    const live = this.entries.get(park.sessionID)?.live
    // A decline and a user stop are both a stop on the wire; only the answer to the ask
    // tells them apart, and reading either message instead would be parsing prose.
    const aborted = stoppedByUser(data)
    const declined = park.declined === true
    // A rejection with feedback fails the one call and leaves the step running.
    if (declined && !aborted) this.sweep(park, false)
    if (park.state === "injected") {
      if (!aborted) {
        const others = [...this.parks.values()].filter(
          (other) => other !== park && other.sessionID === park.sessionID,
        )
        const open = live?.step.has(park) === true
        // Beside a backgrounded call no continuation is due, so even a partial event answers. A
        // listed call fills its slot from whatever its event holds: a failure or a file kept for
        // the continuation would hold the whole reply back.
        const whole = park.member !== undefined || textOnly(data)
        const fromEvent =
          others.some((other) => other.state === "background") ||
          (whole && (open || others.some((other) => this.running(other))))
        if (fromEvent) this.answer(park, data)
        else {
          park.outcome = data
          // The continuation carries it, so the clock must not answer for the call meanwhile.
          if (!open) this.stopClock(park)
        }
        this.maybeClose(park.sessionID)
        return
      }
      if (declined) {
        this.declined(park, REJECTED, "declined by the user")
        void this.carrier(park)
      } else if (park.swept === true) {
        this.declined(
          park,
          `vibe-agent: ${park.tool} (${park.toolCallId}) was stopped because the user declined another call of ` +
            "the same step; it may have partly run. Check before you call it again.",
          "stopped by a declined call",
        )
      } else this.onAbandon(park, "stopped in OpenCode")
      return
    }
    this.conclude(park)
    const state = data.error === undefined ? "completed" : declined ? "rejected" : aborted ? "cancelled" : "error"
    const body =
      data.error === undefined
        ? eventTexts(data.content).join("\n")
        : declined
          ? REJECTED
          : (data.error.message ?? "")
    // A user stop is theirs: the result rides their next prompt instead of waking Vibe (§3.9).
    const resume = !(aborted && !declined)
    void this.deliver(park, state, body, resume)
    if (state === "cancelled" && park.swept !== true && live?.detached === true) {
      void this.fence(live, "stopped in OpenCode")
    }
    this.maybeClose(park.sessionID)
  }

  /** Marks, or clears, the other running calls of the step a declined call belongs to. */
  private sweep(park: Park, swept: boolean): void {
    for (const other of this.parks.values()) {
      if (other !== park && other.sessionID === park.sessionID && this.running(other)) other.swept = swept
    }
  }

  /**
   * The user's answer to the ask OpenCode published for a parked call (§4.6). Only a
   * rejection is read here: it is what turns the `aborted` failure that follows into a
   * decline, so the plugin never parses the message OpenCode words it with.
   */
  permissionReplied(data: { readonly sessionID: string; readonly requestID: string; readonly reply: string }): void {
    const park = [...this.parks.values()].find(
      (candidate) => candidate.sessionID === data.sessionID && candidate.askID === data.requestID,
    )
    if (park === undefined) return
    park.asking = false
    if (data.reply !== "reject") return
    park.declined = true
    this.sweep(park, true)
    // The host publishes a declined step's failures only after its stream ends.
    const entry = this.entries.get(park.sessionID)
    if (entry?.live?.step.has(park) === true) this.closeStep(entry.live, entry)
  }

  /**
   * The notice that carries a declined call's turn onward (§4.6). OpenCode's own declined step
   * ends there and sends no continuation, so something has to wake the session for the rest of
   * Vibe's turn; the text is a carrier that a request's admission recognises and never sends.
   */
  private async carrier(park: Park): Promise<void> {
    const text = `vibe-agent: the user declined ${park.tool} (${park.toolCallId}); Vibe continues its turn.`
    const entry = this.entries.get(park.sessionID)
    if (entry !== undefined) entry.carriers = [...(entry.carriers ?? []), text]
    const posted = await this.publish(park, {
      text,
      description: text,
      metadata: { source: "vibe-agent.carrier", callID: park.toolCallId },
      resume: true,
    })
    // A notice that never reached the host must not be awaited as one either: no request
    // will carry it, and a stale text would be spent by the next one that matches by chance.
    if (!posted && entry !== undefined) {
      const kept = (entry.carriers ?? []).filter((carried) => carried !== text)
      entry.carriers = kept.length === 0 ? undefined : kept
    }
  }

  /** Hands one backgrounded call's outcome back to Vibe as a wake (§3.9, §4.6). */
  private async deliver(park: Park, state: string, body: string, resume: boolean): Promise<void> {
    // The envelope the host's own background results carry, so the model reads one shape.
    const text =
      `<background-result kind="tool" id="${park.toolCallId}" state="${state}" tool="${park.tool}">\n` +
      `${body}\n</background-result>`
    await this.publish(park, {
      text,
      description: `${park.tool} ${state}`,
      metadata: { source: "vibe-agent", callID: park.toolCallId, state },
      resume,
    })
  }

  /**
   * Admits one synthetic inbox item, which is the only channel back into a session this plugin
   * does not own (§3.9). A failure is said out loud: the call's outcome has no other way to
   * reach Vibe, and a silent drop is exactly what the wake exists to prevent.
   */
  private async publish(park: Park, message: Omit<SyntheticMessage, "sessionID">): Promise<boolean> {
    const synthetic = this.options.synthetic
    // A host that offers no surface is the same loss as one that refuses: the call's outcome
    // has nowhere to go, and only a notice says so.
    if (synthetic === undefined) {
      this.wakeFailed(park, "the plugin was given no synthetic surface")
      this.note("wake.skipped", {
        sessionID: park.sessionID,
        toolCallId: park.toolCallId,
        reason: "no synthetic surface",
      })
      return false
    }
    try {
      await synthetic({ sessionID: park.sessionID, ...message })
      return true
    } catch (error) {
      this.wakeFailed(park, sanitize(error, 200))
      this.note("wake.failed", { sessionID: park.sessionID, toolCallId: park.toolCallId, reason: sanitize(error, 200) })
      return false
    }
  }

  /** Says out loud that a backgrounded call's outcome cannot reach Vibe (§3.11, §4.6). */
  private wakeFailed(park: Park, why: string): void {
    this.options.notify?.(
      "error",
      `vibe-agent: the result of the bridged call ${park.tool} (${park.toolCallId}) could not be posted to ` +
        `OpenCode (${why}), so Vibe will not see it. OpenCode's own tool call still shows it.`,
    )
  }

  /**
   * A `permission.asked` event for one of our bridged calls (ARCHITECTURE §4.6). OpenCode's own
   * rules and dock are the authority: the ask is left for the user, and the only thing kept here is
   * which request belongs to which parked call, so the user's answer can be read as one without
   * parsing any message. The ask is tied to the park by `source.id`, the call the host is
   * executing.
   */
  permissionAsked(data: {
    readonly sessionID: string
    /** The pending request's own id (`permission.asked`'s `id`). */
    readonly requestID?: string
    /** The tool call it belongs to (`source.id`), which is what ties it to a park. */
    readonly toolCallId?: string
  }): void {
    if (data.toolCallId === undefined) return
    const asked = this.parkOf(data.sessionID, data.toolCallId)
    if (asked !== undefined && data.requestID !== undefined) {
      asked.askID = data.requestID
      asked.asking = true
    }
  }

  /**
   * The parks of one session that this request answers: a continuation is a
   * request whose **last `role: "tool"` message**, wherever it sits in the prompt,
   * carries a parked call's injected id. The host does not promise that the result
   * is the request's last message — a steer promoted into the running turn is
   * recorded as a user message after the just-written tool result — but it does
   * replay the injected call and its result in every later request, so a tool
   * result in any earlier tool message is history, never a continuation: only the
   * last tool message is read. Matched by toolCallId only — never by child
   * session, state or text.
   */
  private parksToResolve(sessionID: string, prompt: LanguageModelV3Prompt): Park[] {
    const [last, ...earlier] = lastToolRun(prompt).map((message) =>
      message.content.flatMap((part) => (part.type === "tool-result" ? [part.toolCallId] : [])),
    )
    // A step of several calls can arrive as several messages, so the run is read whole. Only
    // when its last message answers a call still known here: otherwise it is history.
    const known = [...this.parks.values()].some(
      (park) => park.sessionID === sessionID && last?.includes(park.toolCallId) === true,
    )
    if (last === undefined || !known) return []
    const ids = new Set([...last, ...earlier.flat()])
    if (ids.size === 0) return []
    return [...this.parks.values()].filter(
      // A backgrounded park was already answered to Vibe: its result arrives as a wake, and a
      // continuation that carries it must not resolve it a second time.
      (park) => park.sessionID === sessionID && park.state !== "background" && ids.has(park.toolCallId),
    )
  }

  /**
   * A request whose last message answers an injected host call that is no
   * longer parked — its park was resolved or abandoned before this request
   * arrived. The result is late: it is discarded, never replayed, and no
   * prompt is sent for it. What a detached turn produced after its own stream
   * ended is replayed here, because this request is the next stream that carries
   * it and the finish below is the only one it gets (§4.6). A user message the
   * request also carries and Vibe has not been given is an ordinary turn's.
   */
  private async discardLate(input: RunInput, ids: ReadonlyArray<string>): Promise<void> {
    for (const toolCallId of ids) {
      this.note("park.late_result", { sessionID: input.sessionID, toolCallId, state: "retired" })
    }
    const entry = this.entries.get(input.sessionID)
    this.flush(input, entry)
    if (this.owes(entry, this.rendered(input, entry))) {
      return this.serialised(input.sessionID, () => this.turn(input))
    }
    this.rethrow(entry)
    input.emit({ type: "finish", reason: "stop", raw: "abandoned" })
  }

  /** Throws, once, the failure of a turn whose stream had already ended (§4.6). */
  private rethrow(entry: Entry | undefined): void {
    const failed = entry?.failed
    if (failed === undefined) return
    entry!.failed = undefined
    throw failed
  }

  /** Whether the request carries a user message Vibe has not been given (§3.4, §4.6). */
  private owes(entry: Entry | undefined, rendered: ReturnType<typeof transcript>): boolean {
    const seen = entry?.seen
    return seen !== undefined && rendered.users.length > seen.count && extendsDelivered(seen, rendered.keys)
  }

  /**
   * A request that meets a turn whose stream already ended at a parked call (§4.6): it
   * resolves the parks this request answers, replays what the turn produced after that stream
   * ended, rebinds the turn's sink to this request's stream and injects the call that was
   * waiting for one. It resolves when the turn ends — inside the turn, never through the
   * serialised queue, which the running turn still holds (§3.1). No prompt is sent for a
   * result: Vibe's turn is still inside the original `session/prompt`, waiting on the bridged
   * call this result answers. A request that also carries a user message the session has not
   * delivered yet — a steer the host promoted into the running turn — delivers it here, in the
   * same request, once the turn has settled. A request carrying nothing but the plugin's own
   * notices is not sent at all: it exists to hand the turn its next stream and call, and the
   * notices would otherwise reach Vibe as if the user had typed them.
   *
   * A resolved or late park leaves the registry here; a late result for a park that was already
   * failed or resolved is discarded, never replayed.
   */
  private async attach(input: RunInput, parks: Park[]): Promise<void> {
    const entry = this.entries.get(input.sessionID)
    const live = entry?.live
    this.note("turn.continuation", { sessionID: input.sessionID, calls: parks.map((park) => park.toolCallId) })
    const onAbort = () => {
      if (live && !live.fenced.value) void this.fence(live, "aborted")
    }
    input.signal.addEventListener("abort", onAbort, { once: true })
    try {
      if (live === undefined || live.fenced.value || live.finished.value) {
        // The turn is gone, or already answered with its own finish: every park was failed
        // closed with it, so these results are late and are discarded.
        for (const park of parks) {
          this.note("park.late_result", { sessionID: park.sessionID, toolCallId: park.toolCallId, state: park.state })
          this.drop(park)
        }
        this.flush(input, entry)
        // A turn that has answered and is still closing records its failure as it ends.
        if (live !== undefined && !live.fenced.value) await live.done
        // The turn is over, and what it owes is this request's to report: a violation that
        // landed after its stream closed would otherwise be lost (D4).
        if (live?.violation !== undefined) {
          if (entry !== undefined) entry.failed = undefined
          throw live.violation
        }
        const rendered = this.rendered(input, entry)
        if (await this.settleCarriers(entry, rendered, input)) return
        // A late result alone is answered with nothing; a request that met a detached turn's
        // leftovers, or that brings a new message, is an ordinary turn of its own.
        if (!this.owes(entry, rendered)) this.rethrow(entry)
        if (parks.length > 0 && !this.owes(entry, rendered)) {
          input.emit({ type: "finish", reason: "stop", raw: "abandoned" })
          return
        }
        await this.serialised(input.sessionID, () => this.turn(input))
        return
      }
      for (const park of parks) {
        // Vibe got this one from the host's event: the continuation only repeats it.
        if (park.state === "answered") {
          this.drop(park)
          continue
        }
        // What the step repeats for a command of a list is its start, not its result.
        if (park.shellID !== undefined) continue
        const result = toolResultOf(input.prompt, park.toolCallId)
        if (park.state !== "injected" || result === undefined) {
          this.note("park.late_result", { sessionID: park.sessionID, toolCallId: park.toolCallId, state: park.state })
          // A waiting park the host answered anyway is a shape this build never emits a
          // call for; failing it closed answers Vibe instead of leaving its MCP call to
          // the bound with no diagnostic.
          if (park.state === "waiting") this.onAbandon(park, "a result arrived before the park was injected")
          else this.drop(park)
          continue
        }
        park.state = "resolved"
        this.drop(park)
        // The native result crosses the MCP boundary as a result — `isError`
        // for a deny or decline, so Vibe keeps the text — never a JSON-RPC error.
        // BridgeResult's union forces the isError:true arm whenever ok is false.
        park.transport.reply(
          park.rpcId,
          result.isError
            ? { ok: false, isError: true, content: result.content }
            : { ok: true, content: result.content },
        )
        this.note("park.resolved", {
          sessionID: park.sessionID,
          toolCallId: park.toolCallId,
          rpcId: park.rpcId,
          isError: result.isError,
        })
      }
      this.flush(input, entry)
      // A steer can extend this stream by one prompt, so the turn's finish is held
      // until that is decided: any reason, not only a clean `end_turn`, would close
      // the stream before the reply it runs for. The park hand-off is not the turn's
      // finish and must still leave immediately, or the host never runs the call.
      let end: TurnEvent | undefined
      let handedOff = false
      const emit = (event: TurnEvent) => {
        if (event.type === "finish" && event.raw !== "tool-calls") end = event
        else {
          handedOff ||= event.type === "finish"
          input.emit(event)
        }
      }
      live.emit = emit
      live.detached = false
      // The calls Vibe sent while the turn was detached: the step they belong to is this one,
      // and nothing native is still open, so they are injected here (§4.6).
      if (!live.finished.value && !live.closing.value && !this.openNative(live)) this.injectWaiting(live, entry)
      await live.done
      // `live.done` resolves whatever the turn ended in, and this request is the stream the
      // turn's error belongs to: without this throw a stray native call that ran while the
      // host held the turn reaches only the toast (D4). The finish a failed turn emitted is
      // held like any other, so it is the error's to release.
      if (live.violation !== undefined) {
        if (entry !== undefined) entry.failed = undefined
        if (end !== undefined) input.emit(end)
        throw live.violation
      }
      // Every continuation awaits the same turn. A `tool-calls` finish, at a host call or at the
      // turn's end, closed this request's stream, and a later request takes the sink from an open one
      // (ARCHITECTURE §4.6). Only the stream still open and current can settle notices or deliver a
      // steer and its reply; the continuation its calls bring carries them otherwise.
      if (handedOff || live.emit !== emit) return
      const rendered = this.rendered(input, entry)
      if (await this.settleCarriers(entry, rendered, input)) return
      if (entry?.failed !== undefined && !this.owes(entry, rendered)) {
        if (end !== undefined) input.emit(end)
        this.rethrow(entry)
      }
      // A steer the host promoted into the running turn arrives as a user message
      // after the just-written tool result. The park resolved and the turn has
      // settled, so the undelivered message is sent now, in this same request —
      // queueing it behind the finished turn would leave the parked call to its
      // own MCP cap and abandon it with a "nothing ran" answer after it ran.
      if (this.owes(entry, rendered)) {
        await this.serialised(input.sessionID, () => this.turn(input))
      } else if (end !== undefined) input.emit(end)
    } finally {
      input.signal.removeEventListener("abort", onAbort)
    }
  }

  /** What one request renders to, the same reading `attach` and `turn` take of it (§3.4). */
  private rendered(input: RunInput, entry: Entry | undefined): ReturnType<typeof transcript> {
    return transcript(input.prompt, instructionSources(this.options.launcher.env, entry?.cwd, entry?.trust))
  }

  /**
   * Replays what a detached turn produced after its stream ended onto this request's stream
   * (§4.6): text, reasoning, native tool parts and the turn's remaining usage. A `finish`
   * belongs to the stream the host closed and is dropped; the usage does not, because this
   * request emits no measurement of its own and the turn's remainder would go uncounted.
   */
  private flush(input: RunInput, entry: Entry | undefined): void {
    const buffered = entry?.backlog ?? []
    if (entry !== undefined) entry.backlog = undefined
    for (const event of buffered) {
      if (event.type === "finish") continue
      input.emit(event)
    }
  }

  /**
   * Whether this request carries nothing but the notices the plugin itself enqueued (§4.6).
   * OpenCode's declined step ends without a continuation, so a notice is what wakes the
   * session for the rest of Vibe's turn; sending it on would show the model the plugin's own
   * bookkeeping as the user's words. When every undelivered message is one, nothing is sent
   * and the delivered count moves over them instead.
   */
  private async settleCarriers(
    entry: Entry | undefined,
    rendered: ReturnType<typeof transcript>,
    input: RunInput,
  ): Promise<boolean> {
    const seen = entry?.seen
    if (entry === undefined || seen === undefined) return false
    if (!extendsDelivered(seen, rendered.keys)) return false
    const fresh = rendered.users.slice(seen.count)
    if (fresh.length === 0 || !fresh.every((user) => this.known(entry, user))) return false
    const texts = entry.carriers ?? []
    // Only the notices this request carried are spent: one published after it was built is
    // still owed its own request, and dropping it here would send its text to Vibe.
    const remaining = texts.filter((text) => !fresh.includes(userBlock(text)))
    entry.carriers = remaining.length === 0 ? undefined : remaining
    const error = await this.persist(entry, seenOf(rendered.keys), entry.messages)
    if (error !== undefined) throw error
    // A notice is all that continues a declined call's turn, so its failure is said here.
    this.rethrow(entry)
    input.emit({ type: "finish", reason: "stop", raw: "stop" })
    return true
  }

  /**
   * Whether this request meets a turn whose stream already ended at a parked call (§4.6): the
   * turn is detached, it left output behind, one of its calls is waiting to be injected, or the
   * request carries nothing but the plugin's own notices.
   */
  private meetsDetached(input: RunInput): boolean {
    const entry = this.entries.get(input.sessionID)
    if (entry?.live?.detached === true || (entry?.backlog?.length ?? 0) > 0) return true
    for (const park of this.parks.values()) {
      if (park.sessionID === input.sessionID && park.state === "waiting") return true
    }
    if (entry === undefined || (entry.carriers === undefined && entry.heard === undefined)) return false
    const last = this.rendered(input, entry).users.at(-1)
    return last !== undefined && this.known(entry, last)
  }

  /** Whether a user message is one this plugin's notice, or a completion Vibe already has (§4.6). */
  private known(entry: Entry, user: string): boolean {
    return entry.carriers?.some((text) => user === userBlock(text)) === true || entry.heard?.includes(hash([user])) === true
  }

  /**
   * The host's inbox events (ARCHITECTURE §3.5, §3.9). An enqueued synthetic background
   * notification is remembered per session until a request delivers it — only the
   * notification id is kept, never the child session, state or text. A user message the
   * host enqueued (or promoted) as a `steer` cancels the running turn so the request
   * that follows carries it, and a cancellation takes back what the two events above
   * recorded (`withdraw`). Everything else changes nothing: a queued delivery, a
   * synthetic item that reports no background work, the turn's own message, a session
   * with no live turn.
   */
  inboxEvent(
    type: "session.inbox.enqueued" | "session.inbox.cancelled" | "session.inbox.delivery.changed",
    data: unknown,
  ): void {
    const record = data as
      | {
          sessionID?: unknown
          inboxID?: unknown
          delivery?: unknown
          item?: { type?: unknown; delivery?: unknown; payload?: { text?: unknown; metadata?: unknown } }
        }
      | undefined
    if (typeof record?.sessionID !== "string" || typeof record.inboxID !== "string") return
    const { sessionID, inboxID } = record
    if (type === "session.inbox.cancelled") {
      this.withdraw(sessionID, inboxID)
      return
    }
    if (type === "session.inbox.enqueued" && record.item?.type === "synthetic") {
      // The wake ledger is the bridge's (§3.9): with it off nothing reads it, and a synthetic
      // item is a background result, never a steer. Every background result is one — a shell
      // command OpenCode moved to the background, a subagent, a code-mode job, generated
      // media — and each names the work it reports by an id; the ledger still keys on the
      // notification id alone, and the id is recorded so a line names what woke the session.
      if (this.bridge === undefined) return
      const metadata = Option.getOrUndefined(
        Schema.decodeUnknownOption(BACKGROUND_METADATA)(record.item.payload?.metadata),
      )
      if (metadata === undefined || !BACKGROUND_SOURCES.has(metadata.source)) return
      const background = metadata.jobID ?? metadata.childID ?? metadata.shellID ?? metadata.callID
      if (background === undefined || background.length === 0) return
      // An id the ledger already commits was delivered: publishing it again would refuse
      // every later request that still carries it (§3.9). Before `restore` has read the
      // row this reading is empty; `restore` subtracts the row's committed ids from the
      // set for that case.
      const committed = this.entries.get(sessionID)?.wakes
      if (committed !== undefined && committed.includes(inboxID)) return
      const set = this.pendingWakes.get(sessionID) ?? new Set<string>()
      set.add(inboxID)
      this.pendingWakes.set(sessionID, set)
      this.note("wake.enqueued", { sessionID, notification: inboxID, source: metadata.source, id: background })
      const text = record.item.payload?.text
      if (metadata.source === "shell" && metadata.shellID !== undefined && isString(text)) {
        this.commandEnded(sessionID, metadata.shellID, { inboxID, text, state: metadata.state })
      }
      return
    }
    const steer =
      type === "session.inbox.enqueued"
        ? record.item?.type === "user" && record.item.delivery === "steer"
        : record.delivery === "steer"
    if (!steer) return
    // The host publishes an enqueued event for every prompt — the one that starts the
    // running turn included — and the inbox id is the message id, so a steer the request
    // being served already carries is that turn's own message (§3.5).
    if (this.serving.get(sessionID)?.includes(inboxID) === true) return
    const live = this.entries.get(sessionID)?.live
    if (live === undefined) return
    this.steer(live, inboxID)
  }

  /**
   * The host cancelled an inbox message (ARCHITECTURE §3.5, §3.9). A notification id no
   * request has carried yet leaves the pending set, so the `context` hook publishes
   * nothing for a result the user withdrew; a committed id is not pending and the row that
   * holds it is never touched here. A steer this turn recorded before Vibe took it leaves
   * that record too, and a record that empties fires nothing: the turn it would have
   * cancelled has no message left to replace it, so cancelling would end it for nothing. A
   * steer that already sent its cancel is not undone — the turn is closing on it, and the
   * message travels to Vibe in the request the host sends next.
   */
  private withdraw(sessionID: string, inboxID: string): void {
    this.pendingWakes.get(sessionID)?.delete(inboxID)
    // This is the one inbox event that can leave a session with nothing to do: the
    // notification it was waiting for is gone, so its idle clock is reconsidered (§3.1).
    // A session with a live turn still has work, and nothing is armed for it.
    this.clockOn(sessionID)
    const live = this.entries.get(sessionID)?.live
    const recorded = live?.steer
    if (live === undefined || recorded === undefined || !recorded.delete(inboxID)) return
    if (recorded.size > 0) return
    live.steer = undefined
    this.note("turn.steer_withdrawn", { sessionID })
  }

  /**
   * The message ids of the request the host is building, read from the `context` hook
   * before the request reaches `run()`. Held per session rather than on the entry,
   * because the hook runs before the entry a turn creates exists, and a turn's own
   * message must not cancel it (ARCHITECTURE §3.5).
   */
  requestIds(sessionID: string, ids: readonly string[]): void {
    this.serving.set(sessionID, ids)
  }

  /**
   * The notification ids one request carries, in message order: the
   * intersection of the request's message ids with the session's pending set.
   * The `context` hook publishes exactly these under the wake channel.
   */
  wakeIdsFor(sessionID: string, messageIds: ReadonlyArray<unknown>): string[] {
    const pending = this.pendingWakes.get(sessionID)
    if (pending === undefined) return []
    return messageIds.filter((id): id is string => typeof id === "string" && pending.has(id))
  }

  // ------------------------------------------------------------------ fencing

  /**
   * Interrupts and *joins* every outstanding assertion fiber of this turn — their
   * finalizers are what remove a pending approval from the host's UI. It is the
   * one fence every terminal path runs: a clean finish, a prompt failure, abort,
   * `session.deleted`, dispose and a child exit that surfaces as a failed prompt.
   */
  private joinFibers(live: Live): Promise<void> {
    live.closing.value = true
    live.join ??= (async () => {
      const fibers = [...live.fibers]
      live.fibers.clear()
      await Promise.all(fibers.map((fiber) => Effect.runPromise(Fiber.interrupt(fiber)).catch(() => undefined)))
    })()
    return live.join
  }

  /**
   * Stops admission, joins the turn's assertion fibers, sends `session/cancel` and
   * waits for the prompt to settle within a bounded time. The child is kept only
   * when the prompt settled and the job holds nothing but `vibe-acp`; a fence
   * during setup, an unsettled prompt or an unreadable membership terminates the
   * tree, and the next turn joins that retirement before it respawns (§3.5).
   */
  private fence(live: Live, reason: string): Promise<void> {
    live.stop ??= this.stopping(live, reason)
    return live.stop
  }

  private async stopping(live: Live, reason: string): Promise<void> {
    live.fenced.value = true
    this.stopQuiet(live)
    this.note("turn.fenced", { sessionID: live.sessionID, reason })
    // A fenced step abandons its parks: the parked call is failed closed and
    // any late native result is discarded.
    this.abandonParks(live.sessionID, `fenced: ${reason}`)
    // And its questions: nobody is looking at a form this turn opened, so it is cancelled
    // in the host — which settles the wait and answers Vibe `cancel` while its child is
    // still there to hear it. Left to the settle bound below, the answer would be lost:
    // the child is retired at that point, and a dead pipe delivers nothing (§4.7).
    await this.cancelElicitations(live.sessionID)
    await this.joinFibers(live)
    const entry = this.entryOf(live)
    const client = entry?.child
    if (!entry || !client) return
    if (entry.vibeSessionId !== undefined) await client.cancel(entry.vibeSessionId)
    // A fence during setup has no prompt to settle: the child is retired rather
    // than waited on, so the session queue cannot stick on a handshake.
    const settled =
      live.pending === undefined ? false : await settles(live.pending, this.options.cancelSettleMs ?? CANCEL_SETTLE_MS)
    const members = client.members()
    this.note("turn.settled", { sessionID: live.sessionID, settled })
    if (settled && members === 1) return
    this.note("session.retired", {
      sessionID: entry.sessionID,
      reason: live.pending === undefined ? "setup" : settled ? "membership" : "unsettled",
      members: members ?? "unreadable",
    })
    await this.retire(entry, "immediate")
    live.abandon()
  }

  /**
   * Steers a running turn: the host enqueued a message as a `steer`, so this turn is
   * cancelled for the prompt the host sends next (ARCHITECTURE §3.5). It is synchronous,
   * so no await can ever sit before the cancel: one would let this turn end and the
   * follow-up start, and the late cancel would then hit the turn carrying the steer.
   * Nothing else is done to the turn either — the prompt's own `cancelled` answer ends it
   * through the settle path, which joins the fibers and keeps the child: no settle bound,
   * no retirement, no abandon.
   *
   * The reply limit still runs on a steered turn: a Vibe that never answers the cancel is
   * ended by it like any other silence (§3.1).
   *
   * A turn Vibe has not taken yet is not cancelled: the runtime ignores `session/cancel`
   * while no turn is active (`vibe/acp/session.py:40-43`), so the cancel would be dropped
   * and this turn would close with nothing left to end it — every later ask answered
   * `cancelled`, every later steer swallowed. Such a turn records the steer's inbox id
   * instead, and `update` cancels on the first evidence that Vibe is running it. The id is
   * what a later cancellation removes: an update that proves nothing yet leaves the record
   * as it was, and an id the host withdraws before the turn runs leaves no reason to
   * cancel at all.
   */
  private steer(live: Live, inboxID?: string): void {
    if (live.fenced.value || live.closing.value) return
    // A parked bridged call is answered by the continuation of the same request, which
    // carries the steer too (§4.6): cancelling here would discard the native result.
    const parked = [...this.parks.values()].some(
      (park) =>
        park.sessionID === live.sessionID &&
        (park.state === "injected" || park.state === "waiting" || (park.state === "answered" && live.detached)),
    )
    if (parked) return
    if (live.accepted !== true) {
      // Called from `update` with no id, that is a record already made: nothing new to add.
      if (inboxID === undefined) return
      const recorded = live.steer ?? new Set<string>()
      recorded.add(inboxID)
      live.steer = recorded
      return
    }
    const entry = this.entryOf(live)
    const client = entry?.child
    const vibeSessionId = entry?.vibeSessionId
    if (client === undefined || vibeSessionId === undefined) return
    // The cancel answers every steer recorded so far, so no record is left behind for a
    // cancellation to withdraw: one that arrives now describes a fired steer.
    live.steer = undefined
    live.closing.value = true
    this.note("turn.steered", { sessionID: live.sessionID })
    // `cancel` never rejects and swallows its own transport failure, so the notice needs
    // nothing awaited and nothing caught here.
    void client.cancel(vibeSessionId)
    // ACP requires every pending `session/request_permission` to be answered `cancelled`
    // once the turn is cancelled, and joining the fibers is what answers an ask that is
    // still up: its finalizers withdraw the host's approval instead of leaving a decision
    // whose grant would reach a turn the user steered away from (§4.6). It is memoised, so
    // the settle path joins this same one rather than interrupting twice.
    void this.joinFibers(live)
  }

  /** The entry a live turn belongs to, if the registry still holds it. */
  private entryOf(live: Live): Entry | undefined {
    const entry = this.entries.get(live.sessionID)
    return entry?.live === live ? entry : undefined
  }

  // --------------------------------------------------------------- retirement

  /** Reopens just this conversation on the next turn, using a fresh credential read (§3.1, §5). */
  async reconnect(sessionID: string): Promise<"ready" | "busy" | "closed" | "unconfirmed"> {
    if (this.disposed || this.closed.has(sessionID)) return "closed"
    if (this.busy(sessionID)) return "busy"
    const entry = this.entries.get(sessionID)

    // The spare can predate the credential change. This conversation skips it,
    // even if reopening the journal takes more than one attempt. A saved
    // conversation may have no entry until it first runs in this activation.
    this.spare?.reconnecting.add(sessionID)
    if (entry?.child !== undefined) {
      this.note("child.reconnect", { sessionID })
      await this.retire(entry, "graceful", true)
    }
    return entry?.unconfirmed === undefined ? "ready" : "unconfirmed"
  }

  /**
   * Reconsiders this session's idle clock (ARCHITECTURE §3.1): armed when it has nothing
   * to do, cleared when it has. An armed clock is restarted rather than joined, because
   * the question it asks is "has nothing happened since", and every activity is an answer.
   */
  private armIdle(entry: Entry): void {
    this.stopIdle(entry)
    const timeout = this.options.idleTimeoutMs
    if (timeout === undefined || timeout <= 0 || !this.idle(entry)) return
    const timer = setTimeout(() => {
      entry.idle = undefined
      this.retireIdle(entry)
    }, timeout)
    // A clock is never a reason for the host to stay up, exactly as the shutdown polls are not.
    timer.unref?.()
    entry.idle = timer
  }

  /** Clears this session's clock. Safe on an entry that has none, so every end may call it. */
  private stopIdle(entry: Entry): void {
    if (entry.idle === undefined) return
    clearTimeout(entry.idle)
    entry.idle = undefined
  }

  /** The entry for a session, if this instance still holds one, with its clock reconsidered. */
  private clockOn(sessionID: string): void {
    const entry = this.entries.get(sessionID)
    if (entry !== undefined) this.armIdle(entry)
  }

  /**
   * A live or queued turn, a child still shutting down, a parked call (§4.6),
   * an open question, or an undelivered background result counts as work even
   * when there is no child. Both the idle clock and reconnect use this check.
   */
  private busy(sessionID: string): boolean {
    const entry = this.entries.get(sessionID)
    if (entry?.live !== undefined || entry?.closing !== undefined || this.queues.has(sessionID)) return true
    for (const park of this.parks.values()) {
      if (park.sessionID === sessionID) return true
    }
    for (const pending of this.elicitations.values()) {
      if (pending.sessionID === sessionID) return true
    }
    return [...(this.pendingWakes.get(sessionID) ?? [])].some((id) => !this.summarised.has(id))
  }

  private idle(entry: Entry): boolean {
    return entry.child !== undefined && !this.busy(entry.sessionID)
  }

  /**
   * Retires a child whose clock ran out, through the same contained teardown every other
   * end uses (§3.5). The entry keeps its Vibe session id and its delivered counts, so the
   * next turn spawns one and `session/load`s that session rather than seeding a new one:
   * the idle retirement costs a cold start, and it costs nothing else (§3.1).
   *
   * Everything is read again here, because a clock fires on its own schedule: a session
   * that picked up work in the meantime keeps its child, and one whose plugin is shutting
   * down leaves the teardown to `dispose`.
   */
  private retireIdle(entry: Entry): void {
    if (this.disposed || this.entries.get(entry.sessionID) !== entry || !this.idle(entry)) return
    this.note("child.idle_retired", { sessionID: entry.sessionID })
    void this.retire(entry, "graceful", true)
  }

  /** A child that exited on its own is retired like any other: its tree is ended. */
  private exited(entry: Entry, client: AcpClient): void {
    // A stale exit belongs to a child that was already retired: it must never
    // retire the newer one that replaced it.
    if (entry.child !== client) return
    this.note("child.exited", { sessionID: entry.sessionID })
    void this.retire(entry, "immediate")
  }

  /**
   * Terminates one child's tree and forgets it, keeping the Vibe session id so the
   * next turn `session/load`s it. `immediate` skips the stdin grace and kills the
   * tree now. Single-flight: every caller for the same child joins one teardown,
   * and the next spawn awaits it before it starts. `idle` records that this end was
   * the idle clock's, or one that follows another process's row, which is what lets the load
   * that follows recover with a seed instead of refusing (§3.1).
   */
  private retire(entry: Entry, mode: Mode, idle = false): Promise<void> {
    // Whatever ends the child, no clock outlives it: a timer left behind would fire on a
    // session whose child is already gone, and dispose must leave nothing scheduled.
    this.stopIdle(entry)
    if (entry.live !== undefined) this.stopQuiet(entry.live)
    // The pipe is that child's, so its hello and its silence say nothing about the one that
    // replaces it: the next turn waits for a hello of its own (§4.6). Waking the waiter stops
    // a wait that outlived its child.
    this.hellos.delete(entry.sessionID)
    this.wakeHello(entry.sessionID)
    entry.idleRetired = idle ? true : undefined
    entry.caller = undefined
    entry.bridgeLost = undefined
    const client = entry.child
    if (!client) return entry.closing ?? Promise.resolve()
    entry.child = undefined
    // The surface belonged to that child's handshake; the next one decides again (§4.7).
    entry.forms = undefined
    entry.options = undefined
    entry.pinned = undefined
    entry.checkedModel = undefined
    // The counters this child wrote are gone with it, so the entry starts the next turn
    // from what it loads. The turn that already prompted this child still reports against
    // them, so they move to it instead of being dropped (§3.6) — and only to it: a turn
    // that has not prompted yet, as a lineage restart's does not, is measured from its own
    // new session, never from the one this retirement is ending.
    if (entry.live?.delivered === true && entry.live.baseline === undefined) entry.live.baseline = entry.baseline
    entry.baseline = undefined
    const closing = this.closing(entry, client, mode)
    entry.closing = closing
    void closing.finally(() => {
      if (entry.closing === closing) entry.closing = undefined
    })
    return closing
  }

  private async closing(entry: Entry, client: AcpClient, mode: Mode): Promise<void> {
    let note: string
    try {
      if (mode === "immediate") client.terminate()
      const teardown: Teardown = await client.close()
      if (teardown.confirmed) {
        entry.unconfirmed = undefined
        return
      }
      note = teardown.note ?? "the teardown reported no confirmation"
    } catch {
      note = "the close call threw"
    }
    // The tree was not proven gone, so the entry keeps the outcome: a replacement
    // must not start beside it (§3.5), and the next attempt retries the teardown.
    entry.unconfirmed = { client, note }
    this.note("teardown.unconfirmed", { sessionID: entry.sessionID, note })
  }

  /**
   * Retries a retirement that could not be confirmed before anything new starts.
   * While the old tree still cannot be proven gone the replacement is refused with
   * the reason; the outcome stays on the entry, so a later turn tries again.
   */
  private async reap(entry: Entry): Promise<void> {
    const pending = entry.unconfirmed
    if (!pending) return
    const teardown = await pending.client.close().catch(() => undefined)
    if (teardown?.confirmed === true) {
      entry.unconfirmed = undefined
      this.note("teardown.confirmed", { sessionID: entry.sessionID })
      return
    }
    throw new Refused(
      `vibe-agent: the previous Vibe child for this OpenCode session could not be confirmed gone ` +
        `(${pending.note}), so no replacement is started beside it. Close whatever it left running and retry; ` +
        "the next attempt retries the teardown.",
    )
  }
}

/**
 * The plan of a turn that seeds a new Vibe session. The seed is the whole visible history,
 * checkpoint included: it is Vibe's context now, so nothing of the old lineage, nor its mirror,
 * survives (§3.3, §3.4).
 */
function asSeed(plan: Plan): Plan {
  return {
    ...plan,
    seedSession: true,
    restart: false,
    catchUp: undefined,
    foreign: plan.seedForeign,
    checkpoint: false,
    mirror: false,
    behind: [],
  }
}

/** The steps whose timeout restarts the message, as its error words them (§3.1). */
const RESTARTED_STEPS: Partial<Record<StepKey, string>> = {
  start: "starting Vibe",
  load: "loading the saved session",
  settings: "changing a setting",
  compact: "compacting the conversation",
}

/** The steps whose timeout restarts an undo or a fork once (§3.1, §3.4). */
const BRANCH_STEPS: ReadonlySet<StepKey> = new Set<StepKey>(["start", "load", "history"])

/** How one step reads in the error a second limit fails a message with (§3.1). */
const STEP_TAKEN: Readonly<Partial<Record<StepKey, string>>> = {
  ...RESTARTED_STEPS,
  history: "rewinding or forking the conversation",
}

/** What a message fails with once its one restart also reached a limit. */
function gaveUp(first: StepTimeout, second: StepTimeout): StepTimeout {
  const took = (timeout: StepTimeout) =>
    `${STEP_TAKEN[timeout.step] ?? timeout.step} took longer than ${timeout.seconds} s`
  const said = first.step === second.step ? `${took(second)}, twice` : `${took(second)}, after ${took(first)}`
  return new StepTimeout(
    second.step,
    second.seconds * 1000,
    `vibe-agent: ${said}, so your message was not sent. It goes to Vibe together with your next message: ` +
      `write "continue" to go on, or change "timeouts.${second.step}" in vibe-agent.json.`,
  )
}

/** What the replay of a saved session says about the cut an interrupted undo asked for (§3.4). */
type RewindVerdict = "applied" | "not applied" | "neither"

/** Whether two replays list the same journal ids at every position. */
function sameIds(left: ReadonlyArray<string | undefined>, right: ReadonlyArray<string | undefined>): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index])
}

/** Whether the saved replay shows the undo's cut, the state before it, or neither. */
function rewindVerdict(
  before: ReadonlyArray<string | undefined>,
  after: ReadonlyArray<string | undefined>,
  target: string,
  at: number,
): RewindVerdict {
  // The target is the entry at `at`, so a shorter replay equal to the prefix before it is the cut.
  if (after.length === at && sameIds(before.slice(0, at), after) && !after.includes(target)) return "applied"
  if (sameIds(before, after) && after[at] === target) return "not applied"
  return "neither"
}

/** Resolves when `work` does or `signal` aborts; a Stop ends a turn waiting on a fork (§3.1). */
function untilAborted(work: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const done = () => {
      signal.removeEventListener("abort", done)
      resolve()
    }
    signal.addEventListener("abort", done, { once: true })
    void work.then(done, done)
  })
}

/** What the one warning says when a message's arrival could not be settled (§3.1). */
function unprovenNotice(): string {
  return (
    "Vibe's saved session shows neither that your earlier message arrived nor that it did not, so it may " +
    "already have run: check what it may have changed before sending it again. This conversation continues in " +
    "a new Vibe session seeded with the history OpenCode shows."
  )
}

/** The refusal for a verdict storage would not take: nothing is sent on it. */
function unrecorded(error: Error): Error {
  return new Refused(
    `vibe-agent: this request was not sent: the saved Vibe session was recovered but that recovery could not ` +
      `be recorded (${error.message.replace(/^vibe-agent: /, "")}), so what the session holds is still unproven. ` +
      "Send the message again once storage is available.",
  )
}

/** What the one warning a rebuilt session sends says (§3.4). */
function rebuiltNotice(): string {
  return (
    "The Vibe session stopped responding while the conversation was being rewound or forked, and its saved " +
    "session could not be reused, so the conversation was rebuilt in a new Vibe session from the history " +
    "OpenCode shows. The messages are intact; Vibe's own tool, approval and cache state starts over."
  )
}

/** How a retirement ends the child: after the stdin grace, or now. */
type Mode = "graceful" | "immediate"

function option(options: ReadonlyArray<ConfigOption>, id: string): ConfigOption | undefined {
  return options.find((candidate) => candidate.id === id)
}

/** Whether two snapshots hold the same settings, by id and effective value. */
function sameOptions(left: ReadonlyArray<ConfigOption>, right: ReadonlyArray<ConfigOption>): boolean {
  if (left.length !== right.length) return false
  return left.every((value) => right.some((other) => other.id === value.id && other.currentValue === value.currentValue))
}

function contentOf(update: Record<string, unknown>): string | undefined {
  const content = update.content as { type?: string; text?: string } | undefined
  return content?.type === "text" && content.text ? content.text : undefined
}

/** Vibe announces the tool name in `_meta.tool_name` (`session_updates.py:696-704`). */
function toolName(update: Record<string, unknown>): string | undefined {
  const meta = update._meta as { tool_name?: unknown } | undefined
  return typeof meta?.tool_name === "string" && meta.tool_name.length > 0 ? meta.tool_name : undefined
}

/**
 * Whether an update is Vibe's own compaction checkpoint rather than a tool call (§3.3). The
 * checkpoint row (`_projector.py:468-515`) is projected as a `tool_call` and a
 * `tool_call_update` that carry `_meta.checkpoint_kind: "compaction"`, `kind: "think"` and no
 * `_meta.tool_name` (`vibe/acp/session_updates.py:813-849`), which is how the pair is told from
 * a native call and from the `/compact` command's own pair, which carries no `_meta` at all.
 */
function isCompactionCheckpoint(update: Notification): boolean {
  const kind = update.sessionUpdate
  if (kind !== "tool_call" && kind !== "tool_call_update") return false
  // SAFETY: `_meta` is an untyped extension bag. A value that is not an object carries no
  // `checkpoint_kind`, and a property read on a primitive answers `undefined` rather than
  // throwing, so this claims a name only: the value stays `unknown` and the comparison alone
  // interprets it.
  const meta = update._meta as { checkpoint_kind?: unknown } | undefined
  return meta?.checkpoint_kind === "compaction"
}

/**
 * Whether a compaction checkpoint reached a terminal success (§3.3). Only the completion of
 * a checkpoint counts: a start has run nothing, and a `session/load` replay is a single
 * `tool_call` carrying the end status, which is not a completion update. Of the completions,
 * `rawOutput` names the outcome — `"compacted"` on the runtime that reports it, absent on
 * 3.2.3, which sends `summaryLength`, `oldSessionId` and `newSessionId` — while `"failed"`,
 * `"cancelled"` and an `error` object describe a compaction that left the context as it was
 * (the statuses the checkpoint variants declare, `acp/schema.py:4346-4379,4381-4389`).
 */
function checkpointSucceeded(update: Notification): boolean {
  if (update.sessionUpdate !== "tool_call_update") return false
  if (update.status !== "completed") return false
  // SAFETY: `rawOutput` is the outcome bag when Vibe sends one. A primitive or null carries
  // neither field and a property read on it answers `undefined`, so this claims names only:
  // `outcome` and `error` stay `unknown` and are compared, not trusted.
  const details = update.rawOutput as { outcome?: unknown; error?: unknown } | null | undefined
  if (details?.outcome !== undefined && details.outcome !== "compacted") return false
  return details?.error === undefined || details.error === null
}

/** The text a terminal update carries: its ACP content blocks, then `rawOutput`. */
function resultText(update: Record<string, unknown>, failure: boolean): string {
  const parts = (Array.isArray(update.content) ? update.content : [])
    .map((block) => (block as { content?: { text?: unknown } }).content?.text)
    .filter((text): text is string => typeof text === "string")
  if (typeof update.rawOutput === "string") parts.push(update.rawOutput)
  if (parts.length === 0) {
    // A shell's terminal update carries its transcript in `rawOutput.output`, and a
    // call whose first sight is already terminal has no display block at all
    // (`vibe/app_server/_effect_models.py:23-37`), so its result is not a placeholder.
    const output = (update.rawOutput as { output?: unknown } | undefined)?.output
    if (typeof output === "string") parts.push(output)
  }
  const text = parts.join("\n").trim()
  if (text.length === 0) return failure ? "The call failed." : "The call completed."
  return text.length > 100_000 ? `${text.slice(0, 100_000)}…` : text
}

/**
 * Whether Vibe refused the call before running it: a `failed` update whose `rawOutput` carries
 * `tool_denied` — the display content beside it being the human half ("Tool execution denied
 * by approval policy") — or one of the codes Vibe itself calls a refused call,
 * `invalid_tool_call` and `tool_arguments_contract_mismatch`
 * (`vibe/app_server/_session_api_projection.py:129`, "a call the Runtime refused before
 * running it"). A skill the mode's disabled catalogue does not hold fails the first way, and
 * no approval is recorded, so a `tool_denied`-only reading took it for a call that ran. The
 * recorded update nests the code under `error`, and Vibe's `_raw_output` can also hand the
 * error object back as `rawOutput` itself, so both are read. Decoded rather than probed,
 * because the update is wire data from another process; excess properties are stripped.
 */
const REFUSED_CODES = Schema.Literals(["tool_denied", "invalid_tool_call", "tool_arguments_contract_mismatch"])

const POLICY_REFUSAL = Schema.Struct({
  rawOutput: Schema.Union([
    Schema.Struct({ error: Schema.Struct({ code: REFUSED_CODES }) }),
    Schema.Struct({ code: REFUSED_CODES }),
  ]),
})

function refused(update: Notification): boolean {
  return Option.isSome(Schema.decodeUnknownOption(POLICY_REFUSAL)(update))
}

/**
 * The part a native Vibe call refused before it ran leaves: the model
 * asked for a tool that is switched off, so the part says what it tried and that the tools
 * it was told to use are OpenCode's. The turn carries on, because a model's wrong guess is
 * not the session's failure.
 */
function strayRefused(tool: string): string {
  return (
    `Vibe tried its own \`${tool}\`, which is off here, so nothing ran. ` +
    "Use OpenCode's tools from `run_typescript`."
  )
}

/**
 * Why a native Vibe tool could be there at all, and the fix: the denylist this plugin sets is what
 * refuses the names it lists at the approval gate, and a name it lists can still be attempted, and a call the runtime refuses before that gate is
 * not one that ran — so a call that did run is either a name it does not know — one a newer
 * Vibe added — or a layer above this plugin putting a tool back. Vibe offers no pre-turn tool
 * list to check (mistral-vibe#2036), which is why this travels with both sentences that report one (D4).
 */
const STRAY_CAUSE_FIX =
  "The denylist still holds for " +
  `every name it lists, so this is a tool name it does not know (a newer Vibe's own) or one a layer above it ` +
  `put back: an agent profile's enabled_tools, or an enforced organisation/admin config. ` +
  "Remove that override; for a tool only a newer Vibe has, update this plugin."

/**
 * The one sentence a native Vibe call that ran earns, on the session
 * error and on the toast.
 */
function strayRan(tool: string): string {
  return `vibe-agent: Vibe ran its own \`${tool}\` although this plugin switches Vibe's own tools off. ${STRAY_CAUSE_FIX}`
}

/**
 * The sentence an ask for one earns: the call never ran, because the ask was answered
 * rejected without reaching OpenCode's approval flow, and the turn stops on the same cause.
 */
function strayAsked(tool: string): string {
  return (
    `vibe-agent: Vibe asked to run its own \`${tool}\` although this plugin switches Vibe's own tools off; it was refused and ` +
    `nothing ran. ${STRAY_CAUSE_FIX}`
  )
}

/** The summary a completed `/compact` update carries (`vibe/acp/utils.py:285-296`). */
function compactionText(update: Notification): string | undefined {
  const blocks: ReadonlyArray<unknown> = Array.isArray(update.content) ? update.content : []
  const text = blocks
    .flatMap((block) => {
      const decoded = Option.getOrUndefined(Schema.decodeUnknownOption(COMPACT_CONTENT)(block))
      const part = decoded?.content?.text
      return part === undefined ? [] : [part]
    })
    .join("\n")
    .trim()
  return text.length > 0 ? text : undefined
}

/** One `/compact` capture, with a promise that settles on its completed or failed update. */
function compactionCapture(): CompactCapture {
  let settle = () => {}
  const settled = new Promise<void>((resolve) => {
    settle = resolve
  })
  return { settled, settle }
}

/** Waits `ms` without holding the process open; used only for the update grace above. */
function after(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/** Vibe's `SessionOpenElsewhereError` (vibe/acp/exceptions.py:61,118-126). */
const SESSION_OPEN_ELSEWHERE = -31011
/** The messages runtimes have named another owner with, for one that sends no code of its own. */
const HELD_ELSEWHERE = /SessionBusy|session is leased|session is already open|session is open in another/i

/** A `session/load` failure, named as what the user has to do about it (§3.1). */
function loadFailure(sessionId: string, error: unknown): ReopenRefused {
  const text = sanitize(error, 400)
  const message =
    `vibe-agent: the saved Vibe session ${sessionId} could not be reopened (${text}). Its log may have been ` +
    "removed or its Vibe home changed. Start a new OpenCode session to begin a fresh Vibe session."
  // Vibe's raw message decides poison, before truncation and ahead of the busy regex: the
  // rejection can sit behind a long prefix, and that prefix can match `/locked/` ("blocked").
  const raw = rawFailureMessage(error)
  if (raw !== undefined && raw.includes("cannot be reconfigured after session creation")) {
    return new ReopenRefused(message, text, "poison")
  }
  const code = (error as { code?: unknown } | undefined)?.code
  // A sign-in refusal is not about the journal, and a new session would be refused too. The
  // error already says what to run.
  if (code === UNAUTHENTICATED && error instanceof Error) {
    const refused = `vibe-agent: the saved Vibe session ${sessionId} could not be reopened. ${error.message}`
    return new ReopenRefused(refused, text)
  }
  // Read from the code and Vibe's own message only: `text` also carries the child's stderr, and
  // a word there such as "locked" must not replace a session nobody else holds.
  if (code === SESSION_OPEN_ELSEWHERE || (raw !== undefined && HELD_ELSEWHERE.test(raw))) {
    return new ReopenRefused(
      `vibe-agent: the Vibe session ${sessionId} is owned by another live process (${text}). Close the other ` +
        "Vibe client using this account and session, then retry; a session has one owner at a time.",
      text,
      "held",
    )
  }
  return new ReopenRefused(message, text)
}

/**
 * What a reopen that failed costs, said where the user reads it (§3.1, §3.11). The turn
 * itself recovers, so this is a warning and not an error: what starts over is Vibe's own
 * state, never the conversation, which OpenCode still holds. `cause` names what failed:
 * a child this plugin ended itself, a journal Vibe can no longer replay, or another process's hold.
 */
const REOPEN_FAILED_WHY: Readonly<Record<ReopenCause, string>> = {
  idle: "after the plugin closed its child",
  poison: "because its saved journal can no longer be replayed",
  held: "because another process has it open",
}

function replacedNotice(sessionId: string, reason: string, cause: ReopenCause): string {
  const why = REOPEN_FAILED_WHY[cause]
  return (
    `The Vibe session ${sessionId} could not be reopened ${why} (${reason}), ` +
    "so this conversation continues in a new Vibe session seeded with the history OpenCode still shows. The " +
    "messages are intact; Vibe's own tool, approval and cache state starts over."
  )
}

/**
 * The codes that mean no handler ran at all (§3.1): JSON-RPC rejects the request before
 * the method is dispatched. Every other code stays uncertain — Vibe's server and
 * application codes are raised *inside* a turn (rate limit, configuration, conversation
 * limit, context too long, refusal, compaction failure: `vibe/acp/exceptions.py:1-30`),
 * and a transport failure carries no code, so neither says whether the prompt was taken.
 */
const PRE_ADMISSION = new Set([-32600, -32601, -32602])

/**
 * Whether Vibe refused the request before anything could run (§3.1). The stale-turn
 * refusal is pre-admission on its own evidence: the runtime raises it instead of starting
 * a turn, which is why the recovery may resend the prompt at all, so its request is taken
 * back exactly like the codes that never reached a handler.
 */
function refusedBeforeAdmission(error: unknown): boolean {
  const code = (error as { readonly code?: unknown } | undefined)?.code
  return (typeof code === "number" && PRE_ADMISSION.has(code)) || turnStillRunning(error)
}

/**
 * Whether Vibe refused the prompt because it still believes a turn is running — the
 * turn a crashed child cut off (§3.1). This refusal has no code of its own: it is the
 * runtime's own `RuntimeError` reaching the client as an internal error
 * (`vibe/app_server/session.py:392`, `vibe/acp/agent.py:1025-1029`), so it is recognised
 * by its message and by nothing else.
 */
function turnStillRunning(error: unknown): boolean {
  const message = (error as { readonly message?: unknown } | undefined)?.message
  return typeof message === "string" && /a turn is already running/i.test(message)
}

/** Whether a path is an existing directory; the session cwd must be one. */
function isDirectory(path: string): boolean {
  try {
    return isAbsolute(path) && statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * Whether two directory strings name the same place (ARCHITECTURE §3.1). The host reports a
 * session's directory as its own string, so a spare is matched by what that string means and
 * not by how it is spelled: a trailing separator, a `.` or a `..` segment, and — on Windows,
 * where the file system ignores it — another case all name one directory. A relative string
 * names no place this side can compare, so it is taken exactly as it stands.
 */
function sameDirectory(left: string, right: string): boolean {
  if (!isAbsolute(left) || !isAbsolute(right)) return left === right
  const mine = resolve(left)
  const theirs = resolve(right)
  return process.platform === "win32" ? mine.toLowerCase() === theirs.toLowerCase() : mine === theirs
}

/**
 * What one non-text content block of a tool result is called: its media type when it
 * carries one, its URL or id when that is what it names, its own tag otherwise. A
 * placeholder keeps the block visible instead of dropping it.
 */
function attachmentLabel(block: { readonly type: string; readonly mediaType?: string; readonly url?: string }): string {
  if (block.mediaType !== undefined) return block.mediaType
  if (block.url !== undefined) return block.url
  return block.type
}

/** The string field of an invocation's raw input, when it is one. */
function valueOf(rawInput: unknown, field: string): string | undefined {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return undefined
  const value = (rawInput as Record<string, unknown>)[field]
  return typeof value === "string" && value.length > 0 ? value : undefined
}

/** Whether two resource lists name the same thing, order-insensitively. */
/** Whether a stored value is an array of strings. */
function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string")
}

/** The alphabet, width and marker of an injected host-call id (ARCHITECTURE §4.6). */
const HOST_NONCE_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz"
const HOST_NONCE_LENGTH = 9
const HOST_MARK = "host-"
/** Matches the generated id and the legacy `host-N` id, never anything else. */
const HOST_RESULT = new RegExp(
  `^(?:[${HOST_NONCE_ALPHABET}]{${HOST_NONCE_LENGTH}}-${HOST_MARK}\\d+|${HOST_MARK}\\d+)$`,
)

/**
 * One injected host-call id: nine random lowercase base-36 characters from
 * node:crypto, then `-host-<seq>`. OpenCode's Mistral-family normalisation keeps
 * only the first nine alphanumerics, so the per-call random part comes first and
 * stays distinct across calls and reloads; the suffix keeps it recognisable.
 */
function hostCallId(seq: number): string {
  let nonce = ""
  for (let index = 0; index < HOST_NONCE_LENGTH; index += 1) {
    nonce += HOST_NONCE_ALPHABET.charAt(randomInt(HOST_NONCE_ALPHABET.length))
  }
  return `${nonce}-${HOST_MARK}${seq}`
}

/**
 * The injected host-call ids a request's last message answers, parked or not.
 * Only the last message counts here: a request that ends with a tool message
 * answering a host call that is no longer parked is a late result, while a result
 * followed by a later message (a replayed history entry, a steer) leaves the
 * request an ordinary follow-up — see `parksToResolve`, which reads the last tool
 * message wherever it sits. The `-host-` suffix is the marker the injected host-call
 * part carries, so a tool result for one is a bridged round's own message even
 * after its park has left the registry.
 */
function hostResultIds(prompt: LanguageModelV3Prompt): string[] {
  if (prompt[prompt.length - 1]?.role !== "tool") return []
  const ids: string[] = []
  for (const message of lastToolRun(prompt)) {
    for (const part of message.content) {
      // Old sessions can still send results with the original counter-only ID.
      if (part.type === "tool-result" && HOST_RESULT.test(part.toolCallId)) ids.push(part.toolCallId)
    }
  }
  return ids
}

/**
 * The `role: "tool"` messages of the last step, wherever it sits, last one first: a step of
 * several calls can arrive as several messages, with the host's own media messages between them.
 */
function lastToolRun(prompt: LanguageModelV3Prompt): Array<Extract<LanguageModelV3Prompt[number], { role: "tool" }>> {
  const run: Array<Extract<LanguageModelV3Prompt[number], { role: "tool" }>> = []
  for (let index = prompt.length - 1; index >= 0; index--) {
    const message = prompt[index]
    if (message?.role === "tool") run.push(message)
    else if (message?.role === "assistant" && run.length > 0) break
  }
  return run
}

/**
 * The native result one continuation request carries for a parked call: the tool-result
 * part's output as MCP content blocks, with `isError` for a deny (`execution-denied`,
 * `error-text`, `error-json`). Read from the last message that carries the id — the same
 * message `parksToResolve` matched — so a replayed earlier copy of the result never wins
 * over the one the host just wrote. That flag is what becomes the MCP result's `isError`,
 * so a refusal stays distinguishable from a transport failure.
 */
export function toolResultOf(
  prompt: LanguageModelV3Prompt,
  toolCallId: string,
): { readonly content: BridgeContent; readonly isError: boolean } | undefined {
  for (let index = prompt.length - 1; index >= 0; index--) {
    const message = prompt[index]
    if (message === undefined || message.role !== "tool") continue
    for (const part of message.content) {
      if (part.type !== "tool-result" || part.toolCallId !== toolCallId) continue
      const output = part.output
      switch (output.type) {
        case "text":
          return { content: [{ type: "text", text: output.value }], isError: false }
        case "json":
          return { content: [{ type: "text", text: JSON.stringify(output.value) }], isError: false }
        case "error-text":
          return { content: [{ type: "text", text: output.value }], isError: true }
        case "error-json":
          return { content: [{ type: "text", text: JSON.stringify(output.value) }], isError: true }
        case "execution-denied":
          return { content: [{ type: "text", text: output.reason ?? "The tool call was denied." }], isError: true }
        case "content": {
          const content: BridgeBlock[] = []
          for (const block of output.value) {
            if (block.type === "text") {
              content.push({ type: "text", text: block.text })
              continue
            }
            // The two base64 image shapes are the same bytes, so both cross as an image
            // when Vibe's own decoder accepts them — the very validators the prompt path
            // applies: a media type it takes, canonical base64, and a bounded size.
            const image =
              block.type === "file-data" || block.type === "image-data"
                ? imageBlock(block.mediaType, block.data)
                : undefined
            if (image !== undefined) {
              content.push(image)
              continue
            }
            // Anything else keeps a placeholder: an image Vibe would reject must not
            // fail the whole result, and nothing is silently dropped.
            content.push({
              type: "text",
              text: `[attachment: ${attachmentLabel(block)}]`,
            })
          }
          return {
            content: content.length === 0 ? [{ type: "text", text: "The call completed." }] : content,
            isError: false,
          }
        }
      }
    }
  }
  return undefined
}
