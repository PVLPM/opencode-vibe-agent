// Find the installed `vibe-acp`. Never downloads anything (ARCHITECTURE §3).
//
// Order: option → VIBE_ACP_PATH → PATH → uv's directories. Everything is injectable so
// tests stay on the local filesystem.
//
// The explicit option and `VIBE_ACP_PATH` are the operator's own choice. The
// automatic roots are the known install locations plus the absolute entries of
// the user's `PATH`: PATH lookup trusts the user's PATH like any CLI does, and
// no further provenance check is attempted (Oracle re-check 1 #9).
//
// Another tool's managed copy (`~/.t3/tools/mistral-vibe/…`) is deliberately not
// searched: it is not the user's install, its version is not this plugin's to pin,
// and a worktree of that other tool can leave a copy behind that nothing updates.
// The `binary` option still points at it.

import { execFile } from "node:child_process"
import { closeSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join } from "node:path"
import { withoutStandbyKeys } from "../config.ts"

export interface LocateOptions {
  /** Absolute path from the plugin's own options. */
  readonly binary?: string
  readonly env?: NodeJS.ProcessEnv
  readonly platform?: NodeJS.Platform
  readonly home?: string
}

const EXE = process.platform === "win32" ? "vibe-acp.exe" : "vibe-acp"

/**
 * A candidate is only usable if it resolves to a canonical absolute path: an
 * automatic choice must not depend on the working directory or on a link an
 * unprivileged writer can replace (Paladin H3).
 */
export function canonicalPath(path: string): string | undefined {
  if (!isAbsolute(path)) return undefined
  try {
    if (!statSync(path).isFile()) return undefined
    const real = realpathSync(path)
    return isAbsolute(real) ? real : undefined
  } catch {
    return undefined
  }
}

/**
 * A path that is run as a command: validated like `canonicalPath`, but returned
 * exactly as named. A venv's `bin/python` is a symlink to its base interpreter,
 * and resolving it bypasses `pyvenv.cfg` and the venv's site-packages (issue #58),
 * so the interpreter is never the runtime's canonical choice.
 */
function commandPath(path: string): string | undefined {
  return canonicalPath(path) === undefined ? undefined : path
}

function fromPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  const pathValue = env.PATH ?? env.Path ?? env.path ?? ""
  const separator = platform === "win32" ? ";" : ":"
  for (const directory of pathValue.split(separator)) {
    // A relative PATH entry is resolved against this process's cwd, not the
    // child's: it is never trusted for an automatic choice.
    if (!directory || !isAbsolute(directory)) continue
    for (const name of platform === "win32" ? [EXE, "vibe-acp"] : ["vibe-acp"]) {
      const candidate = canonicalPath(join(directory, name))
      if (candidate) return candidate
    }
  }
  return undefined
}

/**
 * uv's executable directory, in uv's own order (`reference/storage.md`): `UV_TOOL_BIN_DIR`
 * replaces the chain when it is set, and otherwise it is `XDG_BIN_HOME`,
 * `$XDG_DATA_HOME/../bin`, then `~/.local/bin`.
 */
function uvExecutableDirectories(home: string, env: NodeJS.ProcessEnv): string[] {
  const candidates = env.UV_TOOL_BIN_DIR
    ? [env.UV_TOOL_BIN_DIR]
    : [
        env.XDG_BIN_HOME,
        env.XDG_DATA_HOME ? join(env.XDG_DATA_HOME, "..", "bin") : undefined,
        join(home, ".local", "bin"),
      ]
  return candidates.filter((value): value is string => typeof value === "string" && value.length > 0)
}

/**
 * One tool's own `bin` (POSIX) or `Scripts` (Windows), inside the environment uv creates for
 * it — never the tool's root, which holds no executable. Only a `UV_TOOL_DIR` that is set
 * names one: the default lives under uv's data directory, and its executables are already in
 * the executable directory above.
 */
function uvToolBin(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  if (!env.UV_TOOL_DIR) return undefined
  return join(env.UV_TOOL_DIR, "mistral-vibe", platform === "win32" ? "Scripts" : "bin")
}

function fromUv(home: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  const names = platform === "win32" ? [EXE, "vibe-acp"] : ["vibe-acp"]
  const toolBin = uvToolBin(env, platform)
  const directories = [...uvExecutableDirectories(home, env), ...(toolBin === undefined ? [] : [toolBin])]
  for (const directory of directories) {
    if (!isAbsolute(directory)) continue
    for (const name of names) {
      const candidate = canonicalPath(join(directory, name))
      if (candidate) return candidate
    }
  }
  return undefined
}

export function locate(options: LocateOptions = {}): string | undefined {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const home = options.home ?? homedir()

  // An explicit absolute path is the operator's own choice; a relative one is
  // refused because it would resolve against an unrelated working directory.
  if (options.binary) return canonicalPath(options.binary)
  const configured = env.VIBE_ACP_PATH
  if (configured) return canonicalPath(configured)
  return fromPath(env, platform) ?? fromUv(home, env, platform)
}

/** Where a path this plugin was handed came from: its own option, or the environment. */
type ConfiguredSource = "binary" | "VIBE_ACP_PATH"

/** Why a configured path is not usable, as the refusal names it. */
type UnusableReason = "relative" | "missing" | "not a file" | "unresolvable"

/** The words each refusal is reported in. */
const UNUSABLE_BECAUSE: Readonly<Record<UnusableReason, string>> = {
  relative: "is not an absolute path",
  missing: "does not exist",
  "not a file": "is not a file",
  unresolvable: "cannot be resolved",
}

/** A candidate this plugin refused, with the setting that named it. */
interface Unusable {
  readonly source: ConfiguredSource
  readonly path: string
  readonly reason: UnusableReason
}

/** Why `canonicalPath` refused a path. It is only asked once it has. */
function refusal(path: string): UnusableReason {
  if (!isAbsolute(path)) return "relative"
  try {
    return statSync(path).isFile() ? "unresolvable" : "not a file"
  } catch (error) {
    // SAFETY: `statSync` reports its own failures as errno exceptions, so `code` is there.
    const code = (error as NodeJS.ErrnoException).code
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unresolvable"
  }
}

/**
 * The configured candidate `locate` refused, when the refusal is the operator's own path:
 * a missing executable, a directory, a relative path, or one the filesystem will not
 * resolve. The decision stays `canonicalPath`'s, so the two can never disagree; this only
 * explains it, because a typo in `binary` used to read as a machine with no runtime at all
 * (docs/CONFIGURATION.md).
 */
function unusable(options: LocateOptions = {}): Unusable | undefined {
  const env = options.env ?? process.env
  const candidates: ReadonlyArray<{ readonly source: ConfiguredSource; readonly path: string | undefined }> = [
    { source: "binary", path: options.binary },
    { source: "VIBE_ACP_PATH", path: env.VIBE_ACP_PATH },
  ]
  for (const candidate of candidates) {
    // The first setting that names anything is the one `locate` answered with: an
    // explicit option never falls back to the variable behind it.
    if (candidate.path === undefined || candidate.path.length === 0) continue
    if (canonicalPath(candidate.path) !== undefined) return undefined
    return { source: candidate.source, path: candidate.path, reason: refusal(candidate.path) }
  }
  return undefined
}

/**
 * Find a JavaScript runtime that can run the private host-tool bridge script
 * (`bridge.mjs`): `node` on PATH, canonicalised exactly like `vibe-acp`. The
 * bridge is spawned by Vibe, not by this process, so it needs a real runtime
 * binary — never this process's own executable, which in a packaged host is
 * the host itself and cannot run a script. Tests pass `bridgeBinary` instead.
 */
export function locateNode(options: LocateOptions = {}): string | undefined {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const names = platform === "win32" ? ["node.exe", "node"] : ["node"]
  const pathValue = env.PATH ?? env.Path ?? env.path ?? ""
  const separator = platform === "win32" ? ";" : ":"
  for (const directory of pathValue.split(separator)) {
    // A relative PATH entry is resolved against this process's cwd, not the
    // child's: it is never trusted for an automatic choice.
    if (!directory || !isAbsolute(directory)) continue
    for (const name of names) {
      const candidate = canonicalPath(join(directory, name))
      if (candidate) return candidate
    }
  }
  return undefined
}

/** What one interpreter probe answers: a clean import, or the stderr that refused it. */
export type HealthProbe = (
  python: string,
) => Promise<{ readonly ok: boolean; readonly stderr?: string } | undefined>

/** What the plugin can say about a runtime's MCP dependency before a session uses it. */
export type RuntimeHealth =
  | { readonly status: "ok" }
  | { readonly status: "unknown" }
  | { readonly status: "broken"; readonly message: string }

const CRYPTOGRAPHY_IMPORT = "import cryptography.exceptions"
/** The one failure that leaves Vibe's MCP client unable to start any server. */
const CRYPTOGRAPHY_MISSING = /No module named ['"]cryptography(?:\.exceptions)?['"]/i
const HEALTH_TIMEOUT_MS = 5_000

/**
 * The interpreter a launcher names, or the one beside it. A uv executable in
 * `~/.local/bin` is a trampoline whose embedded shebang names the venv's Python;
 * the copy inside the venv has it as a sibling. The path must be an absolute file,
 * but is kept as named rather than resolved: a venv's interpreter is identified
 * by its own path (issue #58).
 */
function launcherText(binary: string): string {
  const size = statSync(binary).size
  // A native runtime can be tens of megabytes; only a launcher's first line and its
  // appended zip payload carry a shebang, so never read more than those windows.
  const edge = 256 * 1024
  if (size <= edge * 2) return readFileSync(binary, "utf8")
  const first = Buffer.alloc(edge)
  const last = Buffer.alloc(edge)
  const fd = openSync(binary, "r")
  try {
    readSync(fd, first, 0, first.length, 0)
    readSync(fd, last, 0, last.length, size - last.length)
  } finally {
    closeSync(fd)
  }
  return `${first.toString("utf8")}\n${last.toString("utf8")}`
}

function pythonFor(binary: string, platform: NodeJS.Platform): string | undefined {
  try {
    const text = launcherText(binary)
    // A Windows uv launcher embeds the shebang in its appended zip payload, so it is
    // not at the start of a line; `\S+` stops at the newline that follows the path.
    for (const match of text.matchAll(/#!(\S+)/g)) {
      const line = match[1]
      if (line === undefined) continue
      const named = commandPath(line)
      // `#!/usr/bin/env python` names the dispatcher, not the interpreter.
      if (named !== undefined && basename(named) !== "env" && basename(named) !== "env.exe") return named
    }
  } catch {
    // A native executable has no shebang; the sibling search below is next.
  }
  const directory = dirname(binary)
  for (const name of platform === "win32" ? ["python.exe"] : ["python3", "python"]) {
    const candidate = join(directory, name)
    if (commandPath(candidate) !== undefined) return candidate
  }
  return undefined
}

function defaultHealthProbe(timeoutMs: number): HealthProbe {
  return (python) =>
    new Promise((resolve) => {
      execFile(
        python,
        ["-c", CRYPTOGRAPHY_IMPORT],
        { encoding: "utf8", timeout: timeoutMs, windowsHide: true, env: withoutStandbyKeys(process.env) },
        (error, _stdout, stderr) => {
          if (error === null) {
            resolve({ ok: true })
            return
          }
          // A missing or killed interpreter says nothing about this runtime's install.
          // SAFETY: `execFile` reports its own spawn and timeout failures as errno exceptions.
          const failure = error as NodeJS.ErrnoException & { readonly killed?: boolean }
          if (failure.code === "ENOENT" || failure.killed === true) {
            resolve(undefined)
            return
          }
          resolve({ ok: false, stderr })
        },
      )
    })
}

/**
 * Whether the runtime's Python can import the module Vibe's MCP client needs. This is a
 * fact about the install, not a setting: a missing `cryptography.exceptions` makes every
 * MCP server unavailable, including the host-tool bridge (§4.6), while the rest of Vibe
 * may still run. It therefore never refuses the runtime; it gives activation the sentence
 * that names the reinstall. An absent interpreter, a timeout or an unrelated failure is
 * `unknown`, never a warning about the wrong thing.
 */
export async function runtimeHealth(
  binary: string,
  options: {
    readonly platform?: NodeJS.Platform
    readonly run?: HealthProbe
    readonly timeoutMs?: number
  } = {},
): Promise<RuntimeHealth> {
  const python = pythonFor(binary, options.platform ?? process.platform)
  if (python === undefined) return { status: "unknown" }
  const outcome = await (options.run ?? defaultHealthProbe(options.timeoutMs ?? HEALTH_TIMEOUT_MS))(python)
  if (outcome === undefined) return { status: "unknown" }
  if (outcome.ok) return { status: "ok" }
  if (!CRYPTOGRAPHY_MISSING.test(outcome.stderr ?? "")) return { status: "unknown" }
  return {
    status: "broken",
    message:
      `vibe-agent: the Vibe runtime at ${binary} cannot import \`cryptography.exceptions\`, so Vibe's MCP client ` +
      "cannot start any MCP server, including this plugin's host-tool bridge. The runtime installation is " +
      "incomplete. Quit OpenCode, reinstall it with the tool that installed it (for uv: " +
      "`uv tool install --force mistral-vibe`), then start OpenCode again.",
  }
}

/**
 * The oldest runtime this build is written against (ARCHITECTURE §3.2, §3.3, §4.6). The
 * reasoning-level selector moved to ACP's `thought_level` category in 3.2.0, and 3.2.2 is
 * the release whose `/compact` returns its summary over ACP, so an older runtime is a
 * resolution failure carrying the upgrade command — not a session that half works, and
 * not a throw (D8): activation registers one placeholder model from it.
 */
const MIN_VIBE_VERSION = "3.2.2"

/** Reads a runtime's own `--version` output; injectable so tests spawn nothing. */
export type VersionProbe = (binary: string) => Promise<string | undefined>

/** The bound on the `--version` spawn: the same 15 s cap the synchronous probe had. */
const PROBE_TIMEOUT_MS = 15_000

/**
 * The default probe answers asynchronously: it runs at activation and again at TUI
 * start, and a synchronous spawn there froze the host's whole event loop for the
 * bound. A spawn failure or a timeout reads as no banner — exactly what the
 * synchronous spawn returned — and never throws (§2.4).
 */
function defaultProbe(timeoutMs: number): VersionProbe {
  return (binary) =>
    new Promise((resolve) => {
      execFile(
        binary,
        ["--version"],
        { encoding: "utf8", timeout: timeoutMs, windowsHide: true, env: withoutStandbyKeys(process.env) },
        (_error, stdout) => {
          resolve(typeof stdout === "string" ? stdout : undefined)
        },
      )
    })
}

/** The version a runtime reports (`vibe-acp 3.2.0`), or `undefined` when unparsed. */
export async function vibeVersion(
  binary: string,
  run: VersionProbe = defaultProbe(PROBE_TIMEOUT_MS),
): Promise<string | undefined> {
  const text = await run(binary)
  return text === undefined ? undefined : /\bvibe-acp\s+(\d+(?:\.\d+)*)/.exec(text)?.[1]
}

/** Numeric segments: `3.10.0` is above `3.9.0`, which string order gets wrong. */
export function atLeast(version: string, floor: string): boolean {
  const split = (value: string) => value.split(".").map((part) => Number(part))
  const left = split(version)
  const right = split(floor)
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0)
    if (difference !== 0) return difference > 0
  }
  return true
}

export interface Runtime {
  readonly binary: string
  /** Absent when the runtime's banner could not be parsed (§2.4: not a refusal). */
  readonly version?: string
}

/** Why there is no usable runtime: nothing found, or something found below the floor. */
export type RuntimeFailure = {
  readonly runtime?: undefined
  readonly error: string
  readonly reason: "missing" | "outdated"
  /** The version the runtime reported, when the reason is `outdated`. */
  readonly version?: string
}

export type RuntimeResolution = { readonly runtime: Runtime; readonly error?: undefined } | RuntimeFailure

/**
 * The refusal a configured path earns. Naming the path and the setting that carried it is
 * the point: an operator who mistyped `binary` has to see what this plugin tried, and what
 * each setting means for the search that follows it.
 */
function unusableError(candidate: Unusable): string {
  const from = candidate.source === "binary" ? "the plugin option `binary`" : "the `VIBE_ACP_PATH` variable"
  const next =
    candidate.source === "binary"
      ? "Correct that path, or remove the option so `VIBE_ACP_PATH`, `PATH` and uv's install directory are searched."
      : "Correct that path, or unset the variable so `PATH` and uv's install directory are searched."
  return (
    `vibe-agent: no \`vibe-acp\` runtime is usable: the path \`${candidate.path}\` from ${from} ` +
    `${UNUSABLE_BECAUSE[candidate.reason]}, so no model can be served. ${next} Install the official runtime ` +
    "and sign in: `uv tool install mistral-vibe`, then `vibe --setup`. This plugin never downloads it."
  )
}

/**
 * The runtime this activation runs on, or the message that names the fix. A failure is
 * never thrown (D8): activation registers a placeholder model from it and a request to
 * that model streams the message, which is the only surface both the TUI and the GUI
 * show. Neither message downloads anything (ARCHITECTURE §3): each names the command.
 * The `--version` probe is awaited, never blocking the host's event loop while it runs.
 */
export async function resolveRuntime(
  options: LocateOptions & {
    readonly run?: VersionProbe
    /** The bound on the `--version` probe; injectable so tests use milliseconds, not 15 s. */
    readonly probeTimeoutMs?: number
  } = {},
): Promise<RuntimeResolution> {
  const binary = locate(options)
  if (binary === undefined) {
    const configured = unusable(options)
    return {
      reason: "missing",
      error:
        configured === undefined
          ? "vibe-agent: no `vibe-acp` runtime was found, so no model can be served. Install the official runtime and " +
            "sign in: `uv tool install mistral-vibe`, then `vibe --setup`. Set the plugin option `binary` (or " +
            "VIBE_ACP_PATH) to use an install somewhere else, then restart OpenCode. This plugin never downloads it."
          : unusableError(configured),
    }
  }
  const version = await vibeVersion(binary, options.run ?? defaultProbe(options.probeTimeoutMs ?? PROBE_TIMEOUT_MS))
  if (version !== undefined && !atLeast(version, MIN_VIBE_VERSION)) {
    return {
      reason: "outdated",
      version,
      error:
        `vibe-agent: the runtime at ${binary} reports version ${version}, and this build needs ${MIN_VIBE_VERSION} ` +
        "or newer. Upgrade it with `uv tool upgrade mistral-vibe` and restart OpenCode, or point the plugin option " +
        "`binary` at a newer install.",
    }
  }
  return { runtime: version === undefined ? { binary } : { binary, version } }
}
