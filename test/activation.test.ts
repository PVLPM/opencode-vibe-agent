// What activation does with the one channel a surface reads (ARCHITECTURE §3.10, §3.11, §2.4).
//
// The channel is soft by design: a host that publishes no `rpc` group, or one whose domain
// refuses the definition, costs the toasts — never the activation that serves every turn. The
// other half of the contract is that a warning the notifier accepts also reaches
// `registration.events.emit("notice", …)` and `pending`, which is what makes one sender one
// reading on a surface.
//
// Both are driven against the real activation, with a context that answers only what activation
// reads: `binary` is not a path, so the runtime resolution is refused in `optionFailure` and
// nothing is spawned on its strength.
//
// The one case that has a runtime to discover from names this test binary as the runtime, so
// discovery runs the scripted fake as a real child (`test/fake/agent.ts`) and the publish it then
// makes reaches a provider domain that behaves like the host's: `reload()` re-runs the transform.

import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test"
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { PluginOptions } from "@opencode/plugin"
import type { Plugin } from "@opencode/plugin/effect"
import type { ProviderEditor } from "@opencode/plugin/effect/provider"
import { Cause, Effect, Exit, Stream } from "effect"
import plugin, { catalogueRefresh, type CommandDraft, type CommandEntry } from "../src/plugin.ts"
import { PRESTART_REFUSAL, REFRESH_COMMAND, STORAGE_CATALOG } from "../src/config.ts"
import { LOG_FILE, logDirectory } from "../src/log.ts"
import { NOTICE_TITLE, NOTICES_RPC, noticeId, type Notice, type PendingOutput } from "../src/notices.ts"
import { AGENT, waitFor } from "./lib/harness.ts"

/** One notice a registration published, under the event it published it on. */
interface Published {
  readonly name: string
  readonly data: Notice
}

/** A write whose answer is the registration itself: the same value for the one-field ones. */
function registration(): Effect.Effect<{ readonly dispose: Effect.Effect<void> }> {
  return Effect.sync(() => ({ dispose: Effect.void }))
}

/** The one member of the rpc domain a case supplies, in the shape activation reads it. */
interface Domain {
  readonly register: (
    definition: typeof NOTICES_RPC,
    handlers: { readonly pending: () => Effect.Effect<PendingOutput, unknown> },
  ) => Effect.Effect<
    {
      readonly dispose: Effect.Effect<void>
      readonly events: { readonly emit: (name: string, data: Notice) => Effect.Effect<void> }
    },
    unknown
  >
}

/** A member of a domain activation only binds: reached, it says so rather than answering. */
function unreached(member: string): Effect.Effect<never> {
  return Effect.die(new Error(`activation read ${member}, which these cases do not serve`))
}

/**
 * The fake as the type the host hands activation: a bag of the members a case supplies, in the
 * open record shape OpenCode itself uses for an option bag. Named rather than `object` or an
 * `unknown` dictionary, and the whole of what the two type assertions below stand on.
 */
function host<T>(fake: PluginOptions): T {
  // SAFETY: every member a case must answer is in the literal at the call site; whatever the host
  // type also declares is absent on purpose, so a read this fake does not serve fails loudly in
  // `unreached` instead of passing on a stub nobody wrote for it.
  return fake as T
}

/**
 * What a case makes the host fail at, once, and where the commands activation registers land
 * (ARCHITECTURE §3.7). One seam for both steps the publish takes: what a case decides is the step
 * that failed, not how each rig is wired.
 */
interface HostSeams {
  /** The catalogue row's write is refused the first time a flight attempts it. */
  readonly failWriteOnce?: boolean
  /** The reload is refused the first time a flight attempts it, before the transform runs. */
  readonly failReloadOnce?: boolean
  /** The command entries activation registers, in the order it adds them. */
  readonly commands?: CommandEntry[]
  /** The catalogue row the storage already holds at activation. */
  readonly catalog?: unknown
}

/**
 * The host's provider domain, as far as a publish is concerned: `transform` keeps the callback and
 * `reload()` re-runs every kept callback, which is where a served catalogue comes from
 * (`@opencode/plugin` `ProviderDomain.reload`, ARCHITECTURE §3.7).
 */
interface ProviderRig {
  /** One entry per transform run: the model ids that run handed the editor. */
  readonly published: string[][]
  /** How many `reload()` calls the flights made: one attempt each, whatever it did. */
  readonly reloads: number
  readonly domain: Plugin.Context["provider"]
}

/** A provider domain that answers what the host answers, and records each run's model ids. */
function providerRig(seams: HostSeams = {}): ProviderRig {
  const callbacks: Array<(editor: ProviderEditor) => void> = []
  const published: string[][] = []
  let reloads = 0
  const run = () => {
    const added: string[] = []
    // The members `publishProvider` does not read stay empty: this rig stands for one publish.
    const editor: ProviderEditor = {
      list: () => [],
      get: () => undefined,
      add: (input) => void added.push(...input.models.map((model) => model.id)),
      update: () => undefined,
      remove: () => undefined,
      models: { set: () => undefined, update: () => undefined, remove: () => undefined },
    }
    for (const callback of callbacks) callback(editor)
    published.push(added)
  }
  return {
    published,
    get reloads() {
      return reloads
    },
    domain: {
      // The host derives the table on the next read rather than inside `transform`, so a run
      // here is the activation's first publish: the catalogue it starts on.
      transform: (callback) =>
        Effect.sync(() => {
          callbacks.push(callback)
          run()
          return { dispose: Effect.void }
        }),
      reload: () =>
        Effect.sync(() => {
          reloads += 1
          if (seams.failReloadOnce === true && reloads === 1) throw new Error("the reload was refused")
          run()
        }),
      // A publish reads neither: the table those answer is the host's own, and this rig stands
      // for the one callback a publish goes through.
      list: () => unreached("provider.list"),
      get: () => unreached("provider.get"),
    },
  }
}

/**
 * A host context with the members activation reads. `rpc` is left undefined unless the case gives
 * one, which is the first case's whole point: activation may not need an `rpc` group. `provider`
 * is the host's provider state for a case whose point is what a reload publishes; the others need
 * only a `transform` that answers a registration. `seams` is what a case makes the host refuse,
 * and where the commands activation registers are kept.
 */
function context(
  options: PluginOptions,
  rpc?: Domain,
  provider?: Plugin.Context["provider"],
  seams: HostSeams = {},
): Plugin.Context {
  const rows = new Map<string, unknown>()
  if (seams.catalog !== undefined) rows.set(STORAGE_CATALOG, seams.catalog)
  let writes = 0
  return host<Plugin.Context>({
    options,
    location: { directory: process.cwd() },
    storage: {
      get: (key: string) => Effect.sync(() => rows.get(key)),
      set: (key: string, value: unknown) =>
        Effect.sync(() => {
          if (key !== STORAGE_CATALOG) return void rows.set(key, value)
          writes += 1
          if (seams.failWriteOnce === true && writes === 1) throw new Error("the row's write was refused")
          rows.set(key, value)
        }),
      remove: (key: string) => Effect.sync(() => void rows.delete(key)),
    },
    session: {
      get: () => unreached("session.get"),
      prompt: () => unreached("session.prompt"),
      hook: registration,
    },
    permission: {
      assert: () => unreached("permission.assert"),
      reply: () => unreached("permission.reply"),
    },
    skill: { transform: registration },
    provider: provider ?? { transform: registration, reload: () => Effect.void },
    aisdk: { hook: registration },
    command: {
      transform: (callback: (draft: CommandDraft) => void) =>
        Effect.sync(() => {
          callback({ add: (entry: CommandEntry) => seams.commands?.push(entry) })
          return { dispose: Effect.void }
        }),
    },
    event: { subscribe: () => Stream.empty },
    // Activation reads `register` off the domain and nothing else of the client methods
    // `RpcDomain` carries, so this is the whole of what a case supplies.
    rpc,
  })
}

/**
 * The rpc domain a case gives activation: one registration, recorded rather than published, and
 * the `pending` method a surface would call.
 */
function domain() {
  const published: Published[] = []
  let definition: typeof NOTICES_RPC | undefined
  let ask: (() => Promise<PendingOutput>) | undefined
  return {
    published,
    get definition() {
      return definition
    },
    /** What a surface calls: the `pending` method the plugin registered on this domain. */
    pending: (): Promise<PendingOutput> => {
      if (ask === undefined) throw new Error("nothing was registered")
      return ask()
    },
    domain: {
      register: (
        registered: typeof NOTICES_RPC,
        handlers: { readonly pending: () => Effect.Effect<PendingOutput, unknown> },
      ) => {
        definition = registered
        ask = () => Effect.runPromise(handlers.pending())
        return Effect.succeed({
          dispose: Effect.void,
          events: {
            emit: (name: string, data: Notice) => Effect.sync(() => void published.push({ name, data })),
          },
        })
      },
    },
  }
}

/** One activation's answer, and every line the notifier wrote to the server's stderr. */
interface Activation {
  readonly exit: Exit.Exit<void, never>
  readonly lines: readonly string[]
}

/**
 * Every line the plugin wrote to the server's stderr, which is `console.error` and the stream
 * OpenCode records in its own log directory. Collected for the file rather than per case: the
 * form-service probe activation starts is not awaited, so its line can land after a case ends.
 */
const written: string[] = []
let captor: ReturnType<typeof spyOn> | undefined

/** Runs the activation the host runs, and answers what this case wrote and how it exited. */
async function activate(options: PluginOptions, rpc?: Domain): Promise<Activation> {
  const first = written.length
  const exit = await Effect.runPromiseExit(Effect.scoped(plugin.effect(context(options, rpc))))
  return { exit, lines: written.slice(first) }
}

/** One tick of the host's own loop, for an emit the activation forked. */
function settled(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

/**
 * Runs the activation with its scope kept open until `done` answers. The refresh activation
 * forks runs inside that scope, so a scope closed the moment activation returns would abort the
 * discovery it started — and the publish this waits for would never happen (ARCHITECTURE §3.7).
 */
async function activateUntil(
  options: PluginOptions,
  provider: Plugin.Context["provider"],
  done: () => true | undefined,
  seams: HostSeams = {},
  rpc?: Domain,
): Promise<Activation> {
  const first = written.length
  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      Effect.gen(function* () {
        yield* plugin.effect(context(options, rpc, provider, seams))
        yield* Effect.promise(() => waitFor(done, 20_000))
      }),
    ),
  )
  return { exit, lines: written.slice(first) }
}

/** The catalogue the scripted fake advertises, and the ids a publish after the refresh carries. */
const DISCOVERED = [{ id: "deepseek-v4-1-flash-1017", name: "DeepSeek V4.1 Flash", thinking: ["low", "high"] }]

/**
 * A scripted discovery fixture: the fake advertises `DISCOVERED`, with the first one current.
 * `args` is what activation hands the runtime, so discovery runs the fake as its child.
 */
function discoveryFixture(extra: Readonly<Record<string, unknown>> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "vibe-activation-discovery-"))
  const script = join(dir, "script.json")
  writeFileSync(script, JSON.stringify({ models: DISCOVERED, initialModels: [DISCOVERED[0]!.id], ...extra }), "utf8")
  const log = join(dir, "fake.jsonl")
  writeFileSync(log, "", "utf8")
  return { stateDir: dir, args: [AGENT, script, log, dir] }
}

/** The options every case starts from: no runtime resolution and no bridge, so nothing spawns. */
const QUIET = { binary: 42, prestart: false, hostTools: null } as const

// Activation reads `$OPENCODE_CONFIG_DIR`, so a case points it at a file it owns rather than at
// whatever the machine running the suite has there.
const directory = mkdtempSync(join(tmpdir(), "vibe-activation-"))
const settingsFile = join(directory, "vibe-agent.json")
const previous = process.env.OPENCODE_CONFIG_DIR

beforeAll(() => {
  process.env.OPENCODE_CONFIG_DIR = directory
  captor = spyOn(console, "error").mockImplementation((line: string) => void written.push(line))
})

afterAll(() => {
  captor?.mockRestore()
  if (previous === undefined) delete process.env.OPENCODE_CONFIG_DIR
  else process.env.OPENCODE_CONFIG_DIR = previous
  rmSync(directory, { recursive: true, force: true })
})

describe("a host with no rpc group", () => {
  test("it activates, and the one line says what the toasts cost", async () => {
    rmSync(settingsFile, { force: true })
    const { exit, lines } = await activate({ ...QUIET })
    expect(exit._tag).toBe("Success")
    expect(lines).toContain("[vibe-agent] notices.unavailable this host publishes no rpc domain")
  })

  test("a domain that refuses the definition costs the toasts, not the activation", async () => {
    // `register` failing is the same soft failure as a missing group: §2.4 makes a surface this
    // part cannot reach a logged line, and the provider keeps serving every turn.
    const rpc = { register: () => Effect.fail(new Error("the definition was refused")) }
    const { exit, lines } = await activate({ ...QUIET }, rpc)
    expect(exit._tag).toBe("Success")
    expect(lines).toContain("[vibe-agent] notices.unavailable the definition was refused")
  })
})

describe("what activation publishes", () => {
  test("a warning it accepts reaches the surface's event, and its replay", async () => {
    // The settings file's ignored entry is one warning this part raises, and a surface started
    // before it hears the event while one that starts afterwards reads the same notice back.
    writeFileSync(settingsFile, JSON.stringify({ nope: true }), "utf8")
    const rig = domain()
    const { exit, lines } = await activate({ ...QUIET }, rig.domain)
    expect(exit._tag).toBe("Success")
    await settled()

    // The contract is the plugin's own, unchanged: one method, one event.
    expect(rig.definition).toBe(NOTICES_RPC)
    const message = `vibe-agent: ${settingsFile} is partly ignored: unknown key "nope" is ignored`
    // The log line, not the marker: `Notifier` is the place that composes it (§3.11).
    expect(lines.some((line) => line.endsWith(message))).toBe(true)

    // One event, argument for argument: the same notice `Notifier` logged, not a summary of it.
    const published = rig.published.filter((entry) => entry.data.message === message)
    expect(published).toHaveLength(1)
    expect(published[0]?.name).toBe("notice")
    expect(published[0]?.data.level).toBe("warning")
    expect(published[0]?.data.title).toBe(NOTICE_TITLE)
    expect(published[0]?.data.id).toBe(noticeId("warning", message))

    // And the log `pending` answers holds it once, so a late surface is not blind to it.
    const answered = await rig.pending()
    expect(answered.notices.filter((entry) => entry.message === message)).toHaveLength(1)
    expect(answered.notices.map((entry) => entry.id)).toContain(noticeId("warning", message))
  })
})

describe('a config that still says toolMode "vibe"', () => {
  test("it activates, warns once through the notifier, and leaves the file as written", async () => {
    const config = JSON.stringify({ toolMode: "vibe", paidUsageWarning: false })
    writeFileSync(settingsFile, config, "utf8")
    const rig = domain()
    const { exit } = await activate({ ...QUIET, toolMode: "vibe" }, rig.domain)
    expect(exit._tag).toBe("Success")
    await settled()

    const removed = rig.published.filter((entry) => entry.data.message.includes('toolMode "vibe" was removed in 0.6.0'))
    expect(removed.map((entry) => entry.data.level)).toEqual(["warning"])
    expect(readFileSync(settingsFile, "utf8")).toBe(config)
    rmSync(settingsFile, { force: true })
  })
})

describe("the catalogue a cold activation discovers", () => {
  test("the reload republishes the discovered models, never the empty list the activation started on", async () => {
    // With no cache, activation serves nothing and forks the discovery. The provider it serves
    // afterwards is whatever a reload of this transform publishes, so the catalogue has to be this
    // activation's before `reload()`, not after it (§3.7).
    rmSync(settingsFile, { force: true })
    const fixture = discoveryFixture()
    const rig = providerRig()

    try {
      const { exit } = await activateUntil(
        { binary: process.execPath, args: fixture.args, prestart: false, hostTools: null },
        rig.domain,
        () => (rig.published.length >= 2 ? true : undefined),
      )

      expect(exit._tag).toBe("Success")
      // The first run is the activation's own, on the list a cache it does not have would carry.
      expect(rig.published[0]).toEqual([])
      // The second is the refresh's reload: the one the provider serves from then on.
      expect(rig.published.at(-1)).toEqual(DISCOVERED.map((model) => model.id))
    } finally {
      // A fixture this case made is this case's to remove: the run root's janitor
      // (`test/lib/temp-root.ts`) would keep it until the whole run ends.
      rmSync(fixture.stateDir, { recursive: true, force: true })
    }
  })

  test("the settings file's `env` reaches the child it starts", async () => {
    const fixture = discoveryFixture()
    writeFileSync(settingsFile, JSON.stringify({ env: { VIBE_HOME: fixture.stateDir } }), "utf8")
    const rig = providerRig()
    // The fake records whether a name was set, so the host must not carry this one itself.
    const inherited = process.env.VIBE_HOME
    delete process.env.VIBE_HOME

    try {
      await activateUntil(
        { binary: process.execPath, args: fixture.args, prestart: false, hostTools: null },
        rig.domain,
        () => (rig.published.length >= 2 ? true : undefined),
      )
      const child = JSON.parse(readFileSync(join(fixture.stateDir, "child-env.json"), "utf8"))
      expect(child.VIBE_HOME).toBe("set")
    } finally {
      if (inherited !== undefined) process.env.VIBE_HOME = inherited
      rmSync(settingsFile, { force: true })
      rmSync(fixture.stateDir, { recursive: true, force: true })
    }
  })
})

describe("the time limits of the settings file", () => {
  /**
   * Activates against a discovery that hangs past a one-second limit, asserts the failure was
   * logged, and answers the provider rig. The fixture, settings file and provider are made and
   * removed here.
   */
  async function hungDiscovery(seams: HostSeams = {}): Promise<ProviderRig> {
    const fixture = discoveryFixture({ hang: ["session/new"] })
    writeFileSync(settingsFile, JSON.stringify({ timeouts: { discovery: 1 } }), "utf8")
    const rig = providerRig()
    const failed = () =>
      written.some((line) => line.includes("discovery.failed") && line.includes("timeouts.discovery")) || undefined

    try {
      const { exit } = await activateUntil(
        { binary: process.execPath, args: fixture.args, prestart: false, hostTools: null },
        rig.domain,
        failed,
        seams,
      )
      expect(exit._tag).toBe("Success")
      expect(failed()).toBe(true)
      return rig
    } finally {
      rmSync(settingsFile, { force: true })
      rmSync(fixture.stateDir, { recursive: true, force: true })
    }
  }

  test("a discovery past `timeouts.discovery` is reported, and the activation stands", async () => {
    await hungDiscovery()
  })

  test("a refresh past `timeouts.discovery` keeps the models the provider was serving", async () => {
    const cached = catalogueRefresh({
      discovered: {
        models: [{ id: "cached-model", name: "Cached Model", thinking: ["low", "high"] }],
        image: false,
      },
      catalog: [],
      image: false,
      now: 0,
      runtime: { binary: realpathSync(process.execPath) },
    })
    if (cached === undefined) throw new Error("the fixture must establish a catalogue")

    const rig = await hungDiscovery({ catalog: cached.row })
    // The stored list was served at activation, and the failed refresh reloaded nothing.
    expect(rig.published).toEqual([["cached-model"]])
    expect(rig.reloads).toBe(0)
  }, 30_000)

  test("a refused restore below 3.2.5 warns with the original model's name", async () => {
    // Vibe before 3.2.5 writes every model a config request names into the user's own
    // configuration. Discovery restores the model it opened on; a refused restore is the
    // warning that names it.
    const models = [
      { id: "m1", name: "One", thinking: ["low"] },
      { id: "m2", name: "Two", thinking: ["low"] },
    ]
    rmSync(settingsFile, { force: true })
    const fixture = discoveryFixture({
      models,
      initialModels: ["m1"],
      refuseConfig: { configId: "model", value: "m1", after: 1 },
    })
    const rig = providerRig()
    const notices = domain()
    const warned = () => written.some((line) => line.startsWith("[vibe-agent] discovery.restore ")) || undefined
    const served = () => (rig.published.at(-1)?.length === 2 ? true : undefined)

    try {
      const { exit } = await activateUntil(
        { binary: process.execPath, args: fixture.args, prestart: false, hostTools: null },
        rig.domain,
        () => (warned() === true && served() === true ? true : undefined),
        {},
        notices.domain,
      )
      expect(exit._tag).toBe("Success")
      expect(warned()).toBe(true)
      expect(rig.published.at(-1)).toEqual(["m1", "m2"])
      await settled()
      const pending = await notices.pending()
      const notice = pending.notices.find((entry) => entry.message.startsWith("discovery.restore "))
      expect(notice?.level).toBe("warning")
      expect(notice?.message).toContain("could not be returned to m1")
    } finally {
      rmSync(settingsFile, { force: true })
      rmSync(fixture.stateDir, { recursive: true, force: true })
    }
  }, 30_000)

  test("a slow step of discovery and of the spare is logged without `VIBE_AGENT_DEBUG`, and nowhere else", async () => {
    const debug = process.env.VIBE_AGENT_DEBUG
    delete process.env.VIBE_AGENT_DEBUG
    // Past half of the limit, with room under it for a loaded machine to boot a child.
    const fixture = discoveryFixture({ delayMs: { initialize: 5_500 } })
    writeFileSync(settingsFile, JSON.stringify({ timeouts: { discovery: 10, start: 10 } }), "utf8")
    const rig = providerRig()
    const slow = (step: string) =>
      written.find((line) => new RegExp(`step\\.slow \\{"step":"${step}","ms":\\d+,"limit":10000\\}$`).test(line))

    try {
      const { exit, lines } = await activateUntil(
        { binary: process.execPath, args: fixture.args, prestart: true, hostTools: null },
        rig.domain,
        () => (slow("discovery") !== undefined && slow("start") !== undefined) || undefined,
      )
      expect(exit._tag).toBe("Success")
      expect(lines.filter((line) => line.startsWith("[vibe-agent] step.slow "))).toHaveLength(2)
    } finally {
      if (debug !== undefined) process.env.VIBE_AGENT_DEBUG = debug
      rmSync(settingsFile, { force: true })
      rmSync(fixture.stateDir, { recursive: true, force: true })
    }
  }, 30_000)
})

describe("a publish that fails part way", () => {
  test("only the step that failed decides what the next refresh does", async () => {
    // Two steps can fail after a discovery (ARCHITECTURE §3.7): a write that failed leaves a list
    // this activation cannot serve, so the next refresh measures the same change again; a reload
    // that failed after the write keeps the discovered list, so the reload it owes is all that is
    // left to do. Without that, every later trigger answers "no change" while the model stays
    // missing.
    for (const [description, seam, expected] of [
      ["the row's write was refused", { failWriteOnce: true }, { reloads: 1 }],
      ["the reload was refused after the write", { failReloadOnce: true }, { reloads: 2 }],
    ] as const) {
      rmSync(settingsFile, { force: true })
      const fixture = discoveryFixture()
      const notices = domain()
      const commands: CommandEntry[] = []
      const seams: HostSeams = { ...seam, commands }
      const rig = providerRig(seams)
      const first = written.length
      const answers: string[] = []
      try {
        const exit = await Effect.runPromiseExit(
          Effect.scoped(
            Effect.gen(function* () {
              yield* plugin.effect(
                context(
                  { binary: process.execPath, args: fixture.args, prestart: false, hostTools: null },
                  notices.domain,
                  rig.domain,
                  seams,
                ),
              )
              // Activation forked the flight that failed. The two runs after it are the refresh
              // that follows a failed publish and the one after that: the command is the trigger
              // a user has, and it joins whatever flight is running.
              yield* Effect.promise(() =>
                waitFor(
                  () =>
                    written.slice(first).some((line) => line.startsWith("[vibe-agent] catalog.failed "))
                      ? true
                      : undefined,
                  20_000,
                ),
              )
              yield* Effect.promise(settled)
              const entry = commands.find((command) => command.name === REFRESH_COMMAND.name)
              if (entry === undefined) throw new Error("vibe-refresh-models was not registered")
              for (let run = 0; run < 2; run += 1) {
                answers.push(
                  yield* Effect.promise(async () => {
                    const before = (await notices.pending()).notices.length
                    await Effect.runPromise(
                      entry.execute({ sessionID: "session-1", prompt: { text: "" }, delivery: "steer" }),
                    )
                    return (await notices.pending()).notices.slice(before).at(-1)?.message ?? ""
                  }),
                )
              }
            }),
          ),
        )

        expect(exit._tag, description).toBe("Success")
        // What the provider serves afterwards: the discovered list, published by a reload the
        // refresh after the failure made. One reload attempt per publish, so a write that failed
        // was paid for by one and a reload that failed by two.
        expect(rig.published, description).toEqual([[], DISCOVERED.map((model) => model.id)])
        expect(rig.reloads, description).toBe(expected.reloads)
        // The first answer may not be "no change": that run republished what the failure left
        // owed, and the second has nothing left to publish.
        expect(answers, description).toEqual([`models added: ${DISCOVERED[0]!.id}`, "no change"])
      } finally {
        rmSync(fixture.stateDir, { recursive: true, force: true })
      }
    }
  })
})

describe("a plugin option that is refused", () => {
  test("a `prestart` that is neither boolean notifies before it refuses the activation", async () => {
    // The refusal fails activation, and the toast is the only reading of it a user who is not in
    // a session has. §3.11's rule is the one `containment` follows: report, then throw.
    rmSync(settingsFile, { force: true })
    const rig = domain()
    const { exit, lines } = await activate({ ...QUIET, prestart: "yes" }, rig.domain)
    if (!Exit.isFailure(exit)) throw new Error("a refused `prestart` must fail the activation")
    expect(String(Cause.squash(exit.cause))).toBe(`Error: ${PRESTART_REFUSAL}`)
    expect(lines).toContain(`[vibe-agent] ${PRESTART_REFUSAL}`)
    // Before the throw, so the surface has it even though the activation is gone by then.
    await settled()
    expect(rig.published.map((entry) => entry.data.message)).toContain(PRESTART_REFUSAL)
  })
})

describe("the log file this process keeps", () => {
  test("an activation's line is under OpenCode's data directory, stamped with the pid", async () => {
    // §3.11: the host does not record a plugin's stderr, so the line a report is read from is
    // written to `<XDG_DATA_HOME>/opencode/log`, beside the files the host rotates itself. The
    // preload points XDG_DATA_HOME at this run's temp root (`test/lib/temp-root.ts`), so a run
    // never appends to the log directory of the machine it runs on.
    rmSync(settingsFile, { force: true })
    const file = join(logDirectory(), LOG_FILE)
    rmSync(file, { force: true })

    const { exit } = await activate({ ...QUIET })

    expect(exit._tag).toBe("Success")
    const lines = readFileSync(file, "utf8").split("\n").slice(0, -1)
    // One line per reason. This activation resolved no runtime, so the placeholder's line is
    // there, and it is the only one: the file is this run's, and the case started it empty.
    const line = lines.find((entry) => entry.includes(" [vibe-agent] runtime.placeholder "))
    const [stamp, pid, marker] = (line ?? "").split(" ")
    // The instant is exactly what `toISOString` writes, so a line carries a sortable time and
    // not a locale's rendering of one, and the field after it is the process that wrote it.
    const text = stamp ?? ""
    const instant = new Date(text)
    expect(instant.toISOString()).toBe(text)
    expect(pid).toBe(`[${process.pid}]`)
    expect(marker).toBe("[vibe-agent]")
  })
})
