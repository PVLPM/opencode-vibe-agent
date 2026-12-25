// The skill this package ships (ARCHITECTURE §4.6): a map of OpenCode's own tools for a
// Vibe session running inside it.
//
// It is registered in-process on the host's skill registry rather than copied into the
// user's skill folders, so it exists exactly while this plugin is loaded and needs no
// write access anywhere. OpenCode's `skill` tool then serves it, and the model finds its
// id in the same `<available_skills>` list as every other skill (`skill/instructions.ts`).
//
// Registration is the one capability that can be missing: a host whose skill domain has
// no `transform` registers nothing, says so once, and keeps serving (ARCHITECTURE §2.4).

import { readFileSync } from "node:fs"
import { basename, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { Effect, type Scope } from "effect"

/** The SKILL.md this package ships, as the URL this module resolves it from. */
export const SKILL_URL = new URL("../skills/vibe-agent-host-tools/SKILL.md", import.meta.url)

/**
 * The registry id, which is the directory name — the pairing OpenCode's own scanner makes
 * for a skill it finds on disk (`config/plugin/skill-file.ts`).
 */
const SKILL_ID = basename(dirname(fileURLToPath(SKILL_URL)))

/** One skill as the registry takes it: the frontmatter it indexes, and the body it serves. */
export interface BundledSkill {
  readonly id: string
  readonly name: string
  /** Optional on the host's own `Skill.Info`, and the field its `<available_skills>` lists. */
  readonly description?: string
  readonly path: string
  readonly content: string
}

/** What the editor offered to the callback holds; only `add` is called. */
export interface SkillDraft {
  add(skill: BundledSkill): void
}

/** A registration the plugin disposes with itself. */
export interface SkillRegistration {
  readonly dispose: Effect.Effect<void>
}

/**
 * The part of the host's skill domain this plugin depends on. Structural on purpose: the
 * host's editor carries methods this plugin never calls, and a host without `transform`
 * is a partial domain rather than a different type.
 */
export interface SkillDomain {
  readonly transform: (
    callback: (draft: SkillDraft) => void,
  ) => Effect.Effect<SkillRegistration, never, Scope.Scope>
}

/**
 * Registers the bundled skill on the host's registry. A domain without `transform` — the
 * capability an older host does not publish — registers nothing, which is the soft
 * failure §2.4 asks for: the session keeps working and the caller logs one line.
 */
export function registerSkill(
  domain: Partial<SkillDomain> | undefined,
  skill: BundledSkill,
): Effect.Effect<SkillRegistration | undefined, never, Scope.Scope> {
  const transform = domain?.transform
  if (transform === undefined) return Effect.succeed(undefined)
  return transform((draft) => draft.add(skill))
}

/** What reading the package's own SKILL.md produced. */
export type SkillLoad = { readonly skill: BundledSkill } | { readonly failure: string }

/**
 * The skill this package ships, read from the package itself: `content` is the body with
 * the frontmatter stripped, which is the split OpenCode's scanner makes, and `path` is
 * the file, so the tool can list the skill's directory alongside it.
 *
 * The reader is a parameter so a caller can hand in a failing one: a packaged build that
 * lost the file is a logged line, never a throw out of activation.
 */
export function bundledSkill(
  read: (url: URL) => string = (url) => readFileSync(url, "utf8"),
): SkillLoad {
  let text: string
  try {
    text = read(SKILL_URL)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return { failure: `the bundled skill is unreadable: ${reason}` }
  }
  const parsed = parseSkill(text)
  if (parsed.name.length === 0 || parsed.description.length === 0) {
    return { failure: "the bundled skill has no name or no description in its frontmatter" }
  }
  return {
    skill: {
      id: SKILL_ID,
      name: parsed.name,
      description: parsed.description,
      path: fileURLToPath(SKILL_URL),
      content: parsed.content,
    },
  }
}

/** The frontmatter block, then the body a model reads. */
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?/

/** What a SKILL.md splits into: the fields the registry indexes, then the body. */
export interface SkillText {
  readonly name: string
  readonly description: string
  readonly content: string
}

/**
 * Splits a SKILL.md into the frontmatter fields a registry indexes and the body it
 * serves. A file with no frontmatter keeps its whole text as the body and reports no
 * name, which the caller treats as an unusable skill.
 */
export function parseSkill(text: string): SkillText {
  const match = FRONTMATTER.exec(text)
  if (match === null) return { name: "", description: "", content: text }
  const fields = new Map<string, string>()
  for (const line of (match[1] ?? "").split(/\r?\n/)) {
    const colon = line.indexOf(":")
    if (colon < 1) continue
    fields.set(line.slice(0, colon).trim(), line.slice(colon + 1).trim())
  }
  return {
    name: fields.get("name") ?? "",
    description: fields.get("description") ?? "",
    // The blank line an author leaves after the frontmatter is layout, not body.
    content: text.slice(match[0].length).trimStart(),
  }
}
