// Accounts and billing (ARCHITECTURE §5; A3).
//
// Two layers: `balanceOf` as data, and the session layer. No account answer refuses a turn:
// only the user's own `allowPayg: false` does. Nothing here reads or stores a credential — the
// fake reports what Vibe's own `account/read` would.

import { describe, expect, onTestFinished, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { balanceOf, Refused } from "../src/acp/sessions.ts"
import { layerEnv } from "../src/config.ts"
import { conversation, harness, settleTurn, userPrompt, type Settled, notices } from "./lib/harness.ts"

/** The budget view a subscription account carries. */
const NO_PAYG = { usagePercentage: 12.5, resetAt: "2026-12-01T00:00:00Z", paygEnabled: false }
const CHAT = { status: "ready", plan: { kind: "chat", name: "PRO", title: "Pro" }, apiKey: null, budget: NO_PAYG }
const API = { ...CHAT, plan: { kind: "api", name: "SCALE", title: "Pay-as-you-go" }, budget: null }

describe("opt-in account failover", () => {
  const available = { ...CHAT, budget: { ...NO_PAYG, resetAt: "2099-01-01T00:00:00Z" } }
  const spent = { ...available, budget: { ...available.budget, usagePercentage: 100 } }
  const earlierToday = `${new Date().toISOString().slice(0, 10)}T00:00:00Z`
  const env = {
    ...process.env,
    MISTRAL_API_KEY: "test-primary",
    Mistral_Api_Key: "test-primary",
    VIBE_FAILOVER_FIRST: "test-unreadable",
    VIBE_FAILOVER_BACKUP: "test-backup",
  }

  test("opens a replacement on a fresh conversation before any prompt is sent", async () => {
    const h = harness(
      { accountByKey: { "test-primary": spent, "test-backup": available }, turns: [[{ text: "backup answered" }]] },
      { env, allowPayg: false, failoverKeys: ["VIBE_FAILOVER_BACKUP"] },
    )
    try {
      h.sessions.warm(h.cwd)
      const turn = await h.settle({ prompt: userPrompt("one") })
      expect(turn.error).toBeUndefined()
      expect(turn.parts).toContainEqual(expect.objectContaining({ type: "text-delta", delta: "backup answered" }))
      expect(h.entries("recv").filter((entry) => entry.method === "session/new")).toHaveLength(2)
      const wire = h.entries("recv")
      const packets = wire.filter((entry) => entry.method === "session/prompt")
      expect(packets).toHaveLength(1)
      const [primary, standby] = wire.filter((entry) => entry.method === "_account/read")
      expect(packets[0]?.pid).toBe(standby?.pid)
      expect(packets[0]?.pid).not.toBe(primary?.pid)
      expect(h.events.filter((entry) => entry.event === "child.adopted")).toHaveLength(1)
      expect(h.entries("start").every((entry) => entry.standbyEnv === false)).toBe(true)
      expect(h.entries("start").find((entry) => entry.pid === standby?.pid)?.apiKeySpellings).toBe(1)
    } finally {
      await h.dispose()
    }
  })

  test("loads the same session and keeps the backup for later turns", async () => {
    const h = harness(
      {
        accountByRead: [available, spent, spent],
        accountByKey: { "test-backup": available },
        turns: [[{ text: "one" }], [{ text: "two" }], [{ text: "three" }], [{ text: "independent" }]],
      },
      { env, allowPayg: false, failoverKeys: ["VIBE_FAILOVER_BACKUP"] },
    )
    try {
      expect((await h.settle({ prompt: userPrompt("one") })).error).toBeUndefined()
      expect((await h.settle({ prompt: conversation("one", "two") })).error).toBeUndefined()
      expect(await h.sessions.reconnect("session-1")).toBe("ready")
      expect((await h.settle({ prompt: conversation("one", "two", "three") })).error).toBeUndefined()
      const requests = h.entries("recv")
      const journalOpens = requests.flatMap((entry) =>
        entry.method === "session/new" || entry.method === "session/load" ? [[entry.method, entry.sessionId]] : [],
      )
      const originalId = journalOpens[0]?.[1]
      expect(originalId).toBeString()
      expect(journalOpens).toEqual([["session/new", originalId], ["session/load", originalId], ["session/load", originalId]])
      expect(h.prompts()).toHaveLength(3)

      expect((await h.settle({ sessionID: "session-2", prompt: userPrompt("independent") })).error).toBeUndefined()
      const independent = h.entries("recv").slice(requests.length).filter((entry) => entry.method === "_account/read")
      expect(independent.map((entry) => entry.accountFromKey)).toEqual([false, false])
    } finally {
      await h.dispose()
    }
  })

  test("never dispatches to an API-plan fallback or retries after a quota refusal", async () => {
    const cases = [
      [spent, API, 0],
      [spent, { ...available, budget: { ...available.budget, paygEnabled: true } }, 0],
      [available, available, 1],
    ] as const
    for (const [primary, backup, count] of cases) {
      const h = harness(
        {
          accountByKey: { "test-primary": primary, "test-backup": backup },
          turns: [[{ failPrompt: "You're out of Vibe allowance.", failCode: -31001 }]],
        },
        { env, allowPayg: false, failoverKeys: ["VIBE_FAILOVER_BACKUP"] },
      )
      try {
        expect((await h.settle({ prompt: userPrompt("one") })).error).toBeDefined()
        expect(h.prompts()).toHaveLength(count)
        expect(h.entries("start")).toHaveLength(count === 0 ? 2 : 1)
      } finally {
        await h.dispose()
      }
    }
  })

  const weeklySpent = {
    ...available,
    budget: { ...available.budget, windows: [{ name: "week", usagePercentage: 100, resetsAt: "2099-01-08T00:00:00Z" }] },
  }
  test.each([
    ["unreadable", spent, { ...available, budget: null }],
    ["weekly allowance spent", weeklySpent, weeklySpent],
  ] as const)("skips missing or ineligible standbys (%s) in order", async (_label, primary, firstStandby) => {
    const h = harness(
      {
        accountByKey: {
          "test-primary": primary,
          "test-unreadable": firstStandby,
          "test-backup": available,
        },
        turns: [[{ text: "backup answered" }]],
      },
      { env, allowPayg: false, failoverKeys: ["VIBE_FAILOVER_MISSING", "VIBE_FAILOVER_FIRST", "VIBE_FAILOVER_BACKUP"] },
    )
    try {
      expect((await h.settle({ prompt: userPrompt("one") })).error).toBeUndefined()
      expect(h.entries("start")).toHaveLength(3)
      expect(h.prompts()).toHaveLength(1)
      expect(notices(h).map((entry) => entry.message)).toEqual([
        "Vibe switched to the standby account configured by VIBE_FAILOVER_BACKUP.",
      ])
    } finally {
      await h.dispose()
    }
  })

  test.each([
    ["pay-as-you-go changes", { paygEnabled: true }, "no longer confirms that pay-as-you-go is off"],
    ["the budget expires", { resetAt: earlierToday }, "did not confirm a current allowance"],
  ] as const)("refuses another prompt on the standby if %s", async (_label, finalBudget, reason) => {
    const changed = { ...available, budget: { ...available.budget, ...finalBudget } }
    const h = harness(
      {
        accountByKey: { "test-primary": spent },
        accountByRead: [available, available, changed],
        turns: [[{ text: "one" }], [{ text: "two" }]],
      },
      { env, allowPayg: false, failoverKeys: ["VIBE_FAILOVER_BACKUP"] },
    )
    try {
      expect((await h.settle({ prompt: userPrompt("one") })).error).toBeUndefined()
      const turn = await h.settle({ prompt: conversation("one", "two") })
      expect(String(turn.error)).toContain(reason)
      expect(h.prompts()).toHaveLength(1)
    } finally {
      await h.dispose()
    }
  })

  test.each(["weekly reset earlier today", "primary model changed"])("does not switch when the %s", async (cause) => {
    const weeklyExpired = {
      ...available,
      budget: { ...available.budget, windows: [{ name: "week", usagePercentage: 100, resetsAt: earlierToday }] },
    }
    const h = harness(
      {
        models: TWO_MODELS,
        accountByKey: {
          "test-primary": cause === "weekly reset earlier today" ? weeklyExpired : spent,
          "test-backup": available,
        },
        switchOnAccount: cause === "primary model changed" ? "other" : undefined,
        switchOnAccountKey: "test-primary",
        turns: [[{ text: "must not run" }]],
      },
      { env, allowPayg: false, failoverKeys: ["VIBE_FAILOVER_BACKUP"] },
    )
    onTestFinished(h.dispose)
    const turn = await h.settle({ prompt: userPrompt("one") })
    const reason = cause === "primary model changed" ? "model" : "did not confirm a current allowance"
    expect(String(turn.error)).toContain(reason)
    expect(h.entries("start")).toHaveLength(1)
    expect(h.prompts()).toHaveLength(0)
  })

  test.each(["load failure", "model change during account read"])("tries the next standby after %s", async (failure) => {
    const h = harness(
      {
        models: TWO_MODELS,
        accountByRead: [available, spent],
        accountByKey: { "test-unreadable": available, "test-backup": available },
        load: failure === "load failure" ? { error: "session unavailable", errorKey: "test-unreadable" } : undefined,
        switchOnAccount: failure === "load failure" ? undefined : "other",
        switchOnAccountKey: "test-unreadable",
        turns: [[{ text: "one" }], [{ text: "two" }]],
      },
      { env, allowPayg: false, failoverKeys: ["VIBE_FAILOVER_FIRST", "VIBE_FAILOVER_BACKUP"] },
    )
    try {
      await h.drive({ prompt: userPrompt("one") })
      await h.drive({ prompt: conversation("one", "two") })
      expect(h.prompts()).toHaveLength(2)
      expect(notices(h).map((entry) => entry.message)).toEqual([
        "Vibe switched to the standby account configured by VIBE_FAILOVER_BACKUP.",
      ])
    } finally {
      await h.dispose()
    }
  })

  test("still reports top-up usage if a primary turn crosses the allowance", async () => {
    const paidSpent = { ...spent, budget: { ...spent.budget, paygEnabled: true } }
    const h = harness(
      { accountByRead: [available, paidSpent], turns: [[{ text: "one" }]] },
      { env, allowPayg: false, failoverKeys: ["VIBE_FAILOVER_BACKUP"] },
    )
    onTestFinished(h.dispose)
    await h.drive({ prompt: userPrompt("one") })
    expect(notices(h).map((entry) => entry.message)).toEqual([SPENT_NOTICE])
  })
})

describe("the reading one account answer gives", () => {
  test("a ready chat account's budget view is the reading", () => {
    const read = { usage: 12.5, reset: Date.parse(NO_PAYG.resetAt), payg: false }
    expect(balanceOf(CHAT)).toEqual(read)
    expect(balanceOf({ ...CHAT, plan: { kind: "chat", title: "Team" } })).toEqual(read)
  })

  test("an absent or undecodable budget view is an empty reading", () => {
    for (const budget of [undefined, null, "none", {}]) {
      expect(balanceOf({ ...CHAT, budget })).toEqual({})
    }
  })

  test("a field that cannot be read is left out of the reading, and the others are kept", () => {
    const read = { usage: 12.5, reset: Date.parse(NO_PAYG.resetAt) }
    expect(balanceOf({ ...CHAT, budget: { ...NO_PAYG, paygEnabled: undefined } })).toEqual(read)
    // Only a literal boolean says whether the top-up is on, so a string is not one.
    expect(balanceOf({ ...CHAT, budget: { ...NO_PAYG, paygEnabled: "false" } })).toEqual(read)
    expect(balanceOf({ ...CHAT, budget: { usagePercentage: "12", resetAt: 5, paygEnabled: false } })).toEqual({
      payg: false,
    })
  })

  test("only a ready chat account has a usage figure", () => {
    expect(balanceOf({ ...CHAT, plan: { kind: "api" } })).toEqual({ otherPlan: "api" })
    expect(balanceOf({ ...CHAT, plan: { kind: "mistral_code" } })).toEqual({ otherPlan: "mistral_code" })
    expect(balanceOf({ ...CHAT, plan: undefined })).toEqual({})
    expect(balanceOf({ ...CHAT, status: "unavailable" })).toEqual({})
  })
})

/** Two models, for the cases that change one mid-session. */
const TWO_MODELS = [
  { id: "test-model", name: "Test", thinking: ["low"] },
  { id: "other", name: "Other", thinking: ["low"] },
]

/** One turn that has to reach Vibe and end without an error. */
async function answers(h: ReturnType<typeof harness>) {
  const result = await h.settle({ prompt: userPrompt("go") })
  expect(result.error).toBeUndefined()
  expect(h.prompts()).toHaveLength(1)
  return result
}

describe("no account answer refuses a turn", () => {
  const accounts: ReadonlyArray<readonly [string, object]> = [
    ["a chat plan", CHAT],
    ["a Team plan with no budget view", { ...CHAT, plan: { kind: "chat", title: "Team" }, budget: null }],
    ["an API plan", API],
    ["a Mistral Code plan", { ...CHAT, plan: { kind: "mistral_code" }, budget: null }],
    ["an unknown plan", { ...CHAT, plan: { kind: "enterprise" } }],
    ["no plan", { ...CHAT, plan: undefined }],
    ["a workspace key", { ...CHAT, apiKey: { scope: "workspace" } }],
    ["a Codestral key", { ...CHAT, apiKey: { scope: "codestral" } }],
    ["a key with no scope", { ...CHAT, apiKey: {} }],
    ["an unavailable status", { status: "unavailable" }],
    ["a missing key status", { status: "missing_key" }],
    ["an unauthorized status", { status: "unauthorized" }],
    ["an unknown status", { ...CHAT, status: "later" }],
    ["no status", { ...CHAT, status: undefined }],
  ]

  for (const [name, account] of accounts) {
    test(`${name} is prompted and answered`, async () => {
      const h = harness({ account, turns: [[{ text: "answered" }]] })
      const result = await answers(h)
      expect(result.parts).toContainEqual(expect.objectContaining({ type: "text-delta", delta: "answered" }))
      expect(notices(h).filter((entry) => entry.level === "error")).toEqual([])
      await h.dispose()
    })
  }

  test("a failed account read runs the turn", async () => {
    const h = harness({ failAccount: true, turns: [[{ text: "answered" }]] })
    await answers(h)
    expect(notices(h)).toEqual([])
    expect(h.entries("recv").filter((entry) => entry.method === "_identity/read")).toHaveLength(0)
    await h.dispose()
  })

  test("an account read that never answers is given up on, and the turn runs", async () => {
    const h = harness({ hangAccount: true, turns: [[{ text: "answered" }]] }, { accountReadMs: 200 })
    await answers(h)
    await h.dispose()
  })

  test("a turn aborted during the account read is cancelled, and sends nothing", async () => {
    const abort = new AbortController()
    const h = harness(
      { hangAccount: true, turns: [[{ text: "must not run" }]] },
      { accountReadMs: 60_000 },
    )
    const running = h.settle({ prompt: userPrompt("go"), signal: abort.signal })
    while (h.entries("recv").every((entry) => entry.method !== "_account/read")) await Bun.sleep(10)
    abort.abort()
    const result = await running
    expect(h.prompts()).toHaveLength(0)
    expect(notices(h)).toEqual([])
    expect(h.events.map((event) => event.event)).not.toContain("allowance.unread")
    expect(result.error === undefined || String(result.error).includes("cancelled")).toBe(true)
    await h.dispose()
  })

  // Vibe raises its own error for a credential it cannot use, and the client turns it into the
  // way to sign in.
  test("a rejected credential still fails with the sign-in help", async () => {
    const h = harness({
      account: { status: "unauthorized" },
      turns: [[{ failPrompt: "Missing API key for mistral provider.", failCode: -32000 }]],
    })
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(String(result.error)).toContain("Mistral Vibe is not signed in")
    expect(String(result.error)).toContain("`vibe --setup`")
    await h.dispose()
  })

  test("a model switch pushed during the account read refuses the turn and drops the attestation", async () => {
    const h = harness({
      models: TWO_MODELS,
      switchOnAccount: "other",
      turns: [[{ text: "must not run" }]],
    })
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(String(result.error)).toMatch(/model/)
    // The account answer described a model other than the one that would run.
    expect(h.prompts()).toHaveLength(0)
    await h.dispose()
  })

  test("the account is read once per session and again after a model change", async () => {
    const h = harness({
      models: TWO_MODELS,
      turns: [[{ text: "a" }], [{ text: "b" }], [{ text: "c" }]],
    })
    // The gate's own reads, which the wire count cannot separate from the follow read
    // every turn makes afterwards (§5).
    const checks = (): number => h.events.filter((event) => event.event === "allowance.checked").length
    await settleTurn(h.sessions, { prompt: userPrompt("one") })
    expect(checks()).toBe(1)
    // A later turn on the same model reuses the answer it already read.
    await settleTurn(h.sessions, { prompt: conversation("one", "two") })
    expect(checks()).toBe(1)
    // An effective model change re-reads it.
    await settleTurn(h.sessions, { prompt: conversation("one", "two", "three"), model: "other" })
    expect(checks()).toBe(2)
    // Two gate reads and one follow read per turn.
    expect(h.entries("recv").filter((entry) => entry.method === "_account/read")).toHaveLength(5)
    await h.dispose()
  })
})

/** The variable a `MISTRAL_API_KEY` reaches Vibe through, from either place a user can set it. */
describe("MISTRAL_API_KEY reaches Vibe", () => {
  const { MISTRAL_API_KEY: _dropped, ...without } = process.env
  for (const [name, env] of [
    ["from the user's environment", { ...without, MISTRAL_API_KEY: "synthetic-not-a-real-key" }],
    ["from the `env` setting", layerEnv(without, { MISTRAL_API_KEY: "synthetic-not-a-real-key" })],
  ] as const) {
    test(name, async () => {
      const h = harness({ turns: [[{ text: "a" }]] }, { env })
      await h.settle({ prompt: userPrompt("go") })
      expect(h.childEnv().MISTRAL_API_KEY).toBe("set")
      await h.dispose()
    })
  }
})

// The account's own setting, followed rather than refused (§5). The budget view is what the
// plugin reads: `usagePercentage` is the share of the subscription allowance spent, `resetAt`
// the day that period resets, and `paygEnabled` the switch its owner set. The paths and the
// fractional percentage are a live `_account/read` answer, not an invention.
const SPENT_NOTICE = "Your Vibe allowance is used up; turns are now paid from your top-up credit."
const RESET = "2026-12-01T00:00:00Z"
const RESET_DAY = "2026-12-01"

/** A reset day unambiguously ahead of any run of this suite. */
const FUTURE_RESET = "2999-01-01T00:00:00Z"

const FUTURE_DAY = "2999-01-01"

/** A reset day unambiguously in the past, so the period it named has rolled over. */
const PAST_RESET = "2020-01-01T00:00:00Z"


/** The refusal `allowPayg: false` raises, with the reset day the answer names. */
const GUARD = (day?: string): string =>
  "vibe-agent: your Vibe allowance is used up and pay-as-you-go is off in vibe-agent.json. " +
  (day === undefined ? "Remove that setting." : `Remove that setting, or wait for the reset on ${day}.`)

/** What `allowPayg: false` refuses with when no reading carries a usage figure. */
const NO_USAGE =
  "vibe-agent: Vibe reports no usage for this account or model, so the `allowPayg: false` limit in vibe-agent.json " +
  "cannot be applied. The read may have failed, so try sending the message again. If your sign-in was rejected, run " +
  "`vibe --setup`. If your organisation hides usage, or the model is not on Mistral, turns run only without that setting."

/** The explanation Mistral's usage-limit error is translated into. */
const EXPLAINED = (day?: string): string =>
  "vibe-agent: the Vibe allowance on this account is used up, so Vibe refused the turn. Turn pay-as-you-go " +
  "on for Vibe in the Mistral dashboard at admin.mistral.ai to bill the next one to your top-up credit" +
  (day === undefined ? "." : `, or wait for the reset on ${day}.`)

/** Vibe's own `UsageLimitError` (`vibe/acp/exceptions.py:124-137`): `-31001`, and this text. */
const USAGE_LIMIT = "You're out of Vibe allowance."

/**
 * A refusal as `notify` receives it: the sentence the turn fails with, and the log line, which
 * is that sentence without the `vibe-agent:` marker `Notifier` composes for itself (§3.11).
 */
const refusal = (message: string) => ({
  level: "error" as const,
  message,
  options: { line: message.replace(/^vibe-agent: /, "") },
})

/** One `budget` view, with the reset day only when the case wants the account to name one. */
function budget(usagePercentage: number, paygEnabled: boolean, resetAt?: string) {
  return resetAt === undefined
    ? { usagePercentage, paygEnabled }
    : { usagePercentage, paygEnabled, resetAt }
}

const account = (usagePercentage: number, paygEnabled: boolean, resetAt?: string) => ({
  ...CHAT,
  budget: budget(usagePercentage, paygEnabled, resetAt),
})

/**
 * The sentence a failed turn carries. Every case that reads one asserts `Refused` (an `Error`)
 * first, which is what makes this a reading of that error and not of whatever a turn failed with.
 */
function refusalText(result: Settled): string {
  // SAFETY: the assertion each caller makes is the one that establishes this `Refused`.
  return (result.error as Refused).message
}

describe("the allowance the account reports", () => {
  test("an enabled top-up reaches the prompt, and says nothing before it", async () => {
    const h = harness({ account: account(42.5, true, RESET), turns: [[{ text: "billed" }]] })
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(result.error).toBeUndefined()
    expect(h.prompts()).toHaveLength(1)
    expect(notices(h)).toEqual([])
    await h.dispose()
  })

  test("the turn that crosses the allowance is noticed once, and the period is not repeated", async () => {
    const h = harness({
      accountByRead: [account(97.5, true, RESET), account(100.4, true, RESET), account(131, true, RESET)],
      turns: [[{ text: "a" }], [{ text: "b" }]],
    })
    await settleTurn(h.sessions, { prompt: userPrompt("one") })
    // The gate read headroom, and the read after that turn is the first to see it spent.
    expect(notices(h)).toEqual([{ level: "warning", message: SPENT_NOTICE }])

    // A later turn of the same period spends more of it, and is not news again.
    await settleTurn(h.sessions, { prompt: conversation("one", "two") })
    expect(notices(h)).toEqual([{ level: "warning", message: SPENT_NOTICE }])
    await h.dispose()
  })

  test("a new allowance period is noticed again", async () => {
    const LATER = "2027-01-01T00:00:00Z"
    const h = harness({
      accountByRead: [account(100.4, true, RESET), account(100.4, true, RESET), account(100.4, true, LATER)],
      turns: [[{ text: "a" }], [{ text: "b" }]],
    })
    await settleTurn(h.sessions, { prompt: userPrompt("one") })
    expect(notices(h).map((entry) => entry.message)).toEqual([SPENT_NOTICE])
    // The second turn spends a period of its own, so the same fact is news once more.
    await settleTurn(h.sessions, { prompt: conversation("one", "two") })
    expect(notices(h).map((entry) => entry.message)).toEqual([SPENT_NOTICE, SPENT_NOTICE])
    await h.dispose()
  })

  test("nothing is noticed while the top-up is off: Mistral refuses instead", async () => {
    const h = harness({ account: account(100.4, false, RESET), turns: [[{ text: "a" }]] })
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(result.error).toBeUndefined()
    expect(notices(h)).toEqual([])
    await h.dispose()
  })
})

describe("an exhausted allowance with the top-up off", () => {
  test("the turn fails with the dashboard switch and the reset day, not Vibe's own sentence", async () => {
    const h = harness({
      account: account(100.4, false, RESET),
      turns: [[{ failPrompt: `${USAGE_LIMIT} It resets on December 1, 2026.`, failCode: -31001 }]],
    })
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(result.error).toBeInstanceOf(Refused)
    expect(refusalText(result)).toBe(EXPLAINED(RESET_DAY))
    // The same sentence reaches a surface: the stream error is the only other reading, and it
    // is the one a user watching another session never sees (§3.11).
    expect(notices(h)).toEqual([refusal(EXPLAINED(RESET_DAY))])
    await h.dispose()
  })

  test("the reset clause is dropped when the account names no reset day", async () => {
    const h = harness({
      account: account(100.4, false),
      turns: [[{ failPrompt: USAGE_LIMIT, failCode: -31001 }]],
    })
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(refusalText(result)).toBe(EXPLAINED())
    expect(notices(h)).toEqual([refusal(EXPLAINED())])
    await h.dispose()
  })

  test("an unreadable read after a turn keeps the previous reading", async () => {
    const h = harness({
      accountByRead: [account(50, false, FUTURE_RESET), { ...CHAT, budget: null }],
      turns: [[{ text: "a" }], [{ failPrompt: USAGE_LIMIT, failCode: -31001 }]],
    })
    await settleTurn(h.sessions, { prompt: userPrompt("one") })
    const result = await settleTurn(h.sessions, { prompt: conversation("one", "two") })
    // The reset day is the one only the earlier reading named.
    expect(refusalText(result)).toBe(EXPLAINED(FUTURE_DAY))
    await h.dispose()
  })

  test("a failure that is not the usage limit keeps its own message", async () => {
    const h = harness({
      account: account(100.4, false, RESET),
      turns: [[{ failPrompt: "the model answered an error", failCode: -32603 }]],
    })
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(refusalText(result)).toMatch(/the model answered an error/)
    expect(notices(h)).toEqual([])
    await h.dispose()
  })
})

describe("allowPayg: false", () => {
  const spent = { account: account(100.4, false, RESET) }

  test("a spent allowance is refused before the prompt, naming the setting and the reset day", async () => {
    const h = harness({ ...spent, turns: [[{ text: "must not run" }]] }, { allowPayg: false })
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(result.error).toBeInstanceOf(Refused)
    expect(refusalText(result)).toBe(GUARD(RESET_DAY))
    expect(h.prompts()).toHaveLength(0)
    expect(notices(h)).toEqual([refusal(GUARD(RESET_DAY))])
    await h.dispose()
  })

  test("the date clause is dropped when the account names no reset day", async () => {
    const h = harness({ account: account(100.4, false), turns: [[{ text: "must not run" }]] }, { allowPayg: false })
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(refusalText(result)).toBe(GUARD())
    expect(h.prompts()).toHaveLength(0)
    await h.dispose()
  })

  test("a reading under 100% is admitted", async () => {
    const h = harness(
      { account: account(99.9, false, RESET), turns: [[{ text: "the last of it" }]] },
      { allowPayg: false },
    )
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(result.error).toBeUndefined()
    expect(h.prompts()).toHaveLength(1)
    await h.dispose()
  })

  test("the turn that crosses 100% runs, and the next one is refused", async () => {
    // The reading that shows it arrived after the turn that crossed it, so one turn can still
    // run on a spent allowance. That is the setting's documented cost, not a race to close.
    // A reset day still ahead, so the period is the one still running: the scenario is
    // date-independent, and no re-read of a passed reset day steps in between the two reads.
    const h = harness(
      { accountByRead: [account(99.9, false, FUTURE_RESET), account(100.4, false, FUTURE_RESET)], turns: [[{ text: "a" }]] },
      { allowPayg: false },
    )
    const first = await h.settle({ prompt: userPrompt("one") })
    expect(first.error).toBeUndefined()
    expect(h.prompts()).toHaveLength(1)

    const second = await settleTurn(h.sessions, { prompt: conversation("one", "two") })
    expect(refusalText(second)).toBe(GUARD(FUTURE_DAY))
    expect(h.prompts()).toHaveLength(1)
    await h.dispose()
  })

  test("absent follows the account: a spent allowance is not refused here", async () => {
    const h = harness({ account: account(140, true, RESET), turns: [[{ text: "paid" }]] })
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(result.error).toBeUndefined()
    expect(h.prompts()).toHaveLength(1)
    // The account is followed, so the crossing is reported rather than refused.
    expect(notices(h)).toEqual([{ level: "warning", message: SPENT_NOTICE }])
    await h.dispose()
  })

  test("an account with no usage figure is refused before the prompt, on one account read", async () => {
    const h = harness({ account: { ...CHAT, budget: null }, turns: [[{ text: "must not run" }]] }, { allowPayg: false })
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(result.error).toBeInstanceOf(Refused)
    expect(refusalText(result)).toBe(NO_USAGE)
    expect(h.prompts()).toHaveLength(0)
    expect(notices(h)).toEqual([refusal(NO_USAGE)])
    expect(h.entries("recv").filter((entry) => entry.method === "_account/read")).toHaveLength(1)
    await h.dispose()
  })

  // A session that has delivered nothing starts over after a refusal, and its gate reads again.
  // One resumed from storage keeps its Vibe session, so its gate has already run by the second
  // turn, and the figure it missed has to be asked for again.
  test("a resumed session reads a missing usage figure again on a later turn, and runs", async () => {
    // Two registries over one Vibe and one storage, as a restarted plugin has.
    const state = mkdtempSync(join(tmpdir(), "vibe-allowance-"))
    onTestFinished(() => rmSync(state, { recursive: true, force: true }))
    const before = harness({ account: account(3.2, false, FUTURE_RESET), turns: [[{ text: "a" }]] }, { state })
    await settleTurn(before.sessions, { prompt: userPrompt("one") })
    await before.sessions.dispose()

    const h = harness(
      {
        accountByRead: [{ ...CHAT, budget: null }, account(3.2, false, FUTURE_RESET)],
        turns: [[{ text: "recovered" }]],
      },
      { state, storage: before.storage, allowPayg: false },
    )
    const refused = await h.settle({ prompt: conversation("one", "two") })
    expect(refusalText(refused)).toBe(NO_USAGE)
    const recovered = await settleTurn(h.sessions, { prompt: conversation("one", "two") })
    expect(recovered.error).toBeUndefined()
    expect(h.prompts()).toHaveLength(1)
    // The recovery read it asked for, not a new session's gate.
    expect(h.events.filter((event) => event.event === "allowance.checked")).toHaveLength(1)
    await h.dispose()
    await before.dispose()
  })

  test("a gate that reads no usage figure refuses, whatever an earlier gate read", async () => {
    const h = harness(
      {
        models: [
          { id: "test-model", name: "Test", thinking: ["low"] },
          { id: "other", name: "Other", thinking: ["low"] },
        ],
        // The first gate, that turn's follow read, then the gate the model change earns.
        accountByRead: [account(50, false, FUTURE_RESET), account(50, false, FUTURE_RESET), { ...CHAT, budget: null }],
        turns: [[{ text: "a" }], [{ text: "must not run" }]],
      },
      { allowPayg: false },
    )
    await settleTurn(h.sessions, { prompt: userPrompt("one") })
    const result = await settleTurn(h.sessions, { prompt: conversation("one", "two"), model: "other" })
    expect(refusalText(result)).toBe(NO_USAGE)
    expect(h.prompts()).toHaveLength(1)
    await h.dispose()
  })

  // The figure may be another account's by then, so an answer without one ends its use.
  for (const [name, script] of [
    ["states no usage", { accountByRead: [account(3, false, FUTURE_RESET), { ...CHAT, budget: null }] }],
    ["never answers", { account: account(3, false, FUTURE_RESET), hangAccountAfter: 1 }],
  ] as const) {
    test(`an earlier figure is not used once a read ${name}`, async () => {
      const h = harness(
        { ...script, turns: [[{ text: "a" }], [{ text: "must not run" }]] },
        { allowPayg: false, accountReadMs: 200 },
      )
      expect((await settleTurn(h.sessions, { prompt: userPrompt("one") })).error).toBeUndefined()
      const result = await settleTurn(h.sessions, { prompt: conversation("one", "two") })
      expect(refusalText(result)).toBe(NO_USAGE)
      expect(h.prompts()).toHaveLength(1)
      await h.dispose()
    })
  }

  test("a turn stopped during the re-read before the guard raises no refusal", async () => {
    const abort = new AbortController()
    const h = harness(
      { account: account(100.4, false, PAST_RESET), hangAccountAfter: 1, turns: [[{ text: "must not run" }]] },
      { allowPayg: false, accountReadMs: 60_000 },
    )
    const running = h.settle({ prompt: userPrompt("go"), signal: abort.signal })
    while (h.entries("recv").filter((entry) => entry.method === "_account/read").length < 2) await Bun.sleep(10)
    abort.abort()
    await running
    expect(h.prompts()).toHaveLength(0)
    expect(notices(h)).toEqual([])
    await h.dispose()
  })

  // Both refuse on the gate's own reading, with no second read: usage at exactly 100 is
  // "at or past", and a reset day still ahead names the period still running.
  for (const [name, usage] of [
    ["usage exactly 100", 100],
    ["a reset day still ahead", 100.4],
  ] as const) {
    test(`${name} refuses on the gate's reading, with no second read`, async () => {
      const h = harness(
        { account: account(usage, false, FUTURE_RESET), turns: [[{ text: "must not run" }]] },
        { allowPayg: false },
      )
      const result = await h.settle({ prompt: userPrompt("go") })
      expect(result.error).toBeInstanceOf(Refused)
      expect(refusalText(result)).toBe(GUARD(FUTURE_DAY))
      expect(h.prompts()).toHaveLength(0)
      expect(h.entries("recv").filter((entry) => entry.method === "_account/read")).toHaveLength(1)
      await h.dispose()
    })
  }

  test("a reading whose reset day has passed is re-read before the guard, so a rolled-over period admits again", async () => {
    const h = harness(
      {
        accountByRead: [account(100.4, false, PAST_RESET), account(3.2, false, "2027-01-01T00:00:00Z")],
        turns: [[{ text: "after the reset" }]],
      },
      { allowPayg: false },
    )
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(result.error).toBeUndefined()
    expect(h.prompts()).toHaveLength(1)
    expect(notices(h)).toEqual([])
    // The gate's read, the re-read before the guard, and the turn's own follow read.
    expect(h.entries("recv").filter((entry) => entry.method === "_account/read")).toHaveLength(3)
    await h.dispose()
  })

  test("a re-read that states no usage still refuses", async () => {
    const h = harness(
      {
        accountByRead: [account(100.4, false, PAST_RESET), { ...CHAT, budget: undefined }],
        turns: [[{ text: "must not run" }]],
      },
      { allowPayg: false },
    )
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(notices(h)).toEqual([refusal(NO_USAGE)])
    expect(refusalText(result)).toBe(NO_USAGE)
    expect(h.prompts()).toHaveLength(0)
    expect(h.entries("recv").filter((entry) => entry.method === "_account/read")).toHaveLength(2)
    await h.dispose()
  })

})

const API_NOTICE =
  "Vibe is using a Mistral API plan, so turns may be billed at API rates, not to a Vibe subscription. " +
  'Set "paidUsageWarning": false in vibe-agent.json to turn this warning off.'

const API_REFUSED =
  "vibe-agent: Vibe is using a Mistral API plan, which has no allowance to measure and bills every turn, so " +
  "`allowPayg: false` in vibe-agent.json refuses it. Remove that setting to run the turn."

describe("the API plan warning", () => {
  test("is raised once, before the first prompt", async () => {
    const before: number[] = []
    const h = harness(
      { account: API, turns: [[{ text: "a" }], [{ text: "b" }]] },
      {
        notify: (_level, message) => {
          if (!message.startsWith("tools.bridged ")) before.push(h.prompts().length)
        },
      },
    )
    await settleTurn(h.sessions, { prompt: userPrompt("one") })
    await settleTurn(h.sessions, { prompt: conversation("one", "two") })
    expect(notices(h)).toEqual([{ level: "warning", message: API_NOTICE }])
    expect(before).toEqual([0])
    await h.dispose()
  })

  test("is raised by the read after a turn", async () => {
    const h = harness({ accountByRead: [CHAT, API], turns: [[{ text: "a" }]] })
    await settleTurn(h.sessions, { prompt: userPrompt("one") })
    expect(notices(h)).toEqual([{ level: "warning", message: API_NOTICE }])
    await h.dispose()
  })

  for (const [name, account] of [
    ["a chat plan", CHAT],
    ["a Mistral Code plan", { ...CHAT, plan: { kind: "mistral_code" } }],
    ["a model that is not on Mistral", { ...API, status: "unavailable" }],
  ] as const) {
    test(`is not raised for ${name}`, async () => {
      const h = harness({ account, turns: [[{ text: "a" }]] })
      await h.settle({ prompt: userPrompt("go") })
      expect(notices(h)).toEqual([])
      await h.dispose()
    })
  }

  for (const [name, account] of [
    ["the API plan warning", API],
    ["the spent allowance notice", { ...CHAT, budget: { ...NO_PAYG, usagePercentage: 140, paygEnabled: true } }],
  ] as const) {
    test(`paidUsageWarning: false silences ${name}`, async () => {
      const h = harness({ account, turns: [[{ text: "a" }]] }, { paidUsageWarning: false })
      await h.settle({ prompt: userPrompt("go") })
      expect(notices(h)).toEqual([])
      await h.dispose()
    })
  }
})

describe("allowPayg: false without a subscription figure", () => {
  const refusedBy = async (script: { readonly account?: object; readonly failAccount?: boolean }, message: string) => {
    const h = harness({ ...script, turns: [[{ text: "must not run" }]] }, { allowPayg: false, paidUsageWarning: false })
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(result.error).toBeInstanceOf(Refused)
    expect(refusalText(result)).toBe(message)
    expect(h.prompts()).toHaveLength(0)
    expect(notices(h)).toEqual([refusal(message)])
    await h.dispose()
  }

  test("refuses an API plan, whatever paidUsageWarning says", () => refusedBy({ account: API }, API_REFUSED))

  test("a refused API plan raises the refusal alone, with no warning that turns may be billed", async () => {
    const h = harness({ account: API, turns: [[{ text: "must not run" }]] }, { allowPayg: false })
    await h.settle({ prompt: userPrompt("go") })
    expect(notices(h)).toEqual([refusal(API_REFUSED)])
    await h.dispose()
  })

  test("refuses when the account read failed", () => refusedBy({ failAccount: true }, NO_USAGE))

  test("refuses when the account read never answers", async () => {
    const h = harness({ hangAccount: true, turns: [[{ text: "no" }]] }, { allowPayg: false, accountReadMs: 200 })
    const result = await h.settle({ prompt: userPrompt("go") })
    expect(refusalText(result)).toBe(NO_USAGE)
    expect(h.prompts()).toHaveLength(0)
    await h.dispose()
  })

  test("an API answer after a turn replaces the subscription figure", async () => {
    const h = harness(
      { accountByRead: [account(50, false, FUTURE_RESET), API], turns: [[{ text: "a" }], [{ text: "no" }]] },
      { allowPayg: false },
    )
    await settleTurn(h.sessions, { prompt: userPrompt("one") })
    const result = await settleTurn(h.sessions, { prompt: conversation("one", "two") })
    expect(refusalText(result)).toBe(API_REFUSED)
    expect(h.prompts()).toHaveLength(1)
    await h.dispose()
  })
})
