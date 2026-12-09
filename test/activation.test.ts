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

import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { PluginOptions } from "@opencode/plugin"
import type { Plugin } from "@opencode/plugin/effect"
import { Cause, Effect, Exit, Stream } from "effect"
import plugin, { type HostAgent } from "../src/plugin.ts"
import { PRESTART_REFUSAL, utilityMisconfigured } from "../src/config.ts"
import { LOG_FILE, logDirectory } from "../src/log.ts"
import { NOTICE_TITLE, NOTICES_RPC, noticeId, type Notice, type PendingOutput } from "../src/notices.ts"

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
 * A host context with the members activation reads. `rpc` is left undefined unless the case gives
 * one, which is the first case's whole point: activation may not need an `rpc` group.
 */
function context(
  options: PluginOptions,
  rpc?: Domain,
  agents: readonly HostAgent[] | Effect.Effect<{ readonly data: readonly HostAgent[] }, unknown> = [],
): Plugin.Context {
  const rows = new Map<string, unknown>()
  return host<Plugin.Context>({
    options,
    location: { directory: process.cwd() },
    storage: {
      get: (key: string) => Effect.sync(() => rows.get(key)),
      set: (key: string, value: unknown) => Effect.sync(() => void rows.set(key, value)),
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
    provider: { transform: registration, reload: () => Effect.void },
    aisdk: { hook: registration },
    command: { transform: registration },
    // The agent table the utility-agent check reads (ARCHITECTURE §3.3): a case answers what
    // the two settings name, and the default empty table is the silent install. A case may
    // hand the failing effect itself, for the soft reading of a host that cannot answer.
    agent: { list: () => (Array.isArray(agents) ? Effect.succeed({ data: agents }) : agents) },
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
async function activate(
  options: PluginOptions,
  rpc?: Domain,
  agents?: readonly HostAgent[] | Effect.Effect<{ readonly data: readonly HostAgent[] }, unknown>,
): Promise<Activation> {
  const first = written.length
  const exit = await Effect.runPromiseExit(Effect.scoped(plugin.effect(context(options, rpc, agents))))
  return { exit, lines: written.slice(first) }
}

/** One tick of the host's own loop, for an emit the activation forked. */
function settled(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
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

describe("the utility agents whose model names this provider", () => {
  // ARCHITECTURE §3.3: a title or compaction request that reaches the provider is refused
  // by `Sessions.run`, and that refusal is the last reading of a misconfigured install —
  // the first one is here, before any turn runs, naming the same setting.
  test("each of the two settings that names this provider is one warning before the first turn", async () => {
    rmSync(settingsFile, { force: true })
    const rig = domain()
    const agents: readonly HostAgent[] = [
      { id: "title", model: { providerID: "vibe-agent" } },
      { id: "compaction", model: { providerID: "vibe-agent" } },
    ]
    const { exit, lines } = await activate({ ...QUIET }, rig.domain, agents)
    expect(exit._tag).toBe("Success")
    await settled()
    for (const kind of ["title", "compaction"] as const) {
      const message = utilityMisconfigured(kind)
      expect(lines.some((line) => line.endsWith(message))).toBe(true)
      expect(rig.published.filter((entry) => entry.data.message === message)).toHaveLength(1)
    }
    const answered = await rig.pending()
    expect(answered.notices.map((entry) => entry.message)).toContain(utilityMisconfigured("title"))
    expect(answered.notices.map((entry) => entry.message)).toContain(utilityMisconfigured("compaction"))
  })

  test("a model that is absent or another provider's is silent, and no other agent is checked", async () => {
    rmSync(settingsFile, { force: true })
    const agents: readonly HostAgent[] = [
      { id: "title" },
      { id: "compaction", model: { providerID: "mistral" } },
      { id: "build", model: { providerID: "vibe-agent" } },
    ]
    const { exit, lines } = await activate({ ...QUIET }, undefined, agents)
    expect(exit._tag).toBe("Success")
    expect(lines.some((line) => line.includes("`title` agent") || line.includes("`compaction` agent"))).toBe(
      false,
    )
  })

  test("an agent table the host could not answer costs the check, not the activation", async () => {
    // §2.4's softness: the runtime refusal in `Sessions.run` is the safety net that stays,
    // so a host whose agent read fails keeps serving every turn with one line to say so.
    rmSync(settingsFile, { force: true })
    const { exit, lines } = await activate(
      { ...QUIET },
      undefined,
      Effect.fail(new Error("the table is gone")),
    )
    expect(exit._tag).toBe("Success")
    expect(lines.some((line) => line.includes("agents.unreadable") && line.includes("the table is gone"))).toBe(true)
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
