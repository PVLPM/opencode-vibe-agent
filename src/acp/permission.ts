// The permission relay (ARCHITECTURE §4.1, §4.2).
//
// Vibe decides which operations need approval; this module decides what one ask
// *means* for OpenCode, and nothing else:
//
//   1. the request is correlated with its tool call by ACP session and
//      `toolCallId` — Vibe sends the id and nothing else (`vibe/acp/agent.py:912-919`)
//      — so the name comes from the announcement (`_meta.tool_name`,
//      `vibe/acp/session_updates.py:335-347`). A sub-agent call is not streamed, so
//      its request carries the name itself (`vibe/acp/agent.py:_answer_callback`);
//      the same session check applies;
//   2. a bridged host tool (`mcp_<bridge>.<tool>` of the session's advertised set) is
//      *admitted* — answered `allow_once` with no policy read at all — because the
//      native tool's own `assert` runs when OpenCode executes the injected call and is
//      the single authority (ARCHITECTURE §4.6);
//   3. anything else is the generic `vibe` action on the tool's name. Vibe's own tools
//      are switched off, so only the meta tools it keeps get that far: the session
//      layer refuses the rest as stray.
//
// The assertion runs through the public Effect entry as a session-owned fiber, so
// a fence or an abort interrupts the pending approval and the host's finalizer
// removes it from the UI. `save` lets OpenCode's own prompt persist a project
// rule; the answer to Vibe is still `allow_once` — never a session, permanent or
// path-scope option — so no approval rewrites `~/.vibe/config.toml`.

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
  /** The resources OpenCode's own prompt may persist when the user answers "always". */
  readonly save?: ReadonlyArray<string>
  readonly metadata?: Record<string, unknown>
}

/** The public Effect assertion (`ctx.permission.assert`). */
export type Assert = (input: AssertRequest) => Effect.Effect<void, unknown>

export interface MapInput {
  readonly request: PermissionRequest
  readonly acpSessionId: string
  readonly calls: ReadonlyMap<string, AnnouncedCall>
  /**
   * The host-tool bridge, when this activation has one. An announced tool under
   * its prefix is admitted, not asserted: the native tool's own `assert` at
   * execution is the single authority (ARCHITECTURE §4.6).
   */
  readonly bridge?: { readonly prefix: string; readonly tools: ReadonlySet<string> }
}

export type Mapping =
  | { readonly kind: "assert"; readonly tool: string }
  | { readonly kind: "admit"; readonly tool: string; readonly local: string }
  | { readonly kind: "refuse"; readonly reason: string }

function refuse(reason: string): Mapping {
  return { kind: "refuse", reason }
}

/**
 * Maps one ACP permission request to what OpenCode is asked, or refuses it. The
 * refusal list is the fail-closed boundary: another session, an unknown or already
 * used call, or a bridged tool this session does not advertise.
 */
export function map(input: MapInput): Mapping {
  if (input.request.sessionId !== input.acpSessionId) return refuse("the request names another ACP session")
  const id = input.request.toolCall.toolCallId
  if (typeof id !== "string" || id.length === 0) return refuse("the request has no tool call id")
  const announced = input.calls.get(id)
  if (announced?.consumed === true) return refuse(`the tool call ${id} was already asked about once`)
  const recorded = input.request.toolCall._meta?.tool_name
  const inline = typeof recorded === "string" && recorded.length > 0 ? recorded : undefined
  const tool = announced?.tool ?? inline
  if (tool === undefined) return refuse(`no announced tool call ${id} precedes this request`)
  // A sub-agent call is not streamed to the client, so Vibe builds the permission
  // request itself and names the tool on it (`vibe/acp/agent.py`). The request is
  // still the runtime's own, and the same session check above applies.
  if (announced !== undefined && inline !== undefined && inline !== announced.tool) {
    return refuse(`the request names ${inline} but the announced call ${id} names ${announced.tool}`)
  }

  // A bridged host tool is admitted, not asserted here: the answer is `allow_once`
  // and the only policy read is the native tool's own `assert` when OpenCode
  // executes the injected call (ARCHITECTURE §4.6). One this session does not
  // advertise is refused — never silently downgraded to the generic action.
  if (input.bridge !== undefined && tool.startsWith(input.bridge.prefix)) {
    const local = tool.slice(input.bridge.prefix.length)
    if (input.bridge.tools.has(local)) return { kind: "admit", tool, local }
    return refuse(`the bridged tool ${tool} is not advertised in this session`)
  }
  return { kind: "assert", tool }
}

/** What one assertion decided. */
export type Outcome = "allowed" | "denied" | "rejected" | "interrupted"

/**
 * Runs the check as a session-owned fiber, so the fence interrupts it and its
 * finalizers run exactly once, whichever way the fiber ends.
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
  request: AssertRequest,
  fibers: Set<Fiber.Fiber<void, unknown>>,
): Promise<Outcome> {
  const fiber = Effect.runFork(assert(request))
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
