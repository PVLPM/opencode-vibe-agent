// The endpoints a host that crashed left behind (ARCHITECTURE §4.6, §3.7).
//
// A unix socket outlives the process that bound it. `discard` removes it on a clean stop, so
// one that is still there belongs to a crash, a `kill -9` or a power cut — and because the
// name is random per generation, nothing would ever reach that file again. It sits in the
// shared temp directory for as long as the machine lives, one per crash.
//
// A sweep may only remove what nothing answers on. Two OpenCode processes run at the same
// time and a generation that has been up for hours is not stale: its socket file is exactly
// as old as a dead one, and unlinking it would refuse every new session that process opens
// (`connect` to a removed name fails, while the listener itself keeps running). The probe is
// therefore the decision, not the age. The age only keeps a freshly bound endpoint out of
// the list a sweep looks at, and the entry's owner keeps another account's out of it.

import { describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Bridge, ENDPOINT_TTL_MS, bridgeEndpoint, sweepStaleEndpoints } from "../src/acp/bridge.ts"

const WINDOWS = process.platform === "win32"

/** Generated endpoint names: 8 random bytes as hex, which is the shape a sweep recognises. */
const DEAD = "0000000000000001"
const LIVE = "0000000000000002"
const PLAIN = "0000000000000003"
const OTHER = "fedcba9876543210"
const FRESH = "0123456789abcdef"

/**
 * The fixture's listener, run as a child: bind the path it was given, say so, and wait to be
 * killed. Its own cleanup never runs, which is what leaves the file behind.
 */
const LISTENER =
  'const server = require("node:net").createServer(); ' +
  'server.listen(process.argv.at(-1), () => process.stdout.write("ok")); ' +
  'setInterval(() => {}, 1_000)'

/** A directory of this test's own, for fixtures no sweep is meant to reach. */
function own(): string {
  return mkdtempSync(join(tmpdir(), "vibe-endpoint-"))
}

/** Every name in a directory, sorted, so a case can state what the sweep left. */
function entries(directory: string): string[] {
  return readdirSync(directory).sort()
}

/**
 * What a socket nobody listens on looks like, the way a crash leaves one: a child binds it
 * and is killed before it can clean up. Closing a listener in this process leaves nothing to
 * sweep, because Bun unlinks a unix socket's file when the server closes — which is exactly
 * the difference between a clean stop and the crash these cases are about — and a fixture
 * that quietly created no file would let every case below pass without proving anything.
 */
async function deadSocket(path: string): Promise<void> {
  const child = spawn(process.execPath, ["-e", LISTENER, path], { stdio: ["ignore", "pipe", "ignore"] })
  await new Promise<void>((resolve, reject) => {
    child.stdout?.setEncoding("utf8")
    child.stdout?.once("data", () => resolve())
    child.once("exit", () => reject(new Error("the fixture's listener exited before it bound")))
  })
  child.kill("SIGKILL")
  await new Promise<void>((resolve) => child.once("exit", () => resolve()))
  expect(lstatSync(path).isSocket()).toBe(true)
}

/** A listener that is still up, and what takes it down. */
async function liveSocket(path: string): Promise<() => Promise<void>> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(path, () => resolve()))
  return async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

/** An entry older than the horizon: whatever bound it is long gone by now. */
function aged(path: string): void {
  const past = new Date(Date.now() - ENDPOINT_TTL_MS - 60_000)
  utimesSync(path, past, past)
}

describe.skipIf(WINDOWS)("the endpoints an earlier generation left behind", () => {
  test("a socket nobody answers on goes, and one that answers stays", async () => {
    const directory = own()
    const dead = join(directory, `vibe-agent-bridge-${DEAD}.sock`)
    const live = join(directory, `vibe-agent-bridge-${LIVE}.sock`)
    try {
      await deadSocket(dead)
      aged(dead)
      const stop = await liveSocket(live)
      try {
        aged(live)

        await sweepStaleEndpoints(directory)

        // Two endpoints of the same age: only whether each answers tells them apart.
        expect(entries(directory)).toEqual([`vibe-agent-bridge-${LIVE}.sock`])
      } finally {
        await stop()
      }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test("a private directory and the socket inside it go together", async () => {
    const directory = own()
    // The short-path form: `/tmp/vibe-agent-<name>/s.sock`, created 0700 by `start`.
    const abandoned = join(directory, `vibe-agent-${DEAD}`)
    const empty = join(directory, `vibe-agent-${LIVE}`)
    try {
      mkdirSync(abandoned, { mode: 0o700 })
      await deadSocket(join(abandoned, "s.sock"))
      // Binding the socket inside moved the directory's mtime, and the directory's own age is
      // what a sweep judges — it is the instant the generation started, whatever became of the
      // socket file afterwards.
      aged(abandoned)
      aged(join(abandoned, "s.sock"))
      // A directory with no socket at all is the same leftover: nothing can be listening.
      mkdirSync(empty, { mode: 0o700 })
      aged(empty)

      await sweepStaleEndpoints(directory)

      expect(entries(directory)).toEqual([])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test("a fresh endpoint, a name this build never generates and a plain file are left alone", async () => {
    const directory = own()
    const fresh = join(directory, `vibe-agent-bridge-${FRESH}.sock`)
    const chosen = join(directory, `vibe-agent-bridge-${PLAIN}.sock`)
    const foreign = join(directory, "somebody-elses.sock")
    try {
      // Recent, so its age alone keeps it out of the sweep even though nothing answers.
      await deadSocket(fresh)
      // A file where a socket would be: the marker is not this plugin's to remove.
      writeFileSync(chosen, "", "utf8")
      aged(chosen)
      // A name no generation this build creates, so its age is no evidence about it.
      await deadSocket(foreign)
      aged(foreign)

      await sweepStaleEndpoints(directory)

      expect(entries(directory)).toEqual([`vibe-agent-bridge-${PLAIN}.sock`, `vibe-agent-bridge-${FRESH}.sock`, "somebody-elses.sock"].sort())
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe.skipIf(WINDOWS)("a bridge that starts", () => {
  test("it sweeps the directory it binds in, before it binds", async () => {
    // Under `/tmp` when the temp directory is too long for a socket path, as `bun test` makes it on macOS.
    const endpoint = bridgeEndpoint(process.platform, tmpdir(), FRESH)
    const stale = join(dirname(endpoint.directory ?? endpoint.path), `vibe-agent-bridge-${OTHER}.sock`)
    const bridge = new Bridge(
      { binary: "node", script: "/plugin/src/bridge.mjs", name: FRESH },
      { onHello: () => {}, onCall: () => {}, onCancel: () => {}, onClose: () => {} },
    )
    try {
      await deadSocket(stale)
      aged(stale)

      await bridge.start()

      expect(lstatSync(stale, { throwIfNoEntry: false })).toBeUndefined()
      // The endpoint this generation bound sits in the same directory: a sweep runs before
      // the listen, never after it.
      expect(lstatSync(bridge.path).isSocket()).toBe(true)
    } finally {
      await bridge.stop()
      rmSync(stale, { force: true })
    }
  })
})
