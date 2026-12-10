// The permission relay (ARCHITECTURE §4.1, §4.2).
//
// Vibe decides which operations need approval; this module decides what one ask
// *means* for OpenCode, and nothing else:
//
//   1. the request is correlated with its tool call by ACP session and
//      `toolCallId` — Vibe sends the id and nothing else (`vibe/acp/agent.py:912-919`)
//      — so the name and the invocation values come from the announcement
//      (`_meta.tool_name` and `rawInput`, `vibe/acp/session_updates.py:335-347`);
//   2. that name picks OpenCode's native action where a verified mapping exists,
//      and the invocation value is the resource;
//   3. an `outside_directory` scope on the grant options adds `external_directory`
//      first, for a native action and for a relayed tool alike;
//   4. anything else is the generic `vibe` action, and a known action whose
//      resource is missing is refused rather than downgraded.
//   5. a check's resources are what OpenCode's own "Allow always" may persist,
//      and only when a rule wildcard cannot widen them: a resource holding `*`
//      or `?` saves nothing, the same way the host's own unanalyzed shell
//      request does, and an `external_directory` glob is already the pattern the
//      ask declared.
//
// A bridged host tool (`mcp_<bridge>.<tool>` of the session's advertised set) is
// different: it is *admitted* — answered `allow_once` with no policy read at all —
// because the native tool's own `assert` runs when OpenCode executes the injected call
// and is the single authority (ARCHITECTURE §4.6).
//
// The assertion runs through the public Effect entry as a session-owned fiber, so
// a fence or an abort interrupts the pending approval and the host's finalizer
// removes it from the UI. `save` lets OpenCode's own prompt persist a project
// rule; the answer to Vibe is still `allow_once` — never a session, permanent or
// path-scope option — so no approval rewrites `~/.vibe/config.toml`.

import { dirname, isAbsolute, relative, resolve } from "node:path"
import { Cause, Effect, Exit, Fiber } from "effect"
import type { PermissionRequest } from "./client.ts"

/** The tool calls announced in the stream, by ACP call id. */
export interface AnnouncedCall {
  readonly id: string
  readonly tool: string
  readonly rawInput: unknown
  /** Set once an ask consumed the announcement; a second ask cannot map again. */
  readonly consumed?: boolean
}

/** The requester fields of an OpenCode permission assertion. */
export interface AssertRequest {
  readonly sessionID: string
  readonly agent?: string
  readonly action: string
  readonly resources: ReadonlyArray<string>
  /**
   * The resources OpenCode's own prompt may persist when the user answers
   * "always". Absent when a rule wildcard could widen one of them, so the prompt
   * offers no "always" at all (`saveFor`).
   */
  readonly save?: ReadonlyArray<string>
  readonly metadata?: Record<string, unknown>
}

/** One permission check, before the requester is added. */
export interface Check {
  readonly action: string
  readonly resources: ReadonlyArray<string>
}

/** The public Effect assertion (`ctx.permission.assert`). */
export type Assert = (input: AssertRequest) => Effect.Effect<void, unknown>

export interface MapInput {
  readonly request: PermissionRequest
  readonly acpSessionId: string
  readonly calls: ReadonlyMap<string, AnnouncedCall>
  /** The session directory: the resource base for a relative path. */
  readonly location: string
  /**
   * The host-tool bridge, when this activation has one. An announced tool under
   * its prefix is admitted, not asserted: the native tool's own `assert` at
   * execution is the single authority (ARCHITECTURE §4.6).
   */
  readonly bridge?: { readonly prefix: string; readonly tools: ReadonlySet<string> }
}

export type Mapping =
  | { readonly kind: "assert"; readonly tool: string; readonly checks: ReadonlyArray<Check> }
  | { readonly kind: "admit"; readonly tool: string; readonly local: string }
  | { readonly kind: "refuse"; readonly reason: string }

/**
 * The tool → (OpenCode action, invocation field) table of §4.2. The names are the
 * ones Vibe announces in `_meta.tool_name`: the five remapped Rust builtins
 * (`vibe/acp/session_updates.py:696-704`) plus the Python builtin names and the
 * three shell entry points (`vibe/app_server/_effect_models.py:13` names a model's
 * shell call as `bash`, `git_bash` or `powershell`; `process.start` is listed next
 * to `file_system.bash` in `harness/.../_local_actions.py:558`). The field names
 * are the camelCase ones `rawInput` carries (`vibe/app_server/_effect_models.py`:
 * `effect_input_json` dumps `by_alias=True`).
 */
const ACTIONS: Readonly<Record<string, { readonly action: string; readonly field: string }>> = {
  write_file: { action: "edit", field: "filePath" },
  edit: { action: "edit", field: "filePath" },
  bash: { action: "shell", field: "command" },
  git_bash: { action: "shell", field: "command" },
  powershell: { action: "shell", field: "command" },
  "process.start": { action: "shell", field: "command" },
  grep: { action: "grep", field: "pattern" },
  web_fetch: { action: "webfetch", field: "url" },
  web_search: { action: "websearch", field: "query" },
  read_file: { action: "read", field: "filePath" },
}

/** The actions whose resource is a path, so it is normalised and may be outside. */
const PATH_ACTIONS = new Set(["edit", "read"])

const slash = (value: string) => value.replaceAll("\\", "/")

function refuse(reason: string): Mapping {
  return { kind: "refuse", reason }
}

/**
 * A path resource in the host's own form: slash-normalised and relative when it
 * is inside the session directory, absolute when it is not. Nothing is resolved
 * through links: the resource is the invocation value, not a canonical target.
 */
function pathResource(location: string, value: string): { resource: string; inside: boolean } {
  if (!isAbsolute(location)) return { resource: slash(value), inside: false }
  const absolute = resolve(location, value)
  const rel = relative(resolve(location), absolute)
  const inside = rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel)
  return inside ? { resource: slash(rel), inside } : { resource: slash(absolute), inside }
}

function outsideDirectory(value: unknown): string | undefined {
  const pattern = (value as { invocation_pattern?: unknown })?.invocation_pattern
  if (typeof pattern !== "string" || pattern.length === 0) return undefined
  return `${slash(dirname(pattern))}/*`
}

/** The `external_directory` globs an ask announces, in order, without duplicates. */
function outsideGlobs(request: PermissionRequest): string[] {
  const globs: string[] = []
  for (const option of request.options ?? []) {
    for (const permission of option._meta?.required_permissions ?? []) {
      if (permission.scope !== "outside_directory") continue
      const glob = outsideDirectory(permission)
      if (glob !== undefined && !globs.includes(glob)) globs.push(glob)
    }
  }
  return globs
}

/** The invocation value one tool asks with, from its announcement. */
function valueOf(rawInput: unknown, field: string): string | undefined {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return undefined
  const value = (rawInput as Record<string, unknown>)[field]
  return typeof value === "string" && value.length > 0 ? value : undefined
}

/**
 * Maps one ACP permission request to OpenCode checks, or refuses it. The refusal
 * list is the fail-closed boundary: another session, an unknown or already used
 * call, an oversized or shapeless invocation, or a mapped action whose resource
 * is missing.
 */
export function map(input: MapInput): Mapping {
  if (input.request.sessionId !== input.acpSessionId) return refuse("the request names another ACP session")
  const id = input.request.toolCall.toolCallId
  if (typeof id !== "string" || id.length === 0) return refuse("the request has no tool call id")
  const announced = input.calls.get(id)
  if (!announced) return refuse(`no announced tool call ${id} precedes this request`)
  if (announced.consumed === true) return refuse(`the tool call ${id} was already asked about once`)
  const tool = announced.tool
  const recorded = input.request.toolCall._meta?.tool_name
  if (typeof recorded === "string" && recorded.length > 0 && recorded !== tool) {
    return refuse(`the request names ${recorded} but the announced call ${id} names ${tool}`)
  }

  const known = ACTIONS[tool]
  // A bridged host tool is admitted, not asserted here: the answer is `allow_once`
  // and the only policy read is the native tool's own `assert` when OpenCode
  // executes the injected call (ARCHITECTURE §4.6). One this session does not
  // advertise is refused — never silently downgraded to the generic action.
  if (input.bridge !== undefined && tool.startsWith(input.bridge.prefix)) {
    const local = tool.slice(input.bridge.prefix.length)
    if (input.bridge.tools.has(local)) return { kind: "admit", tool, local }
    return refuse(`the bridged tool ${tool} is not advertised in this session`)
  }
  // The announced scope is Vibe's own list of what this call reaches outside the
  // workdir, so it becomes the external-directory check before the action — for
  // every tool, native or relayed (§4.2).
  const globs = outsideGlobs(input.request)
  if (known === undefined) {
    // Not one of OpenCode's native actions: relayed whole, never dropped.
    return { kind: "assert", tool, checks: [...external(globs), { action: "vibe", resources: [tool] }] }
  }
  const value = valueOf(announced.rawInput, known.field)
  if (value === undefined) return refuse(`${tool} announced no ${known.field}, so it cannot be judged`)
  const path = PATH_ACTIONS.has(known.action) ? pathResource(input.location, value) : undefined
  // A path action that resolves outside the session directory is external even
  // when Vibe announced no scope for it.
  if (globs.length === 0 && path !== undefined && !path.inside) globs.push(`${slash(dirname(path.resource))}/*`)
  return {
    kind: "assert",
    tool,
    checks: [...external(globs), { action: known.action, resources: [path?.resource ?? value] }],
  }
}

/** The `external_directory` checks one ask carries, in order. */
function external(globs: ReadonlyArray<string>): Check[] {
  return globs.map((glob) => ({ action: "external_directory", resources: [glob] }))
}

/**
 * The resources one check may persist when the user answers "always" in
 * OpenCode's own prompt. OpenCode reads `*` and `?` as rule wildcards
 * (`packages/core/src/permission.ts:site()` guards its own URL patterns this
 * way), so saving a resource that carries either would grant more than the ask
 * shows; the host takes the same position for a shell command it cannot analyze
 * (`packages/core/src/shell/permissions.ts` answers `save: undefined` there and
 * never saves an approval). An `external_directory` resource is already the glob
 * the ask declared, so it is saved as that glob.
 */
export function saveFor(check: Check): ReadonlyArray<string> | undefined {
  if (check.action === "external_directory") return [...check.resources]
  if (check.resources.some((resource) => /[*?]/.test(resource))) return undefined
  return [...check.resources]
}

/** What one assertion, or a chain of them, decided. */
export type Outcome = "allowed" | "denied" | "rejected" | "interrupted"

/**
 * Runs the checks in order as *one* session-owned fiber, so the whole chain — the
 * `external_directory` assertion and the action — is interrupted together by the
 * fence and its finalizers run exactly once, whichever way the fiber ends.
 *
 * A typed failure is a denied request (a rule, or a rejection with feedback); a
 * defect is OpenCode's plain rejection, which ends the step; an interrupt means
 * the turn was fenced while the assertion was pending.
 *
 * The fiber is registered in the session's own set before it is awaited and
 * removed when this call returns — only the completing fiber leaves the set, so
 * an overlapping assertion stays reachable by the fence.
 */
export async function decide(
  assert: Assert,
  requests: ReadonlyArray<AssertRequest>,
  fibers: Set<Fiber.Fiber<void, unknown>>,
): Promise<Outcome> {
  const chain = Effect.gen(function* () {
    for (const request of requests) yield* assert(request)
  })
  const fiber = Effect.runFork(chain)
  fibers.add(fiber)
  try {
    const exit = await Effect.runPromise(Fiber.await(fiber))
    if (Exit.isSuccess(exit)) return "allowed"
    if (Cause.hasInterrupts(exit.cause)) return "interrupted"
    if (Cause.hasDies(exit.cause)) return "rejected"
    return "denied"
  } finally {
    fibers.delete(fiber)
  }
}

/**
 * The ACP answer for one outcome: the unique `allow_once` option, the unique
 * `reject_once` option, or a cancel when neither exists. No other option is ever
 * selected, so a permanent, session-scoped or path-scoped grant cannot be issued.
 */
export function answer(
  options: PermissionRequest["options"],
  outcome: Outcome,
): { readonly optionId: string } | "cancelled" {
  const wanted = outcome === "allowed" ? "allow_once" : outcome === "interrupted" ? undefined : "reject_once"
  if (wanted === undefined) return "cancelled"
  const matching = options.filter((option) => option.optionId === wanted)
  const only = matching.length === 1 ? matching[0] : undefined
  return only?.optionId ? { optionId: only.optionId } : "cancelled"
}
