// Finding `vibe-acp` (Paladin H3): an explicit absolute path is the operator's
// choice; an automatic candidate must be a canonical absolute file, and where
// the platform reports an owner it must also be writable only by this user.

import { describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  atLeast,
  locate,
  resolveRuntime,
  runtimeHealth,
  vibeVersion,
  type HealthProbe,
  type RuntimeFailure,
  type RuntimeHealth,
  type RuntimeResolution,
} from "../src/runtime/locate.ts"

function binDir(): string {
  const root = mkdtempSync(join(tmpdir(), "vibe-locate-"))
  const dir = join(root, "bin")
  mkdirSync(dir)
  return dir
}

function fake(dir: string): string {
  const path = join(dir, process.platform === "win32" ? "vibe-acp.exe" : "vibe-acp")
  writeFileSync(path, "binary", { mode: 0o755 })
  return path
}

/** A launcher whose shebang names a sibling interpreter, as uv writes one. */
function launcher(dir: string, prefix = "") {
  const python = join(dir, process.platform === "win32" ? "python.exe" : "python")
  writeFileSync(python, "python", { mode: 0o755 })
  const exe = join(dir, process.platform === "win32" ? "vibe-acp.exe" : "vibe-acp")
  writeFileSync(exe, `${prefix}#!${python}\n`, { mode: 0o755 })
  return { exe, python }
}

const MISSING_CRYPTOGRAPHY = "ModuleNotFoundError: No module named 'cryptography.exceptions'"

/**
 * A uv-style venv launcher: `venv/bin/python` is a symlink to a base interpreter,
 * and the base interpreter only finds its environment through the path it was
 * invoked by (`../pyvenv.cfg` beside it) — which is what resolving the symlink
 * loses (issue #58). `healthy` false makes it fail even through the venv path.
 */
function venvLauncher(dir: string, healthy: boolean): string {
  const base = join(dir, "base")
  const bin = join(dir, "venv", "bin")
  mkdirSync(base, { recursive: true })
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(dir, "venv", "pyvenv.cfg"), `home = ${base}\n`)
  const findsEnvironment = healthy ? 'if [ -f "$(dirname "$0")/../pyvenv.cfg" ]; then exit 0; fi\n' : ""
  const target = join(base, "python")
  writeFileSync(target, `#!/bin/sh\n${findsEnvironment}echo "${MISSING_CRYPTOGRAPHY}" >&2\nexit 1\n`, {
    mode: 0o755,
  })
  const python = join(bin, "python")
  symlinkSync(target, python)
  const exe = join(dir, "vibe-acp")
  writeFileSync(exe, `#!${python}\n`, { mode: 0o755 })
  return exe
}

async function healthOf(run: HealthProbe): Promise<RuntimeHealth> {
  const dir = binDir()
  try {
    return await runtimeHealth(launcher(dir).exe, { platform: process.platform, run })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * A binary that never answers `--version`: it blocks on its own stdin, which the
 * probe holds open, so only the probe's bound ends it. A script the platform
 * runs itself — `set /p` inside cmd on Windows, `read` inside sh elsewhere —
 * with no grandchild a timeout kill could orphan.
 */
function hanging(dir: string): string {
  const path = join(dir, process.platform === "win32" ? "probe-hang.cmd" : "probe-hang")
  const body = process.platform === "win32" ? "@echo off\r\nset /p x=\r\n" : "#!/bin/sh\nread x\n"
  writeFileSync(path, body, { mode: 0o755 })
  return path
}

describe("binary lookup", () => {
  test("a relative PATH entry and a relative option never select a binary", () => {
    const dir = binDir()
    try {
      fake(dir)
      // A relative PATH entry resolves against this process's cwd, not the
      // child's, so it is never trusted for an automatic choice.
      expect(locate({ env: { PATH: dir.replace(/^.*[\\/]/, "") }, home: tmpdir() })).toBeUndefined()
      expect(locate({ binary: join("bin", "vibe-acp"), env: {}, home: tmpdir() })).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("an absolute PATH directory is used and a directory is not a candidate", () => {
    const dir = binDir()
    try {
      const exe = fake(dir)
      // A same-named directory is not a file: it must be skipped.
      expect(locate({ env: { PATH: dir }, home: tmpdir() })).toBe(realpathSync(exe))
      expect(locate({ binary: exe, env: {}, home: tmpdir() })).toBe(realpathSync(exe))
      expect(locate({ binary: join(dir, "missing"), env: {}, home: tmpdir() })).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("a missing or non-file candidate is skipped, not resolved through the cwd", () => {
    const dir = binDir()
    try {
      mkdirSync(join(dir, process.platform === "win32" ? "vibe-acp.exe" : "vibe-acp"))
      expect(locate({ env: { PATH: dir }, home: tmpdir() })).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// There is no provenance check beyond "absolute, canonical, a file": PATH
// lookup trusts the user's PATH the way any CLI does, and the known install root
// (the uv tool directory) is searched after the operator's own choices (Oracle
// re-check 1 #9, README).
describe("lookup roots", () => {
  test("the explicit option and VIBE_ACP_PATH come first", () => {
    const chosen = binDir()
    const other = binDir()
    try {
      const exe = fake(chosen)
      const fallback = fake(other)
      expect(
        locate({ binary: exe, env: { VIBE_ACP_PATH: fallback, PATH: other }, home: tmpdir() }),
      ).toBe(realpathSync(exe))
      // A configured VIBE_ACP_PATH is the next choice, ahead of PATH.
      expect(locate({ env: { VIBE_ACP_PATH: exe, PATH: other }, home: tmpdir() })).toBe(realpathSync(exe))
      // An unusable configured path is refused, never silently replaced.
      expect(
        locate({ env: { VIBE_ACP_PATH: join(chosen, "missing"), PATH: other }, home: tmpdir() }),
      ).toBeUndefined()
    } finally {
      rmSync(chosen, { recursive: true, force: true })
      rmSync(other, { recursive: true, force: true })
    }
  })

  test("a PATH hit is used as-is, whatever its mode", () => {
    const dir = binDir()
    try {
      const exe = fake(dir)
      chmodSync(exe, 0o777)
      expect(locate({ env: { PATH: dir }, home: tmpdir() })).toBe(realpathSync(exe))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("the known install roots are searched after the operator's choices", () => {
    const home = mkdtempSync(join(tmpdir(), "vibe-locate-home-"))
    try {
      // The uv tool directory.
      const uv = join(home, ".local", "bin")
      mkdirSync(uv, { recursive: true })
      const uvExe = fake(uv)
      expect(locate({ env: { PATH: "" }, home })).toBe(realpathSync(uvExe))
      rmSync(uv, { recursive: true, force: true })
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test("uv's own directories are searched where uv puts the executable, in uv's order", () => {
    const root = mkdtempSync(join(tmpdir(), "vibe-locate-uv-"))
    try {
      const home = join(root, "home")
      // uv keeps a tool's executables inside that tool's environment, never at the tool
      // root (`reference/storage.md`): <UV_TOOL_DIR>/mistral-vibe/bin on POSIX, \Scripts on
      // Windows. The root this replaced was `<UV_TOOL_DIR>/mistral-vibe`, which never holds
      // one, so the documented root could never match.
      const toolDir = join(root, "uv-tools")
      const toolBin = join(toolDir, "mistral-vibe", process.platform === "win32" ? "Scripts" : "bin")
      mkdirSync(toolBin, { recursive: true })
      const inTool = fake(toolBin)
      expect(locate({ env: { PATH: "", UV_TOOL_DIR: toolDir }, home })).toBe(realpathSync(inTool))

      // The tool root alone is not a candidate: nothing is installed there.
      const bare = join(root, "uv-tools-bare", "mistral-vibe")
      mkdirSync(bare, { recursive: true })
      fake(bare)
      expect(locate({ env: { PATH: "", UV_TOOL_DIR: join(root, "uv-tools-bare") }, home })).toBeUndefined()

      // uv's executable directory starts at XDG_BIN_HOME when it is set.
      const xdg = join(root, "xdg-bin")
      mkdirSync(xdg, { recursive: true })
      const inXdg = fake(xdg)
      expect(locate({ env: { PATH: "", XDG_BIN_HOME: xdg }, home })).toBe(realpathSync(inXdg))

      // UV_TOOL_BIN_DIR replaces that chain rather than adding to it, as `uv tool dir
      // --bin` does, so it is the one searched when it is set.
      const bin = join(root, "uv-bin")
      mkdirSync(bin, { recursive: true })
      const inBin = fake(bin)
      expect(locate({ env: { PATH: "", XDG_BIN_HOME: xdg, UV_TOOL_BIN_DIR: bin }, home })).toBe(realpathSync(inBin))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("another tool's private runtime directory is not searched", () => {
    const home = mkdtempSync(join(tmpdir(), "vibe-locate-home-"))
    try {
      // T3 Code's managed copy. This machine has 3.1.4 and 3.2.0 here; the point is
      // that neither is the user's own install, so neither is chosen automatically —
      // a copy that happens to meet the floor today is still someone else's to upgrade.
      // A user may still point `binary` at one.
      const t3 = join(home, ".t3", "tools", "mistral-vibe", "3.2.0", "windows-x86_64")
      mkdirSync(t3, { recursive: true })
      fake(t3)
      expect(locate({ env: { PATH: "" }, home })).toBeUndefined()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe("the runtime this build accepts", () => {
  const probe = (text: string | undefined) => async () => text

  /** The refusal a resolution produced; a resolved runtime fails the test here. */
  function failure(resolution: RuntimeResolution): RuntimeFailure {
    if (resolution.runtime !== undefined) {
      throw new Error(`expected a refusal, but ${resolution.runtime.binary} resolved`)
    }
    return resolution
  }

  test("the floor is compared numerically, not as text", () => {
    expect(atLeast("3.2.0", "3.2.0")).toBe(true)
    expect(atLeast("3.10.0", "3.9.0")).toBe(true)
    expect(atLeast("3.1.4", "3.2.0")).toBe(false)
    expect(atLeast("4.0.0", "3.2.0")).toBe(true)
  })

  test("the version is read from the banner the runtime prints", async () => {
    expect(await vibeVersion("C:/x/vibe-acp.exe", probe("vibe-acp 3.2.0\r\n"))).toBe("3.2.0")
    expect(await vibeVersion("C:/x/vibe-acp.exe", probe("vibe-acp 3.2.0\n"))).toBe("3.2.0")
    expect(await vibeVersion("C:/x/vibe-acp.exe", probe("vibe-acp dev-build"))).toBeUndefined()
    expect(await vibeVersion("C:/x/vibe-acp.exe", probe(""))).toBeUndefined()
    expect(await vibeVersion("C:/x/vibe-acp.exe", probe(undefined))).toBeUndefined()
  })

  test("a runtime below the floor is refused, and the message names the upgrade", async () => {
    const dir = binDir()
    try {
      const exe = fake(dir)
      const refused = failure(await resolveRuntime({ binary: exe, env: {}, home: tmpdir(), run: probe("vibe-acp 3.1.4\r\n") }))
      expect(refused.runtime).toBeUndefined()
      // The kind is what activation branches on to pick the placeholder model (D8).
      expect(refused.reason).toBe("outdated")
      expect(refused.version).toBe("3.1.4")
      expect(refused.error).toContain("3.1.4")
      expect(refused.error).toContain("3.2.2")
      expect(refused.error).toContain("uv tool upgrade mistral-vibe")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("an unparsed version is accepted, so a renamed banner cannot lock anyone out", async () => {
    const dir = binDir()
    try {
      const exe = fake(dir)
      const resolved = await resolveRuntime({ binary: exe, env: {}, home: tmpdir(), run: probe("vibe-acp nightly") })
      expect(resolved.error).toBeUndefined()
      expect(resolved.runtime).toEqual({ binary: realpathSync(exe) })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("finding nothing is a refusal that carries the install command", async () => {
    const home = mkdtempSync(join(tmpdir(), "vibe-locate-home-"))
    try {
      const refused = failure(await resolveRuntime({ env: { PATH: "" }, home }))
      expect(refused.runtime).toBeUndefined()
      expect(refused.reason).toBe("missing")
      expect(refused.error).toContain("uv tool install mistral-vibe")
      expect(refused.error).toContain("binary")
      expect(refused.error).toContain("VIBE_ACP_PATH")
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test("a configured path that cannot be used is named, with what refused it", async () => {
    const dir = binDir()
    try {
      const missing = join(dir, "nope", "vibe-acp.exe")
      const folder = join(dir, "a-directory")
      mkdirSync(folder)
      // The path the operator wrote is the one thing this refusal must not hide: a typo
      // in `binary` used to read exactly like a machine with no runtime at all.
      const cases: ReadonlyArray<{ readonly options: Parameters<typeof resolveRuntime>[0]; readonly error: string }> = [
        {
          options: { binary: missing, env: {}, home: tmpdir() },
          error:
            `vibe-agent: no \`vibe-acp\` runtime is usable: the path \`${missing}\` from the plugin option ` +
            "`binary` does not exist, so no model can be served. Correct that path, or remove the option so " +
            "`VIBE_ACP_PATH`, `PATH` and uv's install directory are searched. Install the official runtime and " +
            "sign in: `uv tool install mistral-vibe`, then `vibe --setup`. This plugin never downloads it.",
        },
        {
          options: { env: { VIBE_ACP_PATH: folder }, home: tmpdir() },
          error:
            `vibe-agent: no \`vibe-acp\` runtime is usable: the path \`${folder}\` from the \`VIBE_ACP_PATH\` ` +
            "variable is not a file, so no model can be served. Correct that path, or unset the variable so " +
            "`PATH` and uv's install directory are searched. Install the official runtime and sign in: " +
            "`uv tool install mistral-vibe`, then `vibe --setup`. This plugin never downloads it.",
        },
      ]
      for (const item of cases) {
        const refused = failure(await resolveRuntime(item.options))
        expect(refused.reason).toBe("missing")
        expect(refused.error).toBe(item.error)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("a runtime at the floor resolves with its version", async () => {
    const dir = binDir()
    try {
      const exe = fake(dir)
      const resolved = await resolveRuntime({ binary: exe, env: {}, home: tmpdir(), run: probe("vibe-acp 3.2.2\r\n") })
      expect(resolved.error).toBeUndefined()
      expect(resolved.runtime).toEqual({ binary: realpathSync(exe), version: "3.2.2" })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("a runtime with no discoverable interpreter has no health answer", async () => {
    const dir = binDir()
    try {
      const exe = fake(dir)
      const health = await runtimeHealth(exe, { platform: process.platform })
      expect(health).toEqual({ status: "unknown" })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("the interpreter named by a launcher's embedded shebang is the one probed", async () => {
    const dir = binDir()
    try {
      // A uv Windows launcher appends its zip payload, so the shebang is not at the
      // start of a line; the parser must find it there too.
      const { exe, python } = launcher(dir, "PK\\x03\\x04__main__.py")
      let seen: string | undefined
      const health = await runtimeHealth(exe, {
        platform: process.platform,
        run: async (candidate) => {
          seen = candidate
          return { ok: true }
        },
      })
      // As named, not resolved: a venv interpreter is identified by its own path (issue #58).
      expect(seen).toBe(python)
      expect(health).toEqual({ status: "ok" })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  const posix = test.skipIf(process.platform === "win32")

  posix("the venv interpreter is probed as named, so pyvenv.cfg is honoured", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vibe-venv-"))
    try {
      const exe = venvLauncher(dir, true)
      // The default probe: resolving the symlink would run the base interpreter,
      // which cannot find the venv and reports the missing module instead.
      expect(await runtimeHealth(exe)).toEqual({ status: "ok" })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  posix("a venv interpreter that cannot import cryptography is broken and names the reinstall", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vibe-venv-"))
    try {
      const exe = venvLauncher(dir, false)
      const health = await runtimeHealth(exe)
      expect(health.status).toBe("broken")
      if (health.status !== "broken") return
      expect(health.message).toContain("cryptography.exceptions")
      expect(health.message).toContain("uv tool install --force mistral-vibe")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("a runtime missing cryptography.exceptions is broken and names the reinstall", async () => {
    const health = await healthOf(async () => ({
      ok: false,
      stderr:
        "Traceback (most recent call last):\n" +
        '  File "mcp/server/request_state.py", line 22, in <module>\n' +
        "    from cryptography.exceptions import InvalidTag\n" +
        "ModuleNotFoundError: No module named 'cryptography.exceptions'\n",
    }))
    expect(health.status).toBe("broken")
    if (health.status !== "broken") return
    expect(health.message).toContain("cryptography.exceptions")
    expect(health.message).toContain("uv tool install --force mistral-vibe")
  })

  test("an unrelated probe failure leaves health unknown", async () => {
    expect(await healthOf(async () => ({ ok: false, stderr: "PermissionError: access denied" }))).toEqual({
      status: "unknown",
    })
  })

  test("a probe that outlasts its bound reads as unparsed, and never freezes the loop", async () => {
    const dir = binDir()
    try {
      const exe = hanging(dir)
      // A timer due well inside the bound: if the probe blocked the event loop,
      // this could only fire after the probe settled, not before it.
      const firedAt = new Promise<number>((resolve) => setTimeout(() => resolve(performance.now()), 40))
      const started = performance.now()
      const resolved = await resolveRuntime({ binary: exe, env: {}, home: tmpdir(), probeTimeoutMs: 250 })
      const settled = performance.now()
      // Today's timeout outcome: no banner arrived, so the runtime is accepted
      // with no version — an unparsed banner is never a refusal (§2.4).
      expect(resolved.error).toBeUndefined()
      expect(resolved.runtime).toEqual({ binary: realpathSync(exe) })
      // The bound ended the probe; nothing exited or failed early.
      expect(settled - started).toBeGreaterThanOrEqual(200)
      expect(await firedAt).toBeLessThan(settled)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
