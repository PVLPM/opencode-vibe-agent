// What Vibe receives: role instructions and the inputs not yet delivered
// (ARCHITECTURE §3.2, §3.4).
//
// Vibe keeps its own history, so a turn normally sends only the user inputs
// admitted since the last delivered one. The first prompt of a Vibe session
// carries the OpenCode system/role instructions as well, and a later prompt carries
// them again when they changed or a compaction may have dropped them, saying that
// block replaces the earlier one. The one fallback —
// a request that no longer extends the delivered messages — renders the whole
// visible conversation as plain text instead (the seed below). The project and
// user `AGENTS.md` files Vibe loads itself are removed from that system message,
// because Vibe composes them into its own prompt (`instructions.ts`).
//
// Nothing is ever sent as a tool RPC; an earlier tool result is text like any
// other. The render is deterministic per message, which is what the lineage
// check hashes.

import { createHash } from "node:crypto"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { VIBE_COMMANDS } from "../config.ts"
import { stripLoadedInstructions, type InstructionSources } from "./instructions.ts"

const SYSTEM_OPEN = "<opencode-system>"
const SYSTEM_CLOSE = "</opencode-system>"
/**
 * The one sentence a block re-sent mid-session opens with (§3.2): OpenCode applies the agent
 * role and instructions on every request, so a session can receive more than one, and the
 * later one is the one to read.
 */
export const SYSTEM_REPLACES = "This block replaces the earlier one sent in this session."
const TRANSCRIPT_OPEN = "<opencode-transcript>"
const TRANSCRIPT_CLOSE = "</opencode-transcript>"
const SKILLS_OPEN = "<available_skills>"

/**
 * OpenCode's skill catalogue with its own `skill` tool pointed at the bridged loader
 * (ARCHITECTURE §4.6): the child has no `skill` tool of its own, and a
 * catalogue that names one the session cannot call is a skill the model never loads.
 *
 * The loader is the bridge-qualified name as a program writes it, with the `id` the catalogue's
 * entries carry, because every live session's first program called it as `skill({ name })` and was
 * answered `invalid_arguments` — `Allowed fields: id`. A bare `mcp_opencode_host.skill` call is
 * refused as an unsupported top-level tool, so the sentence at `<available_skills>` gives the
 * envelope the note gives. The `skill tool` rewrite ends in `call`, which keeps the noun the host's
 * own sentence puts there.
 */
function skillCatalogue(text: string, tool: string): string {
  const call = `\`tools.${tool}({ id })\` call`
  const loader = `\`tools.${tool}({ id: '<skill id>' })\``
  const named = text.replaceAll(/\bskill tool\b/g, call)
  return named.includes(SKILLS_OPEN)
    ? named.replace(SKILLS_OPEN, `${SKILLS_OPEN}\nLoad a listed skill by awaiting ${loader} in \`run_typescript\`.`)
    : named
}

interface Rendered {
  /** The whole visible prompt as one text block: the seed of a new session. */
  readonly seed: string
  /** Every user message, rendered in order; a later turn sends the tail. */
  readonly users: ReadonlyArray<string>
  /** The images each user message carries, parallel to `users` (empty when none). */
  readonly userImages: ReadonlyArray<ReadonlyArray<ImageBlock>>
  /** The pictures each user message carries that could not be sent, parallel to `users`. */
  readonly userDropped: ReadonlyArray<ReadonlyArray<ImageDrop>>
  /**
   * The lineage key of each user message, parallel to `users`. For a message with no
   * images the key *is* the rendered text, so every count and hash stored before
   * images were forwarded still matches; a message carrying an image adds that
   * image's fingerprint, so swapping it for another of the same media type changes
   * the key even though the text is byte-identical (ARCHITECTURE §3.4).
   */
  readonly keys: ReadonlyArray<string>
}

/**
 * One image Vibe can take, in ACP's own block shape: base64 payload plus the
 * media type. Only built for media Vibe advertised it accepts (ARCHITECTURE §3.2).
 */
export type ImageBlock = {
  readonly type: "image"
  readonly data: string
  readonly mimeType: string
  /** The attachment's filename, when the host named one. Never sent over ACP. */
  readonly filename?: string
} & Record<string, unknown>

/** Why one attachment was not sent as an image, in the words the user reads. */
type ImageDropReason = "unsupported type" | "invalid payload" | "over the size limit"

/** One attachment the request carried but this prompt could not send as an image. */
interface ImageDrop {
  /** The attachment's filename, or its media type when the host named none. */
  readonly name: string
  readonly reason: ImageDropReason
}

function json(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "null"
  } catch {
    return "unprintable"
  }
}

/** The lines one message's content renders to, whichever shape the host sent it in. */
export function textOf(content: unknown): string[] {
  const lines: string[] = []
  if (typeof content === "string") return content.length === 0 ? [] : [content]
  if (!Array.isArray(content)) return []
  for (const part of content as ReadonlyArray<{ readonly type?: string } & Record<string, unknown>>) {
    if (part.type === "text" && typeof part.text === "string") {
      lines.push(part.text)
      continue
    }
    if (part.type === "reasoning") continue
    if (part.type === "file") {
      // A label for the attachment. When the runtime accepts the media type, the
      // payload travels beside this text as its own block (ARCHITECTURE §3.2); the
      // label stays either way, so the render — and the lineage hash over it — do
      // not depend on what the installed runtime happens to support.
      lines.push(`[attachment: ${attachmentLabel(String(part.mediaType ?? "unknown"))}]`)
      continue
    }
    if (part.type === "tool-call") {
      const id = String(part.toolCallId ?? "")
      lines.push(`<tool-call id="${id}" name="${String(part.toolName ?? "")}">`, json(part.input), "</tool-call>")
      continue
    }
    if (part.type === "tool-result") {
      const id = String(part.toolCallId ?? "")
      lines.push(`<tool-result id="${id}" name="${String(part.toolName ?? "")}">`, json(part.output), "</tool-result>")
      continue
    }
    if (part.type === "tool-approval-response") {
      lines.push(`<tool-approval id="${String(part.approvalId ?? "")}" approved="${part.approved === true}">`, "</tool-approval>")
    }
  }
  return lines
}

function block(role: string, lines: ReadonlyArray<string>): string {
  return [`<${role}>`, ...lines, `</${role}>`].join("\n")
}

/** True when a body holds nothing but the newlines that join empty text parts. */
function blank(text: string): boolean {
  return /^[\r\n]*$/.test(text)
}

/**
 * The body of one system message's block: the plugin's note, then what OpenCode forwarded
 * minus the instruction files Vibe reads itself, with the skill catalogue pointed at the loader
 * this session can call (`skillTool`). Absent when the strip left nothing, which is what tells a
 * seed that Vibe already holds everything the message said (§3.2). A body that is empty or only
 * the newlines joining empty text parts forwards nothing, so a note alone is the block.
 */
function systemBody(
  content: RequestContent,
  sources: InstructionSources | undefined,
  note: string | undefined,
  skillTool: string | undefined,
): string | undefined {
  const text = typeof content === "string" ? content : textOf(content).join("\n")
  const stripped = sources === undefined ? text : stripLoadedInstructions(text, sources)
  const forwarded = blank(stripped) ? "" : stripped
  const body = note === undefined ? forwarded : forwarded.length === 0 ? note : `${note}\n${forwarded}`
  const named = skillTool === undefined ? body : skillCatalogue(body, skillTool)
  // Everything Vibe already holds: there is nothing left to say. A system message that was
  // empty to begin with is still forwarded, exactly as 0.1.1 rendered it — nothing was
  // stripped from it, so nothing about it is this module's to drop.
  if (named.length === 0 && text.length !== 0) return undefined
  return named
}

/** One `<opencode-system>` block around its body. */
function systemBlockText(body: string): string {
  return [SYSTEM_OPEN, body, SYSTEM_CLOSE].join("\n")
}

/**
 * The note-only `<opencode-system>` block a seed or send renders when its request has no
 * system content of its own to forward (§3.2, §4.6). `skillTool` names the bridged loader
 * the note's own wording points at.
 */
export function noteBlock(note: string, skillTool: string | undefined): string {
  return systemBlockText(skillTool === undefined ? note : skillCatalogue(note, skillTool))
}

/**
 * The `<opencode-system>` block of one request, rendered the way a re-send carries it: OpenCode
 * applies the agent role and instructions on every request, so a session whose system content
 * changed receives the new block (§3.2), and one Vibe compacted receives the block its first
 * prompt carried once more (§3.3). Every system message the request carries becomes one block,
 * so one sentence can announce it and the note opens it once. `skillTool` names the loader the
 * way a seed's block does, so a re-sent catalogue cannot point at a tool the child is denied.
 * A request that carries no system message, or whose system messages all forward nothing, renders
 * the note-only block when a note is given, as the seed does, so the block a bare seed opened
 * with is tracked. Absent when there is neither a note nor anything forwarded.
 */
export function systemBlock(
  prompt: LanguageModelV3Prompt,
  sources?: InstructionSources,
  note?: string,
  skillTool?: string,
): string | undefined {
  const forwarded: string[] = []
  for (const message of prompt) {
    if (message.role !== "system") continue
    const body = systemBody(message.content, sources, undefined, undefined)
    if (body !== undefined && !blank(body)) forwarded.push(body)
  }
  if (forwarded.length === 0) return note === undefined ? undefined : noteBlock(note, skillTool)
  const text = forwarded.join("\n")
  const body = note === undefined ? text : `${note}\n${text}`
  return systemBlockText(skillTool === undefined ? body : skillCatalogue(body, skillTool))
}

/**
 * The same block as a re-send carries it: the replaces sentence opens its body, so a session
 * hears the earlier block superseded once, whether the request carried one system message or
 * several. A block `systemBlock` built always opens with the tag and a line break.
 */
export function replacingBlock(block: string): string {
  return `${SYSTEM_OPEN}\n${SYSTEM_REPLACES}\n${block.slice(SYSTEM_OPEN.length + 1)}`
}

/**
 * The block one plain-text user message renders to, which is what a synthetic notice the
 * plugin enqueued itself looks like in a later request (§4.6). The same `block` call
 * `transcript` makes for a message with no images, so a caller matching one against the
 * render cannot drift from it.
 */
export function userBlock(text: string): string {
  return block("user", [text])
}

/**
 * What `vibe-acp` accepts as an image attachment, and how much of it — its own
 * `image_blocks.py` and `utils/images.py`. Sending anything outside these raises
 * `-31007` while Vibe is preparing the prompt, before any turn runs, and that
 * error is indistinguishable from the in-turn one with the same code — so the
 * session would stay uncertain over an attachment that provably never arrived.
 * Not sending it is the only fix that cannot guess wrong.
 *
 * Exported because a tool result crosses the MCP boundary as the same blocks: an
 * image Vibe would reject is not offered as one (ARCHITECTURE §4.6).
 */
export const ACP_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"])

/**
 * The label the text render puts where an attachment travelled (ARCHITECTURE §3.2).
 *
 * A picture is named, and one whose *type* this runtime never accepts says that it was not
 * sent: the payload beside the label is absent by design, and a transcript would otherwise
 * read as one the model saw. Nothing about the payload is added. A size or a count would
 * make the label depend on bytes the saved history may no longer hold, and the label has to
 * render from that history exactly as it did when the prompt was sent, because a fork and a
 * revert match the two renders against each other (§3.4). A document the runtime was never
 * asked to take is not a dropped picture, so it is named and nothing else — and a picture
 * whose type is accepted keeps the plain label whether or not its bytes travelled.
 */
function attachmentLabel(type: string): string {
  return type.startsWith("image/") && !ACP_IMAGE_TYPES.has(type) ? `${type}, not sent: unsupported type` : type
}
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024
/** Vibe counts image blocks per prompt, and this provider sends one prompt per turn. */
export const MAX_IMAGES_PER_PROMPT = 8

/**
 * Whether a payload is base64 that Vibe's strict decoder accepts: the standard
 * alphabet, whole quanta, and padding only at the end. Vibe validates and answers a
 * non-canonical payload with the same pre-turn code as an out-of-bounds one, so a
 * decoder failure there has the same cost as a wrong media type here.
 */
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/
export function canonicalBase64(data: string): boolean {
  return data.length % 4 === 0 && BASE64.test(data)
}

/** The bytes a base64 payload decodes to, without decoding it. */
export function decodedBytes(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0
  return Math.floor((data.length * 3) / 4) - padding
}

/**
 * The image blocks one message's file parts carry, in order, and the pictures that could
 * not become one.
 *
 * The text render keeps a placeholder for every attachment (§3.2), so a message whose
 * only part is an image still counts as a delivered user message. This is the payload
 * that travels beside that text when the runtime accepts images. A URL is not fetched
 * here: it stays a placeholder rather than a silent download, and so does anything Vibe
 * would reject outright — the placeholder already says what the attachment is, so nothing
 * is silently lost from the conversation. A picture the runtime accepts by type but whose
 * payload it would refuse is named with the reason instead, so the warning can say which
 * attachment was left out (§3.2, §3.11).
 */
function scanImages(content: unknown): { images: ImageBlock[]; dropped: ImageDrop[] } {
  const images: ImageBlock[] = []
  const dropped: ImageDrop[] = []
  if (!Array.isArray(content)) return { images, dropped }
  for (const part of content as ReadonlyArray<Record<string, unknown>>) {
    if (part.type !== "file") continue
    const mediaType = typeof part.mediaType === "string" ? part.mediaType : undefined
    if (mediaType === undefined || !mediaType.startsWith("image/")) continue
    const name =
      typeof part.filename === "string" && part.filename.length > 0 ? part.filename : mediaType
    if (!ACP_IMAGE_TYPES.has(mediaType)) {
      dropped.push({ name, reason: "unsupported type" })
      continue
    }
    const data = part.data
    if (typeof data === "string") {
      if (!canonicalBase64(data)) {
        dropped.push({ name, reason: "invalid payload" })
        continue
      }
      if (decodedBytes(data) > MAX_IMAGE_BYTES) {
        dropped.push({ name, reason: "over the size limit" })
        continue
      }
      images.push({ type: "image", data, mimeType: mediaType, filename: name })
      continue
    }
    if (data instanceof Uint8Array) {
      if (data.byteLength > MAX_IMAGE_BYTES) {
        dropped.push({ name, reason: "over the size limit" })
        continue
      }
      images.push({ type: "image", data: Buffer.from(data).toString("base64"), mimeType: mediaType, filename: name })
    }
  }
  return { images, dropped }
}

/**
 * One user message's lineage key: its rendered text, and a fingerprint per image it
 * carries.
 *
 * The text render can only say `[attachment: image/png]`, so two different PNGs
 * render exactly alike. Without the fingerprint the lineage check reads the second
 * message as the first one already delivered and never sends it. With no images the
 * key is the text itself, which is what keeps a record written before this existed
 * valid — and a record that does carry one now fails the check instead, so a session
 * restarts rather than silently dropping the new payload.
 */
function keyOf(text: string, images: ReadonlyArray<ImageBlock>): string {
  if (images.length === 0) return text
  const prints = images.map((image) => createHash("sha256").update(image.data).digest("hex"))
  return [text, ...prints].join("\u0000")
}

/**
 * One block of the seed in the position its message holds. A user block carries its
 * rendered text, because the lineage check reads it on every turn; every other role carries
 * the render that builds it, because only a seed reads that.
 */
interface SeedBlock {
  /** The block, rendered with the transcript. */
  readonly text?: string
  /** The block, rendered on the first read of the seed. */
  readonly render?: () => string | undefined
}

/**
 * Renders the whole visible prompt. Roles become tags even for a single message,
 * so the shape of a one-message request is the shape of every later turn.
 *
 * `note` is the plugin's own paragraph, opened in the system block ahead of whatever
 * OpenCode forwarded (`VIBE_IDENTITY`, then `bridgeNote` while the bridge is on). It is
 * not an instruction file, so it survives the strip: a system message that carried
 * nothing but files Vibe already has, or nothing at all, still says where the model runs.
 * It never reaches a user block, so the lineage keys are the same with or without it.
 *
 * `skillTool` is the bridged skill loader named in that block's own skill catalogue, and absent
 * when the request carried no `skill` tool, so the catalogue is forwarded as the host wrote it.
 *
 * A request carrying no system message opens with the note as the seed's leading block (§3.2).
 * The seed and `systemBlock` render that block identically, so the session records it and a
 * later turn compares against the same hash.
 *
 * The seed is built the first time it is read, and the users, images and keys are built
 * once. A turn that only extends the delivered messages reads those three and never
 * renders the system, assistant and tool blocks — the majority of a long history — while
 * the first prompt of a session, or a restart, reads the seed and pays for it once.
 */
export function transcript(
  prompt: LanguageModelV3Prompt,
  sources?: InstructionSources,
  note?: string,
  skillTool?: string,
): Rendered {
  const blocks: SeedBlock[] = []
  const users: string[] = []
  const userImages: Array<ReadonlyArray<ImageBlock>> = []
  const userDropped: Array<ReadonlyArray<ImageDrop>> = []
  const keys: string[] = []
  // A seed whose request carries no system message still needs the note; the block leads the
  // seed when it is the only one.
  if (note !== undefined && !prompt.some((message) => message.role === "system")) {
    blocks.push({ text: noteBlock(note, skillTool) })
  }
  for (const message of prompt) {
    if (message.role === "system") {
      const content = message.content
      // Deferred: the strip and the note are read by the seed alone (§3.2).
      blocks.push({
        render: () => {
          const body = systemBody(content, sources, note, skillTool)
          return body === undefined ? undefined : systemBlockText(body)
        },
      })
      continue
    }
    if (message.role === "user") {
      const lines = textOf(message.content)
      if (lines.length === 0) continue
      const text = block("user", lines)
      blocks.push({ text })
      const { images, dropped } = scanImages(message.content)
      users.push(text)
      userImages.push(images)
      userDropped.push(dropped)
      keys.push(keyOf(text, images))
      continue
    }
    const content = message.content
    const role = message.role
    // Deferred for the same reason: an answer or a tool result is history the lineage check
    // never reads.
    blocks.push({
      render: () => {
        const lines = textOf(content)
        return lines.length === 0 ? undefined : block(role, lines)
      },
    })
  }
  let seed: string | undefined
  return {
    get seed(): string {
      // The tags alone make a non-empty seed, so `undefined` is the only "not built yet".
      if (seed === undefined) {
        const lines = [TRANSCRIPT_OPEN]
        for (const part of blocks) {
          const line = part.render?.() ?? part.text
          if (line !== undefined) lines.push(line)
        }
        lines.push(TRANSCRIPT_CLOSE)
        seed = lines.join("\n")
      }
      return seed
    },
    users,
    userImages,
    userDropped,
    keys,
  }
}

/**
 * The content of one request message: its parts, or the text a host may send instead. `text`
 * is `null` on a provider's own compaction part, which carries nothing this render reads.
 */
export type RequestContent = string | ReadonlyArray<{ readonly type?: string; readonly text?: string | null }>

/**
 * One user message rendered exactly as `transcript` renders it, from the shape a
 * request carries rather than the shape the host stores. The context hook reports
 * the request's own messages, and this is the one render the two sides share: a
 * message that renders empty carries no user text and is not a branch anchor (§3.4).
 */
export function renderRequestUser(content: RequestContent): string | undefined {
  const lines = textOf(content)
  return lines.length === 0 ? undefined : block("user", lines)
}

/**
 * One message's lineage key, built from the shape a request carries rather than from the
 * prompt: the `context` and `compaction` hooks both read request messages, and the key a
 * delivered message has is this exact render. Absent for a message that renders nothing,
 * which is one the prompt does not carry either (§3.4).
 */
export function requestKey(
  content: RequestContent,
): { readonly text: string; readonly key: string; readonly images: ReadonlyArray<ImageBlock> } | undefined {
  const text = renderRequestUser(content)
  if (text === undefined) return undefined
  const { images } = scanImages(content)
  return { text, key: keyOf(text, images), images }
}

/**
 * Whether a rendered `<user>` block is OpenCode's own compaction checkpoint (§3.4). The host
 * stops showing the messages a compaction replaced and opens the history with this instead,
 * so a request that starts with one has to be lined up against the delivered lineage by what
 * the checkpoint covers, never by its text.
 */
export function isCheckpoint(rendered: string): boolean {
  return blockLines(rendered)?.[0]?.startsWith(CHECKPOINT_OPEN) === true
}

/** OpenCode's note on the background list (`compaction-background.ts`, v2.7.0). */
const BACKGROUND_NOTE =
  "<background-work> lists this session's background jobs that were running when this checkpoint was written; " +
  "each sends a <background-result> when it finishes."

/**
 * The list of jobs still running that OpenCode puts in a checkpoint, as Vibe is told it (§3.4).
 * Read by position only: OpenCode writes it last, before the closing tag, and names it on the
 * line above the summary. The summary and recent text are each followed by their own closing
 * tag, so a list quoted inside them is never read.
 */
export function backgroundWork(rendered: string): string | undefined {
  if (!isCheckpoint(rendered)) return undefined
  const lines = blockLines(rendered)!
  if (lines[1]?.includes(BACKGROUND_NOTE) !== true) return undefined
  if (lines.at(-2) !== "</background-work>" || lines.at(-1) !== "</conversation-checkpoint>") return undefined
  const list = lines.slice(lines.lastIndexOf("<background-work>"), -1).join("\n")
  return `${BACKGROUND_NOTE} A job whose <background-result> follows below has already finished.\n\n${list}`
}

/**
 * The names Vibe runs a prompt's opening command for, lowercased the way it lowercases
 * them (`.upstream/mistral-vibe/vibe/acp/commands/controller.py:127`). Only the four this
 * plugin registers are here: `/compact` must stay text, because OpenCode runs its own.
 */
const COMMAND_NAMES: ReadonlySet<string> = new Set(VIBE_COMMANDS.map((command) => command.name.toLowerCase()))

/** One line holding `/<name>`, then whatever arguments follow it. */
const COMMAND_LINE = /^\/(\S+)(?:\s[\s\S]*)?$/

/** The label `textOf` renders for one attachment part; the user typed none of it. */
const ATTACHMENT_LABEL = /^\[attachment: [^\]\n]*\]$/

/** What OpenCode's own compaction checkpoint opens with (`to-llm-message.ts`). */
const CHECKPOINT_OPEN = "<conversation-checkpoint>"

/**
 * The lines a rendered `<user>` block holds: the message's own text, and a label for each
 * attachment it carried. Absent for anything that is not one of those blocks.
 */
function blockLines(rendered: string): ReadonlyArray<string> | undefined {
  const lines = rendered.split("\n")
  if (lines[0] !== "<user>" || lines[lines.length - 1] !== "</user>") return undefined
  return lines.slice(1, -1)
}

/**
 * The command line a lone user block opens with, when Vibe will run it (ARCHITECTURE §3.2).
 *
 * Vibe executes a command only when the prompt opens with one: it strips the text, takes
 * the first whitespace-separated token, requires the `/` and looks the name up
 * (`.upstream/mistral-vibe/vibe/acp/commands/controller.py:123-135`). A rendered `<user>`
 * block never passes that test, so the one prompt shape that is a command travels as the
 * bare command line instead.
 *
 * Everything else that block rendered to goes with its wrapper. An `[attachment: …]` label
 * is not an argument any command handler reads, and a second line of text is neither: a
 * command that took it would be answered with the first line alone and the rest of what
 * the user typed dropped. Two or more messages delivered together stay wrapped, because
 * that prompt opens with the first of them and no single line is the whole prompt.
 */
export function commandPrompt(users: ReadonlyArray<string>): string | undefined {
  if (users.length !== 1) return undefined
  const [line, ...extra] = blockLines(users[0] ?? "") ?? []
  const command = line?.trim()
  if (command === undefined) return undefined
  const name = COMMAND_LINE.exec(command)?.[1]?.toLowerCase()
  if (name === undefined || !COMMAND_NAMES.has(name)) return undefined
  // Only what the render added may follow the command: an attachment label is not an
  // argument a handler reads, and a blank line carries nothing to lose. Anything the user
  // typed below it would be dropped with the wrapper, so that block stays chat.
  return extra.every((rest) => rest.trim().length === 0 || ATTACHMENT_LABEL.test(rest.trim())) ? command : undefined
}

/**
 * A later turn: every newly admitted user input, in order, as one text block — except a
 * lone one that is one of Vibe's commands, which is the command line alone, because that
 * is the only shape Vibe reads as one (`commandPrompt`).
 */
export function followUp(users: ReadonlyArray<string>): string {
  return commandPrompt(users) ?? users.join("\n")
}

/**
 * One stored history message, in the shapes `ctx.session.context` reports
 * (`SessionMessage.User`, `SessionMessage.Assistant`): a user message keeps its text,
 * file and skill attachments as fields, an assistant message its parts as `content`
 * (§3.4). A host that stores another kind keeps it in a field this render does not read,
 * and it carries nothing.
 */
export interface BranchHistoryMessage {
  /**
   * `user`, `assistant`, or one of the kinds the host turns into a plain user message —
   * `synthetic` for text it injected, `skill` for a body it loaded.
   */
  readonly type: string
  /** A user message's own text, which is what the prompt renders for it. */
  readonly text?: string
  /** A user message's attachments, of which the render keeps only the media type. */
  readonly files?: ReadonlyArray<StoredAttachment>
  /** A user message's skill bodies, which the host sends ahead of its text. */
  readonly skills?: ReadonlyArray<StoredSkill>
  /** An assistant message's text, reasoning and tool parts. */
  readonly content?: unknown
}

/** One attachment of a stored user message; only its media type reaches the render. */
interface StoredAttachment {
  readonly mime?: string
}

/** One skill body a user message carried; the host sends a body only when it has one. */
interface StoredSkill {
  readonly text?: string
}

/** One part of a stored assistant message, as `SessionMessage.AssistantContent` models it. */
interface StoredPart {
  readonly type?: string
  readonly id?: string
  readonly name?: string
  readonly state?: StoredToolState
}

/** What one stored tool call was given, and the result it settled to. */
interface StoredToolState {
  readonly status?: string
  readonly input?: unknown
  readonly content?: unknown
  readonly error?: unknown
}

/**
 * The lines of one stored assistant message, rendered as `transcript` renders the same
 * turn: its text, then every tool call with the input and settled result the other
 * provider produced. A reasoning part stays out — it is the model's own, not history the
 * next model reads.
 */
function assistantHistoryLines(content: BranchHistoryMessage["content"]): string[] {
  if (!Array.isArray(content)) return textOf(content)
  const lines: string[] = []
  // SAFETY: the context read reports the parts `SessionMessage.Assistant` stores, and a
  // part this render does not know carries nothing rather than raising.
  for (const part of content as ReadonlyArray<StoredPart>) {
    if (part.type !== "tool") {
      lines.push(...textOf([part]))
      continue
    }
    const id = String(part.id ?? "")
    const name = String(part.name ?? "")
    lines.push(`<tool-call id="${id}" name="${name}">`, json(part.state?.input ?? {}), "</tool-call>")
    // Only a settled round is history: a call still running has no result to carry.
    const status = part.state?.status
    if (status === "completed" || status === "error") {
      const body = status === "completed" ? (part.state?.content ?? {}) : (part.state?.error ?? {})
      lines.push(`<tool-result id="${id}" name="${name}">`, json(body), "</tool-result>")
    }
  }
  return lines
}

/**
 * The lines of one stored user message, in the order and the shape `transcript` renders
 * for the same message in the request prompt: the skill bodies it carried, then its text,
 * then a label per attachment. An empty text carries nothing of its own, so a message
 * that is only an attachment is its label, and a body the host did not keep sends nothing
 * — the host leaves a missing one out too.
 */
function userHistoryLines(message: BranchHistoryMessage): string[] {
  const lines: string[] = []
  for (const skill of message.skills ?? []) {
    if (skill.text !== undefined) lines.push(skill.text)
  }
  if (message.text !== undefined && message.text.length > 0) lines.push(message.text)
  for (const file of message.files ?? []) lines.push(`[attachment: ${attachmentLabel(file.mime ?? "unknown")}]`)
  return lines
}

/**
 * One stored user message rendered exactly as `transcript` renders it. The context read
 * returns OpenCode's own stored messages, whose shapes differ from the provider prompt,
 * so this is the one render both sides share: the catch-up's boundary compares them.
 */
export function renderUser(message: BranchHistoryMessage): string | undefined {
  const lines = userHistoryLines(message)
  return lines.length === 0 ? undefined : block("user", lines)
}

/**
 * Whether the host sends this stored message as a plain user message, which is what the
 * boundary compares and what a catch-up carries. `synthetic` and `skill` carry their text
 * in the same field, so they render as the same block; the kinds the host composes into a
 * message of its own — a shell result, a location switch, a compaction checkpoint — carry
 * nothing here, and a history holding one does not line up.
 */
export function storedUser(message: BranchHistoryMessage): boolean {
  return message.type === "user" || message.type === "synthetic" || message.type === "skill"
}

/**
 * Renders the turns another provider produced for the existing Vibe session, so a
 * catch-up prompt carries their text, tool calls and results before the user's next
 * message (§3.4). The blocks are the ones `transcript` uses; the result is prompt text,
 * not a seed, so it carries no transcript wrapper and no system block.
 */
export function renderBranchHistory(messages: ReadonlyArray<BranchHistoryMessage>): string {
  const blocks: string[] = []
  for (const message of messages) {
    if (storedUser(message)) {
      const rendered = renderUser(message)
      if (rendered !== undefined) blocks.push(rendered)
      continue
    }
    if (message.type !== "assistant") continue
    const lines = assistantHistoryLines(message.content)
    if (lines.length > 0) blocks.push(block("assistant", lines))
  }
  return blocks.join("\n\n")
}

/**
 * Whether a replayed message is the tail of a seed that carries `lastUser` (§3.1).
 * The seed closes with its last block and the transcript tag, so a replay that ends
 * with both is that seed's own final message.
 */
export function seedEndsWith(replay: string, lastUser: string): boolean {
  return replay.endsWith(`${lastUser}\n${TRANSCRIPT_CLOSE}`)
}

/**
 * The visible notice a restarted session begins with (ARCHITECTURE §3.4). It is a real
 * text part, so the user sees why the next request is not cache-warm.
 */
export const NOTICE =
  "<opencode-notice>\n" +
  "The Vibe session was restarted because the conversation no longer extends the messages already " +
  "delivered to it, so the visible history was re-sent as plain text. The next request is not cached.\n" +
  "</opencode-notice>"

/**
 * The ACP `session/prompt` content for one turn: the rendered text, then the
 * images the runtime accepts, in one user message. ACP carries a prompt as an
 * array of blocks, so an image needs no marker, no path and no round trip.
 */
export function content(
  text: string,
  images: ReadonlyArray<ImageBlock> = [],
): Array<{ readonly type: "text"; readonly text: string } | ImageBlock> {
  return [
    { type: "text", text },
    // The filename is this side's own reading of the dropped picture, not a field ACP
    // carries; only the block Vibe documents goes on the wire.
    ...images.map((image) => ({ type: "image" as const, data: image.data, mimeType: image.mimeType })),
  ]
}
