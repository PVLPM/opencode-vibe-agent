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
import { statSync } from "node:fs"
import { contain, type Job } from "./job.ts"

const SHUTDOWN_GRACE_MS = 2_000
/**
 * The nominal bound per child: the kill and its verification share it. It is not a hard
 * ceiling on the job-less `taskkill` teardown, which adds up to two `EXIT_OBSERVATION_MS`
 * windows on top of it — the wait for an exit that was already requested is never
 * squeezed to zero, so a teardown that spent its budget can still end about 500 ms later.
 */
const TEARDOWN_BUDGET_MS = 10_000
/** Smallest useful poll interval while a teardown is verified. */
const POLL_MS = 25
/**
 * The floor under the wait for an exit that was already requested.
 *
 * `teardownMs` is a nominal bound: the stdin grace wait spends it first, so the `taskkill`
 * step inside one teardown can start with a budget of zero. Observing an exit that a
 * `taskkill` has already been asked for costs one bounded wait, and a zero remainder can
 * only produce a false negative there: an unconfirmed teardown that keeps the
 * registration and leaves the child counted as running. Production does not reach it —
 * the 2 s grace sits inside the 10 s budget, so only a `teardownMs` below the grace
 * leaves a remainder that small. 250 ms is a round window well inside the production
 * budget, not a measurement of Windows' scheduling latency: the observation is a single
 * event delivery, and the floor only has to outlast it. Cost: the job-less teardown may
 * add up to two of these windows to its nominal bound.
 */
const EXIT_OBSERVATION_MS = 250

interface Registration {
  /** Windows tree containment. Absent on POSIX, where the group is the owner. */
  readonly job?: Job
  /**
   * The job-less Windows teardown of a `containment: "taskkill"` child. A missing
   * `job` with this set is the opt-in; a registration with neither was not started
   * by this process and is never signalled.
   */
  readonly taskkill?: TaskkillRunner
  /**
   * Test seam: the job-less teardown's nominal wait, plus up to two
   * `EXIT_OBSERVATION_MS` windows; absent uses `TEARDOWN_BUDGET_MS`. It is not a hard
   * ceiling on the teardown.
   */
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

// Both keys keep the spelling they were introduced with — `opencode.vibe-agent.…`, from before
// the plugin id became `opencode-vibe-agent` — because they name globals, not this package. A
// hot re-import loads this module again in the same process and must find the registry the
// previous activation wrote: renaming a key would leave it with an empty map and every live
// child unowned — the exit hook, a second `Sessions` and `stopAll` all read these. A key is not
// a name anyone resolves; it is the identity a re-import has to land on, so it does not move
// with the plugin id.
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
  /**
   * Test seam: the job-less teardown's nominal wait, plus up to two
   * `EXIT_OBSERVATION_MS` windows; absent uses `TEARDOWN_BUDGET_MS`. It is not a hard
   * ceiling on the teardown.
   */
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
 * The window every teardown in this file waits for an exit it has already requested: the remaining
 * budget, floored at `EXIT_OBSERVATION_MS` so a remainder too small to carry one event delivery
 * cannot turn a delivered exit into a false negative (`teardownRemainder` in `catalog.ts` describes
 * what an unproven teardown leaves behind). Both `observeTaskkillExit` and `observeGroupExit` apply
 * it themselves and are the seams the wiring tests drive, with a child-shaped object and a value
 * that resolves after a known delay, so the floor is proven without a child process or the
 * scheduler that ends one.
 */
function exitObservationMs(remaining: number): number {
  return Math.max(remaining, EXIT_OBSERVATION_MS)
}

/**
 * The child environment (ARCHITECTURE §3.1): the user's own, minus `MISTRAL_API_KEY`.
 * Vibe still selects the credential itself — it may load its own home `.env` —
 * and §5 checks what it selected, so this is a scrub, not a guarantee. Dropping
 * a name is not reading a secret: no value is ever inspected here.
 */
function childEnv(base: NodeJS.ProcessEnv): Record<string, string> {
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
  /**
   * The child's own start: it resolves once the runtime is running and rejects once
   * with the spawn error (a missing executable or cwd). This is the awaited form of
   * the child's `error` event, which the launcher alone listens for, for the child's
   * whole life, so that event can never become an uncaught exception.
   */
  readonly started: Promise<void>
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
 * The child's own start, and the one listener for its `error` event. An EventEmitter
 * `error` with no listener throws, which the host reports as an uncaught exception and
 * dies of; the listener stays for the child's life, so a later one is consumed too.
 * A child that never started owns nothing, so the registration it may already have is
 * released here instead of being counted as running or torn down later.
 */
function startedOf(child: ChildProcess): Promise<void> {
  const started = new Promise<void>((resolve, reject) => {
    if (child.pid !== undefined) resolve()
    child.once("spawn", () => resolve())
    child.on("error", (error) => {
      if (child.pid === undefined) {
        registry.delete(child)
        settled.add(child)
      }
      reject(error)
    })
  })
  // A caller may never await it: an unread rejection must not be the next uncaught event.
  started.catch(() => {})
  return started
}

/** Whether a path is an existing directory; the child's cwd must be one. */
function existsDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * Starts the child and takes ownership of its tree before returning. Throws
 * `ContainmentError` — after killing the child it just started — when ownership
 * cannot be established on Windows.
 */
export function spawn(input: SpawnInput, seam: SpawnSeam = {}): Spawned {
  // A directory that is not there cannot host the child. Refusing it here names the
  // directory, where the asynchronous spawn failure names only the executable (§2.4).
  if (!existsDirectory(input.cwd)) {
    throw new Error(`vibe-agent: the directory ${input.cwd} does not exist, so vibe-acp cannot be started there`)
  }
  const child = nodeSpawn(input.binary, [...(input.args ?? [])], {
    cwd: input.cwd,
    env: childEnv(input.env),
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
    windowsHide: true,
    // A process group makes the POSIX teardown kill the tree, not just the root.
    detached: process.platform !== "win32",
  })
  const started = startedOf(child)
  installExitHook()

  if (process.platform !== "win32") {
    registry.set(child, input.owner === undefined ? {} : { owner: input.owner })
    return { child, started }
  }

  // The documented opt-in (ARCHITECTURE §3.5): no job is created or assigned, and the
  // child is owned only by the taskkill teardown below. The default path is untouched.
  if (input.containment === "taskkill") {
    const taskkill = seam.taskkill ?? runTaskkill
    registry.set(child, { taskkill, owner: input.owner, teardownMs: seam.teardownMs })
    return { child, started, job: undefined }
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
  return { child, started, job }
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
  // The child was spawned detached, so its pid is its process group id; the group is signalled
  // even when the root itself already exited.
  const result = await observeGroupExit(child, budget, pid, () => process.kill(-pid, "SIGKILL"))
  if (result !== undefined) return result
  killRoot(child)
  return { confirmed: true, note: "the process group was already empty" }
}

/**
 * The POSIX group teardown body.
 *
 * It takes the remaining budget as its one input and applies `exitObservationMs` to the wait it
 * does, exactly as `observeTaskkillExit` does for a job-less Windows child: the group was
 * signalled, so an exit already on its way must never be squeezed out of the observation window by
 * a budget that is nearly spent. `signal` is the kill, injected so the wiring test drives this
 * without a process group. `undefined` means the group was already empty — `process.kill` throws
 * for a group with nothing left in it — and the caller keeps the registry, so a plain object
 * passed here cannot disturb the real one.
 */
export async function observeGroupExit(
  child: ExitingChild,
  budget: { readonly left: number },
  pid: number,
  signal: () => void,
): Promise<Teardown | undefined> {
  const exited = new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve()
    child.once("exit", () => resolve())
  })
  try {
    signal()
  } catch {
    return undefined
  }
  if (!(await settles(exited, exitObservationMs(budget.left)))) {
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
 * What `taskkill` needs from a child, and nothing else: the exit state, the exit event,
 * and the ability to be released from the registry. `ChildProcess` satisfies it, and so
 * does a plain object, which is how the wiring test drives this path without starting a
 * kernel process.
 */
export interface ExitingChild {
  readonly pid?: number
  readonly exitCode: number | null
  readonly signalCode: NodeJS.Signals | null
  once(event: "exit", listener: () => void): void
}

/**
 * The job-less Windows teardown body.
 *
 * It takes the remaining budget as its one input, applies `exitObservationMs` to both
 * waits itself, and touches no module state: the kill comes from `run`, the exit from
 * the child. That is the whole wiring under test — a launch with a spent budget must
 * still observe an exit the kill already caused. `taskkill` below passes its `Budget`
 * straight through, so there is no arithmetic left at the call site to get wrong.
 *
 * The registration is not touched here; `taskkill` owns that, so a caller that drives
 * this with a plain object cannot disturb the real registry.
 */
export async function observeTaskkillExit(
  child: ExitingChild,
  budget: { readonly left: number },
  pid: number,
  run: TaskkillRunner,
): Promise<Teardown> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return { confirmed: true, note: "the child had already exited" }
  }
  // The exit event is the only proof; attaching before the kill means a child that ends
  // between the two still resolves this wait instead of leaving it for the budget.
  const exited = new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve()
    child.once("exit", () => resolve())
  })
  // Both waits use the observation floor, not the bare remaining budget: `teardownMs`
  // binds the nominal total, but an exit that was already requested must never be
  // squeezed out of the observation window (`exitObservationMs`).
  // `settles` treats a rejecting or throwing runner as settled too: the exit below is
  // what decides, and a helper that failed cannot confirm anything by itself.
  await settles(Promise.resolve().then(() => run(pid)), exitObservationMs(budget.left))
  await settles(exited, exitObservationMs(budget.left))
  if (child.exitCode === null && child.signalCode === null) {
    return {
      confirmed: false,
      note: "the taskkill child's exit was not observed, so its ownership is unconfirmed",
    }
  }
  return { confirmed: true, note: "taskkill ended the child" }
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
  const result = await observeTaskkillExit(child, budget, pid, run)
  if (result.confirmed) {
    registry.delete(child)
    settled.add(child)
  }
  return result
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
