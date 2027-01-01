// The private host-tool bridge: a short-lived stdio MCP server that Vibe spawns
// because the plugin declares it in `session/new` / `session/load` `mcpServers`.
//
// Its tool list comes from the plugin, never from this file: OpenCode passes the
// provider the tools of the session, and the plugin answers its `hello` with
// exactly the set it advertises for that session — Vibe's native duplicates and
// provider-owned tools already removed. Those tools keep their real native names
// and schemas, so Vibe's model calls them like any other tool. A `tools/call` is
// NEVER answered here: it is parked and sent to the plugin over a local pipe
// (argv `--socket`), which makes OpenCode execute the real native tool canonically
// and sends the correlated result back. Denials and refusals come back as an MCP
// *result* with `isError: true` — never a JSON-RPC error, which Vibe would flatten
// into an indistinguishable `mcp_transport_failed` and drop the text.
//
// The pipeline is authenticated by the token in `VIBE_AGENT_BRIDGE_TOKEN`, put
// there by the descriptor's `env`: it is HMAC-SHA256 of this session's id under a
// secret only the plugin holds, so the plugin binds the connection to that one
// session and closes it on any other. It is never in argv, which process listings
// show, and the pipe name is random and carries no secret at all.
//
// Frames on the plugin pipe are newline-delimited JSON:
//   bridge -> plugin: { kind: "hello", token, session, pid }
//                     { kind: "call", rpcId, tool, input }
//                     { kind: "cancel", rpcId }        (Vibe's notifications/cancelled)
//   plugin -> bridge: { kind: "tools", tools: [{ name, description?, inputSchema? }] }
//                     { kind: "result", rpcId, ok, isError?, content: [{ type: "text", text }
//                       | { type: "image", data, mimeType }] }
//                     (only an explicit `ok: true` is a success: a frame that omits
//                      `ok`, or carries it as a non-boolean, is answered as a refusal)
//
// Usage: VIBE_AGENT_BRIDGE_TOKEN=<token> node bridge.mjs --socket=<pipe> --session=<opencodeSessionID> [--open=<nonce>]
// (`--open` is ignored here; a fresh nonce per declaration keeps Vibe's descriptor cache from reusing an earlier spawn.)

import fs from "node:fs"
import net from "node:net"
import process from "node:process"

function arg(name) {
  const prefix = `--${name}=`
  for (const entry of process.argv.slice(2)) {
    if (entry.startsWith(prefix)) return entry.slice(prefix.length)
  }
  return undefined
}

const SOCKET = arg("socket")
const TOKEN = process.env.VIBE_AGENT_BRIDGE_TOKEN
const SESSION = arg("session")

// The identity this server reports is the package it ships in: a release bump is the
// only edit, so the wire can never claim a version the manifest does not.
const VERSION = (() => {
  try {
    const manifest = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"))
    return typeof manifest.version === "string" ? manifest.version : "0.0.0"
  } catch {
    return "0.0.0"
  }
})()

// ---- The plugin pipe -----------------------------------------------------------

let socket
let connected = false
const parked = new Map() // string rpcId -> true

// ---- The tools this session advertises ----------------------------------------
//
// Sent by the plugin as soon as the pipe connects, because only the plugin knows what
// OpenCode passed the provider for this session. Vibe asks `tools/list` once per
// connection and never re-lists (it does not handle `notifications/tools/list_changed`),
// so this is the whole exposure of one session. A list that never arrives is answered
// empty, never held forever. The hold is long because a plugin whose event loop is busy
// while a child opens still sends it, and is short of Vibe's 30 s startup timeout.
let tools = null
const heldLists = []
let holdTimer
const HOLD_MS = 20_000
// Set once no list can come any more, so nothing is held for one.
let gone = false

const answerList = (id) => {
  write({ jsonrpc: "2.0", id, result: { tools: tools ?? [] } })
}

const releaseLists = () => {
  clearTimeout(holdTimer)
  holdTimer = undefined
  for (const id of heldLists.splice(0)) answerList(id)
}

// An expired hold costs this Vibe session every tool, and Vibe never re-lists: one line on
// stderr — which the host captures — is the only trace the loss would otherwise leave.
const expireLists = () => {
  if (heldLists.length === 0) return
  process.stderr.write(
    `bridge: the plugin sent no tool list within ${HOLD_MS} ms, so tools/list was answered empty and this session has no bridged tools\n`,
  )
  releaseLists()
}

const sendToPlugin = (frame) => {
  if (socket && connected) {
    try {
      socket.write(JSON.stringify(frame) + "\n")
    } catch {
      // The plugin is gone; the close handler answers every park.
    }
  }
}

const answerPark = (rpcId, result) => {
  const id = parked.get(rpcId)
  parked.delete(rpcId)
  if (id === undefined) return
  // Only an explicit `ok: true` is a success: a frame that omits `ok`, or carries
  // it as a non-boolean, is a refusal even when the peer also forgets `isError`, so
  // no non-conforming result can surface as a success-shaped MCP result.
  write({
    jsonrpc: "2.0",
    id,
    result: {
      content: result.content,
      ...(result.ok !== true || result.isError === true ? { isError: true } : {}),
    },
  })
}

if (SOCKET) {
  socket = net.connect(SOCKET)
  socket.setEncoding("utf8")
  let buffer = ""
  socket.on("connect", () => {
    connected = true
    sendToPlugin({ kind: "hello", token: TOKEN, session: SESSION, pid: process.pid })
  })
  socket.on("data", (chunk) => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line.length === 0) continue
      let frame
      try {
        frame = JSON.parse(line)
      } catch {
        continue
      }
      if (frame?.kind === "tools") {
        tools = Array.isArray(frame.tools) ? frame.tools : []
        releaseLists()
        continue
      }
      if (frame?.kind === "result" && frame.rpcId !== undefined) answerPark(String(frame.rpcId), frame)
    }
  })
  const lost = () => {
    gone = true
    if (!connected) {
      process.stderr.write("bridge: could not connect to the plugin, so tools/list is answered empty\n")
      releaseLists()
      return
    }
    connected = false
    // No list is coming from a dead plugin: a held `tools/list` is answered empty.
    releaseLists()
    // The plugin is gone: every parked call dies with it, and no caller is left
    // to receive a result, so each one is answered as a failed MCP result.
    for (const rpcId of [...parked.keys()]) {
      answerPark(rpcId, {
        content: [
          {
            type: "text",
            text: "vibe-agent: the plugin connection closed before the bridged call was answered, so it was abandoned and nothing may have run.",
          },
        ],
        isError: true,
      })
    }
    // Left running it would refuse every later call, while Vibe starts a new server at the next
    // call after this one exits. Vibe sends a call still unanswered at that exit again, which is
    // why each was answered above; the exit waits for those answers to leave.
    process.stdout.write("", () => process.exit(0))
  }
  // A failed connect closes too.
  socket.on("close", lost)
  socket.on("error", () => {})
} else {
  process.stderr.write("bridge: --socket is required\n")
}

// ---- stdio MCP (newline-delimited JSON-RPC 2.0) --------------------------------

const write = (body) => {
  process.stdout.write(JSON.stringify(body) + "\n")
}

async function handle(message) {
  if (message.id === undefined) {
    // A notification. Vibe's courtesy cancel for an abandoned call is forwarded
    // so the plugin can fail the park instead of waiting for a result.
    if (message.method === "notifications/cancelled") {
      const requestId = message.params?.requestId
      if (requestId !== undefined && parked.has(String(requestId))) sendToPlugin({ kind: "cancel", rpcId: String(requestId) })
    }
    return
  }
  const id = message.id
  switch (message.method) {
    case "initialize":
      return write({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: typeof message.params?.protocolVersion === "string" ? message.params.protocolVersion : "2025-06-18",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "opencode-host-bridge", version: VERSION },
        },
      })
    case "ping":
      return write({ jsonrpc: "2.0", id, result: {} })
    case "tools/list":
      // The plugin's list is the answer. Until it arrives, the request is held for a
      // bounded time and then answered empty — Vibe never gets a list it did not ask for.
      if (tools !== null || gone) return answerList(id)
      heldLists.push(id)
      if (holdTimer === undefined) holdTimer = setTimeout(expireLists, HOLD_MS)
      return
    case "tools/call": {
      const name = String(message.params?.name ?? "")
      if (tools !== null && !tools.some((tool) => tool.name === name)) {
        // A name this session never advertised is refused as an MCP *result*: a JSON-RPC
        // error becomes `mcp_transport_failed` in Vibe and its text is dropped, so the
        // model would learn nothing (ARCHITECTURE §4.6). The name is model-supplied, and
        // it is the only part of this line the plugin did not write itself.
        return write({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: `vibe-agent: there is no tool "${name.slice(0, 64)}" here, so nothing ran. Use one of: ${tools.map((tool) => tool.name).join(", ")}.`,
              },
            ],
            isError: true,
          },
        })
      }
      if (!connected) {
        // Fail closed: without the plugin there is nobody to execute the native
        // tool, so the call is refused as an MCP result, never a JSON-RPC error.
        return write({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: "vibe-agent: the bridge is not connected to the plugin, so the bridged call was refused and nothing ran." }],
            isError: true,
          },
        })
      }
      const rpcId = String(id)
      parked.set(rpcId, id)
      sendToPlugin({ kind: "call", rpcId, tool: name, input: message.params?.arguments ?? {} })
      return
    }
    default:
      return write({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${String(message.method)}` } })
  }
}

let stdinBuffer = ""
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => {
  stdinBuffer += chunk
  let index
  while ((index = stdinBuffer.indexOf("\n")) >= 0) {
    const line = stdinBuffer.slice(0, index).trim()
    stdinBuffer = stdinBuffer.slice(index + 1)
    if (line.length === 0) continue
    let message
    try {
      message = JSON.parse(line)
    } catch {
      continue
    }
    void handle(message)
  }
})

// EOF means Vibe closed the MCP connection: the plugin sees the pipe close and
// abandons every park, so nothing whose caller is gone can ever run.
process.stdin.on("end", () => {
  process.exit(0)
})
process.stdin.on("error", () => {})
