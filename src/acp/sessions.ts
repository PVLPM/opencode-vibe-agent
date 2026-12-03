// The session registry and the turn runner (ARCHITECTURE §3).
//
// One `vibe-acp` child per OpenCode session, spawned lazily and contained before
// the first ACP byte; one persistent ACP session inside it, whose mapping
// `opencodeSessionId → {vibeSessionId, seen}` is persisted so a plugin restart
// reopens it with `session/load`. Every ask Vibe makes reaches OpenCode as a
// session-owned fiber, so a cancel interrupts a pending approval too.
//
// What this object starts it also ends, through one retirement: `session.deleted`,
// dispose, a lineage restart, a fence that cannot keep the child, and a child that
// exits on its own all terminate that child's tree, and the next turn joins the
// retirement before it respawns. A process this plugin did not start is never
// signalled.

import { createHash } from "node:crypto"
import { statSync } from "node:fs"
import { isAbsolute } from "node:path"
import type { LanguageModelV3Prompt, LanguageModelV3Usage } from "@ai-sdk/provider"
import { Effect, Fiber } from "effect"
import {
  NATIVE_TOOL_NAMES,
  STORAGE_SESSION,
  TOOL_STEERS,
  UTILITY_SETTING,
  bridgeNote,
  parseMode,
  type ApprovalMode,
  type SessionKind,
} from "../config.ts"
import { sanitize } from "../redact.ts"
import { settles, stopAll, type SpawnSeam, type Teardown } from "../runtime/process.ts"
import {
  AcpClient,
  levelId,
  type ConfigOption,
  type PermissionAnswer,
  type PermissionRequest,
  type PromptResponse,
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
import { instructionSources } from "../model/instructions.ts"
import {
  MAX_IMAGES_PER_PROMPT,
  MAX_IMAGE_BYTES,
  NOTICE,
  ACP_IMAGE_TYPES,
  canonicalBase64,
  content,
  decodedBytes,
  followUp,
  renderUser,
  seedEndsWith,
  transcript,
  type ImageBlock,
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
  type Counts,
  type TurnEvent,
} from "../model/convert.ts"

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
 * The slice of OpenCode's stored messages the branch operations read. It is a
 * structural type on purpose: the plugin's context hook owns the real one, and
 * the registry only needs the user messages' ids and rendered content.
 */
export interface ContextMessageInput {
  readonly id?: unknown
  readonly role?: unknown
  readonly content?: unknown
}

/** Where OpenCode cut a fork: before a message, or through it. */
export interface ForkBoundary {
  readonly type: "before" | "through"
  readonly messageID: string
}

/** One OpenCode user message the branch map can anchor to. */
interface ContextMessage {
  readonly id: string
  /** The same `<user>…</user>` render `transcript` gives Vibe. */
  readonly block: string
  /** The lineage key, identical to the one `transcript` stored for text-only messages. */
  readonly key: string
}

export interface Launcher {
  readonly binary: string | undefined
  readonly args?: readonly string[]
  readonly env: NodeJS.ProcessEnv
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
  /** Decision trace: used by tests and by the packaged gates, never for secrets. */
  readonly note?: (event: string, data?: Record<string, unknown>) => void
  /** Bounded wait for `session/cancel` to settle its prompt (§3.5). */
  readonly cancelSettleMs?: number
  /**
   * The host tools to bridge into Vibe (ARCHITECTURE §4.6). Absent means off: no
   * bridge, no park, no hooks. An empty array means automatic — whatever the host
   * passes, minus `NATIVE_TOOL_NAMES` — and a non-empty array is an allowlist.
   *
   * Note this is the *opposite* of the `hostTools` plugin option, where `[]` is the off
   * switch: the plugin never forwards that value, it resolves it to absent before this
   * layer, so an empty array here can only mean automatic.
   */
  readonly hostTools?: readonly string[]
  /** How the private bridge is run; required when `hostTools` is set. */
  readonly bridge?: BridgeOptions
  /**
   * The host's permission surface (`ctx.permission.reply`), used to reject the
   * one request an ask on a parked bridged call published, as soon as it is
   * published (ARCHITECTURE §4.6). `permission.allows` is not forwarded to
   * plugins, and the event names the request it is about, so nothing else is
   * needed to answer exactly that one.
   */
  readonly permissionWatch?: PermissionWatch
}

/** The forwarded slice of the host's permission domain. */
export interface PermissionWatch {
  reply(sessionID: string, requestID: string, decision: "reject", message?: string): Promise<void>
}

/** How long `session/cancel` gets before the tree is retired. */
const CANCEL_SETTLE_MS = 5_000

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
 * What storage keeps for one OpenCode session (§3.1): the Vibe session id and
 * `seen` — the number of user messages already delivered and the hash of exactly
 * those. No user text is stored.
 */
export interface Seen {
  readonly count: number
  readonly hash: string
}

/**
 * One session row as storage holds it (§3.1). Every writer builds it through `rowOf`,
 * so the four of them agree on the field order and on the rule that a count storage
 * never took is absent rather than zero.
 */
interface SessionRow {
  vibeSessionId: string
  seen?: Seen
  messages?: number
  wakes?: string[]
  pending?: string[]
  /** The request in flight, until a replay proves its delivery and the row settles. */
  inflight?: Seen & { wakes?: string[]; messages?: number }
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
  /** Every call of this turn, by ACP call id: announced, consumed and settled. */
  readonly calls: Map<string, Call>
  readonly fibers: Set<Fiber.Fiber<void, unknown>>
  /** Set once this turn's prompt was sent; later usage updates are its own. */
  delivered: boolean
  /** The count this turn's prompt delivers, which is what an acknowledgement records. */
  seen?: Seen
  /** Set once Vibe showed it took this prompt: evidence, or a successful response. */
  accepted?: boolean
  /** The accepted-message count this prompt leaves behind, when the count is known. */
  messages?: number
  /** The marker this turn wrote, kept so an unsettled turn blocks the next one here too. */
  marker?: { readonly inflight: Seen & { readonly wakes?: readonly string[] }; readonly prior?: Seen; readonly messages?: number }
  /** Set by the first notification after the prompt: Vibe took the request. */
  acknowledged?: boolean
  /** The durable write that acknowledgement issued, joined before the turn records. */
  ack?: Promise<void>
  /** The prompt this turn waits on, so a cancel can be raced against it. */
  pending?: Promise<unknown>
  /** The turn's one join: every terminal path awaits this exact promise. */
  join?: Promise<void>
  /** The turn's one stop: a second fence awaits it instead of returning early. */
  stop?: Promise<void>
  /** The last cumulative counters seen while this turn's prompt was in flight. */
  usage?: Counts
  /** The snapshot immediately before `usage`, so the final call's prompt is a delta. */
  before?: Counts
  /** Vibe's measurement of its newest model call (`usage_update.used`), if any. */
  context?: number
  /** Set while the prompt request is in flight, so only its own updates count. */
  prompting?: boolean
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
  /** The retirement of the child this entry last owned, joined before a respawn. */
  closing?: Promise<void>
  /**
   * A retirement whose tree could not be confirmed gone (§3.5). Nothing new starts
   * beside it: the next turn retries the teardown and refuses while it still cannot
   * be proven.
   */
  unconfirmed?: { readonly client: AcpClient; readonly note: string }
  /** The persistent ACP session, reopened with `session/load` after a restart. */
  vibeSessionId?: string
  seen?: Seen
  /** Cumulative counters as of `session/new` or `session/load` (ARCHITECTURE §3.6). */
  baseline?: Counts
  /** The model whose §5 gate passed on this ACP session. */
  checkedModel?: string
  /**
   * Why the session may not be resumed at all (§3.1). Present when a row's
   * in-flight marker cannot be checked against a reopened session's replay, and when
   * the mapping could neither be written nor invalidated: whether that request ran
   * is unknown, so no turn may run on that session again.
   */
  stale?: string
  /**
   * How many user messages this Vibe session has accepted (§3.1). One prompt carries
   * one text block, so an accepted prompt adds exactly one — seed or follow-up — and a
   * full replay shows exactly that many. It is what tells two identical messages apart,
   * and it is `undefined` for a row written before the count was kept.
   */
  messages?: number
  /**
   * A row whose in-flight marker outlived its turn, kept instead of refused outright:
   * the reopened session's replay decides whether those messages arrived (§3.1).
   * `prior` is the delivered count the marker was written over, absent for a row that
   * describes a seed, and `messages` the accepted count it started from, absent when
   * the row predates that count.
   */
  unverified?: {
    readonly inflight: Seen & { readonly wakes?: readonly string[] }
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
  live?: Live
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
  /** The OpenCode action the native tool asserts at execution. */
  readonly action: string
  readonly resources: ReadonlyArray<string>
  readonly input: unknown
  readonly transport: BridgeTransport
  state: "injected" | "resolved" | "failed"
  failure?: string
}

/**
 * How a bridged tool's resource is read (ARCHITECTURE §4.6): the input field that names
 * it, and what to report when that field is absent. Used only for the unattended-ask
 * diagnostic and for matching `permission.asked`; admission itself reads no policy.
 * `subagent` names the agent it was asked to run — `general`, OpenCode's plain child,
 * when it named none — and every other tool names itself.
 */
const RESOURCE_FIELDS: Readonly<Record<string, { readonly field: string; readonly fallback?: string }>> = {
  subagent: { field: "agent", fallback: "general" },
}

/** MCP's own tool-name rule: what Vibe can announce back to the model. */
const MCP_TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/

/** Whether a message carries media, whose lineage key includes a fingerprint. */
function hasMedia(content: unknown): boolean {
  if (!Array.isArray(content)) return false
  return content.some((part) => {
    if (typeof part !== "object" || part === null) return false
    const type = (part as { type?: unknown }).type
    return type === "file" || type === "media"
  })
}

/** Whether a host-supplied schema is the object schema MCP can publish. */
function objectSchema(schema: unknown): boolean {
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return false
  // SAFETY: the guard above established a non-null, non-array object to read `type` from.
  return (schema as { type?: unknown }).type === "object"
}

/** What one turn sends: the seed of a new session, or the inputs not yet delivered. */
interface Plan {
  readonly seedSession: boolean
  readonly restart: boolean
  /**
   * The seed of a new session, rendered when it is sent: the instruction strip depends on
   * a trust status only the `session/new` answer carries (§3.2), so it cannot be decided
   * before the session is open.
   */
  readonly seed: () => string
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

function hash(keys: ReadonlyArray<string>): string {
  return createHash("sha256").update(JSON.stringify(keys)).digest("hex")
}

function seenOf(keys: ReadonlyArray<string>): Seen {
  return { count: keys.length, hash: hash(keys) }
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

/**
 * Whether `block` is the final user block of a journal entry. A seed closes
 * with `</opencode-transcript>` after its last user block, so a plain
 * `endsWith` would reject the very message a first-turn fork needs; only
 * closing tags may follow it. A later user block makes the tail non-empty and
 * the boundary is not a prompt edge.
 */
function endsWithBlock(text: string, block: string): boolean {
  const at = text.lastIndexOf(block)
  if (at < 0) return false
  const tail = text.slice(at + block.length).trim()
  return tail.length === 0 || /^<\/[A-Za-z][^>]*>$/.test(tail)
}

/** The last journal entry whose rendered user block is its final one. */
function lastEndingWith(replayed: ReadonlyArray<string>, block: string): number {
  for (let index = replayed.length - 1; index >= 0; index -= 1) {
    if (endsWithBlock(replayed[index]!, block)) return index
  }
  return -1
}

/** The first journal entry whose rendered user block opens it. */
function firstStartingWith(replayed: ReadonlyArray<string>, block: string): number {
  return replayed.findIndex((text) => text === block || text.startsWith(`${block}\n`))
}

/** Why a request was refused before it could act; every one is a fail-closed path. */
export class Refused extends Error {
  constructor(message: string) {
    super(message)
    this.name = "Refused"
  }
}

/** The one refusal of a turn the fence already stopped. */
function cancelled(): Refused {
  return new Refused("vibe-agent: the request was cancelled")
}

const SUBSCRIPTION_PLAN = "chat"
const VIBE_KEY_SCOPE = "vibe"
const ORGANISATION_PLAN_TITLE = "Team"

/**
 * The identity answer of §5: an account with an id. Every Mistral account reports a
 * workspace and an organisation, personal ones included (a live probe confirmed
 * it), so their presence is not a managed-deployment signal; the organisation
 * plan is refused in `decideAllowance` instead.
 */
export function requireIdentity(identity: Record<string, unknown>): void {
  if (typeof identity.id !== "string" || identity.id.length === 0) {
    throw new Refused("vibe-agent: Vibe's identity/read answer carries no identity, so the request is refused")
  }
}

/**
 * The allowance gate of §5, as data: `status` `ready` (Vibe answers it only for its
 * own inference backend, `vibe/app_server/_account.py:402-421`), plan kind `chat`,
 * a Vibe-scoped or absent `apiKey`, and `budget.paygEnabled` literally `false`.
 * Everything else fails closed before any prompt: this provider never bills, so any
 * other answer is another allowance.
 */
export function decideAllowance(account: Record<string, unknown>): void {
  if (account.status !== "ready") {
    throw new Refused(
      `vibe-agent: Vibe reports the account status ` +
        `${typeof account.status === "string" ? `\`${account.status}\`` : "as unknown"} for the selected model, ` +
        "so the request is refused before any inference. Vibe answers `unavailable` when the selected model's " +
        "provider is not its Mistral inference backend, when no Mistral provider is configured, or when the " +
        "account read failed; `unauthorized` and `missing_key` mean the credential was rejected or absent.",
    )
  }
  const plan = account.plan
  const kind = plan && typeof plan === "object" ? (plan as Record<string, unknown>).kind : undefined
  if (kind !== SUBSCRIPTION_PLAN) {
    throw new Refused(
      `vibe-agent: Vibe reports the plan kind ${typeof kind === "string" ? `\`${kind}\`` : "as missing"}, ` +
        "but only the subscription chat plan (plan kind `chat`) on Vibe's official sign-in may run here. " +
        "An API plan, Mistral Code or an unknown plan is billed to an allowance this provider never uses. " +
        "Sign in with `vibe --setup` on a Vibe subscription account and retry.",
    )
  }
  // Vibe names the chat plans Free, Pro, Student and Team (`_account.py:74-79`);
  // Team is the organisation-managed plan, outside this provider's local scope.
  const title = (plan as Record<string, unknown>).title
  if (title === ORGANISATION_PLAN_TITLE) {
    throw new Refused(
      "vibe-agent: Vibe reports the Team plan, an organisation-managed deployment. This provider supports " +
        "local, non-managed deployments only, so the request is refused.",
    )
  }
  const apiKey = account.apiKey
  if (apiKey !== undefined && apiKey !== null) {
    const scope = typeof apiKey === "object" ? (apiKey as Record<string, unknown>).scope : undefined
    if (scope !== VIBE_KEY_SCOPE) {
      throw new Refused(
        `vibe-agent: Vibe reports an API key with the scope ` +
          `${typeof scope === "string" ? `\`${scope}\`` : "missing"}, so the request is refused. ` +
          "Only a Vibe-scoped key (scope `vibe`) — what the official `vibe --setup` sign-in stores — or Vibe's " +
          "own user token may run here; a workspace key or a Mistral Code key draws on another allowance.",
      )
    }
  }
  const budget = account.budget
  if (!budget || typeof budget !== "object") {
    throw new Refused(
      "vibe-agent: Vibe could not confirm that pay-as-you-go is off for this account; this provider refuses to " +
        "run without that confirmation. Check the account at admin.mistral.ai, confirm pay-as-you-go is off, " +
        "then retry. The account answer carried no budget view, which is what Vibe reports when its billing " +
        "read fails or exceeds its grace period, and also when the plan has no Vibe budget to report.",
    )
  }
  const payg = (budget as Record<string, unknown>).paygEnabled
  if (payg !== false) {
    throw new Refused(
      `vibe-agent: Vibe reports ` +
        `${payg === true ? "pay-as-you-go is enabled" : "no pay-as-you-go setting"} on this Mistral account; ` +
        "this provider refuses to run so usage can never spill into paid billing. Turn pay-as-you-go off for " +
        "Vibe in the Mistral console and retry.",
    )
  }
}

export class Sessions {
  private readonly entries = new Map<string, Entry>()
  private readonly queues = new Map<string, Promise<void>>()
  private readonly pending = new Set<Promise<void>>()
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
  /** Parked bridged calls, keyed `sessionID|rpcId`. */
  private readonly parks = new Map<string, Park>()
  private parkSeq = 0
  /**
   * Background-notification ids seen on the bus but not yet delivered, per
   * OpenCode session (§3.9). The `context` hook intersects this with a
   * request's message ids; the turn that delivers them commits and removes them.
   */
  private readonly pendingWakes = new Map<string, Set<string>>()
  /** The tools the host offered each session, as the last request carried them. */
  private readonly tools = new Map<string, readonly BridgeTool[]>()
  /**
   * OpenCode's own user messages per session, as its `context` hook last showed
   * them. This is the only place an OpenCode message id exists: the provider
   * request carries text, not ids, so a fork/revert event is matched here.
   */
  private readonly contexts = new Map<string, readonly ContextMessage[]>()
  /**
   * Native forks that completed before the child session's first request. The
   * child maps to the forked Vibe session on that request; a plugin restart in
   * between falls back to the ordinary lineage seed because this map is memory.
   */
  private readonly pendingForks = new Map<string, { readonly vibeSessionId: string; readonly seen: Seen; readonly cwd: string }>()
  /** A fork still resolving when its child's first request arrives. */
  private readonly forking = new Map<string, Promise<void>>()
  /**
   * OpenCode reverted this session and the next request must not be treated as
   * an extension of what Vibe already holds. The event is recorded here before
   * any journal read, so a prompt that arrives while the native attempt is
   * running still sees it; the flag is cleared only when the rewrite succeeded.
   */
  private readonly revertPending = new Set<string>()
  /**
   * The revert the host staged but has not committed, with the context that was
   * visible when it staged. The desktop stages a rewind and commits it in the
   * same send that follows; the commit event can arrive after the new truncated
   * context has replaced the old one, so the boundary and its context are kept
   * here until a prompt or the commit event consumes them.
   */
  private readonly stagedReverts = new Map<
    string,
    { readonly to: string; readonly context?: ReadonlyArray<ContextMessage> }
  >()
  /** A rewind attempt still resolving when the next request arrives. */
  private readonly rewinding = new Map<string, Promise<void>>()
  /** Sessions whose passed tools already carried no `subagent`, so it is said once. */
  private readonly noDelegation = new Set<string>()
  /** Host tools already reported as not advertisable, keyed `sessionID|name`. */
  private readonly skipped = new Set<string>()
  /**
   * The skill this activation registered on the host's registry, if it did (§4.6). Only
   * the seed's bridge note reads it: the note names the skill, so it may name it only
   * when `skill` can serve it.
   */
  private skill?: string
  private disposed = false

  constructor(private readonly options: SessionOptions) {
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
   * What a new session's system block opens with: the bridge note, or nothing while the
   * bridge is off — with no bridge there is nothing to reach, and a sentence naming tools
   * the session does not have is worse than none (§4.6).
   */
  private seedNote(): string | undefined {
    return this.bridge === undefined ? undefined : bridgeNote(this.skill)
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
   * Records the user messages OpenCode itself holds, from the `context` hook.
   * A message without an id, or one carrying media, makes the whole snapshot
   * unusable for native branching: a text-only block would not match the
   * lineage key that carries an image fingerprint, and a guessed anchor is worse
   * than the lineage restart it would replace. The provider request's own
   * `transcript` remains the source of truth for what is sent.
   */
  observeContext(sessionID: string, messages: ReadonlyArray<ContextMessageInput>): void {
    const users: ContextMessage[] = []
    for (const message of messages) {
      if (message.role !== "user") continue
      const id = typeof message.id === "string" ? message.id : undefined
      const block = renderUser(message.content)
      if (id === undefined || block === undefined || hasMedia(message.content)) {
        this.contexts.delete(sessionID)
        return
      }
      users.push({ id, block, key: block })
    }
    if (users.length === 0) this.contexts.delete(sessionID)
    else this.contexts.set(sessionID, users)
  }

  /** Runs one request; a non-primary kind is refused with its setting (§3.3). */
  async run(input: RunInput): Promise<void> {
    if (input.kind !== "primary") {
      throw new Refused(
        `vibe-agent: a ${input.kind} request is not served by Vibe. Vibe keeps its own title and compaction, ` +
          `and a second Vibe session is still an agent session. Point ${UTILITY_SETTING[input.kind]} in your ` +
          "OpenCode configuration; nothing was sent to Vibe.",
      )
    }
    this.launchable(input.sessionID)
    // What the host offered this request; the bridge advertises the same set.
    if (this.bridge !== undefined && input.tools !== undefined) {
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
    if (this.bridge !== undefined) {
      const parks = this.parksToResolve(input.sessionID, input.prompt)
      if (parks.length > 0) return this.continueTurn(input, parks)
      const late = hostResultIds(input.prompt)
      if (late.length > 0) return this.discardLate(input, late)
    }
    this.note("turn.queued", { sessionID: input.sessionID })
    return this.serialised(input.sessionID, () => this.turn(input))
  }

  /** `session.deleted` and every other external stop. Idempotent. */
  async stop(sessionID: string, reason: string): Promise<void> {
    this.closed.add(sessionID)
    this.abandonParks(sessionID, `session stopped: ${reason}`)
    this.pendingWakes.delete(sessionID)
    this.tools.delete(sessionID)
    this.contexts.delete(sessionID)
    this.pendingForks.delete(sessionID)
    this.forking.delete(sessionID)
    this.revertPending.delete(sessionID)
    this.stagedReverts.delete(sessionID)
    this.rewinding.delete(sessionID)
    const entry = this.entries.get(sessionID)
    if (!entry) return
    if (entry.live) await this.fence(entry.live, reason)
    await this.retire(entry, "graceful")
    if (this.entries.get(sessionID) === entry) this.entries.delete(sessionID)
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
    // A fork while the parent is mid-turn has no idle journal to read; the
    // child's first request falls back to the seed rather than racing the turn.
    if (parent === undefined || parent.live !== undefined) return
    const work = this.serialised(input.parentID, async () => {
      try {
        if (parent.live !== undefined || this.disposed || this.closed.has(input.parentID)) return
        await this.restore(parent)
        if (parent.vibeSessionId === undefined) return
        const client = await this.ensureClient(parent)
        if (!client.capabilities.fork) return
        const reopened = await this.refreshReplay(parent, client)
        const context = this.contexts.get(input.parentID) ?? []
        const index = context.findIndex((message) => message.id === input.boundary.messageID)
        if (index < 0) return
        const anchor = this.forkAnchor(parent, context, index, input.boundary.type)
        if (anchor === undefined) return
        const forked = await reopened.forkSession(
          parent.vibeSessionId,
          parent.cwd,
          anchor.messageId,
          this.bridge?.servers(input.parentID) ?? [],
        )
        // The fork is opened on the parent's connection. Release it there so the
        // child's own `vibe-acp` can load the durable journal; skipping this is
        // "Session is already open" on the child's first turn.
        try {
          await reopened.closeSession(forked.sessionId)
        } catch (error) {
          this.note("session.fork.close-failed", { sessionID: input.sessionID, reason: sanitize(error, 300) })
          return
        }
        const count = input.boundary.type === "through" ? index + 1 : index
        const seen = seenOf(context.slice(0, count).map((message) => message.key))
        this.pendingForks.set(input.sessionID, {
          vibeSessionId: forked.sessionId,
          seen,
          cwd: parent.cwd,
        })
        this.note("session.forked", {
          sessionID: input.sessionID,
          parentID: input.parentID,
          vibeSessionId: forked.sessionId,
          boundary: input.boundary.type,
        })
      } catch (error) {
        // A native fork is an optimization over the seed, never a new failure
        // surface: the child's first turn still distinguishes its own errors.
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
    this.stagedReverts.set(input.sessionID, {
      to: input.to,
      ...(context === undefined ? {} : { context }),
    })
  }

  /** The host cleared a staged revert, so no prompt may treat it as committed. */
  revertCleared(sessionID: string): void {
    this.stagedReverts.delete(sessionID)
  }

  /**
   * OpenCode reverted a session to `to`. Vibe's `rewind/to` removes that user
   * message and everything after it in place, which is the same cut, so the
   * retained history keeps its native tool, approval and cache state. The
   * mapping is only attempted when `to` starts a journal entry; a message inside
   * a multi-message prompt cannot be named by Vibe's user-message cursor.
   */
  async reverted(input: { readonly sessionID: string; readonly to: string }): Promise<void> {
    // Recorded before any await: a prompt that arrives while the journal is
    // being read must not be judged against the old delivered count.
    this.revertPending.add(input.sessionID)
    // The staged snapshot is the one that still holds the boundary after the
    // host has replaced its context with the shorter, post-revert one.
    const staged = this.stagedReverts.get(input.sessionID)
    this.stagedReverts.delete(input.sessionID)
    const existing = this.rewinding.get(input.sessionID)
    if (existing !== undefined) return existing
    const entry = this.entries.get(input.sessionID)
    if (entry === undefined || entry.live !== undefined) return
    const work = this.serialised(input.sessionID, () => this.applyRevert(entry, input.to, staged?.context))
    this.rewinding.set(input.sessionID, work)
    try {
      await work
    } finally {
      if (this.rewinding.get(input.sessionID) === work) this.rewinding.delete(input.sessionID)
    }
  }

  /**
   * The one rewind body. The event path reaches it through `reverted` and its
   * session queue; a prompt that finds a staged revert calls it directly,
   * because that turn already holds the queue.
   */
  private async applyRevert(
    entry: Entry,
    to: string,
    contextSnapshot?: ReadonlyArray<ContextMessage>,
  ): Promise<void> {
    const sessionID = entry.sessionID
    try {
      if (entry.live !== undefined || this.disposed || this.closed.has(sessionID)) return
      await this.restore(entry)
      if (entry.vibeSessionId === undefined) return
      const client = await this.ensureClient(entry)
      const reopened = await this.refreshReplay(entry, client)
      const context = contextSnapshot ?? this.contexts.get(sessionID) ?? []
      const index = context.findIndex((message) => message.id === to)
      if (index < 0) return
      const replayed = entry.replayed ?? []
      const ids = entry.replayedIds ?? []
      // Rewinding to the first OpenCode message cuts the whole Vibe journal
      // when that message is part of the seed. Vibe's cursor removes the
      // entry and everything after it, which is exactly the empty history an
      // OpenCode revert to the first message leaves.
      const at = index === 0 ? 0 : firstStartingWith(replayed, context[index]!.block)
      const messageId = at < 0 ? undefined : ids[at]
      if (messageId === undefined) return
      await reopened.rewindTo(entry.vibeSessionId, messageId, false)
      entry.seen = seenOf(context.slice(0, index).map((message) => message.key))
      entry.messages = undefined
      // The replay above already opened the shortened session on this child;
      // keeping its options lets the next turn reuse that one wrapper instead
      // of loading the same id a second time (which Vibe would subscribe again).
      entry.pinned = undefined
      entry.checkedModel = undefined
      entry.unverified = undefined
      entry.replayed = undefined
      entry.replayedIds = undefined
      const stored = await this.persist(entry, entry.seen, undefined)
      if (stored !== undefined) {
        this.note("session.rewind.persist-failed", { sessionID, reason: stored.message })
        return
      }
      // The journal is now genuinely shorter, so the next request is a new
      // prompt even when its text is identical to the one OpenCode restored.
      this.revertPending.delete(sessionID)
      this.note("session.rewound", {
        sessionID,
        vibeSessionId: entry.vibeSessionId,
        boundary: to,
      })
    } catch (error) {
      // The flag stays set: the next turn forces the lineage seed rather
      // than judging a shorter history as already delivered.
      this.note("session.rewind.failed", { sessionID, reason: sanitize(error, 300) })
    }
  }

  /**
   * The Vibe message a fork may name. Vibe's cursor is inclusive, so `through`
   * needs the message that ends its journal entry and `before` needs the one
   * before it; a boundary inside a multi-message entry is not a cursor and
   * returns undefined.
   */
  private forkAnchor(
    entry: Entry,
    context: ReadonlyArray<ContextMessage>,
    index: number,
    type: "before" | "through",
  ): { readonly messageId: string } | undefined {
    const replayed = entry.replayed ?? []
    const ids = entry.replayedIds ?? []
    const wanted = type === "through" ? context[index] : context[index - 1]
    if (wanted === undefined) return undefined
    const at = lastEndingWith(replayed, wanted.block)
    const messageId = at < 0 ? undefined : ids[at]
    return messageId === undefined ? undefined : { messageId }
  }

  /** Fences every live turn and terminates every child this object started. */
  async dispose(): Promise<void> {
    this.disposed = true
    this.abandonParks(undefined, "dispose")
    const entries = [...this.entries.values()]
    await Promise.all(entries.map((entry) => (entry.live ? this.fence(entry.live, "dispose") : undefined)))
    await Promise.all(entries.map((entry) => this.retire(entry, "graceful")))
    this.entries.clear()
    this.contexts.clear()
    this.pendingForks.clear()
    this.forking.clear()
    this.revertPending.clear()
    this.stagedReverts.clear()
    this.rewinding.clear()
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
      if (this.queues.get(sessionID) === tracked) this.queues.delete(sessionID)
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
    // The system prompt is rendered once the session is open, because whether Vibe reads
    // `<cwd>/AGENTS.md` itself is only known from that answer (§3.2). Everything else this
    // request decides — which user messages it carries, in which order, with which lineage
    // keys — is read here, before anything is spawned.
    const visible = transcript(input.prompt)
    const sources = (trust: WorkspaceTrust | undefined) =>
      instructionSources(this.options.launcher.env, cwd, trust)
    await this.restore(entry)
    // A fork that completed before this child's first request replaces the
    // seeded copy: the forked Vibe session already holds the history through the
    // boundary, so only the visible keys up to it count as delivered. If the
    // event is still resolving, wait for it instead of racing into a seed.
    const forking = this.forking.get(sessionID)
    if (forking !== undefined) await forking
    const pending = this.pendingForks.get(sessionID)
    if (pending !== undefined) {
      this.pendingForks.delete(sessionID)
      if (pending.cwd === cwd) {
        entry.vibeSessionId = pending.vibeSessionId
        entry.seen = pending.seen
        entry.messages = undefined
        entry.options = undefined
        entry.pinned = undefined
        entry.checkedModel = undefined
        entry.unverified = undefined
        this.note("session.fork.applied", { sessionID, vibeSessionId: pending.vibeSessionId })
      } else {
        this.note("session.fork.skipped", { sessionID, reason: "directory changed" })
      }
    }
    // A row left behind by a host that died mid-request is checked against the
    // reopened session's replay, never resumed blindly — and a request that cannot
    // reconstruct the marker's payload cannot be checked at all. That row keeps the
    // safe refusal, and the turn stops here: no child is spawned, and the input is
    // not silently dropped either. See `confirm` for the reconcilable case.
    if (entry.unverified !== undefined && !extendsDelivered(entry.unverified.inflight, visible.keys)) {
      entry.stale = CANNOT_RESUME
    }
    if (entry.stale !== undefined) throw new Refused(entry.stale)
    // A background notification already delivered to Vibe is never delivered
    // again: the ledger is keyed on the notification id alone, never on child
    // session, state or text, so a second round of the same child is a new id
    // and still delivers (§3.9).
    if (this.bridge !== undefined && input.wakes !== undefined && input.wakes.length > 0) {
      const committed = new Set(entry.wakes ?? [])
      const duplicate = input.wakes.find((id) => committed.has(id))
      if (duplicate !== undefined) {
        throw new Refused(
          `vibe-agent: the background notification ${duplicate} was already delivered to Vibe, so this request ` +
            "is refused rather than replayed. Nothing was sent to Vibe.",
        )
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
    // A rewind still resolving when this request arrived is joined before the
    // plan reads `seen`: the native path may leave the mapping empty, and the
    // fallback flag must be visible even when it could not. A staged revert
    // whose commit event has not run yet is applied here, with the context
    // snapshot from when it was staged; the desktop commits it in the same send
    // that builds this request. This turn already holds the session queue, so
    // it calls the rewind body directly instead of re-entering that queue.
    const rewinding = this.rewinding.get(sessionID)
    if (rewinding !== undefined) {
      await rewinding
    } else {
      const staged = this.stagedReverts.get(sessionID)
      if (staged !== undefined) {
        this.stagedReverts.delete(sessionID)
        this.revertPending.add(sessionID)
        await this.applyRevert(entry, staged.to, staged.context)
      }
    }
    const unverified = entry.unverified !== undefined
    const reverted = this.revertPending.has(sessionID)
    const restart =
      !unverified && (reverted || (entry.vibeSessionId !== undefined && !extendsDelivered(entry.seen, visible.keys)))
    const seedSession = !unverified && (entry.vibeSessionId === undefined || restart)
    const plan: Plan = {
      seedSession,
      restart,
      seed: () => transcript(input.prompt, sources(entry.trust), this.seedNote()).seed,
      all: visible.users,
      images: visible.userImages,
      keys: visible.keys,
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
    }
    // A turn that carries no notification ids has no `wakes` at all, rather than an empty one.
    if (input.wakes !== undefined && input.wakes.length > 0) live.wakes = input.wakes
    entry.live = live
    try {
      await this.start(entry, live, input, plan)
      // The fallback consumed the revert; a failure above keeps the flag so the
      // next request still refuses to read the shorter history as delivered.
      if (reverted && !unverified) this.revertPending.delete(sessionID)
    } finally {
      if (entry.live === live) entry.live = undefined
      // A turn that ends with a park still injected never answers it: the park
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

  /** Reads the persisted mapping once per entry (ARCHITECTURE §3.1). */
  private async restore(entry: Entry): Promise<void> {
    if (entry.vibeSessionId !== undefined) return
    const value = await this.options.store.get(STORAGE_SESSION + entry.sessionID).catch(() => undefined)
    if (!value || typeof value !== "object") return
    const record = value as Record<string, unknown>
    if (typeof record.vibeSessionId !== "string" || record.vibeSessionId.length === 0) return
    if (isStringArray(record.wakes) && record.wakes.length > 0) entry.wakes = [...record.wakes]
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
      const wakes = [...(isStringArray(record.wakes) ? record.wakes : []), ...(isStringArray(marker.wakes) ? marker.wakes : [])]
      entry.vibeSessionId = record.vibeSessionId
      entry.unverified = {
        inflight: record.inflight,
        ...(isSeen(record.seen) ? { prior: record.seen } : {}),
        ...(isCount(marker.messages) ? { messages: marker.messages } : {}),
        ...(wakes.length > 0 ? { wakes } : {}),
      }
      return
    }
    entry.vibeSessionId = record.vibeSessionId
    if (isSeen(record.seen)) entry.seen = record.seen
    if (isCount(record.messages)) entry.messages = record.messages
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
    if (entry.wakes !== undefined) row.wakes = [...entry.wakes]
    if (pending.length > 0) row.pending = [...pending]
    return row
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
    this.commitWakes(entry, live)
    entry.unverified = undefined
    live.ack = this.options.store
      .set(STORAGE_SESSION + entry.sessionID, this.rowOf(entry, vibeSessionId, seen, live.messages))
      .catch(() => {})
  }

  /**
   * Collects the user messages of a `session/load` replay (§3.1). Vibe replays what
   * it emitted, one journal entry under one `messageId`, so consecutive chunks that
   * share an id are one message. A block that is not text says nothing about what the
   * user sent and is ignored.
   */
  private replay(entry: Entry, update: Record<string, unknown> & { sessionUpdate?: string }): void {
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
   * catches up and this turn continues on that very session. A replay that does not
   * prove it is not proof of the opposite — a compacted or trimmed one lacks what
   * would show the message arrived — so the session stays refused and nothing is
   * sent: the child is not retired, the marker is not cleared, and no prompt is
   * retried.
   */
  private async confirm(entry: Entry, users: ReadonlyArray<string>): Promise<void> {
    const unverified = entry.unverified
    if (unverified === undefined) return
    const { inflight, prior } = unverified
    const last = entry.replayed?.[entry.replayed.length - 1]
    const seeded = users[inflight.count - 1]
    // A row with a delivered count was a follow-up: its payload is the messages the
    // marker added. A row without one describes a seed, whose text is the transcript.
    const expected = prior === undefined ? seeded : followUp(users.slice(prior.count, inflight.count))
    // The text alone cannot tell a repeat apart: "Continue" sent twice renders the
    // same, so a replay ending with the *earlier* occurrence would look like proof.
    // One accepted prompt adds exactly one user message, so the replay has to show
    // one more than the marker started from as well.
    const proven =
      last !== undefined &&
      expected !== undefined &&
      unverified.messages !== undefined &&
      (entry.replayed?.length ?? 0) === unverified.messages + 1 &&
      (prior === undefined ? seedEndsWith(last, expected) : last === expected)
    if (!proven) {
      throw new Refused(
        "vibe-agent: the saved Vibe session was reopened, but its replay does not contain the message the " +
          "previous request sent, so that request cannot be confirmed. A compacted or trimmed replay cannot prove " +
          "the message never arrived, so nothing was sent: start a new OpenCode session to continue.",
      )
    }
    entry.seen = inflight
    entry.unverified = undefined
    // The replay proved the marker's messages arrived, so the notification ids
    // that request carried are committed with them.
    const committed = entry.wakes
    if (unverified.wakes !== undefined && unverified.wakes.length > 0) {
      entry.wakes = unverified.wakes
      for (const id of unverified.wakes) this.pendingWakes.get(entry.sessionID)?.delete(id)
    }
    const stored = await this.persist(entry, inflight, unverified.messages + 1)
    if (stored !== undefined) {
      // The recovery could not be recorded, so this session is still unproven: the turn
      // must not run on it, and this process keeps reading it as unsettled instead of
      // continuing on a count storage never took.
      entry.seen = undefined
      entry.unverified = unverified
      entry.messages = unverified.messages
      entry.wakes = committed
      throw new Refused(
        `vibe-agent: this request was not sent: the saved Vibe session was recovered but that recovery could not ` +
          `be recorded (${stored.message.replace(/^vibe-agent: /, "")}), so what the session holds is still unproven. ` +
          "Send the message again once storage is available.",
      )
    }
  }

  /**
   * Records the messages this turn is about to send, before it sends them (§3.1).
   * The row keeps its delivered count and gains `inflight`, so whoever finds it next
   * cannot assume the request was delivered: only a replay that proves the arrival
   * lets the session continue (`confirm`). A settled turn overwrites it with the
   * delivered count in `persist`, and Vibe's first notification already did.
   */
  private async mark(entry: Entry, delivering: Seen, wakes?: readonly string[]): Promise<void> {
    if (entry.vibeSessionId === undefined) return
    const key = STORAGE_SESSION + entry.sessionID
    // The count this request started from: recovery needs it to tell this request
    // apart from an earlier one that carried the same text. The notification ids
    // the request carries travel inside the marker, so a proven recovery commits
    // exactly them (§3.9).
    const inflight: Seen & { wakes?: string[]; messages?: number } = { ...delivering }
    if (wakes !== undefined && wakes.length > 0) inflight.wakes = [...wakes]
    if (entry.messages !== undefined) inflight.messages = entry.messages
    const row = this.rowOf(entry, entry.vibeSessionId, entry.seen, entry.messages)
    row.inflight = inflight
    try {
      await this.options.store.set(key, row)
    } catch (error) {
      // Fail closed: nothing is sent, and no child is started for it.
      throw new Refused(
        `vibe-agent: the request could not be recorded before it was sent (${sanitize(error, 200)}), so ` +
          "nothing was sent to Vibe. Send the message again once storage is available.",
      )
    }
  }

  /**
   * Takes back a marker written for a prompt that was never sent (§3.1). The row
   * goes back to the delivered count it had, or is removed when there was none. A
   * clear that fails is left alone: the marker then keeps the session refused,
   * which is the safe reading of a storage domain that will not take the write.
   */
  private async unmark(entry: Entry): Promise<void> {
    if (entry.vibeSessionId === undefined) return
    const key = STORAGE_SESSION + entry.sessionID
    try {
      // The Vibe session exists whatever the request did, so its id stays: only the
      // counts go back to what they were, and a session that has delivered nothing
      // simply carries neither.
      await this.options.store.set(key, this.rowOf(entry, entry.vibeSessionId, entry.seen, entry.messages))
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
   */
  private async persist(entry: Entry, seen: Seen, messages?: number): Promise<Error | undefined> {
    // Disposal awaits every queued turn, so this write always lands before this
    // generation is gone: a newer one cannot mark the same row in between.
    if (entry.vibeSessionId === undefined) return undefined
    entry.seen = seen
    entry.unverified = undefined
    if (messages !== undefined) entry.messages = messages
    const key = STORAGE_SESSION + entry.sessionID
    try {
      await this.options.store.set(key, this.rowOf(entry, entry.vibeSessionId, seen, messages))
      return undefined
    } catch (error) {
      try {
        await this.options.store.remove(key)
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

  private async start(entry: Entry, live: Live, input: RunInput, plan: Plan): Promise<void> {
    const onAbort = () => {
      void this.fence(live, "aborted")
    }
    input.signal.addEventListener("abort", onAbort, { once: true })
    let failure: unknown
    let response: PromptResponse | undefined
    try {
      // A lineage restart begins on a child of its own: the old Vibe session's
      // child is retired before the seeded session opens (§3.4).
      if (plan.restart) await this.restart(entry)
      // The abort may have arrived while that lineage teardown held the turn: an
      // aborted turn never spawns, so the wait is followed by a fresh check.
      if (live.fenced.value) throw cancelled()
      const client = await this.connection(entry, live)
      const opened = await this.open(client, entry, live)
      // A row storage still marks in flight is reconciled against the replay this
      // very load carried, before any setting is written and before anything is sent.
      if (entry.unverified !== undefined) await this.confirm(entry, plan.all)
      const options = await this.control(client, entry, live, input)
      await this.allowance(client, entry, live, input.model, options)
      if (live.fenced.value) return
      this.attested(entry, options, input)
      if (plan.restart) live.emit({ type: "text", text: NOTICE })
      // What is still undelivered is derived here, not in `turn`: `confirm` can move
      // the delivered count after that plan was made.
      const delivered = entry.seen?.count ?? 0
      const text = plan.seedSession ? plan.seed() : followUp(plan.all.slice(delivered))
      // The images of exactly the messages this prompt delivers, and only when the
      // runtime advertised that it takes them (ARCHITECTURE §3.2). It is the same
      // slice as the text above: a new session carries the images of the messages that
      // seeded it, a later turn carries only its own, and a lineage restart starts from
      // a cleared count, so its seed carries the images still visible in the history
      // it re-sends — never one the host has already dropped from that history.
      const images = !client.capabilities.image
        ? []
        : plan.images.slice(delivered).flat().slice(0, MAX_IMAGES_PER_PROMPT)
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
      live.messages = entry.messages === undefined ? undefined : entry.messages + 1
      // The in-flight marker exactly as `mark` writes it into the row, so the in-memory
      // reading and the durable one agree. `pending` is not part of it: that set lives in
      // `pendingWakes`, and `mark` writes the row's copy from there.
      live.marker = {
        inflight: {
          ...delivering,
          ...(live.wakes === undefined || live.wakes.length === 0 ? {} : { wakes: [...live.wakes] }),
          ...(entry.messages === undefined ? {} : { messages: entry.messages }),
        },
        ...(entry.seen === undefined ? {} : { prior: entry.seen }),
        ...(entry.messages === undefined ? {} : { messages: entry.messages }),
      }
      await this.mark(entry, delivering, live.wakes)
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
      live.prompting = true
      const pending = this.dispatch(client, entry, opened.sessionId, content(text, images), live)
      // Dispatched from here on: the prompt is out, but only Vibe's evidence — or its
      // answer — establishes that it was taken, which is what the record follows.
      live.delivered = true
      live.pending = pending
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
      if (raced.ok) {
        response = raced.value
        // A prompt that answered was taken, whatever it reported: a turn with no
        // text still ran.
        live.accepted = true
      } else throw raced.error
    } catch (error) {
      failure = error
    } finally {
      live.prompting = false
      input.signal.removeEventListener("abort", onAbort)
      // Every terminal path joins the outstanding assertions before anything else.
      await this.joinFibers(live)
      // The acknowledgement's write is joined before this turn records its own: a
      // late one must never land on top of a newer row.
      if (live.ack) await live.ack
      // A request Vibe answered with a protocol error never ran, so its record is
      // taken back rather than counted: the messages stay undelivered and the next
      // attempt sends them. Anything else — an abort, a fence, a child that died —
      // leaves the marker for `confirm` to settle against a replay.
      const unmarked =
        live.delivered && live.accepted !== true && !live.fenced.value && refusedBeforeAdmission(failure)
      if (unmarked) await this.unmark(entry)
      // Anything else that was dispatched without being accepted keeps its marker, and
      // this process has to read it exactly as a restarted one would: `confirm` settles
      // it against a replay before another turn may run.
      else if (live.delivered && live.accepted !== true && live.marker !== undefined) {
        entry.unverified = live.marker
      }
      // An accepted prompt delivered the notification ids it carried: they are
      // committed to the in-memory ledger and persisted with the turn's row.
      if (live.accepted === true) this.commitWakes(entry, live)
      const stored =
        live.accepted === true ? await this.persist(entry, seenOf(plan.keys), live.messages) : undefined
      // A turn that settled for any reason still consumed what Vibe counted: the
      // next turn's delta starts where this one ended (§3.6).
      const cumulative = countsFromResponse(response?.usage) ?? live.usage
      const usage = lastCallUsage(cumulative, live.before, live.context, entry.baseline) ?? EMPTY_USAGE
      // A snapshot that omits a counter leaves that counter's baseline where it
      // was, so the omission never becomes a spike in a later turn.
      entry.baseline = carryCounters(cumulative, entry.baseline)
      // A fenced turn is not over until its cancellation path has decided whether
      // the child is kept: otherwise the next turn on this session could start
      // while the retirement is in flight and reuse a child being terminated.
      if (live.stop) await live.stop
      // The finish is emitted from the state the turn ended in: a fence that raced
      // the closing path still reports a normal stop, never `other`, which OpenCode
      // reads as an unknown finish reason and reports as a provider failure.
      if (live.fenced.value) this.stopped(live, "cancelled", usage)
      else if (failure !== undefined || stored !== undefined) this.stopped(live, "failed", usage)
      else if (response !== undefined) this.finish(live, usage, response)
      failure ??= stored
    }
    this.note("turn.ended", { sessionID: entry.sessionID, fenced: live.fenced.value })
    if (live.fenced.value) return
    if (failure !== undefined) throw failure
  }

  /**
   * Sends this turn's prompt, and recovers the one refusal that would otherwise wedge
   * the session for good (§3.1). A child killed mid-turn leaves Vibe's own turn
   * running, and the session it is reopened in still reports that turn as active, so
   * every later prompt is refused with the same stale-turn message. Nothing of such a
   * prompt was admitted — Vibe raises before its turn starts — so cancelling the turn
   * nobody is waiting for and sending the identical prompt once is safe, and cannot
   * duplicate a user message. Exactly one retry: a second refusal is the user's to see.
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
      if (live.fenced.value || !turnStillRunning(error)) throw error
      this.note("turn.orphaned", { sessionID: entry.sessionID })
      await client.cancel(sessionId)
      // A stop that landed while the stale turn was being retired fences this turn,
      // so it is not answered with a prompt the user already asked to abandon.
      if (live.fenced.value) throw error
      return await client.prompt(sessionId, prompt)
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
    return this.ensureClient(entry)
  }

  /**
   * The child, spawned and initialized if this entry has none. Branch operations
   * need one without a turn (they run from an event), so the spawn lives here
   * rather than in `connection`; the turn path still owns its fence check.
   */
  private async ensureClient(entry: Entry): Promise<AcpClient> {
    const existing = entry.child
    if (existing) return existing
    if (entry.closing) await entry.closing
    await this.reap(entry)
    const launcher = this.options.launcher
    if (!launcher.binary) {
      throw new Refused(
        "vibe-agent: no `vibe-acp` was found. Set the plugin option `binary` to its absolute path, or " +
          "install the official Vibe runtime so it is on PATH.",
      )
    }
    if (this.disposed || this.closed.has(entry.sessionID)) throw new Refused("vibe-agent: the session is closed")
    const client = AcpClient.start({
      binary: launcher.binary,
      args: launcher.args,
      cwd: entry.cwd,
      env: launcher.env,
      owner: this.owner,
      seam: launcher.seam,
      onUpdate: (notification) => this.update(entry, notification.sessionId, notification.update),
      onPermission: (request) => this.permission(entry, request),
    })
    entry.child = client
    this.note("child.started", { sessionID: entry.sessionID })
    // The child's own exit goes through the same retirement as every other end.
    client.onExit(() => this.exited(entry, client))
    try {
      await client.initialize()
    } catch (error) {
      await this.retire(entry, "immediate")
      throw error
    }
    return client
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
    try {
      const loaded = await client.loadSession(entry.vibeSessionId, entry.cwd, this.bridge?.servers(entry.sessionID) ?? [])
      this.trust(entry, loaded)
      entry.options = loaded.configOptions ?? []
      entry.messages = entry.replayed?.length ?? 0
    } finally {
      entry.loading = false
    }
    return client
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
  private async open(client: AcpClient, entry: Entry, live: Live): Promise<SessionResponse> {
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
      const created = await client.newSession(entry.cwd, servers)
      this.trust(entry, created)
      entry.vibeSessionId = created.sessionId
      // A new session has consumed nothing and accepted nothing: those are known
      // zeros, not unknowns, so the first call still has a bracket to measure
      // against and the first marker a count to start from.
      entry.baseline = { input: 0, cached: 0, output: 0 }
      entry.messages = 0
      entry.options = created.configOptions ?? []
      this.note("session.created", { sessionID: entry.sessionID })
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
    // A reopened session carries its saved pins into the next turn boundary, not
    // into this snapshot: nothing here is a write this child has made (§3.2).
    entry.pinned = undefined
    try {
      const loaded = await client.loadSession(sessionId, entry.cwd, this.bridge?.servers(entry.sessionID) ?? [])
      // The latest answer is the word, whether or not it reports anything: a load that
      // carries no `_meta` clears a status an earlier answer gave (§3.2).
      this.trust(entry, loaded)
      entry.options = loaded.configOptions ?? []
      // The whole history is replayed, one user message per accepted prompt, so it is
      // also the count — the only place a row written before the count was kept can
      // learn it.
      if (entry.messages === undefined) entry.messages = entry.replayed?.length
      this.note("session.loaded", { sessionID: entry.sessionID })
      return { ...loaded, sessionId }
    } catch (error) {
      if (live.fenced.value) throw cancelled()
      throw loadFailure(sessionId, error)
    } finally {
      entry.loading = false
    }
  }

  /**
   * A lineage change: the stored mapping is dropped and the child that served it is
   * retired, so the seeded session starts on a child that has seen nothing (§3.4).
   */
  private async restart(entry: Entry): Promise<void> {
    this.note("session.restarted", { sessionID: entry.sessionID, reason: "lineage" })
    entry.vibeSessionId = undefined
    entry.seen = undefined
    entry.messages = undefined
    try {
      await this.options.store.remove(STORAGE_SESSION + entry.sessionID)
    } catch (error) {
      throw new Error(
        `vibe-agent: the dropped session mapping could not be removed ` +
          `(${sanitize(error, 300)}), so the next turn would reopen the old Vibe session`,
        { cause: error },
      )
    }
    await this.retire(entry, "graceful")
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
      current = await this.select(client, entry, live, current, "model", input.model, pinned?.model === input.model)
      if (input.thinking !== undefined) {
        current = await this.select(
          client,
          entry,
          live,
          current,
          levelId(current),
          input.thinking,
          pinned?.model === input.model && pinned.thinking === input.thinking,
        )
      }
      // The mode is the session's own: a matching value needs no write.
      current = await this.select(client, entry, live, current, "mode", parseMode(input.mode), true)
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
   * and for a model or level this session already wrote. Vibe keeps model and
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
  ): Promise<ReadonlyArray<ConfigOption>> {
    if (settled && option(options, configId)?.currentValue === value) return options
    if (live.fenced.value) throw cancelled()
    let response
    try {
      response = await client.setConfigOption(entry.vibeSessionId ?? "", configId, value)
    } catch (error) {
      if (live.fenced.value) throw cancelled()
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
   * The §5 gate: the two whoami extensions before the first prompt of each Vibe
   * session and after any effective model change. It runs after the model
   * selection, so the account answer describes the session's active model.
   */
  private async allowance(
    client: AcpClient,
    entry: Entry,
    live: Live,
    model: string,
    options: ReadonlyArray<ConfigOption>,
  ): Promise<void> {
    const effective = option(options, "model")?.currentValue
    const key = typeof effective === "string" && effective.length > 0 ? effective : model
    if (entry.checkedModel === key) return
    const sessionId = entry.vibeSessionId ?? ""
    try {
      requireIdentity(await client.readIdentity(sessionId))
      decideAllowance(await client.readAccount(sessionId))
    } catch (error) {
      if (live.fenced.value) throw cancelled()
      if (error instanceof Refused) throw error
      throw new Refused(`vibe-agent: the credential check failed, so the request is refused (${sanitize(error, 400)})`)
    }
    entry.checkedModel = key
  }

  // -------------------------------------------------------------------- stream

  private update(entry: Entry, sessionId: string, update: Record<string, unknown> & { sessionUpdate?: string }): void {
    if (entry.vibeSessionId !== undefined && sessionId !== entry.vibeSessionId) return
    const live = entry.live
    // The first notification that can only follow an accepted prompt is Vibe's own
    // evidence that it took the request, so the delivered count is recorded durably
    // right here — not only when the turn's bookkeeping finally runs.
    const kind = update.sessionUpdate
    if (live?.delivered === true && kind !== undefined && ACCEPTANCE.has(kind)) live.accepted = true
    this.acknowledge(entry, live)
    if (update.sessionUpdate === "usage_update") {
      const counts = countsFromUpdate(update)
      if (counts === undefined) return
      // A `usage_update` carries the session's cumulative counters. Before this
      // turn's prompt — and the load reply may land either side of it — that is the
      // baseline; while the prompt is in flight it is this turn's last snapshot,
      // with the one it displaced kept so the final call's prompt is their delta
      // (§3.6). A repeat of the counters it already holds says nothing new and must
      // not move that bracket.
      if (live?.delivered === true) {
        if (live.prompting) {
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
        }
        return
      }
      entry.baseline = carryCounters(counts, entry.baseline)
      return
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
      // input is not enough to publish a call whose arguments OpenCode must judge.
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
    const failure = status === "failed"
    if (!call.bridged) {
      live.emit({ type: "tool-result", id, tool: call.tool, text: resultText(update, failure), isError: failure })
    }
  }

  /**
   * What this session advertises to Vibe: the tools the host passed, in its order,
   * minus the ones Vibe already has natively, minus anything an explicit allowlist
   * excludes. Empty is a legitimate answer — a first turn that passed no tools
   * advertises none — and there is no fallback list: what the host does not pass,
   * Vibe cannot call.
   */
  private advertised(sessionID: string): BridgeTool[] {
    const passed = this.tools.get(sessionID) ?? []
    const allow = this.options.hostTools ?? []
    const seen = new Set<string>()
    const tools: BridgeTool[] = []
    for (const tool of passed) {
      if (tool.name.length === 0 || seen.has(tool.name) || NATIVE_TOOL_NAMES.has(tool.name)) continue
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
      // A tool whose capability Vibe also has natively is steered in its own
      // description, because the model chooses between the two by what it reads here.
      const steer = TOOL_STEERS[tool.name]
      const description =
        steer === undefined
          ? tool.description
          : tool.description === undefined || tool.description.length === 0
            ? steer
            : `${steer} ${tool.description}`
      tools.push({
        name: tool.name,
        ...(description === undefined ? {} : { description }),
        // MCP requires an object schema, and a tool without one is still callable.
        inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
      })
    }
    return tools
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
      live.emit({
        type: "tool-result",
        id: call.id,
        tool: call.tool,
        text: "The call ended without a result before the turn finished.",
        isError: true,
      })
    }
    live.emit({ type: "usage", usage })
    live.emit({ type: "finish", reason: finishReason(response.stopReason), raw: response.stopReason })
  }

  /**
   * The finish of a turn that never answered a prompt. A cancelled one ended the
   * way a stop does — `stop` is the reason the host treats as a clean end, while
   * `other` becomes `unknown` and is reported as invalid output
   * (`core/src/aisdk.ts:895-897`, `core/src/session/runner/step.ts:212-222`) — and a
   * failed one stays `other` because its error is thrown separately and must not be
   * hidden behind a normal stop.
   */
  private stopped(live: Live, reason: "cancelled" | "failed", usage: LanguageModelV3Usage): void {
    if (live.finished.value) return
    live.finished.value = true
    // What Vibe already counted is not lost because the turn ended early: the
    // counters the turn did report travel with its finish.
    if (usage !== EMPTY_USAGE) live.emit({ type: "usage", usage })
    live.emit({ type: "finish", reason: reason === "cancelled" ? "stop" : "other", raw: reason })
  }

  // --------------------------------------------------------------- permissions

  /**
   * One ask, relayed to OpenCode's own actions and asserted through the public
   * Effect entry, with the session's effective agent. Anything unmapped or
   * mismatched is answered cancelled; a granted request is `allow_once`, a denied
   * one is `reject_once`, and a plain rejection also stops the step.
   */
  private async permission(entry: Entry, request: PermissionRequest): Promise<PermissionAnswer> {
    const live = entry.live
    if (!live || live.closing.value || live.fenced.value) return "cancelled"
    const mapping = map({
      request,
      acpSessionId: entry.vibeSessionId ?? "",
      calls: live.calls,
      location: entry.cwd,
      ...(this.bridge === undefined
        ? {}
        : {
            bridge: {
              prefix: this.bridge.prefix,
              tools: new Set(this.advertised(entry.sessionID).map((tool) => tool.name)),
            },
          }),
    })
    const id = request.toolCall.toolCallId
    const call = id === undefined ? undefined : live.calls.get(id)
    // A request consumes its announcement: a second ask for the same call can
    // never be mapped again.
    if (call) call.consumed = true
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
    const asserts: AssertRequest[] = mapping.checks.map((check) => ({
      sessionID: entry.sessionID,
      agent: live.agent,
      action: check.action,
      resources: [...check.resources],
      metadata: { provider: "vibe-agent", tool: mapping.tool },
    }))
    const outcome = await decide(this.options.assert, asserts, live.fibers)
    if (outcome === "interrupted" || live.fenced.value) return "cancelled"
    if (outcome === "rejected") {
      // A plain rejection ends the step: fence the turn before answering, so the
      // rejection reaches a Vibe that is already being cancelled.
      void this.fence(live, `rejected ${mapping.tool}`)
    }
    this.note("permission.answered", { sessionID: entry.sessionID, tool: mapping.tool, outcome })
    return answer(request.options, outcome)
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
    if (this.bridge === undefined || !this.advertised(sessionID).some((tool) => tool.name === call.tool)) {
      transport.reply(call.rpcId, {
        ok: false,
        isError: true,
        content: [
          {
            type: "text",
            text: `vibe-agent: the bridged call ${JSON.stringify(call.tool)} is not advertised in this session, so it was refused and nothing ran.`,
          },
        ],
      })
      this.note("park.refused", { sessionID, tool: call.tool, reason: "not advertised" })
      return
    }
    if (!live || live.fenced.value || live.finished.value) {
      transport.reply(call.rpcId, {
        ok: false,
        isError: true,
        content: [
          {
            type: "text",
            text: `vibe-agent: the bridged call ${call.tool} has no live Vibe turn in session ${sessionID} to carry it, so it was refused and nothing ran.`,
          },
        ],
      })
      this.note("park.refused", { sessionID, tool: call.tool, reason: "no live turn" })
      return
    }
    // One outstanding park per turn: a second park would be emitted after the
    // first finish, a stream shape the host is not promised to consume while the
    // first call is still outstanding, so the second call may never execute and
    // its park would linger. Fail closed. Once the first park resolves, a later
    // call in the same turn is parked and served normally.
    const parkedNow = [...this.parks.values()].find(
      (park) => park.sessionID === sessionID && park.state === "injected",
    )
    if (parkedNow !== undefined) {
      transport.reply(call.rpcId, {
        ok: false,
        isError: true,
        content: [
          {
            type: "text",
            text: `vibe-agent: a bridged call is already parked in this turn (${parkedNow.toolCallId}), and only one park may be outstanding per turn, so this call was refused and nothing ran.`,
          },
        ],
      })
      this.note("park.refused", { sessionID, tool: call.tool, reason: "one outstanding park per turn" })
      return
    }
    const host = RESOURCE_FIELDS[call.tool]
    const resource = host === undefined ? undefined : valueOf(call.input, host.field)
    const park: Park = {
      key: `${sessionID}|${call.rpcId}`,
      sessionID,
      rpcId: call.rpcId,
      toolCallId: `host-${++this.parkSeq}`,
      tool: call.tool,
      // OpenCode's own action for a tool call is the tool's name; `subagent` is no
      // exception, and the resource is what it was asked to run when that is knowable.
      action: call.tool,
      resources: [resource ?? host?.fallback ?? call.tool],
      input: call.input,
      transport,
      state: "injected",
    }
    this.parks.set(park.key, park)
    live.emit({ type: "host-call", id: park.toolCallId, tool: call.tool, input: call.input })
    live.emit({ type: "finish", reason: "tool-calls", raw: "tool-calls" })
    this.note("park.injected", { sessionID, toolCallId: park.toolCallId, tool: call.tool, rpcId: call.rpcId })
  }

  /** Vibe abandoned the call (`notifications/cancelled`). */
  private onBridgeCancel(sessionID: string, rpcId: string): void {
    const park = this.parks.get(`${sessionID}|${rpcId}`)
    if (park) this.onAbandon(park, "cancelled")
  }

  /** The bridge's transport closed: its parks die with it, nobody else's. */
  private onBridgeClose(transport: BridgeTransport): void {
    for (const park of [...this.parks.values()]) {
      if (park.transport.id === transport.id) this.onAbandon(park, "client_disconnect")
    }
  }

  /**
   * The one signal-agnostic abandonment: the park is failed closed with an
   * `isError` MCP result, the OpenCode step is aborted (so an interrupted
   * native assert withdraws its pending ask instead of leaving a ghost), and
   * any late native result is discarded — the park stays failed, never replayed.
   * No timer bounds this; Vibe's own 60 s MCP call bound is the only clock.
   */
  private onAbandon(park: Park, reason: string, text?: string): void {
    if (park.state !== "injected") return
    park.state = "failed"
    park.failure = reason
    // The park leaves the registry when it leaves the injected state, resolved
    // or failed, so the map never grows without bound.
    this.parks.delete(park.key)
    const message =
      text ??
      `vibe-agent: the bridged call \`${park.tool}\` (${park.toolCallId}) was abandoned (${reason}); its native execution is aborted with the step and any late result is discarded. Nothing may have run.`
    park.transport.reply(park.rpcId, {
      ok: false,
      isError: true,
      content: [{ type: "text", text: message }],
    })
    this.note("park.abandoned", { sessionID: park.sessionID, toolCallId: park.toolCallId, reason, text: message })
    const entry = this.entries.get(park.sessionID)
    if (entry?.live && !entry.live.fenced.value) void this.fence(entry.live, `bridged call abandoned (${reason})`)
  }

  /** Fails every still-injected park of one session (or all, when undefined). */
  private abandonParks(sessionID: string | undefined, reason: string): void {
    for (const park of [...this.parks.values()]) {
      if (sessionID === undefined || park.sessionID === sessionID) this.onAbandon(park, reason)
    }
  }

  /**
   * A `permission.asked` event for one of our bridged calls (ARCHITECTURE §4.6). The
   * ask is raised while the host executes the call a park injected, on a step whose
   * stream the plugin closed at the park, and the parked `tools/call` carries Vibe's
   * fixed 60 s bound as its only clock: no answer, a person's included, could resume
   * it. That request is rejected as soon as it is published and the park is failed
   * with a diagnostic that names the tool and the policy fix. The ask is tied to the
   * park by the call it belongs to — the host stamps the call it is executing in
   * `source.id`, and the park knows the id it injected — so an ask for another call,
   * even one with the same action and resources, is left alone: rejecting it would
   * answer somebody else's prompt for them.
   */
  async permissionAsked(data: {
    readonly sessionID: string
    readonly action: string
    readonly resources?: ReadonlyArray<string>
    /** The pending request's own id (`permission.asked`'s `id`), which is what gets rejected. */
    readonly requestID?: string
    /** The tool call it belongs to (`source.id`), which is what ties it to a park. */
    readonly toolCallId?: string
  }): Promise<void> {
    if (this.bridge === undefined || data.toolCallId === undefined) return
    const entry = this.entries.get(data.sessionID)
    const live = entry?.live
    if (!entry || !live || live.fenced.value) return
    const park = [...this.parks.values()].find(
      (candidate) =>
        candidate.sessionID === data.sessionID &&
        candidate.state === "injected" &&
        candidate.toolCallId === data.toolCallId,
    )
    if (!park) return
    const resources = data.resources ?? park.resources
    const watch = this.options.permissionWatch
    if (watch !== undefined && data.requestID !== undefined) {
      try {
        await watch.reply(
          data.sessionID,
          data.requestID,
          "reject",
          `vibe-agent: unattended ask for the bridged tool ${park.tool} in a Vibe-hosted session`,
        )
      } catch {
        // Fail closed below regardless of what the host answered.
      }
    }
    const diagnostic =
      `vibe-agent: OpenCode's policy asks for approval of the bridged tool \`${park.tool}\` ` +
      `(action \`${data.action}\`, resources ${JSON.stringify(resources)}), but the ask belongs to a call ` +
      "the plugin already parked: that step's stream ended at the park, and Vibe bounds the parked MCP " +
      "call at a fixed 60 s, so no answer could resume it. The pending request was rejected and " +
      "nothing ran. Allow it in " +
      `OpenCode's policy — for example {permissions:[{action:${JSON.stringify(data.action)},resource:${JSON.stringify(resources[0])},effect:"allow"}]} ` +
      `in opencode.json — or run the ${park.tool} call from OpenCode directly.`
    this.onAbandon(park, "unattended permission ask", diagnostic)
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
    const last = lastToolMessage(prompt)
    if (last === undefined) return []
    const ids = new Set<string>()
    for (const part of last.content) {
      if (part.type === "tool-result") ids.add(part.toolCallId)
    }
    if (ids.size === 0) return []
    return [...this.parks.values()].filter((park) => park.sessionID === sessionID && ids.has(park.toolCallId))
  }

  /**
   * A request whose last message answers an injected host call that is no
   * longer parked — its park was resolved or abandoned before this request
   * arrived. The result is late: it is discarded, never replayed, and no
   * prompt is sent for it.
   */
  private discardLate(input: RunInput, ids: ReadonlyArray<string>): void {
    for (const toolCallId of ids) {
      this.note("park.late_result", { sessionID: input.sessionID, toolCallId, state: "retired" })
    }
    input.emit({ type: "finish", reason: "stop", raw: "abandoned" })
  }

  /**
   * A continuation of the running turn: it resolves the parks from its own
   * prompt, rebinds the turn's sink to this request's stream and resolves when
   * the turn ends — inside the turn, never through the serialised queue, which
   * the running turn still holds (§4.6, §3.1). No prompt is sent for the result
   * itself: Vibe's turn is still inside the original `session/prompt`, waiting on
   * the bridged call this result answers. A continuation that also carries a user
   * message the session has not delivered yet — a steer the host promoted into the
   * running turn — delivers it here, in the same request, once the turn has
   * settled. A resolved or late park leaves the registry here, so the map holds
   * only injected parks; a late result for a park that was already failed or
   * resolved is discarded, never replayed.
   */
  private async continueTurn(input: RunInput, parks: Park[]): Promise<void> {
    const entry = this.entries.get(input.sessionID)
    const live = entry?.live
    this.note("turn.continuation", { sessionID: input.sessionID, calls: parks.map((park) => park.toolCallId) })
    const onAbort = () => {
      if (live && !live.fenced.value) void this.fence(live, "aborted")
    }
    input.signal.addEventListener("abort", onAbort, { once: true })
    try {
      if (live === undefined || live.fenced.value) {
        // The turn is gone: every park was already failed closed, so these
        // results are late and are discarded.
        for (const park of parks) {
          this.note("park.late_result", { sessionID: park.sessionID, toolCallId: park.toolCallId, state: park.state })
          this.parks.delete(park.key)
        }
        input.emit({ type: "finish", reason: "stop", raw: "abandoned" })
        return
      }
      for (const park of parks) {
        const result = toolResultOf(input.prompt, park.toolCallId)
        if (park.state !== "injected" || result === undefined) {
          this.note("park.late_result", { sessionID: park.sessionID, toolCallId: park.toolCallId, state: park.state })
          this.parks.delete(park.key)
          continue
        }
        park.state = "resolved"
        this.parks.delete(park.key)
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
      live.emit = input.emit
      await live.done
      // A steer the host promoted into the running turn arrives as a user message
      // after the just-written tool result. The park resolved and the turn has
      // settled, so the undelivered message is sent now, in this same request —
      // queueing it behind the finished turn would leave the parked call to its
      // own MCP cap and abandon it with a "nothing ran" answer after it ran.
      const rendered = transcript(
        input.prompt,
        instructionSources(this.options.launcher.env, entry?.cwd, entry?.trust),
      )
      if (
        entry?.seen !== undefined &&
        rendered.users.length > entry.seen.count &&
        extendsDelivered(entry.seen, rendered.keys)
      ) {
        await this.serialised(input.sessionID, () => this.turn(input))
      }
    } finally {
      input.signal.removeEventListener("abort", onAbort)
    }
  }

  /**
   * `session.inbox.enqueued` (ARCHITECTURE §3.9): a synthetic subagent
   * notification is remembered per session until a request delivers it. Only
   * the notification id is kept — never the child session, state or text.
   */
  inboxEnqueued(data: unknown): void {
    if (this.bridge === undefined) return
    const record = data as
      | {
          sessionID?: unknown
          inboxID?: unknown
          item?: { type?: unknown; payload?: { metadata?: { source?: unknown } } }
        }
      | undefined
    if (typeof record?.sessionID !== "string" || typeof record.inboxID !== "string") return
    if (record.item?.type !== "synthetic" || record.item.payload?.metadata?.source !== "subagent") return
    // An id the ledger already commits was delivered: publishing it again would refuse
    // every later request that still carries it (§3.9). Before `restore` has read the
    // row this reading is empty; `restore` subtracts the row's committed ids from the
    // set for that case.
    const committed = this.entries.get(record.sessionID)?.wakes
    if (committed !== undefined && committed.includes(record.inboxID)) return
    const set = this.pendingWakes.get(record.sessionID) ?? new Set<string>()
    set.add(record.inboxID)
    this.pendingWakes.set(record.sessionID, set)
    this.note("wake.enqueued", { sessionID: record.sessionID, notification: record.inboxID })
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
    this.note("turn.fenced", { sessionID: live.sessionID, reason })
    // A fenced step abandons its parks: the parked call is failed closed and
    // any late native result is discarded.
    this.abandonParks(live.sessionID, `fenced: ${reason}`)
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

  /** The entry a live turn belongs to, if the registry still holds it. */
  private entryOf(live: Live): Entry | undefined {
    const entry = this.entries.get(live.sessionID)
    return entry?.live === live ? entry : undefined
  }

  // --------------------------------------------------------------- retirement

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
   * and the next spawn awaits it before it starts.
   */
  private retire(entry: Entry, mode: Mode): Promise<void> {
    const client = entry.child
    if (!client) return entry.closing ?? Promise.resolve()
    entry.child = undefined
    entry.options = undefined
    entry.pinned = undefined
    entry.checkedModel = undefined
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

/** A `session/load` failure, named as what the user has to do about it (§3.1). */
function loadFailure(sessionId: string, error: unknown): Refused {
  const text = sanitize(error, 400)
  if (/busy|lease|in use|locked/i.test(text)) {
    return new Refused(
      `vibe-agent: the Vibe session ${sessionId} is owned by another live process (${text}). Close the other ` +
        "Vibe client using this account and session, then retry; a session has one owner at a time.",
    )
  }
  return new Refused(
    `vibe-agent: the saved Vibe session ${sessionId} could not be reopened (${text}). Its log may have been ` +
      "removed or its Vibe home changed. Start a new OpenCode session to begin a fresh Vibe session.",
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

/** Whether Vibe refused the request before anything could run (§3.1). */
function refusedBeforeAdmission(error: unknown): boolean {
  const code = (error as { readonly code?: unknown } | undefined)?.code
  return typeof code === "number" && PRE_ADMISSION.has(code)
}

/**
 * Whether Vibe refused the prompt because it still believes a turn is running — the
 * turn a crashed child cut off (§3.1). This refusal has no code of its own: it is the
 * runtime's own `RuntimeError` reaching the client as an internal error
 * (`vibe/app_server/session.py:358`, `vibe/acp/agent.py:884-894`), so it is recognised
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

/**
 * The injected host-call ids a request's last message answers, parked or not.
 * Only the last message counts here: a request that ends with a tool message
 * answering a host call that is no longer parked is a late result, while a result
 * followed by a later message (a replayed history entry, a steer) leaves the
 * request an ordinary follow-up — see `parksToResolve`, which reads the last tool
 * message wherever it sits. The `host-` prefix is the id the injected host-call
 * part carries, so a tool result for one is a bridged round's own message even
 * after its park has left the registry.
 */
function hostResultIds(prompt: LanguageModelV3Prompt): string[] {
  const last = prompt[prompt.length - 1]
  if (last === undefined || last.role !== "tool") return []
  const ids: string[] = []
  for (const part of last.content) {
    if (part.type === "tool-result" && /^host-\d+$/.test(part.toolCallId)) ids.push(part.toolCallId)
  }
  return ids
}

/** The last `role: "tool"` message of a prompt, wherever it sits. */
function lastToolMessage(
  prompt: LanguageModelV3Prompt,
): Extract<LanguageModelV3Prompt[number], { role: "tool" }> | undefined {
  for (let index = prompt.length - 1; index >= 0; index--) {
    const message = prompt[index]
    if (message === undefined) continue
    if (message.role === "tool") return message
  }
  return undefined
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
            if (
              (block.type === "file-data" || block.type === "image-data") &&
              ACP_IMAGE_TYPES.has(block.mediaType) &&
              canonicalBase64(block.data) &&
              decodedBytes(block.data) <= MAX_IMAGE_BYTES
            ) {
              content.push({ type: "image", data: block.data, mimeType: block.mediaType })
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
