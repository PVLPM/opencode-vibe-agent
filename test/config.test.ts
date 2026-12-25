// The client identity (ARCHITECTURE §3.3): the name and version this plugin announces as
// Vibe's ACP client, which Vibe reports upstream.
//
// It is read from the package manifest, so a release bump is the only edit that moves it.
// A literal kept here once read 0.1.0 while the package shipped 0.2.0.
//
// The `prestart` option is the other decision here: the spare child is on by default, and
// the switch that turns it off is read before any runtime is started (§3.1).

import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import {
  CLIENT_INFO,
  CONTAINMENT_REFUSAL,
  PACKAGE_NAME,
  PLUGIN_ID,
  PRESTART_REFUSAL,
  PROVIDER_ID,
  bridgeRefusal,
  isContainment,
  isPrestart,
  isToolMode,
  layerEnv,
  toolModeEnv,
  toolSteer,
} from "../src/config.ts"

/** The manifest this package ships as, read independently of the plugin. */
const MANIFEST = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))

describe("the client identity", () => {
  test("it reports the version the package ships as", () => {
    expect(MANIFEST.version).toBeString()
    expect(CLIENT_INFO.version).toBe(MANIFEST.version)
  })

  test("it reports the package name rather than a second literal", () => {
    expect(CLIENT_INFO.name).toBe(MANIFEST.name)
    expect(PACKAGE_NAME).toBe(MANIFEST.name)
  })
})

describe("the plugin id", () => {
  // The id a server plugin declares is the id of its GUI bundle too: the desktop app assigns
  // the server's id to the window entry, and refuses an id that is `opencode` or nests under
  // it (`packages/plugin/src/gui/host.ts`, `pluginIdAvailable` at v2.4.3, `id !== "opencode"
  // && !id.startsWith("opencode.")`). `opencode.vibe-agent` therefore lost its GUI surface
  // without a word: the host rejected the bundle and the window ran nothing.
  test("it never claims OpenCode's own namespace", () => {
    expect(PLUGIN_ID).not.toBe("opencode")
    expect(PLUGIN_ID.startsWith("opencode.")).toBe(false)
  })

  test("it is the package's own name, so one identity names one thing", () => {
    expect(PLUGIN_ID).toBe("opencode-vibe-agent")
    expect(PLUGIN_ID).toBe(PACKAGE_NAME)
  })

  test("the provider is a separate identity, and the id change does not move it", () => {
    // The provider id names persisted model selections and the `providerOptions` key the
    // model reads back (§3.9); renaming the plugin must not renaming anything a user's
    // session already names.
    expect(PROVIDER_ID).toBe("vibe-agent")
  })
})

describe("the prestart option", () => {
  // What the guard answers is whether the value is usable, not what the spare then does:
  // absent and either boolean are usable, everything else is activation's refusal. Absent
  // resolves to on at that call site, which is the one thing the guard cannot say.
  test.each([
    [undefined, true],
    [true, true],
    [false, true],
    ["yes", false],
    [1, false],
    [null, false],
  ])("isPrestart(%p) is %p", (value, expected) => {
    expect(isPrestart(value)).toBe(expected)
  })

  test("the refusal names the option and the two values it takes", () => {
    // Activation raises this exact sentence, so it is what a user has to act on. A stray
    // string is a configuration error, never a silently enabled spare.
    expect(PRESTART_REFUSAL).toBe("vibe-agent: the `prestart` plugin option must be true or false")
  })
})
describe("the containment option", () => {
  // Absent is the Job Object; only the two named modes are usable, and the call site
  // resolves absent to "job", which the guard cannot say. A stray string is activation's
  // refusal, never a silent job-less spawn.
  test.each([
    [undefined, true],
    ["job", true],
    ["taskkill", true],
    ["none", false],
    ["", false],
    [true, false],
    [null, false],
    ["taskkill ", false],
  ])("isContainment(%p) is %p", (value, expected) => {
    expect(isContainment(value)).toBe(expected)
  })

  test("the refusal names the option and both values it takes", () => {
    expect(CONTAINMENT_REFUSAL).toBe('vibe-agent: the `containment` plugin option must be "job" or "taskkill"')
  })
})

describe("the toolMode option", () => {
  // Absent is the default and either name is usable; anything else is a value the settings
  // decoder ignores with one warning, which words it with these same two names.
  test.each([
    [undefined, true],
    ["opencode", true],
    ["vibe", true],
    ["native", false],
    ["", false],
    [true, false],
    [null, false],
  ])("isToolMode(%p) is %p", (value, expected) => {
    expect(isToolMode(value)).toBe(expected)
  })

  test("`opencode` mode sets the six levers the spike measured, and never VIBE_ENABLE_MCP", () => {
    // docs/spikes/0.5.0-native-mode.md Q1/Q2: the allowlist is what keeps the session-declared
    // bridge advertised, the denylist is what still holds once an agent profile replaces
    // `enabled_tools`, and `VIBE_ENABLE_MCP=false` is absent because it marks every MCP server
    // disabled — the bridge included.
    const env = toolModeEnv("opencode", { PATH: "/bin", VIBE_ENABLED_TOOLS: '["mine"]' })
    expect(env.PATH).toBe("/bin")
    expect(env.VIBE_ENABLED_TOOLS).toBe('["opencode_host_*"]')
    expect(JSON.parse(env.VIBE_DISABLED_TOOLS!)).toEqual([
      "bash",
      "git_bash",
      "powershell",
      "read_file",
      "write_file",
      "edit",
      "grep",
      "web_fetch",
      "web_search",
      "todo",
      "task",
      "skill",
      "ask_user_question",
      "process.start",
      "process.output",
      "process.list",
      "process.stop",
      "process.write",
    ])
    expect(env.VIBE_ENABLE_SUBAGENTS).toBe("false")
    expect(env.VIBE_ENABLE_BACKGROUND_PROCESSES).toBe("false")
    expect(env.VIBE_ENABLE_CONNECTORS).toBe("false")
    expect(env.VIBE_DISABLED_SKILLS).toBe('["*"]')
    expect(Object.keys(env).sort()).toEqual([
      "PATH",
      "VIBE_DISABLED_SKILLS",
      "VIBE_DISABLED_TOOLS",
      "VIBE_ENABLED_TOOLS",
      "VIBE_ENABLE_BACKGROUND_PROCESSES",
      "VIBE_ENABLE_CONNECTORS",
      "VIBE_ENABLE_SUBAGENTS",
    ])
  })

  test("`vibe` mode leaves the user's own environment alone, VIBE_* variables included", () => {
    const env = { PATH: "/bin", VIBE_ENABLED_TOOLS: '["mine"]' }
    expect(toolModeEnv("vibe", env)).toBe(env)
  })

  test("configured variables win over the launcher's, and `opencode` mode's levers win over both", () => {
    const configured = layerEnv({ VIBE_HOME: "/old", KEEP: "1" }, { VIBE_HOME: "/new", VIBE_ENABLED_TOOLS: '["bash"]' })
    expect(configured).toEqual({ KEEP: "1", VIBE_HOME: "/new", VIBE_ENABLED_TOOLS: '["bash"]' })
    expect(toolModeEnv("opencode", configured).VIBE_ENABLED_TOOLS).toBe('["opencode_host_*"]')
  })

  test("no spelling of a lever survives `opencode` mode, because Vibe reads them without case", () => {
    const env = toolModeEnv("opencode", { VIBE_ENABLED_TOOLS: '["grep"]', vibe_enabled_tools: '["bash"]' })
    expect(env.VIBE_ENABLED_TOOLS).toBe('["opencode_host_*"]')
    expect(env.vibe_enabled_tools).toBeUndefined()
  })

  test("one variable spelled two ways is one entry on Windows and two elsewhere", () => {
    expect(layerEnv({ Path: "old" }, { path: "new" }, true)).toEqual({ PATH: "new" })
    expect(layerEnv({}, { Vibe_Home: "/a", VIBE_HOME: "/b" }, true)).toEqual({ VIBE_HOME: "/b" })
    expect(layerEnv({ Path: "old" }, { PATH: "new" }, false)).toEqual({ Path: "old", PATH: "new" })
  })

  test("the refusal names the cause, and the mode that needs no bridge", () => {
    expect(bridgeRefusal("the bridge did not say hello after `session/new`")).toBe(
      'vibe-agent: toolMode "opencode" needs the OpenCode tool bridge, which could not start (the bridge did not ' +
        'say hello after `session/new`). Set "toolMode": "vibe" (plugin option or vibe-agent.json) to use ' +
        "Vibe's own tools.",
    )
  })
})

describe("the steer a bridged tool carries", () => {
  test("`opencode` mode has no second tool to steer away from, so only `subagent` is steered", () => {
    // Vibe's own todo, ask and skill tools are switched off by the child environment, so a
    // sentence pointing at them would name a tool the model cannot call.
    expect(["todowrite", "question", "skill"].map((name) => toolSteer(name, "opencode"))).toEqual([
      undefined,
      undefined,
      undefined,
    ])
    expect(toolSteer("codesearch", "opencode")).toBeUndefined()
    expect(toolSteer("todowrite", "vibe")).toContain("instead of your built-in `todo` tool")
  })

  test("the `subagent` steer drops the wait tool that mode switched off, and names the bridged execute", () => {
    const steer = toolSteer("subagent", "opencode")!
    expect(steer).toContain("Do not wait or poll for it: finish your remaining steps and end the turn.")
    // Not "wait tool": `await tools.opencode.models` carries that pair of words itself.
    expect(steer).not.toContain("including with your own wait tool")
    // The retry is one bridged tool inside another: a top-level `mcp_opencode_host.execute` is refused.
    expect(steer).toContain("inside `tools.mcp_opencode_host.execute(...)` from `run_typescript`")
    const vibe = toolSteer("subagent", "vibe")!
    expect(vibe).toContain("including with your own wait tool")
    expect(vibe).toContain("inside `execute`")
  })
})
