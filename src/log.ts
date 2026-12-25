// The one file this plugin writes its own lines to (ARCHITECTURE §3.11).
//
// `console.error` from a plugin is the server process's stderr, and OpenCode does not
// record it: it spawns the server with stderr ignored or with a short in-memory ring, so
// `grep '[vibe-agent]' <log>` in the host's own directory finds nothing. A line a user is
// asked to paste into a report therefore has to be written where a report is read from —
// the host's log directory, beside the files it rotates.
//
// One file, never one per process: an activation appends to `opencode-vibe-agent.log` and
// at 1 MiB the file is renamed over `opencode-vibe-agent.log.1` and started again, so neither
// file holds more than the cap and the line that made it exceed. The backup a rotation
// replaces is the one copy that goes: nothing else is ever deleted, because a deletion can
// only be decided by a process that is still running.
//
// The line is written after the stderr one and may never throw into the caller: a directory
// that cannot be written disables the file for the rest of the process, after one stderr
// note, and the plugin keeps serving (§2.4). Two OpenCode processes appending is the normal
// case and needs no lock; a rotation they race on is tolerated, never repaired. Even then the
// bound is a bound: a file at twice the cap that a refused rotation cannot free takes no more
// lines, one `log.rotation_blocked` note says so once per process, and the appends come back
// on their own when a rotation works again.

import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { sanitize } from "./redact.ts"

/** The file every line goes to, inside OpenCode's log directory. */
export const LOG_FILE = "opencode-vibe-agent.log"

/** Where a file that outgrew `LOG_LIMIT` goes: one backup, replaced by the next rotation. */
export const LOG_BACKUP = "opencode-vibe-agent.log.1"

/** How large the live file may grow before it becomes the backup. */
export const LOG_LIMIT = 1024 * 1024

/**
 * How large the live file may get, whatever the platform does with the rotation.
 *
 * Twice `LOG_LIMIT`. A peer that holds the file open on Windows refuses every rename this
 * process makes for as long as it is held, so a cap a refused rotation is allowed to pass is
 * not a cap: the file grows for as long as the peer lives. A line that finds the file here is
 * stderr only, which leaves the file at this size plus the one line that carried it over, and
 * the appends return when a rotation works (ARCHITECTURE §3.11).
 */
export const LOG_CEILING = 2 * LOG_LIMIT

/** How many debug notes one activation writes before the rest are counted instead. */
export const DEBUG_LINES = 200

/** How much of one debug note's payload is kept. */
export const DEBUG_TEXT = 400

/** What separates the file's lines, and so cannot survive inside one of them. */
const NEWLINE = /\r\n|[\r\n]/g

/**
 * OpenCode's global data directory, resolved the way the host resolves it.
 *
 * OpenCode roots its global directories on XDG on every platform — `XDG_DATA_HOME` when it
 * names one, else `~/.local/share`, then `opencode` (`packages/util/src/global.ts`, and
 * `global-roots` beside it), so a Windows user gets `%USERPROFILE%\.local\share\opencode`
 * and never `%LOCALAPPDATA%`. Its own log directory is `log` inside this one
 * (`packages/util/src/observability/logging.ts`), which is where these lines have to sit to
 * be found next to the file a support report already names.
 *
 * An empty `XDG_DATA_HOME` is not a directory: it is the variable set to nothing, which the
 * host's own `??` chain reads as absent only because the value it holds is empty.
 */
function dataDirectory(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const xdg = env.XDG_DATA_HOME
  const base = xdg !== undefined && xdg.length > 0 ? xdg : join(home, ".local", "share")
  return join(base, "opencode")
}

/** Where this plugin's file goes: the directory the host keeps its own logs in. */
export function logDirectory(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  return join(dataDirectory(env, home), "log")
}

/** What a `LogFile` is built from; every field has a default and a test overrides them. */
export interface LogFileOptions {
  /** The directory to append in; OpenCode's log directory unless a test says otherwise. */
  readonly directory?: string
  /** The stderr half of a line, so a test can read it instead of the process's console. */
  readonly write?: (line: string) => void
  /** The clock a line is stamped from. */
  readonly now?: () => number
  /** The process a line is stamped with. */
  readonly pid?: number
  /**
   * The rename a rotation makes; the real one is `renameSync`.
   *
   * Injectable for the failure the platform raises and a test cannot reproduce: a file
   * another process holds open on Windows refuses the rename, and nothing in this process
   * can hold it the same way. `src/catalog.ts` takes its discard the same way.
   */
  readonly rename?: (from: string, to: string) => void
}

/**
 * Every line this plugin writes, in two readings (ARCHITECTURE §3.11).
 *
 * `line` is what a notice already was — the `[vibe-agent]` line on stderr — plus the same
 * line in the file with the instant and the pid that wrote it. `debug` is the lifecycle
 * note `VIBE_AGENT_DEBUG` turns on, bounded twice: each payload is `sanitize`d to
 * `DEBUG_TEXT` characters so a note cannot carry a prompt or a credential through, and one
 * activation writes at most `DEBUG_LINES` of them, then one `debug.suppressed` line at
 * dispose saying how many it dropped.
 */
export class LogFile {
  readonly #directory: string
  readonly #write: (line: string) => void
  readonly #now: () => number
  readonly #pid: number
  readonly #rename: (from: string, to: string) => void
  #directoryMade = false
  #blockedNoted = false
  #disabled = false
  #debugLines = 0
  #suppressed = 0
  #disposed = false

  constructor(options: LogFileOptions = {}) {
    this.#directory = options.directory ?? logDirectory()
    this.#write = options.write ?? ((line) => console.error(line))
    this.#now = options.now ?? (() => Date.now())
    this.#pid = options.pid ?? process.pid
    this.#rename = options.rename ?? renameSync
  }

  /**
   * One line: stderr, then the file.
   *
   * The order is the guarantee. stderr is the reading that always existed and is written
   * first, so a file that cannot be opened costs nothing that a user could have seen
   * before; the file is the reading that survives a host which recorded nothing.
   *
   * The file is written one line per call, because every file line carries the instant and
   * the pid that wrote it (§3.11) and a report greps it line by line. A notice that carries a
   * child's stderr tail has newlines in it — `sanitize` keeps those, they are what a trace is
   * made of — so they are escaped on the way into the file and left alone on stderr.
   */
  line(text: string): void {
    this.#write(text)
    this.#append(text.replaceAll(NEWLINE, "\\n"))
  }

  /**
   * One lifecycle note, when `VIBE_AGENT_DEBUG` is set.
   *
   * The payload is bounded the way every other boundary here bounds what it prints (§5):
   * `sanitize(JSON.stringify(data), 400)` marks a key-shaped token, strips control
   * sequences and caps the text, so a note that was handed a whole tool result cannot write
   * it through. Notes past the cap are counted, not written — one long session would
   * otherwise fill the file with the same event.
   */
  debug(event: string, data?: Record<string, unknown>): void {
    if (this.#disposed) return
    if (this.#debugLines >= DEBUG_LINES) {
      this.#suppressed += 1
      return
    }
    this.#debugLines += 1
    // The payload crosses the boundary every printed value crosses (§5): a key-shaped token is
    // marked, control sequences are stripped and the text is capped, so a note that was handed
    // a whole tool result cannot write it through here.
    let payload: string
    try {
      payload = sanitize(JSON.stringify(data ?? {}), DEBUG_TEXT)
    } catch {
      payload = "[unprintable data]"
    }
    this.line(`[vibe-agent] ${event} ${payload}`)
  }

  /**
   * The last line a bounded stream owes: how many notes it dropped.
   *
   * Called once, from the activation's own finalizer, after every note the teardown itself
   * raises has been counted. Nothing is written when nothing was dropped, and a second call
   * writes nothing: one activation has one count.
   */
  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    if (this.#suppressed === 0) return
    this.line(`[vibe-agent] debug.suppressed ${this.#suppressed}`)
  }

  #append(text: string): void {
    if (this.#disabled) return
    const path = join(this.#directory, LOG_FILE)
    const record = `${new Date(this.#now()).toISOString()} [${this.#pid}] ${text}\n`
    // Two attempts, for one reason: a host that cleaned its log directory out from under this
    // process. Every other failure is a write that cannot be made, and costs the file once.
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        this.#makeDirectory()
        this.#writeLine(path, record)
        return
      } catch (error) {
        // SAFETY: `mkdirSync` and `appendFileSync` report their own failures as errno
        // exceptions, so `code` is there.
        if (attempt === 2 || (error as NodeJS.ErrnoException).code !== "ENOENT") {
          // Gives up the file for this process, and says so once. The note goes to stderr and
          // nowhere else, which is the only place left: whatever made this fail is not
          // something to write into the file that failed. Every line after this one is still
          // stderr, so the plugin loses only the copy a report would have been read from.
          this.#disabled = true
          try {
            this.#write(`[vibe-agent] log.disabled ${sanitize(error, 200)}`)
          } catch {
            // A cost paid once: there is nowhere left to say it.
          }
          return
        }
        // A directory that is not there is the one failure a second attempt can fix, and it
        // fixes it by being made again from scratch.
        this.#directoryMade = false
      }
    }
  }

  /**
   * One line into the file, rotated first when the file is past the cap.
   *
   * The rotation is the only step that can lose the line, and it loses it only where the file
   * has already reached `LOG_CEILING`: below it the file may keep growing toward the ceiling,
   * because the lines a report is read from are worth the difference, and at it a refused
   * rotation means this line would be exactly the growth the bound exists to stop.
   *
   * Nothing is cached about that decision, only the note: the next line measures the file
   * again, so the appends come back as soon as a rotation works — this process's or another
   * one's — with no state to clear and no second line on stderr.
   */
  #writeLine(path: string, record: string): void {
    const before = size(path)
    if (before > LOG_LIMIT && !this.#rotate(path) && before >= LOG_CEILING) {
      if (!this.#blockedNoted) {
        this.#blockedNoted = true
        try {
          this.#write(`[vibe-agent] log.rotation_blocked ${path} ${before} bytes`)
        } catch {
          // A cost paid once: there is nowhere left to say it.
        }
      }
      return
    }
    appendFileSync(path, record, "utf8")
  }

  /**
   * The host's log directory, made once per process.
   *
   * A `mkdir` on every line was a syscall per line for a directory that is there after the
   * first one, on the path every notice and every debug note takes. The flag is cleared by a
   * write that finds the directory gone, which is the one case where making it again is what
   * the line needs.
   */
  #makeDirectory(): void {
    if (this.#directoryMade) return
    mkdirSync(this.#directory, { recursive: true })
    this.#directoryMade = true
  }

  /**
   * Frees the live file by renaming it over the backup.
   *
   * Two races are the normal case, because every OpenCode process appends here: another
   * process rotated between this process's `stat` and its rename (`ENOENT`), or a peer holds
   * the file open on Windows (`EBUSY`, `EPERM`). The first leaves nothing to free, so it
   * answers true; the second answers false and leaves the caller to decide what the line
   * costs, because a rotation that was lost must never cost the turn.
   */
  #rotate(path: string): boolean {
    try {
      this.#rename(path, join(dirname(path), LOG_BACKUP))
      return true
    } catch (error) {
      // SAFETY: `renameSync` reports its own failures as errno exceptions, so `code` is there.
      const code = (error as NodeJS.ErrnoException).code
      if (code === "ENOENT") return true
      if (code === "EBUSY" || code === "EPERM") return false
      throw error
    }
  }
}

/** The file's size now, or zero when it is not there yet. */
function size(path: string): number {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}
