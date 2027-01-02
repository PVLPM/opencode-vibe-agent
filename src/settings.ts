// The plugin's own configuration file, `vibe-agent.json` in OpenCode's global config
// directory (ARCHITECTURE §3.12).
//
// Some settings do not belong in OpenCode's plugin options. `containment` relaxes
// how a child is owned (§3.5) and `allowPayg` is the billing switch (§5), and a
// cloned project's `opencode.json` can set plugin options — so a value that gives up
// kill-on-close, or spends money, must not be reachable from a repository. Those two, and
// the others `FILE_ONLY` lists, are read from this file alone, and the same key in the
// plugin options is ignored with one warning that names the file.
//
// Everything else works from either place, and the file wins. The file is also what the
// TUI entrypoint reads: OpenCode hands a server-reported TUI plugin no options at all, so
// a startup notice that read only `options` judged a different runtime than the server did
// (§3.10).
//
// The file is decoded, not probed: a key this build does not know and a value that does not
// fit its key are one readable warning and an ignored entry, never an exception (§2.4).

import { Option, Schema } from "effect"
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { PluginOptions } from "@opencode/plugin"
import { decideHostTools } from "./config.ts"
import { parseTimeouts, type TimeoutKey } from "./timeouts.ts"

/** The file this plugin owns, inside OpenCode's global config directory. */
const SETTINGS_FILE = "vibe-agent.json"

/** `containment`'s two values (ARCHITECTURE §3.5). */
type ContainmentMode = "job" | "taskkill"

/**
 * How long a session may sit idle before its child is retired, when the setting is absent
 * (ARCHITECTURE §3.1). Five minutes: long enough that an operator who steps away for a
 * coffee break finds the session warm, short enough that a headless run's child does not
 * outlive the run by much.
 */
const DEFAULT_IDLE_TIMEOUT_MINUTES = 5

/** The keys this build reads, and the whole list: anything else is an unknown key. */
const SETTINGS_KEYS: ReadonlySet<string> = new Set([
  "binary",
  "args",
  "prestart",
  "containment",
  "hostTools",
  "toolMode",
  "bridgeBinary",
  "allowPayg",
  "paidUsageWarning",
  "idleTimeout",
  "thinking",
  "thinkingByModel",
  "env",
  "timeouts",
])

/**
 * What one settings file may set, as it is filled in. Absent is the plugin's own default,
 * exactly as the options are; `PluginSettings` is this, read-only, for everyone who is not
 * still building it.
 */
interface Draft {
  binary?: string
  args?: readonly string[]
  prestart?: boolean
  containment?: ContainmentMode
  hostTools?: readonly string[] | null
  bridgeBinary?: string
  allowPayg?: boolean
  paidUsageWarning?: boolean
  /** Minutes a child may sit idle before it is retired; `0` or `false` is never (§3.1). */
  idleTimeout?: number | false
  /**
   * The reasoning level OpenCode's `Default` variant selects for every model, or `null` for
   * Vibe's own current level (ARCHITECTURE §3.2).
   */
  thinking?: string | null
  /** Per-model overrides of `thinking`, keyed by the model id Vibe publishes. */
  thinkingByModel?: Readonly<Record<string, string | null>>
  /**
   * Environment variables set on `vibe-acp` over the ones OpenCode was started with
   * (ARCHITECTURE §3.12), for a host that did not inherit them: a desktop app, or a
   * background service started before they were set.
   */
  env?: Readonly<Record<string, string>>
  /** The step limits and notice delays the file changes, in seconds (§3.12). */
  timeouts?: Readonly<Partial<Record<TimeoutKey, number>>>
}

export type PluginSettings = Readonly<Draft>

/** What a file turned out to say, and every entry it had to ignore. */
export interface ParsedSettings {
  readonly settings: PluginSettings
  readonly warnings: readonly string[]
  /**
   * The file is there and could not be read, so not one entry was judged. Kept apart from an
   * ignored entry, because nothing is partly ignored when nothing was read.
   */
  readonly unreadable?: true
  /** The text is not a JSON object, so it says nothing either. */
  readonly invalid?: true
  /** What the file's `toolMode` said, when it was one of the two values 0.5 accepted. */
  readonly toolMode?: "opencode" | "vibe"
}

/**
 * A settings document, decoded in two steps so the two failures stay apart: a file that is
 * not JSON at all, and a file that is JSON but not an object. Both are one warning, and
 * neither reaches the host as an exception.
 */
const JSON_DOCUMENT = Schema.fromJsonString(Schema.Json)
const JSON_OBJECT = Schema.Record(Schema.String, Schema.Json)

const EMPTY: ParsedSettings = { settings: {}, warnings: [] }

/**
 * OpenCode's global config directory. It roots its global directories on XDG on every
 * platform — `XDG_CONFIG_HOME`, else `~/.config`, then `opencode`
 * (`@opencode/util/dist/global-roots.js`) — and `OPENCODE_CONFIG_DIR` replaces the config
 * directory outright, with `??` and nothing else (`packages/util/src/global.ts:79`:
 * `process.env.OPENCODE_CONFIG_DIR ?? Path.config`), so a Windows user gets the XDG directory,
 * never `%APPDATA%`.
 *
 * That `??` is the host's reading, so it is this function's too: an empty `OPENCODE_CONFIG_DIR`
 * is a directory, not an absent one, and falling back to XDG here would judge a file the host
 * never looked at.
 */
export function configDirectory(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const override = env.OPENCODE_CONFIG_DIR
  if (override !== undefined) return override
  const xdg = env.XDG_CONFIG_HOME
  const base = xdg !== undefined && xdg.length > 0 ? xdg : join(home, ".config")
  return join(base, "opencode")
}

/** Where this plugin's own file lives, for the environment OpenCode started from. */
export function settingsPath(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  return join(configDirectory(env, home), SETTINGS_FILE)
}

/**
 * What a file says, and what it had to ignore. Nothing is guessed: a key that is not known
 * is named and skipped, and a value that does not fit its key leaves that key absent, which
 * is the same thing as not writing it.
 */
export function parseSettings(text: string): ParsedSettings {
  const document = Option.getOrUndefined(Schema.decodeUnknownOption(JSON_DOCUMENT)(text))
  if (document === undefined) {
    return { settings: {}, warnings: ["it is not valid JSON, so no setting is read"], invalid: true }
  }
  const file = Option.getOrUndefined(Schema.decodeUnknownOption(JSON_OBJECT)(document))
  if (file === undefined) {
    return { settings: {}, warnings: ["it is not a JSON object, so no setting is read"], invalid: true }
  }

  const draft: Draft = {}
  const warnings: string[] = []
  let toolMode: ParsedSettings["toolMode"]
  // In the file's own order, so the warning reads the way the file does.
  for (const key of Object.keys(file)) {
    if (!SETTINGS_KEYS.has(key)) {
      warnings.push(`unknown key ${JSON.stringify(key)} is ignored`)
      continue
    }
    const raw = file[key]
    switch (key) {
      case "binary":
      case "bridgeBinary": {
        const value = Option.getOrUndefined(Schema.decodeUnknownOption(Schema.String)(raw))
        if (value === undefined || value.length === 0) {
          warnings.push(`"${key}" must be a non-empty string, so it is ignored`)
          break
        }
        if (key === "binary") draft.binary = value
        else draft.bridgeBinary = value
        break
      }
      case "args": {
        const value = Option.getOrUndefined(Schema.decodeUnknownOption(Schema.Array(Schema.String))(raw))
        if (value === undefined || value.some((entry) => entry.length === 0)) {
          warnings.push('"args" must be an array of strings, so it is ignored')
          break
        }
        draft.args = value
        break
      }
      case "prestart": {
        const value = Option.getOrUndefined(Schema.decodeUnknownOption(Schema.Boolean)(raw))
        if (value === undefined) {
          warnings.push('"prestart" must be true or false, so it is ignored')
          break
        }
        draft.prestart = value
        break
      }
      case "containment": {
        const value = Option.getOrUndefined(
          Schema.decodeUnknownOption(Schema.Literals(["job", "taskkill"]))(raw),
        )
        if (value === undefined) {
          warnings.push('"containment" must be "job" or "taskkill", so it is ignored')
          break
        }
        draft.containment = value
        break
      }
      case "hostTools": {
        // `null` is the documented off switch, not a bad value (§4.6).
        if (raw === null) {
          draft.hostTools = null
          break
        }
        const value = Option.getOrUndefined(Schema.decodeUnknownOption(Schema.Array(Schema.String))(raw))
        if (value === undefined) {
          warnings.push('"hostTools" must be null or an array of host tool names, so it is ignored')
          break
        }
        draft.hostTools = value
        break
      }
      case "toolMode": {
        if (raw !== "opencode" && raw !== "vibe") {
          warnings.push('"toolMode" must be "opencode", so it is ignored')
          break
        }
        toolMode = raw
        break
      }
      case "allowPayg": {
        const value = Option.getOrUndefined(Schema.decodeUnknownOption(Schema.Boolean)(raw))
        if (value === undefined) {
          warnings.push('"allowPayg" must be true or false, so it is ignored')
          break
        }
        // The billing switch (§5), read here so a repository cannot set it (§3.12).
        draft.allowPayg = value
        break
      }
      case "paidUsageWarning": {
        const value = Option.getOrUndefined(Schema.decodeUnknownOption(Schema.Boolean)(raw))
        if (value === undefined) {
          warnings.push('"paidUsageWarning" must be true or false, so it is ignored')
          break
        }
        // Read here alone, so a repository cannot silence a billing warning (§3.12).
        draft.paidUsageWarning = value
        break
      }
      case "idleTimeout": {
        const value = idleTimeoutSetting(raw)
        if (value === undefined) {
          warnings.push('"idleTimeout" must be a number of minutes or false, so it is ignored')
          break
        }
        draft.idleTimeout = value
        break
      }
      case "thinking": {
        const value = thinkingLevel(raw)
        if (value === undefined) {
          warnings.push('"thinking" must be a reasoning level name or null, so it is ignored')
          break
        }
        draft.thinking = value
        break
      }
      case "thinkingByModel": {
        const value = thinkingLevels(raw)
        if (value === undefined) {
          warnings.push('"thinkingByModel" must be an object of model ids to a level name or null, so it is ignored')
          break
        }
        draft.thinkingByModel = value
        break
      }
      case "env": {
        const value = envVars(raw)
        if (value === undefined) {
          warnings.push('"env" must be an object of variable names to string values, so it is ignored')
          break
        }
        draft.env = value
        break
      }
      case "timeouts": {
        const parsed = parseTimeouts(raw)
        draft.timeouts = parsed.values
        warnings.push(...parsed.warnings)
        break
      }
    }
  }
  return { settings: draft, warnings, ...(toolMode === undefined ? undefined : { toolMode }) }
}

/**
 * `idleTimeout`, decoded (ARCHITECTURE §3.1): a number of minutes, `0` or `false` for
 * never retire. A value that is none of those is no setting, and the caller says so in the
 * voice of the place it was written — the file's warning or the option's, never both, and
 * never a throw. The read is shared, so the two places judge a value the same way.
 */
function idleTimeoutSetting(raw: Schema.Json | undefined): number | false | undefined {
  if (raw === false) return false
  const minutes = Option.getOrUndefined(Schema.decodeUnknownOption(Schema.Finite)(raw))
  return minutes !== undefined && minutes >= 0 ? minutes : undefined
}

/**
 * One `thinking` value (ARCHITECTURE §3.2): a level name, or `null` for "publish no level",
 * which leaves Vibe's own current level in place. `undefined` is a value this build cannot
 * read, and the caller words the warning for the place it was written.
 */
function thinkingLevel(raw: Schema.Json | undefined): string | null | undefined {
  if (raw === null) return null
  const level = Option.getOrUndefined(Schema.decodeUnknownOption(Schema.String)(raw))
  return level !== undefined && level.length > 0 ? level : undefined
}

/**
 * The whole `thinkingByModel` map, or `undefined` when any part of it is unreadable: a map
 * half applied would set levels the operator never asked for, so one bad entry costs the
 * key and earns the file's warning like any other value that does not fit.
 */
function thinkingLevels(raw: Schema.Json | undefined): Readonly<Record<string, string | null>> | undefined {
  // JSON's `null` is "no value here", the same reading the options get.
  if (raw === null) return {}
  const file = Option.getOrUndefined(Schema.decodeUnknownOption(JSON_OBJECT)(raw))
  if (file === undefined) return undefined
  const levels: Record<string, string | null> = {}
  for (const [id, value] of Object.entries(file)) {
    const level = thinkingLevel(value)
    if (id.length === 0 || level === undefined) return undefined
    levels[id] = level
  }
  return levels
}

/**
 * The whole `env` map, or `undefined` when any part of it is unreadable: a map half applied
 * would start Vibe in a state nobody asked for, so one bad entry costs the key and earns the
 * file's warning like any other value that does not fit. A name or a value the operating
 * system cannot carry is refused here, because it would otherwise fail every spawn.
 */
function envVars(raw: Schema.Json | undefined): Readonly<Record<string, string>> | undefined {
  // JSON's `null` is "no value here", the same reading the options get.
  if (raw === null) return {}
  const file = Option.getOrUndefined(Schema.decodeUnknownOption(JSON_OBJECT)(raw))
  if (file === undefined) return undefined
  const vars: Record<string, string> = {}
  for (const [name, value] of Object.entries(file)) {
    const v = Option.getOrUndefined(Schema.decodeUnknownOption(Schema.String)(value))
    if (v === undefined || !/^[^=\0]+$/.test(name) || v.includes("\0")) return undefined
    vars[name] = v
  }
  return vars
}

/**
 * How long a session may sit idle before its child is retired, in milliseconds, or
 * `undefined` when the setting says never. An absent setting is the default five minutes;
 * `0` and `false` are the off switch, never a timeout that would fire at once.
 */
export function idleTimeoutMs(value: PluginSettings["idleTimeout"]): number | undefined {
  if (value === false || value === 0) return undefined
  return (value ?? DEFAULT_IDLE_TIMEOUT_MINUTES) * 60_000
}

/** `decideHostTools`'s refusal, in the file's own voice, or `undefined` when the list is usable. */
function hostToolsRefusal(tools: readonly string[]): string | undefined {
  try {
    decideHostTools(tools)
    return undefined
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return `"hostTools" is not usable: ${message.replace(/^vibe-agent: /, "")}`
  }
}

/** What a config that still asks for the removed mode is told, once (§3.12). */
const TOOL_MODE_REMOVED =
  'vibe-agent: toolMode "vibe" was removed in 0.6.0. Vibe now runs with OpenCode\'s tools. Limits set in Vibe\'s own ' +
  "config no longer apply, so check your OpenCode permission rules. Vibe's own skills and MCP servers are not used: " +
  'set up the ones you need in OpenCode. You can delete the "toolMode" setting.'

/** What such a config is told as well when it lists tools: that list only added to Vibe's own. */
const LIST_NARROWED =
  'Your "hostTools" list used to add to Vibe\'s own tools and is now the whole tool set: add the names you need, or delete it.'

/**
 * The `binary` a setting names, or `undefined` when it names none. A value that is not a
 * non-empty string is no path, and this is the one place that decides it, so the server's
 * refusal and the TUI's toast judge the same value the same way.
 */
export function binarySetting(value: PluginSettings["binary"]): string | undefined {
  const path = Option.getOrUndefined(Schema.decodeUnknownOption(Schema.String)(value))
  return path !== undefined && path.length > 0 ? path : undefined
}

/**
 * The file as it is on disk. A file that is not there is the defaults and says nothing:
 * every user without one is the ordinary case, not a broken setup. A file that is there and
 * cannot be read is one warning, because a permission problem must not read as "no
 * settings".
 */
export function readSettings(
  file: string,
  read: (path: string) => string = (path) => readFileSync(path, "utf8"),
): ParsedSettings {
  if (!existsSync(file)) return EMPTY
  try {
    return parseSettings(read(file))
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return { settings: {}, warnings: [reason], unreadable: true }
  }
}

/**
 * The one warning a file earns, worded for the failure it is: a file that could not be read at
 * all, or one that was read with entries left out. Both name the file first, because a settings
 * file with four typos is still one thing to fix.
 */
export function settingsWarning(path: string, file: ParsedSettings): string | undefined {
  if (file.warnings.length === 0) return undefined
  const detail = file.warnings.join("; ")
  if (file.unreadable === true) return `vibe-agent: ${path} could not be read: ${detail}`
  return `vibe-agent: ${path} is partly ignored: ${detail}`
}

/** The plugin options that also work from the file, and the file wins over each of them. */
export interface ResolveInput {
  /** The options OpenCode hands the plugin, as `opencode.json` declared them. */
  readonly pluginOptions: PluginOptions
  readonly file: ParsedSettings
  /** The file's path, as the warning a refused option raises has to name it. */
  readonly path: string
}

export interface ResolvedOptions {
  readonly settings: PluginSettings
  readonly warnings: readonly string[]
}

/**
 * What this activation runs on: the file first, the plugin options for whatever it is
 * silent about, and the two file-only settings never from the options.
 */
export function resolveOptions(input: ResolveInput): ResolvedOptions {
  const draft: Draft = { ...input.file.settings }
  const warnings: string[] = []
  const options = input.pluginOptions
  // Absent (`undefined`) or JSON's `null` is "not set", the same reading `optionFailure`
  // gives them; the file's own value is never replaced.
  if (draft.binary === undefined && options.binary !== undefined) draft.binary = options.binary
  if (draft.args === undefined && options.args !== undefined) draft.args = options.args
  if (draft.prestart === undefined && options.prestart !== undefined) draft.prestart = options.prestart
  if (draft.hostTools === undefined && options.hostTools !== undefined) draft.hostTools = options.hostTools
  if (draft.bridgeBinary === undefined && options.bridgeBinary !== undefined) draft.bridgeBinary = options.bridgeBinary
  // An option that is no setting earns its own warning instead of a silent default: an
  // operator who typed a duration this build cannot read would otherwise get the default and
  // never learn the bound they set is not in force. The file's value is never replaced
  // (§3.12).
  if (draft.idleTimeout === undefined && options.idleTimeout !== undefined && options.idleTimeout !== null) {
    const value = idleTimeoutSetting(options.idleTimeout)
    if (value === undefined) {
      warnings.push(
        'vibe-agent: the plugin option "idleTimeout" must be a number of minutes or false, so it is ignored',
      )
    } else draft.idleTimeout = value
  }
  // `toolMode` is read only to say what became of it (§4.6). `null` and `undefined` are both
  // "not set", the reading `optionFailure` gives them.
  const toolMode = options.toolMode
  if (toolMode != null && toolMode !== "opencode" && toolMode !== "vibe") {
    warnings.push('vibe-agent: the plugin option "toolMode" must be "opencode", so it is ignored')
  }
  // A list this build cannot use is one warning and an absent key, never a throw at activation.
  if (draft.hostTools !== undefined && draft.hostTools !== null) {
    const refusal = hostToolsRefusal(draft.hostTools)
    if (refusal !== undefined) {
      warnings.push(`vibe-agent: ${refusal}`)
      draft.hostTools = undefined
    }
  }
  if (input.file.toolMode === "vibe" || toolMode === "vibe") {
    const listed = (draft.hostTools ?? []).length > 0
    warnings.push(listed ? `${TOOL_MODE_REMOVED} ${LIST_NARROWED}` : TOOL_MODE_REMOVED)
  }
  // Not `?? null`: a null option is the operator's "no value", not a setting to refuse.
  for (const key of FILE_ONLY) {
    const value = options[key]
    if (value === undefined || value === null) continue
    warnings.push(ignoredOption(key, input.path))
  }
  return { settings: draft, warnings }
}

/**
 * The settings a repository can never set. `containment` (§3.5) and `allowPayg` (§5) relax a
 * guarantee or spend money, and `env` could point Vibe at another configuration or endpoint;
 * `thinking` (§3.2) and `timeouts` are here for a smaller reason — a project's pick would
 * silently overrule the user's own in every session opened inside it.
 */
const FILE_ONLY = ["containment", "allowPayg", "paidUsageWarning", "thinking", "thinkingByModel", "env", "timeouts"] as const

/** The one sentence a file-only option in `opencode.json` earns. */
function ignoredOption(key: string, path: string): string {
  return `vibe-agent: the plugin option ${JSON.stringify(key)} is ignored: it is read only from ${path}`
}
