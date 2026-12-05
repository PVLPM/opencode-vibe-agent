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
import { ContainmentError, running, spawn, stop, stopAll, type SpawnInput } from "../src/runtime/process.ts"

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
      // machine's own temp directory by accident; `childEnv` drops an unset name.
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
        // A short budget keeps this case fast; absent it is the production teardown bound.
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
