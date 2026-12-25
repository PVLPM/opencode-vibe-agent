// One notice, the contract that carries it, and the log a surface replays (ARCHITECTURE §3.10,
// §3.11).
//
// A warning or an error is decided once, in the process that knows it, and read in three
// places: the host's log, a toast in the TUI, and a toast or a system notification in the
// desktop app. The server part is the one that decides, so the two surfaces have to be able to
// ask it. They ask over the plugin's own RPC: an event for what happens while a surface is
// watching, and one method that answers the log for what happened before it started.
//
// Nothing here knows where a notice is shown. The contract is plain Standard Schema — the
// objects a surface validates with — so a host can carry it without this package, and a fake
// surface is the whole rig a test needs.

import { Schema } from "effect"
import type { Rpc } from "@opencode/plugin/rpc"
import { PLUGIN_ID } from "./config.ts"

/** The three things a notice can be; a surface interrupts a session for the last two. */
export type NoticeLevel = "info" | "warning" | "error"

/**
 * One notice: what it says, how loud it is, and which notice it is.
 *
 * `id` is a digest of the level and the message, so the same sentence raised in two windows
 * carries one id, and it is the key a repeat is dropped by. The desktop app shows a system
 * notification at most once per id across its windows, which is what keeps one problem from
 * arriving twice.
 */
export type Notice = {
  readonly id: string
  readonly level: NoticeLevel
  readonly title: string
  readonly message: string
  /** When this process accepted it, in milliseconds. */
  readonly at: number
}

/** The title every notice carries, so one is recognisable at a glance. */
export const NOTICE_TITLE = "Vibe Agent"

/**
 * How long a toast stays up. An error is the one a user has to act on, so it holds for the
 * 20 s §3.10's startup notice used; a warning takes the 8 s OpenCode's own warnings use.
 */
export const NOTICE_DURATION: Readonly<Record<NoticeLevel, number>> = {
  info: 5_000,
  warning: 8_000,
  error: 20_000,
}

/** The levels worth interrupting a session for; `info` is a log line and nothing else. */
export const SURFACED: ReadonlySet<NoticeLevel> = new Set<NoticeLevel>(["warning", "error"])

/**
 * How many notices the log keeps. It is a replay for a surface that just started, not a
 * history: the log line in OpenCode's own log is the record that survives, and a window that
 * opens an hour late must not be shown everything that ever happened.
 */
export const NOTICE_LOG_LIMIT = 50

/** The event a surface subscribes to, and the method it calls once at startup. */
export const NOTICE_EVENT = "notice"

/** The event a session's spend travels on, beside the notice channel (§3.6). */
export const COST_EVENT = "cost"

/** The bus name that event is published under, which is what a surface subscribes to. */
export const COST_EVENT_TYPE = `rpc.${PLUGIN_ID}.${COST_EVENT}` as const

/** The event's full type: `rpc.<plugin id>.<event>`, the name the TUI's bus reports. */
export const NOTICE_EVENT_TYPE = `rpc.${PLUGIN_ID}.${NOTICE_EVENT}` as const

/**
 * How many notice keys one activation remembers.
 *
 * Dropping a repeat leaves one line per reason, but the set that answers "seen" has to be
 * bounded: an activation lives for as long as OpenCode's process does, and a re-rendered
 * turn raises the same handful of sentences over and over. 256 is far more than the
 * sentences this plugin raises, so a key is only ever forgotten once the plugin has said
 * more than a session could be told.
 */
export const NOTICE_SEEN_LIMIT = 256

/**
 * Whether `key` is news, remembering it when it is.
 *
 * Past the bound the oldest key is forgotten, in insertion order: a notice that comes back
 * after 256 others is news again, while one that just repeated is still a repeat. That is the
 * whole of what a surface's dedupe and the server's log decide, so both call this.
 */
export function remember(seen: Set<string>, key: string): boolean {
  if (seen.has(key)) return false
  seen.add(key)
  if (seen.size > NOTICE_SEEN_LIMIT) {
    const oldest = seen.values().next()
    if (oldest.done !== true) seen.delete(oldest.value)
  }
  return true
}

/** FNV-1a, 32 bits. Enough to name a notice among the handful a session raises. */
function digest(text: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, "0")
}

/**
 * The id of one notice, from what it says. Two processes agree on it by construction, and it
 * is what a repeat is recognised by: one notice, one identity, one line (§3.10, §3.11).
 */
export function noticeId(level: NoticeLevel, message: string): string {
  return `${level}-${digest(message)}`
}

/** One notice, stamped with the process's clock unless a test says otherwise. */
export function notice(level: NoticeLevel, message: string, at: number = Date.now()): Notice {
  return { id: noticeId(level, message), level, title: NOTICE_TITLE, message, at }
}

/**
 * The notices one activation accepted, oldest first, each id once.
 *
 * A repeat is dropped because a failure that recurs must leave one line per reason: discovery
 * fails once per activation and again on every refresh, and a session that kept re-raising the
 * same sentence would bury the first line that explained it. The window drops the oldest entry
 * while the key set remembers 256 of them, so a notice that comes back is still a repeat for as
 * long as a surface could have shown it — and cannot push out a newer one to say something a
 * surface has already shown.
 */
export class NoticeLog {
  readonly #notices: Notice[] = []
  readonly #seen = new Set<string>()

  /** Whether this notice was news; a repeat is not kept and not replayed. */
  append(entry: Notice): boolean {
    if (!remember(this.#seen, entry.id)) return false
    this.#notices.push(entry)
    if (this.#notices.length > NOTICE_LOG_LIMIT) this.#notices.shift()
    return true
  }

  /** The log, oldest first, so a surface that replays it shows the newest last. */
  list(): readonly Notice[] {
    return [...this.#notices]
  }

  get size(): number {
    return this.#notices.length
  }
}

/** What `pending` answers: the log as it stood when the surface asked. */
export type PendingOutput = { readonly notices: readonly Notice[] }

/**
 * One notice, decoded rather than probed: the same schema validates the event and answers the
 * guard a surface reads an event with, so the wire and the surface cannot disagree about what a
 * notice is.
 */
const NOTICE = Schema.Struct({
  id: Schema.String,
  level: Schema.Literals(["info", "warning", "error"]),
  title: Schema.String,
  message: Schema.String,
  at: Schema.Finite,
})

/** Whether a value is a whole notice, as a surface receives one off the bus. */
export const isNotice: (value: unknown) => value is Notice = Schema.is(NOTICE)

/** One session's spend as the live channel carries it (§3.6). */
const SPEND = Schema.Struct({ sessionID: Schema.String, usd: Schema.Finite })

/** One session's spend, as a surface receives it off the bus. */
export type SpendEvent = Schema.Schema.Type<typeof SPEND>

/** Whether a value is a whole spend event, so a surface drops what it cannot read. */
export const isSpend: (value: unknown) => value is SpendEvent = Schema.is(SPEND)

/**
 * The live half of §3.6: every session whose spend moved, as it moves.
 *
 * A surface cannot ask for a figure it has not been told about — `show` and a slot `render` are
 * synchronous — so the value reaches it through this channel, and the `cost` method is only what
 * a surface asks once for the sessions that moved while it was not listening.
 */
export class CostChannel {
  #emit: ((event: SpendEvent) => void) | undefined

  /** Tells the surfaces that are listening. A spend that did not move is never published. */
  publish(sessionID: string, usd: number): void {
    this.#emit?.({ sessionID, usd })
  }

  attach(emit: (event: SpendEvent) => void): () => void {
    this.#emit = emit
    return () => {
      if (this.#emit === emit) this.#emit = undefined
    }
  }
}

/**
 * The contract between the server part and a surface (ARCHITECTURE §3.10).
 *
 * `pending` is the replay: a surface calls it once, when it starts, and shows what it answers.
 * `notice` is the live channel: every notice accepted afterwards is emitted as
 * `rpc.opencode-vibe-agent.notice`. The id is the plugin's, so one plugin's events cannot be
 * mistaken for another's.
 */
export const NOTICES_RPC = {
  id: PLUGIN_ID,
  methods: {
    pending: {
      // No input at all: a surface asks for the log, and a caller cannot narrow it.
      input: Schema.toStandardSchemaV1(Schema.Undefined),
      output: Schema.toStandardSchemaV1(Schema.Struct({ notices: Schema.Array(NOTICE) })),
    },
    // What one session has spent (§3.6). Absent is not zero: it means nothing has measured that
    // session, which is a different fact from a session that ran and was free.
    cost: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ sessionID: Schema.String })),
      output: Schema.toStandardSchemaV1(Schema.Struct({ usd: Schema.optional(Schema.Finite) })),
    },
  },
  events: {
    notice: { schema: Schema.toStandardSchemaV1(NOTICE) },
    cost: { schema: Schema.toStandardSchemaV1(SPEND) },
  },
} satisfies Rpc.PortableDefinition

/**
 * The server part's end of §3.10: the log a surface replays, and the live channel it listens on.
 *
 * `accept` is the notifier's sink, so everything this part raises lands here whether or not a
 * surface is reachable: the log is the record, and `attach` is what makes a notice also travel.
 */
export class NoticeChannel {
  readonly #log = new NoticeLog()
  #emit: ((notice: Notice) => void) | undefined

  /** Keeps the notice if it is news, then tells the surfaces that are listening. */
  accept(entry: Notice): void {
    if (!this.#log.append(entry)) return
    this.#emit?.(entry)
  }

  /** What `pending` answers: the log as it stood when a surface asked. */
  pending(): PendingOutput {
    return { notices: this.#log.list() }
  }

  /**
   * Publishes every accepted notice to `emit`, and answers the way to stop: the registration is
   * cleared at teardown, so an emit never outlives the rpc it belongs to.
   */
  attach(emit: (notice: Notice) => void): () => void {
    this.#emit = emit
    return () => {
      if (this.#emit === emit) this.#emit = undefined
    }
  }
}

/**
 * The sentence every resolution failure ends with, so the notice names the way out instead of
 * only what is wrong.
 */
const PLACEHOLDER_HINT =
  "The Vibe provider stays registered with one placeholder model; select it in a session for the full steps."

/**
 * The one wording of a resolution failure (§3.10). Activation raises it, and a surface that
 * cannot reach the activation raises it too, so one missing runtime never arrives as two
 * toasts that disagree.
 */
export function runtimePlaceholder(error: string): string {
  return `${error}\n\n${PLACEHOLDER_HINT}`
}
