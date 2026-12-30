// Bounded, sanitising text for anything that crosses to the user (ARCHITECTURE §5).
//
// The bridge's diagnostic sink is gone. What stays is the boundary: child stderr
// and error messages can carry a path, a tool argument or a credential the child
// printed, so they are capped, stripped of control sequences and redacted before
// they reach a message the host shows.

const DEFAULT_LIMIT = 2_000

function textOf(value: unknown): string {
  try {
    return typeof value === "string" ? value : value instanceof Error ? value.message : String(value)
  } catch {
    return "unprintable value"
  }
}

/** Long opaque tokens are the shape of a key; short words are not. */
const TOKEN = /[A-Za-z0-9_\-+/=]{32,}/g
/**
 * A value named as a secret, with its name kept: `bearer abc`, and any
 * identifier that ends in one of these words, so `MISTRAL_API_KEY=…` is caught
 * even though the underscore is not a word boundary.
 */
const BEARER = /\b([A-Za-z0-9_]*(?:bearer|token|key|secret|password))(\s*[:=]\s*|\s+)[^\s,;]+/gi
/**
 * The shape a provider key has at any length: `sk-`, `pk_`, `api_key-` and their
 * relatives, then at least eight characters of the alphabet such keys use. Fifteen
 * characters is a real key, and one reached a refusal where neither the name rule (it
 * needs a naming word beside the value) nor the length rule (32 characters and up) applied.
 */
const KEYED = /\b(?:sk|pk|api[_-]?key)[-_][A-Za-z0-9_-]{8,}/gi
/**
 * Keys that name their service in a fixed prefix: AWS, Google, GitHub, GitLab and Slack.
 * Some are shorter than 32 characters, and in a path a dash or underscore can split them.
 */
const SERVICE_KEY =
  /(?<![A-Za-z0-9])(?:A[KS]IA[A-Z0-9]{16,}|AIza[A-Za-z0-9_-]{20,}|(?:gh[pousr]_|github_pat_|glpat-)[A-Za-z0-9_-]{16,}|xox[a-z]-[A-Za-z0-9-]{10,})/g
/**
 * The control characters `\s` does not cover: NUL through BEL, VT and FF, ESC through
 * unit separator, and DEL. A string that crossed a process may carry a terminal escape,
 * and a surface that prints it obeys it, so anything that renders text strips this first.
 */
export const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g

/**
 * A Windows drive path that a diagnostic must keep verbatim even when a file name inside
 * it looks like an opaque token. Only drive-letter paths are preserved; POSIX paths stay
 * under the ordinary credential/token rules. A candidate starts at a drive letter not
 * preceded by an alphanumeric or underscore and runs until whitespace or one of the
 * characters `"'<>|,;:?*=`. URL and named-credential
 * redaction run before the candidate is masked, so whatever a candidate absorbs has already
 * been checked by those rules; only the opaque-token rule runs after masking.
 */
const PATH_CANDIDATE = /(?<![A-Za-z0-9_])[A-Za-z]:\\[^\s"'<>|,;:?*=]+/g
/**
 * What precedes the host in a URL (`scheme://user:password@host`, `scheme://secret@host`) is
 * redacted whole, because a key can stand in either place. A password may hold `@`, so the
 * last one before the host ends counts, and it may hold `/`, so digits and a slash after the
 * colon are read as a port instead. The lengths are bounded to keep a long text linear.
 */
const URL_USERINFO =
  /(\b[A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/)(?:[^/\s:@"<>[]{0,1024}:(?!\d{1,5}(?:[/?#\s"]|$))[^\s"<>]{1,1024}?|[^/\s?#"<>]{1,1024}?)(?=@[^/\s?#@]*(?:[/?#]|\s|$))/g
/**
 * Inside a preserved path, a run without a separator is still the shape of a key. Its first
 * four characters stay, enough to find the file and too few to use as a key.
 */
const BARE_KEY = /([A-Za-z0-9]{4})[A-Za-z0-9]{28,}/g

/**
 * Caps and redacts `value`. A limit of zero or less means "the default": an
 * unbounded message is not an option at this boundary.
 */
export function sanitize(value: unknown, limit = DEFAULT_LIMIT): string {
  const size = limit > 0 ? limit : DEFAULT_LIMIT
  const text = textOf(value)
    .replace(CONTROL, "")
    .replace(URL_USERINFO, "$1[redacted]")
    .replace(BEARER, "$1$2[redacted]")
    // After the named rule, so a name beside the value keeps its own rendering, and before
    // the length rule, which then only sees what this one did not already take.
    .replace(KEYED, "[redacted]")
    .replace(SERVICE_KEY, "[redacted]")
    .replace(TOKEN, "[redacted]")
  return text.length > size ? `${text.slice(0, size)}…` : text
}

/**
 * Caps and redacts `value` like `sanitize`, but keeps Windows drive-path spans readable so
 * a denied file path (for example a long token-shaped Vibe temp blob name) remains
 * actionable in the notice. URL and named-credential rules run before path masking so a
 * path cannot hide a credential; the opaque-token rule runs after masking. A path keeps
 * names with a separator in them (`blob-<hex>-<hex>`) whole, and only the start of a bare key.
 */
export function sanitizePreservingPaths(value: unknown, limit = DEFAULT_LIMIT): string {
  const size = limit > 0 ? limit : DEFAULT_LIMIT
  const paths: string[] = []
  const masked = textOf(value)
    .replace(CONTROL, "")
    .replace(URL_USERINFO, "$1[redacted]")
    .replace(BEARER, "$1$2[redacted]")
    .replace(KEYED, "[redacted]")
    .replace(SERVICE_KEY, "[redacted]")
    .replace(PATH_CANDIDATE, (match) => {
      const index = paths.length
      paths.push(match.replace(BARE_KEY, "$1[redacted]"))
      return `\u0000PATH${index}\u0000`
    })
  const cleaned = masked
    .replace(TOKEN, "[redacted]")
    .replace(/\u0000PATH(\d+)\u0000/g, (_whole, index: string) => paths[Number(index)] ?? "")
  return cleaned.length > size ? `${cleaned.slice(0, size)}…` : cleaned
}

/** Keeps the tail of a stream so a long-running child cannot grow it. */
export class Tail {
  private text = ""
  private readonly limit: number

  constructor(limit = 8 * 1024) {
    this.limit = limit
  }

  push(chunk: string): void {
    this.text += chunk
    if (this.text.length > this.limit) this.text = this.text.slice(this.text.length - this.limit)
  }

  /** The retained tail, sanitised, or `""` when nothing was written. */
  read(cap = DEFAULT_LIMIT): string {
    const trimmed = this.text.trim()
    return trimmed.length === 0 ? "" : sanitize(trimmed, cap)
  }
}
