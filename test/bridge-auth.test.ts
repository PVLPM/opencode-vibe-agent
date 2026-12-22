// The bridge's authentication (ARCHITECTURE §4.6): the endpoint name is random and carries no
// secret, the token a session's bridge presents arrives in the environment of the MCP server
// entry — never in argv, which any process can read — and it is bound to that session, so a
// connection cannot name a session it was not issued for.

import { describe, expect, test } from "bun:test"
import { connect } from "node:net"
import { Bridge, type BridgeTransport, type McpServerEntry } from "../src/acp/bridge.ts"

const SCRIPT = "C:/plugin/src/bridge.mjs"

/** One bridge with a handler set the test can watch. */
async function started(): Promise<{
  bridge: Bridge
  heard: string[]
  tools: string[]
  stop: () => Promise<void>
}> {
  const heard: string[] = []
  const tools: string[] = []
  const bridge = new Bridge(
    { binary: "C:/node/node.exe", script: SCRIPT },
    {
      onHello: (sessionID: string, transport: BridgeTransport) => {
        heard.push(sessionID)
        transport.tools([{ name: "subagent" }])
      },
      onCall: () => {},
      onCancel: () => {},
      onClose: () => {},
    },
  )
  await bridge.start()
  return { bridge, heard, tools, stop: () => bridge.stop() }
}

/** The token the descriptor of one session carries. */
function tokenOf(entry: McpServerEntry): string | undefined {
  return entry.env.find((variable) => variable.name === "VIBE_AGENT_BRIDGE_TOKEN")?.value
}

/** One connection that records what it read, and whether the far end closed it. */
function open(path: string) {
  const socket = connect(path)
  socket.setEncoding("utf8")
  // Whole frames only: the plugin answers one line at a time, and the far end's close is
  // what tells a refused connection from one that is merely slow.
  let received = ""
  socket.on("data", (chunk) => {
    received += chunk
  })
  socket.on("error", () => {})
  const closed = new Promise<void>((resolve) => socket.on("close", () => resolve()))
  return { socket, lines: () => received.split("\n").slice(0, -1), closed }
}

describe("the bridge token", () => {
  test("it is bound to one session and never travels in argv or the endpoint name", async () => {
    const { bridge, heard, stop } = await started()
    try {
      const a = bridge.servers("session-a")[0]!
      const b = bridge.servers("session-b")[0]!
      const tokenA = tokenOf(a)!
      const tokenB = tokenOf(b)!
      expect(tokenA).toBeDefined()
      // A session's own token, and nothing shared between two of them.
      expect(tokenA).not.toBe(tokenB)
      for (const entry of [a, b]) {
        // The argv is public: process listings show it, and Vibe's descriptor cache keys on it.
        expect(entry.args.join(" ")).not.toContain(tokenOf(entry)!)
        expect(entry.args.some((arg) => arg.startsWith("--token="))).toBe(false)
      }
      // The endpoint name is random per generation and independent of the secret.
      expect(bridge.path).not.toContain(tokenA)
      expect(bridge.path).not.toContain(tokenB)
      expect(bridge.path).not.toContain(tokenA.slice(0, 8))

      // A connection that names another session while presenting this one's token is closed
      // before it is bound: it is never handed a tool list or a park.
      const forged = open(bridge.path)
      await new Promise<void>((resolve) => forged.socket.on("connect", () => resolve()))
      forged.socket.write(`${JSON.stringify({ kind: "hello", token: tokenA, session: "session-b", pid: 1 })}\n`)
      await forged.closed
      expect(heard).toEqual([])

      // The session's own token binds it, and the tool list follows.
      const real = open(bridge.path)
      await new Promise<void>((resolve) => real.socket.on("connect", () => resolve()))
      real.socket.write(`${JSON.stringify({ kind: "hello", token: tokenB, session: "session-b", pid: 1 })}\n`)
      const bound = await (async () => {
        for (let attempt = 0; attempt < 200; attempt += 1) {
          const line = real.lines().find((candidate) => candidate.includes('"tools"'))
          if (line !== undefined) return line
          await Bun.sleep(10)
        }
        return undefined
      })()
      expect(bound).toBeDefined()
      expect(heard).toEqual(["session-b"])
      real.socket.destroy()
      await real.closed
    } finally {
      await stop()
    }
  })

  test("each descriptor for a session is a new cache entry, with the token only in env", async () => {
    const { bridge, stop } = await started()
    try {
      const first = bridge.servers("session-a")[0]!
      const second = bridge.servers("session-a")[0]!
      expect(tokenOf(first)).toMatch(/^[0-9a-f]{64}$/)
      expect(tokenOf(second)).toBe(tokenOf(first))
      // Vibe keys its MCP descriptor cache on the command and argv, not on env values:
      // a second declaration of the same session must not resolve to the cached server.
      expect(second.args).not.toEqual(first.args)
      for (const entry of [first, second]) {
        expect(entry.args).toContain(`--socket=${bridge.path}`)
        expect(entry.args).toContain("--session=session-a")
        expect(entry.args.join(" ")).not.toContain(tokenOf(entry)!)
        expect(entry.args.some((arg) => arg.startsWith("--token="))).toBe(false)
      }
    } finally {
      await stop()
    }
  })

  test("a token that belongs to no session of this generation is refused too", async () => {
    const { bridge, heard, stop } = await started()
    try {
      const forged = open(bridge.path)
      await new Promise<void>((resolve) => forged.socket.on("connect", () => resolve()))
      // A hex digest of the right shape, issued by nobody.
      forged.socket.write(`${JSON.stringify({ kind: "hello", token: "0".repeat(64), session: "session-a" })}\n`)
      await forged.closed
      expect(heard).toEqual([])
      // A frame before `hello` has no session to bind to: it is dropped, never guessed.
      const early = open(bridge.path)
      await new Promise<void>((resolve) => early.socket.on("connect", () => resolve()))
      early.socket.write(`${JSON.stringify({ kind: "call", rpcId: "1", tool: "subagent", input: {} })}\n`)
      await Bun.sleep(50)
      expect(early.lines()).toEqual([])
      early.socket.destroy()
      await early.closed
    } finally {
      await stop()
    }
  })
})
