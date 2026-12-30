// Every program the model is shown, run against a recording `tools` and checked against the
// schemas OpenCode 2.7.0 advertised (ARCHITECTURE §4.6). A stale example fails here.

import { describe, expect, test } from "bun:test"
import { bridgeNote, BRIDGE_PREFIX, PARALLEL_TOOL, subagentSteer } from "../src/config.ts"
import { bundledSkill } from "../src/skill.ts"
import fixture from "./fixtures/opencode-2.7.0-tools.json"

interface Schema {
  readonly type?: string
  readonly properties?: Readonly<Record<string, Schema>>
  readonly required?: readonly string[]
  readonly additionalProperties?: unknown
  readonly items?: Schema
  readonly minItems?: number
}

interface Tool {
  readonly name: string
  readonly description: string
  readonly inputSchema: Schema
}

const HOST = fixture as unknown as readonly Tool[]
const PARALLEL: Tool = { name: "parallel", description: PARALLEL_TOOL.description, inputSchema: PARALLEL_TOOL.inputSchema }
const FULL: readonly Tool[] = [...HOST, PARALLEL]

/** What a value gets wrong against a schema, by path; empty when it fits. */
function faults(value: unknown, schema: Schema, at = "input"): string[] {
  const kind = Array.isArray(value) ? "array" : Number.isInteger(value) ? "integer" : typeof value
  if (schema.type !== undefined && schema.type !== kind && !(schema.type === "number" && kind === "integer")) {
    return [`${at} is ${kind}, not ${schema.type}`]
  }
  if (Array.isArray(value)) {
    const short = value.length < (schema.minItems ?? 0) ? [`${at} is too short`] : []
    return [...short, ...value.flatMap((item, index) => faults(item, schema.items ?? {}, `${at}[${index}]`))]
  }
  if (kind !== "object") return []
  const given = value as Record<string, unknown>
  const properties = schema.properties ?? {}
  return [
    ...(schema.required ?? []).filter((key) => !(key in given)).map((key) => `${at}.${key} is missing`),
    ...Object.entries(given).flatMap(([key, item]) => {
      const property = properties[key]
      if (property !== undefined) return faults(item, property, `${at}.${key}`)
      return schema.additionalProperties === false ? [`${at}.${key} is not a property`] : []
    }),
  ]
}

const fences = (text: string) => [...text.matchAll(/```ts\n([\s\S]*?)```/g)].map((match) => match[1]!)

/** Runs a program the way `run_typescript` does, and returns the calls it made. */
async function calls(code: string): Promise<Array<{ tool: string; input: unknown }>> {
  const made: Array<{ tool: string; input: unknown }> = []
  const host = new Proxy(
    {},
    { get: (_, tool: string) => async (input: unknown) => (made.push({ tool, input }), "result") },
  )
  const run = new Function("tools", `${code}\nreturn main()`) as (tools: Record<string, typeof host>) => Promise<unknown>
  expect(await run({ [BRIDGE_PREFIX]: host })).toBeDefined()
  return made
}

async function checkProgram(code: string, offered: readonly Tool[]): Promise<void> {
  expect(code).toStartWith("async function main() {\n")
  const made = await calls(code)
  expect(made.length).toBeGreaterThan(0)
  const check = (tool: string, input: unknown): void => {
    const known = offered.find((candidate) => candidate.name === tool)
    expect({ tool, offered: known !== undefined }).toEqual({ tool, offered: true })
    expect({ tool, faults: faults(input, known!.inputSchema) }).toEqual({ tool, faults: [] })
    if (tool === "parallel") {
      for (const entry of (input as { calls: Array<{ tool: string; input: unknown }> }).calls) {
        expect(entry.tool).not.toBe("parallel")
        check(entry.tool, entry.input)
      }
    }
    // The program `execute` is handed is a program of its own.
    if (tool === "execute") new Function(`return async (tools, fetch, sessionID) => { ${(input as { code: string }).code} }`)
  }
  for (const call of made) check(call.tool, call.input)
}

const skill = () => {
  const loaded = bundledSkill()
  if ("failure" in loaded) throw new Error(loaded.failure)
  return loaded.skill.content
}

/** Every tool a text names with the bridge's prefix, placeholders aside. */
const named = (text: string) => [...text.matchAll(new RegExp(`${BRIDGE_PREFIX}\\.([a-z_]+)`, "g"))].map((m) => m[1]!)

describe("the programs the model is shown", () => {
  test.each([
    ["the opening note", () => bridgeNote(FULL, "vibe-agent-host-tools"), 2],
    ["the `subagent` description", () => subagentSteer(true), 1],
    ["SKILL.md", skill, 8],
  ] as const)("every program of %s runs and fits the advertised schemas", async (_, text, count) => {
    const programs = fences(text())
    expect(programs).toHaveLength(count)
    for (const code of programs) await checkProgram(code, FULL)
    for (const tool of named(text())) expect(FULL.map((entry) => entry.name)).toContain(tool)
  })
})

describe("the note names only what the session has", () => {
  const only = (...names: string[]) => FULL.filter((tool) => names.includes(tool.name))
  const without = (field: string) =>
    FULL.map((tool) => {
      if (tool.name !== "shell") return tool
      const { [field]: _, ...properties } = tool.inputSchema.properties!
      return { ...tool, inputSchema: { ...tool.inputSchema, properties } }
    })
  const WEBFETCH: Tool = { name: "webfetch", description: "fetches", inputSchema: { type: "object" } }

  test.each([
    ["every tool", FULL],
    ["only `subagent`", only("subagent")],
    ["`subagent` and `parallel`", only("subagent", "parallel")],
    ["`read` and `parallel`", only("read", "parallel")],
    ["`read` and `grep`, no `parallel`", only("read", "grep")],
    ["a `shell` without `background`", without("background")],
    ["a `shell` without `persistent`", without("persistent")],
    ["a host with `webfetch`", [...FULL, WEBFETCH]],
    ["no tools", []],
  ] as const)("%s", async (_, offered) => {
    const note = bridgeNote(offered, "vibe-agent-host-tools")
    const has = (name: string) => offered.some((tool) => tool.name === name)
    const shell = offered.find((tool) => tool.name === "shell")?.inputSchema.properties ?? {}
    for (const tool of named(note)) expect({ tool, offered: has(tool) }).toEqual({ tool, offered: true })
    for (const code of fences(note)) await checkProgram(code, offered)
    const names = note.match(/^Tools, each written [^\n]*$/m)?.[0].split(": ").slice(1).join(": ") ?? ""
    for (const tool of HOST) expect(names.includes(`\`${tool.name}\``)).toBe(has(tool.name))
    expect(note.includes("parallel")).toBe(has("parallel"))
    expect(note.includes("background: true")).toBe("background" in shell)
    expect(note.includes("persistent: true")).toBe("persistent" in shell)
    expect(note.includes("To read a web page")).toBe(has("execute") && !has("webfetch"))
  })
})
