// Child process ownership (ARCHITECTURE §3.1, §3.5).
//
// One launcher, used by turns and by discovery alike: args array, no shell,
// `windowsHide`, and containment established *before* the caller can write a
// byte to stdin. The registry lives on `globalThis` so a hot re-import cannot
// lose ownership of a running child.
//
//   Windows — the child is assigned to its own Job Object synchronously after
//             the spawn (`runtime/job.ts`). If Bun FFI is unavailable, the job
//             cannot be created, the assignment is refused by a parent job, or
//             the assignment cannot be verified, the launcher kills the child it
//             just started and throws: a containment that cannot be proven is a
//             refusal, never a fallback. Teardown is `TerminateJobObject`, then a
//             bounded wait for `ActiveProcesses == 0`, then the handle is closed.
//             `containment: "taskkill"` is the explicit opt-in to no job at all:
//             teardown runs `taskkill /PID <pid> /T /F` and reports the child gone
//             only when its own exit was observed (§3.5).
//   POSIX   — the child is spawned detached, so its pid is its process group id
//             and the whole group is signalled even after the root exited.
//
// The child environment is the user's own, minus `MISTRAL_API_KEY` (ARCHITECTURE §3.1):
// Vibe selects its credential itself, and §5 checks what it selected.

import { spawn as nodeSpawn, type ChildProcess } from "node:child_process"
import { contain, type Job } from "./job.ts"

export const SHUTDOWN_GRACE_MS = 2_000
/** One overall bound per child: the kill and its verification share it. */
export const TEARDOWN_BUDGET_MS = 10_000
/** Smallest useful poll interval while a teardown is verified. */
const POLL_MS = 25

interface Registration {
  /** Windows tree containment. Absent on POSIX, where the group is the owner. */
  readonly job?: Job
  /**
   * The job-less Windows teardown of a `containment: "taskkill"` child. A missing
   * `job` with this set is the opt-in; a registration with neither was not started
   * by this process and is never signalled.
   */
  readonly taskkill?: TaskkillRunner
  /** Test seam: a shorter wait for the job-less teardown; absent uses the budget. */
  readonly teardownMs?: number
  /**
   * The instance that started this child. Normal disposal stops the children of
   * its own owner only: a second `Sessions` object, or model discovery, must not
   * lose its tree to another instance's teardown. The registry itself stays
   * global so a hot re-import and the exit hook still see every child.
   */
  readonly owner?: symbol
  /** The one teardown of this child, joined by every caller (single-flight). */
  teardown?: Promise<Teardown>
}

const REGISTRY = Symbol.for("opencode.vibe-agent.children")
type Registry = Map<ChildProcess, Registration>
const registry: Registry = ((Object(globalThis) as Record<symbol, unknown>)[REGISTRY] ??= new Map()) as Registry
/** Children whose tree was already released; a repeated stop is a no-op. */
const settled: WeakSet<ChildProcess> = ((Object(globalThis) as Record<symbol, unknown>)[
  Symbol.for("opencode.vibe-agent.settled")
] ??= new WeakSet()) as WeakSet<ChildProcess>
let exitHook = false

/** The tree of a child could not be contained, so the child was never run. */
export class ContainmentError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = "ContainmentError"
  }
}

function installExitHook() {
  if (exitHook) return
  exitHook = true
  process.once("exit", () => {
    // Last resort, with no event loop left to await anything: closing a job
    // terminates its tree in the kernel, which needs no helper process.
    for (const [child, entry] of registry) {
      if (entry.job) {
        entry.job.close()
        continue
      }
      const pid = child.pid
      if (pid === undefined) continue
      // A negative pid names a POSIX process group. A job-less Windows child has no
      // kernel ownership to release and no event loop left to await `taskkill`, so it
      // is left to the host's exit — the documented cost of `containment: "taskkill"`.
      if (process.platform === "win32") continue
      try {
        process.kill(-pid, "SIGKILL")
      } catch {
        // Already gone.
      }
    }
  })
}

export interface SpawnInput {
  readonly binary: string
  readonly args?: readonly string[]
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
  /**
   * Windows containment (ARCHITECTURE §3.5). Absent and `"job"` are the same: the
   * child is assigned to a Job Object, and a child that cannot be contained is
   * never run. `"taskkill"` opts into a job-less spawn whose teardown runs
   * `taskkill /T /F`; it has no effect on POSIX.
   */
  readonly containment?: "job" | "taskkill"
  /** The instance taking ownership; `stopAll(owner)` stops only that owner's children. */
  readonly owner?: symbol
}

/** The job-less Windows teardown kill, injectable so a test can prove an unobserved exit. */
export type TaskkillRunner = (pid: number) => Promise<void> | void

/** The containment factory, injectable so a test can prove the refusal path. */
export interface SpawnSeam {
  /** `null` reports "no containment available"; absent uses the real one. */
  readonly contain?: ((pid: number | undefined) => Job | undefined) | null
  /**
   * The job-less teardown helper. Absent runs `taskkill /PID <pid> /T /F`; a runner
   * that does nothing leaves the child running, so the teardown stays unconfirmed.
   */
  readonly taskkill?: TaskkillRunner
  /** Test seam: the job-less teardown's total wait; absent uses `TEARDOWN_BUDGET_MS`. */
  readonly teardownMs?: number
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/**
 * Resolves `true` when `value` settles within `ms`, whichever way it settles; the
 * losing timer is cleared. The one bounded wait this package uses.
 */
export async function settles(value: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      value.then(
        () => true as const,
        () => true as const,
      ),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), Math.max(0, ms))
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * The child environment (ARCHITECTURE §3.1): the user's own, minus `MISTRAL_API_KEY`.
 * Vibe still selects the credential itself — it may load its own home `.env` —
 * and §5 checks what it selected, so this is a scrub, not a guarantee. Dropping
 * a name is not reading a secret: no value is ever inspected here.
 */
export function childEnv(base: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue
    if (key.toUpperCase() === "MISTRAL_API_KEY") continue
    env[key] = value
  }
  return env
}

export interface Spawned {
  readonly child: ChildProcess
  readonly job?: Job
}

/**
 * The real job-less teardown helper. `SystemRoot` is where Windows keeps its own
 * binaries; a host that does not set it falls back to `taskkill` on `PATH`. The
 * helper is a child process of ours, awaited through `settles`, so a slow or
 * missing taskkill never blocks the host's event loop.
 */
function runTaskkill(pid: number): Promise<void> {
  const root = process.env.SystemRoot
  const helper = root === undefined || root.length === 0 ? "taskkill" : `${root}\\System32\\taskkill.exe`
  let tool: ChildProcess
  try {
    tool = nodeSpawn(helper, ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      shell: false,
      windowsHide: true,
    })
  } catch {
    // A helper that cannot be started is a kill that did not happen; the caller
    // still waits for the child's own exit and reports what it observed.
    return Promise.resolve()
  }
  return new Promise<void>((resolve) => {
    tool.once("exit", () => resolve())
    tool.once("error", () => resolve())
  })
}

/**
 * Starts the child and takes ownership of its tree before returning. Throws
 * `ContainmentError` — after killing the child it just started — when ownership
 * cannot be established on Windows.
 */
export function spawn(input: SpawnInput, seam: SpawnSeam = {}): Spawned {
  const child = nodeSpawn(input.binary, [...(input.args ?? [])], {
    cwd: input.cwd,
    env: childEnv(input.env),
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
    windowsHide: true,
    // A process group makes the POSIX teardown kill the tree, not just the root.
    detached: process.platform !== "win32",
  })
  installExitHook()

  if (process.platform !== "win32") {
    registry.set(child, input.owner === undefined ? {} : { owner: input.owner })
    return { child }
  }

  // The documented opt-in (ARCHITECTURE §3.5): no job is created or assigned, and the
  // child is owned only by the taskkill teardown below. The default path is untouched.
  if (input.containment === "taskkill") {
    const taskkill = seam.taskkill ?? runTaskkill
    registry.set(child, { taskkill, owner: input.owner, teardownMs: seam.teardownMs })
    return { child, job: undefined }
  }

  const factory = seam.contain === null ? undefined : (seam.contain ?? contain)
  let job: Job | undefined
  try {
    job = factory?.(child.pid)
  } catch (error) {
    job = undefined
    killRoot(child)
    throw new ContainmentError("vibe-agent: the Windows Job Object could not be created or assigned", {
      cause: error,
    })
  }
  if (!job) {
    killRoot(child)
    throw new ContainmentError(
      "vibe-agent: this build cannot contain a Vibe child in a Windows Job Object " +
        "(Bun FFI, CreateJobObjectW or AssignProcessToJobObject failed, or a parent job refuses nesting), " +
        "so the provider refuses to run. " +
        '`containment: "taskkill"` is the opt-in that starts the child without a job, and it gives up ' +
        "kill-on-close: teardown then kills the tree by pid with taskkill /T /F, and a host that crashes " +
        "leaves the child and its descendants running.",
    )
  }
  registry.set(child, input.owner === undefined ? { job } : { job, owner: input.owner })
  return { child, job }
}

/** Best-effort root kill for a child whose containment was refused. */
function killRoot(child: ChildProcess) {
  try {
    child.kill("SIGKILL")
  } catch {
    // Already gone.
  }
  registry.delete(child)
  settled.add(child)
}

export interface Teardown {
  /**
   * What this teardown proved. The Job Object and POSIX paths prove the tree is empty; the
   * job-less `taskkill` path proves only the child's own exit, so a descendant the kill
   * missed is still loose while the teardown counts as confirmed.
   */
  readonly confirmed: boolean
  /** What could not be guaranteed, for the diagnostic path. */
  readonly note?: string
}

/** One teardown's time budget, shared by its kill and its verification. */
class Budget {
  private readonly until: number
  readonly total: number

  constructor(total = TEARDOWN_BUDGET_MS) {
    this.total = total
    this.until = Date.now() + total
  }
  get left(): number {
    return Math.max(0, this.until - Date.now())
  }
  get spent(): boolean {
    return this.left <= 0
  }
}

async function posix(child: ChildProcess, pid: number, budget: Budget): Promise<Teardown> {
  const exited = new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve()
    child.once("exit", () => resolve())
  })
  try {
    // The child was spawned detached, so its pid is its process group id; the
    // group is signalled even when the root itself already exited.
    process.kill(-pid, "SIGKILL")
  } catch {
    killRoot(child)
    return { confirmed: true, note: "the process group was already empty" }
  }
  if (!(await settles(exited, budget.left))) {
    return { confirmed: false, note: `the process group ${pid} did not report its exit` }
  }
  return { confirmed: true, note: "the process group was signalled" }
}

async function windows(child: ChildProcess, job: Job, budget: Budget): Promise<Teardown> {
  job.terminate()
  for (;;) {
    const active = job.active()
    if (active === undefined) {
      // The query failed, so emptiness cannot be proven: the handle stays open and
      // kill-on-close remains the guarantee for whatever is left.
      return { confirmed: false, note: "the job object query failed" }
    }
    if (active === 0) {
      // Confirmed gone: the handle can be released, which is also what keeps a
      // long-lived host from leaking one job per child.
      job.close()
      registry.delete(child)
      settled.add(child)
      return { confirmed: true, note: "the job object is empty" }
    }
    if (budget.spent) {
      // The handle stays open: kill-on-close is the last-resort guarantee, so a
      // teardown that could not be confirmed must not release the tree.
      return { confirmed: false, note: `${active} process(es) still in the job` }
    }
    await delay(Math.min(POLL_MS, budget.left))
  }
}

/**
 * A job-less Windows child (`containment: "taskkill"`): there is no kernel
 * ownership to terminate, so the tree is killed with `taskkill /T /F` and the
 * child's own exit is the only proof. A teardown that never observes that exit is
 * reported unconfirmed: a descendant taskkill could no longer see is never
 * claimed gone. The registration and the retry path are kept, exactly like a job
 * whose emptiness could not be proven.
 */
async function taskkill(child: ChildProcess, pid: number, budget: Budget, run: TaskkillRunner): Promise<Teardown> {
  if (child.exitCode !== null || child.signalCode !== null) {
    registry.delete(child)
    settled.add(child)
    return { confirmed: true, note: "the child had already exited" }
  }
  // The exit event is the only proof; attaching before the kill means a child that ends
  // between the two still resolves this wait instead of leaving it for the budget.
  const exited = new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve()
    child.once("exit", () => resolve())
  })
  // `settles` treats a rejecting or throwing runner as settled too: the exit below is
  // what decides, and a helper that failed cannot confirm anything by itself.
  await settles(Promise.resolve().then(() => run(pid)), budget.left)
  await settles(exited, budget.left)
  if (child.exitCode === null && child.signalCode === null) {
    return {
      confirmed: false,
      note: "the taskkill child's exit was not observed, so its ownership is unconfirmed",
    }
  }
  registry.delete(child)
  settled.add(child)
  return { confirmed: true, note: "taskkill ended the child" }
}

/**
 * stdin EOF, a bounded grace wait, then the whole tree. Single-flight: every
 * caller for one child — the fence, a retirement and `stopAll` — joins the same
 * teardown, so a second kill cannot race the first or observe a half-closed tree.
 * A teardown that ends *unconfirmed* keeps the registration and the job handle
 * (kill-on-close stays in effect) and clears the join, so a later caller may
 * retry instead of being handed the old failure forever.
 */
export async function stop(child: ChildProcess, grace = SHUTDOWN_GRACE_MS): Promise<Teardown> {
  if (settled.has(child)) return { confirmed: true, note: "already stopped" }
  const registration = registry.get(child)
  if (registration?.teardown) return registration.teardown
  const running = teardown(child, grace).then((result) => {
    if (registration && !result.confirmed) registration.teardown = undefined
    return result
  })
  if (registration) registration.teardown = running
  return running
}

/** The one teardown body; only `stop` calls it, and only once per child. */
async function teardown(child: ChildProcess, grace: number): Promise<Teardown> {
  const pid = child.pid
  if (pid === undefined) {
    registry.delete(child)
    settled.add(child)
    return { confirmed: true }
  }
  const registration = registry.get(child)
  const budget = new Budget(registration?.teardownMs)
  const exited = () => child.exitCode !== null || child.signalCode !== null

  if (!exited() && budget.left > 0) {
    const gone = new Promise<void>((resolve) => {
      child.once("exit", () => resolve())
    })
    try {
      child.stdin?.end()
    } catch {
      // A closed stdin is fine.
    }
    await settles(gone, Math.min(grace, budget.left))
  }

  if (process.platform !== "win32") {
    const group = await posix(child, pid, budget)
    if (group.confirmed) {
      registry.delete(child)
      settled.add(child)
    }
    return group
  }

  const job = registration?.job
  if (job) return windows(child, job, budget)
  const run = registration?.taskkill
  if (run) return taskkill(child, pid, budget, run)
  return { confirmed: false, note: "no job object was recorded for this child" }
}

/**
 * Stops the children of one owner, or every child when no owner is given (the
 * emergency path). One instance's disposal never reaches another instance's tree.
 */
export async function stopAll(owner?: symbol): Promise<Map<ChildProcess, Teardown>> {
  const children = [...registry.entries()]
    .filter(([, registration]) => owner === undefined || registration.owner === owner)
    .map(([child]) => child)
  const results = new Map<ChildProcess, Teardown>()
  await Promise.all(
    children.map(async (child) => {
      results.set(child, await stop(child))
    }),
  )
  return results
}

/** How many children are still owned; tests assert it returns to zero. */
export function running(): number {
  return registry.size
}
