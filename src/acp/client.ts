// The ACP client: one `vibe-acp` child, one ACP connection (ARCHITECTURE §3.1).
//
// Thin on purpose. It knows how to start a contained child, speak the ACP
// methods this adapter uses plus Vibe's `_account/read`
// extension, hear its `_session/retrying` one, and answer
// `session/request_permission` and `elicitation/create` through callbacks the
// session owns. It decides nothing: no tool is enabled here, no permission is
// granted here, and no capability is advertised that would let Vibe act through
// the client (no fs, no terminal; elicitation is a question form only, §4.7).
//
// The extensions are wire names, not Vibe method names: an ACP extension request
// must begin with `_`, and the router strips it before Vibe's handler matches the
// bare name (`vibe/acp/agent.py:1259,1337`). Vibe builds the retry notice the
// same way from the bare `session/retrying` (`vibe/acp/agent.py:478-481`). The
// SDK adds no prefix of its own — `request` sends the string it is given — so it
// is written here.
//
// The client identity is honest: Vibe reports it upstream, so it is never spoofed.

import type { ChildProcess } from "node:child_process"
import type { CreateElicitationRequest, CreateElicitationResponse } from "@agentclientprotocol/sdk"
import { client as acpClient, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk"
import { CLIENT_INFO } from "../config.ts"
import { Tail, sanitize, sanitizePreservingPaths } from "../redact.ts"
import { spawn, stop, type SpawnSeam, type Teardown } from "../runtime/process.ts"
import { bounded, StepTimeout, type SlowStep, type StepKey } from "../timeouts.ts"
import type { McpServerEntry } from "./bridge.ts"
import { sleep } from "./forms.ts"

/** What `initialize` said this runtime can take in a prompt (ARCHITECTURE §3.2). */
export interface RuntimeCapabilities {
  /** `agentCapabilities.promptCapabilities.image`: image blocks are accepted. */
  readonly image: boolean
  /** `agentCapabilities.sessionCapabilities.fork`: `session/fork` is served. */
  readonly fork: boolean
}

/** Nothing is assumed: a runtime that says nothing about images takes text only. */
const TEXT_ONLY: RuntimeCapabilities = { image: false, fork: false }

function capabilitiesOf(answer: unknown): RuntimeCapabilities {
  const agent = (answer as {
    agentCapabilities?: {
      promptCapabilities?: { image?: unknown }
      sessionCapabilities?: { fork?: unknown }
    }
  } | undefined)?.agentCapabilities
  return {
    image: agent?.promptCapabilities?.image === true,
    // ACP says the capability is an object when it is served. The object is
    // reserved for future fork options, so its presence — not a field in it — is
    // the answer this build reads.
    fork: agent?.sessionCapabilities?.fork !== undefined && agent.sessionCapabilities.fork !== null,
  }
}

interface SessionUpdateNotification {
  readonly sessionId: string
  readonly update: Record<string, unknown> & { sessionUpdate?: string }
}

/**
 * Vibe's `_session/retrying` extension notification (`vibe/acp/agent.py:478-481,905-914`):
 * the reason it is retrying this turn's model call.
 */
export interface RetryingNotification {
  readonly sessionId: string
  readonly category: string
  readonly detail: string
}

/** What the client tells Vibe about one permission request. */
export type PermissionAnswer = { readonly optionId: string } | "cancelled"

export interface AcpClientInput {
  readonly binary: string
  readonly args?: readonly string[]
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
  /** Windows containment mode (ARCHITECTURE §3.5); absent is the Job Object. */
  readonly containment?: "job" | "taskkill"
  readonly onUpdate: (notification: SessionUpdateNotification) => void
  /**
   * Vibe's own retry notice, while it is retrying this turn's model call. It is an
   * extension notification, so it is not a `session/update` and carries no update kind.
   */
  readonly onRetrying?: (notification: RetryingNotification) => void
  /** Every `session/request_permission`; the answer is an option id or a cancel. */
  readonly onPermission: (params: PermissionRequest) => Promise<PermissionAnswer>
  /**
   * Every `elicitation/create` this child sends. Present only when the plugin
   * has a form surface to show it in; absent means the capability is not
   * advertised and the request is refused.
   */
  readonly onElicitation?: (request: CreateElicitationRequest, signal: AbortSignal) => Promise<CreateElicitationResponse>
  /**
   * Whether `initialize` advertises form elicitation (`elicitation.form`). A
   * caller that discovers its form surface while the child boots sets it with
   * `advertiseElicitation` before the handshake.
   */
  readonly elicitation?: boolean
  readonly seam?: SpawnSeam
  /** The instance that owns this child; `process.stopAll(owner)` stops only its own. */
  readonly owner?: symbol
  /** A step's limit in milliseconds, asked as each one starts; `undefined` is none (§3.1). */
  readonly limit?: (step: StepKey) => number | undefined
  /** Hears of a step that used more than half of its limit. */
  readonly onSlow?: (step: SlowStep) => void
}

/** The parts of `session/request_permission` this adapter reads. */
export interface PermissionRequest {
  readonly sessionId: string
  readonly toolCall: {
    readonly toolCallId?: string
    /** The invocation, present when Vibe builds the call for a sub-agent ask. */
    readonly rawInput?: unknown
    readonly _meta?: Record<string, unknown>
  }
  readonly options: ReadonlyArray<PermissionOption>
}

/** One option of a permission request. */
interface PermissionOption {
  readonly optionId?: string
}

/**
 * Vibe's `UnauthenticatedError` (`vibe/acp/exceptions.py`), ACP's `auth_required`: the code
 * of every sign-in and API key refusal, however its message words it.
 */
export const UNAUTHENTICATED = -32000

class AuthError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "AuthError"
  }
}

interface Connection {
  readonly agent: {
    request<Response = unknown, Params = unknown>(method: string, params?: Params): Promise<Response>
    notify<Params = unknown>(method: string, params?: Params): Promise<void>
  }
  close(error?: unknown): void
  readonly closed: Promise<void>
}

/**
 * One child, the containment it sits in, and the ACP connection over it (§3.1). A client
 * holds one of these at a time; a handshake that cannot be finished on the child it started
 * with replaces the whole tree, because a connection never reopens.
 */
interface Tree {
  readonly child: ChildProcess
  readonly job?: { active(): number | undefined; terminate(): void }
  readonly connection: Connection
  /** The launcher's start of this child: rejects once when it could not start. */
  readonly started: Promise<void>
  /** False once this tree was replaced: its exit and its close belong to a child nobody holds. */
  listening: boolean
  /** Set when its connection ended; every request written after that fails on a dead pipe. */
  ended: boolean
}

export class AcpClient {
  private readonly errors = new Tail()
  /** The child this client holds now; `connect` fills it before the first request can be awaited. */
  private tree!: Tree
  /** The one handler for the held child's own exit, registered by the owner. */
  private exitHandler?: () => void
  /** What this runtime said it takes; text only until `initialize` says otherwise. */
  private runtime: RuntimeCapabilities = TEXT_ONLY
  /**
   * Whether `initialize` advertises form elicitation (§4.7). Settable until the
   * handshake, because the form surface is discovered while the child boots; a
   * runtime that refuses the unstable capability clears it again.
   */
  private elicitation: boolean
  /**
   * Whether this client ever put the capability in a handshake. Only that can be refused,
   * and only a refusal has a retry to give, so a client that never offered it has none.
   */
  private offered: boolean
  /**
   * Set while `initialize` runs. The handshake is the one request that reads its own
   * failure and starts over, so the owner is told about a connection that ended under it
   * once the handshake has decided what that close meant (§3.1, §4.7).
   */
  private handshaking = false
  /** Whether the handshake in flight was answered by the runtime with a refusal. */
  private refused = false
  /** Set once the owner ends this client: no handshake may start a child after that. */
  private ending = false
  /** What this client was started with; a replacement child is started the same way. */
  private readonly input: AcpClientInput

  private constructor(input: AcpClientInput) {
    this.input = input
    this.elicitation = input.elicitation === true
    this.offered = this.elicitation
    this.connect()
  }

  /**
   * Starts the child and connects. The child is already contained when this
   * returns, so the caller can await a handshake without owning the fence: a
   * close ends the child.
   */
  static start(input: AcpClientInput): AcpClient {
    return new AcpClient(input)
  }

  /**
   * Starts one child and wires its streams and callbacks. The only place a child is
   * created: `restart` runs it again, once the tree it replaced has been proven gone.
   */
  private connect(): void {
    const input = this.input
    const spawned = spawn(
      {
        binary: input.binary,
        ...(input.args ? { args: input.args } : undefined),
        cwd: input.cwd,
        env: input.env,
        containment: input.containment,
        ...(input.owner === undefined ? undefined : { owner: input.owner }),
      },
      input.seam ?? {},
    )
    const child = spawned.child
    child.stdin?.on("error", () => {})
    child.stderr?.on("data", (chunk: Buffer) => this.errors.push(chunk.toString("utf8")))

    const readable = new ReadableStream<Uint8Array>({
      start(controller) {
        child.stdout?.on("data", (chunk: Buffer) => {
          try {
            controller.enqueue(new Uint8Array(chunk))
          } catch {
            // The stream was already closed by a teardown or an exit.
          }
        })
        child.stdout?.on("end", () => {
          try {
            controller.close()
          } catch {
            // Already closed.
          }
        })
        child.stdout?.on("error", (error) => {
          try {
            controller.error(error)
          } catch {
            // Already closed.
          }
        })
      },
    })
    const writable = new WritableStream<Uint8Array>({
      write(chunk) {
        child.stdin?.write(chunk)
      },
      close() {
        child.stdin?.end()
      },
    })

    const app = acpClient({ name: CLIENT_INFO.name })
      .onRequest("session/request_permission", async ({ params }) => {
        const answer = await input.onPermission(params as unknown as PermissionRequest)
        if (answer === "cancelled") return { outcome: { outcome: "cancelled" as const } }
        return { outcome: { outcome: "selected" as const, optionId: answer.optionId } }
      })
      .onRequest("elicitation/create", async ({ params, signal }) => {
        if (input.onElicitation === undefined) return { action: "decline" as const }
        return input.onElicitation(params, signal)
      })
      .onNotification("session/update", ({ params }) => {
        input.onUpdate(params as unknown as SessionUpdateNotification)
      })
      // Vibe's retry notice is an extension method, not one the protocol defines, so the
      // SDK has no spec for it: it dispatches by exact wire name and needs the parser a
      // custom method is registered with, or the notification is dropped unread.
      .onNotification(
        "_session/retrying",
        (params) => {
          // SAFETY: Vibe sends this notice as three strings (`vibe/acp/agent.py:905-914`),
          // and the SDK hands an unregistered method's params through unread, so this is
          // the boundary that names the shape they have.
          return params as RetryingNotification
        },
        ({ params }) => input.onRetrying?.(params),
      )

    const connection = app.connect(ndJsonStream(writable, readable)) as unknown as Connection
    const tree: Tree = {
      child,
      job: spawned.job,
      connection,
      started: spawned.started,
      listening: true,
      ended: false,
    }
    this.tree = tree
    child.once("exit", () => {
      // The stream is closed first so nothing waits on it, and the owner is told before any
      // of those rejections is handled: its retirement kills whatever the child left behind,
      // and it is guarded by client identity there.
      connection.close(new Error("vibe-acp exited"))
      this.treeEnded(tree)
    })
    // A runtime can close the ACP stream and stay alive — a denied or closed stdout leaves
    // exactly that — and this connection never reopens: every later request is rejected on
    // a stream that is gone, so a reused child fails every turn from there on. The owner
    // hears about the close the way it hears about an exit, retires this child, and the next
    // turn spawns one and reopens the session with `session/load` (§3.1).
    //
    // Both signals can fire for one end: the exit handler closes the connection, which
    // resolves `closed`. The handler is guarded by client identity in the owner, so the
    // second call is a no-op, and a discovery client registers none at all.
    void connection.closed.then(() => {
      this.treeEnded(tree)
    })
  }

  /** Records that one tree's connection ended, and reports it unless a handshake is reading it. */
  private treeEnded(tree: Tree): void {
    tree.ended = true
    // A tree this client replaced is not the owner's, and one a handshake is reading is
    // decided there: `initialize` reports the close itself once it knows whether the child
    // was replaced or abandoned, so the owner never retires a child that is being replaced.
    if (!tree.listening || this.handshaking) return
    this.exitHandler?.()
  }

  /** Registers the one handler for this child's own exit. */
  onExit(handler: () => void): void {
    this.exitHandler = handler
  }

  /** The retained stderr tail, sanitised; part of every user-facing error. */
  stderr(cap = 400): string {
    return this.errors.read(cap)
  }

  /**
   * The handshake, and the one retry an UNSTABLE capability earns (§4.7). Not every runtime's
   * ACP schema carries `elicitation`, so one can refuse `initialize` outright: the same child
   * is asked again without the field, and `question` stays on the host-tool bridge (§4.6). A
   * runtime can also close the connection over it, and a closed connection never reopens
   * (§3.1) — the retry would be written into a dead pipe, and the turn would fail on it — so
   * that refusal is answered by a child of its own, without the capability, with the tree it
   * replaced proven gone first (§3.5).
   */
  async initialize(step: StepKey): Promise<RuntimeCapabilities> {
    return this.within(step, () => this.handshake())
  }

  private async handshake(): Promise<RuntimeCapabilities> {
    this.handshaking = true
    this.refused = false
    let answer: unknown
    let replaced = false
    try {
      for (;;) {
        await this.ensureStarted()
        const advertised = this.elicitation
        try {
          answer = await this.request("initialize", {
            protocolVersion: PROTOCOL_VERSION,
            // No fs and no terminal: Vibe reaches the workspace only through its own
            // contained tools (ARCHITECTURE §3.1). Form elicitation is advertised only
            // when this activation has OpenCode's own form surface to show it in
            // (§4.7), so Vibe's `ask_user_question` is enabled without a second UI.
            clientCapabilities: advertised ? { elicitation: { form: {} } } : {},
            clientInfo: CLIENT_INFO,
          })
          break
        } catch (error) {
          if (advertised) {
            this.elicitation = false
            // Only the runtime's own answer can be a refusal, and only a refusal is worth
            // another child: a transport failure is a child that ended, which its owner
            // retires and the next turn replaces (§3.1, §4.7).
            // SAFETY: the code the SDK copies onto a failure is its JSON-RPC number, and it is
            // read as `unknown` here — nothing that is not a finite number counts as an answer.
            const answer = error as { readonly code?: unknown }
            this.refused = Number.isFinite(answer.code)
          }
          // A refusal that left the connection open is retried on the same child; one that
          // ended it is a different answer, because a connection never reopens (§3.1).
          const ended = this.refused && !replaced && (await this.endedUnder())
          if (!ended) {
            if (!advertised) throw error
            continue
          }
          replaced = true
          await this.restart()
        }
      }
    } finally {
      this.handshaking = false
      // Whatever the handshake could not answer reaches the owner now, once: a child that
      // was replaced is not reported, because it was replaced rather than abandoned.
      if (this.tree.ended) this.exitHandler?.()
    }
    // The runtime's own answer decides what a prompt may carry (ARCHITECTURE §3.2).
    this.runtime = capabilitiesOf(answer)
    return this.runtime
  }

  /**
   * The child under this tree is running, or the spawn's failure is thrown with the
   * directory it could not start in. A request written to a child that never started
   * waits forever for an answer, so this comes before the handshake of every tree,
   * including one a retry has just replaced.
   */
  private async ensureStarted(): Promise<void> {
    try {
      await this.tree.started
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw new Error(sanitize(`vibe-agent: vibe-acp could not start in ${this.input.cwd}: ${reason}`, 600))
    }
  }

  /**
   * Whether the connection under this client has ended. A close that is already under way is
   * given one turn of the event loop to be seen: the request it rejects and the `closed`
   * promise it resolves come from the same event, and the promise is delivered second, so a
   * rejection can be read while the close that caused it is still unrecorded.
   */
  private async endedUnder(): Promise<boolean> {
    if (this.tree.ended) return true
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 0)
      timer.unref?.()
    })
    return this.tree.ended
  }

  /**
   * Ends the tree this client holds and starts one in its place, without the elicitation
   * capability. The close is bounded by `stop`, and a tree that cannot be proven gone refuses
   * the replacement instead of standing beside it (§3.5): containment is the one thing a
   * handshake retry may not soften.
   */
  private async restart(): Promise<void> {
    const previous = this.tree
    previous.listening = false
    try {
      previous.connection.close(new Error("vibe-acp was replaced after refusing the handshake"))
    } catch {
      // Already closed.
    }
    const teardown = await stop(previous.child)
    if (!teardown.confirmed) {
      throw new Error(
        sanitize(
          "vibe-acp: the child that refused the elicitation capability could not be confirmed gone " +
            `(${teardown.note ?? "the teardown reported no confirmation"}), so no replacement is started beside it.`,
          600,
        ),
      )
    }
    if (this.ending) throw new Error("vibe-acp was ended while its handshake was being retried")
    this.connect()
  }

  /**
   * Chooses whether this child's handshake advertises `elicitation.form`, and
   * answers whether it did. False after a runtime refused the capability: that
   * session has no native question tool, so its host `question` stays bridged.
   */
  advertiseElicitation(on: boolean): void {
    this.elicitation = on
    // Offering the capability is what a runtime can refuse, and the fallback is for a
    // refusal: a client that never put it in a handshake has no refund to ask for.
    if (on) this.offered = true
  }

  /** Whether this child's `initialize` advertised `elicitation.form` (§4.7). */
  elicitationOn(): boolean {
    return this.elicitation
  }

  /** What this child advertises; `initialize` must have run first. */
  get capabilities(): RuntimeCapabilities {
    return this.runtime
  }

  async newSession(step: StepKey, cwd: string, mcpServers: readonly McpServerEntry[] = []): Promise<SessionResponse> {
    return this.within(step, () => this.request("session/new", { cwd, mcpServers }))
  }

  /**
   * `session/load` (ARCHITECTURE §3.1): the same Vibe session reopened after a restart.
   * Vibe replays its history during this request, which is why the caller has to
   * suppress updates while it is in flight. The same `mcpServers` are declared
   * again, so a reloaded session gets the host tools back too.
   */
  async loadSession(
    step: StepKey,
    sessionId: string,
    cwd: string,
    mcpServers: readonly McpServerEntry[] = [],
  ): Promise<SessionResponse> {
    return this.within(step, () => this.request("session/load", { sessionId, cwd, mcpServers }))
  }

  /**
   * `session/fork` (ACP's unstable fork method, served by Vibe 3.2.0). The
   * optional message id is Vibe's own journal id for the user message to fork
   * through; omitting it copies the whole session.
   *
   * The boundary has to travel in `_meta`: ACP's `ForkSessionRequest` declares
   * only `sessionId`, `cwd`, the roots and the MCP servers, and Vibe's router
   * calls the handler with the model's own fields plus `field_meta` — an
   * unknown top-level `messageId` is dropped before `fork_session` can read it.
   * Vibe's `ForkSessionParams` does accept `messageId`, so the reserved
   * `_meta` bag is the one path that reaches `**kwargs` (acp/router.py
   * `_make_func`; vibe/acp/agent.py `ForkSessionParams`). Keep the top-level
   * field too for a runtime whose ACP schema starts carrying it.
   *
   * The fork is created and attached on this connection, so a caller that hands
   * it to another child releases it here with `closeSession` first.
   */
  async forkSession(
    step: StepKey,
    sessionId: string,
    cwd: string,
    messageId?: string,
    mcpServers: readonly McpServerEntry[] = [],
  ): Promise<SessionResponse> {
    const boundary = messageId === undefined ? undefined : { messageId, _meta: { messageId } }
    return this.within(step, () => this.request("session/fork", { sessionId, cwd, ...boundary, mcpServers }))
  }

  /**
   * Vibe's `rewind/to` extension: drop `messageId` and everything after it in
   * place, returning the removed user message. The wire name carries ACP's
   * extension prefix; Vibe's router strips it before matching `rewind/to`
   * (acp/router.py:174-178; vibe/acp/agent.py:1399-1400,1692-1718).
   * `restoreFiles` is false because OpenCode owns the workspace snapshot and
   * restores it itself; doing both would apply two different checkpoints to one
   * tree (vibe/acp/agent.py:1709 reads it, and restores nothing when it is false).
   */
  async rewindTo(step: StepKey, sessionId: string, messageId: string, restoreFiles = false): Promise<RewindResponse> {
    return this.within(step, () => this.request("_rewind/to", { sessionId, messageId, restoreFiles }))
  }

  /**
   * Releases a session from this child without deleting its journal. A forked
   * session belongs to the parent's connection until it is closed; the child
   * session's own `vibe-acp` then loads it by id. Vibe reports "Session is
   * already open" if that release is skipped.
   */
  async closeSession(step: StepKey, sessionId: string): Promise<void> {
    await this.within(step, () => this.request("session/close", { sessionId }))
  }

  /**
   * Vibe saves the choice to the `config.toml` all its processes share, and Windows refuses
   * to replace that file while another process is using it. Vibe does not try again, so a
   * save it reports as failed is sent again after a short wait; every other rejection is
   * thrown at once (ARCHITECTURE §3.2).
   */
  async setConfigOption(
    step: StepKey,
    sessionId: string,
    configId: string,
    value: string,
    wait: ConfigWait = {},
  ): Promise<SetConfigResponse> {
    return this.within(step, () => this.save(sessionId, configId, value, wait))
  }

  private async save(sessionId: string, configId: string, value: string, wait: ConfigWait): Promise<SetConfigResponse> {
    const signal = wait.signal ?? new AbortController().signal
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.request("session/set_config_option", { sessionId, configId, value })
      } catch (error) {
        const base = SAVE_RETRY_MS[attempt]
        // Vibe's own message only: the wrapped one also carries the child's stderr.
        if (base === undefined || !SAVE_FAILED.test(rawFailureMessage(error) ?? "")) throw error
        // Jitter, so processes that failed together do not come back together.
        const ms = Math.round(base * (0.75 + Math.random() / 2))
        wait.onRetry?.(attempt + 1, ms)
        if ((await sleep(ms, signal)) || wait.stopped?.()) throw error
      }
    }
  }

  async prompt(sessionId: string, content: ReadonlyArray<Record<string, unknown>>): Promise<PromptResponse> {
    return this.request("session/prompt", { sessionId, prompt: content })
  }

  /** Sends `/compact` held to the `compact` step's limit (§3.1, §3.3). */
  async compact(sessionId: string, content: ReadonlyArray<Record<string, unknown>>): Promise<PromptResponse> {
    return this.within("compact", () => this.prompt(sessionId, content))
  }

  /**
   * `_account/read`: the official extension, called before the first prompt and after a turn (§5).
   * The `_` is ACP's extension prefix, not part of the name Vibe matches.
   */
  async readAccount(sessionId: string): Promise<Record<string, unknown>> {
    return this.request("_account/read", { sessionId })
  }

  async cancel(sessionId: string): Promise<void> {
    if (!sessionId) return
    try {
      await this.tree.connection.agent.notify("session/cancel", { sessionId })
    } catch {
      // A cancelled turn is already being torn down; a failed notice changes
      // nothing about the teardown that follows.
    }
  }

  /**
   * Processes this child's tree still holds, or `undefined` when that cannot be
   * read — on POSIX, where there is no Job Object, and on Windows when the query
   * fails. `vibe-acp` itself is a member, so a settled cancel is clean only when
   * this is exactly `1` (ARCHITECTURE §3.5).
   */
  members(): number | undefined {
    return this.tree.job?.active()
  }

  /**
   * Terminates the whole tree now, without the stdin grace. Used when a cancel
   * leaves the child unsettled or a foreign member in its job; the next turn
   * respawns and `session/load`s.
   */
  terminate(): void {
    this.ending = true
    if (this.tree.job) {
      this.tree.job.terminate()
      return
    }
    const pid = this.tree.child.pid
    if (pid === undefined) return
    try {
      process.kill(-pid, "SIGKILL")
    } catch {
      // Already gone.
    }
  }

  /** Closes the connection and the child's whole tree. Bounded by `stop`. */
  async close(): Promise<Teardown> {
    this.ending = true
    try {
      this.tree.connection.close()
    } catch {
      // Already closed.
    }
    return stop(this.tree.child)
  }

  /**
   * One step held to its limit, whatever requests it makes (§3.1). A step that is not answered
   * in time may still be running in the child, so the child is ended and its owner told at once;
   * a handshake's owner hears of it from the failure itself.
   */
  private async within<T>(step: StepKey, work: () => Promise<T>): Promise<T> {
    try {
      return await bounded(step, this.input.limit?.(step), work(), undefined, this.input.onSlow)
    } catch (error) {
      if (error instanceof StepTimeout) {
        this.terminate()
        if (!this.handshaking) this.exitHandler?.()
      }
      throw error
    }
  }

  private async request<Response = unknown, Params = unknown>(method: string, params: Params): Promise<Response> {
    try {
      return await this.tree.connection.agent.request<Response, Params>(method, params)
    } catch (error) {
      throw translate(method, error, this.stderr())
    }
  }
}

/**
 * The trust statuses Vibe 3.2.0 reports for a session directory
 * (vibe/core/trusted_folders.py:33-36). A status outside this set is not one of them and
 * is read as no answer.
 */
export type WorkspaceTrust = "trusted" | "session" | "untrusted"

/** ACP's `_meta` bag as this plugin reads it: Vibe reports the directory's trust there. */
interface SessionMeta {
  readonly workspace_trust?: { readonly status?: unknown }
}

export interface SessionResponse {
  readonly sessionId: string
  readonly configOptions?: ReadonlyArray<ConfigOption> | null
  /** ACP's extension bag, unvalidated: `workspaceTrust` is what makes it speak (§3.2). */
  readonly _meta?: unknown
}

/** `rewind/to`'s answer: the user message it removed and the files it restored. */
export interface RewindResponse {
  readonly messageContent?: string
  readonly restoreErrors?: ReadonlyArray<string>
  readonly restoredPaths?: ReadonlyArray<string>
}

/**
 * `_meta.workspace_trust.status` from a `session/new` or `session/load` answer, when it is
 * one of the three Vibe reports, or `undefined` (ARCHITECTURE §3.2). Vibe builds the project
 * layer from a `trusted` cwd alone, so this is the only evidence the plugin can have that
 * Vibe read `<cwd>/AGENTS.md` itself; anything else — another status, a malformed bag, no
 * `_meta` at all — is not evidence, and the caller keeps the block.
 */
export function workspaceTrust(response: SessionResponse): WorkspaceTrust | undefined {
  // SAFETY: `_meta` is an untyped extension bag. A value that is not an object carries no
  // `workspace_trust`, and a property read on a primitive answers `undefined` rather than
  // throwing, so the narrow shape below is a claim about names alone — `status` stays
  // `unknown` and is narrowed by the comparison.
  const meta = response._meta as SessionMeta | null | undefined
  const status = meta?.workspace_trust?.status
  return status === "trusted" || status === "session" || status === "untrusted" ? status : undefined
}

/** How a config write's wait ends early, and who hears of a retry. */
export interface ConfigWait {
  readonly signal?: AbortSignal | undefined
  /** A stop the signal does not carry, read after each wait. */
  readonly stopped?: () => boolean
  readonly onRetry?: (attempt: number, delayMs: number) => void
}

/** `ConfigStorageError`'s words for a failed save (vibe/core/config/layer.py). */
const SAVE_FAILED = /cannot write config file/

/**
 * The waits between saves, each jittered by a quarter either way: under a second in all,
 * because a read-only `config.toml` fails with the same message and is refused after them.
 */
const SAVE_RETRY_MS = [50, 100, 200, 400]

export interface SetConfigResponse {
  readonly configOptions?: ReadonlyArray<ConfigOption> | null
}

export interface PromptResponse {
  readonly stopReason?: string
  readonly usage?: unknown
}

export interface ConfigOption {
  readonly id?: string
  readonly name?: string
  /** ACP's `thought_level`, `model`, `mode`, … (`@agentclientprotocol/sdk` v1 schema). */
  readonly category?: string
  readonly currentValue?: unknown
  readonly options?: ReadonlyArray<{
    readonly value?: string
    readonly name?: string
    /**
     * ACP's per-value extension bag, unvalidated: Vibe puts a model's own thinking levels
     * here (`thinking_levels`), so they are readable without switching to it
     * (vibe/acp/utils.py:190-208). The names are another process's input, so a reader
     * tells a name from whatever else arrives.
     */
    readonly _meta?: { readonly thinking_levels?: readonly unknown[] }
  }>
}

/**
 * The id the reasoning-level selector has in this snapshot (ARCHITECTURE §3.2). ACP
 * names the category `thought_level`, and Vibe 3.2.0 advertises it under a `thinking`
 * id (vibe/acp/utils.py:212-224); this build writes whatever id the snapshot actually
 * holds, so a rename cannot silently drop the selector — and a level the session
 * cannot write is refused by `verify`, never assumed.
 */
export function levelId(options: ReadonlyArray<ConfigOption>): string {
  const found = options.find((candidate) => candidate.category === "thought_level")
  return found?.id ?? "thinking"
}

/**
 * Vibe's raw RPC error message, kept beside the translated Error so `loadFailure` can
 * classify the rejection before sanitising and truncation (§3.1). Never logged or shown.
 */
const RAW_MESSAGES = new WeakMap<Error, string>()

/** The raw message Vibe's RPC error carried, before wrapping and truncation, if any. */
export function rawFailureMessage(error: unknown): string | undefined {
  return error instanceof Error ? RAW_MESSAGES.get(error) : undefined
}

/**
 * Every failure that reaches the user carries the method, a sanitised message and
 * (for setup problems) the one action that fixes it. Raw child output stays in the
 * bounded tail and never becomes the message itself.
 */
function translate(method: string, error: unknown, stderr = ""): Error {
  const value = error as { code?: number; message?: string; data?: unknown }
  const raw = typeof value?.message === "string" ? value.message : typeof error === "string" ? error : undefined
  const text = sanitizePreservingPaths(value?.message ?? error, 600)
  // The child's stderr is a log tail and takes no part: a sign-in word in it says nothing
  // about why this request failed.
  if (value?.code === UNAUTHENTICATED || /missing api key|not signed in|unauthorized|credential/i.test(text)) {
    const refusal = new AuthError(
      `Mistral Vibe is not signed in (${text}). Run the official setup once, then retry: ` +
        "`vibe --setup` (or `vibe` and /login). This provider never reads or copies credentials.",
    )
    return value?.code === undefined ? refusal : Object.assign(refusal, { code: value.code })
  }
  const suffix = text.length === 0 ? "" : `: ${text}`
  const detail = stderr.length === 0 ? "" : ` [stderr: ${stderr}]`
  const wrapped = new Error(sanitizePreservingPaths(`vibe-acp ${method} failed${suffix}${detail}`, 1_200))
  // The code is what `PRE_ADMISSION` and `refusedBeforeAdmission` read to decide whether a
  // turn ran. `error.data` is read by nothing, and the ACP SDK notes it can carry MCP
  // environment and header values, so it is never copied into an Error the host keeps.
  if (value?.code !== undefined) Object.assign(wrapped, { code: value.code })
  if (raw !== undefined) RAW_MESSAGES.set(wrapped, raw)
  return wrapped
}
