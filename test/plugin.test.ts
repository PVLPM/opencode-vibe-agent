// The plugin surface (ARCHITECTURE §3.3, §3.5, §3.7): the two headers the `model.request`
// hook marks, the retry veto, the session's own directory, the registered model
// info, and the language model's fail-closed ingress.
//
// Nothing here starts Vibe for a request that should not run: every refusal path
// asserts an empty child log, so "refused before the spawn" is what is measured,
// not merely that an error part was emitted.

import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { Model, Provider } from "@opencode/plugin/effect"
import { Effect, Fiber } from "effect"
import {
  AGENT_HEADER,
  DEFAULT_APPROVAL_MODE,
  INBOX_EVENTS,
  KIND_HEADER,
  PROVIDER_ID,
  ROUTE_HEADER,
  SESSION_HEADER,
  VIBE_COMMANDS,
  VIBE_NOT_INSTALLED,
  VIBE_OUTDATED,
  DEFAULT_TOOL_MODE,
  WAKE_CHANNEL,
  commandText,
} from "../src/config.ts"
import {
  applyBranchEvent,
  BRANCH_EVENTS,
  branchEvent,
  catalogEmptyLine,
  catalogPublishLine,
  catalogueFromCache,
  MISSING_MODEL_EVENTS,
  missingModel,
  catalogueRefresh,
  commandRaise,
  contextHook,
  discoveryFailureLine,
  discoveryFailureLog,
  discoveryInput,
  modelInfo,
  modelRequest,
  optionFailure,
  placeholders,
  defaultThinking,
  publishProvider,
  registerCommands,
  sessionDirectory,
  vetRetry,
  warmAfterRefresh,
  wireBridge,
  bridgeUnavailable,
  hostToolsNarrowing,
  type CommandDomain,
  type CommandEntry,
  type CommandNotice,
  type CommandRefresh,
  type CommandSubmission,
  type CommandSubmitter,
  type CatalogueDiff,
  type ModelRequestEvent,
  type ProviderCatalog,
} from "../src/plugin.ts"
import type { CatalogModel } from "../src/catalog.ts"
import type { Runtime } from "../src/runtime/locate.ts"
import { VibeLanguageModel, providerOptions } from "../src/model/language-model.ts"
import { NoticeChannel } from "../src/notices.ts"
import { Notifier } from "../src/notify.ts"
import { register } from "../src/runtime/router.ts"
import { parts, text, userPrompt, harness, waitFor, type Harness } from "./lib/harness.ts"

function event(overrides: Partial<ModelRequestEvent> = {}): ModelRequestEvent {
  return {
    sessionID: "session-1",
    agent: "build",
    kind: "primary",
    headers: {},
    ...overrides,
  }
}

/** Runs one request through the language model and collects what it streamed. */
async function collect(stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> {
  const list: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (;;) {
    const next = await reader.read()
    if (next.done) return list
    list.push(next.value)
  }
}

/**
 * A model routed to one harness: the harness's own directory is the generation id,
 * so a test's runtime is what its headers resolve to and two tests never share one.
 */
function instance(h: Harness, model = "test-model"): VibeLanguageModel {
  register(h.dir, h.sessions)
  return new VibeLanguageModel(model)
}

function headers(h: Harness, overrides: Record<string, string | undefined> = {}): Record<string, string> {
  const base: Record<string, string> = {}
  for (const [key, value] of Object.entries({
    [SESSION_HEADER]: "session-1",
    [KIND_HEADER]: "primary",
    [AGENT_HEADER]: "build",
    [ROUTE_HEADER]: h.dir,
    ...overrides,
  })) {
    if (value !== undefined) base[key] = value
  }
  return base
}

async function refused(h: Harness, header: Record<string, string>, prompt: LanguageModelV3Prompt) {
  const list = await collect((await instance(h).doStream({ prompt, headers: header })).stream)
  // A refused request still ends: one error part and one finish part.
  expect(parts(list, "error").length).toBe(1)
  expect(parts(list, "finish").length).toBe(1)
  return String(parts(list, "error")[0]?.error)
}

describe("the model.request handoff", () => {
  test("the kind, the effective agent and the generation travel as the provider headers", async () => {
    const request = event({ kind: "title", agent: "plan" })
    await Effect.runPromise(modelRequest("generation-1")(request))
    expect(request.headers).toEqual({
      [KIND_HEADER]: "title",
      [AGENT_HEADER]: "plan",
      [ROUTE_HEADER]: "generation-1",
    })
  })

  test("the generation is the activation's id, so a cached model resolves the live runtime", async () => {
    const request = event()
    await Effect.runPromise(modelRequest("5f0c1d7e")(request))
    expect(request.headers[ROUTE_HEADER]).toBe("5f0c1d7e")
  })

  test("no per-request correlation id is written: the session header is core's own", async () => {
    const request = event()
    await Effect.runPromise(modelRequest("generation-1")(request))
    expect(Object.keys(request.headers).sort()).toEqual([AGENT_HEADER, KIND_HEADER, ROUTE_HEADER].sort())
    expect(Object.keys(request.headers)).not.toContain(SESSION_HEADER)
  })
})

describe("the retry veto", () => {
  test("a Vibe turn is never replayed", async () => {
    const event: { decision: { retry: boolean; delay?: number } } = { decision: { retry: true, delay: 250 } }
    await Effect.runPromise(vetRetry()(event))
    expect(event.decision).toEqual({ retry: false })
  })
})

describe("the wake channel hook", () => {
  /** Runs the real `context` hook over a request with two message ids and one without. */
  async function runContextHook(hostBridge: boolean, pending: readonly string[]) {
    const requested: string[][] = []
    const event = { sessionID: "session-1", messages: [{ id: "msg_a" }, {}, { id: "msg_b" }], options: {} }
    await Effect.runPromise(
      contextHook(
        {
          observeContext: () => {},
          requestIds: (_sessionID: string, ids: readonly string[]) => void requested.push([...ids]),
          wakeIdsFor: () => [...pending],
        },
        hostBridge,
      )(event),
    )
    return { event, requested }
  }

  test("with the bridge off it records the request's ids and writes no option", async () => {
    const { event, requested } = await runContextHook(false, ["msg_b"])
    expect(requested).toEqual([["msg_a", "msg_b"]])
    expect(event.options).toEqual({})
  })

  test("with the bridge on it publishes the request's ids with or without notifications", async () => {
    const none = await runContextHook(true, [])
    expect(none.event.options).toEqual({ [WAKE_CHANNEL]: { messages: ["msg_a", "msg_b"] } })
    const pending = await runContextHook(true, ["msg_b"])
    expect(pending.event.options).toEqual({
      [WAKE_CHANNEL]: { notifications: ["msg_b"], messages: ["msg_a", "msg_b"] },
    })
  })
})

describe("the session's directory", () => {
  test("the session's own location directory is the child's cwd", () => {
    expect(sessionDirectory({ location: { directory: "C:/work/project" } }, "session-1")).toBe("C:/work/project")
  })

  test("a session without a usable location is a refusal, never this process's cwd", () => {
    for (const session of [
      undefined,
      {},
      { location: {} },
      { location: { directory: "" } },
      { location: { directory: 42 } },
      { location: null },
    ]) {
      expect(() => sessionDirectory(session, "session-1")).toThrow(/no location directory/)
    }
  })
})

describe("the registered model", () => {
  const catalog = { id: "deepseek-v4-1-flash-1017", name: "DeepSeek V4.1 Flash", thinking: ["off", "high"] }

  test("thinking levels become variants, in Vibe's order", () => {
    const info = modelInfo(catalog) as unknown as {
      variants: Array<{ id: string; settings: Record<string, string> }>
    }
    expect(info.variants.map((variant) => variant.id)).toEqual(["off", "high"])
    expect(info.variants[1]!.settings).toEqual({ thinking: "high" })
  })

  test("the approval mode is a per-model setting, defaulting to ask", () => {
    const info = modelInfo(catalog) as unknown as { settings: Record<string, string> }
    expect(info.settings.mode).toBe(DEFAULT_APPROVAL_MODE)
    expect(DEFAULT_APPROVAL_MODE).toBe("ask")
  })

  test("Default resolves to the strongest level the model advertises", () => {
    // OpenCode sends no variant for `Default`, so the model's own settings are
    // what runs; the last advertised level is the strongest, in Vibe's order.
    for (const [thinking, expected] of [
      [["off", "low", "high", "max"], "max"],
      [["off", "high"], "high"],
      [["low", "medium", "high"], "high"],
      [["low", "high", "max"], "max"],
    ] as const) {
      const info = modelInfo({ ...catalog, thinking: [...thinking] }) as unknown as { settings: Record<string, string> }
      expect(info.settings.thinking).toBe(expected)
    }
  })

  test("a model that advertises no level publishes no default effort", () => {
    const info = modelInfo({ ...catalog, thinking: [] }) as unknown as { settings: Record<string, string> }
    expect(info.settings).toEqual({ mode: DEFAULT_APPROVAL_MODE })
  })

  test("an explicit variant keeps its own level, so a selection is never widened", () => {
    const info = modelInfo({ ...catalog, thinking: ["off", "high"] }) as unknown as {
      variants: Array<{ id: string; settings: Record<string, string> }>
    }
    expect(info.variants.map((variant) => variant.settings.thinking)).toEqual(["off", "high"])
  })

  test("the context limit is the catalogue's, or the provider default when it establishes none", () => {
    const defaults = Model.Info.default(PROVIDER_ID as never, Model.ID.make("deepseek-v4-1-flash-1017"))
    const known = modelInfo({ ...catalog, context: 1_048_576 }) as unknown as { limit: { context: number; output: number } }
    expect(known.limit.context).toBe(1_048_576)
    // Vibe publishes no output cap and generation is its own: a zero here would
    // read as "no output at all", so OpenCode's default stands.
    expect(known.limit.output).toBe(defaults.limit.output)

    const unknown = modelInfo(catalog) as unknown as { limit: { context: number } }
    // `usage_update.size` is Vibe's compaction budget, so it is never a window.
    expect(unknown.limit.context).toBe(defaults.limit.context)
  })

  test("the output cap is the one OpenCode's own catalogue states, and the default otherwise", () => {
    // Vibe publishes no output cap (§3.7). The figure models.dev states for the same model
    // is the only one there is, so it is published where it exists, and a model it states
    // none for keeps OpenCode's own 32000 rather than a zero reading "no output at all".
    const defaults = Model.Info.default(Provider.ID.make(PROVIDER_ID), Model.ID.make("deepseek-v4-1-flash-1017"))
    expect(modelInfo(catalog, false, 128_000).limit.output).toBe(128_000)
    expect(modelInfo(catalog).limit.output).toBe(defaults.limit.output)
    expect(defaults.limit.output).toBe(32_000)
  })

  test("the model takes text and runs its own tools", () => {
    const info = modelInfo(catalog) as unknown as {
      name: string
      capabilities: { tools: boolean; input: string[]; output: string[] }
    }
    expect(info.name).toBe("DeepSeek V4.1 Flash")
    expect(info.capabilities.tools).toBe(true)
    expect(info.capabilities.input).toEqual(["text"])
    expect(info.capabilities.output).toEqual(["text"])
  })

  test("image input is advertised only when the runtime advertises it", () => {
    // The runtime's own `initialize` answer decides this; nothing is assumed. A
    // model advertised as text-only would otherwise be handed image parts that the
    // provider then has nowhere to put (ARCHITECTURE §3.2).
    const withImage = modelInfo(catalog, true) as unknown as { capabilities: { input: string[] } }
    expect(withImage.capabilities.input).toEqual(["text", "image"])
    const without = modelInfo(catalog, false) as unknown as { capabilities: { input: string[] } }
    expect(without.capabilities.input).toEqual(["text"])
  })

  test("a model the catalogue says is text-only is not advertised as taking images", () => {
    // The runtime's answer covers every model it serves at once; the catalogue is the
    // only per-model source. `zai-glm-5-3` reports `capabilities.vision: false` while
    // its runtime advertises image input, so trusting the runtime alone would promise
    // a picture to a model that cannot read one.
    const textOnly = modelInfo({ ...catalog, vision: false }, true) as unknown as {
      capabilities: { input: string[] }
    }
    expect(textOnly.capabilities.input).toEqual(["text"])
  })

  test("a catalogue silent about the model leaves the runtime's answer standing", () => {
    // No invented restriction: an absent per-model fact is not a "no".
    const silent = modelInfo({ ...catalog, vision: undefined }, true) as unknown as {
      capabilities: { input: string[] }
    }
    expect(silent.capabilities.input).toEqual(["text", "image"])
    // And the runtime's own refusal still wins over anything the catalogue says.
    const refused = modelInfo({ ...catalog, vision: true }, false) as unknown as {
      capabilities: { input: string[] }
    }
    expect(refused.capabilities.input).toEqual(["text"])
  })
})

describe("the published provider", () => {
  const catalog: CatalogModel[] = [
    { id: "mistral-large-4-0", name: "Mistral Large 4", thinking: [] },
    { id: "voxtral-small-latest", name: "Voxtral Small", thinking: [] },
  ]

  /** An editor that answers one provider record and records what the transform adds. */
  function fakeEditor(models: Map<string, { limit: { output: number } }> | undefined) {
    const added: Array<readonly Model.Info[]> = []
    const editor: ProviderCatalog = {
      get: (providerID) => (providerID === "mistral" && models !== undefined ? { models } : undefined),
      add: (input) => {
        added.push(input.models)
      },
    }
    return { added, editor }
  }

  const aliases = {
    aliases: (modelID: string) => (modelID === "mistral-large-4-0" ? ["mistral-large-4"] : []),
  }

  /** One publish, answering the warnings it raised so a test can read them. */
  function publish(
    editor: ProviderCatalog,
    thinking: { thinking?: string | null; thinkingByModel?: Record<string, string | null> } = {},
  ): string[] {
    const warnings: string[] = []
    publishProvider(editor, { catalog, image: false, aliases, thinking, warn: (m) => warnings.push(m) })
    return warnings
  }

  test("the transform reads OpenCode's own mistral record for the cap", () => {
    // The models.dev plugin is activated before this one, so the record is already there
    // and the transform is the one place it can be read without persisting it (§3.7).
    const { editor, added } = fakeEditor(new Map([["mistral-large-4", { limit: { output: 262_144 } }]]))
    expect(publish(editor)).toEqual([])
    expect(added.length).toBe(1)
    expect(added[0]!.map((model) => model.id)).toEqual([
      Model.ID.make("mistral-large-4-0"),
      Model.ID.make("voxtral-small-latest"),
    ])
    // The flagship is published by models.dev under Vibe's alias for it.
    expect(added[0]![0]!.limit.output).toBe(262_144)
  })

  test("a host with no mistral provider publishes the host's own default", () => {
    const { editor, added } = fakeEditor(undefined)
    publish(editor)
    const defaults = Model.Info.default(Provider.ID.make(PROVIDER_ID), Model.ID.make("mistral-large-4-0"))
    expect(added[0]![0]!.limit.output).toBe(defaults.limit.output)
  })

  test("the transform publishes no cost of its own", () => {
    // What a turn spends is Vibe's own meter (§3.6): a rate published here would price a
    // turn from one internal call, so the host's empty list stands whatever the catalogue says.
    const { editor, added } = fakeEditor(new Map())
    publish(editor)
    expect(added[0]![0]!.cost).toEqual([])
  })

  describe("what Default selects", () => {
    const levels: CatalogModel[] = [{ id: "test-model", name: "Test", thinking: ["low", "high"] }]

    /** The level OpenCode's `Default` resolves to for this model. */
    function publishedLevel(
      settings: Parameters<typeof defaultThinking>[1],
      model = levels[0]!,
    ): string | undefined {
      const level = defaultThinking([model], settings, () => {})(model.id)
      return modelInfo(model, false, undefined, level).settings?.thinking
    }

    test("the strongest advertised level, with no setting at all", () => {
      expect(publishedLevel({})).toBe("high")
    })

    test("the file's own level, when the model advertises it", () => {
      expect(publishedLevel({ thinking: "low" })).toBe("low")
    })

    test("a per-model entry outranks the global one", () => {
      expect(publishedLevel({ thinking: "high", thinkingByModel: { "test-model": "low" } })).toBe("low")
    })

    test("`null` publishes no level, so Vibe's own stands", () => {
      // Nothing is written then: the level never reaches `input.thinking`, and the session
      // applies only the model and the mode (§3.2).
      expect(publishedLevel({ thinking: null })).toBeUndefined()
      expect(publishedLevel({ thinking: "low", thinkingByModel: { "test-model": null } })).toBeUndefined()
    })

    test("a level the model does not advertise is never published", () => {
      const warnings: string[] = []
      const level = defaultThinking(levels, { thinking: "max" }, (message) => warnings.push(message))("test-model")
      // Nothing is published for it, so the model falls back to its own strongest level.
      expect(level).toBeUndefined()
      expect(modelInfo(levels[0]!, false, undefined, level).settings?.thinking).toBe("high")
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toStartWith("thinking.unsupported")
    })

    test("a per-model entry naming a model the catalogue lacks is reported and ignored", () => {
      const warnings: string[] = []
      const resolve = defaultThinking(levels, { thinking: "low", thinkingByModel: { gone: "high" } }, (m) =>
        warnings.push(m),
      )
      expect(resolve("test-model")).toBe("low")
      expect(warnings).toEqual([
        'thinking.unknown-model the setting names "gone", which this catalogue does not hold, so it is ignored',
      ])
      // The id itself resolves to nothing rather than to the unknown entry's level.
      expect(resolve("gone")).toBeUndefined()
    })

    test("an explicit variant keeps its own level while Default carries the file's", () => {
      // `settings` is what `Default` resolves to; a selected variant is merged over it, so
      // the model's own variants must keep the levels Vibe advertises for them.
      const level = defaultThinking(levels, { thinking: "low" }, () => {})("test-model")
      const info = modelInfo(levels[0]!, false, undefined, level)
      expect(info.variants.map((variant) => variant.id)).toEqual([Model.VariantID.make("low"), Model.VariantID.make("high")])
    })
  })
})

describe("the model options", () => {
  test("only non-empty strings are read, and only the known keys", () => {
    expect(providerOptions({ thinking: "high", mode: "auto-approve" })).toEqual({
      thinking: "high",
      mode: "auto-approve",
    })
    expect(providerOptions({ thinking: "", mode: 3 })).toEqual({})
    expect(providerOptions(undefined)).toEqual({})
    expect(providerOptions({ unrelated: "x" })).toEqual({})
  })

  test("the wake channel carries the request's message ids beside its notifications", () => {
    // A channel entry without notifications yields no wakes, as an absent one does.
    expect(providerOptions({ [WAKE_CHANNEL]: { messages: ["msg_a", "msg_b"] } })).toEqual({
      messages: ["msg_a", "msg_b"],
    })
    expect(providerOptions({ [WAKE_CHANNEL]: { notifications: [] } })).toEqual({})
    expect(providerOptions({ [WAKE_CHANNEL]: { notifications: ["msg_b"], messages: ["msg_a", "msg_b"] } })).toEqual({
      wakes: ["msg_b"],
      messages: ["msg_a", "msg_b"],
    })
    expect(providerOptions({ [WAKE_CHANNEL]: { notifications: ["msg_b", "", 3], messages: ["", "msg_a"] } })).toEqual({
      wakes: ["msg_b"],
      messages: ["msg_a"],
    })
  })
})

describe("the language model's ingress", () => {
  const prompt = userPrompt("hello")

  test("a non-streaming request names the OpenCode setting to change", async () => {
    const h = harness({ turns: [[{ text: "never" }]] })
    const error = await instance(h)
      .doGenerate({ prompt })
      .then(
        () => undefined,
        (cause: unknown) => cause,
      )
    expect(String(error)).toContain("streams only")
    expect(String(error)).toContain("agents.title.model")
    // Compaction is answered in the plugin's own hook, so there is no setting to point at it.
    expect(String(error)).not.toContain("agents.compaction.model")
    expect(h.log()).toEqual([])
    await h.dispose()
  })

  test("a request without its own headers is refused before any child", async () => {
    const h = harness({ turns: [[{ text: "never" }]] })
    const cases: Array<[Record<string, string>, string]> = [
      [headers(h, { [SESSION_HEADER]: undefined }), "no OpenCode session id"],
      [headers(h, { [KIND_HEADER]: undefined }), "no valid request kind"],
      [headers(h, { [KIND_HEADER]: "nonsense" }), "no valid request kind"],
      [headers(h, { [AGENT_HEADER]: undefined }), "no agent binding"],
    ]
    for (const [header, expected] of cases) {
      expect(await refused(h, header, prompt)).toContain(expected)
    }
    expect(h.log()).toEqual([])
    await h.dispose()
  })

  test("a non-primary kind is refused with the setting to change", async () => {
    for (const [kind, setting] of [
      ["title", "agents.title.model"],
      ["compaction", "agents.compaction.model"],
      ["generate", "the model of the caller"],
    ] as const) {
      const h = harness({ turns: [[{ text: "never" }]] })
      const list = await collect((await instance(h).doStream({ prompt, headers: headers(h, { [KIND_HEADER]: kind }) })).stream)
      const message = String(parts(list, "error")[0]?.error)
      expect(message).toContain(setting)
      expect(h.log()).toEqual([])
      await h.dispose()
    }
  })

  test("a served request runs on the selected model, thinking level and mode", async () => {
    const h = harness({
      turns: [[{ text: "hi there" }]],
      models: [{ id: "test-model", name: "Test Model", thinking: ["low", "high"] }],
    })
    const list = await collect(
      (
        await instance(h).doStream({
          prompt,
          headers: headers(h),
          providerOptions: { [PROVIDER_ID]: { thinking: "high", mode: "smart-approve" } },
        })
      ).stream,
    )
    expect(text(list)).toBe("hi there")
    expect(parts(list, "stream-start").length).toBe(1)
    const config = h.entries("config").map((entry) => [String(entry.configId), String(entry.value)])
    expect(config).toContainEqual(["thinking", "high"])
    expect(config).toContainEqual(["mode", "smart-approve"])
    await h.dispose()
  })

  test("the provider's own mode option reaches the session", async () => {
    // `accept-edits` is already the fake's effective mode when the session opens,
    // so the only request that needs no write is the one that agrees with it: the
    // rule is "write when the effective value differs", not "write every time".
    for (const mode of ["ask", "accept-edits", "smart-approve", "auto-approve"] as const) {
      const h = harness({
        turns: [[{ text: "ok" }]],
        models: [{ id: "test-model", name: "Test Model", thinking: ["low", "high"] }],
      })
      await collect(
        (
          await instance(h).doStream({
            prompt,
            headers: headers(h),
            providerOptions: { [PROVIDER_ID]: { mode } },
          })
        ).stream,
      )
      const written = h
        .entries("config")
        .filter((entry) => entry.configId === "mode")
        .map((entry) => String(entry.value))
      expect(written).toEqual(mode === "accept-edits" ? [] : [mode])
      await h.dispose()
    }
  })
})

describe("a failed discovery reports itself", () => {
  test("a stopped discovery says nothing, so a teardown never reads as a failure", () => {
    const stopped = new Error("vibe-agent: discovery was stopped")
    expect(discoveryFailureLine(stopped, true)).toBeUndefined()
  })

  test("a real failure carries its cleanup cause on one line", () => {
    const error = Object.assign(new Error("vibe-agent: discovery was stopped"), {
      cause: new Error("EBUSY: resource busy or locked"),
    })
    const line = discoveryFailureLine(error, false)
    expect(line).toContain("discovery.failed")
    expect(line).toContain("EBUSY")
  })

  test("a value that is not an error is still reported", () => {
    expect(discoveryFailureLine("the child refused", false)).toContain("the child refused")
  })

  test("an error shape the specific line cannot read still yields one line via the fallback", () => {
    // A `cause` that throws while it is read is not a shape `discoveryFailureLine`
    // names: without the fallback the error would reach the silent catch around the
    // refresh and leave no trace at all.
    const error = {
      toString: () => "the child refused its scratch directory",
      get cause(): never {
        throw new Error("cause getter throws")
      },
    }
    expect(discoveryFailureLog(error, false)).toBe(
      "discovery.failed the child refused its scratch directory",
    )
  })

  test("the fallback is bounded and sanitised, never the raw value", () => {
    // `String()` cannot convert a null-prototype object, so the specific line throws
    // and the fallback's own `sanitize` decides what is printable.
    const line = discoveryFailureLog(Object.create(null), false)
    expect(line).toBe("discovery.failed unprintable value")
  })

  test("the log line is the specific line when one is named", () => {
    const error = Object.assign(new Error("vibe-agent: the discovery child could not be closed"), {
      cause: new Error("EBUSY: resource busy or locked"),
    })
    expect(discoveryFailureLog(error, false)).toBe(discoveryFailureLine(error, false))
  })

  test("a stopped discovery logs nothing through the fallback either", () => {
    expect(discoveryFailureLog(Object.create(null), true)).toBeUndefined()
  })

  test.each(["", "   ", "\t\n"])("a reason of %p is unreadable, so the line still says the failure", (message) => {
    // `new Error("")` used to produce `discovery.failed ` with nothing after it: a line
    // that names no reason is as invisible as no line at all.
    expect(discoveryFailureLog(new Error(message), false)).toBe("discovery.failed no reason reported")
  })

  test("path preservation keeps a denied Windows path but redacts URL credentials and slash tokens", () => {
    const bare = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH"
    const blob = "C:\\Users\\dagobert-ai\\.vibe\\logs\\session\\plugins\\tmp\\blob-7e11bbf5825c117f-4e43075fc79576dc"
    const line = discoveryFailureLog(
      new Error(
        `denied ${blob}; upstream https://api.mistral.ai/v1/models?api_key=sk-abc123def456 ` +
          `https://user:SuperSecretPassw0rd@host/x x /${bare} y`,
      ),
      false,
    )
    expect(line).toContain(blob)
    expect(line).toContain("api_key=[redacted]")
    expect(line).toContain("https://user:[redacted]@host/x")
    expect(line).toContain("x [redacted] y")
    expect(line).not.toContain("sk-abc123def456")
    expect(line).not.toContain("SuperSecretPassw0rd")
    expect(line).not.toContain(bare)
  })

  test("the discovery line re-reads the raw child diagnostic kept beside a wrapped error", async () => {
    const blob = "C:\\Users\\dagobert-ai\\.vibe\\logs\\session\\plugins\\tmp\\blob-7e11bbf5825c117f-4e43075fc79576dc"
    const h = harness({ turns: [[{ failPrompt: `denied ${blob}`, failCode: -32603 }]] })
    try {
      const result = await h.settle({ prompt: userPrompt("go") })
      const line = discoveryFailureLine(result.error, false)
      expect(line).toContain(blob)
    } finally {
      await h.dispose()
    }
  }, 30_000)
})

describe("a refresh reports what it published", () => {
  test("a discovery that returns no model says so, in the one line that names the condition", () => {
    // Activation cannot know this: at activation the only condition is "no cache yet",
    // which is the ordinary first start. The refresh is where an empty catalogue is known.
    expect(catalogEmptyLine()).toBe(
      "catalog.empty discovery returned no models; the provider keeps the model list it had",
    )
  })

  test("a catalogue that could not be published carries its reason", () => {
    expect(catalogPublishLine(new Error("the storage rejected the write"))).toBe(
      "catalog.failed the storage rejected the write",
    )
  })

  test("the publish line is bounded and sanitised like every other note", () => {
    const line = catalogPublishLine("the storage rejected the write ".repeat(40))
    expect(line.length).toBe("catalog.failed ".length + 401)
    expect(line.endsWith("…")).toBe(true)
    expect(catalogPublishLine(Object.create(null))).toBe("catalog.failed unprintable value")
  })
})

describe("a plugin option that cannot be a runtime", () => {
  test("a `binary` that is not a string is reported, not skipped", () => {
    // Falling through to VIBE_ACP_PATH and PATH here runs a runtime the user did not point
    // at, and the activation looks like a working setup (docs/CONFIGURATION.md).
    const failure = optionFailure({ binary: 42 })
    expect(failure?.reason).toBe("missing")
    expect(failure?.error).toContain("`binary`")
    expect(failure?.error).toContain("absolute path")
  })

  test("an `args` that is not a list of strings is reported the same way", () => {
    for (const args of ["--verbose", ["ok", 7], { 0: "--verbose" }]) {
      const failure = optionFailure({ args })
      expect(failure?.reason).toBe("missing")
      expect(failure?.error).toContain("`args`")
    }
  })

  test("what is absent or well-typed decides nothing", () => {
    for (const options of [
      {},
      { binary: undefined, args: undefined },
      { binary: null, args: null },
      { args: [] },
      { binary: "C:/tools/vibe-acp.exe", args: ["--verbose"] },
    ]) {
      expect(optionFailure(options)).toBeUndefined()
    }
  })

  test("an empty `binary` cannot name a runtime either", () => {
    // The value is present and cannot be a path. Reported through the same failure, because
    // falling through to PATH here runs an install the operator did not point at.
    expect(optionFailure({ binary: "" })?.error).toContain("`binary`")
  })

  test("the failure registers the placeholder model, so activation still succeeds", () => {
    // The existing soft-failure path (§2.4, D8): one placeholder model, whose answer is the
    // command that fixes it and no child. A broken option is not a failed activation.
    const failure = optionFailure({ binary: 42 })
    if (failure === undefined) throw new Error("a wrong-typed binary must be a failure")
    expect(placeholders(failure)[0]?.id).toBe(VIBE_NOT_INSTALLED)
  })
})

describe("a catalogue refresh", () => {
  const models: CatalogModel[] = [{ id: "test-model", name: "Test Model", thinking: ["low", "high"] }]
  const NOW = 1_700_000_000_000
  const RUNTIME: Runtime = { binary: "C:/tools/vibe-acp.exe", version: "3.2.0" }

  test("an unchanged discovery renews the cache row and republishes nothing", () => {
    // The row is what the next six hours are served from. A refresh that found the same
    // catalogue still has to move `fetched`, or every activation past the TTL rediscovers
    // the runtime it already knows (§3.7).
    const next = catalogueRefresh({ discovered: { models, image: false }, catalog: models, image: false, now: NOW, runtime: RUNTIME })
    expect(next?.changed).toBe(false)
    expect(next?.row.fetched).toBe(NOW)
    expect(next?.row.models).toEqual(models)
    expect(next?.row.image).toBe(false)
  })

  test("a different discovery is a change, and its row replaces the served one", () => {
    const discovered = { models: [{ ...models[0]!, thinking: ["low", "high", "max"] }], image: true }
    const next = catalogueRefresh({ discovered, catalog: models, image: false, now: NOW, runtime: RUNTIME })
    expect(next?.changed).toBe(true)
    expect(next?.row.models).toEqual(discovered.models)
    expect(next?.row.image).toBe(true)
    expect(next?.row.fetched).toBe(NOW)
  })

  test("what a prompt may carry is part of what changed", () => {
    const next = catalogueRefresh({ discovered: { models, image: true }, catalog: models, image: false, now: NOW, runtime: RUNTIME })
    expect(next?.changed).toBe(true)
  })

  test("a runtime that advertised no model writes nothing at all", () => {
    // A refresh that established no catalogue is a failed one: a row of zero models would
    // be served for six hours, and the provider it republishes would have no model.
    expect(catalogueRefresh({ discovered: { models: [], image: false }, catalog: models, image: false, now: NOW, runtime: RUNTIME })).toBeUndefined()
  })
})

describe("the catalogue cache", () => {
  const models: CatalogModel[] = [{ id: "test-model", name: "Test Model", thinking: ["low", "high"] }]
  const RUNTIME: Runtime = { binary: "C:/tools/vibe-acp.exe", version: "3.2.0" }

  /** The row this activation would write for `runtime`, built the way the refresh builds it. */
  function rowFor(runtime: Runtime) {
    const next = catalogueRefresh({
      discovered: { models, image: false },
      catalog: [],
      image: false,
      now: 1_700_000_000_000,
      runtime,
    })
    if (next === undefined) throw new Error("the fixture must establish a catalogue")
    return next.row
  }

  test("the row this runtime wrote is served", () => {
    const served = catalogueFromCache(rowFor(RUNTIME), RUNTIME)
    expect(served?.models).toEqual(models)
    expect(served?.fetched).toBe(1_700_000_000_000)
  })

  test("a row written under a withdrawn shape is not served", () => {
    // 6 published a rate on every entry and 7 an output cap; both were withdrawn before
    // release, so neither shape is one this build can vouch for — nor is 5, which this build
    // is not either. Each is re-discovered rather than served, so a row a withdrawn build
    // wrote cannot keep publishing its shape for six hours (§3.7).
    const row = rowFor(RUNTIME)
    expect(catalogueFromCache({ ...row, v: 7 }, RUNTIME)).toBeUndefined()
    expect(catalogueFromCache({ ...row, v: 6 }, RUNTIME)).toBeUndefined()
    expect(catalogueFromCache({ ...row, v: 5 }, RUNTIME)).toBeUndefined()
    expect(catalogueFromCache(row, RUNTIME)).toBeDefined()
  })

  test("a row from another binary is not served", () => {
    // A user who points `binary` at a second install gets that install's catalogue, not the
    // one an earlier runtime discovered: its models and effort levels are its own (§3.7).
    const other = { ...rowFor(RUNTIME), binary: "C:/elsewhere/vibe-acp.exe" }
    expect(catalogueFromCache(other, RUNTIME)).toBeUndefined()
  })

  test("a row from another version is not served", () => {
    // An upgrade is a different catalogue, and it is not trusted on the strength of a path
    // that did not change.
    const older = { ...rowFor(RUNTIME), version: "3.1.0" }
    expect(catalogueFromCache(older, RUNTIME)).toBeUndefined()
    const newer = { ...rowFor(RUNTIME), version: "3.3.0" }
    expect(catalogueFromCache(newer, RUNTIME)).toBeUndefined()
  })

  test("a runtime whose banner does not parse keeps its row", () => {
    // §3.7 accepts an unparsed version. There is no upgrade to see, so the row is served —
    // and a row that recorded a version stops being served once the banner stops parsing.
    const unparsed: Runtime = { binary: RUNTIME.binary }
    expect(catalogueFromCache(rowFor(unparsed), unparsed)).toBeDefined()
    expect(catalogueFromCache(rowFor(RUNTIME), unparsed)).toBeUndefined()
  })
})

describe("the containment choice reaches discovery", () => {
  // A VIBE_HOME that has no catalogue: `readLimits` then reads nothing from the user's
  // real home, so the assertions below describe the arguments and nothing else
  // (AGENTS.md: the suite needs no Vibe install and no network).
  const env = { PATH: "C:\\bin", VIBE_HOME: "C:\\nonexistent-vibe-home-for-this-test" }

  test("the refresh hands discovery the operator's mode", () => {
    const signal = new AbortController().signal
    const chosen = discoveryInput({
      binary: "C:\\vibe\\vibe-acp.exe",
      args: ["--flag"],
      containment: "taskkill",
      env,
      signal,
    })
    expect(chosen.containment).toBe("taskkill")
    expect(chosen.binary).toBe("C:\\vibe\\vibe-acp.exe")
    expect(chosen.args).toEqual(["--flag"])
    expect(chosen.signal).toBe(signal)
  })

  test("the Job Object mode travels as itself rather than as an absent option", () => {
    const chosen = discoveryInput({
      binary: "C:\\vibe\\vibe-acp.exe",
      args: ["--flag"],
      containment: "job",
      env,
      signal: new AbortController().signal,
    })
    // `spawn` behaves the same for absent and "job", so this asserts what the helper
    // hands on, not a difference the child can observe: the option's own value must
    // not turn into the absence of the key, because `discoveryInput` is the one place
    // the choice is written down for a test to read.
    expect(chosen.containment).toBe("job")
  })

  test("the refresh passes the mode it resolved, rather than naming one at the call", () => {
    // `discoveryInput` obeying its argument is only half the rule; the other half is the call
    // site, and a refresh that hard-coded `"job"` there would still pass every case above and
    // still spawn a contained child for an operator who chose `taskkill`. The call sits inside
    // an activation effect that needs a runtime and a host context to run, so what is read here
    // is the call itself: the argument list, normalized, and nothing about how it is formatted.
    const source = readFileSync(new URL("../src/plugin.ts", import.meta.url), "utf8")
    const call = /discover\(\s*discoveryInput\(\{([^}]*)\}/.exec(source)
    expect(call).not.toBeNull()
    const passed = (call?.[1] ?? "").split(",").map((part) => part.trim()).filter((part) => part.length > 0)
    expect(passed).toEqual(["binary: runtime.binary", "args", "containment", "env", "signal: discovery.signal"])
  })
})

describe("the spare waits for the refresh", () => {
  test("a refresh that finished warms one child", async () => {
    let warmed = 0
    await Effect.runPromise(warmAfterRefresh(Effect.void, () => (warmed += 1)))
    expect(warmed).toBe(1)
  })

  test("a refresh cut short by teardown warms nothing", async () => {
    // The scope closes in reverse order, so the fork's interrupt runs while the discovery
    // child is still being torn down. A finalizer would spawn a spare at that moment, beside
    // the very child it must not overlap.
    let started = 0
    let warmed = 0
    const refresh = Effect.sync(() => (started += 1)).pipe(Effect.andThen(Effect.never))
    const fiber = Effect.runFork(warmAfterRefresh(refresh, () => (warmed += 1)))
    // The interruption lands inside the refresh, not before it began.
    await waitFor(() => (started > 0 ? true : undefined))
    await Effect.runPromise(Fiber.interrupt(fiber))
    expect(warmed).toBe(0)
  })
})

/** A command domain that records the definitions the plugin adds, the way OpenCode's editor takes them. */
function recordingCommands(): { readonly domain: CommandDomain; readonly added: CommandEntry[] } {
  const added: CommandEntry[] = []
  return {
    added,
    domain: {
      transform: (callback) =>
        Effect.sync(() => {
          callback({ add: (entry) => added.push(entry) })
          return { dispose: Effect.void }
        }),
    },
  }
}

/** A session prompt that records what a command submitted. */
function recordingPrompt(): { readonly submitter: CommandSubmitter; readonly submitted: CommandSubmission[] } {
  const submitted: CommandSubmission[] = []
  return {
    submitted,
    submitter: {
      prompt: (input) =>
        Effect.sync(() => {
          submitted.push(input)
        }),
    },
  }
}

describe("the Vibe commands", () => {
  test.each([
    ["compact", "", "/compact"],
    ["compact", "  keep the API notes ", "/compact keep the API notes"],
    ["help", "   ", "/help"],
    ["log", "\t", "/log"],
    ["mcp", "login flow", "/mcp login flow"],
  ])("commandText(%p, %p) is %p", (name, args, text) => {
    expect(commandText(name, args)).toBe(text)
  })

  test("the four commands OpenCode lacks, in Vibe's own order", () => {
    expect(VIBE_COMMANDS.map((command) => command.name)).toEqual(["usage", "mcp", "reload", "log"])
    // A description is what the command picker shows, so none may be blank.
    expect(VIBE_COMMANDS.every((command) => command.description.length > 0)).toBe(true)
  })

  test("registerCommands adds one entry per command, as the picker lists them", async () => {
    const { domain, added } = recordingCommands()
    await Effect.runPromise(Effect.scoped(registerCommands(domain, { prompt: () => Effect.void })))
    expect(added.map((entry) => entry.name)).toEqual(VIBE_COMMANDS.map((command) => `vibe-${command.name}`))
    expect(added.map((entry) => entry.description)).toEqual(VIBE_COMMANDS.map((command) => command.description))
  })

  test("a command submits `/<name> <args>` into the invoking session, with the delivery unchanged", async () => {
    // The user's own steer or queue choice is what reaches Vibe: a steered command cancels
    // the running turn, a queued one waits its turn.
    const { domain, added } = recordingCommands()
    const { submitter, submitted } = recordingPrompt()
    await Effect.runPromise(Effect.scoped(registerCommands(domain, submitter)))
    const mcp = added.find((entry) => entry.name === "vibe-mcp")
    if (mcp === undefined) throw new Error("vibe-mcp was not registered")
    await Effect.runPromise(
      mcp.execute({ sessionID: "session-1", prompt: { text: "  login flow " }, delivery: "steer" }),
    )
    expect(submitted).toEqual([{ sessionID: "session-1", text: "/mcp login flow", delivery: "steer" }])
  })
})

describe("the catalogue command", () => {
  /** A refresh the plugin would hand the command, and what the command raised with it. */
  interface RecordedRefresh {
    readonly refresh: CommandRefresh
    readonly raised: CommandNotice[]
  }

  function recordingRefresh(diff: CatalogueDiff): RecordedRefresh {
    const raised: CommandNotice[] = []
    return { raised, refresh: { run: async () => diff, raise: (notice) => raised.push(notice) } }
  }

  test("it refreshes without submitting a prompt, and answers with the ids that moved", async () => {
    // The model a session is on is exactly the one that can be missing, so a command that
    // submitted anything would fail the same way the request did. The answer is the diff.
    const { domain, added } = recordingCommands()
    const { submitter, submitted } = recordingPrompt()
    const { refresh, raised } = recordingRefresh({ added: ["deepseek-v4-1-flash-1017"], removed: ["zai-glm-5-3-flash"] })
    await Effect.runPromise(Effect.scoped(registerCommands(domain, submitter, refresh)))
    const entry = added.find((command) => command.name === "vibe-refresh-models")
    if (entry === undefined) throw new Error("vibe-refresh-models was not registered")
    await Effect.runPromise(entry.execute({ sessionID: "session-1", prompt: { text: "   " }, delivery: "steer" }))
    expect(submitted).toEqual([])
    expect(raised).toEqual([
      { level: "warning", message: "models added: deepseek-v4-1-flash-1017; models removed: zai-glm-5-3-flash" },
    ])
  })

  test("a refresh that found nothing new says so, and one that failed reports the failure", async () => {
    // Table-driven, because both answers come from the same line: "no change" is what a
    // user reads when the list is current, and the failure is the sentence the refresh
    // already raised — the same one, said again as the command's own answer.
    for (const [description, diff, expected] of [
      ["nothing moved", { added: [], removed: [] }, { level: "warning", message: "no change" }],
      [
        "discovery failed",
        { added: [], removed: [], failure: "discovery.failed stopped" },
        { level: "error", message: "discovery.failed stopped" },
      ],
    ] as const) {
      const { domain, added } = recordingCommands()
      const { refresh, raised } = recordingRefresh(diff)
      await Effect.runPromise(Effect.scoped(registerCommands(domain, { prompt: () => Effect.void }, refresh)))
      const entry = added.find((command) => command.name === "vibe-refresh-models")
      if (entry === undefined) throw new Error("vibe-refresh-models was not registered")
      await Effect.runPromise(entry.execute({ sessionID: "session-1", prompt: { text: "" }, delivery: "steer" }))
      expect(raised, description).toEqual([expected])
    }
  })

  test("every run answers, and a failure the refresh logged stays one line", async () => {
    // The answer is about the run that just happened (§3.7), so it is not the repeat §3.11
    // drops: a user who runs the command twice with nothing changed reads two answers. It is
    // shown rather than written, because every outcome it reports is either a failure the
    // refresh already logged or a fact about the catalogue (§3.11).
    const lines: string[] = []
    const published: string[] = []
    const channel = new NoticeChannel()
    channel.attach((entry) => published.push(entry.message))
    const notifier = new Notifier({ write: (line) => lines.push(line), sink: (entry) => channel.accept(entry) })
    let diff: CatalogueDiff = { added: [], removed: [] }
    const { domain, added } = recordingCommands()
    await Effect.runPromise(
      Effect.scoped(
        registerCommands(
          domain,
          { prompt: () => Effect.void },
          { run: async () => diff, raise: commandRaise(notifier) },
        ),
      ),
    )
    const entry = added.find((command) => command.name === "vibe-refresh-models")
    if (entry === undefined) throw new Error("vibe-refresh-models was not registered")
    const run = () =>
      Effect.runPromise(entry.execute({ sessionID: "session-1", prompt: { text: "" }, delivery: "steer" }))
    await run()
    await run()
    expect(lines).toEqual([])
    expect(published).toEqual(["no change", "no change"])
    // The refresh raises the failure itself, and the command answers with the same sentence:
    // the log keeps the one line, and a second notice reaches the surface that shows it.
    notifier.notify("error", "discovery.failed stopped")
    diff = { added: [], removed: [], failure: "discovery.failed stopped" }
    await run()
    expect(lines).toEqual(["[vibe-agent] discovery.failed stopped"])
    expect(published.slice(2)).toEqual(["discovery.failed stopped", "discovery.failed stopped"])
  })
})

describe("the inbox subscription", () => {
  test("a cancellation is listened to beside the enqueue and the delivery change", () => {
    // The three events are everything the host says about the inbox: an enqueue is a
    // steer or a wake, a delivery change promotes a queued message into a steer, and a
    // cancellation withdraws a steer the turn had recorded before Vibe started it, or a
    // wake id no request carried yet (§3.5, §3.9). Nothing else reports a withdrawal, so
    // a subscription without it leaves the turn to cancel for a message that is gone.
    expect([...INBOX_EVENTS]).toEqual([
      "session.inbox.enqueued",
      "session.inbox.delivery.changed",
      "session.inbox.cancelled",
    ])
  })
})

describe("the missing-model trigger", () => {
  test("only an error naming a `vibe-agent` model this host does not publish starts a refresh", () => {
    // The request that failed cannot be saved: `SessionRunnerModel.select` refuses a model
    // its provider does not list before this plugin is called at all (§3.7). What the error
    // buys is the resend — and only for this provider, because another provider's
    // unavailable model is not a catalogue this plugin can refresh.
    expect(missingModel("Model unavailable: vibe-agent/deepseek-v4-1-flash-1017")).toBe(true)
    for (const message of [
      "Model unavailable: openai/gpt-5",
      "Model unavailable: vibe-agent/",
      "Model unavailable: vibe-agentx/deepseek-v4-1-flash-1017",
      "Model unavailable: azure-cognitive-services/gpt-4. This provider has been deprecated; use azure/gpt-4 instead.",
      "rate limit reached for vibe-agent/deepseek-v4-1-flash-1017",
      "",
    ]) {
      expect(missingModel(message), String(message)).toBe(false)
    }
    // The two events that carry a request's own failure, with the same `error.message` on
    // 2.4.2 and 2.6.0: a failed step, and an execution that failed before one existed.
    expect([...MISSING_MODEL_EVENTS]).toEqual(["session.step.failed", "session.execution.failed"])
  })
})

describe("the branch event wiring", () => {
  test("the subscription reads exactly the four host branch events", () => {
    expect([...BRANCH_EVENTS]).toEqual([
      "session.forked",
      "session.revert.staged",
      "session.revert.cleared",
      "session.revert.committed",
    ])
  })

  test("a fork is accepted only with a known edge and string ids", () => {
    const data = {
      sessionID: "child",
      parentID: "parent",
      boundary: { type: "through", messageID: "m2" },
    }
    expect(branchEvent({ type: "session.forked", data })).toEqual({
      kind: "fork",
      sessionID: "child",
      parentID: "parent",
      boundary: { type: "through", messageID: "m2" },
    })
    // `before` is the other edge Vibe's fork cursor can name.
    expect(
      branchEvent({ type: "session.forked", data: { ...data, boundary: { type: "before", messageID: "m2" } } }),
    ).toMatchObject({ kind: "fork", boundary: { type: "before", messageID: "m2" } })

    for (const broken of [
      { ...data, boundary: { type: "after", messageID: "m2" } },
      { ...data, boundary: { type: "through", messageID: 2 } },
      { ...data, parentID: undefined },
      { ...data, sessionID: undefined },
    ]) {
      expect(branchEvent({ type: "session.forked", data: broken })).toBeUndefined()
    }
  })

  test("a staged revert reads only the revert payload's message id", () => {
    expect(
      branchEvent({
        type: "session.revert.staged",
        data: { sessionID: "s", to: "top-level-is-ignored", revert: { messageID: "m2" } },
      }),
    ).toEqual({ kind: "revert-staged", sessionID: "s", to: "m2" })
    expect(
      branchEvent({ type: "session.revert.staged", data: { sessionID: "s", revert: { messageID: 2 } } }),
    ).toBeUndefined()
  })

  test("a committed revert reads `to`; a cleared revert names no boundary", () => {
    expect(branchEvent({ type: "session.revert.committed", data: { sessionID: "s", to: "m2" } })).toEqual({
      kind: "revert-committed",
      sessionID: "s",
      to: "m2",
    })
    expect(branchEvent({ type: "session.revert.committed", data: { sessionID: "s" } })).toBeUndefined()
    expect(branchEvent({ type: "session.revert.cleared", data: { sessionID: "s", to: "ignored" } })).toEqual({
      kind: "revert-cleared",
      sessionID: "s",
    })
  })

  test("a host event reaches the registry as the one call it asks for", async () => {
    const calls: string[] = []
    const sessions = {
      forked: async (input: { sessionID: string; parentID: string; boundary: { type: string; messageID: string } }) => {
        calls.push(`fork ${input.parentID} ${input.boundary.type} ${input.boundary.messageID} -> ${input.sessionID}`)
      },
      revertStaged: (input: { sessionID: string; to: string }) => {
        calls.push(`staged ${input.sessionID} ${input.to}`)
      },
      revertCleared: (sessionID: string) => {
        calls.push(`cleared ${sessionID}`)
      },
      reverted: async (input: { sessionID: string; to: string }) => {
        calls.push(`revert ${input.sessionID} ${input.to}`)
      },
    }

    await applyBranchEvent(sessions, {
      type: "session.forked",
      data: { sessionID: "child", parentID: "parent", boundary: { type: "before", messageID: "m3" } },
    })
    await applyBranchEvent(sessions, { type: "session.revert.staged", data: { sessionID: "s", revert: { messageID: "m2" } } })
    await applyBranchEvent(sessions, { type: "session.revert.cleared", data: { sessionID: "s" } })
    await applyBranchEvent(sessions, { type: "session.revert.committed", data: { sessionID: "s", to: "m2" } })
    // A payload the decode refuses reaches nothing, and an unknown event type is not
    // forwarded either: the registry only ever sees an action it can name.
    await applyBranchEvent(sessions, { type: "session.forked", data: { sessionID: "child" } })
    await applyBranchEvent(sessions, { type: "session.idle", data: { sessionID: "s" } })

    expect(calls).toEqual(["fork parent before m3 -> child", "staged s m2", "cleared s", "revert s m2"])
  })

  test("anything else is ignored instead of guessed", () => {
    expect(branchEvent({ type: "session.idle", data: { sessionID: "s" } })).toBeUndefined()
    expect(branchEvent({ type: "session.forked" })).toBeUndefined()
    expect(branchEvent({ data: { sessionID: "s" } })).toBeUndefined()
    expect(branchEvent(undefined)).toBeUndefined()
  })
})

describe("the host-tool wiring", () => {
  const SCRIPT = "C:/plugin/src/bridge.mjs"

  test("a default-on option with no runtime disables the bridge and logs it", () => {
    const wiring = wireBridge({ mode: "default" }, undefined, SCRIPT)
    expect(wiring.bridge).toBeUndefined()
    expect(wiring.disabled).toContain("hostTools.disabled")
  })

  test("the default attaches the bridge with its runtime and script, and no secret in the options", () => {
    const wiring = wireBridge({ mode: "default" }, "C:/node/node.exe", SCRIPT)
    expect(wiring.disabled).toBeUndefined()
    // The generation's secret and the endpoint name are the bridge's own: they are never
    // an option, so nothing can be handed a token that outlives the process that made it.
    expect(wiring.bridge).toEqual({ binary: "C:/node/node.exe", script: SCRIPT })
  })

  test("off attaches nothing even when a runtime exists", () => {
    const wiring = wireBridge({ mode: "off" }, "C:/node/node.exe", SCRIPT)
    expect(wiring.bridge).toBeUndefined()
    expect(wiring.disabled).toBeUndefined()
  })

  test("an explicit allowlist with no runtime is also only a disable", () => {
    const wiring = wireBridge({ mode: "allow", tools: ["todowrite"] }, undefined, SCRIPT)
    expect(wiring.bridge).toBeUndefined()
    expect(wiring.disabled).toContain("hostTools.disabled")
  })

  test("an explicit list under the default mode warns once: it is the whole tool set there", () => {
    // 0.4.x habits wrote a list to add to Vibe's own tools; in the default mode that same
    // list takes every tool it does not name away, and the warning says so (§4.6).
    const allow = { mode: "allow", tools: ["subagent"] } as const
    expect(hostToolsNarrowing(allow, "opencode", false)).toBe(
      'hostTools.narrowed an explicit "hostTools" list is now the whole tool set of the default "opencode" mode, ' +
        'so every tool it does not name cannot be called; set "toolMode": "vibe" to keep 0.4.x behaviour',
    )
    // Nothing to say when the operator named the mode, or when the list is not an explicit one.
    expect(hostToolsNarrowing(allow, "opencode", true)).toBeUndefined()
    expect(hostToolsNarrowing(allow, "vibe", false)).toBeUndefined()
    expect(hostToolsNarrowing({ mode: "default" }, "opencode", false)).toBeUndefined()
    expect(hostToolsNarrowing({ mode: "off" }, "opencode", false)).toBeUndefined()
  })

  test("`opencode` mode refuses on the cause, and a wired bridge has none", () => {
    // Every tool of that mode is a bridged one, so a bridge that is off is a session with no
    // tools at all: the refusal names whichever of the two configured it (ARCHITECTURE §4.6).
    expect(bridgeUnavailable({ mode: "off" }, wireBridge({ mode: "off" }, undefined, SCRIPT))).toBe(
      'the "hostTools" option turns the bridge off',
    )
    expect(bridgeUnavailable({ mode: "default" }, wireBridge({ mode: "default" }, undefined, SCRIPT))).toBe(
      "no JavaScript runtime was found to run it; set the plugin option `bridgeBinary`, or put `node` on PATH",
    )
    expect(bridgeUnavailable({ mode: "default" }, wireBridge({ mode: "default" }, "C:/node/node.exe", SCRIPT))).toBeUndefined()
  })
})

describe("the tool mode reaches the child", () => {
  test("activation's default is `opencode`, the mode this build serves when nothing names one", () => {
    // The value, not the wiring: with no `toolMode` in the file or the options, every child this
    // instance spawns runs with OpenCode's tools.
    expect(DEFAULT_TOOL_MODE).toBe("opencode")
  })
})

describe("the placeholder a resolution failure registers", () => {
  const OUTDATED = {
    reason: "outdated" as const,
    version: "3.1.4",
    error: "vibe-agent: the runtime at C:/x/vibe-acp.exe reports version 3.1.4",
  }

  test("exactly one model, and its name says what happened", () => {
    const models = placeholders(OUTDATED)
    expect(models).toHaveLength(1)
    expect(models[0]!.id).toBe(VIBE_OUTDATED)
    expect(models[0]!.name).toContain("3.1.4")
    expect(models[0]!.name).toContain("too old")
    // No variants: there is nothing to select a reasoning level on.
    expect(models[0]!.thinking).toEqual([])
    const missing = placeholders({ reason: "missing", error: "vibe-agent: no runtime" })
    expect(missing[0]!.id).toBe(VIBE_NOT_INSTALLED)
    expect(missing[0]!.name).toContain("not installed")
  })

  test("a request to it answers with the command and stops, instead of failing", async () => {
    // No headers, no generation, no session: the placeholder check runs before routing,
    // which is why this cannot spawn anything even with a real runtime installed.
    // SAFETY: this request never reaches a prompt render; the model id refuses first.
    const result = await new VibeLanguageModel(VIBE_NOT_INSTALLED).doStream({ prompt: [] } as never)
    const streamed: LanguageModelV3StreamPart[] = []
    await result.stream.pipeTo(
      new WritableStream({ write: (part) => void streamed.push(part) }),
    )
    expect(streamed[0]!.type).toBe("stream-start")
    expect(streamed.map((part) => part.type)).toContain("text-delta")
    const text = streamed
      .filter((part): part is Extract<LanguageModelV3StreamPart, { type: "text-delta" }> => part.type === "text-delta")
      .map((part) => part.delta)
      .join("")
    expect(text).toContain("uv tool install mistral-vibe")
    expect(text).toContain("VIBE_ACP_PATH")
    // SAFETY: the placeholder answer is one text block and one finish, in that order.
    const finish = streamed.at(-1) as Extract<LanguageModelV3StreamPart, { type: "finish" }>
    expect(finish.type).toBe("finish")
    // Clean, not an error: `error` is what makes one surface show a failed step.
    expect(finish.finishReason.unified).toBe("stop")
  })

  test("a real model id is untouched by the placeholder path", async () => {
    // No headers and no live generation: the ordinary refusal, not a placeholder answer.
    // SAFETY: the answer comes from the placeholder table, before any prompt is rendered.
    const result = await new VibeLanguageModel("deepseek-v4-1-flash-1017").doStream({ prompt: [] } as never)
    const types: string[] = []
    await result.stream.pipeTo(new WritableStream({ write: (part) => void types.push(part.type) }))
    expect(types).toContain("error")
  })
})
