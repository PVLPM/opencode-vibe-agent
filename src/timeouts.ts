// The limits of `vibe-agent.json`'s `timeouts` object, in seconds (ARCHITECTURE §3.12): how
// long one step of Vibe may take, and how long before a wait is reported.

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

/** The limits in force, from a file that is read again for every question (ARCHITECTURE §3.12). */
export class Timeouts {
  private last: Partial<Record<TimeoutKey, number>> = {}
  private broken = false
  private readonly read: () => ParsedSettings
  private readonly warn: (message: string) => void

  constructor(read: () => ParsedSettings, warn: (message: string) => void = () => {}) {
    this.read = read
    this.warn = warn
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
          `vibe-agent: the settings file is broken, so the last good timeouts stay in force: ${file.warnings.join("; ")}`,
        )
      }
      this.broken = true
    } else {
      this.broken = false
      this.last = file.settings.timeouts ?? {}
    }
    return { ...TIMEOUT_DEFAULTS, ...this.last }
  }
}
