// Discovery (ARCHITECTURE §3.7; A2).
//
// One throwaway session in an empty directory, with the same launcher every other
// child uses and a contained child. Nothing here infers: the ids, names and
// thinking levels are what Vibe advertises, and no prompt is ever sent.

import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { DiscoveryRefused, discover, teardownMechanism, teardownRemainder, type DiscoverInput } from "../src/catalog.ts"
import { singleFlight } from "../src/plugin.ts"
import { ContainmentError, observeTaskkillExit, running, stopAll } from "../src/runtime/process.ts"
import { exitingChild } from "./lib/exiting.ts"
import { AGENT, waitFor } from "./lib/harness.ts"

/** Two models with different level sets, so a per-model answer is distinguishable. */
const MODELS = [
  { id: "deepseek-v4-1-flash-1017", name: "DeepSeek V4.1 Flash", thinking: ["none", "low", "high", "max"] },
  { id: "zai-glm-5-3-flash", name: "GLM 5.3 Flash", thinking: ["low", "high", "max"] },
]

function fixture(script: unknown): { stateDir: string; args: string[] } {
  const dir = mkdtempSync(join(tmpdir(), "vibe-catalog-"))
  const scriptPath = join(dir, "script.json")
  const logPath = join(dir, "fake.jsonl")
  writeFileSync(scriptPath, JSON.stringify(script), "utf8")
  writeFileSync(logPath, "", "utf8")
  return { stateDir: dir, args: [AGENT, scriptPath, logPath, dir] }
}

function log(stateDir: string): Array<Record<string, unknown>> {
  return readFileSync(join(stateDir, "fake.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

/** The value of every `model` write the fake received, in the order they arrived. */
function modelValues(stateDir: string): string[] {
  return log(stateDir).flatMap((entry) =>
    entry.ev === "config" && entry.configId === "model" && typeof entry.value === "string" ? [entry.value] : [],
  )
}

/** How many `model` writes the fake received: the catalogue load, and any model switched to. */
function modelWrites(stateDir: string): number {
  return modelValues(stateDir).length
}

/** How many discovery children the fake served: one `session/new` per child. */
function discoveries(stateDir: string): number {
  return log(stateDir).filter((entry) => entry.ev === "recv" && entry.method === "session/new").length
}

/**
 * Discovery over a fresh scripted fixture, with the first advertised model
 * preselected. The scratch-area cases differ in what they plant around the parent;
 * the run itself is the same one every case here makes. `extra` is for the cases that
 * add an input of their own (a containment mode, a discard that throws).
 */
async function discovered(extra: Partial<DiscoverInput> = {}) {
  const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
  const found = await discover({ binary: process.execPath, args: f.args, env: process.env, ...extra })
  return { stateDir: f.stateDir, found }
}

/** Why a discovery failed, for the cases whose point is that discovery fails. */
async function failureReason(args: string[]): Promise<string> {
  return discover({ binary: process.execPath, args, env: process.env }).then(
    () => "discovery succeeded",
    (cause: unknown) => String(cause),
  )
}

describe("A2 discovery", () => {
  test("it reports the ids, names and thinking levels Vibe advertises", async () => {
    const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
    const { models: catalog } = await discover({
      binary: process.execPath,
      args: f.args,
      env: process.env,
    })
    expect(catalog.map((model) => model.id)).toEqual(MODELS.map((model) => model.id))
    expect(catalog[0]!.thinking).toEqual(["none", "low", "high", "max"])
    expect(catalog[1]!.name).toBe("GLM 5.3 Flash")
    // The ids are never hardcoded: they came from the fake's advertisement.
    expect(catalog.map((model) => model.id)).not.toContain("test-model")
  })

  // Vibe publishes each model's levels on its own catalogue entry, so the answer for a
  // model is readable without making that model the session's. A runtime that names none
  // there is the fallback: make the model current and read the selector back.
  const levelSources = [
    ["the model's own catalogue entry", { levelMeta: true }, 1],
    ["switching to that model", {}, 3],
  ] as const
  for (const [description, script, writes] of levelSources) {
    test(`levels come from ${description}`, async () => {
      const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id], ...script })
      const { models: catalog } = await discover({ binary: process.execPath, args: f.args, env: process.env })
      expect(catalog.map((model) => model.thinking)).toEqual([
        ["none", "low", "high", "max"],
        ["low", "high", "max"],
      ])
      // The one write every discovery makes loads the remote catalogue; a model write
      // beyond it is a switch, and only an entry without levels needs one. A switch is
      // followed by the write that puts the session back on the model it opened with.
      expect(modelWrites(f.stateDir)).toBe(writes)
    })
  }

  // Vibe writes whatever model a `set_config_option` names into the user's own
  // configuration (`vibe/acp/agent.py:1594-1602`), so the write that loads the remote
  // catalogue repeats the model the session is already on: that pick is the user's, and
  // the catalogue arrives either way (live, 3.2.3 and 3.2.4).
  test("the catalogue-loading write repeats the model the session is already on", async () => {
    // The shared configuration's pick is the second model, so a write of the first value
    // in the list would be a switch the user never asked for.
    const f = fixture({ models: MODELS, activeModel: MODELS[1]!.id })
    const { models: catalog } = await discover({ binary: process.execPath, args: f.args, env: process.env })
    const advertised = log(f.stateDir).find((entry) => entry.ev === "recv" && entry.method === "session/new")?.model
    expect(advertised).toBe(MODELS[1]!.id)
    // The write repeats exactly what session/new answered, so it changes nothing.
    expect(modelValues(f.stateDir)[0]).toBe(MODELS[1]!.id)
    // The no-op write still loads the catalogue, so both models are reported.
    expect(catalog.map((model) => model.id)).toEqual(MODELS.map((model) => model.id))
  })

  // A model made current for its levels is the same durable write, and the catalogue is
  // only complete after that round trip: the session is put back on the model it opened
  // with before the child goes, so discovery costs the user no pick of their own.
  test("a model discovery made current is put back, and a refusal costs no catalogue", async () => {
    // No entry carries levels of its own, so every model that is not current is switched
    // to, and the last write of the run is the one that returns the session to its model.
    const restored = fixture({ models: MODELS })
    const first = await discover({ binary: process.execPath, args: restored.args, env: process.env })
    expect(first.models.map((model) => model.thinking)).toEqual([
      ["none", "low", "high", "max"],
      ["low", "high", "max"],
    ])
    expect(modelValues(restored.stateDir).at(-1)).toBe(MODELS[0]!.id)
    // The load, the switch and the restore: nothing is written twice.
    expect(modelWrites(restored.stateDir)).toBe(3)
    expect(first.warning).toBeUndefined()
    expect(first.restore).toBeUndefined()

    // The same run with the runtime refusing that third write: the catalogue is still
    // served, and the refusal is one line for the caller to log. Below 3.2.5 Vibe persisted
    // the switch in the user's own configuration, so that line names the original model.
    const refused = fixture({ models: MODELS, refuseConfig: { configId: "model", value: MODELS[0]!.id, after: 1 } })
    const second = await discover({ binary: process.execPath, args: refused.args, env: process.env })
    expect(second.models.length).toBe(MODELS.length)
    expect(second.restore).toBe(
      `vibe-agent: the discovery session could not be returned to ${MODELS[0]!.id} ` +
        `(vibe-acp session/set_config_option failed: model refuses ${MODELS[0]!.id}).`,
    )
    expect(second.restore).not.toContain("\n")
    expect(second.warning).toBeUndefined()
  })

  // A switch names a model the user did not pick, and Vibe writes `config.toml` before it
  // replies (`vibe/acp/agent.py:1594-1602`), so the restore is armed before the write is sent
  // rather than after its answer arrives: a model that may have been named durably is put back
  // even when that write fails, not only when its reply is one this side happened to read.
  test("a switch Vibe refuses is still put back", async () => {
    // The write arrived and its answer was an error, so discovery fails on it — that model's
    // levels were never read — and the session is still returned to the model it opened with,
    // so the last write is that model.
    const f = fixture({ models: MODELS, refuseConfig: { configId: "model", value: MODELS[1]!.id } })
    const reason = await failureReason(f.args)
    expect(reason).toContain("refuses")
    // The load, the refused switch, and the restore.
    expect(modelValues(f.stateDir)).toEqual([MODELS[0]!.id, MODELS[1]!.id, MODELS[0]!.id])
  })

  // A refused restore is one line for the host to log. A discovery that failed has no
  // catalogue note to carry it — the failure is what the host logs — so the sentence rides
  // that failure's message, in front of the reason discovery failed.
  test("a failed discovery still carries the restore the runtime refused", async () => {
    // The load repeats the model the session opened with; the switch to the other model is
    // refused, so discovery fails, and the restore that follows it is refused too.
    const f = fixture({
      models: MODELS,
      refuseConfig: [
        { configId: "model", value: MODELS[1]!.id },
        { configId: "model", value: MODELS[0]!.id, after: 1 },
      ],
    })
    const reason = await failureReason(f.args)
    expect(reason).toContain("could not be returned to")
    // The reason discovery failed is still named, after the sentence.
    expect(reason).toContain(`model refuses ${MODELS[1]!.id}`)
  })

  test("a catalogue write Vibe could not save is sent again", async () => {
    const message = "Layer 'user-toml': cannot write config file at config.toml"
    const f = fixture({ models: MODELS, refuseConfig: { configId: "model", value: MODELS[0]!.id, times: 1, message } })
    const { models: catalog } = await discover({ binary: process.execPath, args: f.args, env: process.env })
    expect(catalog).toHaveLength(MODELS.length)
    expect(modelValues(f.stateDir).slice(0, 2)).toEqual([MODELS[0]!.id, MODELS[0]!.id])
  })

  // `_meta` is another process's input, so an entry that carries something other than
  // levels costs those levels only: the names it does hold are kept, and nothing is thrown.
  const badEntries = [
    ["values that are not names", ["low", null, 7, "", "high"], ["low", "high"]],
    ["no levels at all", [], []],
  ] as const
  for (const [description, entryLevels, expected] of badEntries) {
    test(`an entry with ${description} answers without a switch`, async () => {
      const model = { id: MODELS[1]!.id, name: MODELS[1]!.name, thinking: [...expected], entryLevels }
      const f = fixture({ models: [model], initialModels: [model.id], levelMeta: true })
      const { models: catalog } = await discover({ binary: process.execPath, args: f.args, env: process.env })
      expect(catalog.map((entry) => entry.thinking)).toEqual([[...expected]])
      // The load write only: the entry answered, so nothing was switched to.
      expect(modelWrites(f.stateDir)).toBe(1)
    })
  }

  test("the levels are discovered through the selector's thought_level category", async () => {
    const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id], levelId: "reasoning_effort" })
    const { models: catalog } = await discover({ binary: process.execPath, args: f.args, env: process.env })
    expect(catalog[0]!.thinking).toEqual(["none", "low", "high", "max"])
  })

  test("a model's window comes from the catalogue passed in, and nothing is invented", async () => {
    const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
    const { models: catalog } = await discover({
      binary: process.execPath,
      args: f.args,
      env: process.env,
      limits: {
        context: (id) => (id === "zai-glm-5-3-flash" ? 1_048_576 : undefined),
        vision: () => undefined,
        aliases: () => [],
      },
    })
    expect(catalog.find((model) => model.id === "zai-glm-5-3-flash")?.context).toBe(1_048_576)
    // ACP publishes no window, so a model the catalogue does not establish carries
    // no `context` at all — the provider default is OpenCode's decision, not this one.
    expect(catalog.find((model) => model.id === "deepseek-v4-1-flash-1017")).not.toHaveProperty("context")
  })

  test("it reports what the runtime accepts in a prompt", async () => {
    const plain = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
    expect((await discover({ binary: process.execPath, args: plain.args, env: process.env })).image).toBe(false)

    const vision = fixture({ models: MODELS, initialModels: [MODELS[0]!.id], imageCapability: true })
    expect((await discover({ binary: process.execPath, args: vision.args, env: process.env })).image).toBe(true)
  })

  test("no prompt is ever sent", async () => {
    const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
    await discover({ binary: process.execPath, args: f.args, env: process.env })
    expect(log(f.stateDir).filter((entry) => entry.method === "session/prompt")).toHaveLength(0)
  })

  test("one discovery runs at a time, and a trigger after it settled discovers again", async () => {
    // Activation, the background tick, the manual command and a missing-model error all
    // reach the same refresh. Each one that starts its own discovery boots a second runtime
    // beside the first — two Python cold starts that only make each other slower — and
    // writes the cache row twice (§3.7). What is measured is the children the fake saw.
    const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
    const refresh = singleFlight(() => discover({ binary: process.execPath, args: f.args, env: process.env }))
    const [first, second] = await Promise.all([refresh(), refresh()])
    // The same flight, not two that happen to agree.
    expect(second).toBe(first)
    expect(first.models.map((model) => model.id)).toEqual(MODELS.map((model) => model.id))
    expect(discoveries(f.stateDir)).toBe(1)

    // The flight is not a one-shot: the cache expires again, and the next trigger is a new
    // discovery rather than the answer of the one that already finished.
    await refresh()
    expect(discoveries(f.stateDir)).toBe(2)
  })

  test("the child is the user's own environment, MISTRAL_API_KEY included", async () => {
    const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
    await discover({
      binary: process.execPath,
      args: f.args,
      env: { ...process.env, MISTRAL_API_KEY: "synthetic-not-a-real-key", VIBE_HOME: "C:\\users\\home\\.vibe" },
    })
    const raw = readFileSync(join(f.stateDir, "child-env.json"), "utf8")
    const env = JSON.parse(raw) as Record<string, string | null>
    expect(env.MISTRAL_API_KEY).toBe("set")
    // The user's own home is kept: this provider writes no configuration.
    expect(env.VIBE_HOME).toBe("set")
    // Nothing else about the environment is ever recorded: the fake's fixed list, and this
    // environment sets none of the six `toolMode` levers (ARCHITECTURE §4.6).
    expect(Object.keys(env).sort()).toEqual([
      "MISTRAL_API_KEY",
      "PATH",
      "VIBE_DISABLED_SKILLS",
      "VIBE_DISABLED_TOOLS",
      "VIBE_ENABLED_TOOLS",
      "VIBE_ENABLE_BACKGROUND_PROCESSES",
      "VIBE_ENABLE_CONNECTORS",
      "VIBE_ENABLE_SUBAGENTS",
      "VIBE_HOME",
    ])
    expect(env.VIBE_ENABLED_TOOLS).toBeNull()
  })

  test.skipIf(process.platform !== "win32")("a child that cannot be contained is refused", async () => {
    const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
    await expect(
      discover({
        binary: process.execPath,
        args: f.args,
        env: process.env,
        seam: { contain: null },
      }),
    ).rejects.toThrow(ContainmentError)
  })

  test.skipIf(process.platform !== "win32")(
    "the operator's containment choice reaches the discovery child",
    async () => {
      // The seam makes the Job Object unavailable, so the default path must refuse
      // (the case above). With `containment: "taskkill"` the same seam never asks for a
      // Job: a discovery that still took the default throws ContainmentError here and
      // returns no catalogue. Teardown ends the child on stdin EOF, so the no-op
      // taskkill runner is never reached; `running()` is asserted to prove nothing was
      // left behind either way.
      const { found } = await discovered({
        containment: "taskkill",
        seam: { contain: null, taskkill: () => {} },
      })
      expect(found.models.map((model) => model.id)).toEqual(MODELS.map((model) => model.id))
      expect(await waitFor(() => (running() === 0 ? true : undefined))).toBe(true)
    },
  )

  test("an already-aborted discovery does not run", async () => {
    const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
    const error = await discover({
      binary: process.execPath,
      args: f.args,
      env: process.env,
      signal: AbortSignal.abort(),
    }).then(
      () => undefined,
      (cause: unknown) => cause,
    )
    expect(error).toBeInstanceOf(DiscoveryRefused)
    expect(String((error as Error).message)).toContain("stopped")
    await stopAll()
  })

  test.skipIf(process.platform !== "win32")(
    "a discovery failure keeps its own error and carries the cleanup failure",
    async () => {
      // The request failed on its own terms (stopped before it started) and the
      // close cannot prove the tree gone. The caller gets the request's error,
      // with the teardown attached as its cause.
      const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
      let active: number | undefined = undefined
      const job = { active: () => active, terminate: () => {}, close: () => {} }
      const error = await discover({
        binary: process.execPath,
        args: f.args,
        env: process.env,
        signal: AbortSignal.abort(),
        seam: { contain: () => job },
      }).then(
        () => undefined,
        (cause: unknown) => cause,
      )
      expect(error).toBeInstanceOf(DiscoveryRefused)
      expect(String((error as Error).message)).toContain("stopped")
      const cause = (error as { cause?: unknown }).cause
      expect(cause).toBeInstanceOf(DiscoveryRefused)
      expect(String((cause as Error).message)).toContain("could not be confirmed gone")
      active = 0
      await stopAll()
    },
  )

  test("a scratch directory that cannot be removed costs no catalogue", async () => {
    // A Windows background child that inherited the scratch directory as its cwd
    // makes the removal throw EBUSY. The catalogue was already established, so it is
    // served, and the failure travels out as a warning instead of refusing discovery.
    const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
    const found = await discover({
      binary: process.execPath,
      args: f.args,
      env: process.env,
      discard: () => {
        throw new Error("EBUSY: resource busy or locked")
      },
    })
    expect(found.models.length).toBe(MODELS.length)
    expect(found.warning).toContain("EBUSY")
    await stopAll()
  })

  // Regression cover for the failure path, which the catalog change leaves unchanged:
  // this one also passes against the parent commit. The branch the change adds is the
  // test above, where a catalogue survives the removal. Kept because the injected
  // `discard` path had no test at all before this.
  test("a failed discovery keeps its own error when the removal also fails", async () => {
    const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
    const error = await discover({
      binary: process.execPath,
      args: f.args,
      env: process.env,
      signal: AbortSignal.abort(),
      discard: () => {
        throw new Error("EBUSY: resource busy or locked")
      },
    }).then(
      () => undefined,
      (cause: unknown) => cause,
    )
    expect(error).toBeInstanceOf(DiscoveryRefused)
    expect(String((error as Error).message)).toContain("stopped")
    expect(String((error as { cause?: unknown }).cause)).toContain("EBUSY")
    await stopAll()
  })

  describe("the discovery scratch area", () => {
    test("the directory lives under one parent, and is removed again", async () => {
      const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
      let created: string | undefined
      const found = await discover({
        binary: process.execPath,
        args: f.args,
        env: process.env,
        discard: (path) => {
          created = path
          rmSync(path, { recursive: true, force: true })
        },
      })
      expect(found.warning).toBeUndefined()
      expect(created).toBeDefined()
      // One parent for every discovery directory, so a sweep has exactly one place to
      // look and nothing else in the temp directory is ever in reach.
      expect(dirname(created!)).toBe(join(tmpdir(), "opencode-vibe-agent"))
      expect(basename(created!)).toStartWith("discovery-")
      expect(existsSync(created!)).toBe(false)
    })

    test("a directory an earlier host abandoned is swept, a fresh one is kept", async () => {
      const parent = join(tmpdir(), "opencode-vibe-agent")
      mkdirSync(parent, { recursive: true })
      const past = new Date(Date.now() - 2 * 60 * 60 * 1000)
      // What a host killed mid-refresh leaves: an empty directory past the horizon.
      const abandoned = join(parent, "discovery-abandoned")
      mkdirSync(abandoned)
      utimesSync(abandoned, past, past)
      // A refresh running right now is fresh, and must never be swept out from under it.
      const running = join(parent, "discovery-running")
      mkdirSync(running)
      // The same age somewhere else is not discovery's to remove.
      const elsewhere = join(tmpdir(), "vibe-not-a-discovery")
      mkdirSync(elsewhere)
      utimesSync(elsewhere, past, past)

      try {
        const { found } = await discovered()
        expect(found.models.length).toBe(MODELS.length)

        expect(existsSync(abandoned)).toBe(false)
        expect(existsSync(running)).toBe(true)
        expect(existsSync(elsewhere)).toBe(true)
      } finally {
        rmSync(abandoned, { recursive: true, force: true })
        rmSync(running, { recursive: true, force: true })
        rmSync(elsewhere, { recursive: true, force: true })
      }
    })

    test("a link at that parent costs no catalogue, and its target is untouched", async () => {
      // A fixed path under the temp directory is the one thing something else can
      // pre-create. On a shared `/tmp` a link there would otherwise aim the sweep at
      // another user's tree; discovery refuses the parent and still discovers.
      const parent = join(tmpdir(), "opencode-vibe-agent")
      const target = join(tmpdir(), "vibe-link-target")
      const project = join(target, "a-real-project")
      mkdirSync(project, { recursive: true })
      writeFileSync(join(project, "main.ts"), "export const x = 1", "utf8")
      const past = new Date(Date.now() - 2 * 60 * 60 * 1000)
      utimesSync(project, past, past)
      rmSync(parent, { recursive: true, force: true })
      symlinkSync(target, parent, process.platform === "win32" ? "junction" : "dir")

      try {
        const { found } = await discovered()
        expect(found.models.length).toBe(MODELS.length)
        expect(found.warning).toContain("link")
        expect(existsSync(join(project, "main.ts"))).toBe(true)
      } finally {
        rmSync(parent, { recursive: true, force: true })
        rmSync(target, { recursive: true, force: true })
      }
    })
  })

  // What an unproven teardown says must match what still guards the tree, and that is
  // the mechanism, not the operator's Windows option: a Job Object keeps kill-on-close,
  // `taskkill` has none, and POSIX owns the child through its process group
  // (ARCHITECTURE §3.5). Pure, so it runs on every platform.
  test("an unproven teardown names the mechanism that still guards the tree", () => {
    expect(teardownRemainder("job")).toContain("kill-on-close remains in effect")
    expect(teardownRemainder("taskkill")).not.toContain("kill-on-close")
    expect(teardownRemainder("taskkill")).toContain("`taskkill`")
    expect(teardownRemainder("group")).not.toContain("kill-on-close")
    expect(teardownRemainder("group")).toContain("process group")
  })

  // The platform derivation. `closed()` asks `teardownMechanism` what actually guards
  // the tree, and `containment` only means something on Windows — on POSIX `spawn`
  // ignores it and the detached group owns the child. The table pins every combination,
  // so dropping or flattening the derivation fails here on any host.
  test("the mechanism that guards the tree is derived from platform and containment", () => {
    const rows = [
      ["win32", "job", "job"],
      ["win32", "taskkill", "taskkill"],
      ["linux", "job", "group"],
      ["linux", "taskkill", "group"],
      ["darwin", "job", "group"],
      ["darwin", "taskkill", "group"],
    ] as const
    for (const [platform, containment, expected] of rows) {
      expect(teardownMechanism(platform, containment)).toBe(expected)
    }
    // The implementation's own answer on this host, through the same function `closed()`
    // calls: a Windows run with the default option must not report `group`.
    expect(teardownMechanism(process.platform, "job")).toBe(
      process.platform === "win32" ? "job" : "group",
    )
  })

  // The two unprovable Windows teardowns, one per mode: the refusal's detail must match
  // the teardown the run actually had. Both keep their registration on purpose, so each
  // retires its own child — a leftover would colour another test's process accounting.
  test.skipIf(process.platform !== "win32")(
    "an unproven teardown describes what still guards the tree, per containment mode",
    async () => {
      // The Job Object mode: the job never reports itself empty.
      let active: number | undefined = undefined
      const job = { active: () => active, terminate: () => {}, close: () => {} }
      try {
        const withJob = await discover({
          binary: process.execPath,
          args: fixture({ models: MODELS, initialModels: [MODELS[0]!.id] }).args,
          env: process.env,
          seam: { contain: () => job },
        }).then(
          () => undefined,
          (cause: unknown) => cause,
        )
        expect(withJob).toBeInstanceOf(DiscoveryRefused)
        const jobText = withJob instanceof Error ? withJob.message : String(withJob)
        expect(jobText).toContain("could not be confirmed gone")
        // The Job Object is holding the tree here, so that promise is true and is made.
        expect(jobText).toContain("kill-on-close remains in effect")
      } finally {
        // The job never empties while `active` is not zero, so a failed assertion above
        // must not leave the child and its registration behind.
        active = 0
        await stopAll()
      }

      // The job-less mode: the runner confirms nothing, because nothing was observed.
      // This child does not exit on stdin EOF, so the first teardown cannot prove it
      // gone; without `onStdinEof: "hang"` it would exit inside its nominal wait and the
      // refusal would never happen. `teardownMs: 1` is the adversarial nominal budget:
      // the stdin grace wait spends it, so the retry `stopAll` runs a moment later starts
      // with a spent budget and must still observe the killed child's exit, which is what
      // retires the retained registration.
      const hanging = fixture({
        models: MODELS,
        initialModels: [MODELS[0]!.id],
        onStdinEof: "hang",
      })
      try {
        const jobless = await discover({
          binary: process.execPath,
          args: hanging.args,
          env: process.env,
          containment: "taskkill",
          seam: { contain: null, taskkill: () => {}, teardownMs: 1 },
        }).then(
          () => undefined,
          (cause: unknown) => cause,
        )
        expect(jobless).toBeInstanceOf(DiscoveryRefused)
        const joblessText = jobless instanceof Error ? jobless.message : String(jobless)
        expect(joblessText).toContain("could not be confirmed gone")
        expect(joblessText).not.toContain("kill-on-close")
        expect(joblessText).toContain("`taskkill`")
      } finally {
        // The child outlives stdin EOF, so a failed assertion above must not leave it running.
        for (const entry of log(hanging.stateDir)) {
          // The log's entries are untyped records, so the pid is read as a number: the fake
          // writes it as one, and a start entry without a usable pid is skipped.
          const pid = Number(entry.pid)
          if (entry.ev === "start" && Number.isInteger(pid) && pid > 0) {
            try {
              process.kill(pid, "SIGKILL")
            } catch {
              // Already gone.
            }
          }
        }
        await stopAll()
      }
      expect(await waitFor(() => (running() === 0 ? true : undefined))).toBe(true)
    },
  )

  // The wiring, driven through the real `taskkill` body — no child process, no registry.
  // `observeTaskkillExit` is what `taskkill` calls, and it takes the remaining budget as
  // the `Budget` object. `exitingChild` is the child-shaped object: it has no exit yet, and
  // delivers the exit event after a delay this test chooses. The delay is the whole
  // point — it separates the floor from the budget that is larger than the floor.
  //
  // What this proves: behaviour, in `taskkill`'s own body, for both inputs that matter —
  // a spent budget still sees a late exit, a floor alone cannot cut a longer budget
  // short, and a spent budget still gives up. It does not prove that `taskkill` hands
  // over its own `Budget` rather than a fresh one; that line needs a real `ChildProcess`
  // in the registry and is proven in `test/process.test.ts`, which drives `stop()` with
  // an injected runner that ends the child after 400 ms.
  test("the exit observation waits out a spent budget and never outlives a larger one", async () => {
    // A fresh child per case, because an observed exit is terminal.
    const spend = async (left: number, delay: number) => {
      const victim = exitingChild()
      const result = await observeTaskkillExit(victim, { left }, 4242, () => {
        setTimeout(() => victim.end(0), delay)
      })
      return result
    }

    // Spent budget, exit after 120 ms: without the floor this is `settles(exited, 0)`,
    // which gives up before the exit arrives and reports the teardown unconfirmed.
    expect(await spend(0, 120)).toEqual({ confirmed: true, note: "taskkill ended the child" })
    // A budget larger than the floor, exit after 400 ms: a floor that ignored the budget
    // would give up at 250 ms and report unconfirmed. The budget must win here.
    expect(await spend(1_000, 400)).toEqual({ confirmed: true, note: "taskkill ended the child" })
    // Spent budget, exit after 400 ms, well past every window: the wait is bounded, so
    // the teardown is still reported unconfirmed rather than hanging.
    expect(await spend(0, 400)).toEqual({
      confirmed: false,
      note: "the taskkill child's exit was not observed, so its ownership is unconfirmed",
    })
  })
})
