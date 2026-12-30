// What a child's own error becomes at the boundary (ARCHITECTURE §5, §3.1).
//
// A `session/prompt` the runtime rejects carries a code, a message and sometimes a `data`
// bag. The code is read: `PRE_ADMISSION` and `refusedBeforeAdmission` decide from it whether
// a turn started, and that decides whether the in-flight marker is cleared. The message is
// shown, so it is sanitised. The `data` bag is read by nothing, and the ACP SDK notes it can
// carry MCP environment and header values — a credential with no reader is a credential that
// should not be copied into an Error the host keeps.

import { describe, expect, test } from "bun:test"
import { rawFailureMessage } from "../src/acp/client.ts"
import { harness, userPrompt } from "./lib/harness.ts"

describe("an error a child raised", () => {
  test("its code survives, because admission reads it, and its data does not", async () => {
    const h = harness({
      turns: [
        [
          {
            failPrompt: "upstream refused the turn",
            failCode: -31001,
            failData: { apiKey: "sk-abc123def456", mcp: { Authorization: "bearer abcdef" } },
          },
        ],
      ],
    })
    try {
      const result = await h.settle({ prompt: userPrompt("go") })
      expect(result.error).toBeDefined()
      // SAFETY: `translate` builds the error this provider rejects a turn with, and this is
      // the shape it publishes: `code` when ACP gave one, and nothing else of its own.
      const error = result.error as Error & { code?: number; data?: unknown }
      // The code is a fact about where the failure happened and what may run next.
      expect(error.code).toBe(-31001)
      // Nothing reads the bag, and it can hold what the runtime put in an MCP environment.
      expect(error.data).toBeUndefined()
      expect(Object.keys(error)).toEqual(["code"])
    } finally {
      await h.dispose()
    }
  }, 30_000)

  test("URL credentials, userinfo passwords and bare slash tokens are redacted", async () => {
    const bare = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH"
    const blob = "C:\\Users\\dagobert-ai\\.vibe\\logs\\session\\plugins\\tmp\\blob-7e11bbf5825c117f-4e43075fc79576dc"
    const prompt =
      "upstream failed: https://api.mistral.ai/v1/models?api_key=sk-abc123def456 " +
      "https://user:SuperSecretPassw0rd@host/x " +
      `x /${bare} y denied ${blob}`
    const h = harness({ turns: [[{ failPrompt: prompt, failCode: -32000 }]] })
    try {
      const result = await h.settle({ prompt: userPrompt("go") })
      const message = String((result.error as Error).message)
      expect(message).toContain("api_key=[redacted]")
      expect(message).toContain("https://user:[redacted]@host/x")
      expect(message).toContain("x [redacted] y")
      expect(message).not.toContain("sk-abc123def456")
      expect(message).not.toContain("SuperSecretPassw0rd")
      expect(message).not.toContain(bare)
      // translate() uses the strict sanitize boundary; only the discovery notice
      // re-reads the raw diagnostic through the narrowed Windows-path rule.
      expect(message).not.toContain("blob-7e11bbf5825c117f-4e43075fc79576dc")
    } finally {
      await h.dispose()
    }
  }, 30_000)

  test.each([
    {
      label: "a wrapped failure",
      prompt: "upstream failed https://user:SuperSecretPassw0rd@host/x",
      code: -32603,
      refusal: false,
    },
    {
      label: "a sign-in refusal",
      prompt: "Sign in to Mistral to continue. https://user:SuperSecretPassw0rd@host/x",
      code: -32000,
      refusal: true,
    },
  ])("rawFailureMessage keeps the raw diagnostic behind $label", async ({ prompt, code, refusal }) => {
    const h = harness({ turns: [[{ failPrompt: prompt, failCode: code }]] })
    try {
      const result = await h.settle({ prompt: userPrompt("go") })
      expect(String((result.error as Error).message).includes("Mistral Vibe is not signed in")).toBe(refusal)
      expect(rawFailureMessage(result.error)).toBe(prompt)
    } finally {
      await h.dispose()
    }
  }, 30_000)

  test("a credential printed into the message is redacted, at any length", async () => {
    // A live 401 printed the key itself. The message is what reaches the user, so the shape
    // rule has to catch it even though nothing named it and it is short (§5).
    const h = harness({
      turns: [[{ failPrompt: "upstream 401: sk-abc123def456 rejected by the gateway", failCode: -32603 }]],
    })
    try {
      const result = await h.settle({ prompt: userPrompt("go") })
      // SAFETY: a rejected turn is an `Error`, which is what the rejection carries.
      const message = String((result.error as Error).message)
      expect(message).toContain("[redacted]")
      expect(message).not.toContain("sk-abc123def456")
    } finally {
      await h.dispose()
    }
  }, 30_000)

  // Vibe answers every sign-in and API key refusal with -32000 (`vibe/acp/exceptions.py`),
  // whatever the message says.
  test.each(["Sign in to Mistral to continue.", "Vibe couldn't authenticate you. Update Vibe or sign in again."])(
    "'%s' names the setup command and keeps its code",
    async (refusal) => {
      const h = harness({ turns: [[{ failPrompt: refusal, failCode: -32000 }]] })
      try {
        const { error } = await h.settle({ prompt: userPrompt("go") })
        expect(error).toMatchObject({ code: -32000 })
        expect(String(error)).toContain("Mistral Vibe is not signed in")
        expect(String(error)).toContain("`vibe --setup`")
      } finally {
        await h.dispose()
      }
    },
    30_000,
  )

  test("a sign-in word in the child's log does not make another failure a sign-in failure", async () => {
    const h = harness({
      turns: [],
      refuseConfig: {
        configId: "model",
        value: "test-model",
        code: -32603,
        message: "disk full",
        stderr: "mcp server github: 401 Unauthorized",
      },
    })
    try {
      const { error } = await h.settle({ prompt: userPrompt("go") })
      expect(String(error)).toContain("disk full")
      expect(String(error)).not.toContain("not signed in")
    } finally {
      await h.dispose()
    }
  }, 30_000)
})
