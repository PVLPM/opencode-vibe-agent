// The bundled host-tools skill (ARCHITECTURE §4.6): the entry the plugin hands the
// host's skill registry, and what a host without one gets.
//
// The seam takes the domain it registers on, so nothing is mocked: a fake domain
// records the draft it is handed, the same way OpenCode's own editor does. The
// shipped SKILL.md is read from disk, because the rules its frontmatter obeys are
// what make it discoverable at all.

import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { fileURLToPath } from "node:url"

import {
  bundledSkill,
  parseSkill,
  registerSkill,
  SKILL_URL,
  type BundledSkill,
  type SkillDomain,
  type SkillDraft,
} from "../src/skill.ts"

const SKILL: BundledSkill = {
  id: "vibe-agent-host-tools",
  name: "vibe-agent-host-tools",
  description: "Use when a Vibe session needs one of OpenCode's own tools",
  path: "C:/pkg/skills/vibe-agent-host-tools/SKILL.md",
  content: "# Host tools\n",
}

/** What a fake domain recorded: the entry added, and whether the disposer ran. */
interface Recording {
  readonly domain: SkillDomain
  readonly added: BundledSkill[]
  readonly disposed: () => boolean
}

/** A domain that records the draft, and a flag the disposer sets. */
function recordingDomain(): Recording {
  const added: BundledSkill[] = []
  let disposed = false
  const draft: SkillDraft = { add: (skill) => added.push(skill) }
  return {
    domain: {
      transform: (callback) =>
        Effect.sync(() => {
          callback(draft)
          return {
            dispose: Effect.sync(() => {
              disposed = true
            }),
          }
        }),
    },
    added,
    disposed: () => disposed,
  }
}

describe("registering the bundled skill", () => {
  test("the registry is handed the skill's id, name, description, path and body", async () => {
    const record = recordingDomain()
    const registration = await Effect.runPromise(Effect.scoped(registerSkill(record.domain, SKILL)))
    // Exactly one entry, with the fields a registry indexes and the body a model reads.
    expect(record.added).toEqual([SKILL])
    expect(registration).toBeDefined()
    expect(record.disposed()).toBe(false)
  })

  test("the registration's own disposer is what the plugin disposes with", async () => {
    const record = recordingDomain()
    const registration = await Effect.runPromise(Effect.scoped(registerSkill(record.domain, SKILL)))
    await Effect.runPromise(registration!.dispose)
    expect(record.disposed()).toBe(true)
  })

  test("a host with no skill domain registers nothing and does not fail", async () => {
    expect(await Effect.runPromise(Effect.scoped(registerSkill(undefined, SKILL)))).toBeUndefined()
  })

  test("a skill domain without `transform` registers nothing and does not fail", async () => {
    // An older host publishes the domain without the method this plugin calls.
    expect(await Effect.runPromise(Effect.scoped(registerSkill({}, SKILL)))).toBeUndefined()
  })
})

describe("the shipped SKILL.md", () => {
  test("it parses into the entry the registry takes, with the frontmatter split off", () => {
    const loaded = bundledSkill()
    if ("failure" in loaded) throw new Error(loaded.failure)
    // The id is the directory name, and the name is the frontmatter's: the pairing
    // OpenCode's own scanner makes (`config/plugin/skill-file.ts`).
    expect(loaded.skill.id).toBe("vibe-agent-host-tools")
    expect(loaded.skill.name).toBe("vibe-agent-host-tools")
    expect(loaded.skill.path).toBe(fileURLToPath(SKILL_URL))
    // The body is what the model loads, so the frontmatter must not survive into it.
    expect(loaded.skill.content.startsWith("---")).toBe(false)
    expect(loaded.skill.content.startsWith("#")).toBe(true)
  })

  test("its frontmatter follows the rules a registry and a model both rely on", () => {
    const loaded = bundledSkill()
    if ("failure" in loaded) throw new Error(loaded.failure)
    const description = loaded.skill.description ?? ""
    // `name`: letters, numbers and hyphens only.
    expect(loaded.skill.name).toMatch(/^[A-Za-z0-9-]+$/)
    // `description`: triggers only, in the third person, starting with "Use when".
    expect(description.startsWith("Use when ")).toBe(true)
    expect(description).not.toContain("I ")
    expect(description.length).toBeLessThanOrEqual(500)
  })

  test("it names the wire prefix the bridge gives every host tool", () => {
    const loaded = bundledSkill()
    if ("failure" in loaded) throw new Error(loaded.failure)
    // Vibe's own namespace for a bridged server, and the tool the map exists for.
    expect(loaded.skill.content).toContain("mcp_opencode_host.")
    expect(loaded.skill.content).toContain("subagent")
  })

  test("it looks a bridged tool up with `search_tool_functions`, and calls it inside `run_typescript`", () => {
    const loaded = bundledSkill()
    if ("failure" in loaded) throw new Error(loaded.failure)
    // Live, a parent that knew the schemas load on demand still reached for the tool
    // from inside the code tool, where it does not exist. Calling it there is the fact
    // this section exists for: a bare top-level `mcp_opencode_host.<tool>` is refused by
    // the runtime, and the same program that loads a schema is where the call is made.
    expect(loaded.skill.content).toContain("search_tool_functions")
    expect(loaded.skill.content).toContain('"functions":["mcp_opencode_host.subagent"]')
    expect(loaded.skill.content).toContain("await tools.mcp_opencode_host.<tool>({ ... })")
    expect(loaded.skill.content).not.toContain("never inside `run_typescript`")
  })

  test("the model-id lookup comes after the refusal that earns it", () => {
    const loaded = bundledSkill()
    if ("failure" in loaded) throw new Error(loaded.failure)
    const body = loaded.skill.content
    const refusal = body.indexOf("is not available.")
    // A user's id is passed exactly and called at once; the lookup is the retry. Live, a
    // parent read "to check an id, run the lookup" as a first step and went looking for a
    // models tool although every id it needed was in the prompt.
    expect(refusal).toBeGreaterThan(-1)
    expect(body.indexOf("tools.opencode.models")).toBeGreaterThan(refusal)
    // OpenCode reports a tool the permissions hide as unknown, so the lookup says what that means (#109).
    expect(body.indexOf("`Unknown tool`")).toBeGreaterThan(body.indexOf("tools.opencode.models"))
    expect(body).toContain("`opencode_models`")
    expect(body).toContain("exactly")
    expect(body).not.toContain("To check an id, run the lookup")
  })

  test("a missing file is a failure the caller reports, never a throw", () => {
    const loaded = bundledSkill(() => {
      throw new Error("ENOENT: no such file")
    })
    expect("failure" in loaded).toBe(true)
    if (!("failure" in loaded)) return
    expect(loaded.failure).toContain("ENOENT")
  })
})

describe("parsing a SKILL.md", () => {
  test("frontmatter fields are read by key, and the body keeps its own shape", () => {
    const parsed = parseSkill("---\nname: mine\ndescription: Use when x\n---\n# Title\nbody\n")
    expect(parsed).toEqual({ name: "mine", description: "Use when x", content: "# Title\nbody\n" })
  })

  test("a file with no frontmatter has no name and no description", () => {
    // A registry entry without a description is valid but unlisted, so this parses to
    // an empty description rather than dropping the body.
    expect(parseSkill("# Title\nbody\n")).toEqual({ name: "", description: "", content: "# Title\nbody\n" })
  })
})
