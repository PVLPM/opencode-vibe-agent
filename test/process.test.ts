// Child ownership (ARCHITECTURE §3.1, §3.5).
//
// The Windows path is proven with real Bun fixture processes: a Job Object is
// created and verified before the caller can write to stdin, a refused
// containment kills the child instead of running it, and teardown empties the
// whole tree — including a grandchild whose parent is the fixture.

import { describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  ContainmentError,
  observeGroupExit,
  running,
  spawn,
  stop,
  stopAll,
  type SpawnInput,
} from "../src/runtime/process.ts"
import { exitingChild } from "./lib/exiting.ts"

const HANG = join(import.meta.dir, "fake", "hang.ts")
const IDLE = join(import.meta.dir, "fake", "idle.ts")
const TREE = join(import.meta.dir, "fake", "tree.ts")
const WINDOWS = process.platform === "win32"

function dir(): string {
  return mkdtempSync(join(tmpdir(), "vibe-process-"))
}

function input(args: string[]): SpawnInput {
  return {
    binary: process.execPath,
    args,
    cwd: dir(),
    env: {
      PATH: process.env.PATH ?? "",
      SYSTEMROOT: process.env.SYSTEMROOT ?? "",
      // Each child the suite starts inherits the run root, so nothing can write to the
      // machine's own temp directory by accident; an unset name is left out of the child.
      TMPDIR: process.env.TMPDIR,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
    },
  }
}

function read(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, "utf8").trim() : undefined
}

async function waitFor<T>(probe: () => T | undefined, timeoutMs = 10_000): Promise<T> {
  const start = Date.now()
  for (;;) {
    const value = probe()
    if (value !== undefined) return value
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out")
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as { code?: string }).code === "EPERM"
  }
}

// The refusal a host without a Job Object reads, verbatim: this sentence is where
// the operator learns that `containment: "taskkill"` exists, and what it costs.
const REFUSAL =
  "vibe-agent: this build cannot contain a Vibe child in a Windows Job Object (Bun FFI, CreateJobObjectW or " +
  "AssignProcessToJobObject failed, or a parent job refuses nesting), so the provider refuses to run. " +
  '`containment: "taskkill"` is the opt-in that starts the child without a job, and it gives up kill-on-close: ' +
  "teardown then kills the tree by pid with taskkill /T /F, and a host that crashes leaves the child and its " +
  "descendants running."

// The refusal only exists on Windows: on POSIX the process group is the owner and
// a child is always containable, so these three cases cannot be reached there.
describe.skipIf(!WINDOWS)("fail closed", () => {
  test("no containment path refuses the run and kills the child", async () => {
    const pidFile = join(dir(), "pid")
    const error = await (async () => {
      try {
        spawn(input([HANG, pidFile]), { contain: null })
        return undefined
      } catch (cause) {
        return cause
      }
    })()
    expect(error).toBeInstanceOf(ContainmentError)
    expect((error as Error).message).toBe(REFUSAL)
    expect(running()).toBe(0)
    // The child was started and then killed before it could run: a fixture that
    // writes its pid immediately never gets to write it.
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    expect(read(pidFile)).toBeUndefined()
  })

  test("a containment factory that returns nothing is the same refusal", () => {
    expect(() => spawn(input([HANG, join(dir(), "pid")]), { contain: () => undefined })).toThrow(ContainmentError)
    expect(running()).toBe(0)
  })

  test("a factory that throws is wrapped, and the child is not owned", () => {
    const thrown = new Error("no ffi")
    let error: unknown
    try {
      spawn(input([HANG, join(dir(), "pid")]), {
        contain: () => {
          throw thrown
        },
      })
    } catch (cause) {
      error = cause
    }
    expect(error).toBeInstanceOf(ContainmentError)
    expect((error as Error).cause).toBe(thrown)
    expect(running()).toBe(0)
  })
})

// §2.4: a spawn that cannot start is a soft failure the caller awaits, never an
// uncaught exception. A missing executable with an existing cwd is the case a cwd
// pre-check cannot mask: libuv reports it asynchronously, as the child's own error.
test("a child that cannot start rejects its start and leaves nothing running", async () => {
  const escaped: unknown[] = []
  const listener = (error: Error) => escaped.push(error)
  process.on("uncaughtException", listener)
  try {
    const spawned = spawn(
      { ...input([]), binary: join(dir(), "missing.exe") },
      // The Windows path contains a child that started; this one never does, so the
      // seam keeps the case about the spawn failure instead of the machine's jobs.
      { contain: () => ({ active: () => 0, terminate: () => {}, close: () => {} }) },
    )
    // The rejection is the observable condition: it settles on the same child
    // `error` event that would otherwise have escaped as an uncaught exception.
    await expect(spawned.started).rejects.toThrow(/ENOENT|Executable not found/)
    expect(escaped).toHaveLength(0)
    expect(running()).toBe(0)
  } finally {
    process.off("uncaughtException", listener)
  }
})

describe.skipIf(!WINDOWS)("the Windows job object", () => {
  test("the child is contained and a stop empties its tree", async () => {
    const pidFile = join(dir(), "pid")
    const spawned = spawn(input([HANG, pidFile]))
    expect(spawned.job).toBeDefined()
    expect(running()).toBe(1)
    const pid = Number(await waitFor(() => read(pidFile)))
    const teardown = await stop(spawned.child, 50)
    expect(teardown.confirmed).toBe(true)
    expect(running()).toBe(0)
    expect(alive(pid)).toBe(false)
  })

  test("a grandchild is in the job and dies with it", async () => {
    const root = dir()
    const pidFile = join(root, "pid")
    const grandchildFile = join(root, "grandchild")
    const spawned = spawn(input([TREE, pidFile, grandchildFile]))
    const pid = Number(await waitFor(() => read(pidFile)))
    const grandchild = Number(await waitFor(() => read(grandchildFile)))
    expect(alive(grandchild)).toBe(true)
    const teardown = await stop(spawned.child, 50)
    expect(teardown.confirmed).toBe(true)
    await waitFor(() => (!alive(grandchild) && !alive(pid) ? true : undefined))
  })

  test("a second stop is a no-op", async () => {
    const spawned = spawn(input([HANG, join(dir(), "pid")]))
    expect((await stop(spawned.child, 50)).confirmed).toBe(true)
    expect(await stop(spawned.child, 50)).toEqual({ confirmed: true, note: "already stopped" })
  })

  test("stopAll joins every owned child", async () => {
    spawn(input([HANG, join(dir(), "a")]))
    spawn(input([HANG, join(dir(), "b")]))
    expect(running()).toBe(2)
    const results = await stopAll()
    expect(results.size).toBe(2)
    expect([...results.values()].every((result) => result.confirmed)).toBe(true)
    expect(running()).toBe(0)
  })

  test("a child that ignores stdin is still killed within the budget", async () => {
    const spawned = spawn(input([HANG, join(dir(), "pid")]))
    const started = Date.now()
    const teardown = await stop(spawned.child, 50)
    expect(teardown.confirmed).toBe(true)
    expect(Date.now() - started).toBeLessThan(5_000)
  })
})

// The POSIX group teardown, driven the way the Windows one is: a child-shaped object and a signal
// this test chooses, so no process group and no registry are involved. The delay is the point —
// it separates the observation floor from a budget larger than it.
//
// What it proves: the group was signalled and its exit is on the way, so a budget that is nearly
// spent must not give up before the delivery arrives, and a larger budget must still win over the
// floor. It does not prove that `posix` hands over its own `Budget`; that is the one call site, and
// it passes the same object the stdin grace already spent.
describe("the POSIX group wait", () => {
  // A fresh child per case, because an observed exit is terminal.
  const spend = (left: number, delayMs: number) => {
    const child = exitingChild()
    return observeGroupExit(child, { left }, 4242, () => {
      setTimeout(() => child.end(0), delayMs)
    })
  }

  test("an exit on its way is observed even from a spent budget", async () => {
    // 120 ms is past the floor's own delivery, so a bare `budget.left` of 0 gives up first and
    // reports the group unconfirmed — which is what this case exists to prevent.
    expect(await spend(0, 120)).toEqual({ confirmed: true, note: "the process group was signalled" })
  })

  test("a budget larger than the floor keeps its own window", async () => {
    expect(await spend(1_000, 400)).toEqual({ confirmed: true, note: "the process group was signalled" })
  })

  test("an exit that never arrives is unconfirmed, and bounded", async () => {
    expect(await spend(0, 400)).toEqual({
      confirmed: false,
      note: "the process group 4242 did not report its exit",
    })
  })

  test("a group that is already empty is the caller's to confirm", async () => {
    // `process.kill(-pid)` throws when the group is gone, so the seam answers nothing and
    // leaves the registry to `posix`: a plain object passed here can never disturb it.
    expect(
      await observeGroupExit(exitingChild(), { left: 1_000 }, 4242, () => {
        throw new Error("ESRCH")
      }),
    ).toBeUndefined()
  })

  test("a child that already exited needs no wait at all", async () => {
    // The group is signalled even when the root is gone, and an exit already recorded is
    // observed immediately: nothing here waits on an event that will never be emitted again.
    const child = exitingChild()
    child.end(0)
    expect(await observeGroupExit(child, { left: 0 }, 4242, () => {})).toEqual({
      confirmed: true,
      note: "the process group was signalled",
    })
  })
})

describe.skipIf(!WINDOWS)("the taskkill containment option", () => {
  test("opting in skips the job factory and confirms an observed exit", async () => {
    const pidFile = join(dir(), "pid")
    const spawned = spawn(
      { ...input([HANG, pidFile]), containment: "taskkill" },
      {
        contain: () => undefined,
        taskkill: (pid) => {
          process.kill(pid, "SIGKILL")
        },
      },
    )
    expect(spawned.job).toBeUndefined()
    expect(running()).toBe(1)
    const pid = Number(await waitFor(() => read(pidFile)))
    const teardown = await stop(spawned.child, 500)
    expect(teardown.confirmed).toBe(true)
    expect(running()).toBe(0)
    expect(alive(pid)).toBe(false)
  })

  test("a stop reports unconfirmed when the exit is not observed", async () => {
    const spawned = spawn(
      { ...input([HANG, join(dir(), "pid")]), containment: "taskkill" },
      {
        contain: () => undefined,
        // A short nominal budget keeps this case fast. It is not a ceiling: the
        // unobserved-exit wait may add up to two EXIT_OBSERVATION_MS windows on top.
        teardownMs: 200,
        taskkill: () => {},
      },
    )
    const teardown = await stop(spawned.child, 50)
    expect(teardown.confirmed).toBe(false)
    expect(teardown.note).toContain("exit was not observed")
    // The registration is kept, so a later stop may retry instead of trusting the failure.
    expect(running()).toBe(1)
    // End the child outside the teardown's short test budget, then let the retry read the
    // observed exit: only an exit this call can see ever counts as confirmed.
    spawned.child.kill("SIGKILL")
    await waitFor(() => (spawned.child.exitCode !== null || spawned.child.signalCode !== null ? true : undefined))
    expect((await stop(spawned.child, 0)).confirmed).toBe(true)
    expect(running()).toBe(0)
  })

  // The budget a teardown starts with has to reach the exit wait. The stdin grace comes
  // off that same budget first, so a small grace leaves most of it for the exit wait. An
  // exit at 400 ms is past the 250 ms floor and inside the 1 s budget, so only a teardown
  // that carried its own remaining budget through can confirm it: a fresh or empty budget
  // here reports the child unconfirmed and leaves it registered.
  test("a teardown waits its own remaining budget, not just the floor", async () => {
    const pidFile = join(dir(), "pid")
    const spawned = spawn(
      { ...input([HANG, pidFile]), containment: "taskkill" },
      {
        contain: () => undefined,
        teardownMs: 1_000,
        // The job-less kill: end the child after 400 ms, which is later than the floor
        // and earlier than the remaining budget. This is what a slow real taskkill does.
        taskkill: (pid) => {
          setTimeout(() => {
            try {
              process.kill(pid, "SIGKILL")
            } catch {
              // Already gone.
            }
          }, 400)
        },
      },
    )
    const pid = Number(await waitFor(() => read(pidFile)))
    try {
      const teardown = await stop(spawned.child, 50)
      expect(teardown.confirmed).toBe(true)
      expect(teardown.note).toContain("taskkill ended the child")
      expect(running()).toBe(0)
      expect(alive(pid)).toBe(false)
    } finally {
      // A failed assertion above must not leave the child behind. The registration is a
      // separate matter: only a further `stop` clears it, so `running()` alone would
      // never settle here and a timeout would mask the real assertion.
      spawned.child.kill("SIGKILL")
      await waitFor(() => (spawned.child.exitCode !== null || spawned.child.signalCode !== null ? true : undefined))
      await stop(spawned.child, 0)
    }
  })
})

describe.skipIf(WINDOWS)("the POSIX process group", () => {
  test("the group is signalled, even after the root exits", async () => {
    const root = dir()
    const pidFile = join(root, "pid")
    const grandchildFile = join(root, "grandchild")
    const spawned = spawn(input([TREE, pidFile, grandchildFile]))
    const grandchild = Number(await waitFor(() => read(grandchildFile)))
    expect(alive(grandchild)).toBe(true)
    const teardown = await stop(spawned.child, 50)
    expect(teardown.confirmed).toBe(true)
    // `confirmed` means the group was signalled, not that the kernel has finished with
    // it: a killed member stays visible until it is reaped, and the parent it was
    // reparented to decides when that happens. Sampling the instant after the kill reads
    // that timing, not the contention, so the check waits for the pid to disappear
    // within a bound instead — and still fails if the group was never signalled.
    expect(await waitFor(() => (alive(grandchild) ? undefined : true))).toBe(true)
  })

  test(`containment: "taskkill" does not change POSIX spawning`, async () => {
    const spawned = spawn(
      { ...input([HANG, join(dir(), "pid")]), containment: "taskkill" },
      {
        contain: () => {
          throw new Error("the Windows containment factory must not run on POSIX")
        },
      },
    )
    expect(spawned.job).toBeUndefined()
    expect((await stop(spawned.child, 50)).confirmed).toBe(true)
    expect(running()).toBe(0)
  })
})

describe.skipIf(!WINDOWS)("one teardown per child", () => {
  test("concurrent stops join the same teardown", async () => {
    const spawned = spawn(input([HANG, join(dir(), "pid")]))
    const [first, second] = await Promise.all([stop(spawned.child, 50), stop(spawned.child, 50)])
    expect(first.confirmed).toBe(true)
    // Joined, not raced: both callers see the one result.
    expect(second).toBe(first)
    expect(running()).toBe(0)
  })

  test("a confirmed teardown closes the job handle", async () => {
    let closed = 0
    let active = 1
    const job = {
      active: () => active,
      terminate: () => {
        active = 0
      },
      close: () => {
        closed += 1
      },
    }
    const spawned = spawn(input([IDLE, join(dir(), "pid")]), { contain: () => job })
    const teardown = await stop(spawned.child, 500)
    expect(teardown.confirmed).toBe(true)
    // Kill-on-close has nothing left to do once the job is empty, so the handle is
    // released instead of being kept for the life of the host.
    expect(closed).toBe(1)
    expect(running()).toBe(0)
  })

  test("a teardown that cannot be proven keeps the handle for kill-on-close", async () => {
    let closed = 0
    let state: number | undefined = undefined
    const job = {
      active: () => state,
      terminate: () => {},
      close: () => {
        closed += 1
      },
    }
    const spawned = spawn(input([IDLE, join(dir(), "pid")]), { contain: () => job })
    // The child ends on stdin EOF; what cannot be proven is its tree.
    const teardown = await stop(spawned.child, 500)
    expect(teardown.confirmed).toBe(false)
    expect(teardown.note).toContain("query failed")
    expect(closed).toBe(0)
    expect(running()).toBe(1)
    // An unconfirmed teardown may be retried: the tree is now reported empty.
    state = 0
    expect((await stop(spawned.child, 500)).confirmed).toBe(true)
    expect(closed).toBe(1)
    expect(running()).toBe(0)
  })
})
