// A real OpenCode and a real vibe-acp against a local model server with canned replies.
//
// No account, no allowance and no paid call: Vibe runs from a throwaway profile whose only
// provider is the server in this file. That server records every request, so a scenario asserts
// what Vibe sent to the model: a message undone in OpenCode has to be absent from it.
//
// The plugin runs from a copy that differs from the source in one place: `readAccount` is
// answered here, because a throwaway profile has no account for ARCHITECTURE §5 to read. Sign-in, allowance, real answers and background results
// are outside what a run shows. `parallel` has the canned model write one program that awaits three of OpenCode's
// shell calls together; it reports whether they overlapped, which Vibe's stdio MCP client decides, and does not assert it.
// The `parallel-*` scenarios send several commands through the plugin's `parallel` tool and report when each result
// reached the model; `parallel-bound`, `-mixed`, `-approval` and `-stop` cover Vibe's 60 s bound, failed
// calls, a late approval and a user stop. `examples` runs every program the opening note and SKILL.md show,
// taken from those texts, stops a background command through the skill's two programs, and stops its own server
// by PID. `mistakes` records what a model reads back after a wrong call. `subagent` runs a child on the canned
// model and checks when its report reaches the parent. `frozen-load`, `frozen-twice` and `frozen-undo`
// suspend a real vibe-acp this run started, found by its path inside the OpenCode server's process tree
// and never by image name, during session/load and _rewind/to under a short timeout.
//
//   node tools/acceptance/canned-live.mjs --vibe-acp <vibe-acp> --opencode <opencode> \
//     [--plugin-root <worktree>] [--only undo,parallel] [--out <dir>] [--port 4810] [--keep]
//
// Exits 1 when a check fails. The run directory is removed after a clean run; a failed run, or
// `--keep`, leaves it with the model requests, the plugin's log and the servers' output.

import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"

const { values: args } = parseArgs({
  options: {
    "vibe-acp": { type: "string" },
    opencode: { type: "string" },
    "plugin-root": { type: "string", default: path.resolve(import.meta.dirname, "../..") },
    only: { type: "string" },
    out: { type: "string", default: path.join(os.tmpdir(), "vibe-canned-live") },
    port: { type: "string", default: "4810" },
    keep: { type: "boolean", default: false },
  },
})
for (const name of ["vibe-acp", "opencode"]) {
  if (args[name] === undefined || !fs.existsSync(args[name])) throw new Error(`--${name} must name an existing file`)
}

const MODEL = { providerID: "vibe-agent", id: "rig" }
const PASSWORD = "canned-live"
/** The provider's key, set only through `env` in `vibe-agent.json`: a request that carries it proves the setting. */
const PROVIDER_KEY = "from-vibe-agent-json"
const RESTART_NOTICE = /was restarted|re-sent/

const slash = (file) => file.replaceAll("\\", "/")
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const ok = (answer, what) => {
  if (answer.status >= 400) throw new Error(`${what}: ${answer.status} ${answer.text.slice(0, 300)}`)
  return answer
}
async function until(read, label, timeoutMs = 60_000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const value = await read()
    if (value) return value
    await sleep(250)
  }
  throw new Error(`timed out after ${timeoutMs} ms waiting for ${label}`)
}

// ------------------------------------------------------------------ the model server

const run = path.join(path.resolve(args.out), `run-${Date.now()}`)
fs.mkdirSync(run, { recursive: true })

/** Every chat request Vibe made, in order. */
const requests = []
/** The prompts whose answers wait until they are released, for a turn that has to be caught in flight. */
const held = new Map()

/**
 * A prompt text to the `run_typescript` program its first model request is answered with, or to
 * `{ name, arguments }` for a call of another tool.
 */
const programs = new Map()

/** The tool call one request is answered with: a scripted program, once, before any tool result. */
function scripted(body) {
  const last = body.messages.at(-1)
  if (last?.role !== "user") return undefined
  const asked = JSON.stringify(last)
  const code = [...programs].find(([text]) => asked.includes(text))?.[1]
  const tool = body.tools?.find((entry) => entry.function.name.endsWith("run_typescript"))?.function
  if (code === undefined || tool === undefined) return undefined
  const field = tool.parameters.required?.[0] ?? "code"
  const call =
    typeof code === "string"
      ? { name: tool.name, arguments: JSON.stringify({ [field]: code }) }
      : { name: code.name, arguments: JSON.stringify(code.arguments) }
  return { id: "cannedcal", type: "function", function: call }
}

const modelServer = http.createServer((request, response) => {
  let received = ""
  request.on("data", (chunk) => (received += chunk))
  request.on("end", async () => {
    if (!request.url.includes("chat/completions")) {
      response.writeHead(404).end("{}")
      return
    }
    const body = JSON.parse(received)
    const index = requests.push({ authorization: request.headers.authorization, body, at: Date.now() }) - 1
    fs.appendFileSync(path.join(run, "model-requests.jsonl"), received + "\n")
    const asked = JSON.stringify(body.messages.at(-1))
    for (const [text, released] of held) if (asked.includes(text)) await released
    const content = `canned-reply-${index}`
    const call = scripted(body)
    const answer = { id: `canned-${index}`, created: 1, model: body.model }
    const usage = { prompt_tokens: 1000, completion_tokens: 10, total_tokens: 1010 }
    if (body.stream && call !== undefined) {
      response.writeHead(200, { "content-type": "text/event-stream" })
      const chunk = (choice, extra) =>
        response.write(
          `data: ${JSON.stringify({ ...answer, object: "chat.completion.chunk", choices: [choice], ...extra })}\n\n`,
        )
      chunk({ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, ...call }] }, finish_reason: null })
      chunk({ index: 0, delta: {}, finish_reason: "tool_calls" }, { usage })
      response.end("data: [DONE]\n\n")
      return
    }
    if (!body.stream) {
      const choices = [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }]
      response.writeHead(200, { "content-type": "application/json" })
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
await new Promise((resolve) => modelServer.listen(0, "127.0.0.1", resolve))

// ------------------------------------------------------------------ the isolated install

const at = (...parts) => {
  const directory = path.join(run, ...parts)
  fs.mkdirSync(directory, { recursive: true })
  return directory
}
const plugin = at("plugin")
for (const part of ["src", "skills", "node_modules", "package.json"]) {
  fs.cpSync(path.join(args["plugin-root"], part), path.join(plugin, part), { recursive: true })
}
const clientFile = path.join(plugin, "src/acp/client.ts")
const account = {
  status: "ready",
  plan: { kind: "chat", name: "INDIVIDUAL", title: "Pro" },
  budget: { usagePercentage: 1, resetAt: "2099-01-01T00:00:00Z", paygEnabled: false },
}
let client = fs.readFileSync(clientFile, "utf8")
const call = 'return this.request("_account/read", { sessionId })'
if (client.split(call).length !== 2) throw new Error(`the account patch no longer fits: ${call}`)
client = client.replace(call, `return ${JSON.stringify(account)}`)
fs.writeFileSync(clientFile, client)

const vibeHome = at("vibe-home")
fs.writeFileSync(
  path.join(vibeHome, "config.toml"),
  `active_model = "rig"
enable_telemetry = false

[[providers]]
name = "rig"
api_base = "http://127.0.0.1:${modelServer.address().port}/v1"
api_key_env_var = "CANNED_LIVE_KEY"

[[models]]
name = "rig-model"
provider = "rig"
alias = "rig"
`,
)

const work = at("work")
const opencodeConfig = at("xdg", "config", "opencode")
const model = `${MODEL.providerID}/${MODEL.id}`
const agents = ["general", "title", "compaction", "summary", "build", "plan", "explore"]
fs.writeFileSync(
  path.join(opencodeConfig, "opencode.json"),
  JSON.stringify({
    model,
    plugins: [
      { package: slash(plugin), options: { binary: slash(args["vibe-acp"]), bridgeBinary: slash(process.execPath) } },
    ],
    agents: Object.fromEntries(agents.map((agent) => [agent, { model }])),
    permissions: ["shell", "read"].map((action) => ({ action, resource: "*needs-approval*", effect: "ask" })),
  }),
)
const settingsFile = path.join(opencodeConfig, "vibe-agent.json")
/** The plugin's own settings file: the provider key for every scenario, plus per-scenario limits. */
function writeSettings(extra = {}) {
  fs.writeFileSync(settingsFile, JSON.stringify({ env: { CANNED_LIVE_KEY: PROVIDER_KEY }, ...extra }))
}
writeSettings()

// The operator's own keys and OpenCode/Vibe variables stay out of the run.
const env = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => !/(API_KEY|TOKEN|SECRET|PASSWORD)$/i.test(name) && !/^(OPENCODE|VIBE|MISTRAL)/i.test(name),
  ),
)
Object.assign(env, {
  HOME: at("home"),
  USERPROFILE: at("home"),
  XDG_CONFIG_HOME: at("xdg", "config"),
  XDG_DATA_HOME: at("xdg", "data"),
  XDG_CACHE_HOME: at("xdg", "cache"),
  XDG_STATE_HOME: at("xdg", "state"),
  TMP: at("tmp"),
  TEMP: at("tmp"),
  TMPDIR: at("tmp"),
  OPENCODE_DISABLE_PROJECT_CONFIG: "1",
  OPENCODE_PASSWORD: PASSWORD,
  VIBE_HOME: vibeHome,
  VIBE_AGENT_DEBUG: "1",
})

// ------------------------------------------------------------------ the OpenCode servers

const servers = []
const serverPids = []
let control
function stop() {
  for (const server of servers.splice(0)) {
    if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(server.pid), "/T", "/F"])
    else server.kill("SIGTERM")
  }
  control?.close?.()
  modelServer.close()
  modelServer.closeAllConnections()
}
process.on("exit", stop)

/** One OpenCode server on the shared database, once it lists the plugin's model. */
async function start(index) {
  const port = Number(args.port) + index
  const server = spawn(args.opencode, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: work,
    env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  })
  servers.push(server)
  serverPids[index] = server.pid
  const log = fs.createWriteStream(path.join(run, `opencode-${index}.log`))
  server.stdout.pipe(log, { end: false })
  server.stderr.pipe(log, { end: false })
  const authorization = `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}`
  const api = async (method, route, body) => {
    const response = await fetch(`http://127.0.0.1:${port}/api${route}`, {
      method,
      signal: AbortSignal.timeout(60_000),
      headers: { authorization, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await response.text()
    let data
    try {
      data = JSON.parse(text).data
    } catch {
      // A route that answers no JSON is read by its status.
    }
    return { status: response.status, text, data }
  }
  // Asking for the models is what makes OpenCode load the plugin for this directory.
  await until(
    async () => {
      if (server.exitCode !== null) throw new Error(`OpenCode ${index} exited with ${server.exitCode}`)
      const models = await api("GET", "/model").catch(() => undefined)
      return models?.data?.some((entry) => entry.providerID === MODEL.providerID)
    },
    `the model list of OpenCode ${index}`,
    120_000,
  )
  return api
}

// ------------------------------------------------------------------ freezing a Vibe process

/** Step limits for the frozen scenarios: above an honest step, far below the defaults. */
const FROZEN_LOAD_SECONDS = 30
const FROZEN_HISTORY_SECONDS = 15

const VIBE_PATH = (() => {
  try {
    return fs.realpathSync.native(args["vibe-acp"]).toLowerCase()
  } catch {
    return path.resolve(args["vibe-acp"]).toLowerCase()
  }
})()
const pluginLogFile = path.join(run, "xdg", "data", "opencode", "log", "opencode-vibe-agent.log")

function parseLogLine(line) {
  const match = /^(\S+) \[(\d+)\] \[vibe-agent\] (\S+)(?: (.*))?$/.exec(line)
  if (match === null) return undefined
  let data
  try {
    data = match[4] === undefined ? undefined : JSON.parse(match[4])
  } catch {
    data = undefined
  }
  return { at: match[1], pid: Number(match[2]), event: match[3], data, text: match[4] ?? "" }
}
function logLines() {
  try {
    return fs.readFileSync(pluginLogFile, "utf8").split(/\r?\n/).filter(Boolean)
  } catch {
    return []
  }
}
const lineCount = () => logLines().length
const notesSince = (mark) => logLines().slice(mark).map(parseLogLine).filter((note) => note !== undefined)

/** Resolves with the first plugin log note at or after line `from` that matches. */
function waitForNote(predicate, label, { from = 0, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    let done = false
    let timer
    let timeout
    let watcher
    const finish = (error, note) => {
      if (done) return
      done = true
      clearInterval(timer)
      clearTimeout(timeout)
      watcher?.close()
      if (error) reject(error)
      else resolve(note)
    }
    const check = () => {
      if (done) return
      const lines = logLines()
      for (let index = Math.min(from, lines.length); index < lines.length; index++) {
        const note = parseLogLine(lines[index])
        if (note !== undefined && predicate(note)) return finish(undefined, note)
      }
    }
    timer = setInterval(check, 5)
    timeout = setTimeout(() => finish(new Error(`timed out after ${timeoutMs} ms waiting for ${label}`)), timeoutMs)
    try {
      watcher = fs.watch(pluginLogFile, () => check())
    } catch {
      // The interval still finds the file once the plugin writes it.
    }
    check()
  })
}

function bunBinary() {
  const exe = process.platform === "win32" ? "bun.exe" : "bun"
  const dirs = [
    ...(process.env.BUN_INSTALL ? [path.join(process.env.BUN_INSTALL, "bin")] : []),
    path.join(os.homedir(), ".bun", "bin"),
    ...(process.env.PATH ?? "").split(path.delimiter),
  ].filter(Boolean)
  for (const dir of dirs) {
    const direct = path.join(dir, exe)
    if (fs.existsSync(direct) && fs.statSync(direct).isFile()) return direct
  }
  if (process.platform === "win32") {
    for (const dir of dirs) {
      const nested = path.join(dir, "node_modules", "bun", "bin", "bun.exe")
      if (fs.existsSync(nested)) return nested
    }
  }
  throw new Error("no Bun executable was found to run freeze-helper.mjs")
}

/** Process-tree queries and suspension, by PID only: never by image name. */
function processControl() {
  if (control !== undefined) return control
  if (process.platform === "win32") {
    const helper = spawn(bunBinary(), [path.join(import.meta.dirname, "freeze-helper.mjs")], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    })
    let buffered = ""
    let stderr = ""
    const waiting = []
    helper.stdout.on("data", (chunk) => {
      buffered += chunk.toString("utf8")
      let newline
      while ((newline = buffered.indexOf("\n")) !== -1) {
        const line = buffered.slice(0, newline)
        buffered = buffered.slice(newline + 1)
        const resolve = waiting.shift()
        if (resolve !== undefined) resolve(JSON.parse(line))
      }
    })
    helper.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8")
    })
    helper.on("exit", (code) => {
      while (waiting.length > 0) waiting.shift()({ error: `freeze helper exited ${code}: ${stderr.trim()}` })
    })
    helper.stdin.on("error", () => {})
    const call = (command) =>
      new Promise((resolve) => {
        if (helper.exitCode !== null) return resolve({ error: `freeze helper is not running: ${stderr.trim()}` })
        waiting.push(resolve)
        helper.stdin.write(`${JSON.stringify(command)}\n`)
      })
    control = {
      async tree(roots) {
        const answer = await call({ cmd: "tree", roots })
        if (answer.error !== undefined) throw new Error(answer.error)
        return answer.tree
      },
      async suspend(pid) {
        const answer = await call({ cmd: "suspend", pid })
        if (answer.error !== undefined) throw new Error(answer.error)
        return answer
      },
      async resume(pid) {
        return call({ cmd: "resume", pid })
      },
      async alive(pids) {
        const answer = await call({ cmd: "alive", pids })
        if (answer.error !== undefined) throw new Error(answer.error)
        return answer.alive
      },
      kill(pid) {
        spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true })
      },
      close() {
        try {
          helper.stdin.end()
          helper.kill()
        } catch {
          // Already gone.
        }
      },
    }
    return control
  }
  const suspended = new Map()
  const list = () => {
    const output = spawnSync("ps", ["-Ao", "pid=,ppid=,args="], { encoding: "utf8" }).stdout ?? ""
    return output
      .split(/\r?\n/)
      .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
      .filter((match) => match !== null)
      .map((match) => ({
        pid: Number(match[1]),
        ppid: Number(match[2]),
        name: path.basename(match[3].split(" ")[0]),
        path: match[3],
        created: 0,
      }))
  }
  const descendants = (roots) => {
    const all = list()
    const byParent = new Map()
    for (const entry of all) {
      const children = byParent.get(entry.ppid) ?? []
      children.push(entry)
      byParent.set(entry.ppid, children)
    }
    const seen = new Set()
    const out = []
    const queue = [...roots]
    while (queue.length > 0) {
      const pid = queue.shift()
      if (seen.has(pid)) continue
      seen.add(pid)
      const known = all.find((entry) => entry.pid === pid)
      if (known !== undefined) out.push(known)
      for (const child of byParent.get(pid) ?? []) queue.push(child.pid)
    }
    return out
  }
  const signal = (pids, name) =>
    pids.map((pid) => {
      try {
        process.kill(pid, name)
        return { pid, ok: true, status: 0 }
      } catch {
        return { pid, ok: false, status: null }
      }
    })
  control = {
    async tree(roots) {
      return descendants(roots).filter((entry) => !roots.includes(entry.pid))
    },
    async suspend(pid) {
      const pids = descendants([pid]).map((entry) => entry.pid)
      if (!pids.includes(pid)) pids.unshift(pid)
      suspended.set(pid, pids)
      return { pid, pids, results: signal(pids, "SIGSTOP") }
    },
    async resume(pid) {
      const pids = suspended.get(pid) ?? [pid]
      suspended.delete(pid)
      return { pid, pids, results: signal(pids, "SIGCONT") }
    },
    async alive(pids) {
      return Object.fromEntries(
        pids.map((pid) => {
          try {
            process.kill(pid, 0)
            return [pid, true]
          } catch {
            return [pid, false]
          }
        }),
      )
    },
    kill(pid) {
      const pids = descendants([pid]).map((entry) => entry.pid)
      if (!pids.includes(pid)) pids.unshift(pid)
      for (const value of pids.reverse()) {
        try {
          process.kill(value, "SIGKILL")
        } catch {
          // Already gone.
        }
      }
    },
    close() {},
  }
  return control
}

function isVibeProcess(entry) {
  if (process.platform === "win32") return entry.path.toLowerCase() === VIBE_PATH
  return entry.path.includes(args["vibe-acp"]) || entry.path.includes(path.resolve(args["vibe-acp"]))
}
/** The processes of this runtime that this run's OpenCode server started, by exact path inside its tree. */
async function rootsUnder(serverPid) {
  const entries = await processControl().tree([serverPid])
  return entries.filter(isVibeProcess).sort((left, right) => left.pid - right.pid)
}
async function alivePids(pids) {
  const map = await processControl().alive(pids)
  return pids.filter((pid) => map[pid] !== false)
}
async function killTree(pid) {
  const before = await processControl().alive([pid])
  if (before[pid] === false) return
  const entries = await processControl().tree([pid])
  const pids = [...new Set([pid, ...entries.map((entry) => entry.pid)])]
  processControl().kill(pid)
  const started = Date.now()
  while (Date.now() - started < 10_000) {
    if ((await alivePids(pids)).length === 0) return
    await sleep(50)
  }
  throw new Error(`process ${pid} and its tree did not end`)
}
/** Roots suspended by one scenario, resumed in its finally. */
function suspendedSet() {
  const roots = new Set()
  return {
    async suspend(pid) {
      roots.add(pid)
      const answer = await processControl().suspend(pid)
      const failed = answer.results.filter((entry) => !entry.ok)
      if (failed.length > 0) throw new Error(`could not suspend ${JSON.stringify(failed)}`)
      return answer
    },
    async release() {
      for (const pid of [...roots]) {
        roots.delete(pid)
        await processControl().resume(pid)
      }
    },
  }
}

// ------------------------------------------------------------------ what a scenario does

const messages = async (api, session) => ok(await api("GET", `/session/${session}/message`), "messages").data
const idle = (list) => list[0]?.type === "idle"

/** The sessions of the running scenario. */
const created = []

async function create(api, title) {
  const session = ok(await api("POST", "/session", { title }), "create").data.id
  created.push(session)
  ok(await api("POST", `/session/${session}/model`, { model: MODEL }), "model")
  return session
}
const send = async (api, session, text) => ok(await api("POST", `/session/${session}/prompt`, { text }), text)

/** Waits for the turn of a prompt already sent; the messages after it, newest first, and its outcome. */
async function waitTurn(api, session, text, timeoutMs = 60_000) {
  const list = await until(async () => {
    const now = await messages(api, session)
    return idle(now) && now.find((message) => message.type === "user")?.text === text && now
  }, `the end of ${text}`, timeoutMs)
  return { list, error: list[0].outcome === "failed" ? JSON.stringify(list[0].error) : undefined }
}
/** Sends one prompt and waits for its turn; the messages after it, newest first, and its outcome. */
async function settle(api, session, text, timeoutMs = 60_000) {
  await send(api, session, text)
  return waitTurn(api, session, text, timeoutMs)
}
async function turn(api, session, text, timeoutMs = 60_000) {
  const { list, error } = await settle(api, session, text, timeoutMs)
  if (error !== undefined) throw new Error(`${text} failed: ${error}`)
  return JSON.stringify(list)
}
async function turns(api, session, ...texts) {
  for (const text of texts) await turn(api, session, text)
}
async function undo(api, session, text) {
  const target = (await messages(api, session)).find((message) => message.type === "user" && message.text === text)
  ok(await api("POST", `/session/${session}/revert/stage`, { messageID: target.id, files: false }), `undo ${text}`)
}
/** Runs OpenCode's `/compact`; the summary it stored. */
async function compact(api, session) {
  const compactions = async () => (await messages(api, session)).filter((message) => message.type === "compaction")
  const before = (await compactions()).length
  ok(await api("POST", `/session/${session}/compact`, {}), "compact")
  const stored = await until(async () => {
    const now = await compactions()
    return now.length > before && now[0].status !== "running" && now[0]
  }, "the compaction")
  return stored.summary
}
/** Holds the answer to `text`, sends it, and returns once Vibe has asked the model; call the result to let it answer. */
async function sendHeld(api, session, text) {
  const { promise, resolve } = Promise.withResolvers()
  held.set(text, promise)
  await send(api, session, text)
  await until(() => contextOf(text) !== "", `the model request for ${text}`)
  return () => {
    held.delete(text)
    resolve()
  }
}
async function interrupt(api, session) {
  ok(await api("POST", `/session/${session}/interrupt?resume=false`), "interrupt")
  await until(async () => idle(await messages(api, session)), "the cancelled turn")
}

/** The last model request that carries `text`, as the string its messages serialise to. */
const contextOf = (text) =>
  requests.map((entry) => JSON.stringify(entry.body.messages)).findLast((context) => context.includes(text)) ?? ""

let failures = 0
function check(name, passed, evidence = "") {
  if (!passed) failures += 1
  console.log(passed ? `PASS ${name}` : `FAIL ${name}: ${String(evidence).slice(0, 600)}`)
}
/** Asserts how often each message is in the context `latest` was answered from. */
function checkContext(name, latest, expected) {
  const context = contextOf(latest)
  const got = Object.fromEntries(Object.keys(expected).map((text) => [text, context.split(text).length - 1]))
  const same = Object.entries(expected).every(([text, count]) => got[text] === count)
  check(name, same, `got ${JSON.stringify(got)}, want ${JSON.stringify(expected)}`)
}

/**
 * OpenCode 2.7.0 answers a step without text or a tool call by prompting the model again, which reads
 * it as the user complaining. No scenario may cause that.
 */
async function checkPrompted(api, name, session) {
  const list = await messages(api, session)
  const at = list.findIndex((message) => message.type === "synthetic" && message.text?.includes("no visible output"))
  check(`${name}: no step was empty`, at === -1, JSON.stringify(list.slice(Math.max(0, at), at + 4)))
}

// ------------------------------------------------------------------ the scenarios

/**
 * One program that sends every command in one `parallel` request. Reports when the reply and each
 * command's output reached the model, and checks that no output reached it twice.
 */
async function listed(a, prompt, commands) {
  const marks = path.join(run, `${prompt}-marks.log`)
  // Not named after the prompt: a completion names the command, and the canned model reruns a
  // program for any user message that holds its prompt.
  const script = path.join(run, `${commands[0][0]}-sleeper.cjs`)
  fs.writeFileSync(
    script,
    `const fs = require("node:fs")
const [name, ms] = process.argv.slice(2)
const mark = (what) => fs.appendFileSync(${JSON.stringify(marks)}, what + " " + name + " " + Date.now() + "\\n")
mark("start")
setTimeout(() => { mark("end"); console.log("slept-" + name) }, Number(ms))
`,
  )
  const calls = commands.map(([name, ms]) => ({ tool: "shell", input: { command: `node ${slash(script)} ${name} ${ms}` } }))
  programs.set(prompt, `return await tools.mcp_opencode_host.parallel({ calls: ${JSON.stringify(calls)} })`)
  const session = await create(a, prompt)
  const asked = Date.now()
  const earlier = requests.length
  await turn(a, session, prompt)
  // What Vibe told the model, as opposed to what the model itself wrote.
  const told = (entry) =>
    JSON.stringify(entry.body.messages.filter((message) => message.role !== "system" && message.role !== "assistant"))
  const ours = () => requests.slice(earlier)
  const first = (needle) => ours().find((entry) => told(entry).includes(needle))
  // A command still running at the reply reports in a later turn of its own.
  await until(() => commands.every(([name]) => first(`slept-${name}`)), `every result of ${prompt}`, 150_000)
  await sleep(5_000)
  const times = {}
  for (const line of fs.readFileSync(marks, "utf8").trim().split("\n")) {
    const [what, name, time] = line.split(" ")
    ;(times[name] ??= {})[what] = Number(time)
  }
  const since = (time) => `${((time - asked) / 1000).toFixed(1)} s`
  const reply = first(`[1/${commands.length}] shell:`)
  check(`${prompt}: the list was answered`, reply !== undefined, told(requests.at(-1)))
  const statuses = told(reply).match(/\[\d+\/\d+\] shell: [a-z ]+/g)
  console.log(`NOTE ${prompt} reply reached the model ${since(reply.at)}: ${statuses.join(", ")}`)
  // The longest conversation: OpenCode's title request quotes a part of it.
  const last = ours().reduce((longest, entry) => (entry.body.messages.length > longest.body.messages.length ? entry : longest))
  for (const [name] of commands) {
    console.log(
      `NOTE ${prompt} ${name}: started ${since(times[name].start)}, ended ${since(times[name].end)}, reached the model ${since(first(`slept-${name}`).at)}`,
    )
    const copies = told(last).split(`slept-${name}`).length - 1
    check(`${prompt}: ${name} reached the model once`, copies === 1, `${copies} copies in ${told(last)}`)
  }
  const starts = fs.readFileSync(marks, "utf8").match(/^start /gm)?.length
  check(`${prompt}: each command ran exactly once`, starts === commands.length, fs.readFileSync(marks, "utf8"))
  // An instant command is over before the next one starts.
  if (commands.every(([, ms]) => ms > 0)) {
    const overlap =
      Math.max(...Object.values(times).map((call) => call.start)) < Math.min(...Object.values(times).map((call) => call.end))
    check(`${prompt}: the commands overlapped`, overlap, JSON.stringify(times))
  }
  return { statuses }
}

/** A command that prints `slept-<name>` after `ms` and ends with `code`. */
const sleeper = (name, ms, code = 0) =>
  `node -e "setTimeout(()=>{console.log('slept-'+'${name}');process.exit(${code})},${ms})"`
const shellCall = (command) => ({ tool: "shell", input: { command } })
const bridged = (calls) => `await tools.mcp_opencode_host.parallel({ calls: ${JSON.stringify(calls)} })`

/** The requests of one prompt's conversation: when each arrived and what Vibe, not the model, said in it. */
function watched(prompt) {
  const earlier = requests.length
  const asked = Date.now()
  const told = (entry) =>
    JSON.stringify(entry.body.messages.filter((message) => message.role !== "system" && message.role !== "assistant"))
  // OpenCode's title request has no tools and quotes a part of the conversation.
  const ours = () =>
    requests.slice(earlier).filter((entry) => (entry.body.tools?.length ?? 0) > 0 && told(entry).includes(prompt))
  const first = (needle) => ours().find((entry) => told(entry).includes(needle))
  const last = () => told(ours().reduce((a, b) => (b.body.messages.length > a.body.messages.length ? b : a)))
  return {
    asked,
    first,
    copies: (needle) => last().split(needle).length - 1,
    last,
    report: (label, needle) => {
      const entry = first(needle)
      console.log(`NOTE ${prompt} ${label} reached the model ${entry ? `${((entry.at - asked) / 1000).toFixed(1)} s` : "never"}`)
    },
  }
}

/** The programs a text shows, as the fences hold them. */
const fences = (text) => [...text.matchAll(/```ts\n([\s\S]*?)\n```/g)].map((match) => match[1])
const textOf = (message) =>
  typeof message.content === "string" ? message.content : (message.content ?? []).map((part) => part.text ?? "").join("")

/** Has the model send one call in a session of its own; what Vibe answered it with, and that session. */
async function answered(a, prompt, call) {
  programs.set(prompt, call)
  const session = await create(a, prompt)
  const earlier = requests.length
  await turn(a, session, prompt)
  // A wake of an earlier session can ask the model in between: only this conversation counts.
  const ours = requests
    .slice(earlier)
    .filter((entry) => entry.body.messages.some((message) => message.role === "user" && textOf(message).includes(prompt)))
  const reply = ours.flatMap((entry) => entry.body.messages).find((message) => message.role === "tool")
  const note = textOf(ours[0].body.messages.findLast((message) => message.role === "user"))
  return { session, text: reply === undefined ? "" : textOf(reply), note }
}

/** A server that records its PID and stays up. */
function server(name) {
  const pidFile = path.join(run, `${name}.pid`)
  fs.writeFileSync(
    path.join(work, name),
    `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
require("node:http").createServer().listen(0)
`,
  )
  const pid = () => (fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, "utf8")) : undefined)
  const alive = () => {
    try {
      return process.kill(pid(), 0)
    } catch {
      return false
    }
  }
  return { pid, alive, stop: () => alive() && process.kill(pid()) }
}

const failed = /Error|error:|"status": ?"error"|is not a tool|nothing ran|Unknown tool/

/** `a` and `b` are two OpenCode processes on one database and one Vibe home. */
const SCENARIOS = {
  async undo(a) {
    const session = await create(a, "undo")
    await turns(a, session, "U-1", "U-2", "U-3")
    checkContext("three turns are in the context once each", "U-3", { "U-1": 1, "U-2": 1, "U-3": 1 })
    check("`env` in vibe-agent.json reaches Vibe", requests.every((entry) => entry.authorization === `Bearer ${PROVIDER_KEY}`))
    await undo(a, session, "U-2")
    await turn(a, session, "U-4")
    checkContext("undone turns leave the context", "U-4", { "U-1": 1, "U-2": 0, "U-3": 0, "U-4": 1 })
    await turn(a, session, "U-5")
    checkContext("and stay out of it", "U-5", { "U-1": 1, "U-2": 0, "U-3": 0, "U-4": 1, "U-5": 1 })
  },
  async "undo-twice"(a) {
    const session = await create(a, "undo-twice")
    await turns(a, session, "O-1", "O-2", "O-3", "O-4")
    await undo(a, session, "O-4")
    await undo(a, session, "O-2")
    await turn(a, session, "O-5")
    checkContext("two undos before one turn", "O-5", { "O-1": 1, "O-2": 0, "O-3": 0, "O-4": 0, "O-5": 1 })
    await undo(a, session, "O-5")
    await turn(a, session, "O-6")
    checkContext("an undo of the turn after them", "O-6", { "O-1": 1, "O-5": 0, "O-6": 1 })
  },
  async compact(a) {
    const session = await create(a, "compact")
    await turns(a, session, "C-1", "C-2")
    const summary = await compact(a, session)
    check("OpenCode stores the summary Vibe's model wrote", /canned-reply-\d+/.test(summary), summary)
    const shown = await turn(a, session, "C-3")
    checkContext("the next turn runs from that summary", "C-3", { [summary.match(/canned-reply-\d+/)?.[0]]: 1, "C-3": 1 })
    check("without a restart notice", !RESTART_NOTICE.test(shown), shown)
  },
  async "undo-compact"(a) {
    const session = await create(a, "undo-compact")
    await turns(a, session, "K-1", "K-2")
    await undo(a, session, "K-2")
    const summary = await compact(a, session)
    check("an undone message is not in the summary", !summary.includes("K-2"), summary)
    await turn(a, session, "K-3")
    checkContext("nor in the next turn", "K-3", { "K-2": 0, "K-3": 1 })
  },
  async "undo-fork"(a) {
    const session = await create(a, "undo-fork")
    await turns(a, session, "F-1", "F-2")
    await undo(a, session, "F-2")
    const fork = ok(await a("POST", `/session/${session}/fork`, {}), "fork").data.id
    const shown = (await messages(a, fork)).filter((message) => message.type === "user").map((message) => message.text)
    await turn(a, fork, "F-3")
    const expected = Object.fromEntries(["F-1", "F-2"].map((text) => [text, shown.includes(text) ? 1 : 0]))
    checkContext("a fork's context is what OpenCode shows in it", "F-3", { ...expected, "F-3": 1 })
  },
  async cancel(a) {
    const answering = await create(a, "cancel-answering")
    const release = await sendHeld(a, answering, "X-1")
    await interrupt(a, answering)
    release()
    const afterAnswering = await turn(a, answering, "X-2")
    check("a turn after a cancelled answer has no restart notice", !RESTART_NOTICE.test(afterAnswering), afterAnswering)

    const unsent = await create(a, "cancel-unsent")
    await send(a, unsent, "Y-1")
    await interrupt(a, unsent)
    const afterUnsent = await turn(a, unsent, "Y-2")
    check("nor has one after a first prompt cancelled at once", !RESTART_NOTICE.test(afterUnsent), afterUnsent)
  },
  async two(a, b) {
    const session = await create(a, "two")
    await turn(a, session, "T-1")
    await turn(b, session, "T-2")
    checkContext("the second process has the first one's turn", "T-2", { "T-1": 1, "T-2": 1 })
    await turn(a, session, "T-3")
    checkContext("the first has the second one's", "T-3", { "T-1": 1, "T-2": 1, "T-3": 1 })
    await turn(b, session, "T-4")
    checkContext("and back again", "T-4", { "T-1": 1, "T-2": 1, "T-3": 1, "T-4": 1 })
  },
  async "two-mid-turn"(a, b) {
    const session = await create(a, "two-mid-turn")
    await turn(a, session, "M-1")
    const release = await sendHeld(a, session, "M-2")
    // Whether the second process waits or is refused depends on what the first has recorded by
    // then, so only the outcome is asserted: no message reaches the model twice, and none is lost.
    const other = settle(b, session, "M-3")
    await sleep(5_000)
    release()
    const { error } = await other
    console.log(`     two-mid-turn: the second process's prompt ${error === undefined ? "ran" : `was refused: ${error}`}`)
    await send(b, session, "M-4")
    // The first process's turn may end after this prompt, so an idle session does not mean it ran.
    await until(() => contextOf("M-4") !== "", "M-4 to reach the model")
    checkContext("a prompt sent while the other process answers repeats nothing", "M-4", { "M-1": 1, "M-2": 1, "M-3": 1, "M-4": 1 })
  },
  async "two-undo"(a, b) {
    const session = await create(a, "two-undo")
    await turns(a, session, "V-1", "V-2")
    await turn(b, session, "V-3")
    await undo(b, session, "V-2")
    await turn(a, session, "V-4")
    checkContext("an undo in one process reaches the other", "V-4", { "V-1": 1, "V-2": 0, "V-3": 0, "V-4": 1 })
  },
  async parallel(a) {
    // Each command records when it started and ended, so an overlap is read off the clock.
    const marks = path.join(run, "parallel-marks.log")
    const script = path.join(run, "sleeper.cjs")
    fs.writeFileSync(
      script,
      `const fs = require("node:fs")
const [name, ms] = process.argv.slice(2)
const mark = (what) => fs.appendFileSync(${JSON.stringify(marks)}, what + " " + name + " " + Date.now() + "\\n")
mark("start")
setTimeout(() => { mark("end"); console.log("slept-" + name) }, Number(ms))
`,
    )
    const calls = [["alpha", 8000], ["bravo", 1000], ["charlie", 3000]]
    const commands = calls.map(([name, ms]) => `node ${slash(script)} ${name} ${ms}`)
    programs.set(
      "P-1",
      `const results = await Promise.all(${JSON.stringify(commands)}.map((command) =>
  tools.mcp_opencode_host.shell({ command })))
console.log(JSON.stringify(results))
return results`,
    )
    const session = await create(a, "parallel")
    const shown = await turn(a, session, "P-1")
    const at = {}
    for (const line of fs.readFileSync(marks, "utf8").trim().split("\n")) {
      const [what, name, time] = line.split(" ")
      ;(at[name] ??= {})[what] = Number(time)
    }
    const ran = fs.readFileSync(marks, "utf8")
    check("each bridged call ran exactly once", ran.match(/^start /gm)?.length === 3, ran)
    const overlap =
      Math.max(...Object.values(at).map((call) => call.start)) < Math.min(...Object.values(at).map((call) => call.end))
    console.log(`NOTE the three bridged calls ${overlap ? "overlapped" : "ran one after another"}`)
    const results = requests.flatMap((entry) => entry.body.messages).filter((message) => message.role === "tool")
    const answered = JSON.stringify(results.at(-1) ?? "")
    const order = calls.map(([name]) => answered.indexOf(`slept-${name}`))
    check("Vibe got each call's own result, in the program's order", order[0] >= 0 && order[0] < order[1] && order[1] < order[2], answered)
    check("OpenCode shows the turn ending with the model's reply", /canned-reply-\d+/.test(shown), shown)
  },
  async "parallel-tool"(a) {
    await listed(a, "Q-1", [["delta", 20_000], ["echo", 20_000]])
  },
  async "parallel-staggered"(a) {
    await listed(a, "Q-2", [["ten", 10_000], ["twentyfive", 25_000], ["forty", 40_000]])
  },
  async "parallel-instant"(a) {
    const { statuses } = await listed(a, "Q-3", [["one", 0], ["two", 0], ["three", 0]])
    check("one reply with all three instant results", statuses.filter((row) => row.endsWith("completed")).length === 3, statuses)
  },
  async "parallel-bound"(a) {
    programs.set(
      "B-1",
      `const run = (command) => tools.mcp_opencode_host.shell({ command })
return JSON.stringify(await Promise.allSettled([run(${JSON.stringify(sleeper("bound-one", 35_000))}), run(${JSON.stringify(sleeper("bound-two", 35_000))})]))`,
    )
    const session = await create(a, "parallel-bound")
    const model = watched("B-1")
    await send(a, session, "B-1")
    await until(() => model.first("slept-bound-two"), "the cancelled call's result", 200_000)
    await sleep(10_000)
    model.report("the program's result", "slept-bound-one")
    model.report("the cancelled call's result", "slept-bound-two")
    console.log(`NOTE B-1 Vibe said: ${model.last().match(/mcp_opencode_host\.shell ran[^"\\]*/)?.[0]}`)
    for (const name of ["bound-one", "bound-two"]) {
      check(`B-1: ${name} reached the model once`, model.copies(`slept-${name}`) === 1, model.last())
    }
    const shown = JSON.stringify(await messages(a, session))
    check("B-1: the turn was not fenced", !RESTART_NOTICE.test(shown) && !shown.includes('"outcome":"failed"'), shown)
    const after = await turn(a, session, "N-1")
    check("B-1: the session answers the next prompt", /canned-reply-\d+/.test(after) && !RESTART_NOTICE.test(after), after)
  },
  async "parallel-mixed"(a) {
    const calls = [
      { tool: "read", input: { path: "no-such-file.txt" } },
      shellCall(sleeper("quick", 0)),
      shellCall(sleeper("exit", 0, 3)),
      shellCall(sleeper("slow", 20_000)),
    ]
    programs.set("M-X", `return ${bridged(calls)}`)
    const session = await create(a, "parallel-mixed")
    const model = watched("M-X")
    await turn(a, session, "M-X")
    await until(() => ["quick", "exit", "slow"].every((name) => model.first(`slept-${name}`)), "every result", 100_000)
    await sleep(5_000)
    const reply = model.first("[1/4] read:")
    check("M-X: the list was answered", reply !== undefined, model.last())
    model.report("the reply", "[1/4] read:")
    console.log(`NOTE M-X statuses: ${model.last().match(/\[\d+\/\d+\] [a-z]+: [a-z ]+/g)?.join(", ")}`)
    console.log(`NOTE M-X reply: ${model.last().slice(model.last().indexOf("[1/4]"), model.last().indexOf("[1/4]") + 900)}`)
    check("M-X: the reply did not wait for the bound", reply.at - model.asked < 30_000, reply.at - model.asked)
    for (const name of ["quick", "exit", "slow"]) {
      model.report(name, `slept-${name}`)
      check(`M-X: ${name} reached the model once`, model.copies(`slept-${name}`) === 1, model.last())
    }
  },
  async "parallel-approval"(a) {
    programs.set("A-1", `return ${bridged([shellCall(sleeper("free", 0)), shellCall(sleeper("needs-approval", 0))])}`)
    const session = await create(a, "parallel-approval")
    const model = watched("A-1")
    await send(a, session, "A-1")
    const ask = await until(async () => (await a("GET", `/session/${session}/permission`)).data?.[0], "the ask")
    await until(() => model.first("[2/2] shell:"), "the reply", 100_000)
    model.report("the reply", "[2/2] shell:")
    console.log(`NOTE A-1 statuses: ${model.last().match(/\[\d+\/\d+\] shell: [a-z ]+/g)?.join(", ")}`)
    await sleep(Math.max(0, 55_000 - (Date.now() - model.asked)))
    check("A-1: no result before the approval", model.first("slept-needs-approval") === undefined, model.last())
    console.log(`NOTE A-1 approved at ${((Date.now() - model.asked) / 1000).toFixed(1)} s`)
    ok(await a("POST", `/session/${session}/permission/${ask.id}/reply`, { decision: "once" }), "approve")
    await until(() => model.first("slept-needs-approval"), "the approved result", 100_000)
    await sleep(10_000)
    model.report("the approved result", "slept-needs-approval")
    for (const name of ["free", "needs-approval"]) {
      check(`A-1: ${name} reached the model once`, model.copies(`slept-${name}`) === 1, model.last())
    }
  },
  async "parallel-stop"(a) {
    const mark = path.join(run, "stop-mark.txt")
    const script = path.join(run, "survivor.cjs")
    fs.writeFileSync(
      script,
      `setTimeout(() => { require("node:fs").writeFileSync(${JSON.stringify(mark)}, "ran"); console.log("slept-survivor") }, 25000)`,
    )
    programs.set(
      "S-1",
      `await tools.mcp_opencode_host.parallel({ calls: ${JSON.stringify([shellCall(sleeper("before", 0)), shellCall(`node ${slash(script)}`)])} })
return await tools.mcp_opencode_host.shell({ command: ${JSON.stringify(sleeper("holding", 40_000))} })`,
    )
    const session = await create(a, "parallel-stop")
    const model = watched("S-1")
    await send(a, session, "S-1")
    await sleep(10_000)
    await interrupt(a, session)
    console.log(`NOTE S-1 stopped at ${((Date.now() - model.asked) / 1000).toFixed(1)} s`)
    await sleep(40_000)
    console.log(`NOTE S-1 the command ${fs.existsSync(mark) ? "finished after the stop" : "did not finish"}`)
    model.report("the command's result, without a new prompt", "slept-survivor")
    const shown = await messages(a, session)
    console.log(`NOTE S-1 OpenCode's messages, newest first: ${shown.map((m) => `${m.type}${m.outcome ? `(${m.outcome})` : ""}${m.metadata?.source ? `[${m.metadata.source}]` : ""}`).join(", ")}`)
    await turn(a, session, "S-2")
    model.report("the command's result, after a new prompt", "slept-survivor")
    console.log(`NOTE S-1 copies in the last context: before ${model.copies("slept-before")}, survivor ${model.copies("slept-survivor")}`)
    console.log(`NOTE S-1 last context: ${model.last().slice(-1500)}`)
  },
  async examples(a) {
    const show = (label, text) => console.log(`NOTE ${label}: ${JSON.stringify(text).slice(0, 500)}`)
    const runs = async (label, code) => {
      const answer = await answered(a, label, code)
      show(label, answer.text)
      check(`${label} returned a result`, answer.text !== "" && answer.text !== "null" && !failed.test(answer.text), answer.text)
      return answer
    }
    const first = await runs("E-0", "async function main() {\n  return 'ready'\n}")
    console.log(`NOTE the note Vibe's model read:\n${first.note}`)
    const shown = fences(first.note)
    check("the note shows two programs", shown.length === 2, first.note)
    for (const [index, code] of shown.entries()) await runs(`E-note-${index + 1}`, code)

    const skill = fences(fs.readFileSync(path.join(plugin, "skills/vibe-agent-host-tools/SKILL.md"), "utf8").replaceAll("\r\n", "\n"))
    check("SKILL.md shows eight programs", skill.length === 8, skill.length)
    const [glob, both, background, persistent, list, cancel, delegate, lookup] = skill
    const kept = server("server.js")
    await runs("E-skill-1", glob)
    await runs("E-skill-2", both)
    await runs("E-skill-3", background)
    await runs("E-skill-4", persistent)
    await until(() => kept.pid(), "the server's PID")
    await sleep(3_000)
    check("the persistent server is running", kept.alive(), kept.pid())
    kept.stop()
    await runs("E-skill-7", delegate)
    await runs("E-skill-8", lookup)

    // Stopping a background command, in the session that started it.
    const mark = path.join(run, "cancel-mark.txt")
    fs.writeFileSync(
      path.join(work, "slow.cjs"),
      `setTimeout(() => { require("node:fs").writeFileSync(${JSON.stringify(mark)}, "ran") }, 30000)`,
    )
    programs.set("E-start", 'async function main() {\n  return await tools.mcp_opencode_host.shell({ command: "node slow.cjs", background: true })\n}')
    const session = await create(a, "cancel-example")
    const model = watched("E-start")
    await turn(a, session, "E-start")
    const inSession = async (prompt, code) => {
      programs.set(prompt, code)
      const earlier = requests.length
      await turn(a, session, prompt)
      const replies = requests.slice(earlier).flatMap((entry) => entry.body.messages).filter((message) => message.role === "tool")
      return textOf(replies.at(-1) ?? {})
    }
    const listed = await inSession("E-list", list)
    show("E-skill-5", listed)
    const job = listed.match(/\\?"id\\?":\s*\\?"([^"\\]+)/)?.[1]
    check("the list names the running command", job !== undefined, listed)
    const cancelled = await inSession("E-cancel", cancel.replace("JOB_ID", job))
    show("E-skill-6", cancelled)
    check("the cancel answered 204", cancelled.includes("204"), cancelled)
    await sleep(35_000)
    check("the cancelled command did not finish", !fs.existsSync(mark), "it wrote its mark")
    await turn(a, session, "E-after")
    console.log(`NOTE after the cancel Vibe's model read: ${model.last().match(/<background-result kind=[^]{0,500}/)?.[0]}`)
  },
  async mistakes(a) {
    const host = "tools.mcp_opencode_host"
    const program = (body) => `async function main() {\n  ${body}\n}`
    const cases = {
      "W-top": { name: "mcp_opencode_host.shell", arguments: { command: "echo top" } },
      "W-bare": `return await ${host}.shell({ command: "echo bare" })`,
      "W-prefixed": program(`return await ${host}.parallel({ calls: [{ tool: "mcp_opencode_host.shell", input: { command: "echo prefixed" } }] })`),
      "W-array": program(`return await ${host}.parallel([{ tool: "shell", input: { command: "echo array" } }])`),
      "W-noinput": program(`return await ${host}.parallel({ calls: [{ tool: "shell" }] })`),
      "W-flat": program(`return await ${host}.parallel({ calls: [{ tool: "shell", command: "echo flat" }] })`),
      "W-nested": program(`return await ${host}.parallel({ calls: [{ tool: "parallel", input: { calls: [] } }] })`),
      "W-noreturn": program(`await ${host}.shell({ command: "echo noreturn" })`),
      "W-unknown": program(`return await ${host}.webfetch({ url: "x" })`),
    }
    for (const [label, call] of Object.entries(cases)) {
      const answer = await answered(a, label, call)
      console.log(`NOTE ${label}: ${JSON.stringify(answer.text).slice(0, 600)}`)
      check(`${label} got a reply`, answer.text !== "", "no tool message")
    }
  },
  async subagent(a) {
    const host = "tools.mcp_opencode_host"
    const delegate = (prompt) =>
      `async function main() {\n  return await ${host}.subagent({ agent: "general", description: "child probe", prompt: "${prompt}" })\n}`
    const calls = [shellCall(sleeper("five", 5_000)), shellCall(sleeper("fifteen", 15_000))]
    programs.set("KID-W", `async function main() {\n  return await ${host}.parallel({ calls: ${JSON.stringify(calls)} })\n}`)
    const held = server("held.js")
    programs.set("KID-S", `async function main() {\n  return await ${host}.shell({ command: "node held.js", persistent: true })\n}`)
    for (const [parent, child] of [["PAR-W", "KID-W"], ["PAR-S", "KID-S"]]) {
      programs.set(parent, delegate(child))
      const session = await create(a, parent)
      const model = watched(parent)
      const earlier = requests.length
      await turn(a, session, parent)
      const report = () => model.first('kind=\\"subagent\\"')
      await until(report, `the report of ${child}`, 150_000)
      const after = ((report().at - model.asked) / 1000).toFixed(1)
      console.log(`NOTE ${child}: the report reached the parent ${after} s after the parent's prompt`)
      if (child === "KID-W") {
        const kid = (needle) => requests.slice(earlier).find((entry) => JSON.stringify(entry.body.messages.filter((m) => m.role !== "system" && m.role !== "assistant")).includes(needle) && JSON.stringify(entry.body.messages).includes("KID-W"))
        const results = ["slept-five", "slept-fifteen"].map((needle) => kid(needle)?.at)
        console.log(`NOTE KID-W results reached the child at ${results.map((at) => at && ((at - model.asked) / 1000).toFixed(1))} s`)
        check("the report came after both results", results.every((at) => at !== undefined && at <= report().at), results)
      } else {
        check("the report did not wait for the persistent server", held.alive(), held.pid())
        held.stop()
        await sleep(2_000)
        check("the server was stopped by its PID", !held.alive(), held.pid())
      }
      await sleep(5_000)
    }
  },
  // A foreground command past the 45 s answer, and a prompt the user sends while it still runs.
  async "single-slow"(a) {
    const marks = path.join(run, "single-marks.log")
    const script = path.join(run, "single.cjs")
    fs.writeFileSync(
      script,
      `const fs = require("node:fs")
const mark = (what) => fs.appendFileSync(${JSON.stringify(marks)}, what + " " + Date.now() + "\\n")
mark("start")
setTimeout(() => { mark("end"); console.log("slept-single") }, 60000)
`,
    )
    programs.set("ONE-1", `async function main() {\n  return await tools.mcp_opencode_host.shell({ command: ${JSON.stringify(`node ${slash(script)}`)} })\n}`)
    const session = await create(a, "single-slow")
    const model = watched("ONE-1")
    await send(a, session, "ONE-1")
    await sleep(50_000)
    const sent = Date.now()
    await send(a, session, "ONE-2")
    await until(() => model.first("ONE-2") && model.first("slept-single"), "the prompt and the result", 200_000)
    await sleep(10_000)
    const at = Object.fromEntries(fs.readFileSync(marks, "utf8").trim().split("\n").map((line) => line.split(" ")))
    const since = (time) => `${((time - model.asked) / 1000).toFixed(1)} s`
    const early = model.first("Still running") ?? model.first("still running")
    console.log(`NOTE SS command started ${since(at.start)}, ended ${since(Number(at.end))}`)
    console.log(`NOTE SS early answer reached the model ${early ? since(early.at) : "never"}: ${early ? model.last().match(/[^"]{0,120}[Ss]till running[^"]{0,260}/)?.[0] : ""}`)
    console.log(`NOTE SS the prompt sent at ${since(sent)} reached the model ${since(model.first("ONE-2").at)}, ${model.first("ONE-2").at < Number(at.end) ? "BEFORE" : "AFTER"} the command ended`)
    console.log(`NOTE SS the result reached the model ${since(model.first("slept-single").at)}`)
    check("SS: the result reached the model once", model.copies("slept-single") === 1, model.last())
    check("SS: the command ran once", fs.readFileSync(marks, "utf8").match(/^start /gm)?.length === 1, at)
  },
  // Calls OpenCode cannot move to the background, approved after the 45 s answer. Several, because
  // the result has to reach the request that follows the step, and that is a matter of timing.
  async "slow-read"(a) {
    const runs = []
    for (const index of [1, 2, 3, 4]) {
      const file = path.join(work, `needs-approval-${index}.txt`)
      fs.writeFileSync(file, `late-word-${index}\n`)
      const prompt = `LR-${index}`
      programs.set(prompt, `return await tools.mcp_opencode_host.read({ path: ${JSON.stringify(slash(file))} })`)
      const session = await create(a, prompt)
      const model = watched(prompt)
      await send(a, session, prompt)
      const ask = await until(async () => (await a("GET", `/session/${session}/permission`)).data?.[0], "the ask")
      runs.push({ index, session, model, ask })
    }
    for (const { index, session, model, ask } of runs) {
      await sleep(Math.max(0, 55_000 - (Date.now() - model.asked)))
      ok(await a("POST", `/session/${session}/permission/${ask.id}/reply`, { decision: "once" }), "approve")
      await until(() => model.first(`late-word-${index}`), "the approved result", 60_000)
      model.report("the approved result", `late-word-${index}`)
    }
    await sleep(5_000)
    for (const { index, model } of runs) {
      check(`LR-${index}: the result reached the model once`, model.copies(`late-word-${index}`) === 1, model.last())
    }
  },
  async "slow-subagent"(a) {
    programs.set("KID-L", `return ${bridged([shellCall(sleeper("long", 55_000))])}`)
    programs.set("PAR-L", `return await tools.mcp_opencode_host.subagent({ agent: "general", description: "slow child", prompt: "KID-L" })`)
    const session = await create(a, "slow-subagent")
    const model = watched("PAR-L")
    await send(a, session, "PAR-L")
    await until(() => model.first('state=\\"completed\\"'), "the subagent's report", 150_000)
    model.report("the subagent's report", 'state=\\"completed\\"')
    await sleep(5_000)
  },
  // A steer sent before Vibe shows anything: the plugin cancels at the first sign of the turn.
  async "steer-early"(a) {
    const session = await create(a, "steer-early")
    let release
    held.set("ST-1", new Promise((resolve) => (release = resolve)))
    await send(a, session, "ST-1")
    await until(() => contextOf("ST-1"), "the request")
    ok(await a("POST", `/session/${session}/prompt`, { text: "ST-2", delivery: "steer" }), "steer")
    held.delete("ST-1")
    release()
    await until(async () => contextOf("ST-2") && idle(await messages(a, session)), "the steer's answer", 30_000)
  },
  async "two-compact"(a, b) {
    const session = await create(a, "two-compact")
    await turn(a, session, "W-1")
    await turn(b, session, "W-2")
    const summary = await compact(a, session)
    await turn(b, session, "W-3")
    // The start of the summary, escaped the way the recorded context is.
    const opening = JSON.stringify(summary.trim().slice(0, 60)).slice(1, -1)
    check("a compaction in one process reaches the other", contextOf("W-3").includes(opening), `${opening} not in ${contextOf("W-3")}`)
  },
  // A real vibe-acp frozen while it answers session/load. Only processes under this run's
  // OpenCode server are touched, found by their path inside that process tree.
  async "frozen-load"(a) {
    writeSettings({ timeouts: { load: FROZEN_LOAD_SECONDS } })
    const hold = suspendedSet()
    try {
      const { session, spare } = await frozenSession(a, "frozen-load", "FL-1", "FL-2")
      const mark = lineCount()
      await send(a, session, "FL-3")
      await waitForNote(
        (note) => note.event === "child.adopted" && note.data?.sessionID === session,
        "the spare's adoption",
        { from: mark, timeoutMs: 30_000 },
      )
      await hold.suspend(spare)
      console.log(`NOTE frozen-load suspended vibe-acp ${spare} before session/load was answered`)
      const { list, error } = await waitTurn(a, session, "FL-3", 120_000)
      check("frozen-load: the turn did not fail", error === undefined, error)
      const answer = JSON.stringify(list)
      check("frozen-load: the answer appears", /canned-reply-\d+/.test(answer), answer.slice(0, 300))
      const notes = notesSince(mark)
      const restarts = notes.filter((note) => note.event === "step.restart" && note.data?.sessionID === session)
      check(
        "frozen-load: exactly one restart, on the load step",
        restarts.length === 1 && restarts[0].data?.step === "load",
        JSON.stringify(restarts),
      )
      const adopted = notes.find((note) => note.event === "child.adopted" && note.data?.sessionID === session)
      const loaded = notes.find((note) => note.event === "session.loaded" && note.data?.sessionID === session)
      if (adopted !== undefined && restarts[0] !== undefined && loaded !== undefined) {
        const limit = (Date.parse(restarts[0].at) - Date.parse(adopted.at)) / 1000
        const reopen = (Date.parse(loaded.at) - Date.parse(restarts[0].at)) / 1000
        console.log(
          `NOTE frozen-load: load limit fired ${limit.toFixed(1)} s after adoption; the same session reopened ${reopen.toFixed(1)} s after the restart`,
        )
      }
      check(
        "frozen-load: the same Vibe session was reopened, not a new one",
        notes.some((note) => note.event === "session.loaded" && note.data?.sessionID === session) &&
          !notes.some(
            (note) => ["session.created", "session.restarted"].includes(note.event) && note.data?.sessionID === session,
          ),
        JSON.stringify(notes.map((note) => note.event)),
      )
      const alive = await alivePids([spare])
      check("frozen-load: the frozen process is gone", alive.length === 0, `alive: ${JSON.stringify(alive)}`)
      checkContext(
        "frozen-load: the model got the new message once and the earlier turns once each",
        "FL-3",
        { "FL-1": 1, "FL-2": 1, "FL-3": 1 },
      )
    } finally {
      await hold.release()
      writeSettings()
    }
  },
  // The replacement of a frozen load is frozen as well: one restart, then the message fails unsent.
  async "frozen-twice"(a) {
    writeSettings({ timeouts: { load: FROZEN_LOAD_SECONDS } })
    const hold = suspendedSet()
    try {
      const { session, spare } = await frozenSession(a, "frozen-twice", "FX-1", "FX-2")
      const mark = lineCount()
      const beforeRequests = requests.length
      await send(a, session, "FX-3")
      await waitForNote(
        (note) => note.event === "child.adopted" && note.data?.sessionID === session,
        "the spare's adoption",
        { from: mark, timeoutMs: 30_000 },
      )
      await hold.suspend(spare)
      // Adoption warms the replacement straight away; remember it while it warms.
      let replacement
      await until(async () => {
        replacement = (await rootsUnder(serverPids[0])).find((entry) => entry.pid !== spare)
        return replacement
      }, "the replacement spare", 15_000)
      const restart = await waitForNote(
        (note) => note.event === "step.restart" && note.data?.sessionID === session,
        "the first limit's restart",
        { from: mark, timeoutMs: 90_000 },
      )
      check("frozen-twice: the first limit was the load step", restart.data?.step === "load", JSON.stringify(restart))
      await hold.suspend(replacement.pid)
      console.log(
        `NOTE frozen-twice suspended ${spare} and replacement ${replacement.pid}; first limit was ${restart.data?.step}`,
      )
      const { list, error } = await waitTurn(a, session, "FX-3", 180_000)
      check("frozen-twice: the message failed", error !== undefined, JSON.stringify(list).slice(0, 400))
      const said = error ?? ""
      console.log(`NOTE frozen-twice error: ${said}`)
      check(
        "frozen-twice: the error names the step and says the message was not sent",
        /loading the saved session took longer than \d+ s, twice, so your message was not sent/.test(said),
        said,
      )
      check(
        "frozen-twice: nothing reached the model",
        requests.length === beforeRequests && contextOf("FX-3") === "",
        `requests ${beforeRequests} -> ${requests.length}`,
      )
      const notes = notesSince(mark)
      const restarts = notes.filter((note) => note.event === "step.restart" && note.data?.sessionID === session)
      const adoptions = notes.filter((note) => note.event === "child.adopted" && note.data?.sessionID === session)
      check("frozen-twice: only one restart happened", restarts.length === 1, JSON.stringify(restarts))
      check("frozen-twice: no third process served the message", adoptions.length === 2, JSON.stringify(adoptions))
      if (replacement !== undefined) {
        await until(
          async () => (await alivePids([spare, replacement.pid])).length === 0,
          "both frozen processes to be gone",
          10_000,
        )
      }
      console.log(`NOTE frozen-twice processes left after the failure: ${JSON.stringify((await rootsUnder(serverPids[0])).map((entry) => entry.pid))}`)
      const after = await settle(a, session, "FX-4", 120_000)
      check(
        "frozen-twice: the next message works",
        after.error === undefined && /canned-reply-\d+/.test(JSON.stringify(after.list)),
        `${after.error} ${JSON.stringify(after.list).slice(0, 300)}`,
      )
      const context = contextOf("FX-4")
      const counts = Object.fromEntries(["FX-1", "FX-2", "FX-3", "FX-4"].map((text) => [text, context.split(text).length - 1]))
      console.log(`NOTE frozen-twice context counts after the next message: ${JSON.stringify(counts)}`)
      check("frozen-twice: the next message reached the model once", counts["FX-4"] === 1, JSON.stringify(counts))
    } finally {
      await hold.release()
      writeSettings()
    }
  },
  // A real vibe-acp frozen while it answers the _rewind/to of a staged undo.
  async "frozen-undo"(a) {
    writeSettings({ timeouts: { history: FROZEN_HISTORY_SECONDS } })
    const hold = suspendedSet()
    try {
      const session = await create(a, "frozen-undo")
      await turns(a, session, "FR-1", "FR-2", "FR-3")
      await undo(a, session, "FR-3")
      const before = (await rootsUnder(serverPids[0])).map((entry) => entry.pid)
      const mark = lineCount()
      await send(a, session, "FR-4")
      await waitForNote(
        (note) => note.event === "child.started" && note.data?.sessionID === session,
        "the undo's branch child",
        { from: mark, timeoutMs: 30_000 },
      )
      let branch
      await until(async () => {
        const roots = await rootsUnder(serverPids[0])
        branch = roots.find((entry) => !before.includes(entry.pid))
        return branch
      }, "the undo branch child's PID", 15_000)
      const replayAnswer = await waitForNote(
        (note) => note.event === "session.trust" && note.data?.sessionID === session,
        "the replayed session's answer",
        { from: mark, timeoutMs: 90_000 },
      )
      const suspendedAt = Date.now()
      await hold.suspend(branch.pid)
      console.log(
        `NOTE frozen-undo suspended vibe-acp ${branch.pid} ${Date.now() - Date.parse(replayAnswer.at)} ms after the replay answer, before _rewind/to was answered`,
      )
      const { list, error } = await waitTurn(a, session, "FR-4", 120_000)
      check("frozen-undo: the turn did not fail", error === undefined, error)
      const answer = JSON.stringify(list)
      check("frozen-undo: the answer appears", /canned-reply-\d+/.test(answer), answer.slice(0, 300))
      const notes = notesSince(mark)
      const restarts = notes.filter((note) => note.event === "step.restart" && note.data?.sessionID === session)
      check(
        "frozen-undo: exactly one restart, on the history step",
        restarts.length === 1 && restarts[0].data?.step === "history",
        JSON.stringify(restarts),
      )
      const loaded = notes.find((note) => note.event === "session.trust" && note.data?.sessionID === session)
      const rewound = notes.find((note) => note.event === "session.rewound" && note.data?.sessionID === session)
      if (restarts[0] !== undefined && rewound !== undefined) {
        const waited = (Date.parse(restarts[0].at) - suspendedAt) / 1000
        const finish = (Date.parse(rewound.at) - Date.parse(restarts[0].at)) / 1000
        console.log(
          `NOTE frozen-undo: history limit fired about ${waited.toFixed(1)} s after suspension, ${((Date.parse(rewound.at) - Date.parse(loaded.at)) / 1000).toFixed(1)} s after the replay answer; the undo finished ${finish.toFixed(1)} s after the restart`,
        )
      }
      check(
        "frozen-undo: the undo finished from the saved session",
        notes.some((note) => note.event === "session.rewound" && note.data?.sessionID === session) &&
          !notes.some((note) => note.event === "session.rewind.failed"),
        JSON.stringify(notes.map((note) => note.event)),
      )
      const alive = await alivePids([branch.pid])
      check("frozen-undo: the frozen process is gone", alive.length === 0, `alive: ${JSON.stringify(alive)}`)
      checkContext("frozen-undo: the undone turn is out and the new message is in once", "FR-4", {
        "FR-1": 1,
        "FR-2": 1,
        "FR-3": 0,
        "FR-4": 1,
      })
    } finally {
      await hold.release()
      writeSettings()
    }
  },
}

/**
 * Creates a session, runs its two setup turns, then ends every Vibe child under this run's
 * OpenCode server except the spare warmed when the session adopted its child. Answers the
 * session and that spare's PID. The spare is the newest Vibe process the turns spawned.
 */
async function frozenSession(a, title, ...texts) {
  const session = await create(a, title)
  const before = (await rootsUnder(serverPids[0])).map((entry) => entry.pid)
  for (const text of texts) await turn(a, session, text)
  const after = await rootsUnder(serverPids[0])
  const added = after
    .filter((entry) => !before.includes(entry.pid))
    .sort((left, right) => (left.created ?? 0) - (right.created ?? 0))
  if (added.length === 0) throw new Error(`${title}: the turns spawned no Vibe process`)
  const spare = added.at(-1).pid
  for (const entry of after) if (entry.pid !== spare) await killTree(entry.pid)
  await until(async () => {
    const roots = (await rootsUnder(serverPids[0])).map((entry) => entry.pid)
    return roots.length === 1 && roots[0] === spare
  }, `only the spare ${spare} under the server`, 15_000)
  return { session, spare }
}

// ------------------------------------------------------------------ the run

// Each once: a scenario finds its requests by its message texts, which a repeat would share.
const chosen = [...new Set(args.only?.split(",") ?? Object.keys(SCENARIOS))]
for (const name of chosen) if (!(name in SCENARIOS)) throw new Error(`no scenario "${name}": ${Object.keys(SCENARIOS)}`)
// One after the other: two runtimes that create one Vibe profile at the same moment collide.
const a = await start(0)
const b = await start(1)
// One at a time: sessions that open together write one Vibe profile, and on Windows a write can
// then fail with "cannot write config file", which says nothing about the scenario.
for (const name of chosen) {
  const started = Date.now()
  created.length = 0
  try {
    await SCENARIOS[name](a, b)
    for (const session of created) await checkPrompted(a, name, session)
  } catch (error) {
    check(`${name} ran to its end`, false, error.message)
  }
  console.log(`--- ${name} done in ${Math.round((Date.now() - started) / 1000)} s`)
}
stop()
if (failures > 0 || args.keep) console.log(`the run is kept in ${run}`)
else await fs.promises.rm(run, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
console.log(failures === 0 ? "every check passed" : `${failures} checks failed`)
process.exit(failures === 0 ? 0 : 1)
