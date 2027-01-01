// A live OpenCode session driven end to end, for watching the plugin work.
//
// Unlike run-acceptance.mjs this asserts almost nothing: it boots opencode with the
// plugin built from a worktree, posts one prompt, and streams every message of every
// session it can see — the parent and any subagent sessions — to stdout and to
// <run>/transcript.jsonl. It exists so a human can read what actually happened, and so
// a subagent that is itself a Vibe agent can be exercised, which the assertion rig
// deliberately does not do (its child is scripted).
//
//   node tools/acceptance/live-session.mjs --plugin-root <worktree> \
//     --vibe-acp <vibe-acp.exe> --opencode <opencode.exe> \
//     --model vibe-agent/<id>#<variant> [--child-model <provider>/<model>[#<variant>]] \
//     --prompt-file <file.md> --out <dir> [--port 4790] [--deadline-ms 600000] \
//     [--work <dir>] [--instructions <file>] [--agent-instructions <text>] \
//     [--host-tools off|auto|<name,name>] [--pass-env <NAME>] [--vibe-home <dir>] \
//     [--claude-config-dir <dir>] \
//     [--permission default|allow|ask] [--answer once|always|reject,...] \
//     [--answer-delay-ms <ms>] [--linger-ms <ms>] \
//     [--second-prompt-file <file>] [--second-agent <name>] \
//     [--second-agent-instructions <text>] [--compact-after-first] [--expect-token <text>]
//
// `hostTools` is deliberately not set in the generated config: the automatic list this
// release ships is the thing under test. `--host-tools off` writes `[]` for the run that
// proves nothing bridges; `--host-tools a,b` writes that explicit allowlist. `--pass-env
// <NAME>` re-admits one credential the env filter would otherwise drop, and only the names
// given on the command line come back. `--child-model` defaults to the leg-C primary, so a
// single-purpose run such as the instructions leg needs no child of its own.
//
// `--permission ask` has OpenCode ask for `shell` and `edit`,
// and every ask a listed session publishes is recorded. `--answer` replies to those asks in
// the order the rig first observes them, each after `--answer-delay-ms` counted from that
// observation (the asks are polled every 500 ms); asks past the list stay unanswered and are
// recorded that way. `--linger-ms` keeps streaming after the parent turn ends, until
// the window is over and no later turn is running, so a background result's wake turn lands
// in the transcript instead of being cut off with the server. The run's own 240 s staleness
// stop still bounds a quiet window.
//
// `--second-prompt-file` posts a second prompt in the same session once the first turn has
// ended. `--second-agent` switches the session to that agent first; the agent is defined in
// the run's own config with `--second-agent-instructions` as its system text and the session
// model, so it still runs on this provider. `--compact-after-first` runs the host's own
// `/compact` in between and waits for `compaction.observed`. `--expect-token` records whether
// each final text carries the token. summary.json records both final texts, the agent each
// prompt ran as, the terminal compaction notes, and the token's presence.
//
// Nothing is written into --plugin-root; the plugin is copied into the run directory, and
// `<run>/tap/` is a wrapper package that imports the copy and tees the plugin's own
// `[vibe-agent]` notes to `<run>/plugin-stderr.log`. `opencode serve` swallows a plugin's
// console output, so without that tap the diagnostics exist but cannot be read.
//
// Every live run is bounded by ALLOWED_MODELS below. There is no override flag.

import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import net from "node:net"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { pendingPermissions, replyPermission } from "./permissions.mjs"

const WIN = (value) => String(value).replaceAll("\\", "/")
const ts = () => new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "")
const now = () => new Date().toISOString()
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ---- the model budget (owner rule; binding on every live run) --------------------------------
//
// `session` is the OpenCode session's own model, `child` is any model an agent could be set
// to. Anything not in this table is refused before OpenCode or Vibe is started. Variants are
// checked separately from ids because OpenCode carries them as `provider/model#variant`.

const ANY_VARIANT = "*"
const ALLOWED_MODELS = {
  session: {
    variants: new Set(["low", "high", "max", "xhigh"]),
    variantRequired: true,
    ids: new Map([
      ["vibe-agent/deepseek-v4-1-flash-1017", new Set(["high", "max", "xhigh"])],
      // The smallest model at its lowest level: whether the plugin's own texts are enough for it.
      ["vibe-agent/mistral-5-0-nano", new Set(["low"])],
    ]),
  },
  child: {
    variantRequired: false,
    ids: new Map([
      // Leg A: an agent provider running Claude Code behind OpenCode. `haiku` is the id the
      // owner's configuration defines, and the catalog id is the same model under its own name.
      ["claude-agent/haiku", new Set(["low", "medium"])],
      ["claude-agent/claude-haiku-4-5-20251001", new Set(["low", "medium"])],
      // Leg B: this plugin — Vibe delegating to a second Vibe session.
      ["vibe-agent/deepseek-v4-1-flash-1017", new Set(["low", "medium"])],
      ["vibe-agent/mistral-5-0-nano", new Set(["low"])],
      // Leg C: a direct-API provider with no agent runtime in between, in fallback order.
      // Nexus Auto is the owner's cross-provider child for the 0.3.0 live run (Task 9).
      ["opencode/fireworks-ai/auto", new Set(["high"])],
      ["fireworks-ai/auto", new Set(["high"])],
      ["openrouter/baidu/ernie-5.5-flash-preview:free", new Set([ANY_VARIANT])],
      ["opencode/deepseek-v4.1-flash-free", new Set([ANY_VARIANT])],
      ["opencode/mimo-v2.6-flash-free", new Set([ANY_VARIANT])],
    ]),
  },
}

/** The id OpenCode's own config and agents are pinned to when the run does not set one. */
const UTILITY_MODEL = "openrouter/baidu/ernie-5.5-flash-preview:free"

/** What `--answer` may send for one ask, in OpenCode's own reply vocabulary. */
const PERMISSION_REPLIES = ["once", "always", "reject"]

class ModelBudgetRefused extends Error {
  constructor(message) {
    super(message)
    this.name = "ModelBudgetRefused"
  }
}

/** `provider/model[#variant]` -> its three parts. OpenCode's own selection form. */
function parseModel(spec) {
  const [withProvider, ...variantParts] = String(spec).split("#")
  const variant = variantParts.length > 0 ? variantParts.join("#") : undefined
  const slash = withProvider.indexOf("/")
  if (slash < 1 || slash === withProvider.length - 1) {
    throw new ModelBudgetRefused(`"${spec}" is not provider/model[#variant]`)
  }
  const providerID = withProvider.slice(0, slash)
  const id = withProvider.slice(slash + 1)
  return { providerID, id, key: `${providerID}/${id}`, ...(variant === undefined ? {} : { variant }) }
}

/** The `provider/model[#variant]` form OpenCode's own config and agent pins use. */
function modelRef(model) {
  return `${model.key}${model.variant === undefined ? "" : "#" + model.variant}`
}

function allowedVariants(role, key) {
  return role === "session" ? ALLOWED_MODELS.session.ids.get(key) : ALLOWED_MODELS.child.ids.get(key)
}

function refuse(role, model) {
  const table = role === "session" ? ALLOWED_MODELS.session.ids : ALLOWED_MODELS.child.ids
  const allowed = [...table.entries()]
    .map(([id, variants]) => `${id}${[...variants].includes(ANY_VARIANT) ? "" : `#${[...variants].join("|")}`}`)
    .join(", ")
  throw new ModelBudgetRefused(
    `MODEL BUDGET REFUSED: ${role} model "${model.key}${model.variant === undefined ? "" : "#" + model.variant}" ` +
      `is not allowed on a live run. Allowed ${role} models: ${allowed}. ` +
      "This table is the owner's binding rule; there is no override flag.",
  )
}

function assertModelBudget(role, spec) {
  const model = parseModel(spec)
  const variants = allowedVariants(role, model.key)
  if (variants === undefined) refuse(role, model)
  if (role === "session") {
    if (model.variant === undefined) {
      throw new ModelBudgetRefused(`MODEL BUDGET REFUSED: the session model must name a variant ("${spec}#high")`)
    }
    if (!variants.has(model.variant)) refuse(role, model)
    return model
  }
  if (!variants.has(ANY_VARIANT)) {
    if (model.variant === undefined || !variants.has(model.variant)) refuse(role, model)
  }
  return model
}

// ---- args ----------------------------------------------------------------------------------

function parseArgs(argv) {
  const args = {}
  const next = () => {
    const value = argv.shift()
    if (value === undefined) throw new Error("a flag is missing its value")
    return value
  }
  while (argv.length > 0) {
    const flag = argv.shift()
    switch (flag) {
      case "--plugin-root": args.pluginRoot = next(); break
      case "--vibe-acp": args.vibeAcp = next(); break
      case "--opencode": args.opencode = next(); break
      case "--model": args.model = next(); break
      case "--child-model": args.childModel = next(); break
      case "--prompt-file": args.promptFile = next(); break
      case "--out": args.out = next(); break
      case "--port": args.port = Number(next()); break
      case "--deadline-ms": args.deadlineMs = Number(next()); break
      case "--bridge-binary": args.bridgeBinary = next(); break
      case "--reuse-plugin": args.reusePlugin = next(); break
      case "--pass-env": (args.passEnv ??= []).push(next()); break
      case "--work": args.work = next(); break
      case "--instructions": args.instructions = next(); break
      case "--agent-instructions": args.agentInstructions = next(); break
      case "--host-tools": args.hostTools = next(); break
      case "--permission": args.permission = next(); break
      case "--answer": args.answer = next(); break
      case "--answer-delay-ms": args.answerDelayMs = Number(next()); break
      case "--linger-ms": args.lingerMs = Number(next()); break
      case "--second-prompt-file": args.secondPromptFile = next(); break
      case "--second-agent": args.secondAgent = next(); break
      case "--second-agent-instructions": args.secondAgentInstructions = next(); break
      case "--compact-after-first": args.compactAfterFirst = true; break
      case "--expect-token": args.expectToken = next(); break
      case "--vibe-home": args.vibeHome = next(); break
      case "--claude-config-dir": args.claudeConfigDir = next(); break
      default: throw new Error(`unknown flag: ${flag}`)
    }
  }
  return args
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value, null, 2))
}

async function portFree(port) {
  return await new Promise((resolve) => {
    const server = net.createServer()
    server.once("error", () => resolve(false))
    server.once("listening", () => server.close(() => resolve(true)))
    server.listen(port, "127.0.0.1")
  })
}

async function pickPort(preferred) {
  if (preferred && (await portFree(preferred))) return preferred
  const base = preferred ?? 4790
  for (let offset = 0; offset < 40; offset += 1) {
    const candidate = base + offset
    if (await portFree(candidate)) return candidate
  }
  throw new Error(`no free port near ${base}`)
}

function makeApi(port, password) {
  const base = `http://127.0.0.1:${port}/api`
  const auth = "Basic " + Buffer.from(`opencode:${password}`).toString("base64")
  return async function api(method, route, body, timeoutMs = 60000) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetch(base + route, {
        method,
        headers: { authorization: auth, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      })
      const text = await response.text()
      let json
      try {
        json = JSON.parse(text)
      } catch {
        json = { raw: text }
      }
      return { status: response.status, json }
    } catch (error) {
      return { status: 0, json: { error: String(error?.message ?? error) } }
    } finally {
      clearTimeout(timer)
    }
  }
}

/** A one-line reading of a message, whatever shape opencode returns. */
function summarise(message) {
  const type = message?.type ?? message?.role ?? "?"
  if (message?.error) {
    const errorType = message.error.type ?? "error"
    const errorMessage = String(message.error.message ?? "").slice(0, 160)
    return `${type} ${message.outcome ?? ""} ${errorType}: ${errorMessage}`
  }
  const parts = Array.isArray(message?.parts) ? message.parts : Array.isArray(message?.content) ? message.content : []
  const pieces = []
  for (const part of parts) {
    if (typeof part?.text === "string" && part.text.trim().length > 0) {
      pieces.push(`text(${part.text.trim().replace(/\s+/g, " ").slice(0, 240)})`)
    } else if (part?.tool) {
      const name = part.tool?.name ?? part.tool
      const state = part.state?.status ?? part.state?.title ?? ""
      pieces.push(`tool:${name}${state ? `[${state}]` : ""}`)
    } else if (part?.type) {
      pieces.push(`part:${part.type}`)
    }
  }
  return `${type}${pieces.length > 0 ? " | " + pieces.join(" ") : ""}`
}

/** An assistant message that carries content: v2 creates the message before any part lands. */
function hasContent(message) {
  if ((message?.type ?? message?.role) !== "assistant") return false
  const parts = message?.parts ?? message?.content ?? []
  return Array.isArray(parts) && parts.length > 0
}

/** The model a message reports, in the shape the budget table uses. */
function modelOf(message) {
  const model = message?.info?.model ?? message?.model ?? message?.provider
  if (model === undefined || model === null) return undefined
  if (typeof model === "string") return model
  const providerID = model.providerID ?? model.provider
  const id = model.id ?? model.modelID ?? model.model
  if (typeof providerID !== "string" || typeof id !== "string") return undefined
  return `${providerID}/${id}${model.variant === undefined || model.variant === null ? "" : "#" + model.variant}`
}

/**
 * A package that imports the plugin copy and tees `[vibe-agent]` notes into a file.
 *
 * `opencode serve` does not forward a plugin's console output to the server's stderr or to
 * opencode.log (measured on 2.4.3), so a live run that only captured the server's streams
 * lost every diagnostic the plugin writes. Only console output is teed; the plugin's own
 * code is the copy, untouched.
 */
function writeTap(tapDir, pluginDir) {
  const entry = path.join(pluginDir, "src", "plugin.ts")
  writeJson(path.join(tapDir, "package.json"), {
    name: "vibe-agent-stderr-tap",
    private: true,
    type: "module",
    exports: { ".": "./src/wrapper.ts" },
  })
  fs.mkdirSync(path.join(tapDir, "src"), { recursive: true })
  fs.writeFileSync(
    path.join(tapDir, "src", "wrapper.ts"),
    [
      'import fs from "node:fs"',
      "",
      "const target = process.env.VIBE_AGENT_STDERR_LOG",
      "if (target) {",
      "  const write = (text: string) => {",
      "    try { fs.appendFileSync(target, text + \"\\n\") } catch { /* the log is evidence, never a failure */ }",
      "  }",
      "  const original = console.error.bind(console)",
      "  console.error = ((...args: unknown[]) => {",
      '    write(args.map((value) => (typeof value === "string" ? value : String(value))).join(" "))',
      "    original(...args)",
      "  }) as typeof console.error",
      "}",
      "",
      `const plugin = await import(${JSON.stringify(new URL(`file:///${WIN(entry)}`).href)})`,
      "export default plugin.default",
      "",
    ].join("\n"),
  )
}

/** Every `[vibe-agent]` line, in order, from the tap log and the server's own streams. */
function pluginNotes(text) {
  return text
    .split("\n")
    .map((line) => line.replace(/^[\d-T:.Z]+ /, "").trim())
    .filter((line) => line.includes("[vibe-agent]"))
}

/** How many turns each session has ended, from those notes: a wake turn is one more. */
function turnEnds(text) {
  const counts = {}
  for (const line of pluginNotes(text)) {
    const ended = /turn\.ended \{"sessionID":"([^"]+)"/.exec(line)
    if (ended !== null) counts[ended[1]] = (counts[ended[1]] ?? 0) + 1
  }
  return counts
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const required = ["pluginRoot", "vibeAcp", "opencode", "model", "promptFile", "out"]
  for (const key of required) if (!args[key]) throw new Error(`--${key} is required`)
  // A single-purpose run (the instructions leg) needs no child; the leg-C primary stands in
  // so the general agent still has an allowed model if the prompt happens to delegate.
  args.childModel ??= "openrouter/baidu/ernie-5.5-flash-preview:free"

  // Before anything else runs: the budget decides whether this run may happen at all.
  const sessionModel = assertModelBudget("session", args.model)
  const childModel = assertModelBudget("child", args.childModel)
  // `--host-tools off` is the one way to run with the bridge deliberately absent; absent
  // (the default) is the automatic list this release ships.
  const hostTools =
    args.hostTools === undefined || args.hostTools === "auto"
      ? undefined
      : args.hostTools === "off"
        ? []
        : args.hostTools.split(",").map((name) => name.trim()).filter((name) => name.length > 0)
  if (Array.isArray(hostTools) && hostTools.some((name) => name.includes("/") || name.includes("#"))) {
    throw new Error("a host tool name may not contain a slash or a hash")
  }
  if (args.permission !== undefined && !["default", "allow", "ask"].includes(args.permission)) {
    throw new Error('--permission is "default", "allow" or "ask"')
  }
  const answers = (args.answer ?? "")
    .split(",")
    .map((reply) => reply.trim())
    .filter((reply) => reply.length > 0)
  for (const reply of answers) {
    if (!PERMISSION_REPLIES.includes(reply)) throw new Error(`--answer "${reply}" is not one of ${PERMISSION_REPLIES.join(", ")}`)
  }
  const numberOr0 = (value, flag) => {
    if (value === undefined) return 0
    if (!Number.isFinite(value) || value < 0) throw new Error(`${flag} is a non-negative number of milliseconds`)
    return value
  }
  const answerDelayMs = numberOr0(args.answerDelayMs, "--answer-delay-ms")
  const lingerMs = numberOr0(args.lingerMs, "--linger-ms")
  const deadlineMs = args.deadlineMs ?? 600000
  // The second prompt is what drives the extra turn; the agent and the compaction hang off it.
  if (args.secondPromptFile === undefined) {
    if (args.secondAgent !== undefined) throw new Error("--second-agent needs --second-prompt-file")
    if (args.secondAgentInstructions !== undefined) throw new Error("--second-agent-instructions needs --second-agent")
    if (args.compactAfterFirst) throw new Error("--compact-after-first needs --second-prompt-file")
  }

  const pluginRoot = WIN(path.resolve(args.pluginRoot))
  const opencodeExe = WIN(path.resolve(args.opencode))
  const vibeAcp = WIN(path.resolve(args.vibeAcp))
  const bridgeBinary = WIN(path.resolve(args.bridgeBinary ?? process.execPath))
  for (const [label, file] of [["opencode", opencodeExe], ["vibe-acp", vibeAcp], ["bridge binary", bridgeBinary]]) {
    if (!fs.existsSync(file)) throw new Error(`${label} not found: ${file}`)
  }
  const prompt = fs.readFileSync(path.resolve(args.promptFile), "utf8")
  const secondPrompt = args.secondPromptFile === undefined ? undefined : fs.readFileSync(path.resolve(args.secondPromptFile), "utf8")
  const operatorHome = WIN(process.env.USERPROFILE ?? process.env.HOME ?? os.homedir())
  const vibeHome = WIN(args.vibeHome ?? path.join(operatorHome, ".vibe"))

  const outRoot = path.resolve(args.out)
  const runDir = path.join(outRoot, `live-${ts()}`)
  for (const dir of ["home", "xdg/config", "xdg/data", "xdg/cache", "xdg/state", "work", "tmp", "tap"]) {
    fs.mkdirSync(path.join(runDir, dir), { recursive: true })
  }
  const pluginStderr = path.join(runDir, "plugin-stderr.log")
  fs.writeFileSync(pluginStderr, "")
  const whisper = (line) => {
    const stamped = `${now()} ${line}`
    console.log(stamped)
    fs.appendFileSync(path.join(runDir, "live.log"), stamped + "\n")
  }

  // The plugin, copied (never built in place). `--reuse-plugin` points at a previous
  // run's copy instead, so a retry does not pay the 226 MB copy again.
  const pluginDir = args.reusePlugin ? WIN(path.resolve(args.reusePlugin)) : path.join(runDir, "plugin")
  if (args.reusePlugin) {
    if (!fs.existsSync(path.join(pluginDir, "src", "plugin.ts"))) throw new Error(`--reuse-plugin has no src/plugin.ts: ${pluginDir}`)
    whisper(`reusing plugin copy ${pluginDir}`)
  } else {
    fs.cpSync(path.join(pluginRoot, "src"), path.join(pluginDir, "src"), { recursive: true })
    fs.copyFileSync(path.join(pluginRoot, "package.json"), path.join(pluginDir, "package.json"))
    // The bundled skill is read from the package it ships in, so the copy carries it.
    fs.cpSync(path.join(pluginRoot, "skills"), path.join(pluginDir, "skills"), { recursive: true })
    fs.cpSync(path.join(pluginRoot, "node_modules"), path.join(pluginDir, "node_modules"), { recursive: true })
  }
  const tapDir = path.join(runDir, "tap")
  writeTap(tapDir, pluginDir)

  // The session directory. `--work` points a run at the operator's designated workspace;
  // the default is the run's own, so an unpointed run stays inside the run directory.
  const work = args.work ? WIN(path.resolve(args.work)) : path.join(runDir, "work")
  fs.mkdirSync(work, { recursive: true })
  if (args.instructions) {
    fs.copyFileSync(path.resolve(args.instructions), path.join(work, "AGENTS.md"))
    whisper(`instructions ${WIN(path.resolve(args.instructions))} -> ${WIN(path.join(work, "AGENTS.md"))}`)
  }

  const xdg = path.join(runDir, "xdg")
  const configFile = path.join(xdg, "config", "opencode", "opencode.json")
  // The plugin's own options, built the way live-drive.mjs builds them. By default no
  // `hostTools`: the automatic list is the thing under test. Every model OpenCode could pick by itself is pinned to an
  // allowed id, so nothing falls back to the owner's default.
  const pluginOptions = { binary: vibeAcp, bridgeBinary }
  if (hostTools !== undefined) pluginOptions.hostTools = hostTools
  // The mid-session switch target: its own system text, but the session's model, so the second
  // prompt still routes to this provider. An absent agent is an absent key, not an empty entry.
  const secondAgentConfig = {}
  if (args.secondAgent !== undefined) {
    secondAgentConfig[args.secondAgent] = { model: modelRef(sessionModel) }
    if (args.secondAgentInstructions !== undefined) secondAgentConfig[args.secondAgent].system = args.secondAgentInstructions
  }
  writeJson(configFile, {
    model: modelRef(sessionModel),
    plugins: [{ package: WIN(tapDir), options: pluginOptions }],
    providers: {
      // The owner's configuration defines this model id; without the declaration the
      // provider publishes none and leg A's child cannot be selected.
      ...(childModel.providerID === "claude-agent"
        ? { "claude-agent": { models: { [childModel.id]: { limit: { context: 250000 } } } } }
        : {}),
    },
    agents: {
      general: { model: modelRef(childModel) },
      title: { model: UTILITY_MODEL },
      compaction: { model: UTILITY_MODEL },
      summary: { model: UTILITY_MODEL },
      // The agent's own instructions sit last in OpenCode's system prompt, after the
      // repository instructions: the ordering the de-dup must not truncate.
      build: { model: modelRef(sessionModel), ...(args.agentInstructions === undefined ? {} : { system: args.agentInstructions }) },
      ...secondAgentConfig,
      plan: { model: UTILITY_MODEL },
      explore: { model: UTILITY_MODEL },
    },
    // `--permission default` is the run that observes what OpenCode's own policy does with a
    // bridged call when nothing allows it: the drawing board has no rule, so the answer is
    // whatever this build asks by default. `--permission ask` publishes an ask for `shell` and
    // `edit`, which a run answers with `--answer`. A bridged call's ask reaches OpenCode's own
    // permission surface; every other run allows the bridged tools explicitly.
    ...(args.permission === "default"
      ? {}
      : {
          permissions: [
            { action: "subagent", resource: "general", effect: "allow" },
            { action: "skill", resource: "*", effect: "allow" },
            ...(args.permission === "ask"
              ? [
                  { action: "shell", resource: "*", effect: "ask" },
                  { action: "edit", resource: "*", effect: "ask" },
                ]
              : []),
          ],
        }),
  })

  // OpenCode's own credential store, read once from the operator's home: the run's
  // isolated XDG data home has no auth.json, and `opencode/*` or `openrouter/*` would
  // otherwise have no key. Copied, never moved; the run directory is the only holder.
  const operatorAuth = path.join(operatorHome, ".local", "share", "opencode", "auth.json")
  const runAuth = path.join(xdg, "data", "opencode", "auth.json")
  if (fs.existsSync(operatorAuth)) {
    fs.mkdirSync(path.dirname(runAuth), { recursive: true })
    fs.copyFileSync(operatorAuth, runAuth)
    whisper("credentials: the operator's auth.json was copied into the run's isolated data home")
  } else {
    whisper(`credentials: no auth.json at ${operatorAuth}; providers that need one will fail`)
  }

  const password = `live-${ts()}-${Math.floor(Math.random() * 1e6)}`
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (/(API_KEY|TOKEN|SECRET|PASSWORD)$/i.test(key)) continue
    env[key] = value
  }
  Object.assign(env, {
    HOME: WIN(path.join(runDir, "home")),
    USERPROFILE: WIN(path.join(runDir, "home")),
    XDG_CONFIG_HOME: WIN(path.join(xdg, "config")),
    XDG_DATA_HOME: WIN(path.join(xdg, "data")),
    XDG_CACHE_HOME: WIN(path.join(xdg, "cache")),
    XDG_STATE_HOME: WIN(path.join(xdg, "state")),
    TMP: WIN(path.join(runDir, "tmp")),
    TEMP: WIN(path.join(runDir, "tmp")),
    // Project config stays off so a workspace's own opencode.json cannot change the run, except
    // for the instructions leg: the same switch also turns off OpenCode's project AGENTS.md
    // discovery, and that file is what the leg measures.
    ...(args.instructions ? {} : { OPENCODE_DISABLE_PROJECT_CONFIG: "1" }),
    OPENCODE_PASSWORD: password,
    VIBE_HOME: vibeHome,
    VIBE_AGENT_DEBUG: "1",
    VIBE_AGENT_STDERR_LOG: WIN(pluginStderr),
  })
  // An agent provider runs its own CLI; that CLI keeps its login outside this run's home,
  // so the login is pointed at rather than copied.
  if (childModel.providerID === "claude-agent") {
    env.CLAUDE_CONFIG_DIR = WIN(path.resolve(args.claudeConfigDir ?? path.join(operatorHome, ".claude")))
    whisper(`claude-agent login read from ${env.CLAUDE_CONFIG_DIR}`)
  }
  // The filter above drops every credential-shaped name; a child on another provider
  // still needs its own, and only the ones named on the command line come back.
  for (const name of args.passEnv ?? []) {
    if (process.env[name] !== undefined) {
      env[name] = process.env[name]
      whisper(`passed ${name} through to the server`)
    } else {
      whisper(`--pass-env ${name} is not set in this shell; nothing was passed`)
    }
  }

  const port = await pickPort(args.port ?? 4790)
  whisper(`run ${runDir}`)
  whisper(`plugin ${pluginDir}`)
  whisper(`session cwd ${work}`)
  whisper(`parent model ${args.model} / child model ${args.childModel} / utility model ${UTILITY_MODEL} / port ${port}`)

  const serveLog = path.join(runDir, "opencode-serve.log")
  fs.writeFileSync(serveLog, "")
  const server = spawn(opencodeExe, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: work,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  })
  server.stdout.on("data", (chunk) => fs.appendFileSync(serveLog, chunk))
  server.stderr.on("data", (chunk) => fs.appendFileSync(serveLog, chunk))
  const kill = () => {
    try {
      if (process.platform === "win32") {
        spawn("taskkill", ["/PID", String(server.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
      } else {
        server.kill("SIGTERM")
      }
    } catch {
      /* already gone */
    }
  }
  process.on("exit", kill)

  const api = makeApi(port, password)
  const deadline = Date.now() + deadlineMs
  const opencodeLog = path.join(runDir, "xdg", "data", "opencode", "log", "opencode.log")
  const tapText = () => (fs.existsSync(pluginStderr) ? fs.readFileSync(pluginStderr, "utf8") : "")
  const providerUpdates = () => {
    if (!fs.existsSync(opencodeLog)) return 0
    return (fs.readFileSync(opencodeLog, "utf8").match(/event\.type=provider\.updated/g) ?? []).length
  }
  const observed = new Set()
  let sessionsSeen = []
  let modelSet = null
  let stuck = false
  let stopReason = null
  // `--answer` and `--linger-ms` state: written into summary.json from the finally block.
  const asks = []
  const askSessions = new Set()
  const askRouteStatus = new Map()
  let answerTimer
  let lingerFrom = 0
  // `--second-prompt-file` state. `secondBaseline` is the parent's turn.ended count at the
  // moment the second prompt was posted; the first turn's note is already in the tap, so only
  // a later count says the second turn ended. `prompts` and `compact` go into summary.json.
  const prompts = []
  let compact = null
  let secondPosted = null
  let secondBaseline = null
  let secondFailed = false
  let secondKnown = new Set()
  let secondIdle = 0
  let secondRecorded = false

  try {
    let healthy = false
    for (let attempt = 0; attempt < 240 && !healthy && Date.now() < deadline; attempt += 1) {
      if (server.exitCode !== null) break
      const health = await api("GET", "/session", undefined, 5000)
      if (health.status === 200) healthy = true
      else await sleep(500)
    }
    if (!healthy) throw new Error(`server never answered (see ${serveLog})`)
    whisper("server healthy")

    // Creating the session is what makes the host load the plugin for this directory, so
    // the activation note lands before anything is selected.
    let parentId
    let attempt = 0
    while (!parentId && attempt < 30 && Date.now() < deadline) {
      attempt += 1
      const created = await api("POST", "/session", {})
      parentId = created.json?.data?.id ?? created.json?.id
      if (!parentId) {
        whisper(`session create attempt ${attempt}: status ${created.status} body ${JSON.stringify(created.json).slice(0, 200)}`)
        await sleep(2000)
      }
    }
    if (!parentId) throw new Error(`could not create a session after ${attempt} attempts (see ${serveLog})`)
    whisper(`parent session ${parentId}`)

    // `--answer` and `--permission ask`: every ask the sessions the run lists publish, answered
    // in the order the rig first observes them, each after the delay measured from that
    // observation. Polled off the main loop because an ask can arrive while the run is still
    // waiting for activation or the catalogue.
    askSessions.add(parentId)
    if (answers.length > 0 || args.permission === "ask") {
      let answering = false
      answerTimer = setInterval(async () => {
        if (answering) return
        answering = true
        try {
          for (const sessionID of askSessions) {
            const listed = await pendingPermissions(api, sessionID)
            // A dead route is not "no asks": said once per status, not once per 500 ms.
            if (askRouteStatus.get(sessionID) !== listed.status) {
              if (listed.status !== 200) whisper(`permission list for ${sessionID}: status ${listed.status}`)
              askRouteStatus.set(sessionID, listed.status)
            }
            if (listed.status !== 200) continue
            for (const request of listed.asks) {
              const requestID = request.id ?? request.requestID
              let ask = asks.find((entry) => entry.sessionID === sessionID && entry.requestID === requestID)
              if (ask === undefined) {
                ask = { sessionID, requestID, action: request.action, resources: request.resources, askedAt: now(), answeredAt: null, reply: null, status: null }
                asks.push(ask)
                whisper(`ask ${requestID} in ${sessionID} ${request.action} ${JSON.stringify(request.resources)}`)
              }
              if (ask.reply !== null) continue
              const reply = answers[asks.indexOf(ask)]
              if (reply === undefined || Date.now() - Date.parse(ask.askedAt) < answerDelayMs) continue
              const answered = await replyPermission(api, sessionID, requestID, reply)
              ask.status = answered.status
              // Only a 2xx is an answer: anything else stays open and is retried next tick.
              if (answered.status >= 200 && answered.status < 300) {
                ask.reply = reply
                ask.answeredAt = now()
              }
              whisper(`ask ${requestID} answered ${reply} -> ${answered.status}`)
            }
          }
        } catch {
          /* the next tick retries */
        } finally {
          answering = false
        }
      }, 500)
    }

    // OpenCode loads a plugin when the directory first needs it, and a session alone does not:
    // the load happens on the first prompt (measured on 2.4.3). So the prompt is posted first,
    // once, and the activation and the catalogue are awaited afterwards. That first turn can
    // only fail `provider.no-route` while the plugin is still starting; it runs no model, and
    // the prompt is posted again once — only then can a real turn happen.
    const post = async (label) => {
      const sent = await api("POST", `/session/${parentId}/prompt`, { text: prompt }, Math.max(60000, deadlineMs - 20000))
      whisper(`prompt ${label}: status ${sent.status}`)
      return sent
    }
    const setModel = async () => {
      modelSet = await api("POST", `/session/${parentId}/model`, {
        model: { providerID: sessionModel.providerID, id: sessionModel.id, ...(sessionModel.variant === undefined ? {} : { variant: sessionModel.variant }) },
      })
      return modelSet
    }

    whisper("selecting the session model, then posting the prompt once")
    await setModel()
    await post("posted")

    const activationBegan = Date.now()
    while (!/\[vibe-agent\] runtime\./.test(tapText()) && Date.now() - activationBegan < 90000 && Date.now() < deadline) {
      await sleep(1000)
    }
    const activation = pluginNotes(tapText()).find((line) => line.includes("runtime."))
    whisper(`activation after ${Math.round((Date.now() - activationBegan) / 1000)} s: ${activation ?? "no runtime.* note"}`)

    // The catalogue is discovered asynchronously after activation, and the provider reload
    // re-publishes the model list: wait for the second provider.updated before re-selecting
    // and re-prompting, or the session is still routed nowhere.
    const catalogueBegan = Date.now()
    while (providerUpdates() < 2 && Date.now() - catalogueBegan < 120000 && Date.now() < deadline) {
      await sleep(1000)
    }
    whisper(`catalogue after ${Math.round((Date.now() - catalogueBegan) / 1000)} s (provider.updated ${providerUpdates()})`)
    await setModel()
    whisper(`model set: ${modelSet.status} ${JSON.stringify(modelSet.json).slice(0, 200)}`)
    if (modelSet.status >= 400) whisper("MODEL NOT SELECTED: the prompt below runs on whatever this session defaults to")

    // Stream everything the server can see until the deadline or until the parent has
    // answered and nothing is running. Message ids are the cursor.
    const seen = new Set()
    const transcript = path.join(runDir, "transcript.jsonl")
    fs.writeFileSync(transcript, "")
    let idle = 0
    let serveRead = 0
    let tapRead = 0
    let reposts = 0
    let lastRepostAt = Date.now()
    const announced = new Set()
    const parentMessages = async () => (await api("GET", `/session/${parentId}/message`)).json?.data ?? []
    // How a turn's final text is read back, and what summary.json keeps about each prompt.
    const messageId = (message) => message?.info?.id ?? message?.id
    const messageText = (message) => {
      let text = ""
      for (const part of message?.parts ?? message?.content ?? []) {
        if (part?.type !== "text" || part.text === undefined || part.text === null) continue
        text += (text.length === 0 ? "" : "\n") + String(part.text)
      }
      return text.trim()
    }
    const knownMessageIDs = (messages) => new Set(messages.map(messageId).filter((id) => id !== undefined))
    const finalText = (messages, known) => {
      const fresh = messages.filter((message) => (message?.type ?? message?.role) === "assistant" && !known.has(messageId(message)))
      for (let index = fresh.length - 1; index >= 0; index -= 1) {
        const text = messageText(fresh[index])
        if (text.length > 0) return text
      }
      return null
    }
    const sessionAgent = async () => (await api("GET", `/session/${parentId}`)).json?.data?.agent ?? null
    const countNotes = (needle) => pluginNotes(tapText()).filter((line) => line.includes(needle)).length
    const recordPrompt = (which, requestedAgent, agent, text) => {
      const present = args.expectToken === undefined || text === null ? null : text.includes(args.expectToken)
      prompts.push({ which, requestedAgent, agent, text, expectToken: args.expectToken ?? null, tokenPresent: present })
      whisper(
        `prompt ${which}: agent ${agent ?? "?"}${requestedAgent === null ? "" : ` (requested ${requestedAgent})`}, ` +
          `${text === null ? "no final text" : `${text.length} chars`}, token ${present === null ? "not checked" : present}`,
      )
    }
    let firstRecorded = false
    const recordFirst = async (messages) => {
      if (firstRecorded) return
      firstRecorded = true
      recordPrompt("first", null, await sessionAgent(), finalText(messages, new Set()))
    }
    // `--second-prompt-file`: the host's own `/compact` first when asked, then the agent switch,
    // then the second prompt. The baseline is taken after the post because compaction and the
    // switch can end turns of their own.
    const secondPhase = async () => {
      if (args.compactAfterFirst) {
        const before = countNotes("compaction.observed")
        const sent = await api("POST", `/session/${parentId}/compact`, {})
        const began = Date.now()
        while (countNotes("compaction.observed") <= before && Date.now() - began < 300000 && Date.now() < deadline) {
          await sleep(1000)
        }
        // The checkpoint the host wraps the next request with lands just after it.
        await sleep(3000)
        const after = countNotes("compaction.observed")
        compact = {
          requested: true,
          status: sent.status,
          observedBefore: before,
          observedAfter: after,
          notes: pluginNotes(tapText()).filter((line) => line.includes("compaction.observed") || line.includes("session.compacted")),
        }
        whisper(`/compact ${sent.status}; checkpoints ${before} -> ${after}`)
        if (Date.now() >= deadline) {
          whisper("the /compact wait hit the deadline; no second prompt")
          return
        }
      }
      let switchStatus = null
      if (args.secondAgent !== undefined) {
        const switched = await api("POST", `/session/${parentId}/agent`, { agent: args.secondAgent })
        switchStatus = switched.status
        whisper(`agent switch to ${args.secondAgent}: ${switched.status}`)
      }
      secondKnown = knownMessageIDs(await parentMessages())
      const sent = await api("POST", `/session/${parentId}/prompt`, { text: secondPrompt }, Math.max(60000, deadlineMs - 20000))
      secondBaseline = turnEnds(tapText())[parentId] ?? 0
      // A refused post will never end a turn; the end check must not wait for a count that
      // cannot arrive, so it is already satisfied and the run stops with the text missing.
      secondFailed = sent.status < 200 || sent.status >= 300
      secondPosted = { requestedAgent: args.secondAgent ?? null, switchStatus, status: sent.status }
      whisper(`second prompt: status ${sent.status}`)
    }
    // Vibe 3.2.0 can park the parent on its own `self.wait` after the child has already
    // answered (known bug, fixed separately). A run must not sit idle on it: the turn is
    // recorded as stuck and stopped. Message parts live in the run's SQLite, not in the
    // HTTP message, so the check reads the same file the transcript cannot see.
    const runDb = path.join(xdg, "data", "opencode", "opencode.db")
    const stuckInSelfWait = () => {
      if (!fs.existsSync(runDb)) return false
      let db
      try {
        db = new DatabaseSync(runDb, { readOnly: true })
      } catch {
        return false
      }
      try {
        const childAnswered =
          db.prepare("select count(*) as c from session_message where session_id != ? and type = 'assistant'").get(parentId).c > 0
        if (!childAnswered) return false
        const rows = db.prepare("select data from session_part where session_id = ? and type = 'tool'").all(parentId)
        return rows.some((row) => {
          try {
            const part = JSON.parse(row.data)
            return /(^|\.)self\.wait$/.test(String(part.name ?? "")) && part.state?.status === "running"
          } catch {
            return false
          }
        })
      } catch {
        return false
      } finally {
        try {
          db.close()
        } catch {
          /* the host holds it; next tick tries again */
        }
      }
    }
    // A run is stopped as soon as it is plainly stuck, never left sitting in a wait that
    // cannot finish: either the parent parks on Vibe's self.wait after the child answered,
    // or nothing new appears in the stream for a sustained stretch.
    let lastProgressAt = Date.now()
    let progressMark = 0
    const noRoute = (messages) =>
      messages.some(
        (message) =>
          (message?.type ?? message?.role) === "idle" && String(message?.error?.type ?? "") === "provider.no-route",
      )
    while (Date.now() < deadline) {
      // The plugin's own diagnostics: the tap, plus the server's streams in case a build
      // ever forwards them again.
      const fresh = tapText()
      if (fresh.length > tapRead) {
        for (const line of fresh.slice(tapRead).split("\n")) {
          const note = line.trim()
          if (note.includes("[vibe-agent]") && !announced.has(note)) {
            announced.add(note)
            whisper(`plugin ${note}`)
          }
        }
        tapRead = fresh.length
      }
      const serveText = fs.existsSync(serveLog) ? fs.readFileSync(serveLog, "utf8") : ""
      if (serveText.length > serveRead) {
        for (const raw of serveText.slice(serveRead).split("\n")) {
          const note = raw.trim()
          if (note.includes("[vibe-agent]") && !announced.has(note)) {
            announced.add(note)
            whisper(`plugin ${note}`)
          }
        }
        serveRead = serveText.length
      }
      const sessions = (await api("GET", "/session")).json?.data ?? []
      sessionsSeen = sessions
      for (const session of sessions) {
        const sessionId = session?.id
        if (!sessionId) continue
        // The answer poller follows every session the run lists, children included.
        askSessions.add(sessionId)
        const model = modelOf(session)
        if (model !== undefined) observed.add(model)
        const messages = (await api("GET", `/session/${sessionId}/message`)).json?.data ?? []
        for (const message of messages) {
          const key = `${sessionId}:${message?.info?.id ?? message?.id ?? JSON.stringify(message).slice(0, 80)}`
          if (seen.has(key)) continue
          seen.add(key)
          const seenModel = modelOf(message)
          if (seenModel !== undefined) observed.add(seenModel)
          const tag = sessionId === parentId ? "parent" : `child(${session?.title ?? sessionId.slice(0, 8)})`
          const line = `${tag} ${summarise(message)}`
          fs.appendFileSync(
            transcript,
            JSON.stringify({ at: now(), session: tag, sessionId, model: seenModel, sessionModel: model, message }) + "\n",
          )
          whisper(line)
        }
      }
      const parent = await parentMessages()
      const answered = parent.some(hasContent)
      if (!answered && noRoute(parent) && reposts < 1 && Date.now() - lastRepostAt > 10000) {
        reposts += 1
        lastRepostAt = Date.now()
        whisper(`no route yet; re-selecting the model and re-posting the prompt once (repost ${reposts})`)
        await setModel()
        await post(`reposted ${reposts}`)
        continue
      }
      const busy = sessions.some((session) => session?.state === "running" || session?.status === "running")
      // The assistant message is created before its parts arrive, and the ACP turn keeps
      // running after the last visible part: the plugin's own turn.ended is the clock.
      const turnEnded = tapText().includes(`[vibe-agent] turn.ended {"sessionID":"${parentId}"`)
      if (stuckInSelfWait()) {
        stuck = true
        stopReason = "parent parked on Vibe's self.wait after the child answered"
        whisper(`${stopReason}; stopping the run`)
        break
      }
      if (secondBaseline !== null) {
        // The second prompt's own turn. Only a count past the post's baseline counts, because
        // the first turn's ended note is already in the tap.
        if ((secondFailed || (turnEnds(tapText())[parentId] ?? 0) > secondBaseline) && !busy) {
          secondIdle += 1
          if (secondIdle >= 3) {
            if (!secondRecorded) {
              secondRecorded = true
              recordPrompt("second", args.secondAgent ?? null, await sessionAgent(), finalText(parent, secondKnown))
            }
            if (lingerFrom === 0) lingerFrom = Date.now()
            if (Date.now() - lingerFrom >= lingerMs) {
              stopReason = "the second turn ended"
              break
            }
          }
        } else {
          secondIdle = 0
        }
      } else if (answered && turnEnded && !busy) {
        idle += 1
        if (idle >= 3) {
          // A second prompt takes this turn's end as its cue; without one, the run stops here.
          if (secondPrompt !== undefined) {
            await recordFirst(parent)
            await secondPhase()
            idle = 0
            lingerFrom = 0
            continue
          }
          // `--linger-ms`: a background result arrives as a new turn after the parent's
          // ended, so the run keeps watching until the window is over. A later turn that
          // is still running holds the run open past it, and its end re-arms this check.
          if (lingerFrom === 0) lingerFrom = Date.now()
          if (Date.now() - lingerFrom >= lingerMs) {
            await recordFirst(parent)
            stopReason = "the parent turn ended"
            break
          }
        }
      } else {
        idle = 0
      }
      // Sustained staleness, not a wall-clock cap: a model doing real work keeps producing
      // messages or notes, and a run that produces neither for four minutes is not going to
      // finish. The window is four minutes because a model that thinks before its first tool
      // call emits nothing at all meanwhile: at 90 s one live run was cut mid-reasoning,
      // with an empty `permission` table and four completed tool calls behind it.
      const mark = seen.size + announced.size
      if (mark !== progressMark) {
        progressMark = mark
        lastProgressAt = Date.now()
      } else if (Date.now() - lastProgressAt > 240000) {
        stopReason = "no new message or plugin note for 240 s while the turn was open"
        whisper(`${stopReason}; stopping the run`)
        break
      }
      await sleep(2000)
    }
    whisper(`done (${stopReason ?? "deadline"}); transcript ${transcript}; serve log ${serveLog}`)
  } finally {
    if (answerTimer !== undefined) clearInterval(answerTimer)
    kill()
    await sleep(1500)
    // Keep the artefacts readable after the server is gone, and say what the budget saw.
    const notes = pluginNotes(tapText())
    fs.writeFileSync(path.join(runDir, "plugin-stderr.log"), notes.join("\n") + (notes.length > 0 ? "\n" : ""))
    if (fs.existsSync(opencodeLog)) fs.copyFileSync(opencodeLog, path.join(runDir, "opencode.log"))
    const outside = [...observed].filter((id) => {
      try {
        const model = parseModel(id)
        return !ALLOWED_MODELS.session.ids.has(model.key) && !ALLOWED_MODELS.child.ids.has(model.key)
      } catch {
        return true
      }
    })
    // A model id can be allowed while the level it ran at is not: the session must be at
    // #high or above, and a child at #low or #medium. Checked per session, because the
    // same id is both the session's model and leg B's child model.
    const levelViolations = sessionsSeen
      .map((session) => {
        const role = session?.parentID === undefined || session?.parentID === null || session?.parentID === "" ? "session" : "child"
        const observedModel = modelOf(session)
        if (observedModel === undefined) return undefined
        let parsed
        try {
          parsed = parseModel(observedModel)
        } catch {
          return `${role} ${observedModel}: unparsable`
        }
        const variants = allowedVariants(role, parsed.key)
        if (variants === undefined) return `${role} ${observedModel}: id not allowed`
        if (role === "session") {
          if (parsed.variant === undefined || !variants.has(parsed.variant)) return `${role} ${observedModel}: level not allowed`
          return undefined
        }
        if (!variants.has(ANY_VARIANT) && (parsed.variant === undefined || !variants.has(parsed.variant))) {
          return `${role} ${observedModel}: level not allowed`
        }
        return undefined
      })
      .filter((line) => line !== undefined)
    writeJson(path.join(runDir, "summary.json"), {
      run: WIN(runDir),
      work: WIN(work),
      plugin: WIN(pluginDir),
      session: { requested: args.model, selected: modelSet === null ? null : modelSet.json },
      child: { requested: args.childModel },
      utilityModel: UTILITY_MODEL,
      modelsObserved: [...observed],
      modelBudgetViolations: [...outside, ...levelViolations],
      stuckInSelfWait: stuck,
      stoppedBecause: stopReason,
      lingerMs,
      parentTurnEndedAt: lingerFrom === 0 ? null : new Date(lingerFrom).toISOString(),
      turnEnds: turnEnds(tapText()),
      expectedToken: args.expectToken ?? null,
      prompts,
      secondPrompt: secondPosted,
      compaction: compact,
      permissions: asks,
      sessions: sessionsSeen.map((session) => ({
        id: session?.id,
        title: session?.title,
        parentID: session?.parentID,
        agent: session?.agent,
        model: modelOf(session),
      })),
      pluginNotes: notes,
    })
    if (outside.length > 0 || levelViolations.length > 0) {
      console.error(
        `MODEL BUDGET VIOLATION: ${[...outside, ...levelViolations].join(", ")}; only the ids and levels in ALLOWED_MODELS may be called`,
      )
      process.exitCode = 3
    }
  }
}

main().catch((error) => {
  if (error instanceof ModelBudgetRefused) {
    console.error(error.message)
    console.error("Nothing was started: no OpenCode server, no Vibe session, no run directory.")
    process.exitCode = 2
    return
  }
  console.error(`live-session failed: ${String(error?.stack ?? error)}`)
  process.exitCode = 1
})
