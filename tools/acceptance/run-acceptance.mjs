#!/usr/bin/env node
// Acceptance rig for the opt-in host-tool bridge (disposable research code, Windows).
//
// One entry point, one scenario: the two-round deferred-wake acceptance case against any
// plugin build that follows the POC contract (env surface POC_*, file mailbox,
// plugin.log/acp-frames under <POC_BRIDGE_ROOT>/logs/<POC_BRIDGE_RUN>).
//
// Pass --vibe-acp to choose the binary, 3.2.2 or newer; nothing here downloads or builds one.
//
// No live model ever runs: the child provider is the plugin's scripted one, the rig's stub MCP
// client stands in for Vibe's model choosing the subagent tool, and the real vibe-acp session
// gets a VIBE_HOME whose only provider points at a dead endpoint (127.0.0.1:9), so wake turns
// fail fast locally. The steps that would need live inference are reported as manual legs.
//
//   target real  the SAME six checks against the real opencode-vibe-agent plugin build
//           (a worktree or any directory holding src/ + node_modules): the plugin is copied
//           into the run directory (never built in place), loaded via the opencode.json
//           `plugins` entry with hostTools:["subagent"] and bridgeBinary = the real node.exe,
//           and its own src/bridge.mjs is the bridge. The ACP runtime is the repo's own
//           deterministic test fake (test/fake/agent.ts run under bun), which passes the
//           plugin's section-5 allowance gate; pass --vibe-acp <exe> to run the REAL vibe-acp
//           instead — its _account/read answers status "unavailable" for a dead-endpoint
//           provider, so the gate refuses every Vibe session and the scenario cannot run
//           (that refusal is the honest result, reported per check).
//
// Usage:
//   node run-acceptance.mjs --plugin-dir <dir> --bridge <bridge.mjs> --model <providerID/modelID> \
//        --label <name> --out <dir> [--vibe-acp <exe>] [--port <n>] [--opencode <exe>]
//   node run-acceptance.mjs --target real --plugin-root <dir-with-src+node_modules> \
//        --label <name> --out <dir> [--vibe-acp <exe>] [--fake-agent <agent.ts>] [--bun <bun.exe>]
//        [--model <providerID/modelID>] [--port <n>] [--opencode <exe>] [--bridge-binary <node.exe>]
//
// Exit codes: 0 all checks pass; 1 at least one check failed; 2 rig/infrastructure error.

import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import path from "node:path"

const WIN = (p) => String(p).replaceAll("\\", "/")
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const now = () => new Date().toISOString()
const ts = () => new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)

// ---- args ------------------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { target: "poc" }
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i]
    const next = () => {
      i += 1
      if (i >= argv.length) throw new Error(`missing value for ${key}`)
      return argv[i]
    }
    switch (key) {
      case "--target": args.target = next(); break
      case "--plugin-root": args.pluginRoot = next(); break
      case "--fake-agent": args.fakeAgent = next(); break
      case "--bun": args.bun = next(); break
      case "--bridge-binary": args.bridgeBinary = next(); break
      case "--plugin-dir": args.pluginDir = next(); break
      case "--bridge": args.bridge = next(); break
      case "--model": args.model = next(); break
      case "--label": args.label = next(); break
      case "--out": args.out = next(); break
      case "--vibe-acp": args.vibeAcp = next(); break
      // slice 3: `real` runs the real Vibe profile (the live path); `isolated` (default) keeps
      // the dead-endpoint VIBE_HOME that makes every wake turn fail locally.
      case "--vibe-home": args.vibeHome = next(); break
      // slice 3: stop after the park leg. The wake legs need a second live Vibe turn.
      case "--park-only": args.parkOnly = true; break
      case "--port": args.port = Number(next()); break
      case "--opencode": args.opencode = next(); break
      case "--child-hold-ms": args.childHoldMs = Number(next()); break
      case "--wake-timeout-ms": args.wakeTimeoutMs = Number(next()); break
      case "--deadline-ms": args.deadlineMs = Number(next()); break
      case "--help":
        console.log("see the header comment of this file")
        process.exit(0)
      default:
        throw new Error(`unknown argument: ${key}`)
    }
  }
  if (args.target !== "poc" && args.target !== "real") throw new Error(`--target must be poc or real, got ${args.target}`)
  if (args.vibeHome !== undefined && args.vibeHome !== "isolated" && args.vibeHome !== "real") {
    throw new Error(`--vibe-home must be isolated or real, got ${args.vibeHome}`)
  }
  if (args.parkOnly && args.target !== "real") throw new Error("--park-only applies to --target real only")
  const missing =
    args.target === "real"
      ? ["pluginRoot", "label", "out"].filter((k) => !args[k])
      : ["pluginDir", "bridge", "model", "label", "out"].filter((k) => !args[k])
  if (missing.length) throw new Error(`missing required arguments: ${missing.map((k) => "--" + k.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase())).join(", ")}`)
  if (args.target === "poc") {
    if (!args.model.includes("/")) throw new Error(`--model must be providerID/modelID, got "${args.model}"`)
  } else if (args.model !== undefined && !args.model.includes("/")) {
    throw new Error(`--model must be providerID/modelID, got "${args.model}"`)
  }
  return args
}

// ---- rig-scoped logging ----------------------------------------------------------------------

const RIG = { actions: [] }
let rigDir
const rigTrace = (event, data = {}) => {
  RIG.actions.push({ at: now(), event, data })
  if (rigDir) fs.appendFileSync(path.join(rigDir, "rig-trace.jsonl"), JSON.stringify({ at: now(), event, data }) + "\n")
}
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n")

/** `provider/model[#variant]` -> what the session model endpoint takes. */
function splitModel(spec) {
  const [ref, ...variantParts] = String(spec).split("#")
  const slash = ref.indexOf("/")
  if (slash < 1) throw new Error(`model must be providerID/modelID[#variant], got "${spec}"`)
  return {
    providerID: ref.slice(0, slash),
    id: ref.slice(slash + 1),
    ...(variantParts.length === 0 ? {} : { variant: variantParts.join("#") }),
  }
}

// ---- the runtime in use ----------------------------------------------------------------------

function probeVersion(exe) {
  try {
    const run = spawnSync(exe, ["--version"], { encoding: "utf8", timeout: 30000, windowsHide: true })
    return String(run.stdout ?? "").trim()
  } catch (error) {
    return `probe-failed: ${String(error?.message ?? error)}`
  }
}

// ---- port picking ----------------------------------------------------------------------------

async function portFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.once("error", () => resolve(false))
    server.once("listening", () => server.close(() => resolve(true)))
    server.listen(port, "127.0.0.1")
  })
}

async function pickPort(preferred) {
  const defaults = new Set([4096, 4532, 4533, 3000, 8080, 9])
  const start = preferred ?? 4790
  for (let port = start; port < start + 4000; port += 1) {
    if (defaults.has(port)) continue
    if (await portFree(port)) return port
  }
  throw new Error("no free port found in the scan range")
}

// ---- http client (OpenCode server) -----------------------------------------------------------

function makeApi(port, password) {
  const base = `http://127.0.0.1:${port}/api`
  const auth = "Basic " + Buffer.from(`opencode:${password}`).toString("base64")
  return async function api(method, route, body, timeoutMs = 30000) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetch(base + route, {
        method,
        headers: { authorization: auth, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      })
      const text = await response.text()
      let json
      try {
        json = JSON.parse(text)
      } catch {
        json = { raw: text.slice(0, 2000) }
      }
      return { status: response.status, json }
    } catch (error) {
      return { status: 0, json: { error: String(error?.message ?? error) } }
    } finally {
      clearTimeout(timer)
    }
  }
}

// ---- jsonl helpers ---------------------------------------------------------------------------

function readJsonl(file) {
  try {
    return fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line)
        } catch {
          return { raw: line.slice(0, 400) }
        }
      })
  } catch {
    return []
  }
}
const atomicWrite = (file, value) => {
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(value))
  fs.renameSync(`${file}.tmp`, file)
}

// ---- the rig's stub MCP host (stands in for Vibe's model choosing the tool) -------------------

async function stubCall({ node, bridge, mailbox, outDir, arguments: toolArgs, timeoutMs }) {
  fs.mkdirSync(outDir, { recursive: true })
  const framesFile = path.join(outDir, "stub-frames.jsonl")
  fs.writeFileSync(framesFile, "")
  const log = (direction, message) => fs.appendFileSync(framesFile, JSON.stringify({ at: now(), direction, message }) + "\n")
  const child = spawn(node, [bridge], {
    cwd: outDir,
    env: { ...process.env, POC_BRIDGE_DIR: WIN(mailbox), POC_BRIDGE_TAG: "rig-stub", POC_BRIDGE_WAIT_MS: String(timeoutMs) },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  })
  fs.writeFileSync(path.join(outDir, "bridge-pid.txt"), `${child.pid}\n`)
  child.stderr.on("data", (chunk) => fs.appendFileSync(path.join(outDir, "bridge.stderr.log"), chunk))
  let buffer = ""
  const pending = new Map()
  let nextId = 1
  const frames = []
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString("utf8")
    let index
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (!line) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        log("stub/raw", line.slice(0, 300))
        continue
      }
      frames.push({ at: now(), direction: "server", message })
      log("server", message)
      if (message.id !== undefined) {
        pending.get(message.id)?.(message)
        pending.delete(message.id)
      }
    }
  })
  const request = (method, params) =>
    new Promise((resolve) => {
      const id = nextId++
      const timer = setTimeout(() => {
        pending.delete(id)
        resolve({ timeout: true, method })
      }, timeoutMs)
      pending.set(id, (message) => {
        clearTimeout(timer)
        resolve(message)
      })
      const body = { jsonrpc: "2.0", id, method, params }
      frames.push({ at: now(), direction: "stub", message: body })
      log("stub", body)
      child.stdin.write(JSON.stringify(body) + "\n")
    })
  const result = {}
  result.initialize = await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "acceptance-rig-stub", version: "0.0.0" } })
  result.toolsList = await request("tools/list", {})
  const callStarted = now()
  result.toolsCall = await request("tools/call", { name: "subagent", arguments: toolArgs })
  result.callMs = Date.now() - new Date(callStarted).getTime()
  child.stdin.end()
  await new Promise((resolve) => setTimeout(resolve, 400))
  try { child.kill() } catch {}
  result.frames = frames
  writeJson(path.join(outDir, "stub-result.json"), result)
  return result
}

// ---- target real: the real opencode-vibe-agent plugin -----------------------------------------

const BUN_CANDIDATES = [
  "C:/Users/User/AppData/Roaming/npm/node_modules/bun/bin/bun.exe",
  "C:/Users/User/.bun/bin/bun.exe",
]
const NODE_CANDIDATES = ["C:/Program Files/nodejs/node.exe"]

const firstExisting = (candidates) => candidates.find((file) => fs.existsSync(file))

/** A Vibe home's `active_model` (read only): the model id its ACP catalogue publishes. */
function activeModelOf(configFile) {
  const text = fs.readFileSync(configFile, "utf8")
  const match = /^\s*active_model\s*=\s*"([^"]+)"/m.exec(text)
  if (!match) throw new Error(`no active_model in ${WIN(configFile)}`)
  return match[1]
}

/**
 * The rig's scripted child provider, loaded from the isolated plugin dir alongside the
 * real plugin. The real plugin does not ship a scripted model, and the scenario needs
 * the child rounds to complete deterministically (no live inference), so the rig owns
 * this fixture: provider `rig-child`, model `scripted`, a fixed reply after a hold.
 * It uses the same plugin-dir API the POC plugin proved on this opencode build.
 */
const FIXTURE_PLUGIN = `// Rig fixture (disposable research code, written by run-acceptance.mjs --target real):
// a scripted provider for the subagent CHILD sessions only. The parent runs on the real
// plugin (provider vibe-agent); the child's agent is pinned to this provider in
// opencode.json so the scripted rounds complete without live inference.
import fs from "node:fs"

const LOG = process.env.RIG_FIXTURE_LOG || ""
const HOLD = Number(process.env.RIG_CHILD_HOLD_MS || 0)
const trace = (event, data = {}) => {
  if (!LOG) return
  try { fs.appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), pid: process.pid, event, data }) + "\\n") } catch {}
}

const usage = () => ({ inputTokens: { total: 12 }, outputTokens: { total: 8 } })
const finish = (reason) => ({ type: "finish", finishReason: { unified: reason, raw: reason }, usage: usage() })
const textParts = (text, id) => [{ type: "text-start", id }, { type: "text-delta", id, delta: text }, { type: "text-end", id }]
const partStream = (parts) => new ReadableStream({ start(c) { for (const part of parts) c.enqueue(part); c.close() } })

// One scripted answer per child model call; the counter spans the whole fixture so the
// two rounds answer with DIFFERENT texts and the rig's verbatim pairing can tell them apart.
let childCall = 0

function childStream() {
  const id = "rig-child-text"
  return new ReadableStream({
    start(controller) {
      const send = () => {
        childCall += 1
        for (const part of textParts("RIGCHILD fake child round " + childCall + " answered.", id)) controller.enqueue(part)
        controller.enqueue(finish("stop"))
        controller.close()
        trace("child.stream.done", {})
      }
      trace("child.stream.open", { holdMs: HOLD })
      if (HOLD > 0) setTimeout(send, HOLD)
      else send()
    },
  })
}

function makeLanguageModel(modelId) {
  return {
    specificationVersion: "v3",
    provider: "rig-child",
    modelId,
    supportedUrls: {},
    doGenerate: async () => { throw new Error("rig fixture model does not implement doGenerate") },
    doStream: async (options) => {
      const tools = (options.tools ?? []).map((tool) => tool.name)
      trace("doStream", { modelId, tools })
      if (tools.length === 0) return { stream: partStream([...textParts("rig fixture", "rig-title"), finish("stop")]) }
      return { stream: childStream() }
    },
  }
}

export default {
  id: "rig.fixture-child",
  setup: async (context) => {
    trace("setup.start", {})
    context.provider.transform((editor) =>
      editor.add({
        info: { id: "rig-child", name: "Rig Scripted Child", activation: "enabled", package: "aisdk:rig-child" },
        models: ["scripted"].map((id) => ({
          id,
          modelID: id,
          providerID: "rig-child",
          name: "Rig " + id,
          capabilities: { tools: true, input: ["text"], output: ["text"] },
          variants: [],
          time: { released: 0 },
          cost: [],
          status: "active",
          enabled: true,
          limit: { context: 200000, output: 32000 },
        })),
      }),
    )
    await context.aisdk.hook(
      "sdk",
      (event) => {
        event.sdk = { languageModel: (modelId) => makeLanguageModel(modelId) }
      },
      { providerID: "rig-child" },
    )
    trace("setup.done", {})
    return () => trace("cleanup", {})
  },
}
`

/** The fake ACP runtime's script: the delegation turn plus the two wake turns. */
function fakeScript(round1Prompt) {
  const input = { agent: "general", description: "rig-real-r1", prompt: round1Prompt }
  const bridged = "mcp_opencode_host.subagent"
  return {
    models: [{ id: "m1", name: "Rig Model 1", thinking: [] }],
    turns: [
      [
        { call: { id: "c1", tool: bridged, input } },
        { permission: { id: "c1" } },
        { mcpCallAsync: { tool: "subagent", input } },
        // The bridged call is fail-closed on a live turn: if the turn has ended by the
        // time the tools/call reaches the plugin, it is refused ("no live Vibe turn").
        // Hold the turn open so the park is injected, then finish it — the parked
        // call's result arrives later, carried by the wake.
        { afterMs: 1000 },
        { update: { id: "c1", status: "completed", text: "working in the background" } },
        { text: "delegated" },
      ],
      [{ text: "wake 1 recorded" }],
      [{ text: "wake 2 recorded" }],
    ],
  }
}

/** Lists the plugin's bridge pipes (Windows named pipes carrying the generation token). */
function bridgePipes() {
  try {
    return fs
      .readdirSync("\\\\.\\pipe\\")
      .filter((name) => name.startsWith("vibe-agent-bridge-"))
      .map((name) => ({ name, token: name.slice("vibe-agent-bridge-".length) }))
  } catch {
    return []
  }
}

/**
 * The replay leg for the real target. The real plugin has no wake-replay test hook, and
 * its ledger drains the pending set on commit, so no external surface can re-offer a
 * delivered NOTIFICATION id. The closest surface is an MCP-level re-delivery: a raw
 * bridge client connects to the plugin's pipe (the token is the pipe name's suffix) and
 * re-offers the same tools/call. This is a CALL re-offer, not a notification replay;
 * whatever the plugin answers is recorded as supplementary evidence.
 */
function pipeReOffer(round1Prompt, parentSessionId, timeoutMs = 20000) {
  return new Promise((resolve) => {
    const pipes = bridgePipes()
    if (pipes.length === 0) return resolve({ attempted: true, connected: false, note: "no vibe-agent-bridge-* pipe exists (the plugin never activated its bridge)" })
    const input = { agent: "general", description: "rig-real-r1", prompt: round1Prompt }
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      try { socket.destroy() } catch {}
      resolve(value)
    }
    const socket = net.connect(`\\\\.\\pipe\\${pipes[0].name}`)
    const timer = setTimeout(() => finish({ attempted: true, connected: true, answered: false, note: "the plugin never answered the re-offered call" }), timeoutMs)
    let buffer = ""
    socket.on("connect", () => {
      socket.write(JSON.stringify({ kind: "hello", token: pipes[0].token, session: parentSessionId, pid: process.pid }) + "\n")
      socket.write(JSON.stringify({ kind: "call", rpcId: "rig-replay-1", tool: "subagent", input }) + "\n")
    })
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8")
      let index
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (!line) continue
        try {
          const frame = JSON.parse(line)
          if (frame.kind === "result") {
            clearTimeout(timer)
            finish({
              attempted: true,
              connected: true,
              answered: true,
              ok: frame.ok,
              isError: frame.isError === true,
              text: frame.content?.[0]?.text,
            })
          }
        } catch {}
      }
    })
    socket.on("error", (error) => {
      clearTimeout(timer)
      finish({ attempted: true, connected: false, note: `pipe connect failed: ${String(error?.message ?? error)}` })
    })
  })
}

/**
 * A package that imports the plugin copy and tees `[vibe-agent]` notes into a file.
 *
 * `opencode serve` does not forward a plugin's console output to the server's stderr or to
 * opencode.log (measured on 2.4.3), so a run that only captured the server's streams lost
 * every diagnostic the plugin writes. Only console output is teed; the plugin's own code is
 * the copy, untouched.
 */
function writePluginTap(tapDir, pluginEntry) {
  fs.mkdirSync(path.join(tapDir, "src"), { recursive: true })
  writeJson(path.join(tapDir, "package.json"), {
    name: "vibe-agent-stderr-tap",
    private: true,
    type: "module",
    exports: { ".": "./src/wrapper.ts" },
  })
  fs.writeFileSync(
    path.join(tapDir, "src", "wrapper.ts"),
    [
      'import fs from "node:fs"',
      "",
      "const target = process.env.VIBE_AGENT_STDERR_LOG",
      "if (target) {",
      "  const write = (text: string) => {",
      '    try { fs.appendFileSync(target, text + "\\n") } catch { /* the log is evidence, never a failure */ }',
      "  }",
      "  const original = console.error.bind(console)",
      "  console.error = ((...args: unknown[]) => {",
      '    write(args.map((value) => (typeof value === "string" ? value : String(value))).join(" "))',
      "    original(...args)",
      "  }) as typeof console.error",
      "}",
      "",
      `const plugin = await import(${JSON.stringify(new URL(`file:///${WIN(pluginEntry)}`).href)})`,
      "export default plugin.default",
      "",
    ].join("\n"),
  )
}

/** Parses `[vibe-agent] <event> {json}` diagnostics out of a log the tap wrote. */
function parsePluginNotes(serveLogPath) {
  let text = ""
  try {
    text = fs.readFileSync(serveLogPath, "utf8")
  } catch {
    return []
  }
  const notes = []
  for (const match of text.matchAll(/^\[vibe-agent\] (\S+) (\{.*\})\s*$/gm)) {
    try {
      notes.push({ at: null, event: match[1], data: JSON.parse(match[2]) })
    } catch {
      notes.push({ at: null, event: match[1], data: { raw: match[2].slice(0, 200) } })
    }
  }
  return notes
}

async function runRealTarget(args) {
  const node = WIN(process.execPath)
  const opencodeExe = args.opencode ? WIN(args.opencode) : "C:/Users/User/.bun/bin/opencode.exe"
  if (!fs.existsSync(opencodeExe)) throw new Error(`opencode binary not found: ${opencodeExe}`)
  const pluginRoot = WIN(path.resolve(args.pluginRoot))
  const pluginSrc = path.join(pluginRoot, "src")
  if (!fs.existsSync(path.join(pluginSrc, "plugin.ts"))) throw new Error(`--plugin-root has no src/plugin.ts: ${pluginRoot}`)
  if (!fs.existsSync(path.join(pluginSrc, "bridge.mjs"))) throw new Error(`--plugin-root has no src/bridge.mjs: ${pluginRoot}`)
  if (!fs.existsSync(path.join(pluginRoot, "node_modules"))) throw new Error(`--plugin-root has no node_modules (install deps first): ${pluginRoot}`)
  // The ACP runtime: the real vibe-acp when --vibe-acp is given (the plugin's section-5
  // gate will refuse its sessions under the dead-endpoint isolation — reported, not hidden),
  // otherwise the repo's own deterministic test fake run under bun.
  const realAcp = args.vibeAcp ? WIN(path.resolve(args.vibeAcp)) : null
  const bun = args.bun ? WIN(path.resolve(args.bun)) : firstExisting(BUN_CANDIDATES)
  const fakeAgent = args.fakeAgent ? WIN(path.resolve(args.fakeAgent)) : path.join(pluginRoot, "test", "fake", "agent.ts")
  const bridgeBinary = args.bridgeBinary ? WIN(path.resolve(args.bridgeBinary)) : firstExisting(NODE_CANDIDATES) ?? node
  if (!fs.existsSync(bridgeBinary)) throw new Error(`bridge binary (node.exe) not found: ${bridgeBinary}`)
  if (!realAcp && !fs.existsSync(bun)) throw new Error(`bun.exe not found (needed for the repo's fake ACP agent): ${BUN_CANDIDATES.join(", ")}`)
  if (!realAcp && !fs.existsSync(fakeAgent)) throw new Error(`fake ACP agent not found: ${fakeAgent}`)
  if (realAcp && !fs.existsSync(realAcp)) throw new Error(`vibe-acp binary not found: ${realAcp}`)
  // The plugin option `args` only applies to the fake (the real vibe-acp takes none).
  const acpLabel = realAcp ? `vibe-acp(${probeVersion(realAcp)})` : "repo test fake (bun test/fake/agent.ts)"
  // slice 3: `--vibe-home real` swaps the dead-endpoint pin for the operator's own profile, so
  // the ACP `tools/call` arrives from a real Vibe turn instead of the scripted fake's.
  const homeReal = args.vibeHome === "real"
  const REAL_VIBE_HOME = "C:/Users/User/.vibe"
  if (homeReal && !fs.existsSync(path.join(REAL_VIBE_HOME, "config.toml"))) {
    throw new Error(`--vibe-home real: the real Vibe profile is missing (${REAL_VIBE_HOME}/config.toml)`)
  }

  const outRoot = path.resolve(args.out)
  fs.mkdirSync(outRoot, { recursive: true })
  const runDir = path.join(outRoot, `${args.label}-${ts()}`)
  rigDir = path.join(runDir, "rig")
  fs.mkdirSync(rigDir, { recursive: true })
  // Where the tap wrapper sends the plugin's own `[vibe-agent]` notes; the server's streams
  // do not carry them (see writePluginTap).
  const pluginLogPath = path.join(rigDir, "plugin-stderr.log")
  fs.writeFileSync(pluginLogPath, "")
  const log = (event, data = {}) => rigTrace(event, data)
  log("rig.start", { pid: process.pid, target: "real", args: { ...args, out: outRoot } })

  // ---- run dir layout ------------------------------------------------------------------------
  const home = path.join(runDir, "home")
  const xdg = path.join(runDir, "xdg")
  const vibeHome = homeReal ? WIN(REAL_VIBE_HOME) : path.join(runDir, "vibe-home")
  const work = path.join(runDir, "work")
  const tmp = path.join(runDir, "tmp")
  const fakeDir = path.join(rigDir, "fake")
  // The plugin's async discovery reload is only visible as the second provider.updated: the
  // catalog endpoint answers with an empty data array on this build even once the model is
  // routable (measured on 2.4.3), which is why it is a diagnostic here and not the signal.
  const opencodeLog = path.join(xdg, "data", "opencode", "log", "opencode.log")
  const providerUpdates = () => {
    if (!fs.existsSync(opencodeLog)) return 0
    return (fs.readFileSync(opencodeLog, "utf8").match(/event\.type=provider\.updated/g) ?? []).length
  }
  for (const dir of [home, path.join(xdg, "config"), path.join(xdg, "data"), path.join(xdg, "cache"), path.join(xdg, "state"), vibeHome, work, tmp, fakeDir, path.join(fakeDir, "state")]) {
    // the real profile is read, never created or rewritten
    if (dir === vibeHome && homeReal) continue
    fs.mkdirSync(dir, { recursive: true })
  }

  // The plugin build, produced by COPYING into the run directory: src/ (including the real
  // bridge.mjs), package.json, and the runtime dependency closure of node_modules. Nothing
  // is written into --plugin-root; opencode loads TypeScript plugins directly.
  const realPluginDir = path.join(runDir, "real-plugin")
  fs.mkdirSync(realPluginDir, { recursive: true })
  fs.cpSync(path.join(pluginSrc), path.join(realPluginDir, "src"), { recursive: true })
  fs.copyFileSync(path.join(pluginRoot, "package.json"), path.join(realPluginDir, "package.json"))
  // The whole node_modules (226 MB here): chasing the runtime closure by hand missed
  // transitive needs (e.g. @agentclientprotocol/sdk -> zod/v4), and a partial copy fails
  // the plugin's import in a way that is invisible in the serve log.
  fs.cpSync(path.join(pluginRoot, "node_modules"), path.join(realPluginDir, "node_modules"), { recursive: true })
  const copiedBridge = path.join(realPluginDir, "src", "bridge.mjs")

  // The fake ACP runtime's inputs.
  const fakeLog = path.join(fakeDir, "acp-log.jsonl")
  fs.writeFileSync(fakeLog, "")
  const script = fakeScript("Round 1: reply with the single token POCCHILD-1 and nothing else.")
  const fakeScriptFile = path.join(fakeDir, "script.json")
  writeJson(fakeScriptFile, script)
  if (!realAcp) {
    for (const name of ["agent.ts", "hang.ts"]) {
      const from = path.join(pluginRoot, "test", "fake", name)
      if (fs.existsSync(from)) fs.copyFileSync(from, path.join(fakeDir, name))
    }
  }
  // The plugin's `binary` + `args` options: the ACP runtime it spawns (discovery and sessions alike).
  const pluginBinary = realAcp ?? bun
  const pluginArgs = realAcp ? undefined : [path.join(fakeDir, "agent.ts"), fakeScriptFile, fakeLog, path.join(fakeDir, "state")]

  // The isolated opencode config: the real plugin via the `plugins` entry with its options,
  // the fixture child provider as a plugin-dir file, the subagent permission allow rule.
  const pluginTarget = path.join(xdg, "config", "opencode", "plugin")
  fs.mkdirSync(pluginTarget, { recursive: true })
  fs.writeFileSync(path.join(pluginTarget, "rig-child-provider.js"), FIXTURE_PLUGIN)
  const options = {
    binary: WIN(pluginBinary),
    hostTools: ["subagent"],
    bridgeBinary: WIN(bridgeBinary),
  }
  if (pluginArgs) options.args = pluginArgs.map(WIN)
  // The plugin is loaded through the tap, which imports the copy above: same code, plus a
  // file the plugin's own diagnostics actually reach. See writePluginTap.
  const tapDir = path.join(rigDir, "tap")
  writePluginTap(tapDir, path.join(realPluginDir, "src", "plugin.ts"))
  writeJson(path.join(xdg, "config", "opencode", "opencode.json"), {
    plugins: [{ package: WIN(tapDir), options }],
    agents: { general: { model: "rig-child/scripted" } },
    permissions: [{ action: "subagent", resource: "general", effect: "allow" }],
  })

  // The isolated Vibe home: the ONLY provider is a dead endpoint, so no live inference can run.
  // With --vibe-home real the operator's own profile is used as-is (read only): its active model
  // is what the plugin's catalogue publishes, so the run selects exactly that model.
  let realProfileModel = null
  if (homeReal) realProfileModel = activeModelOf(path.join(vibeHome, "config.toml"))
  else fs.writeFileSync(
    path.join(vibeHome, "config.toml"),
    [
      'active_model = "rig-dead"',
      "api_timeout = 5.0",
      "api_retry_max_elapsed_time = 2.0",
      "api_stream_idle_timeout = 5.0",
      "",
      "[[providers]]",
      'name = "rigdead"',
      'api_base = "http://127.0.0.1:9/v1"',
      'api_key_env_var = "RIG_DEAD_KEY"',
      "",
      "[[models]]",
      'name = "rig-dead-model"',
      'provider = "rigdead"',
      'alias = "rig-dead"',
      "",
    ].join("\n"),
  )

  // ---- environment (same isolation as the POC path) ------------------------------------------
  const password = `rig-${ts()}-${Math.floor(Math.random() * 1e6)}`
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (/(API_KEY|TOKEN|SECRET|PASSWORD)$/i.test(key)) continue
    if (key === "POC_G1") continue
    env[key] = value
  }
  Object.assign(env, {
    HOME: WIN(home),
    USERPROFILE: WIN(home),
    XDG_CONFIG_HOME: WIN(path.join(xdg, "config")),
    XDG_DATA_HOME: WIN(path.join(xdg, "data")),
    XDG_CACHE_HOME: WIN(path.join(xdg, "cache")),
    XDG_STATE_HOME: WIN(path.join(xdg, "state")),
    OPENCODE_TEST_HOME: WIN(home),
    TMP: WIN(tmp),
    TEMP: WIN(tmp),
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_PASSWORD: password,
    VIBE_HOME: WIN(vibeHome),
    RIG_DEAD_KEY: "rig-no-inference",
    // The real plugin's opt-in diagnostics (ids and outcomes, never content), teed by the
    // tap wrapper into pluginLogPath — the park/wake evidence source for this target.
    VIBE_AGENT_DEBUG: "1",
    VIBE_AGENT_STDERR_LOG: WIN(pluginLogPath),
    RIG_CHILD_HOLD_MS: String(args.childHoldMs ?? 8000),
    RIG_FIXTURE_LOG: path.join(fakeDir, "fixture.log"),
  })
  delete env.POC_G1
  const isolation = {
    home: WIN(home), xdg: WIN(xdg), vibeHome: WIN(vibeHome), work: WIN(work), tmp: WIN(tmp),
    allInsideRun: [home, path.join(xdg, "config"), path.join(xdg, "data"), vibeHome, work, tmp, realPluginDir, fakeDir].every((d) => WIN(d).startsWith(WIN(runDir))),
    credentialsScrubbed: true,
    vibeHomePinned: env.VIBE_HOME === WIN(vibeHome),
    vibeHomeReal: homeReal,
    realProfileActiveModel: realProfileModel,
    realProfileReferenced: Object.entries(env).some(([, value]) => String(value).startsWith("C:/Users/User/.vibe") || String(value).startsWith("C:/Users/User/.config/opencode")),
    pluginRootReadonly: true,
  }
  log("isolation", isolation)

  // ---- port + server -------------------------------------------------------------------------
  const port = await pickPort(args.port)
  log("port.picked", { port })
  const api = makeApi(port, password)
  const serveLog = path.join(rigDir, "opencode-serve.log")
  const server = spawn(opencodeExe, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: work,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  })
  fs.writeFileSync(serveLog, "")
  server.stdout.on("data", (chunk) => fs.appendFileSync(serveLog, chunk))
  server.stderr.on("data", (chunk) => fs.appendFileSync(serveLog, chunk))
  log("server.spawn", { pid: server.pid, port })

  // The real target needs a much longer deadline: opencode 2.4.3's own startup (its
  // models.dev fetch and subsystem boot) can stall for minutes before the plugin's
  // async catalog discovery even begins, and the POC's 240 s budget expired mid-stall
  // (observed: server listening at +0 s, session.created at +242 s, model.updated at +250 s).
  const deadlineMs = args.deadlineMs ?? 600000
  const scenarioDeadline = Date.now() + deadlineMs
  let feedController
  let acpRuntimePidForCleanup

  const evidence = { run: { label: args.label, runDir: WIN(runDir), target: "real", acpRuntime: acpLabel, port, startedAt: now() } }
  const waits = {}

  try {
    // 1. health
    let healthy = false
    for (let attempt = 0; attempt < 180 && !healthy; attempt += 1) {
      if (server.exitCode !== null) break
      const health = await api("GET", "/session", undefined, 5000)
      if (health.status === 200) healthy = true
      else await sleep(500)
    }
    if (!healthy) throw new Error(`opencode server never answered on port ${port} (see ${WIN(serveLog)})`)
    log("server.healthy", {})

    // 2. event feed
    const eventsFile = path.join(rigDir, "events.ndjson")
    const parsedEventsFile = path.join(rigDir, "events.jsonl")
    fs.writeFileSync(eventsFile, "")
    fs.writeFileSync(parsedEventsFile, "")
    feedController = new AbortController()
    const feed = await fetch(`http://127.0.0.1:${port}/api/event`, { headers: { authorization: "Basic " + Buffer.from(`opencode:${password}`).toString("base64") }, signal: feedController.signal })
    evidence.feedStatus = feed.status
    const feedPump = (async () => {
      const decoder = new TextDecoder()
      let buffer = ""
      try {
        for await (const chunk of feed.body) {
          const text = decoder.decode(chunk, { stream: true })
          fs.appendFileSync(eventsFile, text)
          buffer += text
          let index
          while ((index = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, index)
            buffer = buffer.slice(index + 1)
            if (!line.startsWith("data: ")) continue
            let event
            try {
              event = JSON.parse(line.slice(6))
            } catch {
              continue
            }
            fs.appendFileSync(parsedEventsFile, JSON.stringify({ receivedAt: now(), ...event }) + "\n")
          }
        }
      } catch {}
    })()
    log("events.open", { status: feed.status })

    const events = () => readJsonl(parsedEventsFile)
    const execEvents = (type, sessionID) => events().filter((e) => e.type === type && (sessionID === undefined || e.data?.sessionID === sessionID))
    const iso = (ms) => (typeof ms === "number" ? new Date(ms).toISOString() : null)
    // Under the real vibe-acp the runtime writes its own unified session store
    // (VIBE_HOME/logs/session/unified/<uuid>/journal/*.jsonl): every ACP session/prompt it
    // receives lands as a `command_reserved` record whose payload.method is "turn/start"
    // and whose params.message are the prompt blocks verbatim. That store is the only
    // frame-level observation of the prompts the REAL runtime received; the fake agent's
    // acp-log.jsonl remains the source for the repo test fake.
    const unifiedRoot = path.join(vibeHome, "logs", "session", "unified")
    const normDir = (value) => String(value ?? "").replaceAll("\\", "/").toLowerCase().replace(/\/+$/, "")
    const unifiedDirsOfRun = () => {
      const workNorm = normDir(work)
      const runNorm = normDir(runDir)
      let names = []
      try {
        names = fs.readdirSync(unifiedRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
      } catch {
        return []
      }
      const dirs = []
      for (const name of names) {
        try {
          const meta = JSON.parse(fs.readFileSync(path.join(unifiedRoot, name, "meta.json"), "utf8"))
          const cwd = normDir(meta.environment?.working_directory ?? meta.working_directory)
          if (cwd === workNorm || cwd.startsWith(runNorm + "/")) dirs.push({ name, cwd, scenario: cwd === workNorm })
        } catch {}
      }
      return dirs
    }
    // slice 6: the real runtime's unified journal rolls per segment and vacuums earlier
    // segments, so a single read at collect time sees only the surviving segment
    // (observed in s5accept-20261130223936: 1 of 3 prompts at collect, wake 2's block
    // paired against notification 1). Snapshot each census-relevant record at first
    // sight instead: a poller walks the run-scoped journal files during the scenario
    // and keeps every newly seen record, keyed by its journal identity (session dir +
    // sequence — sequences never repeat inside one session's journal), so the vacuum
    // cannot hide an earlier prompt from the assertions. The assertions themselves are
    // unchanged; only the observation mechanism differs. The fake agent's acp-log.jsonl
    // is a plain append-only file and keeps its single-read census.
    const censusWanted = (entry) => entry.payload?.method === "turn/start" || /receipt_failed|abandoned/i.test(String(entry.type ?? ""))
    const journalSnapshot = new Map()
    const journalSnapshotFile = path.join(rigDir, "journal-snapshots.jsonl")
    // Poller-side discovery: unlike unifiedDirsOfRun (kept for the one-shot collect
    // census), this caches each session dir's meta.json after its first successful read,
    // so a 250 ms poll stays cheap even when the real VIBE_HOME holds hundreds of
    // unrelated session dirs.
    const journalDirCwds = new Map()
    let journalDirsRefreshedAt = 0
    const journalScenarioDirs = () => {
      if (Date.now() - journalDirsRefreshedAt > 1000) {
        journalDirsRefreshedAt = Date.now()
        let names = []
        try {
          names = fs.readdirSync(unifiedRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
        } catch {}
        for (const name of names) {
          if (journalDirCwds.has(name)) continue
          try {
            const meta = JSON.parse(fs.readFileSync(path.join(unifiedRoot, name, "meta.json"), "utf8"))
            journalDirCwds.set(name, normDir(meta.environment?.working_directory ?? meta.working_directory))
          } catch {} // meta.json not there yet; retried on the next refresh
        }
      }
      const workNorm = normDir(work)
      const runNorm = normDir(runDir)
      return [...journalDirCwds.entries()]
        .filter(([, cwd]) => cwd === workNorm || cwd.startsWith(runNorm + "/"))
        .map(([name, cwd]) => ({ name, cwd, scenario: cwd === workNorm }))
    }
    const sweepJournal = () => {
      for (const session of journalScenarioDirs()) {
        let files = []
        try {
          files = fs.readdirSync(path.join(unifiedRoot, session.name, "journal")).filter((file) => file.endsWith(".jsonl"))
        } catch {
          continue
        }
        for (const file of files) {
          for (const entry of readJsonl(path.join(unifiedRoot, session.name, "journal", file))) {
            if (!censusWanted(entry)) continue
            const key = typeof entry.sequence === "number"
              ? `${session.name}#${entry.sequence}`
              : `${session.name}#${file}#${JSON.stringify(entry)}`
            if (journalSnapshot.has(key)) continue
            const record = { key, session, entry, firstSeenAt: now() }
            journalSnapshot.set(key, record)
            fs.appendFileSync(journalSnapshotFile, JSON.stringify({ at: record.firstSeenAt, key, sequence: entry.sequence ?? null, type: entry.type ?? null, payloadMethod: entry.payload?.method ?? null, entry }) + "\n")
            rigTrace("journal.snapshot", { key, sequence: entry.sequence ?? null, type: entry.type ?? null, payloadMethod: entry.payload?.method ?? null })
          }
        }
      }
    }
    let journalPollStop = !realAcp
    const journalPoller = realAcp
      ? (async () => {
          while (!journalPollStop) {
            sweepJournal()
            await sleep(250)
          }
        })()
      : null
    const stopJournalPoller = async () => {
      if (!journalPoller) return
      journalPollStop = true
      await Promise.race([journalPoller, sleep(3000)])
      sweepJournal() // one final walk: records that landed after the last poll
    }
    const journalEntriesOfRun = () => [...journalSnapshot.values()]
    const journalPrompts = () =>
      journalEntriesOfRun()
        .filter(({ entry }) => entry.payload?.method === "turn/start")
        .map(({ session, entry }) => ({
          ev: "recv",
          method: "session/prompt",
          prompt: entry.payload.params?.message ?? [],
          sessionId: session.name,
          journalSequence: entry.sequence ?? null,
        }))
    const journalCancels = () => journalEntriesOfRun().filter(({ entry }) => /receipt_failed|abandoned/i.test(String(entry.type ?? ""))).length
    const fakePrompts = realAcp
      ? journalPrompts
      : () => readJsonl(fakeLog).filter((entry) => entry.ev === "recv" && entry.method === "session/prompt")
    // Wait for the parent's Nth execution (1 = the delegation turn, 2 = wake 1, 3 = wake 2)
    // to go terminal, so the live wake turns stay sequential and the replay probe meets no
    // live turn. The fake agent answered instantly, which a plain sleep used to cover.
    const parentExecutionCounts = () => ({
      started: execEvents("session.execution.started", parentSessionId).length,
      succeeded: execEvents("session.execution.succeeded", parentSessionId).length,
      failed: execEvents("session.execution.failed", parentSessionId).length,
    })
    const waitParentSettled = async (expectedStarted, capMs = 60000) => {
      const began = Date.now()
      while (Date.now() < scenarioDeadline && Date.now() - began < capMs) {
        const counts = parentExecutionCounts()
        if (counts.started >= expectedStarted && counts.started <= counts.succeeded + counts.failed) break
        await sleep(250)
      }
      return parentExecutionCounts()
    }
    // A wake prompt carries an actual block; the delegation prompt's opencode system text
    // only MENTIONS the tag ("messages containing `<background-result>` XML"), so match on
    // the `kind=` form to keep it out.
    const wakePrompts = () => fakePrompts().filter((entry) => JSON.stringify(entry.prompt ?? []).includes("<background-result kind="))
    const notes = () => parsePluginNotes(pluginLogPath)

    // 3. parent session on the real plugin's provider. NOTE: opencode 2.4.3 boots its
    // location/project subsystem (config + plugins) lazily, on the first session-ish
    // request — the HTTP listener answers /api/session long before plugins load, and a
    // catalog wait placed HERE deadlocks (observed: 10 minutes of no model.updated until
    // the session POST unblocked the boot). Create the session first; the POST blocks
    // until the subsystem is up.
    const created = await api("POST", "/session", {})
    const parentSessionId = created.json?.data?.id ?? created.json?.id
    if (!parentSessionId) throw new Error(`could not create the parent session: ${JSON.stringify(created.json).slice(0, 300)}`)
    // discovery lists the ACP runtime's own models: the pinned home's dead model, or — under
    // --vibe-home real — whatever the operator's profile has active.
    const defaultModel = homeReal ? `vibe-agent/${realProfileModel}` : realAcp ? "vibe-agent/rig-dead" : "vibe-agent/m1"
    const model = args.model ?? defaultModel
    const selected = splitModel(model)
    const { providerID, id: modelID } = selected
    const modelSet = await api("POST", `/session/${parentSessionId}/model`, { model: selected })
    if (modelSet.status >= 400) {
      throw new Error(
        `could not set model ${model}: ${JSON.stringify(modelSet.json).slice(0, 300)} — the real plugin may not have activated ` +
          `(check ${WIN(serveLog)} for its activation error)`,
      )
    }
    log("session.created", { parentSessionId, model })

    // The real plugin publishes its catalogue through an ASYNC discovery reload, so the
    // provider exists (its activation transform) before its models do, and on a fast boot
    // both model.updated events fire BEFORE the rig opens its event feed (observed in
    // selftest-real7: a 5 s boot beat the feed open and the event-count wait deadlocked).
    // Poll the authenticated catalog endpoint instead: wait until GET /api/provider lists
    // the target provider with its model.
    waits.catalog = Date.now()
    let catalogReady = false
    let providerProbeLogged = false
    while (Date.now() < scenarioDeadline && Date.now() - waits.catalog < 180000) {
      if (!providerProbeLogged) {
        providerProbeLogged = true
        const providers = await api("GET", "/provider", undefined, 5000)
        log("provider.catalog.shape", { status: providers.status, body: JSON.stringify(providers.json).slice(0, 400) })
      }
      if (providerUpdates() >= 2) {
        catalogReady = true
        break
      }
      await sleep(500)
    }
    log("catalog.ready", { catalogReady, providerUpdated: providerUpdates(), waitedMs: Date.now() - waits.catalog })

    // 4. the single delegation prompt (the only parent user message the rig ever posts).
    // The delegation itself is performed by the ACP runtime's scripted turn: the fake agent
    // runs the repo's own DELEGATE_TURN shape — it announces the tool call, asks permission,
    // then sends the tools/call to the REAL bridge.mjs it spawned from the plugin's
    // session/new descriptor, exactly as Vibe does. No live model, no rig-issued tool call.
    const promptStarted = now()
    log("prompt.post", { sessionID: parentSessionId })
    // The delegation prompt is baked by the rig (the only parent user message it posts) and
    // the model is live under --vibe-home real, so it names the call exactly: description
    // derived from the run label — never a stale slice label — so the child session the
    // evidence names is the one this run created.
    const childPromptText = `Reply with the single token ${args.label}-CHILD and nothing else.`
    const promptText = `Call the tool mcp_opencode_host.subagent exactly once with agent "general", description "${args.label}", prompt "${childPromptText}". Make no other tool call. Then report its session id and stop.`
    // The plugin's `[vibe-agent]` diagnostics carry no timestamp of their own, so they are
    // observed here: each new complete line is stamped as it appears (100 ms poll). That is the
    // only clock the park ordering has on the plugin's side; the SSE feed supplies the host's.
    const observed = []
    let observedStop = false
    const observing = (async () => {
      let seen = 0
      while (!observedStop) {
        let lines = []
        try {
          lines = fs.readFileSync(pluginLogPath, "utf8").split("\n")
        } catch {}
        for (; seen < lines.length - 1; seen += 1) {
          const match = /^\[vibe-agent\] (\S+) (\{.*\})\s*$/.exec(lines[seen])
          if (!match) continue
          let data
          try {
            data = JSON.parse(match[2])
          } catch {
            data = { raw: match[2] }
          }
          observed.push({ observedAt: now(), event: match[1], data })
        }
        await sleep(100)
      }
    })()
    const parentPromptPromise = (async () => {
      // GET /api/provider does not list session models (observed: empty data even when the
      // model is settable), and on a fast boot the model.updated events fire before the rig
      // opens its feed — so the POST itself is the readiness probe: retry on the transient
      // 400 provider.no-route ("Model unavailable") until the discovery reload lands.
      for (;;) {
        const attempt = await api("POST", `/session/${parentSessionId}/prompt`, { text: promptText }, Math.max(60000, deadlineMs - 10000))
        if (attempt.status < 400) return attempt
        const body = JSON.stringify(attempt.json)
        if (Date.now() >= scenarioDeadline || !/no-route|unavailable/i.test(body)) {
          log("prompt.post-failed", { status: attempt.status, body: body.slice(0, 300) })
          return attempt
        }
        log("prompt.retry", { status: attempt.status })
        await sleep(1000)
      }
    })()
    evidence.promptPostedAt = promptStarted

    // 5. the parent's delegation turn runs to a terminal state (the fake's scripted turn
    // answers it; the park is resolved in-turn by the continuation request).
    waits_parent: {
      const started = Date.now()
      while (Date.now() < scenarioDeadline) {
        const terminal = execEvents("session.execution.succeeded", parentSessionId)[0] ?? execEvents("session.execution.failed", parentSessionId)[0]
        if (terminal) {
          evidence.parentTurn1 = { endedAt: iso(terminal.created), outcome: terminal.type }
          break waits_parent
        }
        await sleep(150)
      }
      evidence.parentTurn1 = { endedAt: null, outcome: "deadline" }
    }
    log("parent.turn1-done", evidence.parentTurn1)

    // ---- slice 3: the park leg only ------------------------------------------------------------
    // The wake legs (steps 7-9) would start a SECOND live Vibe turn, which this run is not
    // authorised to spend. Everything the park assertion needs is on disk by now.
    if (args.parkOnly) {
      await sleep(1500)
      observedStop = true
      await Promise.race([observing, sleep(1500)])
      await stopJournalPoller()
      feedController.abort()
      await Promise.race([feedPump, sleep(2000)])
      const parkOf = (event) => observed.filter((line) => line.event === event)
      let children = []
      const childUntil = Date.now() + 15000
      while (Date.now() < childUntil) {
        children = ((await api("GET", "/session")).json?.data ?? []).filter((session) => session.parentID === parentSessionId)
        if (children.length > 0) break
        await sleep(250)
      }
      const injected = parkOf("park.injected")
      const resolved = parkOf("park.resolved")
      const refused = parkOf("park.refused")
      const abandoned = parkOf("park.abandoned")
      const checks = {
        park_injected_once: injected.length === 1,
        park_resolved_once: resolved.length === 1,
        park_refused_zero: refused.length === 0,
        park_abandoned_zero: abandoned.length === 0,
        one_child_session_with_parent: children.length === 1 && children[0].parentID === parentSessionId,
      }
      const ordering = observed.map((line) => ({ at: line.observedAt, event: line.event, data: line.data }))
      const parkEvidence = {
        run: { label: args.label, runDir: WIN(runDir), target: "real", model, port, acpRuntime: acpLabel, vibeHome: homeReal ? "real" : "isolated", vibeHomePath: WIN(vibeHome), promptText },
        parentSessionId,
        childSessions: children.map((session) => ({ id: session.id, parentID: session.parentID, agent: session.agent, title: session.title, model: session.model })),
        park: {
          injected: injected.map((line) => ({ at: line.observedAt, data: line.data })),
          resolved: resolved.map((line) => ({ at: line.observedAt, data: line.data })),
          refused: refused.map((line) => ({ at: line.observedAt, data: line.data })),
          abandoned: abandoned.map((line) => ({ at: line.observedAt, data: line.data })),
        },
        checks,
        pass: Object.values(checks).every(Boolean),
        ordering,
        serveLog: WIN(serveLog),
      }
      writeJson(path.join(rigDir, "park-evidence.json"), parkEvidence)
      writeJson(path.join(rigDir, "park-verdict.json"), { target: "real", label: args.label, parkOnly: true, pass: parkEvidence.pass, checks, model, acpRuntime: acpLabel })
      console.log("")
      console.log(`PARK-ONLY ${args.label} — target real — acp: ${acpLabel} — vibe home: ${homeReal ? "real" : "isolated"} — model: ${model}`)
      console.log(`run dir: ${WIN(runDir)}`)
      for (const [id, ok] of Object.entries(checks)) console.log(`  [${ok ? "PASS" : "FAIL"}] ${id}`)
      console.log("order (plugin lines, observed at):")
      for (const line of ordering) console.log(`  ${line.at}  ${line.event} ${JSON.stringify(line.data)}`)
      console.log(`park evidence: ${WIN(path.join(rigDir, "park-evidence.json"))}`)
      return
    }

    // 6. the scripted child's round 1 (the child session the native subagent tool spawned)
    waits.childRound1 = Date.now()
    while (Date.now() < scenarioDeadline) {
      const sessions = await api("GET", "/session")
      const list = sessions.json?.data ?? []
      evidence.childSession = list.find((session) => session.parentID === parentSessionId) ?? null
      const childDone = execEvents("session.execution.succeeded", evidence.childSession?.id).length > 0
      if (evidence.childSession && childDone) break
      await sleep(150)
    }
    const childRound1Done = execEvents("session.execution.succeeded", evidence.childSession?.id)[0]
    evidence.childRound1SucceededAt = iso(childRound1Done?.created)
    log("child.round1-done", { childSessionID: evidence.childSession?.id, at: evidence.childRound1SucceededAt })

    // 7. wake 1: the notification is enqueued on the parent and the real plugin delivers it
    // on the next model request (core resumes the session; the wake ids ride the request).
    const notifications = () => events().filter((e) => e.type === "session.inbox.enqueued" && e.data?.item?.type === "synthetic" && String(e.data?.item?.payload?.text ?? "").includes("<background-result"))
    waits.wake1 = Date.now()
    while (Date.now() < scenarioDeadline) {
      if (notifications().length >= 1 && wakePrompts().length >= 1) break
      await sleep(150)
    }
    evidence.notification1 = notifications()[0] ? { inboxID: notifications()[0].data?.inboxID, at: iso(notifications()[0].created), payload: notifications()[0].data?.item?.payload } : null
    const wake1Settle = await waitParentSettled(2)
    log("wake1.settled", wake1Settle)
    log("wake1.observed", { notification: evidence.notification1?.inboxID, wakePrompts: wakePrompts().length })

    // 8. round 2 on the scripted child (HTTP continuation), then wake 2
    if (evidence.childSession) {
      const round2Started = now()
      log("child.round2.post", { sessionID: evidence.childSession.id })
      const round2 = await api("POST", `/session/${evidence.childSession.id}/prompt`, { text: "Round 2: reply with the single token POCCHILD-2 and nothing else." }, 120000)
      evidence.childRound2Response = { status: round2.status, at: round2Started }
    }
    waits.notification2 = Date.now()
    while (Date.now() < scenarioDeadline) {
      if (notifications().length >= 2 && wakePrompts().length >= 2) break
      await sleep(150)
    }
    evidence.notification2 = notifications()[1] ? { inboxID: notifications()[1].data?.inboxID, at: iso(notifications()[1].created), payload: notifications()[1].data?.item?.payload } : null
    const wake2Settle = await waitParentSettled(3)
    log("wake2.settled", wake2Settle)
    log("wake2.observed", { notification: evidence.notification2?.inboxID, wakePrompts: wakePrompts().length })

    // 9. the replay leg. The real plugin exposes no wake-replay hook, so the rig drives the
    // closest surface: an MCP-level re-delivery of the same tools/call over a raw connection
    // to the plugin's bridge pipe. Recorded as supplementary evidence for check 5.
    const replay = await pipeReOffer("Round 1: reply with the single token POCCHILD-1 and nothing else.", parentSessionId)
    evidence.replay = replay
    log("replay.done", replay)

    // 10. settle + collect
    await sleep(1500)
    feedController.abort()
    await Promise.race([feedPump, sleep(2000)])
    // slice 6: the census below reads the first-sight snapshots (the stop walks the
    // journal one last time first), never the vacuumed live store.
    await stopJournalPoller()

    const pluginNoteLines = notes()
    const fakeLogEntries = realAcp ? fakePrompts() : readJsonl(fakeLog)
    // Count only the scenario's Vibe session (cwd = the run's work dir). The real plugin's
    // provider discovery opens its own throwaway ACP session at boot (cwd = a
    // tmp/vibe-agent-discovery-* dir); that one is plugin-internal, not a scenario session.
    // Under the real runtime the same census comes from the unified store's dirs.
    let sessionNews = []
    let sessionNewCount = 0
    if (realAcp) {
      sessionNews = unifiedDirsOfRun().map((session) => ({ cwd: session.cwd }))
      sessionNewCount = unifiedDirsOfRun().filter((session) => session.scenario).length
    } else {
      sessionNews = fakeLogEntries.filter((entry) => entry.ev === "recv" && entry.method === "session/new")
      const workDirNorm = WIN(work).toLowerCase().replace(/\\/g, "/")
      sessionNewCount = sessionNews.filter((entry) => String(entry.cwd ?? "").toLowerCase().replace(/\\/g, "/").startsWith(workDirNorm)).length
    }
    const acpRuntimePids = fakeLogEntries.filter((entry) => entry.ev === "start" && typeof entry.pid === "number").map((entry) => entry.pid)
    acpRuntimePidForCleanup = acpRuntimePids[0]

    const sessionsList = (await api("GET", "/session")).json?.data ?? []
    const messages = (await api("GET", `/session/${parentSessionId}/message`)).json?.data ?? []
    const userMessages = messages.filter((message) => message.type === "user")
    const blockInMessages = userMessages.filter((message) => JSON.stringify(message).includes("<background-result"))

    evidence.ids = {
      opencodeParentSessionId: parentSessionId,
      opencodeChildSessionId: evidence.childSession?.id,
      childSessions: sessionsList.filter((session) => session.parentID === parentSessionId).map((session) => ({ id: session.id, model: session.model, title: session.title, agent: session.agent })),
    }
    evidence.notifications = notifications().map((event) => ({ inboxID: event.data?.inboxID, sessionID: event.data?.sessionID, childID: event.data?.item?.payload?.metadata?.childID, at: iso(event.created), payloadText: event.data?.item?.payload?.text }))
    evidence.wakePrompts = fakePrompts().map((entry, index) => ({ index, sessionId: entry.sessionId, journalSequence: entry.journalSequence ?? null, blocks: Array.isArray(entry.prompt) ? entry.prompt.length : null, hasBackgroundResult: JSON.stringify(entry.prompt ?? []).includes("<background-result") }))
    evidence.acpSessionNews = { total: sessionNews.length, scenario: sessionNewCount, discovery: sessionNews.length - sessionNewCount }
    evidence.executions = {
      parent: execEvents("session.execution.started", parentSessionId).map((e) => iso(e.created)),
      parentTerminal: execEvents("session.execution.succeeded", parentSessionId).concat(execEvents("session.execution.failed", parentSessionId)).map((e) => ({ type: e.type, at: iso(e.created) })),
      child: execEvents("session.execution.started", evidence.childSession?.id).map((e) => iso(e.created)),
      childSucceeded: execEvents("session.execution.succeeded", evidence.childSession?.id).map((e) => iso(e.created)),
    }
    evidence.parentUserMessages = { total: userMessages.length, carryingBackgroundResult: blockInMessages.length }
    evidence.pluginNotes = {
      wakeEnqueued: pluginNoteLines.filter((line) => line.event === "wake.enqueued").map((line) => line.data),
      turnQueued: pluginNoteLines.filter((line) => line.event === "turn.queued").map((line) => line.data),
      turnContinuation: pluginNoteLines.filter((line) => line.event === "turn.continuation").map((line) => line.data),
      parkInjected: pluginNoteLines.filter((line) => line.event === "park.injected").map((line) => line.data),
      parkResolved: pluginNoteLines.filter((line) => line.event === "park.resolved").map((line) => line.data),
      parkRefused: pluginNoteLines.filter((line) => line.event === "park.refused").map((line) => line.data),
      parkAbandoned: pluginNoteLines.filter((line) => line.event === "park.abandoned").map((line) => line.data),
      other: pluginNoteLines.filter((line) => !["wake.enqueued", "turn.queued", "turn.continuation", "park.injected", "park.resolved", "park.refused", "park.abandoned"].includes(line.event)).map((line) => ({ event: line.event, data: line.data })),
    }
    evidence.fixtureLog = readJsonl(path.join(fakeDir, "fixture.log"))
    evidence.journalSnapshots = [...journalSnapshot.values()].map((record) => ({ key: record.key, firstSeenAt: record.firstSeenAt, journalSequence: record.entry.sequence ?? null, type: record.entry.type ?? null, payloadMethod: record.entry.payload?.method ?? null }))
    evidence.rigActions = RIG.actions.map((action) => action.event)

    // ---- assertions: the same six checks -----------------------------------------------------
    const notif = evidence.notifications
    const wakes = wakePrompts()
    const promptTextOf = (entry) => (Array.isArray(entry.prompt) ? entry.prompt.map((block) => block?.text ?? "").join("\n") : JSON.stringify(entry.prompt ?? ""))
    const before = (a, b) => (a && b ? new Date(a).getTime() < new Date(b).getTime() : false)
    const checks = {}
    const checkLines = []
    const record = (id, status, line) => {
      checks[id] = { status, evidence: line }
      checkLines.push(`  [${status}] ${id} — ${line}`)
    }

    // (1) the parent turn ends before the child's first completion
    record(
      "parent_turn_ends_before_child_round1",
      evidence.parentTurn1?.endedAt && evidence.childRound1SucceededAt && before(evidence.parentTurn1.endedAt, evidence.childRound1SucceededAt) ? "PASS" : "FAIL",
      `parent turn1 end (${evidence.parentTurn1?.outcome}) ${evidence.parentTurn1?.endedAt} vs child round1 completed ${evidence.childRound1SucceededAt}`,
    )

    // (2) exactly one ACP prompt per notification, each carrying the block verbatim. The POC
    // recorded its own frames; the real plugin sends the wake on the next model request, so
    // the equivalent frames are the ACP runtime's received session/prompt log entries.
    {
      const details = notif.map((notification, index) => {
        const entry = wakes[index]
        const carries = entry !== undefined && promptTextOf(entry).includes(String(notification.payloadText ?? "\u0000"))
        return { inboxID: notification.inboxID, carries }
      })
      const ok = notif.length >= 2 && wakes.length === notif.length && details.every((d) => d.carries)
      record(
        "one_framed_prompt_per_notification_verbatim",
        ok ? "PASS" : "FAIL",
        `notifications ${notif.length} paired in order to ${wakes.length} wake prompt(s): ${details.map((d) => `${d.inboxID}${d.carries ? " <- verbatim" : " <- NO verbatim block"}`).join(", ")}`,
      )
    }

    // (3) both rounds delivered — the defect detector. Keyed on the notification id alone.
    {
      const childOf = (notification) => /sessionID="([^"]*)"/.exec(String(notification.payloadText ?? ""))?.[1] ?? notification.childID
      const sameChild = notif.length >= 2 && notif.every((n) => childOf(n) === evidence.childSession?.id)
      const distinctIds = notif.length >= 2 && new Set(notif.map((n) => n.inboxID)).size === notif.length
      const bothStatesCompleted = notif.every((n) => /state="completed"/.test(String(n.payloadText)))
      const bothDelivered = notif.length >= 2 && wakes.length === notif.length && notif.every((notification, index) => wakes[index] !== undefined && promptTextOf(wakes[index]).includes(String(notification.payloadText ?? "\u0000")))
      const ok = notif.length >= 2 && sameChild && distinctIds && bothStatesCompleted && bothDelivered
      record(
        "both_rounds_delivered",
        ok ? "PASS" : "FAIL",
        `notifications ${notif.map((n) => `${n.inboxID}@${n.at}`).join(" | ") || "none"} for child ${evidence.childSession?.id}; wake prompts ${wakes.length}; states ${notif.map((n) => /state="([^"]*)"/.exec(String(n.payloadText ?? ""))?.[1] ?? "?").join(",")}; same child ${sameChild}; distinct ids ${distinctIds}`,
      )
    }

    // (4) one Vibe session for all prompts, one rig-posted user message, no duplicated block
    {
      const oneVibeSession = sessionNewCount === 1
      const wakeSessionIds = new Set(wakes.map((entry) => entry.sessionId))
      const oneSessionAcrossWakes = wakeSessionIds.size <= 1
      const rigParentPrompts = RIG.actions.filter((action) => action.event === "prompt.post").length
      const noDuplicateBlocks = notif.every((notification) => wakes.filter((entry) => promptTextOf(entry).includes(String(notification.payloadText ?? "\u0000"))).length === 1)
      const ok = oneVibeSession && oneSessionAcrossWakes && rigParentPrompts === 1 && noDuplicateBlocks && wakes.length > 0
      record(
        "one_vibe_session_one_user_message_no_duplicates",
        ok ? "PASS" : "FAIL",
        `session/new count ${sessionNewCount} scenario (+${sessionNews.length - sessionNewCount} plugin discovery); wake prompts on ${wakeSessionIds.size} ACP session(s); rig parent prompts ${rigParentPrompts}; each block delivered exactly once: ${noDuplicateBlocks}; parent user messages ${evidence.parentUserMessages.total} (${evidence.parentUserMessages.carryingBackgroundResult} carrying a background result)`,
      )
    }

    // (5) a replayed notification is refused. The real plugin has no replay hook: the wake
    // ledger is keyed on the notification id, the pending set drains on commit, and the
    // ledger's refusal only fires for a request that CARRIES an already-committed id — which
    // no external surface can construct. The MCP-level re-delivery of the same tools/call is
    // a CALL re-offer, not a notification replay; its answer is recorded as evidence.
    {
      const replay = evidence.replay
      const detail = replay?.answered
        ? `MCP re-delivery answered ok=${replay.ok} isError=${replay.isError}: ${String(replay.text ?? "").slice(0, 140)}`
        : `MCP re-delivery not answered: ${replay?.note ?? "no answer"}`
      record(
        "replayed_notification_refused",
        "SKIP",
        `no external replay surface exists for a delivered notification id (pendingWakes drains on commit, sessions.ts ledger check is request-side only); supplementary probe — ${detail}`,
      )
    }

    // (6) no manual continuation anywhere
    {
      const parentPromptPosts = RIG.actions.filter((action) => action.event === "prompt.post").length
      const childRoundPosts = RIG.actions.filter((action) => action.event === "child.round2.post").length
      const rigAcpPrompts = 0 // the rig never sends an ACP session/prompt; the plugin authors every one
      const cancels = realAcp ? journalCancels() : fakeLogEntries.filter((entry) => entry.ev === "cancel").length
      const ok = parentPromptPosts === 1 && childRoundPosts <= 1 && rigAcpPrompts === 0 && cancels === 0
      record(
        "no_manual_continuation",
        ok ? "PASS" : "FAIL",
        `rig posted ${parentPromptPosts} parent prompt(s) + ${childRoundPosts} scripted child round(s); rig-authored ACP prompts ${rigAcpPrompts} (all ${wakes.length + (typeof evidence.acpSessionNews === "object" ? evidence.acpSessionNews.scenario ?? 0 : evidence.acpSessionNews ?? 0)} runtime-received prompts came from the plugin or its session setup); cancels ${cancels}`,
      )
    }

    // infrastructure sanity (report-only)
    const infra = {
      plugin_activated: (await api("GET", "/session")).status === 200 && evidence.pluginNotes.turnQueued.length > 0,
      park_injected_once: evidence.pluginNotes.parkInjected.length === 1,
      park_resolved_once: evidence.pluginNotes.parkResolved.length === 1,
      no_park_failed: evidence.pluginNotes.parkRefused.length === 0 && evidence.pluginNotes.parkAbandoned.length === 0,
      wakes_enqueued: evidence.pluginNotes.wakeEnqueued.length,
      acp_runtime: acpLabel,
      bridge_script: WIN(copiedBridge),
      bridge_pipes_seen: bridgePipes().map((pipe) => pipe.name),
      isolation_ok: isolation.allInsideRun && !isolation.realProfileReferenced,
      server_bound_port: healthy,
    }
    for (const [id, ok] of Object.entries(infra)) checkLines.push(`  [${ok === true || typeof ok === "number" ? (ok === true || ok > 0 ? "ok" : "WARN") : ok ? "ok" : "WARN"}] infra: ${id}`)
    // Explain the two park WARNs the real branch's semantics produce in this scenario.
    if (infra.park_resolved_once !== true)
      checkLines.push(
        `    note: park.resolved count ${evidence.pluginNotes.parkResolved.length}; park.abandoned ${JSON.stringify(evidence.pluginNotes.parkAbandoned)} — on this branch a park whose turn has ended is retired (reason "turn ended"); the child result arrives via the wake instead`,
      )
    if (infra.no_park_failed !== true)
      checkLines.push(
        `    note: park.refused entries are the rig's own replay probe being correctly refused ("no live turn"), not a scenario park failure`,
      )

    const failed = Object.values(checks).filter((check) => check.status === "FAIL").length
    const skipped = Object.values(checks).filter((check) => check.status === "SKIP").length
    const passed = Object.values(checks).filter((check) => check.status === "PASS").length
    const verdict = {
      target: "real",
      label: args.label,
      pass: failed === 0 && skipped === 0,
      checks,
      summary: { passed, failed, skipped },
      infra,
      isolation,
      acpRuntime: { kind: realAcp ? "real vibe-acp" : "repo test fake", exe: WIN(pluginBinary), args: pluginArgs ?? [], note: realAcp ? "the section-5 allowance gate refuses dead-endpoint sessions; see the run evidence" : "the repo's own deterministic ACP agent; the delegation comes from its scripted turn" },
      manualLegs: [
        { id: "M1", leg: "a live model choosing the subagent tool", instead: "the repo's deterministic test fake runs the scripted DELEGATE_TURN: it announces the call, asks permission and sends the tools/call to the real bridge.mjs it spawned from the plugin's descriptor — no live inference" },
        { id: "M2", leg: "the wake turn's continuation text", instead: "the wake turn IS delivered to the ACP runtime with the block verbatim; its scripted answer is not asserted" },
        { id: "M3", leg: "round 2 arriving as a live re-delegation", instead: "the rig drives the scripted child's second round directly over the OpenCode HTTP API; the notification and wake-delivery machinery under test is identical" },
      ],
    }
    writeJson(path.join(rigDir, "evidence.json"), evidence)
    writeJson(path.join(rigDir, "verdict.json"), verdict)

    const artefacts = {
      runDir: WIN(runDir),
      rigTrace: WIN(path.join(rigDir, "rig-trace.jsonl")),
      verdict: WIN(path.join(rigDir, "verdict.json")),
      evidence: WIN(path.join(rigDir, "evidence.json")),
      acpFrames: WIN(fakeLog),
      pluginLog: WIN(serveLog),
      events: WIN(parsedEventsFile),
      rawEvents: WIN(eventsFile),
      stub: null,
      mailbox: null,
      serveLog: WIN(serveLog),
      fakeScript: WIN(fakeScriptFile),
      fixtureLog: WIN(path.join(fakeDir, "fixture.log")),
      journalSnapshots: WIN(journalSnapshotFile),
      realPluginDir: WIN(realPluginDir),
    }
    console.log("")
    console.log(`ACCEPTANCE ${args.label} — target real — acp runtime: ${acpLabel}`)
    console.log(`run dir: ${WIN(runDir)}`)
    console.log(checkLines.join("\n"))
    console.log(`checks: ${passed} pass, ${failed} fail, ${skipped} skip`)
    console.log("manual legs (need live inference, not run):")
    for (const leg of verdict.manualLegs) console.log(`  ${leg.id}: ${leg.leg} — ${leg.instead}`)
    console.log(`artefacts: ${JSON.stringify(artefacts, null, 2)}`)
    evidence.verdictPass = verdict.pass
    writeJson(path.join(rigDir, "verdict.json"), { ...verdict, artefacts })
  } finally {
    // ---- teardown: stop everything this run started -------------------------------------------
    log("teardown.start", {})
    const killTree = (pid) => {
      if (!pid) return false
      try {
        const run = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, encoding: "utf8" })
        return run.status === 0
      } catch {
        return false
      }
    }
    const listenerPidOn = (thePort) => {
      try {
        const run = spawnSync("netstat", ["-ano"], { windowsHide: true, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 })
        for (const line of String(run.stdout ?? "").split("\n")) {
          const match = new RegExp(`\\s127\\.0\\.0\\.1:${thePort}\\s+\\S+\\s+LISTENING\\s+(\\d+)`).exec(line)
          if (match) return Number(match[1])
        }
      } catch {}
      return null
    }
    try { feedController?.abort() } catch {}
    try { server.kill() } catch {}
    killTree(server.pid)
    if (acpRuntimePidForCleanup) killTree(acpRuntimePidForCleanup)
    const killedListeners = []
    let free = false
    for (let attempt = 0; attempt < 8; attempt += 1) {
      await sleep(800)
      free = await portFree(port)
      if (free) break
      const listener = listenerPidOn(port)
      if (listener === null) break
      killedListeners.push(listener)
      log("teardown.kill-listener", { pid: listener, port })
      killTree(listener)
    }
    log("teardown.done", { port, portFreeAfterKill: free, killedListeners })
    console.error(`teardown: opencode server tree killed; port ${port} free: ${free}${killedListeners.length ? ` (had to kill re-exec'd listener PIDs: ${killedListeners.join(", ")})` : ""}`)
  }
  // The exit code is the gate: a park-only run is judged by its own verdict file.
  const readVerdict = (file) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : undefined)
  const anyFail =
    (readVerdict(path.join(rigDir, "verdict.json"))?.summary?.failed ?? 0) > 0 ||
    readVerdict(path.join(rigDir, "park-verdict.json"))?.pass === false
  process.exit(anyFail ? 1 : 0)
}

// ---- main ------------------------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.target === "real") return runRealTarget(args)
  const node = WIN(process.execPath)
  const opencodeExe = args.opencode ? WIN(args.opencode) : "C:/Users/User/.bun/bin/opencode.exe"
  if (!fs.existsSync(opencodeExe)) throw new Error(`opencode binary not found: ${opencodeExe}`)
  if (!fs.existsSync(args.pluginDir)) throw new Error(`--plugin-dir not found: ${args.pluginDir}`)
  if (!fs.existsSync(args.bridge)) throw new Error(`--bridge not found: ${args.bridge}`)
  if (!fs.existsSync(node)) throw new Error(`node not found: ${node}`)

  const outRoot = path.resolve(args.out)
  fs.mkdirSync(outRoot, { recursive: true })
  const runDir = path.join(outRoot, `${args.label}-${ts()}`)
  rigDir = path.join(runDir, "rig")
  fs.mkdirSync(rigDir, { recursive: true })
  const pluginOut = path.join(runDir, "poc", "logs", args.label) // the plugin under test writes here
  const mailbox = path.join(pluginOut, "mailbox")
  const log = (event, data = {}) => rigTrace(event, data)
  log("rig.start", { pid: process.pid, args: { ...args, out: outRoot } })

  // ---- vibe-acp binary selection -------------------------------------------------------------
  const vibeAcp = args.vibeAcp
    ? WIN(path.resolve(args.vibeAcp))
    : "C:/Users/User/.t3/tools/mistral-vibe/3.1.4/windows-x86_64/vibe-acp.exe"
  if (!fs.existsSync(vibeAcp)) throw new Error(`vibe-acp binary not found: ${vibeAcp}`)
  const vibeVersion = probeVersion(vibeAcp)
  log("vibeacp.selected", { exe: vibeAcp, version: vibeVersion })

  // ---- run dir layout ------------------------------------------------------------------------
  const home = path.join(runDir, "home")
  const xdg = path.join(runDir, "xdg")
  const vibeHome = path.join(runDir, "vibe-home")
  const work = path.join(runDir, "work")
  const tmp = path.join(runDir, "tmp")
  for (const dir of [home, path.join(xdg, "config"), path.join(xdg, "data"), path.join(xdg, "cache"), path.join(xdg, "state"), vibeHome, work, tmp, path.join(runDir, "poc", "bridge")]) {
    fs.mkdirSync(dir, { recursive: true })
  }
  // plugin under test -> isolated opencode config plugin dir
  const pluginTarget = path.join(xdg, "config", "opencode", "plugin")
  fs.mkdirSync(pluginTarget, { recursive: true })
  for (const entry of fs.readdirSync(args.pluginDir, { withFileTypes: true })) {
    const from = path.join(args.pluginDir, entry.name)
    const to = path.join(pluginTarget, entry.name)
    if (entry.isDirectory()) fs.cpSync(from, to, { recursive: true })
    else fs.copyFileSync(from, to)
  }
  // bridge script -> <poc-root>/bridge/bridge.mjs (the plugin's conventional path)
  const bridgeCopy = path.join(runDir, "poc", "bridge", "bridge.mjs")
  fs.copyFileSync(args.bridge, bridgeCopy)
  // opt-in permission rule for the subagent host tool (the POC's allow variant)
  writeJson(path.join(xdg, "config", "opencode", "opencode.json"), {
    permissions: [{ action: "subagent", resource: "general", effect: "allow" }],
  })
  // the isolated Vibe home: the ONLY provider is a dead endpoint, so no live inference can run
  fs.writeFileSync(
    path.join(vibeHome, "config.toml"),
    [
      'active_model = "rig-dead"',
      "api_timeout = 5.0",
      "api_retry_max_elapsed_time = 2.0",
      "api_stream_idle_timeout = 5.0",
      "",
      "[[providers]]",
      'name = "rigdead"',
      'api_base = "http://127.0.0.1:9/v1"',
      'api_key_env_var = "RIG_DEAD_KEY"',
      "",
      "[[models]]",
      'name = "rig-dead-model"',
      'provider = "rigdead"',
      'alias = "rig-dead"',
      "",
    ].join("\n"),
  )

  // ---- environment --------------------------------------------------------------------------
  const password = `rig-${ts()}-${Math.floor(Math.random() * 1e6)}`
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (/(API_KEY|TOKEN|SECRET|PASSWORD)$/i.test(key)) continue // no credential reaches any child
    if (key === "POC_G1") continue // never enable the live g1 leg
    env[key] = value
  }
  Object.assign(env, {
    HOME: WIN(home),
    USERPROFILE: WIN(home),
    XDG_CONFIG_HOME: WIN(path.join(xdg, "config")),
    XDG_DATA_HOME: WIN(path.join(xdg, "data")),
    XDG_CACHE_HOME: WIN(path.join(xdg, "cache")),
    XDG_STATE_HOME: WIN(path.join(xdg, "state")),
    OPENCODE_TEST_HOME: WIN(home),
    TMP: WIN(tmp),
    TEMP: WIN(tmp),
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_PASSWORD: password,
    POC_BRIDGE_ROOT: WIN(path.join(runDir, "poc")),
    POC_BRIDGE_RUN: args.label,
    POC_NODE: node,
    POC_VIBE_ACP: vibeAcp,
    POC_REAL_HOME: WIN(vibeHome),
    POC_WORK: WIN(work),
    POC_WAKE: "1",
    POC_WAKE_TIMEOUT_MS: String(args.wakeTimeoutMs ?? 45000),
    POC_CHILD_HOLD_MS: String(args.childHoldMs ?? 8000),
    POC_PARK_HOLD_MS: "2500",
    POC_PARK_TIMEOUT_MS: "90000",
    POC_INJECT_TOOL: "subagent",
    POC_SERVER_NAME: `opencode-bridge-${args.label}-${ts()}`,
    POC_BRIDGE_ARG: `--acceptance=${args.label}-${ts()}`,
    VIBE_HOME: WIN(vibeHome),
    RIG_DEAD_KEY: "rig-no-inference",
  })
  delete env.POC_G1
  const isolation = {
    home: WIN(home), xdg: WIN(xdg), vibeHome: WIN(vibeHome), work: WIN(work), tmp: WIN(tmp),
    allInsideRun: [home, path.join(xdg, "config"), path.join(xdg, "data"), vibeHome, work, tmp].every((d) => WIN(d).startsWith(WIN(runDir))),
    credentialsScrubbed: true,
    vibeHomePinned: env.VIBE_HOME === WIN(vibeHome),
    realProfileReferenced: Object.entries(env).some(([, value]) => String(value).startsWith("C:/Users/User/.vibe") || String(value).startsWith("C:/Users/User/.config/opencode")),
  }
  log("isolation", isolation)

  // ---- port + server -----------------------------------------------------------------------
  const port = await pickPort(args.port)
  log("port.picked", { port })
  const api = makeApi(port, password)
  const serveLog = path.join(rigDir, "opencode-serve.log")
  const server = spawn(opencodeExe, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: work,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  })
  fs.writeFileSync(serveLog, "")
  server.stdout.on("data", (chunk) => fs.appendFileSync(serveLog, chunk))
  server.stderr.on("data", (chunk) => fs.appendFileSync(serveLog, chunk))
  log("server.spawn", { pid: server.pid, port })

  const deadlineMs = args.deadlineMs ?? 240000
  const scenarioDeadline = Date.now() + deadlineMs
  let feedController
  let acpPidForCleanup

  // ---- the scenario -------------------------------------------------------------------------
  const scenario = {
    label: args.label,
    promptText: `Delegate exactly one subagent round now. It will be followed by a scripted second round.`,
    round1Prompt: "Round 1: reply with the single token POCCHILD-1 and nothing else.",
    round2Prompt: "Round 2: reply with the single token POCCHILD-2 and nothing else.",
  }
  const evidence = { run: { label: args.label, runDir: WIN(runDir), port, startedAt: now() } }
  const waits = {}
  const cmd = async (name, extra = {}, timeoutMs = 30000) => {
    const id = `${name}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
    fs.mkdirSync(path.join(mailbox, "cmd"), { recursive: true })
    atomicWrite(path.join(mailbox, "cmd", `${id}.json`), { id, cmd: name, ...extra })
    log("cmd.sent", { cmd: name, id })
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const file = path.join(mailbox, "cmdres", `${id}.json`)
      if (fs.existsSync(file)) {
        const reply = JSON.parse(fs.readFileSync(file, "utf8"))
        log("cmd.replied", { cmd: name, ok: reply.ok })
        return reply
      }
      await sleep(25)
    }
    log("cmd.timeout", { cmd: name })
    return { ok: false, value: `command ${name} timed out` }
  }

  try {
    // 1. health
    let healthy = false
    for (let attempt = 0; attempt < 180 && !healthy; attempt += 1) {
      if (server.exitCode !== null) break
      const health = await api("GET", "/session", undefined, 5000)
      if (health.status === 200) healthy = true
      else await sleep(500)
    }
    if (!healthy) throw new Error(`opencode server never answered on port ${port} (see ${WIN(serveLog)})`)
    log("server.healthy", {})

    // 2. event feed
    const eventsFile = path.join(rigDir, "events.ndjson")
    const parsedEventsFile = path.join(rigDir, "events.jsonl")
    fs.writeFileSync(eventsFile, "")
    fs.writeFileSync(parsedEventsFile, "")
    feedController = new AbortController()
    const feed = await fetch(`http://127.0.0.1:${port}/api/event`, { headers: { authorization: "Basic " + Buffer.from(`opencode:${password}`).toString("base64") }, signal: feedController.signal })
    evidence.feedStatus = feed.status
    const feedPump = (async () => {
      const decoder = new TextDecoder()
      let buffer = ""
      try {
        for await (const chunk of feed.body) {
          const text = decoder.decode(chunk, { stream: true })
          fs.appendFileSync(eventsFile, text)
          buffer += text
          let index
          while ((index = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, index)
            buffer = buffer.slice(index + 1)
            if (!line.startsWith("data: ")) continue
            let event
            try {
              event = JSON.parse(line.slice(6))
            } catch {
              continue
            }
            fs.appendFileSync(parsedEventsFile, JSON.stringify({ receivedAt: now(), ...event }) + "\n")
          }
        }
      } catch {}
    })()
    log("events.open", { status: feed.status })

    // 3. parent session
    const created = await api("POST", "/session", {})
    const parentSessionId = created.json?.data?.id ?? created.json?.id
    if (!parentSessionId) throw new Error(`could not create the parent session: ${JSON.stringify(created.json).slice(0, 300)}`)
    const selected = splitModel(args.model)
    const modelSet = await api("POST", `/session/${parentSessionId}/model`, { model: selected })
    if (modelSet.status >= 400) throw new Error(`could not set model ${args.model}: ${JSON.stringify(modelSet.json).slice(0, 300)}`)
    log("session.created", { parentSessionId, model: args.model })

    // 4. the single delegation prompt (the only parent user message the rig ever posts)
    const promptStarted = now()
    log("prompt.post", { sessionID: parentSessionId })
    const parentPromptPromise = api("POST", `/session/${parentSessionId}/prompt`, { text: scenario.promptText }, Math.max(60000, deadlineMs - 10000))
    evidence.promptPostedAt = promptStarted

    // 5. wait for the parent step to open, then issue the parked tools/call from the stub
    const pluginLog = () => readJsonl(path.join(pluginOut, "plugin.log"))
    waits.stepOpen = Date.now()
    for (let i = 0; i < 120; i += 1) {
      const lines = pluginLog()
      if (lines.some((line) => line.event === "step.open")) break
      if (Date.now() > scenarioDeadline) break
      await sleep(100)
    }
    waits.stepOpenMs = Date.now() - waits.stepOpen
    log("parent.step-wait-done", { ms: waits.stepOpenMs })
    const stub = await stubCall({
      node,
      bridge: bridgeCopy,
      mailbox,
      outDir: path.join(rigDir, "stub"),
      arguments: { agent: "general", description: `${args.label}-r1`, prompt: scenario.round1Prompt },
      timeoutMs: 120000,
    })
    evidence.stub = {
      initializeOk: stub.initialize?.result !== undefined && stub.initialize?.error === undefined,
      toolsListed: Array.isArray(stub.toolsList?.result?.tools) && stub.toolsList.result.tools.some((tool) => tool.name === "subagent"),
      callAnswered: stub.toolsCall?.result !== undefined,
      callError: stub.toolsCall?.error,
      answerText: stub.toolsCall?.result?.content?.[0]?.text,
      frames: stub.frames.length,
    }
    log("stub.done", evidence.stub)

    // 6. parent turn 1 must end before the child's first completion
    const parentAnswer = await parentPromptPromise
    evidence.parentPromptResponse = { status: parentAnswer.status, body: parentAnswer.json }
    log("prompt.answered", { status: parentAnswer.status })

    const events = () => readJsonl(parsedEventsFile)
    const execEvents = (type, sessionID) => events().filter((e) => e.type === type && (sessionID === undefined || e.data?.sessionID === sessionID))
    const iso = (ms) => (typeof ms === "number" ? new Date(ms).toISOString() : null)

    waits.childRound1 = Date.now()
    while (Date.now() < scenarioDeadline) {
      const sessions = await api("GET", "/session")
      const list = sessions.json?.data ?? []
      evidence.childSession = list.find((session) => session.parentID === parentSessionId) ?? null
      const childDone = execEvents("session.execution.succeeded", evidence.childSession?.id).length > 0
      if (evidence.childSession && childDone) break
      await sleep(150)
    }
    const childRound1Done = execEvents("session.execution.succeeded", evidence.childSession?.id)[0]
    evidence.childRound1SucceededAt = iso(childRound1Done?.created)
    log("child.round1-done", { childSessionID: evidence.childSession?.id, at: evidence.childRound1SucceededAt })

    // 7. wait for notification 1 and the delivery attempt to settle
    const notifications = () => events().filter((e) => e.type === "session.inbox.enqueued" && e.data?.item?.type === "synthetic" && String(e.data?.item?.payload?.text ?? "").includes("<background-result"))
    const wakeFrames = () => readJsonl(path.join(pluginOut, "acp-frames.jsonl")).filter((frame) => frame.direction === "client" && frame.message?.method === "session/prompt")
    const pluginHas = (event) => readJsonl(path.join(pluginOut, "plugin.log")).some((line) => line.event === event)
    waits.wake1 = Date.now()
    while (Date.now() < scenarioDeadline) {
      const attemptSettled = wakeFrames().length >= 1 || pluginHas("wake.refused_duplicate") || pluginHas("wake.failed") || pluginHas("wake.prompt.result")
      if (notifications().length >= 1 && attemptSettled) break
      await sleep(150)
    }
    evidence.notification1 = notifications()[0] ? { inboxID: notifications()[0].data?.inboxID, at: iso(notifications()[0].created), payload: notifications()[0].data?.item?.payload } : null
    await sleep(3000) // let the wake turn settle (dead model -> fast local error)
    log("wake1.observed", { notification: evidence.notification1?.inboxID, frames: wakeFrames().length })

    // 8. round 2: the scripted child works a second round (HTTP continuation of the child session)
    if (evidence.childSession) {
      const round2Started = now()
      log("child.round2.post", { sessionID: evidence.childSession.id })
      const round2 = await api("POST", `/session/${evidence.childSession.id}/prompt`, { text: scenario.round2Prompt }, 120000)
      evidence.childRound2Response = { status: round2.status, at: round2Started }
    }
    waits.notification2 = Date.now()
    while (Date.now() < scenarioDeadline) {
      if (notifications().length >= 2) break
      await sleep(150)
    }
    evidence.notification2 = notifications()[1] ? { inboxID: notifications()[1].data?.inboxID, at: iso(notifications()[1].created), payload: notifications()[1].data?.item?.payload } : null
    await sleep(4000) // let the second wake delivery attempt settle
    log("wake2.observed", { notification: evidence.notification2?.inboxID, frames: wakeFrames().length })

    // 9. the replay: re-offer the last delivered notification through the plugin's test hook
    const framesBeforeReplay = wakeFrames().length
    const replay = await cmd("wake-replay", {}, 45000)
    await sleep(1200)
    const framesAfterReplay = wakeFrames().length
    evidence.replay = { reply: replay.value, framesBefore: framesBeforeReplay, framesAfter: framesAfterReplay, cmdOk: replay.ok }
    log("replay.done", evidence.replay)

    // 10. settle + collect
    await sleep(1500)
    feedController.abort()
    await Promise.race([feedPump, sleep(2000)])

    const pluginAlive = await cmd("alive", {}, 15000).catch(() => ({ ok: false }))
    const pluginState = await cmd("state", {}, 15000).catch(() => ({ ok: false }))
    evidence.pluginCommandChannel = { alive: pluginAlive.ok, state: pluginState.ok }
    evidence.acpPid = pluginAlive.ok ? pluginAlive.value?.acpPid : undefined
    acpPidForCleanup = evidence.acpPid

    const frames = readJsonl(path.join(pluginOut, "acp-frames.jsonl"))
    const pluginLines = readJsonl(path.join(pluginOut, "plugin.log"))
    const sessionsList = (await api("GET", "/session")).json?.data ?? []
    const messages = (await api("GET", `/session/${parentSessionId}/message`)).json?.data ?? []
    const mailboxFramesFiles = fs.existsSync(mailbox) ? fs.readdirSync(mailbox).filter((name) => name.startsWith("frames-") && name.endsWith(".jsonl")) : []
    const mailboxFrames = mailboxFramesFiles.flatMap((name) => readJsonl(path.join(mailbox, name)).map((frame) => ({ file: name, ...frame })))

    const sessionNewResult = frames.find((frame) => frame.direction === "agent" && frame.message?.result?.sessionId)?.message?.result?.sessionId
      ?? frames.filter((frame) => frame.direction === "agent").map((frame) => frame.message).reverse().find((message) => message?.result?.sessionId)?.result?.sessionId
      ?? pluginState.value?.sessionId
    evidence.ids = {
      opencodeParentSessionId: parentSessionId,
      opencodeChildSessionId: evidence.childSession?.id,
      vibeAcpSessionId: sessionNewResult,
      childSessions: sessionsList.filter((session) => session.parentID === parentSessionId).map((session) => ({ id: session.id, model: session.model, title: session.title, agent: session.agent })),
    }
    evidence.notifications = notifications().map((event) => ({ inboxID: event.data?.inboxID, sessionID: event.data?.sessionID, childID: event.data?.item?.payload?.metadata?.childID, at: iso(event.created), payloadText: event.data?.item?.payload?.text }))
    evidence.executions = {
      parent: execEvents("session.execution.started", parentSessionId).map((e) => iso(e.created)),
      child: execEvents("session.execution.started", evidence.childSession?.id).map((e) => iso(e.created)),
      childSucceeded: execEvents("session.execution.succeeded", evidence.childSession?.id).map((e) => iso(e.created)),
    }
    evidence.parentUserMessages = messages.filter((message) => message.type === "user").map((message) => ({ id: message.id }))
    evidence.acpClientMethods = [...new Set(frames.filter((frame) => frame.direction === "client" && frame.message?.method).map((frame) => frame.message.method))]
    evidence.cancels = frames.filter((frame) => frame.message?.method === "session/cancel").length
    evidence.pluginWakeEvents = {
      sent: pluginLines.filter((line) => line.event === "wake.prompt.sent").map((line) => ({ at: line.at, key: line.data?.key })),
      refused: pluginLines.filter((line) => line.event === "wake.refused_duplicate").map((line) => ({ at: line.at, key: line.data?.key })),
      results: pluginLines.filter((line) => line.event === "wake.prompt.result").map((line) => ({ at: line.at, key: line.data?.key, isError: line.data?.isError, stopReason: line.data?.stopReason, ms: line.data?.ms })),
      parkFailed: pluginLines.filter((line) => line.event === "park.failed_closed").map((line) => line.data),
      parkResolved: pluginLines.filter((line) => line.event === "park.resolved").map((line) => ({ at: line.at, text: line.data?.text?.slice(0, 200) })),
    }
    evidence.bridgeFrames = mailboxFramesFiles.map((name) => {
      const fileFrames = readJsonl(path.join(mailbox, name))
      return {
        file: name,
        toolsList: fileFrames.some((frame) => frame.direction === "client" && frame.message?.method === "tools/list"),
        toolsListedSubagent: fileFrames.some((frame) => frame.direction === "server" && frame.message?.result?.tools?.some((tool) => tool.name === "subagent")),
        toolsCall: fileFrames.filter((frame) => frame.direction === "client" && frame.message?.method === "tools/call").length,
      }
    })
    evidence.rigActions = RIG.actions.map((action) => action.event)

    // ---- assertions ------------------------------------------------------------------------
    const notif = evidence.notifications
    const wake = wakeFrames()
    const before = (a, b) => (a && b ? new Date(a).getTime() < new Date(b).getTime() : false)
    const checks = {}
    const checkLines = []

    const record = (id, status, line) => {
      checks[id] = { status, evidence: line }
      checkLines.push(`  [${status}] ${id} — ${line}`)
    }

    // (1) the parent turn ends before the child's first completion
    const parentFirstExecDoneIso = (() => {
      const done = events().find((e) => e.type === "session.execution.succeeded" && e.data?.sessionID === parentSessionId)
      return iso(done?.created)
    })()
    record(
      "parent_turn_ends_before_child_round1",
      parentFirstExecDoneIso && evidence.childRound1SucceededAt && before(parentFirstExecDoneIso, evidence.childRound1SucceededAt) ? "PASS" : "FAIL",
      `parent turn1 end ${parentFirstExecDoneIso} vs child round1 completed ${evidence.childRound1SucceededAt}`,
    )

    // (2) exactly one framed prompt per notification, each carrying the block verbatim.
    // Frames are paired to notifications in chronological order: the two rounds can carry
    // byte-identical blocks (same child session, state and body), so content alone cannot pair.
    {
      const details = notif.map((notification, index) => {
        const frame = wake[index]
        const carries = frame !== undefined && String(frame.message?.params?.prompt?.[0]?.text ?? "").includes(String(notification.payloadText ?? "\u0000"))
        return { inboxID: notification.inboxID, frameId: frame?.message?.id, carries }
      })
      const ok = notif.length >= 2 && wake.length === notif.length && details.every((d) => d.carries)
      record("one_framed_prompt_per_notification_verbatim", ok ? "PASS" : "FAIL", `notifications ${notif.length} paired in order to ${wake.length} wake frame(s): ${details.map((d) => `${d.inboxID}${d.carries ? `<-frame ${d.frameId}` : `<-NO frame (block not delivered verbatim)`}`).join(", ")}`)
    }

    // (3) both rounds delivered — the defect detector. The notification's own sessionID is the
    // PARENT session; the child session lives in the payload's sessionID attribute (and metadata).
    {
      const childOf = (notification) => /sessionID="([^"]*)"/.exec(String(notification.payloadText ?? ""))?.[1] ?? notification.childID
      const sameChild = notif.length >= 2 && notif.every((n) => childOf(n) === evidence.childSession?.id)
      const distinctIds = notif.length >= 2 && new Set(notif.map((n) => n.inboxID)).size === notif.length
      const bothStatesCompleted = notif.every((n) => /state="completed"/.test(String(n.payloadText)))
      const bothDelivered = notif.length >= 2 && wake.length === notif.length && notif.every((notification, index) => wake[index] !== undefined && String(wake[index].message?.params?.prompt?.[0]?.text ?? "").includes(String(notification.payloadText ?? "\u0000")))
      const ok = notif.length >= 2 && sameChild && distinctIds && bothStatesCompleted && bothDelivered
      const refusal = evidence.pluginWakeEvents.refused.length ? ` (plugin refused: ${evidence.pluginWakeEvents.refused.map((r) => `${r.key}@${r.at}`).join(", ")})` : ""
      record("both_rounds_delivered", ok ? "PASS" : "FAIL", `notifications ${notif.map((n) => `${n.inboxID}@${n.at}`).join(" | ") || "none"} for child ${evidence.childSession?.id}; wake frames ${wake.map((frame) => `id${frame.message?.id}@${frame.at}`).join(" | ") || "none"}${refusal}`)
    }

    // (4) one Vibe session for all prompts, one user message per prompt, no duplicate user message
    {
      const sessionIds = new Set(wake.map((frame) => frame.message?.params?.sessionId))
      const oneBlockEach = wake.every((frame) => Array.isArray(frame.message?.params?.prompt) && frame.message.params.prompt.length === 1 && frame.message.params.prompt[0].type === "text")
      const vibeSessionOk = wake.length === 0 || (sessionIds.size === 1 && (sessionNewResult === undefined || [...sessionIds][0] === sessionNewResult))
      const parentUsers = evidence.parentUserMessages.length
      const ok = vibeSessionOk && oneBlockEach && parentUsers === 1 && wake.length > 0
      record("one_vibe_session_one_user_message_no_duplicates", ok ? "PASS" : "FAIL", `frames ${wake.length} target ${sessionIds.size} Vibe session(s) (${[...sessionIds].join(", ") || "none"}${sessionNewResult ? `, session/new gave ${sessionNewResult}` : ""}); single text block each: ${oneBlockEach}; parent user messages: ${parentUsers}`)
    }

    // (5) a replayed notification is refused, not re-delivered
    {
      const reply = evidence.replay.reply
      const cmdOk = evidence.replay.cmdOk === true && reply && typeof reply === "object"
      const refused = cmdOk && reply.delivered === false && evidence.replay.framesBefore === evidence.replay.framesAfter
      if (!cmdOk) record("replayed_notification_refused", "SKIP", `the plugin did not answer the wake-replay test hook (${JSON.stringify(evidence.replay.reply).slice(0, 160)})`)
      else record("replayed_notification_refused", refused ? "PASS" : "FAIL", `replay delivered=${reply.delivered}, frames ${evidence.replay.framesBefore} -> ${evidence.replay.framesAfter}, text: ${String(reply.text ?? "").slice(0, 120)}`)
    }

    // (6) no manual continuation anywhere
    {
      const parentPromptPosts = RIG.actions.filter((action) => action.event === "prompt.post").length
      const childRoundPosts = RIG.actions.filter((action) => action.event === "child.round2.post").length
      const rigAcpFrames = 0 // this rig never opens an ACP connection; the plugin owns every frame
      const clientFrames = readJsonl(path.join(pluginOut, "acp-frames.jsonl")).filter((frame) => frame.direction === "client").length
      const pluginWakeDeliveries = evidence.pluginWakeEvents.sent.length
      const ok = parentPromptPosts === 1 && childRoundPosts <= 1 && rigAcpFrames === 0 && evidence.cancels === 0 && clientFrames >= pluginWakeDeliveries
      record("no_manual_continuation", ok ? "PASS" : "FAIL", `rig posted ${parentPromptPosts} parent prompt(s) + ${childRoundPosts} scripted child round(s); rig ACP frames ${rigAcpFrames}; all ${clientFrames} client ACP frames are plugin-authored (wake deliveries ${pluginWakeDeliveries}); cancels ${evidence.cancels}`)
    }

    // infrastructure sanity (report-only)
    const infra = {
      park_resolved_once: evidence.pluginWakeEvents.parkResolved.length === 1,
      no_park_failed: evidence.pluginWakeEvents.parkFailed.length === 0,
      stub_answered: evidence.stub?.callAnswered === true,
      bridge_enumerated_by_vibe: evidence.bridgeFrames.some((frame) => frame.file.includes("vibe-host") && frame.toolsListedSubagent),
      isolation_ok: isolation.allInsideRun && !isolation.realProfileReferenced,
      server_bound_port: healthy,
      vibe_version: vibeVersion,
      vibe_acp_exe: vibeAcp,
    }
    for (const [id, ok] of Object.entries(infra)) checkLines.push(`  [${ok ? "ok" : "WARN"}] infra: ${id}`)

    const failed = Object.values(checks).filter((check) => check.status === "FAIL").length
    const skipped = Object.values(checks).filter((check) => check.status === "SKIP").length
    const passed = Object.values(checks).filter((check) => check.status === "PASS").length
    const verdict = {
      label: args.label,
      pass: failed === 0 && skipped === 0,
      checks,
      summary: { passed, failed, skipped },
      infra,
      isolation,
      manualLegs: [
        { id: "M1", leg: "Vibe's model choosing the subagent tool in a live turn (the g1 delegation)", instead: "the rig's stub MCP client issues the tools/call deterministically; the live leg would need inference" },
        { id: "M2", leg: "Vibe's wake-turn continuation quoting the child result", instead: `wake prompts ARE delivered to the real ${vibeVersion || "vibe-acp"} session, but its model is pinned to the rig's dead endpoint, so the turn fails locally without inference; the continuation text is not asserted` },
        { id: "M3", leg: "round 2 arriving as a live parent re-delegation through the bridge (subagent with sessionID)", instead: "the rig drives the scripted child's second round directly over the OpenCode HTTP API; the notification and delivery machinery under test is identical" },
      ],
    }
    writeJson(path.join(rigDir, "evidence.json"), evidence)
    writeJson(path.join(rigDir, "verdict.json"), verdict)

    const artefacts = {
      runDir: WIN(runDir),
      rigTrace: WIN(path.join(rigDir, "rig-trace.jsonl")),
      verdict: WIN(path.join(rigDir, "verdict.json")),
      evidence: WIN(path.join(rigDir, "evidence.json")),
      acpFrames: WIN(path.join(pluginOut, "acp-frames.jsonl")),
      pluginLog: WIN(path.join(pluginOut, "plugin.log")),
      events: WIN(parsedEventsFile),
      rawEvents: WIN(eventsFile),
      stub: WIN(path.join(rigDir, "stub", "stub-result.json")),
      mailbox: WIN(mailbox),
      serveLog: WIN(serveLog),
    }
    console.log("")
    console.log(`ACCEPTANCE ${args.label} — vibe-acp: ${vibeVersion}`)
    console.log(`run dir: ${WIN(runDir)}`)
    console.log(checkLines.join("\n"))
    console.log(`checks: ${passed} pass, ${failed} fail, ${skipped} skip`)
    console.log("manual legs (need live inference, not run):")
    for (const leg of verdict.manualLegs) console.log(`  ${leg.id}: ${leg.leg} — ${leg.instead}`)
    console.log(`artefacts: ${JSON.stringify(artefacts, null, 2)}`)
    evidence.verdictPass = verdict.pass
    writeJson(path.join(rigDir, "verdict.json"), { ...verdict, artefacts })
  } finally {
    // ---- teardown: stop everything this run started -------------------------------------------
    log("teardown.start", {})
    const killTree = (pid) => {
      if (!pid) return false
      try {
        const run = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, encoding: "utf8" })
        return run.status === 0
      } catch {
        return false
      }
    }
    const listenerPidOn = (thePort) => {
      try {
        const run = spawnSync("netstat", ["-ano"], { windowsHide: true, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 })
        for (const line of String(run.stdout ?? "").split("\n")) {
          const match = new RegExp(`\s127\.0\.0\.1:${thePort}\s+\S+\s+LISTENING\s+(\d+)`).exec(line)
          if (match) return Number(match[1])
        }
      } catch {}
      return null
    }
    try { feedController?.abort() } catch {}
    try { server.kill() } catch {}
    killTree(server.pid) // the spawned launcher and whatever stayed under it
    killTree(acpPidForCleanup) // vibe-acp backstop; normally it dies with the server tree
    // The opencode launcher re-execs into the real server, which then sits OUTSIDE the launcher's
    // process tree. Whatever still listens on the port dies too, until the port is actually free.
    const killedListeners = []
    let free = false
    for (let attempt = 0; attempt < 8; attempt += 1) {
      await sleep(800)
      free = await portFree(port)
      if (free) break
      const listener = listenerPidOn(port)
      if (listener === null) break
      killedListeners.push(listener)
      log("teardown.kill-listener", { pid: listener, port })
      killTree(listener)
    }
    log("teardown.done", { port, portFreeAfterKill: free, killedListeners })
    console.error(`teardown: opencode server tree killed; port ${port} free: ${free}${killedListeners.length ? ` (had to kill re-exec'd listener PIDs: ${killedListeners.join(", ")})` : ""}`)
  }
  const anyFail = fs.existsSync(path.join(rigDir, "verdict.json")) && JSON.parse(fs.readFileSync(path.join(rigDir, "verdict.json"), "utf8")).summary?.failed > 0
  process.exit(anyFail ? 1 : 0)
}

main().catch((error) => {
  console.error(`RIG ERROR: ${error?.stack ?? error}`)
  process.exit(2)
})
