// The plugin side of the private host-tool bridge (ARCHITECTURE §4.6).
//
// One listener per plugin generation, on a local pipe whose name is random and
// carries no secret: a pipe name is listable, so anything it held would be
// public. Vibe spawns `bridge.mjs` for every session it opens with the
// descriptor `servers(sessionID)` builds, which passes the pipe path, the
// OpenCode session id and a fresh nonce in argv and the session's token in the
// environment of the entry. The token is an HMAC of that session id under this
// generation's own secret, so a connection can only speak for the session it
// was issued to; a connection that presents anything else is closed before it
// is bound. Every park remembers the transport it arrived on, so a closed
// transport fails exactly its own parks and nobody else's.
//
// The wire protocol is newline-delimited JSON (see `bridge.mjs`); this module
// owns only the transport and the descriptor, all decisions belong to
// `Sessions`. The handshake is what starts a session's tool list: once a
// connection has bound a session, the plugin writes the tools it advertises for
// that session back over the same pipe.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { lstatSync, mkdirSync, readdirSync, rmSync, unlinkSync, type Stats } from "node:fs"
import { connect, createServer, type Server, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { BRIDGE_PREFIX, BRIDGE_SERVER } from "../config.ts"
import { SWEEP_LIMIT } from "../temp.ts"

/**
 * The environment variable one session's bridge token travels in, inside the
 * `mcpServers` entry. Not argv: a process listing is public, and a local
 * process could read a token that identifies a session it does not own.
 */
export const BRIDGE_TOKEN_ENV = "VIBE_AGENT_BRIDGE_TOKEN"

/** How the bridge is run: a real JS runtime plus the shipped script. */
export interface BridgeOptions {
  /** `node` (or the test runtime) — the command Vibe spawns. */
  readonly binary: string
  /** Absolute path of `bridge.mjs`. */
  readonly script: string
  /** The endpoint's name; absent means a random one for this generation. */
  readonly name?: string
}

/**
 * The longest unix socket path this build writes: `sun_path` is 104 bytes with its NUL on
 * macOS, the shortest platform it runs on, so a path may use 103.
 */
export const SOCKET_PATH_MAX = 103

/** Where a socket goes when the platform's own temp directory is too deep for `sun_path`. */
const SHORT_TEMP = "/tmp"

/** How old an endpoint must be before a sweep looks at it at all (ARCHITECTURE §4.6). */
export const ENDPOINT_TTL_MS = 30 * 60 * 1000

/** How long one liveness probe may take before the endpoint is left alone for the next one. */
const PROBE_MS = 1_000

/** A generated name: `randomBytes(8)` as hex, so a name a caller chose is never a candidate. */
const ENDPOINT_FILE = /^vibe-agent-bridge-[0-9a-f]{16}\.sock$/
const ENDPOINT_DIRECTORY = /^vibe-agent-[0-9a-f]{16}$/

/** One leftover endpoint: the entry to remove, and the socket that says whether it may go. */
interface Leftover {
  readonly path: string
  readonly socket: string
}

/**
 * Removes the endpoints in `root` that belonged to a generation which is gone (§4.6).
 *
 * `root` is the directory this bridge binds in — `dirname` of the socket path, or the parent
 * of the private directory the too-deep-path form uses — so an activation sweeps only the
 * place its own leftovers can be. An entry is a candidate by shape and age; whether it is
 * *stale* is a connection attempt, because a generation that has been up for hours is exactly
 * as old as a crashed one and unlinking its socket would refuse every session it opens next.
 * At most `SWEEP_LIMIT` are probed in one activation, the same bound the scratch sweep uses,
 * and nothing here throws: a leftover is not a reason to refuse an activation that serves
 * every turn (§2.4).
 */
export async function sweepStaleEndpoints(root: string, now = Date.now()): Promise<void> {
  // A named pipe disappears with its last handle: on Windows there is nothing to sweep.
  if (process.platform === "win32") return
  const leftovers = leftoversIn(root, now)
  if (leftovers.length === 0) return
  // Probed together, so one activation waits at most one probe's timeout for all of them.
  const answers = await Promise.all(leftovers.map((entry) => alive(entry.socket)))
  for (const [index, entry] of leftovers.entries()) {
    if (answers[index] === true) continue
    try {
      rmSync(entry.path, { recursive: true, force: true })
    } catch {
      // Another process removed it first, or it is locked: the next sweep asks again.
    }
  }
}

/** The entries in `root` that could be a dead endpoint, at most `SWEEP_LIMIT` of them. */
function leftoversIn(root: string, now: number): Leftover[] {
  let names: string[]
  try {
    names = readdirSync(root)
  } catch {
    // Unreadable is not this activation's problem: nothing here can be proven abandoned.
    return []
  }
  const horizon = now - ENDPOINT_TTL_MS
  const uid = process.getuid?.()
  const found: Leftover[] = []
  for (const name of names) {
    if (found.length >= SWEEP_LIMIT) break
    // Two shapes: the socket itself, and the private directory the short-path form binds in.
    const directory = ENDPOINT_DIRECTORY.test(name)
    if (!directory && !ENDPOINT_FILE.test(name)) continue
    const path = join(root, name)
    let entry: Stats
    try {
      entry = lstatSync(path)
    } catch {
      continue
    }
    // `lstat` does not follow, so a link is skipped rather than entered, and only a socket is
    // this plugin's to remove: a plain file wearing the name is somebody else's.
    if (entry.isSymbolicLink()) continue
    if (directory ? !entry.isDirectory() : !entry.isSocket()) continue
    if (entry.mtimeMs > horizon) continue
    // On a shared `/tmp` the name is claimable by anyone; another account's entry is not ours.
    if (uid !== undefined && entry.uid !== uid) continue
    found.push({ path, socket: directory ? join(path, "s.sock") : path })
  }
  return found
}

/**
 * Whether a generation still answers at `socket`.
 *
 * Three answers, and the third is the reason this is not a bare `connect`: a connection that
 * is established means the generation is running; `ECONNREFUSED` or `ENOENT` means nothing is
 * listening; neither within `PROBE_MS` means this probe cannot tell, so the endpoint is
 * treated as alive and the next activation asks again.
 */
function alive(socket: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = connect(socket)
    let settled = false
    const settle = (answer: boolean) => {
      if (settled) return
      settled = true
      probe.destroy()
      resolve(answer)
    }
    probe.once("connect", () => settle(true))
    probe.once("error", () => settle(false))
    probe.setTimeout(PROBE_MS, () => settle(true))
  })
}

/** Where one bridge listens, and the private directory the socket needs first. */
export interface BridgeEndpoint {
  readonly path: string
  /** A directory that must exist, mode 0700, before the socket is bound and after it closes. */
  readonly directory?: string
}

/**
 * The endpoint for one generation (ARCHITECTURE §4.6). Windows takes a named pipe, which
 * has no path limit. Elsewhere the socket goes under the platform's temp directory when the
 * whole path fits `sun_path`, and otherwise under `/tmp` — always short enough — inside a
 * directory only this user can enter, because `/tmp` itself is shared. The limit is in
 * bytes: a non-ASCII temp directory is measured the way the kernel measures it.
 */
export function bridgeEndpoint(platform: NodeJS.Platform, temp: string, name: string): BridgeEndpoint {
  if (platform === "win32") return { path: `\\\\.\\pipe\\vibe-agent-bridge-${name}` }
  const trimmed = temp.endsWith("/") ? temp.slice(0, -1) : temp
  const nested = `${trimmed}/vibe-agent-bridge-${name}.sock`
  if (Buffer.byteLength(nested) <= SOCKET_PATH_MAX) return { path: nested }
  const directory = `${SHORT_TEMP}/vibe-agent-${name}`
  return { path: `${directory}/s.sock`, directory }
}

/** One `tools/call` the bridge parked. */
export interface BridgeCall {
  readonly rpcId: string
  readonly tool: string
  readonly input: unknown
}

/** One tool a session advertises to Vibe: what the host passes, nothing more. */
export interface BridgeTool {
  readonly name: string
  readonly description?: string
  readonly inputSchema?: unknown
}

/** One content block of an MCP result: text, or an image Vibe can take. */
export type BridgeBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string }

export type BridgeContent = ReadonlyArray<BridgeBlock>

/**
 * What the plugin answers a parked call with: an MCP result, never a JSON-RPC
 * error. `ok: false` must carry `isError: true` — the union makes a refusal that
 * omits it a compile error, so no reply site can write one as a success.
 */
export type BridgeResult =
  | { readonly ok: true; readonly content: BridgeContent }
  | { readonly ok: false; readonly isError: true; readonly content: BridgeContent }

/** The connection one bridge process holds to this plugin. */
export interface BridgeTransport {
  /** Answers one parked `tools/call` this transport carried. */
  readonly reply: (rpcId: string, result: BridgeResult) => void
  /** The tools this session advertises, sent once the connection has said hello. */
  readonly tools: (list: ReadonlyArray<BridgeTool>) => void
  /** Opaque identity, so a close fails only this transport's parks. */
  readonly id: object
}

export interface BridgeHandlers {
  /** The handshake bound a session: this is what it advertises to that bridge. */
  onHello(sessionID: string, transport: BridgeTransport): void
  onCall(sessionID: string, call: BridgeCall, transport: BridgeTransport): void
  onCancel(sessionID: string, rpcId: string): void
  onClose(transport: BridgeTransport): void
}

/** The `mcpServers` entry shape ACP carries on `session/new` and `session/load`. */
export interface McpServerEntry {
  readonly name: string
  readonly command: string
  readonly args: string[]
  readonly env: ReadonlyArray<{ readonly name: string; readonly value: string }>
}

export class Bridge {
  private server?: Server
  private readonly sockets = new Set<Socket>()
  private listening?: Promise<void>
  /**
   * This generation's key for the per-session tokens. It never leaves the
   * process: what a bridge child receives is an HMAC of one session id under it.
   */
  private readonly secret = randomBytes(32)
  /** The endpoint's own name, random per generation and independent of the secret. */
  private readonly name: string
  /** Where this generation listens; fixed for the life of the instance. */
  private readonly endpoint: BridgeEndpoint
  readonly options: BridgeOptions
  private readonly handlers: BridgeHandlers

  constructor(options: BridgeOptions, handlers: BridgeHandlers) {
    this.options = options
    this.handlers = handlers
    // Named in the constructor body: `options` is a constructor parameter, and a
    // field initializer would run before the body assigns it.
    this.name = options.name ?? randomBytes(8).toString("hex")
    this.endpoint = bridgeEndpoint(process.platform, tmpdir(), this.name)
  }

  /** The pipe path: a named pipe on Windows, a unix socket elsewhere. */
  get path(): string {
    return this.endpoint.path
  }

  /**
   * The token one session's bridge presents: HMAC-SHA256 of its id under this
   * generation's secret. Two sessions never share one, and a connection that
   * names a session it has no token for cannot be bound to it.
   */
  tokenFor(sessionID: string): string {
    return createHmac("sha256", this.secret).update(sessionID).digest("hex")
  }

  /** Whether `presented` is the token issued to `sessionID`, compared in constant time. */
  private presents(presented: string, sessionID: string): boolean {
    const expected = this.tokenFor(sessionID)
    if (presented.length !== expected.length) return false
    return timingSafeEqual(Buffer.from(presented, "utf8"), Buffer.from(expected, "utf8"))
  }

  /**
   * The wire prefix Vibe gives this server's tools: `mcp_<sanitised name>.`.
   * Vibe sanitises the server name (non-alphanumerics become `_`), which the
   * permission relay matches against the announced tool name.
   */
  get prefix(): string {
    return `${BRIDGE_PREFIX}.`
  }

  /**
   * The descriptor Vibe spawns for one OpenCode session. The session id is in
   * argv, so every park that arrives over the spawned bridge binds to the
   * session that opened it — never to a "newest" one. The endpoint name is
   * random per generation and in argv as well, so a reloaded plugin always gets
   * a fresh spawn instead of a cached descriptor; the token is not in argv but
   * in the entry's environment, where a process listing cannot read it.
   *
   * Vibe keys its descriptor cache on the command and args (environment names
   * only, never the token value), and a cache hit answers the tools without
   * spawning the stdio server (ARCHITECTURE §4.6). A `session/load` or idle
   * reopen in this same generation would otherwise reuse the descriptor from
   * the first open, never start `bridge.mjs`, and leave the plugin waiting for
   * a `hello` that cannot arrive. Every call therefore adds a fresh public
   * nonce to argv; `bridge.mjs` ignores it, and the token stays in the env.
   */
  servers(sessionID: string): McpServerEntry[] {
    return [
      {
        name: BRIDGE_SERVER,
        command: this.options.binary,
        args: [
          this.options.script,
          `--socket=${this.path}`,
          `--session=${sessionID}`,
          `--open=${randomBytes(8).toString("hex")}`,
        ],
        env: [{ name: BRIDGE_TOKEN_ENV, value: this.tokenFor(sessionID) }],
      },
    ]
  }

  /** Binds the listener; a failure rejects and fails activation loudly. */
  /**
   * Binds the listener. A failure rejects with the platform's own error, and the caller
   * decides what a bridge it cannot have means (ARCHITECTURE §2.4): the transport itself
   * has no way to serve host tools without an endpoint.
   */
  start(): Promise<void> {
    this.listening ??= (async () => {
      // The endpoint this generation will bind is not on disk yet, so the sweep sees only what
      // an earlier generation left: one place, this bridge's own directory (§4.6).
      const root = dirname(this.endpoint.directory ?? this.path)
      await sweepStaleEndpoints(root)
      const directory = this.endpoint.directory
      if (directory !== undefined) {
        // Exclusive and private: an existing directory is somebody else's, and `/tmp` is
        // shared. Either it is created 0700 here or the listen below never happens.
        mkdirSync(directory, { mode: 0o700 })
      }
      const server = createServer((socket) => this.accept(socket))
      try {
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject)
          server.listen(this.path, () => {
            server.removeListener("error", reject)
            resolve()
          })
        })
      } catch (error) {
        discard(this.endpoint)
        throw error
      }
      this.server = server
    })()
    return this.listening
  }

  private accept(socket: Socket): void {
    this.sockets.add(socket)
    const transport: BridgeTransport = {
      id: socket,
      tools: (list) => {
        try {
          socket.write(JSON.stringify({ kind: "tools", tools: list }) + "\n")
        } catch {
          // Already closed; the handshake answers an empty list and no park is involved.
        }
      },
      reply: (rpcId, result) => {
        try {
          socket.write(
            JSON.stringify({
              kind: "result",
              rpcId,
              ok: result.ok,
              // The union guarantees ok:false carries isError:true, so the wire
              // never holds a refusal a peer could read as a success.
              ...(result.ok ? {} : { isError: true }),
              content: result.content,
            }) + "\n",
          )
        } catch {
          // Already closed; the close handler fails the parks.
        }
      },
    }
    let sessionID: string | undefined
    let buffer = ""
    socket.setEncoding("utf8")
    socket.on("data", (chunk) => {
      buffer += chunk
      let index
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (line.length === 0) continue
        let frame: Record<string, unknown>
        try {
          frame = JSON.parse(line) as Record<string, unknown>
        } catch {
          continue
        }
        if (frame.kind === "hello") {
          // The token is bound to the session it names: one issued for another
          // session, or for none, closes the connection before it binds. Both values
          // arrive as JSON, and only a string can carry an issued token, so the
          // comparison runs on their text form: anything else simply fails to match.
          const named = frame.session === undefined || frame.session === null ? "" : String(frame.session)
          const presented = frame.token === undefined || frame.token === null ? "" : String(frame.token)
          if (named.length === 0 || !this.presents(presented, named)) {
            socket.destroy()
            return
          }
          sessionID = named
          this.handlers.onHello(named, transport)
          continue
        }
        // A frame before `hello` has no session to bind a call to, so it is
        // dropped — fail-closed, never guessed onto another session.
        if (sessionID === undefined) continue
        if (frame.kind === "call" && frame.rpcId !== undefined) {
          this.handlers.onCall(
            sessionID,
            {
              rpcId: String(frame.rpcId),
              tool: typeof frame.tool === "string" ? frame.tool : "",
              input: frame.input,
            },
            transport,
          )
          continue
        }
        if (frame.kind === "cancel" && frame.rpcId !== undefined) {
          this.handlers.onCancel(sessionID, String(frame.rpcId))
        }
      }
    })
    const close = () => {
      if (!this.sockets.delete(socket)) return
      this.handlers.onClose(transport)
    }
    socket.on("close", close)
    socket.on("error", () => {})
  }

  /** Closes every connection and the listener, then removes what the socket left behind. */
  async stop(): Promise<void> {
    const sockets = [...this.sockets]
    this.sockets.clear()
    for (const socket of sockets) {
      try {
        socket.destroy()
      } catch {
        // Already gone.
      }
    }
    const server = this.server
    this.server = undefined
    if (server === undefined) {
      discard(this.endpoint)
      return
    }
    await new Promise<void>((resolve) => server.close(() => resolve()))
    discard(this.endpoint)
  }
}

/**
 * Removes the socket file and the private directory this bridge created, on a clean stop.
 * A crash leaves them behind until the next activation's sweep reaches them
 * (`sweepStaleEndpoints`), which is why the sweep is judged by liveness rather than age. The
 * socket file is the platform's to unlink; a named pipe disappears with its last handle.
 */
function discard(endpoint: BridgeEndpoint): void {
  if (process.platform === "win32") return
  try {
    unlinkSync(endpoint.path)
  } catch {
    // Never bound, or already gone.
  }
  if (endpoint.directory === undefined) return
  try {
    rmSync(endpoint.directory, { recursive: true, force: true })
  } catch {
    // Already removed.
  }
}
