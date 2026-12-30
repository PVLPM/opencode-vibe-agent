// The user boundary (ARCHITECTURE §5): capped, redacted text.
//
// Child stderr and child error messages are the two places a credential or a
// path can leak into a message the host shows. Both go through `sanitize`.

import { describe, expect, test } from "bun:test"
import { Tail, sanitize, sanitizePreservingPaths } from "../src/redact.ts"

describe("sanitize", () => {
  test("it caps a long message", () => {
    const text = sanitize("ab ".repeat(50), 10)
    expect(text.length).toBe(11)
    expect(text.endsWith("…")).toBe(true)
  })

  test("a zero or negative limit is the default, never unbounded", () => {
    expect(sanitize("y".repeat(5_000), 0).length).toBeLessThan(2_100)
    expect(sanitize("y".repeat(5_000), -1).length).toBeLessThan(2_100)
  })

  test("a named secret is redacted, whatever the name is attached to", () => {
    expect(sanitize("Authorization: bearer abc123")).toBe("Authorization: bearer [redacted]")
    expect(sanitize("MISTRAL_API_KEY=abc123")).toBe("MISTRAL_API_KEY=[redacted]")
    expect(sanitize("password: hunter2")).toBe("password: [redacted]")
    expect(sanitize("MY_CLIENT_SECRET = short")).toBe("MY_CLIENT_SECRET = [redacted]")
  })

  test("a long opaque token is redacted", () => {
    const token = "A".repeat(40)
    expect(sanitize(`key ${token} used`)).toBe("key [redacted] used")
  })

  test("a short word is not a token", () => {
    expect(sanitize("the read_file tool failed")).toBe("the read_file tool failed")
  })

  test("a short credential whose shape names it is redacted", () => {
    // Fifteen characters, no naming word beside it: the name rule needs `key`/`token`/…,
    // and the long-token rule starts at 32. `sk-` and its relatives are the shape a
    // provider key has at any length, and a live 401 printed one into the refusal.
    expect(sanitize("sk-abc123def456")).toBe("[redacted]")
    expect(sanitize("upstream 401: sk-abc123def456 rejected")).toBe("upstream 401: [redacted] rejected")
    expect(sanitize("pk_live_abc123def456")).toBe("[redacted]")
    expect(sanitize("api_key-abc123def456")).toBe("[redacted]")
    expect(sanitize("APIKEY_abc123def456")).toBe("[redacted]")
  })

  test("ordinary words that merely contain those letters are left alone", () => {
    // A word boundary is what keeps a name like this from rewriting prose: the rule only
    // matches where the shape starts a word, and needs eight characters behind it.
    for (const text of [
      "the risk-averse task-runner",
      "task-runner failed",
      "ask-fast is a flag",
      "sk-learn is too short",
      "disk-usage is high",
    ]) {
      expect(sanitize(text)).toBe(text)
    }
  })

  test("URL userinfo passwords are redacted", () => {
    expect(sanitize("https://user:SuperSecretPassw0rd@host/x")).toBe("https://[redacted]@host/x")
  })

  test("an empty URL user still redacts its password", () => {
    expect(sanitize("https://:hunter2@host/x")).toBe("https://[redacted]@host/x")
  })

  test("a URL password containing @ is redacted through the last @ before the authority ends", () => {
    expect(sanitize("https://user:p@ssw0rd@host/x")).toBe("https://[redacted]@host/x")
    expect(sanitize("https://user:p@ssw0rd@host?next=a@b")).toBe("https://[redacted]@host?next=a@b")
  })

  test.each([
    ["https://sekrit@host/x", "https://[redacted]@host/x"],
    ["https://sekrit:x-oauth-basic@host/x", "https://[redacted]@host/x"],
    ["https://user:pa/ss@host/x", "https://[redacted]@host/x"],
    ["https://user:pa?s#s@host/x", "https://[redacted]@host/x"],
    ['{"url":"https://user:pw@host"}', '{"url":"https://[redacted]@host"}'],
  ])("anything before the host of a URL is redacted: %s", (input, expected) => {
    expect(sanitize(input)).toBe(expected)
  })

  test.each([
    "mailto:user@host",
    "http://localhost:4873/@scope/pkg",
    "http://host:8080?mail=a@b.c",
    "https://host/x?mail=a@b.c",
    "https://host?mail=a@b.c",
    "http://[::1]:8080/x@y",
    '{"url":"https://host","mail":"a@b.c"}',
  ])("an @ that is not a URL login is left alone: %s", (input) => {
    expect(sanitize(input)).toBe(input)
  })

  test("a long text without spaces is redacted in linear time", () => {
    for (const unit of ["a.", "a@", "a://a:", "a://a:b@"]) {
      const started = performance.now()
      sanitize(unit.repeat(50_000))
      expect(performance.now() - started).toBeLessThan(1_500)
    }
  })

  test("control sequences are stripped", () => {
    expect(sanitize("ok\u0000\u001b\n\r")).toBe("ok\n\r")
  })

  test("an error keeps its message, and an unprintable value does not throw", () => {
    expect(sanitize(new Error("boom"))).toBe("boom")
    const hostile = {
      toString() {
        throw new Error("no")
      },
      get message(): string {
        throw new Error("no")
      },
    }
    expect(sanitize(hostile)).toContain("unprintable")
  })
})

describe("sanitizePreservingPaths", () => {
  test("keeps a token-shaped blob path intact while still redacting other tokens", () => {
    const blob = "C:\\Users\\dagobert-ai\\.vibe\\logs\\session\\plugins\\tmp\\blob-7e11bbf5825c117f-4e43075fc79576dc"
    const text = `Windows denies this account access to ${blob} (token ${"A".repeat(40)})`
    const cleaned = sanitizePreservingPaths(text)
    expect(cleaned).toContain(blob)
    expect(cleaned).toContain("token [redacted]")
  })

  // Prefix and body are joined here so that no secret scanner takes a line for a real key.
  test.each([
    ["AKIA", "IOSFODNN7EXAMPLE"],
    ["ASIA", "IOSFODNN7EXAMPLE"],
    ["AIza", "SyA1b2C3d4E5f6G7h8-J9k0L1m2N3o4P5"],
    ["ghp_", "a1B2c3D4e5F6g7H8i9J0k1L2"],
    ["github_pat_", "11ABCDE0Y0a1b2c3d4e5_f6g7h8"],
    ["glpat-", "a1B2c3D4e5F6g7H8i9J0"],
    ["xoxb-", "123456789012-a1B2c3D4"],
  ])("a key that starts with %s is redacted whole, in text and in a path", (prefix, body) => {
    const key = prefix + body
    expect(sanitize(`refused ${key} here`)).toBe("refused [redacted] here")
    expect(sanitizePreservingPaths(`denied C:\\cfg\\${key}.txt`)).toBe("denied C:\\cfg\\[redacted].txt")
  })

  test.each(["ghp_helper failed", "github_pat_rotate failed", "glpat-docs failed", "xoxb-notes failed", "AKIA is a prefix"])(
    "a short name with such a prefix is left alone: %s",
    (text) => {
      expect(sanitize(text)).toBe(text)
    },
  )

  test("a bare key used as a name inside a path keeps only its first four characters", () => {
    const key = "Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4z"
    const cleaned = sanitizePreservingPaths(`denied C:\\cfg\\${key}\\a/${key}.txt`)
    expect(cleaned).toBe("denied C:\\cfg\\Ab3d[redacted]\\a/Ab3d[redacted].txt")
    // The discovery line cleans a message that was already cleaned when it was built.
    expect(sanitizePreservingPaths(cleaned)).toBe(cleaned)
  })

  test("keeps a Windows path only up to whitespace and redacts a token after it", () => {
    const token = `blob-${"a".repeat(40)}`
    const cleaned = sanitizePreservingPaths(`denied C:\\Users\\name with space\\${token}`)
    expect(cleaned).toBe("denied C:\\Users\\name with space\\[redacted]")
  })

  test("URL query and userinfo credentials are not bypassed by path preservation", () => {
    const api = sanitizePreservingPaths(
      "GET https://api.mistral.ai/v1/models?api_key=sk-abc123def456 failed",
    )
    expect(api).toContain("api_key=[redacted]")
    expect(api).not.toContain("sk-abc123def456")
    const userinfo = sanitizePreservingPaths("connect https://user:SuperSecretPassw0rd@host/x failed")
    expect(userinfo).toBe("connect https://[redacted]@host/x failed")
  })

  test.each([
    {
      input: "denied C:\\secrets\\password=hunter2 end",
      expected: "denied C:\\secrets\\password=[redacted] end",
    },
    {
      input: "denied C:\\tmp\\x&token=hunter2 end",
      expected: "denied C:\\tmp\\x&token=[redacted] end",
    },
    {
      input: "denied C:\\x.key=hunter2 end",
      expected: "denied C:\\x.key=[redacted] end",
    },
    {
      input: "denied C:\\x+api_key=hunter2 end",
      expected: "denied C:\\x+api_key=[redacted] end",
    },
  ])("a named credential glued to a preserved path is redacted: $input", ({ input, expected }) => {
    expect(sanitizePreservingPaths(input)).toBe(expected)
  })

  test("URL credentials in a scheme abutting a preserved drive path are redacted", () => {
    expect(sanitizePreservingPaths("see C:\\log\\https://user:pass@host end")).toBe(
      "see C:\\log\\https://[redacted]@host end",
    )
  })

  test("empty-user and multi-@ URL userinfo are redacted before a drive path is masked", () => {
    expect(sanitizePreservingPaths("see C:\\log\\https://:hunter2@host end")).toBe(
      "see C:\\log\\https://[redacted]@host end",
    )
    expect(sanitizePreservingPaths("https://user:p@ssw0rd@host/x")).toBe("https://[redacted]@host/x")
  })

  test("credentials attached to a preserved path are still redacted", () => {
    const blob = "C:\\Users\\dagobert-ai\\.vibe\\logs\\session\\plugins\\tmp\\blob-7e11bbf5825c117f-4e43075fc79576dc"
    const secret = "A".repeat(40)
    const query = sanitizePreservingPaths(`denied ${blob}?token=${secret}`)
    expect(query).toContain(blob)
    expect(query).toContain("token=[redacted]")
    expect(query).not.toContain(secret)
    const named = sanitizePreservingPaths(`denied ${blob}:MISTRAL_API_KEY=${secret}`)
    expect(named).toContain(blob)
    expect(named).toContain("MISTRAL_API_KEY=[redacted]")
    expect(named).not.toContain(secret)
  })

  test("redacts POSIX paths and bare slash tokens like ordinary opaque tokens", () => {
    const bare = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH"
    expect(sanitizePreservingPaths(`x /${bare} y`)).toBe("x [redacted] y")
    const posix = "/usr/local/home/user/.vibe/logs/session/plugins/tmp/blob-7e11bbf5825c117f-4e43075fc79576dc"
    const cleaned = sanitizePreservingPaths(`denied ${posix}\u0000\u001b`)
    expect(cleaned).not.toContain("blob-7e11bbf5825c117f-4e43075fc79576dc")
    expect(cleaned).toContain("[redacted]")
  })
})

describe("Tail", () => {
  test("it keeps the end of a long stream", () => {
    const tail = new Tail(8)
    tail.push("abcdef")
    tail.push("ghijkl")
    expect(tail.read()).toBe("efghijkl")
  })

  test("nothing written reads as empty", () => {
    expect(new Tail().read()).toBe("")
    expect(new Tail().read(10)).toBe("")
  })

  test("what it returns is sanitised and capped", () => {
    const tail = new Tail()
    tail.push("note: bearer abcdef\n")
    expect(tail.read()).toContain("[redacted]")
    expect(tail.read(4).length).toBe(5)
  })
})
