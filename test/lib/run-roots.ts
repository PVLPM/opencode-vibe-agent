// Where one `bun test` run keeps its temp root, and the socket path it may hand a unix
// server.
//
// The preload (`./temp-root.ts`) owns the state; these are its pure rules, so the sweep
// and the name arithmetic can be pinned without starting a second `bun test`.
//
// The names are short for a reason. A unix socket path is limited by `sun_path`: 104
// bytes including its NUL terminator on macOS, the smallest platform this suite runs on,
// so a path must stay at or below `SOCKET_LIMIT`. A socket inside the run root inherits
// the root's whole path, and before these names a 5-digit pid put the bridge test's
// socket at 108 bytes on Linux and 152 on macOS. `test/temp-root.test.ts` pins both the
// bound and that earlier failure.

import { randomBytes } from "node:crypto"
import { lstatSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"

/** The one parent a run's root lives under. */
export const RUN_ROOT_PARENT = "ova-tests"

/** A root whose name carries no pid is swept only once it is this old. */
export const RUN_ROOT_TTL_MS = 30 * 60 * 1000

/** At most this many abandoned roots are swept at one start. */
const RUN_ROOT_SWEEP_LIMIT = 20

/** `sun_path` is 104 bytes including its NUL, so a socket path must not exceed 103. */
export const SOCKET_LIMIT = 103

/** How many characters of a random id the bridge test's socket name carries. */
export const SOCKET_ID_LENGTH = 8

/** The longest temp directory the bound is computed for: macOS's own, 48 characters. */
export const LONGEST_TEMP = `/var/folders/2b/${"x".repeat(30)}/T`

/**
 * The name one run root has: its pid in decimal, so the sweep can ask whether the run
 * that owns it is still alive, then four random characters that keep two runs apart when
 * a pid is reused.
 */
export function runRootName(pid: number, suffix = "0000"): string {
  return `${pid}-${suffix}`
}

/** Four hex characters are enough for a name that only has to differ from a stale one. */
export function runRootSuffix(): string {
  return randomBytes(2).toString("hex")
}

/** The bridge test's unix socket: short, because it sits under the run root. */
export function bridgeSocketPath(temp: string, id: string): string {
  return join(temp, `ova-b-${id}.sock`)
}

/** A process that still exists is a run that may still need its root. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as { code?: string }).code === "EPERM"
  }
}

export interface Swept {
  readonly removed: ReadonlyArray<string>
  readonly note?: string
}

/**
 * Removes the roots an earlier run left behind.
 *
 * A root named after a live pid belongs to a run that is going right now and is never a
 * candidate — that is what makes concurrent runs safe. A name that carries no pid can
 * only be judged by age, and is kept while it is recent for the same reason. Only a plain
 * directory is considered: a link planted in the parent is skipped, not removed.
 */
export function sweepRunRoots(parent: string, discard: (path: string) => void = oneAttempt): Swept {
  let names: string[]
  try {
    names = readdirSync(parent)
  } catch {
    return { removed: [] }
  }
  const horizon = Date.now() - RUN_ROOT_TTL_MS
  const removed: string[] = []
  let note: string | undefined
  for (const name of names) {
    if (removed.length >= RUN_ROOT_SWEEP_LIMIT) break
    const path = join(parent, name)
    let stale: boolean
    try {
      const entry = lstatSync(path)
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue
      const pid = Number(/^(\d+)-/.exec(name)?.[1])
      stale = Number.isInteger(pid) ? !alive(pid) : entry.mtimeMs < horizon
    } catch {
      continue
    }
    if (!stale) continue
    try {
      discard(path)
      removed.push(name)
    } catch (error) {
      note ??= `${name} could not be removed (${error instanceof Error ? error.message : String(error)}).`
    }
  }
  return note === undefined ? { removed } : { removed, note }
}

/** The preload's own removal: one attempt, because a start must not wait on a lock. */
function oneAttempt(path: string): void {
  rmSync(path, { recursive: true, force: true })
}
