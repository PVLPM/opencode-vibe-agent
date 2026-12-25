// The ACP elicitation -> OpenCode form mapping (ARCHITECTURE §4.7).
//
// Vibe 3.2.0 builds a form elicitation from `ask_user_question` as one string
// property per question: a single choice carries `oneOf`, a multi choice an
// array whose items carry `anyOf`, and every property is required. OpenCode's
// form schema has the same primitives, so the mapping is direct. The one thing
// the wire does not carry is Vibe's `hideOther` hint: OpenCode's question dock
// always offers its own free-text answer, and Vibe accepts a value outside the
// labels as `is_other`, so that is a presentation difference, not a lost answer.
//
// Nothing here executes a tool or reads a workspace file. The only output is a
// form for the user, and the only input is the answer they type or pick.

import type {
  CreateElicitationRequest,
  ElicitationPropertySchema,
  ElicitationSchema,
  EnumOption,
  MultiSelectItems,
} from "@agentclientprotocol/sdk"
import type { FormMetadata } from "@opencode/client"
import type { Form } from "@opencode/schema/form"

/** A form the bridge can create: the title, its dock metadata and its fields. */
interface FormRequest {
  readonly title: string
  readonly metadata: FormMetadata
  readonly fields: readonly Form.Field[]
}

/** The mapping's answer: a form to show, or the reason this elicitation is refused. */
export type MappedElicitation =
  | { readonly kind: "form"; readonly form: FormRequest }
  | { readonly kind: "refuse"; readonly reason: string }

/**
 * The one secret this mapper refuses, and the only evidence it accepts: a free
 * text property that declares `format: "password"`. ACP reserves no such format
 * (`StringFormat` is `email`, `uri`, `date`, `date-time` plus open values), so a
 * sender that means "secret" says so here; nothing is inferred from the words in
 * a key, title, description or option label. Guessing declined real questions —
 * "What token budget should I stay under?" became a denial with no reason — and
 * a question dock is not where a credential belongs anyway.
 */
const PASSWORD_FORMAT = "password"

export function mapElicitation(request: CreateElicitationRequest): MappedElicitation {
  if (request.mode !== "form") {
    return { kind: "refuse", reason: `the ${String(request.mode)} elicitation mode is not supported` }
  }
  // SAFETY: every form elicitation carries `requestedSchema`; the union models the URL
  // variant, which this mode check has already excluded.
  const schema = (request as { readonly requestedSchema?: ElicitationSchema }).requestedSchema
  if (schema === undefined || schema === null) {
    return { kind: "refuse", reason: "the form elicitation carries no schema" }
  }
  if (schema.type !== undefined && schema.type !== "object") {
    return { kind: "refuse", reason: `the elicitation schema type ${String(schema.type)} is not an object` }
  }
  const properties = schema.properties
  if (properties === undefined || Object.keys(properties).length === 0) {
    return { kind: "refuse", reason: "the elicitation schema has no properties" }
  }

  const required = new Set(schema.required ?? [])
  const fields: Form.Field[] = []
  for (const [key, property] of Object.entries(properties)) {
    if (declaresPassword(property)) {
      return { kind: "refuse", reason: `the property ${JSON.stringify(key)} declares a password format` }
    }
    const field = mapField(key, property, required.has(key))
    if (field === undefined) {
      return { kind: "refuse", reason: `the property ${JSON.stringify(key)} has no form field` }
    }
    fields.push(field)
  }

  const question = fields.every((field) => field.type === "string" || field.type === "multiselect")
  const metadata: FormMetadata = { kind: question ? "question" : "mcp-elicitation" }
  const footer = textOf(schema.description)
  if (footer !== undefined) {
    metadata.message = footer
  }
  return {
    kind: "form",
    form: {
      title: request.message.trim().length > 0 ? request.message : "Vibe needs your input",
      metadata,
      // Vibe's `ask_user_question` accepts a typed answer beside its labels; a
      // generic elicitation schema does not promise that, so only the question
      // dock keeps the free-text option (OpenCode's own MCP mapping does the same).
      fields: question ? fields : fields.map(withoutCustom),
    },
  }
}

/**
 * The answer OpenCode stored, or `undefined` when a required field is absent.
 *
 * An empty selection on a field that asks for at least one option is read exactly like
 * an absent value: `minItems: 1` is how this mapping says "pick something", and `[]` is
 * not a pick. OpenCode's own docks never send one — each omits an empty multiselect
 * instead (`packages/app/src/session/requests/elicitation-machine.ts:253-257` and
 * `question-machine.ts:275-285`, v2.4.3) — so a reply carrying `[]` came from something
 * that did not read the field, and accepting it would answer a required question with a
 * blank the model reads as chosen.
 */
export function answerOf(
  fields: readonly Form.Field[],
  answer: Form.Answer,
): Record<string, Form.Value> | undefined {
  const content: Record<string, Form.Value> = {}
  for (const field of fields) {
    const value = answer[field.key]
    if (value === undefined || isEmptySelection(field, value)) {
      if (field.type !== "external" && field.required === true) return undefined
      continue
    }
    content[field.key] = value
  }
  return content
}

/** An empty selection where the field declares that at least one option is needed. */
function isEmptySelection(field: Form.Field, value: Form.Value): boolean {
  if (field.type !== "multiselect" || !Array.isArray(value)) return false
  return value.length === 0 && (field.minItems ?? 0) >= 1
}

function mapField(
  key: string,
  property: ElicitationPropertySchema,
  required: boolean,
): Form.Field | undefined {
  // Vibe builds one property per question as `title: header or None` and
  // `description: question` (`vibe/acp/agent.py:299-326`), so a question the model
  // gave no header for has only its text. That text is the field's label: falling
  // back to the property key showed the user `q0` instead of the question.
  const labels = labelsOf(property)
  const header = labels.title
  const question = labels.description
  const title = header ?? question ?? key
  // The text is the label when there is no header, so it is not repeated below it.
  const description = header === undefined ? undefined : question
  const base = {
    key,
    title,
    ...(description === undefined ? undefined : { description }),
    ...(required ? { required: true } : undefined),
  }
  switch (property.type) {
    case "string": {
      const string = propertyOf<"string">(property)
      const options = optionsOf(string)
      const format = formatOf(string.format)
      const constraints = {
        ...(format === undefined ? undefined : { format }),
        ...(string.minLength === null || string.minLength === undefined ? undefined : { minLength: string.minLength }),
        ...(string.maxLength === null || string.maxLength === undefined ? undefined : { maxLength: string.maxLength }),
        ...(string.pattern === null || string.pattern === undefined ? undefined : { pattern: string.pattern }),
      }
      if (options !== undefined && options.length > 0) {
        return { ...base, ...constraints, type: "string", options, custom: true }
      }
      return {
        ...base,
        ...constraints,
        type: "string",
        custom: true,
        ...(string.default === null || string.default === undefined ? undefined : { default: string.default }),
      }
    }
    case "array": {
      const array = propertyOf<"array">(property)
      const options = optionsOfItems(array.items)
      if (options === undefined || options.length === 0) return undefined
      return {
        ...base,
        type: "multiselect",
        options,
        custom: true,
        minItems: required ? Math.max(1, array.minItems ?? 0) : (array.minItems ?? undefined),
        ...(array.maxItems === null || array.maxItems === undefined ? undefined : { maxItems: array.maxItems }),
        ...(array.default === null || array.default === undefined ? undefined : { default: array.default }),
      }
    }
    case "number": {
      const number = propertyOf<"number">(property)
      return {
        ...base,
        type: "number",
        ...(number.minimum === null || number.minimum === undefined ? undefined : { minimum: number.minimum }),
        ...(number.maximum === null || number.maximum === undefined ? undefined : { maximum: number.maximum }),
        ...(number.default === null || number.default === undefined ? undefined : { default: number.default }),
      }
    }
    case "integer": {
      const integer = propertyOf<"integer">(property)
      return {
        ...base,
        type: "integer",
        ...(integer.minimum === null || integer.minimum === undefined ? undefined : { minimum: integer.minimum }),
        ...(integer.maximum === null || integer.maximum === undefined ? undefined : { maximum: integer.maximum }),
        ...(integer.default === null || integer.default === undefined ? undefined : { default: integer.default }),
      }
    }
    case "boolean": {
      const boolean = propertyOf<"boolean">(property)
      return {
        ...base,
        type: "boolean",
        ...(boolean.default === null || boolean.default === undefined ? undefined : { default: boolean.default }),
      }
    }
    default:
      return undefined
  }
}

/**
 * The label fields every ACP property variant declares. Read through this slice because
 * one variant of the union is open (`[key: string]: unknown`), which makes the shared
 * `title`/`description` unknown to the compiler even though every variant carries them.
 */
interface PropertyLabels {
  readonly title?: string | null
  readonly description?: string | null
}

/** The same two fields once read as text: absent and empty are both "no text". */
interface Labels {
  readonly title?: string | undefined
  readonly description?: string | undefined
}

function labelsOf(property: ElicitationPropertySchema): Labels {
  // SAFETY: `title` and `description` are optional plain text on every variant of
  // `ElicitationPropertySchema`; only the open variant hides that from the compiler.
  const labels = property as PropertyLabels
  return { title: textOf(labels.title), description: textOf(labels.description) }
}

function formatOf(value: string | null | undefined): "email" | "uri" | "date" | "date-time" | undefined {
  return value === "email" || value === "uri" || value === "date" || value === "date-time" ? value : undefined
}

function propertyOf<T extends ElicitationPropertySchema["type"]>(
  property: ElicitationPropertySchema,
): Extract<ElicitationPropertySchema, { type: T }> {
  // SAFETY: the caller names the variant it already switched on, so the discriminant it
  // reads next is that variant's own.
  return property as Extract<ElicitationPropertySchema, { type: T }>
}

function optionsOf(property: {
  readonly oneOf?: readonly EnumOption[] | null
  readonly enum?: readonly string[] | null
}): Form.Option[] | undefined {
  if (Array.isArray(property.oneOf)) {
    return property.oneOf.map((option: EnumOption) => ({ value: option.const, label: option.title }))
  }
  if (Array.isArray(property.enum)) {
    return property.enum.map((value: string) => ({ value, label: value }))
  }
  return undefined
}

function optionsOfItems(items: MultiSelectItems): Form.Option[] | undefined {
  // SAFETY: a multi-select's items are either titled options (`anyOf`) or plain strings
  // (`enum`); the union's open variant carries neither, and yields no options below.
  const record = items as {
    readonly anyOf?: readonly EnumOption[] | null
    readonly enum?: readonly string[] | null
  }
  if (Array.isArray(record.anyOf)) {
    return record.anyOf.map((option: EnumOption) => ({ value: option.const, label: option.title }))
  }
  if (Array.isArray(record.enum)) {
    return record.enum.map((value: string) => ({ value, label: value }))
  }
  return undefined
}

/** A generic elicitation has no promise that a value outside its options is accepted. */
function withoutCustom(field: Form.Field): Form.Field {
  if (field.type === "string" || field.type === "multiselect") {
    return { ...field, custom: false }
  }
  return field
}

/** Whether this property says, structurally, that it collects a credential. */
function declaresPassword(property: ElicitationPropertySchema): boolean {
  if (property.type !== "string") return false
  // `StringFormat` reserves four values and accepts others, so the wire can carry a
  // format this SDK's union does not name; reading it as text is what makes the check
  // honest rather than vacuous.
  return String(propertyOf<"string">(property).format) === PASSWORD_FORMAT
}

/** A non-empty string value, or `undefined` when the wire carried no usable text. */
function textOf(value: string | null | undefined): string | undefined {
  return value === null || value === undefined || value.length === 0 ? undefined : value
}
