// Measures one Vibe step at a time against a real `vibe-acp` and a local canned model.
//
// Each timed run starts its own contained `vibe-acp` and uses the plugin's own requests:
// `initialize`, `session/new`, `session/load`, `session/set_config_option`, `_rewind/to`,
// `session/fork`, `session/close`, and one whole model discovery through `discover` from
// `src/catalog.ts`. A step's figure is normally the span of the requests it sends; `settings`
// instead reports the slowest single change (`model`, `thinking`, `mode`), because each change
// has its own limit. `initialize` includes the cold start of a fresh child, because the
// plugin's `start` limit wraps the handshake that waits for the spawned runtime.
//
// Each `load` and `history` run builds its own saved session in one untimed child that closes the
// session and the child, times the step in a fresh child, and removes the session when the run
// ends. `load` therefore times the first load of a just-built session. `history` finds its fork
// and rewind boundary in a separate untimed child (the middle user message, or the middle of the
// history Vibe retained when compaction dropped older messages; trial forks there are removed),
// then the run's fresh child loads the session and times its first `session/fork`, then
// `session/close` of that fork, then `_rewind/to` on the parent.
//
// The throwaway Vibe profile points at a local model server with canned replies, so no account,
// allowance or network model is involved and `~/.vibe` is never read or written (the version
// check runs with the same throwaway environment). `discover`'s scratch area is created and
// swept under the throwaway root because this process's TMP, TEMP and TMPDIR point inside it.
// The child's keyring is disabled with VIBE_TEST_DISABLE_KEYRING=1. The profile(s) and every
// process the script started are removed on exit, on failure and on Ctrl+C; a profile that
// cannot be removed is reported and exits non-zero.
//
//   bun tools/acceptance/step-timings.mjs --step <start|load|settings|history|discovery> \
//     --runs <n> [--parallel <n>] [--cold] [--turns <n>] [--turn-bytes <n>] [--vibe-acp <path>]
//
// `--cold` (start and discovery) gives every run a new profile and skips the warm-up.
// `--turns` and `--turn-bytes` (load and history) shape the saved session each run builds.
// Prints one JSON object on stdout: `{step, runs, failed, cold, parallel, platform,
// vibeAcpVersion, p50, p99, max}` in milliseconds, plus `turns`, `turnBytes` and `sessionBytes`
// for load and history, and the same figures per request where a step sends several. Progress
// and failed runs go to stderr. `p50` and `p99` are nearest-rank, so with fewer than 100 runs
// `p99` is the maximum. A failed run is never counted as a timing; any failure exits non-zero.
// Every child has a deadline of 900 s; a run past its deadline is terminated and counts as failed.
// `compact` and `reply` default to no limit and are not measured.

import { AsyncLocalStorage } from "node:async_hooks"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"
import { AcpClient, levelId, rawFailureMessage } from "../../src/acp/client.ts"
import { discover } from "../../src/catalog.ts"
import { toolEnv } from "../../src/config.ts"
import { locate } from "../../src/runtime/locate.ts"
import { running, stopAll } from "../../src/runtime/process.ts"
import { rmWithRetry } from "../../src/temp.ts"

const STEPS = ["start", "load", "settings", "history", "discovery"]
const DEFAULT_TURNS = 3
const DEFAULT_TURN_BYTES = 32
/**
 * Every timed run's deadline; a run past it is terminated and counts as failed. Above the
 * largest step limit the script measures (discovery, 600 s), so a slow healthy run is measured
 * instead of being lost, while a hung child is still cut off.
 */
const RUN_DEADLINE_MS = 900_000
const KEY_VAR = "CANNED_LIVE_KEY"
/** A placeholder for a throwaway profile with no Mistral account; never printed. */
const PLACEHOLDER_KEY = "step-timings-placeholder"
/** How many request method names a step sends, for building the per-request report. */
const STEP_REQUESTS = {
  start: ["initialize", "session/new"],
  load: ["session/load"],
  settings: ["model", "thinking", "mode"],
  history: ["_rewind/to", "session/fork", "session/close"],
  discovery: ["initialize", "session/new", "session/set_config_option"],
}
const REQUEST_NAMES = {
  initialize: "initialize",
  newSession: "session/new",
  loadSession: "session/load",
  setConfigOption: "session/set_config_option",
  forkSession: "session/fork",
  rewindTo: "_rewind/to",
  closeSession: "session/close",
}

const now = () => performance.now()
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const round = (ms) => Math.round(ms * 10) / 10
const messageOf = (error) => (error instanceof Error ? error.message : String(error))

function usage(problem) {
  if (problem !== undefined) console.error(`step-timings: ${problem}`)
  console.error(
    `usage: bun tools/acceptance/step-timings.mjs --step <${STEPS.join("|")}> --runs <n> ` +
      "[--parallel <n>] [--cold] [--turns <n>] [--turn-bytes <n>] [--vibe-acp <path>]",
  )
  console.error("--cold applies to start and discovery; --turns and --turn-bytes to load and history.")
  console.error("compact and reply default to no limit (0) and are not measured.")
  process.exit(2)
}

function wholeNumber(value, option) {
  const number = Number(value)
  if (!/^\d+$/.test(value) || number < 1) {
    usage(`${option} must be a whole number of 1 or more, got ${JSON.stringify(value)}`)
  }
  return number
}

function parseOptions() {
  let parsed
  try {
    parsed = parseArgs({
      args: process.argv.slice(2),
      options: {
        step: { type: "string" },
        runs: { type: "string" },
        parallel: { type: "string", default: "1" },
        cold: { type: "boolean", default: false },
        turns: { type: "string" },
        "turn-bytes": { type: "string" },
        "vibe-acp": { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    })
  } catch (error) {
    usage(messageOf(error))
  }
  const { values } = parsed
  if (values.step === undefined) usage("--step is required")
  if (values.step === "compact" || values.step === "reply") {
    usage(`--step ${values.step} has no limit and is not measured`)
  }
  if (!STEPS.includes(values.step)) usage(`unknown step ${JSON.stringify(values.step)}`)
  if (values.runs === undefined) usage("--runs is required")
  if (values.cold && values.step !== "start" && values.step !== "discovery") {
    usage("--cold only applies to start and discovery")
  }
  const usesSavedSessions = values.step === "load" || values.step === "history"
  if (values.turns !== undefined && !usesSavedSessions) usage("--turns only applies to load and history")
  if (values["turn-bytes"] !== undefined && !usesSavedSessions) {
    usage("--turn-bytes only applies to load and history")
  }
  const options = {
    step: values.step,
    runs: wholeNumber(values.runs, "--runs"),
    parallel: wholeNumber(values.parallel, "--parallel"),
    cold: values.cold,
    turns: usesSavedSessions
      ? values.turns === undefined
        ? DEFAULT_TURNS
        : wholeNumber(values.turns, "--turns")
      : undefined,
    turnBytes: usesSavedSessions
      ? values["turn-bytes"] === undefined
        ? DEFAULT_TURN_BYTES
        : wholeNumber(values["turn-bytes"], "--turn-bytes")
      : undefined,
    binary: undefined,
  }
  if (values["vibe-acp"] !== undefined) {
    if (values["vibe-acp"].length === 0) usage("--vibe-acp must name an absolute path to a file")
    options.binary = locate({ binary: values["vibe-acp"] })
    if (options.binary === undefined) {
      usage(`--vibe-acp must name an absolute path to an existing file, got ${JSON.stringify(values["vibe-acp"])}`)
    }
  } else {
    options.binary = locate()
    if (options.binary === undefined) {
      console.error("step-timings: no `vibe-acp` runtime was found; pass --vibe-acp <path> or set VIBE_ACP_PATH")
      process.exit(1)
    }
  }
  return options
}

// ------------------------------------------------------------------ the throwaway profile and model

/** The local model server: every chat completion answered with a canned reply. */
async function startModelServer() {
  let count = 0
  const server = http.createServer((request, response) => {
    let received = ""
    request.on("data", (chunk) => (received += chunk))
    request.on("end", () => {
      if (!request.url?.includes("chat/completions")) {
        response.writeHead(404).end("{}")
        return
      }
      let body
      try {
        body = JSON.parse(received)
      } catch {
        response.writeHead(400).end("{}")
        return
      }
      const index = count++
      const content = `canned-reply-${index}`
      const usage = { prompt_tokens: 1000, completion_tokens: 10, total_tokens: 1010 }
      const answer = { id: `canned-${index}`, created: 1, model: body.model }
      if (!body.stream) {
        response.writeHead(200, { "content-type": "application/json" })
        const choices = [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }]
        response.end(JSON.stringify({ ...answer, object: "chat.completion", choices, usage }))
        return
      }
      response.writeHead(200, { "content-type": "text/event-stream" })
      const send = (chunk) =>
        response.write(`data: ${JSON.stringify({ ...answer, object: "chat.completion.chunk", ...chunk })}\n\n`)
      send({ choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })
      send({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage })
      response.end("data: [DONE]\n\n")
    })
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  const port = typeof address === "object" && address !== null ? address.port : 0
  return {
    port,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      }),
  }
}

function writeProfile(profile, port) {
  fs.writeFileSync(
    path.join(profile, "config.toml"),
    `active_model = "rig"
enable_telemetry = false

[[providers]]
name = "rig"
api_base = "http://127.0.0.1:${port}/v1"
api_key_env_var = "${KEY_VAR}"

[[models]]
name = "rig-model"
provider = "rig"
alias = "rig"

[[models]]
name = "rig-model-2"
provider = "rig"
alias = "rig2"
`,
  )
}

/** Creates a throwaway Vibe profile under `base` and points it at the canned server. */
function makeProfile(base, port) {
  const profile = path.join(base, "vibe-home")
  fs.mkdirSync(profile, { recursive: true })
  writeProfile(profile, port)
  return profile
}

/** The installed runtime's version, or null when `--version` gives no answer. */
function vibeAcpVersion(binary, env) {
  const result = spawnSync(binary, ["--version"], {
    encoding: "utf8",
    timeout: 20_000,
    windowsHide: true,
    env,
  })
  const text = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim()
  if (result.error !== undefined || result.status !== 0 || text.length === 0) return null
  const line = text.split(/\r?\n/).at(-1).trim()
  return /\s([^\s]+)$/.exec(line)?.[1] ?? line
}

/**
 * The throwaway home: the operator's keys and OpenCode/Vibe variables stay out, every Vibe path
 * points inside the run directory, and the OS keyring is disabled because HOME alone does not
 * isolate Windows Credential Manager or a Linux secret service. The dummy key exists only for
 * the local profile.
 */
function makeEnvironment(root, profile) {
  const at = (relative) => {
    const dir = path.join(root, relative)
    fs.mkdirSync(dir, { recursive: true })
    return dir
  }
  const home = at("home")
  const tmp = at("tmp")
  const work = at("work")
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/(API_KEY|TOKEN|SECRET|PASSWORD)$/i.test(name) && !/^(OPENCODE|VIBE|MISTRAL)/i.test(name),
    ),
  )
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: at("xdg/config"),
    XDG_DATA_HOME: at("xdg/data"),
    XDG_CACHE_HOME: at("xdg/cache"),
    XDG_STATE_HOME: at("xdg/state"),
    TMP: tmp,
    TEMP: tmp,
    TMPDIR: tmp,
    VIBE_HOME: profile,
    VIBE_TEST_DISABLE_KEYRING: "1",
    [KEY_VAR]: PLACEHOLDER_KEY,
  })
  return { profile, work, env: toolEnv(env) }
}

// ------------------------------------------------------------------ clients, runs and cleanup

const activeClients = new Set()
const inFlight = new Set()
const controllers = new Set()
let interrupted = false
let sessionCleanupFailed = false
let shared
let cleanupPromise

function openClient(binary, env, cwd, onUpdate = () => {}) {
  const client = AcpClient.start({
    binary,
    cwd,
    env,
    onUpdate,
    onPermission: async () => "cancelled",
  })
  activeClients.add(client)
  return client
}

async function closeClient(client) {
  activeClients.delete(client)
  const teardown = await client.close()
  if (!teardown.confirmed) {
    throw new Error(`vibe-acp teardown was not confirmed: ${teardown.note ?? "no note"}`)
  }
}

/** Runs `body(client)` on a fresh child, then closes the child; either failing fails the run. */
function inChild(options, workspace, body, onUpdate) {
  return withClient(() => openClient(options.binary, workspace.env, workspace.work, onUpdate), body)
}

function sessionIdOf(answer, request) {
  if (typeof answer?.sessionId !== "string" || answer.sessionId.length === 0) {
    throw new Error(`${request} returned no session id`)
  }
  return answer.sessionId
}

const runDeadlineMessage = (deadlineMs = RUN_DEADLINE_MS) =>
  `the child did not finish within ${Math.round(deadlineMs / 1000)} s`

/** Runs `body(client)`, then closes the child; either failing or overrunning fails the run. */
async function withClient(open, body, deadlineMs = RUN_DEADLINE_MS) {
  const client = open()
  let result
  let failure
  let timer
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try {
        client.terminate()
      } catch {
        // Already gone.
      }
      reject(new Error(runDeadlineMessage(deadlineMs)))
    }, deadlineMs)
  })
  try {
    result = await Promise.race([body(client), deadline])
  } catch (error) {
    failure = error
  } finally {
    clearTimeout(timer)
  }
  try {
    await closeClient(client)
  } catch (error) {
    if (failure === undefined) failure = error
    else console.error(`step-timings: closing a run's vibe-acp failed: ${messageOf(error)}`)
  }
  if (failure !== undefined) throw failure
  return result
}

async function timed(calls, name, work) {
  const start = now()
  const value = await work()
  calls.push({ name, start, end: now() })
  return value
}

/** Wraps the client's request methods so `discover`'s calls are timed in the current run only. */
function instrumentDiscovery() {
  const store = new AsyncLocalStorage()
  for (const [method, name] of Object.entries(REQUEST_NAMES)) {
    const original = AcpClient.prototype[method]
    AcpClient.prototype[method] = async function timedRequest(...args) {
      const calls = store.getStore()
      const start = now()
      const value = await original.apply(this, args)
      if (calls !== undefined) calls.push({ name, start, end: now() })
      return value
    }
  }
  return (calls, work) => store.run(calls, work)
}

function summarise(step, outcomes, attempted, meta) {
  const passed = outcomes.filter((outcome) => outcome?.ok === true)
  const stepValues = passed.map((outcome) => outcome.value.step)
  const result = {
    step,
    runs: passed.length,
    failed: attempted - passed.length,
    ...meta,
    ...figures(stepValues),
  }
  const samples = new Map()
  for (const outcome of passed) {
    for (const call of outcome.value.calls) {
      const list = samples.get(call.name) ?? []
      list.push(call.end - call.start)
      samples.set(call.name, list)
    }
  }
  const names = [...new Set([...(STEP_REQUESTS[step] ?? []), ...samples.keys()])]
  if (names.length > 1) {
    result.requests = Object.fromEntries(
      names.map((name) => {
        const values = samples.get(name) ?? []
        const runs = passed.filter((outcome) => outcome.value.calls.some((call) => call.name === name)).length
        return [name, { runs, ...figures(values) }]
      }),
    )
  }
  return result
}

function figures(values) {
  if (values.length === 0) return { p50: null, p99: null, max: null }
  const sorted = [...values].sort((a, b) => a - b)
  const pick = (percentile) => round(sorted[Math.ceil((percentile / 100) * sorted.length) - 1])
  return { p50: pick(50), p99: pick(99), max: round(sorted[sorted.length - 1]) }
}

/**
 * Gives the owner write permission on every directory under `root` on POSIX.
 *
 * Vibe creates its plugin-cache directories with mode 0500, and a directory cannot lose its
 * entries without write and search permission on it. Symlinks are neither followed nor changed,
 * and the walk never leaves `root`. Windows has no such permission bits.
 */
function makeDirectoriesWritable(root) {
  if (process.platform === "win32") return
  const pending = [root]
  while (pending.length > 0) {
    const directory = pending.pop()
    let stat
    try {
      stat = fs.lstatSync(directory)
    } catch {
      continue
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue
    if ((stat.mode & 0o700) !== 0o700) {
      try {
        fs.chmodSync(directory, stat.mode | 0o700)
      } catch {
        // The removal below reports whatever is still locked.
      }
    }
    let entries
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue
      pending.push(path.join(directory, entry.name))
    }
  }
}

/**
 * Removes a directory with retries while keeping the event loop alive.
 *
 * `rmWithRetry` pauses on an unref'd timer (src/temp.ts), so Bun would exit during a retry with
 * nothing left referencing the loop. A ref'd interval held for the removal keeps it alive.
 */
async function removeDirectory(directory, attempts = 8) {
  makeDirectoriesWritable(directory)
  const keepAlive = setInterval(() => {}, 60_000)
  try {
    await rmWithRetry(directory, attempts)
  } finally {
    clearInterval(keepAlive)
  }
}

function cleanup() {
  if (cleanupPromise !== undefined) return cleanupPromise
  cleanupPromise = (async () => {
    let ok = true
    if (running() > 0) {
      console.error(`step-timings: ${running()} child process(es) remained after the runs`)
      try {
        const results = await stopAll()
        for (const teardown of results.values()) {
          if (!teardown.confirmed) {
            console.error(`step-timings: a child could not be confirmed gone: ${teardown.note ?? "no note"}`)
          }
        }
      } catch (error) {
        console.error(`step-timings: stopping the remaining children failed: ${messageOf(error)}`)
      }
      ok = false
    }
    if (shared?.server !== undefined) {
      try {
        await shared.server.close()
      } catch (error) {
        console.error(`step-timings: closing the canned model server failed: ${messageOf(error)}`)
        ok = false
      }
    }
    if (shared?.root !== undefined) {
      try {
        await removeDirectory(shared.root, 8)
      } catch (error) {
        console.error(
          `step-timings: the throwaway profile could not be removed (${messageOf(error)}): ${shared.root}`,
        )
        ok = false
      }
    }
    return ok
  })()
  return cleanupPromise
}

async function endAll(code, error) {
  if (interrupted) return
  interrupted = true
  // Set before awaiting cleanup so an early loop exit can never report success.
  process.exitCode = code
  if (error !== undefined) console.error(`step-timings: ${messageOf(error)}`)
  for (const controller of controllers) controller.abort()
  for (const client of activeClients) {
    try {
      client.terminate()
    } catch {
      // Already gone.
    }
  }
  await Promise.race([Promise.allSettled([...inFlight]), sleep(2_000)])
  try {
    await stopAll()
  } catch (stopError) {
    console.error(`step-timings: stopping children failed: ${messageOf(stopError)}`)
  }
  const cleaned = await cleanup()
  process.exit(code === 0 && !cleaned ? 1 : code)
}

// ------------------------------------------------------------------ the five steps

/** `start` = the cold child's `initialize` (process start included) plus `session/new`. */
function startRun(options, workspace) {
  return inChild(options, workspace, async (client) => {
    const calls = []
    await timed(calls, "initialize", () => client.initialize("start"))
    const opened = await timed(calls, "session/new", () => client.newSession("start", workspace.work))
    sessionIdOf(opened, "session/new")
    return calls
  })
}

/**
 * `load` = the first `session/load` of a saved session the run just built in another child; this
 * fresh child's handshake is setup, only `session/load` is timed.
 */
function loadRun(options, workspace, sessionId) {
  return inChild(options, workspace, async (client) => {
    await client.initialize("start")
    const calls = []
    await timed(calls, "session/load", () => client.loadSession("load", sessionId, workspace.work))
    return calls
  })
}

/** One option in a config snapshot, by id. */
function optionOf(options, id) {
  return (options ?? []).find((option) => option.id === id)
}

/** A value the option offers other than the one in force; fails when there is none. */
function nextValue(options, id, label) {
  const found = optionOf(options, id)
  const current = found?.currentValue
  const values = (found?.options ?? []).map((entry) => entry.value).filter((value) => value !== undefined)
  const next = values.find((value) => value !== current)
  if (next === undefined) throw new Error(`Vibe offered no alternative for ${label}`)
  return next
}

/** Requires the answer to confirm the value was selected. */
function confirmedValue(answer, id, wanted) {
  const confirmed = optionOf(answer.configOptions, id)?.currentValue
  if (confirmed !== wanted) {
    throw new Error(`Vibe reported ${id} ${JSON.stringify(confirmed)} after selecting ${JSON.stringify(wanted)}`)
  }
}

/**
 * `settings` = one `session/set_config_option` each for `model`, `thinking` and `mode`, the three
 * writes the plugin makes to a session. Each has its own limit, so the step figure is the
 * slowest single change of a run, never their sum.
 */
function settingsRun(options, workspace) {
  return inChild(options, workspace, async (client) => {
    await client.initialize("start")
    const opened = await client.newSession("start", workspace.work)
    const sessionId = sessionIdOf(opened, "session/new")
    const calls = []
    let current = opened.configOptions ?? []

    const model = nextValue(current, "model", "model")
    const modelAnswer = await timed(calls, "model", () =>
      client.setConfigOption("settings", sessionId, "model", model, {}),
    )
    confirmedValue(modelAnswer, "model", model)
    current = modelAnswer.configOptions ?? []

    const thinkingId = levelId(current)
    const thinking = nextValue(current, thinkingId, "thinking")
    const thinkingAnswer = await timed(calls, "thinking", () =>
      client.setConfigOption("settings", sessionId, thinkingId, thinking, {}),
    )
    confirmedValue(thinkingAnswer, thinkingId, thinking)
    current = thinkingAnswer.configOptions ?? []

    const mode = nextValue(current, "mode", "mode")
    const modeAnswer = await timed(calls, "mode", () =>
      client.setConfigOption("settings", sessionId, "mode", mode, {}),
    )
    confirmedValue(modeAnswer, "mode", mode)
    return calls
  })
}

/**
 * The user message id `history` forks and rewinds at: the middle of the replayed history.
 * Vibe refuses to fork or rewind at a message that compaction dropped from its retained history
 * ("Cannot find user entry"), and the retained user messages are a suffix of the replay. When
 * the middle is gone, the boundary is the middle of the retained suffix, found with untimed
 * trial forks on this child; each trial fork is closed and its folder removed. A failure of the
 * last message itself is thrown as Vibe gave it.
 */
async function historyBoundary(client, workspace, sessionId, replayed) {
  const last = replayed.length - 1
  if (last < 0) throw new Error("the saved session's replay carried no user message id")
  const forkable = async (at) => {
    let forked
    try {
      forked = await client.forkSession("history", sessionId, workspace.work, replayed[at])
    } catch (error) {
      if (/Cannot find user entry/.test(rawFailureMessage(error) ?? messageOf(error))) return error
      throw error
    }
    const forkedId = sessionIdOf(forked, "session/fork")
    try {
      await client.closeSession("history", forkedId)
    } finally {
      await removeSessionDirs(workspace, [forkedId])
    }
    return undefined
  }
  const middle = Math.floor(last / 2)
  const middleFailure = await forkable(middle)
  if (middleFailure === undefined) return replayed[middle]
  if (last === middle) throw middleFailure
  const lastFailure = await forkable(last)
  if (lastFailure !== undefined) throw lastFailure
  let lo = middle + 1
  let hi = last
  while (lo < hi) {
    const at = Math.floor((lo + hi) / 2)
    if ((await forkable(at)) === undefined) hi = at
    else lo = at + 1
  }
  return replayed[Math.floor((lo + last) / 2)]
}

/** Finds the boundary in its own child, closed and confirmed gone before the timed child. */
function findHistoryBoundary(options, workspace, sessionId) {
  const replayed = []
  const onUpdate = (notification) => {
    const update = notification.update
    if (update?.sessionUpdate === "user_message_chunk" && typeof update.messageId === "string") {
      if (replayed[replayed.length - 1] !== update.messageId) replayed.push(update.messageId)
    }
  }
  return inChild(
    options,
    workspace,
    async (client) => {
      await client.initialize("start")
      await client.loadSession("load", sessionId, workspace.work)
      return historyBoundary(client, workspace, sessionId, replayed)
    },
    onUpdate,
  )
}

/**
 * `history` = the first `session/fork` on the run's fresh child at the boundary a separate child
 * chose, then `session/close` of the fork, then `_rewind/to` on the parent after the fork.
 */
async function historyRun(options, workspace, sessionId, onForked) {
  const boundary = await findHistoryBoundary(options, workspace, sessionId)
  return inChild(options, workspace, async (client) => {
    await client.initialize("start")
    await client.loadSession("load", sessionId, workspace.work)
    const calls = []
    const forked = await timed(calls, "session/fork", () =>
      client.forkSession("history", sessionId, workspace.work, boundary),
    )
    const forkedId = sessionIdOf(forked, "session/fork")
    onForked?.(forkedId)
    await timed(calls, "session/close", () => client.closeSession("history", forkedId))
    await timed(calls, "_rewind/to", () => client.rewindTo("history", sessionId, boundary, false))
    return calls
  })
}

/** `discovery` = one whole model discovery, through the plugin's own `discover`. */
async function discoveryRun(options, workspace, runInStore) {
  const calls = []
  const controller = new AbortController()
  controllers.add(controller)
  let timer
  try {
    const work = runInStore(calls, () =>
      discover({
        binary: options.binary,
        env: workspace.env,
        containment: "job",
        signal: controller.signal,
      }),
    )
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        reject(new Error(runDeadlineMessage()))
      }, RUN_DEADLINE_MS)
    })
    const found = await Promise.race([work, deadline])
    if (found.restore !== undefined) throw new Error(found.restore)
    if (found.models.length === 0) throw new Error("discovery returned no models")
  } finally {
    clearTimeout(timer)
    controllers.delete(controller)
  }
  return calls
}

// ------------------------------------------------------------------ setup and the run loop

/**
 * One untimed child creates the profile's plugin store before any parallel run, or any run's
 * session build, does. On Windows two processes ingesting the same plugin package into an empty
 * profile at once can fail with a permission error in Vibe's store.
 */
async function warmProfile(options, workspace) {
  console.error("step-timings: preparing the throwaway profile")
  await withClient(
    () => openClient(options.binary, workspace.env, workspace.work),
    async (client) => {
      await client.initialize("start")
      await client.newSession("start", workspace.work)
    },
  )
}

/** A deterministic ASCII prompt of exactly `bytes` bytes. */
function promptText(session, turn, bytes) {
  const label = `step-timings session ${session} turn ${turn}`
  if (bytes <= label.length) return label.slice(0, bytes)
  return label + "x".repeat(bytes - label.length)
}

/** Setup deadline: generous over the turns being sent, and never below one run's deadline. */
function setupDeadlineMs(turns) {
  return Math.max(RUN_DEADLINE_MS, 60_000 + turns * 5_000)
}

/** Builds one saved session through `client`, closes it, and returns its id. */
async function buildSavedSession(client, options, workspace, index) {
  const opened = await client.newSession("start", workspace.work)
  for (let turn = 1; turn <= options.turns; turn += 1) {
    const answer = await client.prompt(opened.sessionId, [
      { type: "text", text: promptText(index, turn, options.turnBytes) },
    ])
    if (answer.stopReason !== "end_turn") {
      throw new Error(`setup prompt ended with ${JSON.stringify(answer.stopReason)}`)
    }
  }
  await client.closeSession("start", opened.sessionId)
  return opened.sessionId
}

/** Builds one run's saved session in its own untimed child, closing the session and the child. */
function buildSessionInChild(options, workspace, index) {
  return withClient(
    () => openClient(options.binary, workspace.env, workspace.work),
    async (client) => {
      await client.initialize("start")
      return buildSavedSession(client, options, workspace, index)
    },
    setupDeadlineMs(options.turns),
  )
}

/** Total bytes of all files under `directory`. */
function directoryBytes(directory) {
  let total = 0
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const child = path.join(directory, entry.name)
    if (entry.isDirectory()) total += directoryBytes(child)
    else if (entry.isFile()) total += fs.statSync(child).size
  }
  return total
}

/** The folder a saved session occupies under the throwaway profile. */
function findSessionDir(workspace, sessionId) {
  const start = path.join(workspace.profile, "logs", "session")
  const direct = path.join(start, "unified", sessionId)
  if (fs.existsSync(direct)) return direct
  const pending = [start]
  while (pending.length > 0) {
    const directory = pending.pop()
    let entries
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const child = path.join(directory, entry.name)
      if (entry.name === sessionId) return child
      pending.push(child)
    }
  }
  throw new Error(`the saved session ${sessionId} was not found under ${start}`)
}

function sessionSize(workspace, sessionId) {
  return directoryBytes(findSessionDir(workspace, sessionId))
}

/** Refuses a directory outside the throwaway profile before anything removes it. */
function insideProfile(workspace, directory) {
  const profile = path.resolve(workspace.profile)
  const resolved = path.resolve(directory)
  const relative = path.relative(profile, resolved)
  return (
    relative.length > 0 &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  )
}

/** Removes a run's saved session folder and, when it made one, its fork's folder. */
async function removeSessionDirs(workspace, ids) {
  for (const id of ids) {
    if (id === undefined) continue
    try {
      const directory = findSessionDir(workspace, id)
      if (!insideProfile(workspace, directory)) {
        throw new Error(`${directory} is outside the throwaway profile`)
      }
      await removeDirectory(directory, 8)
    } catch (error) {
      sessionCleanupFailed = true
      console.error(`step-timings: could not remove session ${id} after its run: ${messageOf(error)}`)
    }
  }
}

/**
 * One `load` or `history` run: build its own saved session in one child, time `timedRun` in a
 * fresh child against it, then remove the session and any fork. Building per run and removing
 * afterwards bounds disk use to the workers in flight and gives each timed step a just-built
 * session.
 */
async function savedSessionTask(options, workspace, index, observed, timedRun) {
  const sessionId = await buildSessionInChild(options, workspace, index)
  console.error(`step-timings: built the saved session for run ${index + 1}/${options.runs}`)
  let forkedId
  try {
    observed.sessionBytes = Math.max(observed.sessionBytes, sessionSize(workspace, sessionId))
    return await timedRun(sessionId, (id) => {
      forkedId = id
    })
  } finally {
    await removeSessionDirs(workspace, [sessionId, forkedId])
  }
}

async function runAll(options, task) {
  const outcomes = new Array(options.runs)
  const workers = Math.min(options.parallel, options.runs)
  let next = 0
  const workerLoops = Array.from({ length: workers }, async () => {
    while (!interrupted) {
      const index = next
      if (index >= options.runs) return
      next += 1
      const promise = (async () => {
        const calls = await task(index)
        if (calls.length === 0) throw new Error("the run recorded no requests")
        const starts = calls.map((call) => call.start)
        const ends = calls.map((call) => call.end)
        const step =
          options.step === "settings"
            ? Math.max(...calls.map((call) => call.end - call.start))
            : Math.max(...ends) - Math.min(...starts)
        return { calls, step }
      })()
      inFlight.add(promise)
      try {
        const value = await promise
        outcomes[index] = { ok: true, value }
        const detail = value.calls.map((call) => `${call.name} ${round(call.end - call.start)}`).join(", ")
        console.error(`step-timings: run ${index + 1}/${options.runs} ok in ${round(value.step)} ms (${detail})`)
      } catch (error) {
        outcomes[index] = { ok: false, error }
        console.error(`step-timings: run ${index + 1}/${options.runs} failed: ${messageOf(error)}`)
      } finally {
        inFlight.delete(promise)
      }
    }
  })
  await Promise.all(workerLoops)
  return outcomes
}

async function main() {
  const options = parseOptions()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-step-timings-"))
  // Recorded before anything else can fail so cleanup removes the directory on every path.
  shared = { root }

  let exitCode = 0
  try {
    // `discover()` calls `createScratch()`, which reads `os.tmpdir()` at call time and sweeps
    // the temp directory for the plugin's old folders. Point this process's temp into the
    // throwaway root so the scratch area and its sweep stay there and leave with the root.
    const processTmp = path.join(root, "tmp")
    fs.mkdirSync(processTmp, { recursive: true })
    process.env.TMP = processTmp
    process.env.TEMP = processTmp
    process.env.TMPDIR = processTmp
    const server = await startModelServer()
    shared.server = server
    const workspaces = options.cold
      ? Array.from({ length: options.runs }, (_, index) => {
          const base = path.join(root, `run-${index + 1}`)
          return makeEnvironment(base, makeProfile(base, server.port))
        })
      : [makeEnvironment(root, makeProfile(root, server.port))]
    const workspace = workspaces[0]
    const runInStore = options.step === "discovery" ? instrumentDiscovery() : undefined
    const version = vibeAcpVersion(options.binary, workspace.env)
    const workers = Math.min(options.parallel, options.runs)
    console.error(
      `step-timings: step ${options.step}, ${options.runs} run${options.runs === 1 ? "" : "s"}, ` +
        `parallel ${workers}${options.cold ? ", cold" : ""}, ${options.binary}`,
    )
    if (!options.cold) await warmProfile(options, workspace)
    const observed = { sessionBytes: 0 }
    const task = (index) => {
      if (options.step === "start") return startRun(options, options.cold ? workspaces[index] : workspace)
      if (options.step === "load") {
        return savedSessionTask(options, workspace, index, observed, (sessionId) =>
          loadRun(options, workspace, sessionId),
        )
      }
      if (options.step === "settings") return settingsRun(options, workspace)
      if (options.step === "history") {
        return savedSessionTask(options, workspace, index, observed, (sessionId, onForked) =>
          historyRun(options, workspace, sessionId, onForked),
        )
      }
      return discoveryRun(options, options.cold ? workspaces[index] : workspace, runInStore)
    }
    const outcomes = await runAll(options, task)
    if (interrupted) return
    const meta = {
      cold: options.cold,
      parallel: workers,
      platform: process.platform,
      vibeAcpVersion: version,
    }
    if (options.step === "load" || options.step === "history") {
      meta.turns = options.turns
      meta.turnBytes = options.turnBytes
      meta.sessionBytes = observed.sessionBytes === 0 ? null : observed.sessionBytes
    }
    const result = summarise(options.step, outcomes, options.runs, meta)
    await new Promise((resolve) => process.stdout.write(`${JSON.stringify(result, null, 2)}\n`, resolve))
    if (result.failed > 0) exitCode = 1
  } catch (error) {
    if (!interrupted) {
      console.error(`step-timings: ${messageOf(error)}`)
      exitCode = 1
    }
  } finally {
    if (!interrupted) {
      const cleaned = await cleanup()
      if (!cleaned || sessionCleanupFailed) exitCode = 1
    }
  }
  if (!interrupted) process.exit(exitCode)
}

process.once("SIGINT", () => void endAll(130))
process.once("SIGTERM", () => void endAll(143))
process.on("uncaughtException", (error) => void endAll(1, error))
process.on("unhandledRejection", (error) => void endAll(1, error))

main().catch((error) => endAll(1, error))
