// The OpenCode form surface, as the ACP client needs it (ARCHITECTURE §4.7).
//
// Vibe's `ask_user_question` is enabled only when the client advertises
// `elicitation.form` (`vibe/acp/agent.py:808`). OpenCode 2.4.x already owns the
// UI those answers belong to: its own `question` tool creates a `Form` and the
// desktop/TUI render it. This module reaches that same API over the local
// service, so the plugin can show the question without adding a second UI.
//
// The bridge is deliberately boring: create a form, wait for its state, cancel
// it when the turn ends. It never runs a tool and never reads a file. The
// service is the one this process is registered as (`server.info().pid`), not
// merely whichever local service exists first: a form created in another
// server's database would never reach this session's dock.

import { OpenCode } from "@opencode/client"
import type { FormDetail, FormMetadata } from "@opencode/client"
import { Service } from "@opencode/client/service"
import type { Form } from "@opencode/schema/form"

/**
 * How long one read may take before it is retried. It bounds a single request,
 * never the question: a read that times out is retried inside the overall wait,
 * so a slow host never turns a question nobody answered into a denial.
 */
const READ_TIMEOUT_MS = 10_000

/** How long creating a form may take, the same way. */
const CREATE_TIMEOUT_MS = 10_000

/** How long cancelling a form may take; a settled form needs nothing. */
const CANCEL_TIMEOUT_MS = 2_000

/**
 * The floor under the re-read loop when the event stream is unavailable. It
 * only applies to hosts whose `/api/event` stream ends or fails: with a working
 * stream the wait is event-driven and never polls.
 */
const RETRY_FLOOR_MS = 400

/** Waits between retries of a failed read, so a hiccup costs a pause, not the question. */
const BACKOFF_MS = [250, 500, 1_000, 2_000, 5_000] as const

/** A form this bridge asked OpenCode to show. */
export interface FormCreateInput {
  readonly sessionID: string
  readonly title: string
  readonly metadata?: FormMetadata
  readonly fields: readonly Form.Field[]
}

/** What became of a form: an answer, a dismissal, an abort, or a form that is gone. */
export type FormOutcome =
  | { readonly status: "answered"; readonly answer: Form.Answer }
  | { readonly status: "cancelled"; readonly message?: string }
  | { readonly status: "aborted" }
  | { readonly status: "failed"; readonly message: string }

/** The slice of OpenCode's form API the ACP client uses. */
export interface FormBridge {
  create(input: FormCreateInput): Promise<{ readonly id: string }>
  wait(input: { readonly sessionID: string; readonly formID: string; readonly signal: AbortSignal }): Promise<FormOutcome>
  cancel(input: { readonly sessionID: string; readonly formID: string; readonly message?: string }): Promise<void>
  /**
   * Whether this surface is still worth asking. A create that reaches no service
   * clears it, so the next session probes again and keeps `question` bridged
   * instead of sending a question into a surface nobody is serving.
   */
  usable(): boolean
}

/** What connecting found: a bridge, or the one line that says why there is none. */
export interface FormsConnection {
  readonly forms?: FormBridge
  readonly disabled?: string
}

/** One answer of the source: a surface to ask through, or why there is none now. */
export type FormSurface = FormsConnection

/**
 * Where a session gets its form surface. The source connects on demand, keeps a
 * working bridge, and probes again after a failure, so a host whose service
 * restarts is asked again by the next session instead of losing the tool for the
 * life of the activation.
 */
export type FormSource = () => Promise<FormSurface>

export interface ConnectFormsOptions {
  /**
   * When set, the discovered service must be this process. The plugin passes
   * `process.pid`; a test that drives the registry from outside the host omits
   * it, because there it deliberately uses the host's own service.
   */
  readonly hostPID?: number
  /**
   * The registration file to read instead of the XDG one. Tests point this at a
   * temporary registry; the plugin never sets it.
   */
  readonly file?: string
}

type Client = ReturnType<typeof OpenCode.make>

class ClientForms implements FormBridge {
  private readonly client: Client
  private broken = false

  constructor(client: Client) {
    this.client = client
  }

  usable(): boolean {
    return !this.broken
  }

  async create(input: FormCreateInput): Promise<{ readonly id: string }> {
    try {
      const form = await withTimeout(
        this.client.session.form.create({
          sessionID: input.sessionID,
          title: input.title,
          ...(input.metadata === undefined ? undefined : { metadata: input.metadata }),
          // SAFETY: the mapper never returns an empty list; the cast only drops the
          // non-empty brand, which the server checks again.
          fields: input.fields as Form.Fields,
        }),
        CREATE_TIMEOUT_MS,
      )
      return { id: form.id }
    } catch (error) {
      // No form exists, so this surface no longer answers: the next session probes
      // again rather than sending its questions into the same silence.
      this.broken = true
      throw error
    }
  }

  /**
   * Waits for the form to settle. The host's own `form.replied`/`form.cancelled`
   * events are the signal, with one read before subscribing and one after a
   * stream that ends: a question is human-paced, so the only clock here is the
   * caller's `signal` (the session's bound), never a read timeout. A read that
   * fails is retried with backoff, and only a form that no longer exists settles
   * as `failed` — there is nobody left to answer it.
   */
  async wait(input: {
    readonly sessionID: string
    readonly formID: string
    readonly signal: AbortSignal
  }): Promise<FormOutcome> {
    let failed = 0
    for (;;) {
      if (input.signal.aborted) return { status: "aborted" }
      let detail: FormDetail
      try {
        detail = await withTimeout(
          // The session's bound cancels the request itself, so an aborted wait ends here
          // instead of after the read's own timeout.
          this.client.session.form.get({ sessionID: input.sessionID, formID: input.formID }, { signal: input.signal }),
          READ_TIMEOUT_MS,
        )
      } catch (cause) {
        if (isGone(cause)) {
          return { status: "failed", message: `the form is gone (${messageOf(cause)})` }
        }
        if (await sleep(backoff(failed++), input.signal)) return { status: "aborted" }
        continue
      }
      failed = 0
      const settled = outcomeOf(detail)
      if (settled !== undefined) return settled
      const event = await this.nextEvent(input)
      if (event !== undefined) return event
      if (input.signal.aborted) return { status: "aborted" }
      // The stream ended or failed without an answer: re-read after the floor, so a
      // host with no usable event stream cannot turn this into a busy loop.
      if (await sleep(RETRY_FLOOR_MS, input.signal)) return { status: "aborted" }
    }
  }

  /** The next settled state of this form from the host's event stream, if one arrives. */
  private async nextEvent(input: {
    readonly sessionID: string
    readonly formID: string
    readonly signal: AbortSignal
  }): Promise<FormOutcome | undefined> {
    try {
      const events = this.client.event.subscribe({
        types: ["form.replied", "form.cancelled"],
        signal: input.signal,
      })
      for await (const event of events) {
        // The stream also carries `server.connected` frames, which name no form.
        if (event.type !== "form.replied" && event.type !== "form.cancelled") continue
        if (event.data.id !== input.formID || event.data.sessionID !== input.sessionID) continue
        if (event.type === "form.cancelled") return { status: "cancelled" }
        // SAFETY: the mapper only creates fields whose values are the ACP primitive set
        // (string, number, boolean, string[]), and the server validates the form answer
        // against those fields before settling it.
        return { status: "answered", answer: event.data.answer as Form.Answer }
      }
    } catch {
      // A stream this process cannot read is not an answer; the caller re-reads.
    }
    return undefined
  }

  async cancel(input: {
    readonly sessionID: string
    readonly formID: string
    readonly message?: string
  }): Promise<void> {
    try {
      await withTimeout(
        this.client.session.form.cancel({
          sessionID: input.sessionID,
          formID: input.formID,
          ...(input.message === undefined ? undefined : { message: input.message }),
        }),
        CANCEL_TIMEOUT_MS,
      )
    } catch {
      // The form may have been answered or dismissed between the last read and
      // this cancel. Settled is exactly the state this call wanted.
    }
  }
}

/**
 * A source over `connectOpenCodeForms`: a working bridge is kept, and a failed
 * probe answers with its reason and is tried again the next time a session asks.
 */
export function formSource(options: ConnectFormsOptions = {}): FormSource {
  let bridge: FormBridge | undefined
  let pending: Promise<FormSurface> | undefined
  return async () => {
    if (bridge !== undefined && bridge.usable()) return { forms: bridge }
    if (pending !== undefined) return pending
    pending = connectOpenCodeForms(options)
      .then((connection) => {
        bridge = connection.forms
        return connection
      })
      .catch((cause: unknown): FormsConnection => {
        bridge = undefined
        return { disabled: messageOf(cause) }
      })
      .finally(() => {
        pending = undefined
      })
    return pending
  }
}

/**
 * Finds the local OpenCode service and turns it into a form bridge. A missing
 * or foreign service is a logged disable, not an activation failure: the
 * plugin keeps serving, and `question` stays on the host-tool bridge.
 */
export async function connectOpenCodeForms(options: ConnectFormsOptions = {}): Promise<FormsConnection> {
  let last: FormsConnection = { disabled: "no local OpenCode service is registered" }
  // Activation can race the host's own service registration by a few hundred
  // milliseconds on a cold start. Retrying that narrow window is cheaper than a
  // restart, and a foreign service is never retried: its pid will not change.
  for (let attempt = 0; attempt < 3; attempt++) {
    last = await attemptConnect(options)
    if (last.forms !== undefined || last.disabled?.startsWith("the registered service is process")) {
      return last
    }
    if (attempt < 2) await delay(200)
  }
  return last
}

async function attemptConnect(options: ConnectFormsOptions): Promise<FormsConnection> {
  let endpoint: Awaited<ReturnType<typeof Service.discover>>
  try {
    endpoint = await Service.discover(options.file === undefined ? {} : { file: options.file })
  } catch (error) {
    return { disabled: `the local OpenCode service could not be discovered (${messageOf(error)})` }
  }
  if (endpoint === undefined) return { disabled: "no local OpenCode service is registered" }

  const client = OpenCode.make({
    baseUrl: loopback(endpoint.url),
    headers: Service.headers(endpoint),
  })

  let info: Awaited<ReturnType<typeof client.server.info>>
  try {
    info = await withTimeout(client.server.info(), 2_000)
  } catch (error) {
    return { disabled: `the local OpenCode service did not answer (${messageOf(error)})` }
  }
  if (options.hostPID !== undefined && info.pid !== options.hostPID) {
    return {
      disabled: `the registered service is process ${info.pid}, not this host (${options.hostPID})`,
    }
  }
  return { forms: new ClientForms(client) }
}

/** The state a form detail already carries, or `undefined` while it is still open. */
function outcomeOf(detail: FormDetail): FormOutcome | undefined {
  if (detail.state.status === "answered") {
    // SAFETY: the mapper only creates fields whose values are the ACP primitive set
    // (string, number, boolean, string[]), and the server validates the form answer
    // against those fields before settling it.
    // SAFETY: the mapper only creates fields whose values are the ACP primitive set, and
    // the server validates the answer against those fields before settling the form.
    return { status: "answered", answer: detail.state.answer as Form.Answer }
  }
  if (detail.state.status === "cancelled") {
    return {
      status: "cancelled",
      ...(detail.state.message === undefined ? undefined : { message: detail.state.message }),
    }
  }
  return undefined
}

/** A form the host no longer knows: nothing is waiting for it, and nobody can answer. */
function isGone(cause: unknown): boolean {
  if (!(cause instanceof Error)) return false
  if (cause.name === "FormNotFoundError") return true
  // A declared status the client maps to a typed error, or a plain 404 body.
  return cause.name === "NotFoundError" || /\b404\b/.test(cause.message)
}

/** A wildcard bind is not an address a client can connect to; the loopback is. */
function loopback(value: string): string {
  try {
    const url = new URL(value)
    if (url.hostname === "0.0.0.0" || url.hostname === "::" || url.hostname === "[::]") {
      url.hostname = "127.0.0.1"
    }
    return url.origin
  } catch {
    return value
  }
}

function backoff(attempt: number): number {
  return BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)] ?? RETRY_FLOOR_MS
}

/**
 * Waits between discovery attempts. The timer is ref'd on purpose: an unref'd one does
 * not wake an otherwise idle process, so the attempt it guards would never run — and a
 * retry that never happens is the same as no retry at all.
 */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/** Sleeps, ending early on abort; the answer says whether the signal fired. */
export function sleep(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(true)
      return
    }
    const done = (aborted: boolean) => {
      clearTimeout(timer)
      signal.removeEventListener("abort", onAbort)
      resolve(aborted)
    }
    const onAbort = () => done(true)
    const timer = setTimeout(() => done(false), ms)
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

/**
 * Bounds one request, never the question: the caller retries a read that runs out, and
 * the timer is ref'd so a bound that must fire cannot be skipped by an idle loop.
 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (cause: unknown) => {
        clearTimeout(timer)
        reject(cause)
      },
    )
  })
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}
