// The step limits of `vibe-agent.json` (ARCHITECTURE §3.12): what the `timeouts` object may
// say, and that the file is read again for every limit asked for.

import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { parseSettings, readSettings, type ParsedSettings } from "../src/settings.ts"
import { parseTimeouts, TIMEOUT_DEFAULTS, Timeouts } from "../src/timeouts.ts"

const DEFAULTS = {
  start: 180,
  load: 300,
  settings: 60,
  history: 120,
  discovery: 600,
  compact: 0,
  reply: 0,
  setupNotice: 60,
  compactNotice: 300,
  replyNotice: 600,
  toolNotice: 600,
}

describe("the timeouts object", () => {
  test("the defaults", () => {
    expect(TIMEOUT_DEFAULTS).toEqual(DEFAULTS)
  })

  test("every key is read, up to a day", () => {
    const all = Object.fromEntries(Object.keys(DEFAULTS).map((key) => [key, 86400]))
    expect(parseTimeouts(all)).toEqual({ values: all, warnings: [] })
  })

  test("each wrong entry is dropped alone", () => {
    expect(parseTimeouts({ load: 5, start: -1, reply: 1.5, compact: 86401, nope: 1 })).toEqual({
      values: { load: 5 },
      warnings: [
        '"timeouts.start" must be a whole number of seconds from 0 to 86400, so it is ignored',
        '"timeouts.reply" must be a whole number of seconds from 0 to 86400, so it is ignored',
        '"timeouts.compact" must be a whole number of seconds from 0 to 86400, so it is ignored',
        'unknown key "timeouts.nope" is ignored',
      ],
    })
  })

  test.each([5, "180", [1], false])("%p is not an object: one warning", (raw) => {
    expect(parseTimeouts(raw)).toEqual({
      values: {},
      warnings: ['"timeouts" must be an object of names to whole seconds, so it is ignored'],
    })
  })

  test("null sets nothing and says nothing", () => {
    expect(parseTimeouts(null)).toEqual({ values: {}, warnings: [] })
  })

  test("the file's entries and warnings are those of the object", () => {
    expect(parseSettings('{ "timeouts": { "load": 5, "start": "x" } }')).toEqual({
      settings: { timeouts: { load: 5 } },
      warnings: ['"timeouts.start" must be a whole number of seconds from 0 to 86400, so it is ignored'],
    })
  })
})

describe("the limits in force", () => {
  test("0 is no limit, and a changed file applies to the next step", () => {
    let file = '{"timeouts":{"load":0}}'
    const t = new Timeouts(() => parseSettings(file))
    expect(t.ms("load")).toBeUndefined()
    file = '{"timeouts":{"load":7}}'
    expect(t.ms("load")).toBe(7_000)
  })

  test("the file's values are laid over the defaults", () => {
    const t = new Timeouts(() => parseSettings('{"timeouts":{"load":7}}'))
    expect(t.seconds()).toEqual({ ...DEFAULTS, load: 7 })
  })

  test("a deleted file means the defaults", () => {
    let read = (): ParsedSettings => parseSettings('{"timeouts":{"load":7}}')
    const t = new Timeouts(() => read())
    t.ms("load")
    read = () => readSettings(join(import.meta.dir, "no-such", "vibe-agent.json"))
    expect(t.ms("load")).toBe(300_000)
  })

  test.each([
    ["is not JSON", () => parseSettings("{")],
    ["is not an object", () => parseSettings("[]")],
    ["cannot be read", (): ParsedSettings => readSettings(import.meta.dir)],
  ])("a file that %s keeps the last good values and warns once", (_name, broken) => {
    let read = (): ParsedSettings => parseSettings('{"timeouts":{"load":7}}')
    const said: string[] = []
    const t = new Timeouts(
      () => read(),
      (message) => said.push(message),
    )
    t.ms("load")
    read = broken
    expect([t.ms("load"), t.ms("load")]).toEqual([7_000, 7_000])
    expect(said).toEqual([
      `vibe-agent: the settings file is broken, so the last good timeouts stay in force: ${broken().warnings[0]}`,
    ])
  })

  test("a file that breaks again after a repair warns again", () => {
    let file = "{"
    const said: string[] = []
    const t = new Timeouts(
      () => parseSettings(file),
      (message) => said.push(message),
    )
    t.ms("load")
    file = "{}"
    t.ms("load")
    file = "{"
    t.ms("load")
    expect(said).toHaveLength(2)
  })

  test("the broken-file warning names the file", () => {
    const said: string[] = []
    new Timeouts(
      () => parseSettings("{"),
      (message) => said.push(message),
      "/home/x/vibe-agent.json",
    ).ms("load")
    expect(said[0]).toStartWith("vibe-agent: /home/x/vibe-agent.json is broken, so the last good timeouts stay in force")
  })

  test("a wrong entry added later is warned once, and what was there at the start is not repeated", () => {
    let file = '{"timeouts":{"start":"x"},"nope":1}'
    const said: string[] = []
    const t = new Timeouts(
      () => parseSettings(file),
      (message) => said.push(message),
      "vibe-agent.json",
    )
    t.ms("load")
    expect(said).toEqual([])
    file = '{"timeouts":{"start":"x","lod":1},"other":2}'
    t.ms("load")
    t.ms("load")
    expect(said).toEqual(['vibe-agent: vibe-agent.json is partly ignored: unknown key "timeouts.lod" is ignored'])
  })
})
