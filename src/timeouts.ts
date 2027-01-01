// The limits of `vibe-agent.json`'s `timeouts` object, in seconds (ARCHITECTURE §3.12): how
// long one step of Vibe may take, and how long before a wait is reported, and the clock that
// holds a step to its limit (§3.1).

import { Option, Schema } from "effect"
import type { ParsedSettings } from "./settings.ts"

const DEFAULTS = {
  start: 180,
  load: 300,
  settings: 60,
  history: 120,
  discovery: 600,
  compact: 0,
  reply: 0,
  setupNotice: 60,
  compactNotice: 300,
  replyNotice: 600,
  toolNotice: 600,
}

export type TimeoutKey = keyof typeof DEFAULTS

/** Every key the object takes, with its default. `0` is no limit. */
export const TIMEOUT_DEFAULTS: Readonly<Record<TimeoutKey, number>> = DEFAULTS

/** The limits that bound a request to Vibe; each request names one (§3.1). */
export type StepKey = Extract<TimeoutKey, "start" | "load" | "settings" | "history" | "discovery" | "compact">

/** A step Vibe did not finish in time. Its request may still be running, so its child is ended. */
export class StepTimeout extends Error {
  readonly step: StepKey
  readonly seconds: number
  constructor(step: StepKey, ms: number, message?: string) {
    const seconds = ms / 1000
    super(
      message ??
        `vibe-agent: Vibe did not finish the "${step}" step within ${seconds} s, so its process was ended. ` +
          `Set "timeouts.${step}" in vibe-agent.json to change the limit.`,
    )
    this.name = "StepTimeout"
    this.step = step
    this.seconds = seconds
  }
}

export interface Clock {
  now(): number
  /** Calls `tick` every `ms` until the returned function is called. */
  every(ms: number, tick: () => void): () => void
}

export const HOST_CLOCK: Clock = {
  now: Date.now,
  every: (ms, tick) => {
    const timer = setInterval(tick, ms)
    timer.unref?.()
    return () => clearInterval(timer)
  },
}

/** One gap's awake time: the clock's reading and how much of the gap a limit counted or skipped. */
interface Awake {
  readonly now: number
  readonly counted: number
  readonly skipped: number
}

/**
 * The time awake from `last` to `clock.now()` (§3.1): one gap counts for at most `cap`
 * milliseconds, so the time asleep between two ticks is not a limit's. `skipped` is the rest
 * of the gap, and negative for a clock set back, which counts as no time at all.
 */
export function awakeBetween(clock: Clock, last: number, cap: number): Awake {
  const now = clock.now()
  const gap = now - last
  // A clock set back gives a negative gap, which would push the limit out.
  const counted = Math.max(0, Math.min(gap, cap))
  return { now, counted, skipped: gap - counted }
}

/** A step that used more than half of its limit, in milliseconds. */
export interface SlowStep {
  readonly step: StepKey
  readonly ms: number
  readonly limit: number
}

/**
 * `work`, or a `StepTimeout` once `ms` of it have passed with the computer awake: each tick
 * counts for at most two, so the time asleep between two ticks is not the step's. An
 * `undefined` limit is none. The abandoned `work` keeps its handlers, so a late failure is
 * never unhandled.
 */
export function bounded<T>(
  step: StepKey,
  ms: number | undefined,
  work: Promise<T>,
  clock: Clock = HOST_CLOCK,
  slow?: (step: SlowStep) => void,
): Promise<T> {
  if (ms === undefined) return work
  const every = Math.min(1_000, ms)
  let last = clock.now()
  let spent = 0
  let over = false
  const count = () => {
    const { now, counted } = awakeBetween(clock, last, 2 * every)
    last = now
    spent += counted
    return spent
  }
  return new Promise<T>((resolve, reject) => {
    const stop = clock.every(every, () => {
      if (count() < ms) return
      over = true
      stop()
      reject(new StepTimeout(step, ms))
    })
    const answered = () => {
      if (over) return
      stop()
      if (count() > ms / 2) slow?.({ step, ms: spent, limit: ms })
    }
    work.finally(answered).then(resolve, reject)
  })
}

const OBJECT = Schema.Record(Schema.String, Schema.Json)
const SECONDS = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 86_400 }))

function isTimeoutKey(key: string): key is TimeoutKey {
  return Object.hasOwn(TIMEOUT_DEFAULTS, key)
}

interface ParsedTimeouts {
  values: Partial<Record<TimeoutKey, number>>
  warnings: string[]
}

/** The entries that fit, and one warning for each that does not. */
export function parseTimeouts(raw: Schema.Json | undefined): ParsedTimeouts {
  const values: Partial<Record<TimeoutKey, number>> = {}
  const warnings: string[] = []
  // JSON's `null` is "no value here", as for `env`.
  if (raw === null) return { values, warnings }
  const object = Option.getOrUndefined(Schema.decodeUnknownOption(OBJECT)(raw))
  if (object === undefined) {
    return { values, warnings: ['"timeouts" must be an object of names to whole seconds, so it is ignored'] }
  }
  for (const [key, entry] of Object.entries(object)) {
    if (!isTimeoutKey(key)) {
      warnings.push(`unknown key ${JSON.stringify(`timeouts.${key}`)} is ignored`)
      continue
    }
    const seconds = Option.getOrUndefined(Schema.decodeUnknownOption(SECONDS)(entry))
    if (seconds === undefined) {
      warnings.push(`"timeouts.${key}" must be a whole number of seconds from 0 to 86400, so it is ignored`)
    } else values[key] = seconds
  }
  return { values, warnings }
}

/** The file's warnings that are about `timeouts`, as `parseTimeouts` words them. */
function wrongEntries(file: ParsedSettings): string[] {
  return file.warnings.filter((warning) => /"timeouts[".]/.test(warning))
}

/** The limits in force, from a file that is read again for every question (ARCHITECTURE §3.12). */
export class Timeouts {
  private last: Partial<Record<TimeoutKey, number>> = {}
  private broken = false
  /** The wrong `timeouts` entries last seen, so each is said once. */
  private wrong: readonly string[]
  private readonly read: () => ParsedSettings
  private readonly warn: (message: string) => void
  private readonly path: string

  /** Reads once: what is wrong in the file now is what activation reports (§3.11). */
  constructor(read: () => ParsedSettings, warn: (message: string) => void = () => {}, path = "the settings file") {
    this.read = read
    this.warn = warn
    this.path = path
    this.wrong = wrongEntries(read())
  }

  /** Milliseconds, or undefined for no limit. Reads the file again. */
  ms(key: TimeoutKey): number | undefined {
    const seconds = this.seconds()[key]
    return seconds === 0 ? undefined : seconds * 1000
  }

  seconds(): Readonly<Record<TimeoutKey, number>> {
    const file = this.read()
    // A file that is there and says nothing readable is not a request for the defaults.
    if (file.unreadable === true || file.invalid === true) {
      if (!this.broken) {
        this.warn(
          `vibe-agent: ${this.path} is broken, so the last good timeouts stay in force: ${file.warnings.join("; ")}`,
        )
      }
      this.broken = true
    } else {
      this.broken = false
      this.last = file.settings.timeouts ?? {}
      const wrong = wrongEntries(file)
      const added = wrong.filter((warning) => !this.wrong.includes(warning))
      this.wrong = wrong
      if (added.length > 0) this.warn(`vibe-agent: ${this.path} is partly ignored: ${added.join("; ")}`)
    }
    return { ...TIMEOUT_DEFAULTS, ...this.last }
  }
}
