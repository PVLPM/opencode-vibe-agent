// ACP elicitation -> OpenCode form (ARCHITECTURE §4.7).
//
// The mapper is pure, so its cases are asserted directly. The roundtrip uses
// the same fake ACP agent as the rest of the suite: it sends `elicitation/create`
// exactly as Vibe 3.2.0 does from `ask_user_question`, the harness answers with
// a scripted form, and the response travels back as ACP content.

import { describe, expect, test } from "bun:test"

import type { LanguageModelV3FunctionTool } from "@ai-sdk/provider"
import type { CreateElicitationRequest, ElicitationSchema } from "@agentclientprotocol/sdk"

import { answerOf, mapElicitation } from "../src/acp/elicitation.ts"
import type { FormBridge, FormCreateInput, FormOutcome } from "../src/acp/forms.ts"
import { running } from "../src/runtime/process.ts"
import {
  PASSED_TOOLS,
  alive,
  conversation,
  finish,
  harness,
  settleTurn,
  text,
  userPrompt,
  waitFor,
  type LogEntry,
} from "./lib/harness.ts"

const QUESTION_TOOL: LanguageModelV3FunctionTool = {
  type: "function",
  name: "question",
  description: "Ask the user a question.",
  inputSchema: { type: "object", properties: {} },
}

/** A form surface a test controls: no network, no OpenCode, explicit outcomes. */
class MemoryForms implements FormBridge {
  readonly created: Array<{ readonly id: string; readonly input: FormCreateInput }> = []
  readonly cancelled: string[] = []
  private readonly waiting = new Map<string, (outcome: FormOutcome) => void>()
  private readonly settled = new Map<string, FormOutcome>()
  private next = 1

  /** False once this surface has failed, as a bridge whose service went away is. */
  private alive = true

  /** A gate a test holds to keep `create` pending, as a slow form service does. */
  holdCreate?: () => Promise<void>

  usable(): boolean {
    return this.alive
  }

  /** This surface stops answering, as a host service that went away. */
  lose(): void {
    this.alive = false
  }

  async create(input: FormCreateInput): Promise<{ readonly id: string }> {
    if (!this.alive) throw new Error("the form service is gone")
    if (this.holdCreate) await this.holdCreate()
    const id = `form-${this.next++}`
    this.created.push({ id, input })
    return { id }
  }

  wait(input: {
    readonly sessionID: string
    readonly formID: string
    readonly signal: AbortSignal
  }): Promise<FormOutcome> {
    const already = this.settled.get(input.formID)
    if (already !== undefined) return Promise.resolve(already)
    return new Promise((resolve) => {
      if (input.signal.aborted) {
        resolve({ status: "aborted" })
        return
      }
      this.waiting.set(input.formID, resolve)
      input.signal.addEventListener("abort", () => resolve({ status: "aborted" }), { once: true })
    })
  }

  async cancel(input: { readonly sessionID: string; readonly formID: string; readonly message?: string }): Promise<void> {
    // The host settles the form when it is cancelled and the wait hears it, which is the
    // event the real bridge subscribes to. A second cancel for a form already settled is
    // a no-op there, so it is one here: `cancelElicitations` and the wait's own cancel
    // path both reach a form a fenced turn left open.
    if (!this.cancelled.includes(input.formID)) this.cancelled.push(input.formID)
    this.settle(input.formID, { status: "cancelled" })
  }

  answer(formID: string, answer: Record<string, string | number | boolean | string[]>): void {
    this.settle(formID, { status: "answered", answer })
  }

  dismiss(formID: string): void {
    this.settle(formID, { status: "cancelled" })
  }

  private settle(formID: string, outcome: FormOutcome): void {
    this.settled.set(formID, outcome)
    this.waiting.get(formID)?.(outcome)
    this.waiting.delete(formID)
  }
}

function formRequest(schema: ElicitationSchema, message = "User input required"): CreateElicitationRequest {
  // SAFETY: a form elicitation's request is exactly these fields; only `requestedSchema`
  // is shaped by the case, and every caller builds a JSON object schema.
  return {
    sessionId: "session-1",
    mode: "form",
    message,
    requestedSchema: schema,
  } as CreateElicitationRequest
}

/** The tool names a session was offered, from the bridge's own `tools/list`. */
function toolsOf(entry: LogEntry | undefined): string[] | undefined {
  const tools = entry?.tools
  return Array.isArray(tools) ? tools.map(String) : undefined
}

/**
 * The two handshakes of a runtime that refused the unstable capability: the one that carried
 * it and the one without it. Every refusal case asserts exactly those two facts.
 */
function refusalHandshakes(h: ReturnType<typeof harness>): void {
  const handshakes = h.entries("recv").filter((entry) => entry.method === "initialize")
  expect(handshakes).toHaveLength(2)
  expect(handshakes[0]?.capabilities).toMatchObject({ elicitation: { form: {} } })
  expect(handshakes[1]?.capabilities).not.toHaveProperty("elicitation")
}

function formOf(mapped: ReturnType<typeof mapElicitation>) {
  if (mapped.kind !== "form") throw new Error(`expected a form, got ${mapped.kind}`)
  return mapped.form
}

describe("mapElicitation", () => {
  test("maps a single choice to an OpenCode question field", () => {
    const form = formOf(
      mapElicitation(
        formRequest({
          type: "object",
          properties: {
            q0: {
              type: "string",
              title: "Ship?",
              description: "Ship this build?",
              oneOf: [
                { const: "yes", title: "Yes" },
                { const: "no", title: "No" },
              ],
            },
          },
          required: ["q0"],
        }),
      ),
    )
    expect(form.metadata).toEqual({ kind: "question" })
    expect(form.fields).toEqual([
      {
        key: "q0",
        type: "string",
        title: "Ship?",
        description: "Ship this build?",
        required: true,
        options: [
          { value: "yes", label: "Yes" },
          { value: "no", label: "No" },
        ],
        custom: true,
      },
    ])
  })

  test("maps a multi choice to a multiselect field", () => {
    const form = formOf(
      mapElicitation(
        formRequest({
          type: "object",
          properties: {
            q0: {
              type: "array",
              title: "Pick",
              description: "Pick any",
              items: {
                anyOf: [
                  { const: "A", title: "A" },
                  { const: "B", title: "B" },
                ],
              },
            },
          },
          required: ["q0"],
        }),
      ),
    )
    expect(form.fields[0]).toMatchObject({
      key: "q0",
      type: "multiselect",
      title: "Pick",
      description: "Pick any",
      required: true,
      custom: true,
      minItems: 1,
      options: [
        { value: "A", label: "A" },
        { value: "B", label: "B" },
      ],
    })
  })

  test("maps free text to a string field with the dock's own answer", () => {
    const form = formOf(
      mapElicitation(
        formRequest({
          type: "object",
          properties: { q0: { type: "string", title: "Name", description: "Your name", maxLength: 200 } },
          required: ["q0"],
        }),
      ),
    )
    expect(form.fields[0]).toMatchObject({ type: "string", custom: true })
    expect(form.fields[0]).not.toHaveProperty("options")
  })

  test("refuses a field that declares a password format", () => {
    const mapped = mapElicitation(
      formRequest({
        type: "object",
        properties: { q0: { type: "string", title: "Deploy target", format: "password" } },
        required: ["q0"],
      }),
    )
    expect(mapped).toEqual({ kind: "refuse", reason: `the property "q0" declares a password format` })
  })

  test("asks a question whose wording only sounds like a credential", () => {
    // The heuristic that used to live here declined this one on the word "token", so
    // the user never saw it and the model got a denial with no reason.
    const form = formOf(
      mapElicitation(
        formRequest({
          type: "object",
          properties: {
            q0: {
              type: "string",
              title: "Budget",
              description: "What token budget should I stay under?",
              oneOf: [
                { const: "1k", title: "1k" },
                { const: "10k", title: "10k" },
              ],
            },
          },
          required: ["q0"],
        }),
      ),
    )
    expect(form.fields[0]).toMatchObject({ key: "q0", custom: true })
  })

  test("labels a header-less question with the question text", () => {
    // Vibe sends `title: header or None` and `description: question`
    // (`vibe/acp/agent.py:299-326`), so the text is all a header-less question has. The
    // field used to be labelled `q0`.
    const form = formOf(
      mapElicitation(
        formRequest({
          type: "object",
          properties: {
            q0: {
              type: "string",
              description: "Which release channel should this ship on?",
              oneOf: [
                { const: "stable", title: "stable" },
                { const: "beta", title: "beta" },
              ],
            },
          },
          required: ["q0"],
        }),
      ),
    )
    expect(form.fields[0]?.title).toBe("Which release channel should this ship on?")
    // The text is the label, so it is not repeated under it.
    expect(form.fields).toEqual([
      {
        key: "q0",
        type: "string",
        title: "Which release channel should this ship on?",
        required: true,
        options: [
          { value: "stable", label: "stable" },
          { value: "beta", label: "beta" },
        ],
        custom: true,
      },
    ])
  })

  test("labels a question with neither header nor text by its key", () => {
    const form = formOf(
      mapElicitation(
        formRequest({
          type: "object",
          properties: { q0: { type: "string", oneOf: [{ const: "A", title: "A" }] } },
          required: ["q0"],
        }),
      ),
    )
    expect(form.fields[0]?.title).toBe("q0")
  })

  test("maps numbers and booleans to the generic dock", () => {
    const form = formOf(
      mapElicitation(
        formRequest({
          type: "object",
          properties: {
            count: { type: "integer", title: "Count", minimum: 1 },
            ok: { type: "boolean", title: "OK", default: true },
          },
          required: ["count"],
        }),
      ),
    )
    expect(form.metadata).toEqual({ kind: "mcp-elicitation" })
    expect(form.fields[0]).toMatchObject({ type: "integer", minimum: 1 })
    expect(form.fields[1]).toMatchObject({ type: "boolean", default: true })
  })

  test("refuses URL elicitation", () => {
    const mapped = mapElicitation({
      sessionId: "session-1",
      mode: "url",
      message: "Open this",
      elicitationId: "e1",
      url: "https://example.invalid",
    })
    expect(mapped.kind).toBe("refuse")
  })

  test("turns a form answer into ACP content and requires required keys", () => {
    const form = formOf(
      mapElicitation(
        formRequest({
          type: "object",
          properties: {
            q0: { type: "string", title: "Pick", oneOf: [{ const: "A", title: "A" }] },
          },
          required: ["q0"],
        }),
      ),
    )
    expect(answerOf(form.fields, { q0: "A" })).toEqual({ q0: "A" })
    expect(answerOf(form.fields, {})).toBeUndefined()
  })

  test("reads an empty required multiselect as no answer", () => {
    // The mapping declares `minItems: 1` for a required multi choice, so an empty list
    // answers nothing: sending it as `accept` would tell Vibe the user picked a blank
    // for a question the schema says has at least one answer.
    const form = formOf(
      mapElicitation(
        formRequest({
          type: "object",
          properties: {
            q0: { type: "array", title: "Pick", items: { enum: ["A", "B"] } },
            q1: { type: "array", title: "Optional", items: { enum: ["C"] } },
          },
          required: ["q0"],
        }),
      ),
    )
    expect(form.fields[0]).toMatchObject({ type: "multiselect", required: true, minItems: 1 })
    expect(answerOf(form.fields, { q0: [] })).toBeUndefined()
    // The same empty list on a field that asks for nothing is a real answer.
    expect(answerOf(form.fields, { q0: ["A"], q1: [] })).toEqual({ q0: ["A"], q1: [] })
  })
})

describe("elicitation roundtrip", () => {
  /**
   * One question asked on this session's child, reported as what the fake heard back.
   * `adopt` warms a spare first, so the turn runs on the child the pre-start started
   * instead of one it spawned itself (§3.1).
   */
  async function questionOn(adopt: boolean, settle: (forms: MemoryForms, id: string) => void) {
    const forms = new MemoryForms()
    const h = harness({ turns: [[{ elicitation: {} }, { text: "asked" }]] }, { hostTools: [], forms })
    if (adopt) {
      h.sessions.warm(h.cwd)
      await waitFor(() => h.entries("start")[0])
    }
    const turn = h.drive({ prompt: userPrompt("ask me"), tools: [QUESTION_TOOL, ...PASSED_TOOLS] })
    const created = await waitFor(() => forms.created[0])
    settle(forms, created.id)
    await turn
    const tools = await waitFor(() => toolsOf(h.entries("mcp-tools")[0]))
    const facts = {
      adopted: h.events.filter((event) => event.event === "child.adopted").length,
      started: h.events.filter((event) => event.event === "child.started").length,
      metadata: created.input.metadata,
      answer: h.entries("elicitation-answer")[0]?.answer,
      // An advertised capability is what drops the host's `question` from the bridge.
      bridged: tools?.includes("question"),
    }
    await h.dispose()
    return facts
  }

  test("an adopted spare answers the question it advertised, like a fresh child", async () => {
    // The pre-start spare advertises `elicitation.form` in its own handshake, so the
    // session that adopts it drops the host `question` from the bridge. A child whose
    // callbacks were wired for a session it never had can only decline, which left that
    // session advertising a native question tool that answered nothing.
    const answer = (forms: MemoryForms, id: string) => forms.answer(id, { q0: "A" })
    const adopted = await questionOn(true, answer)
    const fresh = await questionOn(false, answer)

    expect(adopted).toEqual({
      adopted: 1,
      started: 0,
      metadata: { kind: "question" },
      answer: { action: "accept", content: { q0: "A" } },
      bridged: false,
    })
    // The same question on a child this session spawned itself: one answer either way.
    expect(fresh).toEqual({ ...adopted, adopted: 0, started: 1 })
  })

  test("a dismissed question on an adopted spare cancels the form and the request", async () => {
    const facts = await questionOn(true, (forms, id) => forms.dismiss(id))
    expect(facts).toMatchObject({
      adopted: 1,
      started: 0,
      answer: { action: "cancel" },
    })
  })

  test("advertises form elicitation and returns the answered content", async () => {
    const forms = new MemoryForms()
    const h = harness({ turns: [[{ elicitation: {} }, { text: "answered" }]] }, { forms })
    const turn = h.drive({ prompt: userPrompt("ask me") })
    const created = await waitFor(() => forms.created[0])
    expect(created.input.metadata).toEqual({ kind: "question" })
    forms.answer(created.id, { q0: "A" })
    await turn

    const init = h.entries("recv").find((entry) => entry.method === "initialize")
    expect(init?.capabilities).toMatchObject({ elicitation: { form: {} } })
    expect(h.entries("elicitation-answer")[0]?.answer).toEqual({ action: "accept", content: { q0: "A" } })
    await h.dispose()
  })

  test("does not advertise elicitation without a form surface", async () => {
    const h = harness({ turns: [[{ text: "ok" }]] })
    await h.drive({ prompt: userPrompt("hello") })
    const init = h.entries("recv").find((entry) => entry.method === "initialize")
    expect(init?.capabilities).not.toHaveProperty("elicitation")
    await h.dispose()
  })

  test("a dismissed form cancels the ACP request and the OpenCode form", async () => {
    const forms = new MemoryForms()
    const h = harness({ turns: [[{ elicitation: {} }, { text: "done" }]] }, { forms })
    const turn = h.drive({ prompt: userPrompt("ask me") })
    const created = await waitFor(() => forms.created[0])
    forms.dismiss(created.id)
    await turn

    expect(h.entries("elicitation-answer")[0]?.answer).toEqual({ action: "cancel" })
    expect(forms.cancelled).toContain(created.id)
    await h.dispose()
  })

  test("a form that outlives its bound is cancelled and answered as cancel", async () => {
    const forms = new MemoryForms()
    const h = harness(
      { turns: [[{ elicitation: {} }, { text: "done" }]] },
      { forms, elicitationTimeoutMs: 120 },
    )
    await h.drive({ prompt: userPrompt("ask me") })
    const form = forms.created[0]
    if (form === undefined) throw new Error("the elicitation created no form")
    expect(h.entries("elicitation-answer")[0]?.answer).toEqual({ action: "cancel" })
    expect(forms.cancelled).toContain(form.id)
    await h.dispose()
  })

  test("with a form surface the host question tool is not bridged", async () => {
    const forms = new MemoryForms()
    const h = harness({ turns: [[{ text: "ok" }]] }, { hostTools: [], forms })
    await h.ready()
    await h.drive({ prompt: userPrompt("hello"), tools: [QUESTION_TOOL, ...PASSED_TOOLS] })
    const tools = await waitFor(() => toolsOf(h.entries("mcp-tools")[0]))
    expect(tools).toContain("subagent")
    expect(tools).not.toContain("question")
    await h.dispose()
  })

  test("without a form surface the host question tool stays bridged", async () => {
    const h = harness({ turns: [[{ text: "ok" }]] }, { hostTools: [] })
    await h.ready()
    await h.drive({ prompt: userPrompt("hello"), tools: [QUESTION_TOOL, ...PASSED_TOOLS] })
    const tools = await waitFor(() => toolsOf(h.entries("mcp-tools")[0]))
    expect(tools).toContain("question")
    await h.dispose()
  })

  test("a runtime that refuses the capability keeps the question tool bridged", async () => {
    // `elicitation` is UNSTABLE in ACP, so a runtime that predates it can refuse the
    // handshake instead of ignoring the field. The plugin retries once without it.
    const forms = new MemoryForms()
    const h = harness(
      { rejectElicitation: true, turns: [[{ text: "ok" }]] },
      { hostTools: [], forms },
    )
    await h.ready()
    await h.drive({ prompt: userPrompt("hello"), tools: [QUESTION_TOOL, ...PASSED_TOOLS] })

    refusalHandshakes(h)
    // The session went on to open, and `question` came back to the bridge for it.
    const tools = await waitFor(() => toolsOf(h.entries("mcp-tools")[0]))
    expect(tools).toContain("question")
    await h.dispose()
  })

  test("a runtime that closes the connection over the capability is replaced, not retried", async () => {
    // A runtime can refuse the unstable capability and take its connection with it. The
    // retry then has no reader, so it is asked of a child of its own — without the
    // capability — instead of writing once more into a dead pipe and failing the turn on it.
    const forms = new MemoryForms()
    const h = harness(
      { rejectElicitation: true, closeOnElicitationReject: true, turns: [[{ text: "ok" }]] },
      { hostTools: [], forms },
    )
    await h.ready()
    const reply = await h.drive({ prompt: userPrompt("hello"), tools: [QUESTION_TOOL, ...PASSED_TOOLS] })
    expect(text(reply)).toBe("ok")

    // Two children: the one that refused the capability, and the replacement it forced.
    const started = h.entries("start")
    expect(started).toHaveLength(2)
    expect(h.entries("initialize-rejected")).toHaveLength(1)
    // The refusal closed the stream, which is why the retry could not travel over it.
    expect(h.entries("connection-closed")).toHaveLength(1)
    refusalHandshakes(h)

    // The child that closed its stream is gone rather than left standing beside the
    // replacement, and the session keeps a way to ask: `question` is back on the bridge.
    const refused = Number(started[0]?.pid)
    expect(await waitFor(() => (alive(refused) ? undefined : true))).toBe(true)
    expect(await waitFor(() => toolsOf(h.entries("mcp-tools")[0]))).toContain("question")
    await h.dispose()
    expect(running()).toBe(0)
  })

  test("an explicit hostTools list naming question keeps it bridged", async () => {
    // An explicit list is the operator's decision (§4.7); only automatic mode drops it.
    const forms = new MemoryForms()
    const h = harness({ turns: [[{ text: "ok" }]] }, { hostTools: ["question"], forms })
    await h.ready()
    await h.drive({ prompt: userPrompt("hello"), tools: [QUESTION_TOOL, ...PASSED_TOOLS] })
    const tools = await waitFor(() => toolsOf(h.entries("mcp-tools")[0]))
    expect(tools).toEqual(["question"])
    await h.dispose()
  })

  test("`opencode` mode keeps question on the bridge although the child can ask natively", async () => {
    // That mode's child environment switches Vibe's own `ask_user_question` off (§4.6), so the
    // form surface has nothing to answer and the bridged copy is the only way to ask the user.
    const forms = new MemoryForms()
    const h = harness({ turns: [[{ text: "ok" }]] }, { hostTools: [], forms, toolMode: "opencode" })
    await h.ready()
    await h.drive({ prompt: userPrompt("hello"), tools: [QUESTION_TOOL, ...PASSED_TOOLS] })
    const tools = await waitFor(() => toolsOf(h.entries("mcp-tools")[0]))
    expect(tools).toEqual(["question", "subagent", "parallel"])
    await h.dispose()
  })

  test("a surface that went away sends question back to the bridge", async () => {
    // The host's service can go away between sessions. The next child asks the source
    // again, finds nothing, and that session keeps `question` on the bridge instead of
    // advertising a capability nothing can answer.
    const forms = new MemoryForms()
    const h = harness(
      { turns: [[{ text: "a" }, { exit: 1 }], [{ text: "b" }]] },
      { hostTools: [], forms },
    )
    await h.ready()
    const first = await h.settle({ prompt: userPrompt("one"), tools: [QUESTION_TOOL, ...PASSED_TOOLS] })
    expect(first.parts.length).toBeGreaterThan(0)
    await waitFor(() => (h.events.some((event) => event.event === "child.exited") ? true : undefined))
    forms.lose()

    // The host resends the whole conversation, so this is the next request on the same
    // OpenCode session — the one that finds the surface gone.
    await h.drive({ prompt: conversation("one", "two"), tools: [QUESTION_TOOL, ...PASSED_TOOLS] })
    // The bridge says hello on its own schedule, and its list is computed from the session as it
    // stands when the hello is answered. The list this case is about is the one answered after
    // this session found no surface, so the condition is that ordering in the recorded events —
    // never a clock: a read that ran before the hello landed saw the first child's answer and
    // called it the second's.
    const offered = await waitFor(() => {
      const disabled = h.events.findIndex((event) => event.event === "elicitation.disabled")
      if (disabled < 0) return undefined
      const hello = h.events.slice(disabled).find((event) => event.event === "tools.advertised")
      const tools = hello?.data?.tools
      return Array.isArray(tools) ? tools : undefined
    })
    expect(offered).toContain("question")
    expect(h.events.some((event) => event.event === "elicitation.disabled")).toBe(true)
    expect(h.entries("recv").filter((entry) => entry.method === "initialize")).toHaveLength(2)
    await h.dispose()
  })
})

// A form nobody will answer any more must not stay in the dock (ARCHITECTURE §4.7): the
// turn was fenced, the plugin was disposed, or the child that asked is gone. Each of
// those ends with the form cancelled in the host and this plugin's own wait settled,
// instead of holding a request that has no reader.
describe("elicitation cancellation", () => {
  /** One question left open, with the harness that holds it. */
  async function openQuestion() {
    const forms = new MemoryForms()
    const h = harness({ turns: [[{ elicitation: {} }, { text: "late" }]] }, { forms })
    const turn = settleTurn(h.sessions, { prompt: userPrompt("ask me") })
    const created = await waitFor(() => forms.created[0])
    return { forms, h, turn, created }
  }

  test("an aborted turn cancels the question it left open", async () => {
    const forms = new MemoryForms()
    const h = harness({ turns: [[{ elicitation: {} }, { text: "late" }]] }, { forms })
    const abort = new AbortController()
    const turn = settleTurn(h.sessions, { prompt: userPrompt("ask me"), signal: abort.signal })
    const created = await waitFor(() => forms.created[0])

    abort.abort()
    const result = await turn

    expect(finish(result.parts)?.finishReason.raw).toBe("cancelled")
    expect(forms.cancelled).toContain(created.id)
    // Answered on the wire as well, so Vibe's request is not left parked on a question
    // the user is no longer looking at.
    expect(h.entries("elicitation-answer")[0]?.answer).toEqual({ action: "cancel" })
    await h.dispose()
  })

  test("disposing the plugin cancels the question it left open", async () => {
    const { forms, h, created } = await openQuestion()

    await h.dispose()

    expect(forms.cancelled).toContain(created.id)
    expect(
      h.events.some((event) => event.event === "elicitation.ended" && event.data?.reason === "cancelled"),
    ).toBe(true)
  })

  test("a child that dies with a question open cancels it", async () => {
    const { forms, h, turn, created } = await openQuestion()
    const child = await waitFor(() => h.entries("start")[0])

    process.kill(Number(child.pid))
    const result = await turn

    // The child that asked is gone, so the turn fails — and the question it left behind
    // is cancelled rather than waiting for an answer nothing can deliver.
    expect(result.error).toBeDefined()
    await waitFor(() => (forms.cancelled.includes(created.id) ? true : undefined))
    // The connection the question was asked over is what ends its wait, so the form is
    // cancelled and the request behind it is settled by that close, not left pending.
    expect(h.events.some((event) => event.event === "elicitation.ended" && event.data?.reason === "aborted")).toBe(
      true,
    )
    await h.dispose()
  })

  test("a request that aborts while its form is being created cancels the form at once", async () => {
    // A child exit while `create` is pending aborts the ACP request before the plugin can
    // register its listener. Releasing the create must still abort the wait and cancel the
    // form, not hold it open until the timeout.
    const forms = new MemoryForms()
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let creating = false
    forms.holdCreate = async () => {
      creating = true
      await held
    }
    const h = harness({ turns: [[{ elicitation: {} }, { text: "late" }]] }, { forms })
    const turn = settleTurn(h.sessions, { prompt: userPrompt("ask me") })
    await waitFor(() => (creating ? true : undefined))
    const child = await waitFor(() => h.entries("start")[0])

    process.kill(Number(child.pid))
    await turn
    release()
    const created = await waitFor(() => forms.created[0])
    expect(await waitFor(() => (forms.cancelled.includes(created.id) ? true : undefined), 1_000)).toBe(true)
    expect(
      h.events.some((event) => event.event === "elicitation.ended" && event.data?.reason === "aborted"),
    ).toBe(true)
    await h.dispose()
  })
})
