# Development workflows

[`CONTRIBUTING.md`](../CONTRIBUTING.md) is the short version: setup, the gate a pull request must pass, and the release
rules. This file covers the loops you repeat while developing: the scripted Vibe harness, live runs against a real
OpenCode, hot reload, and the traps that cost time when you meet them cold.

The suite needs no Vibe account and makes no model call. A live run does need `vibe-acp` 3.2.2 or newer, signed in.

## The test harness

`test/fake/agent.ts` is a scripted ACP agent. `test/lib/harness.ts` starts it as a real contained child process and
gives one test a `Sessions` instance, a memory store and helpers to drive one turn without OpenCode. Nothing is mocked
at module level: the test asserts what crossed the process boundary.

The fake reads a JSON script and logs every message it receives to `fake.jsonl`. `Harness` exposes that log:

| Helper | Reads |
| --- | --- |
| `h.prompts()` | the prompt text of every `session/prompt` the fake received |
| `h.entries(event)` | log entries with that `ev`, such as `recv`, `mcp-spawn`, `mcp-result` |
| `h.childEnv()` | only the environment variables a test asked about, never a dump |
| `h.events` | the same lifecycle notes `VIBE_AGENT_DEBUG` would log |
| `h.notified` | the level and sentence of every refusal this part raised |

### A first case

```ts
import { expect, test } from "bun:test"
import { finish, harness, userPrompt } from "./lib/harness.ts"

test("a turn reports the runtime's usage", async () => {
  const h = harness({
    usages: [{ inputTokens: 50, outputTokens: 20 }],
    turns: [[{ text: "done" }]],
  })
  try {
    const parts = await h.drive({ prompt: userPrompt("hello") })
    expect(finish(parts)?.usage.inputTokens.total).toBe(50)
    expect(finish(parts)?.usage.outputTokens.total).toBe(20)
  } finally {
    await h.dispose()
  }
})
```

`h.drive` runs a turn and returns its stream parts. `h.settle` returns `{ parts, error }` instead of throwing, which is
how a test reads a failed turn. `h.driveLive` returns the parts array as it fills plus a `done` promise, for a case that
has to act while the turn is still running. A case must call `h.dispose()`; a safety net in `test/lib/harness-net.ts`
ends whatever a failed case left running.

### Script fields and steps

The full reference is the comment block at the top of `test/fake/agent.ts`. The fields a case reaches for most:

| Field | Meaning |
| --- | --- |
| `models`, `initialModels` | the catalogue the fake advertises, and what it advertises before the first write |
| `turns: [[step, ...], ...]` | one step list per prompt that reaches the model, in order |
| `usage`, `usages` | the `PromptResponse.usage` for every turn, or one entry per turn |
| `lateUsage` | one cumulative `usage_update` sent after the reply, as Vibe's fire-and-forget send can arrive |
| `silent` | take a prompt without echoing it, as a non-VS-Code client sees |
| `onCancel`, `deafCancel` | what a running prompt does when cancelled, and whether an early cancel is dropped |
| `staleTurn` | the turn a crash left running, with the refusals a reopen gets |
| `load` | the `session/load` answer: replay, error, usage after the reply |

Step kinds include `{ text }`, `{ thought }`, `{ accept, messageId }` (the user message Vibe journals),
`{ call: { id, tool, input, status, text } }`, `{ update }`, `{ plan }`, `{ usage: { promptTokens, completionTokens } }`,
`{ permission }`, `{ mcpCall }` / `{ mcpCallAsync }`, `{ gate }`, `{ afterMs }`, `{ stop }`, and `{ exit }`.

`lateUsage` and the `usage` step are different clocks: the step is a `usage_update` in the middle of a turn; `lateUsage`
is the one that arrives after the reply. A test that reads the per-turn usage from `finish` wants `usage`/`usages`; one
that proves a late snapshot is reconciled wants `lateUsage`.

### Tools and a parked turn

A bridged host tool is exercised with `hostTools` and an `mcpCall` step:

```ts
import { PASSED_TOOLS, harness, userPrompt } from "./lib/harness.ts"

const h = harness(
  {
    turns: [[
      { call: { id: "c1", tool: "subagent", input: { prompt: "look around" } } },
      { permission: { id: "c1" } },
      { mcpCall: { tool: "subagent", input: { prompt: "look around" } } },
      { text: "delegated" },
    ]],
  },
  { hostTools: ["subagent"] },
)
await h.ready()
const turn = h.driveLive({ prompt: userPrompt("delegate this"), tools: [...PASSED_TOOLS] })
// The first stream ends at the park: `finish(turn.parts)` has reason `tool-calls`, and the
// tool-call part is in `turn.parts`. The continuation carries that assistant tool call and a
// `role: "tool"` result with the same toolCallId, and resolves the parked call.
await h.settle({ prompt: continuation, tools: [...PASSED_TOOLS] })
await turn.done
```

`hostTools: []` means automatic: the bridge is attached and advertises whatever the request passed, minus Vibe's own
tools in `"vibe"` mode — `"opencode"` mode advertises all of them. A non-empty array is an allowlist; `undefined` leaves
the bridge off. The exact parking, refusal and wake assertions are in `test/host-tools.test.ts`, which is the working
reference for this path.

### Tool modes and the hybrid park

`toolMode` is a harness option, and it defaults to `"vibe"`, not to the plugin's `"opencode"` default: every case
written before 0.5.0 describes Vibe's own tools, so a case that means the shipped default says `toolMode: "opencode"`
itself. In that mode the child's environment is `toolModeEnv("opencode", …)`, so `h.childEnv()["VIBE_ENABLED_TOOLS"]`
reads what Vibe would have received, and a case with no bridge can assert the refusal and its sentence.

The hybrid's 45 s answer is `backgroundAfterMs`, so no case waits it out. A case builds one from three things: a script
step that calls a bridged tool and gets no result (`mcpCall` blocks, as Vibe's own MCP client does), a
`backgroundAfterMs` well under the test timeout, and a `synthetic` surface built from `MemorySynthetic`
(`const recorder = new MemorySynthetic()`, then `synthetic: recorder.synthetic`). `recorder.calls` holds every item
posted — its `text`, `description`, `metadata` and `resume` — so a case asserts the exact
`<background-result kind="tool" id="NONCE-host-N" …>` envelope, and `recorder.fail` makes the host refuse one. An ask is not
answered by the plugin in this mode: a case drives a decline with `permissionAsked` and then `permissionReplied`
(`reply: "reject"`), followed by the `aborted` failure the host publishes. `test/host-tools.test.ts`
(`describe("the hybrid park")`) is the working reference.

### Temporary directories

One preload owns the temp policy (`test/lib/temp-root.ts`, listed in `bunfig.toml` before any test module loads). It
creates `<os temp>/ova-tests/<pid>-<4 hex>`, points `os.tmpdir()`, `TMPDIR`/`TEMP`/`TMP` and `XDG_DATA_HOME` at it, and
starts a detached janitor that removes the root when the run ends. The next run sweeps a root whose owning pid is gone
or that is older than 30 minutes, at most 20 per start. A link, a file or a non-directory in the parent is skipped.

Rules that follow:

- Never create a temp directory outside that root, and never remove the root yourself. A `mkdtempSync` needs no
  teardown.
- A child spawned by a test inherits the redirect only when it is given the suite's environment
  (`env: { ...process.env }`). Omit `env` and Bun passes its startup snapshot, which still points at the real temp
  directory.
- Run `bun run test` from the repository root. The preload resolves from there; from another directory the redirect is not
  installed.
- `XDG_DATA_HOME` is redirected because the plugin's own log lives in OpenCode's data directory. Without it, an
  activation in a test appends to the machine's real log.

## Live runs in a real OpenCode

A live run boots a real OpenCode server, loads the plugin from a checkout, and sends a real prompt to a real
`vibe-acp`. It spends your Vibe allowance, so the model budget is a hard constraint.

### The acceptance rig first

`tools/acceptance/live-session.mjs` is the supported way to drive one session and read what happened:

```sh
node tools/acceptance/live-session.mjs \
  --plugin-root <checkout> \
  --vibe-acp <path-to-vibe-acp> \
  --opencode <path-to-opencode> \
  --model vibe-agent/<catalog-id>#<variant> \
  --prompt-file <prompt.md> \
  --out <run-dir>
```

It copies the plugin into `<run-dir>/live-<timestamp>/`, isolates `HOME`, the XDG roots and the temp directory, and
writes `transcript.jsonl`, `plugin-stderr.log`, `opencode.log` and `summary.json`. It never writes into `--plugin-root`.
Optional flags include `--child-model`, `--work`, `--port`, `--host-tools off|auto|a,b`, `--tool-mode opencode|vibe`,
`--permission default|allow|ask`, `--answer once|always|reject`, `--answer-delay-ms <ms>`, `--linger-ms <ms>`,
`--deadline-ms` and `--reuse-plugin <dir>`.

`--tool-mode` writes the plugin option `toolMode`; left unset, the plugin's own default applies. `--permission ask` has
OpenCode ask for `shell` and `edit`, and every ask a listed session publishes is recorded in `summary.json`
(`permissions`); `--answer` replies to them in the order the rig first observes them, each after `--answer-delay-ms`,
so a parked call's ask is answered inside its 45 s bound or past it. `--linger-ms` keeps streaming after the
parent turn ends, so a wake turn is captured rather than cut off. [`tools/acceptance/README.md`](../tools/acceptance/README.md)
has the rest.

`--model` must be a Vibe model with an explicit variant. The rig refuses anything outside its `ALLOWED_MODELS` table,
and it checks the level as well as the id: the session model needs a high level, a child model a cheap one. Extend that
table in the script when a new cheap model is needed; there is no override flag.

Budget one prompt plus the turns a delegated child's wake provokes. Do not retry a failed run with a second prompt.
`summary.json` records `modelsObserved` and `modelBudgetViolations`, so you can prove what ran without reading the
transcript by hand.

### A manual session

Use this when you need to poke the HTTP API directly. The commands are bash; on Windows run them in Git Bash, which is
also Vibe's shell.

```sh
REAL_HOME="$HOME"
RUN="$REAL_HOME/ova-live-$(date +%s)"
mkdir -p "$RUN"/{home,work,tmp,xdg/config/opencode,xdg/data/opencode,xdg/cache,xdg/state}

export HOME="$RUN/home" USERPROFILE="$RUN/home"
export XDG_CONFIG_HOME="$RUN/xdg/config" XDG_DATA_HOME="$RUN/xdg/data" \
       XDG_CACHE_HOME="$RUN/xdg/cache" XDG_STATE_HOME="$RUN/xdg/state"
export TMPDIR="$RUN/tmp" TMP="$RUN/tmp" TEMP="$RUN/tmp"
export OPENCODE_DISABLE_PROJECT_CONFIG=1
export OPENCODE_PASSWORD="$(openssl rand -hex 16)"
export VIBE_HOME="$REAL_HOME/.vibe"
export VIBE_AGENT_DEBUG=1

# Only needed when title/compaction/summary point at another provider.
mkdir -p "$XDG_DATA_HOME/opencode"
[ -f "$REAL_HOME/.local/share/opencode/auth.json" ] && \
  cp "$REAL_HOME/.local/share/opencode/auth.json" "$XDG_DATA_HOME/opencode/auth.json"
```

`OPENCODE_DISABLE_PROJECT_CONFIG=1` stops a workspace's own `opencode.json` from changing the run. `VIBE_HOME` points
at your real Vibe home so the run reuses your sign-in and catalogue; the run's own `HOME` is empty. The copied
`auth.json` and the transcript stay inside `$RUN`; delete the directory when you are done.

Keep these values in a file and `source` it in every shell that talks to the server, or the second shell has a
different password and XDG root.

#### Point the plugin at the checkout

```json
{
  "model": "vibe-agent/<vibe-model>",
  "plugins": [{ "package": "<absolute path to this checkout>" }],
  "agents": {
    "build":      { "model": "vibe-agent/<vibe-model>#high" },
    "plan":       { "model": "vibe-agent/<vibe-model>#low" },
    "general":    { "model": "vibe-agent/<vibe-model>#low" },
    "explore":    { "model": "vibe-agent/<vibe-model>#low" },
    "title":      { "model": "<provider>/<cheap-model>" },
    "compaction": { "model": "<provider>/<cheap-model>" },
    "summary":    { "model": "<provider>/<cheap-model>" }
  }
}
```

Write it to `$XDG_CONFIG_HOME/opencode/opencode.json`. The plugin entry is an absolute path, so OpenCode loads this
checkout and not the published package.

Pin every agent your configuration defines, plus the three utility agents. Anything left unpinned can be chosen by
OpenCode's own default, which is how a cheap run becomes an expensive one. The utility agents must not be Vibe models:
`title`, `compaction` and `summary` requests that reach this provider fail by design.

The root `model` chooses the default model but discards a variant written there. Put the variant on the agent, or set
it on the session with the `model` call below. Choose the smallest Vibe model discovery offers for the work, and the
cheapest model your other provider offers for the utility agents; `ALLOWED_MODELS` in the rig is the binding list.

#### Start the server

```sh
cd "$RUN/work"
opencode serve --hostname 127.0.0.1 --port 4790 --print-logs
```

`--print-logs` shows the plugin's stderr. The plugin's own log file is the reading that survives; see below.

#### Create a session, choose the model, send a prompt

Every request uses HTTP Basic auth with the user `opencode` and the password from `OPENCODE_PASSWORD`:

```sh
API=http://127.0.0.1:4790/api
AUTH="opencode:$OPENCODE_PASSWORD"
JSON='content-type: application/json'

S=$(curl -sS -u "$AUTH" -H "$JSON" -d '{}' "$API/session" | jq -r '.data.id // .id')
curl -sS -u "$AUTH" -H "$JSON" \
  -d '{"model":{"providerID":"vibe-agent","id":"<vibe-model>","variant":"high"}}' \
  "$API/session/$S/model"
curl -sS -u "$AUTH" -H "$JSON" \
  -d '{"text":"Reply with exactly READY and nothing else."}' \
  "$API/session/$S/prompt"
curl -sS -u "$AUTH" "$API/session/$S/message" | jq -r '.data[] | .info.id // .id'
```

The plugin loads on the first prompt, not on session creation (measured on 2.4.3). That first turn can fail with
`provider.no-route` while the plugin is still starting and no model runs; select the model and post once more. A
successful `/api/provider` response is not proof: `session.execution.failed` with `provider.no-route` is the failure to
look for.

#### Read the plugin's log

The server does not forward a plugin's console output, so the file is the reading to use:

```sh
tail -f "$XDG_DATA_HOME/opencode/log/opencode-vibe-agent.log"
grep -E 'runtime\.resolved|session\.(created|loaded|forked|rewound|restarted)|session\.fork\.skipped' \
  "$XDG_DATA_HOME/opencode/log/opencode-vibe-agent.log"
```

On a normal install the same file is `<XDG_DATA_HOME|~/.local/share>/opencode/log/opencode-vibe-agent.log`, which is
`%USERPROFILE%\.local\share\opencode\log` on Windows. `VIBE_AGENT_DEBUG=1` adds one line per lifecycle event; the
payload is capped and sanitized, and one activation writes at most 200 notes before it reports the rest as
`debug.suppressed`. A line can carry a session id, a tool name, an outcome and a reason, never a prompt or a credential.
The file rotates at 1 MiB over `opencode-vibe-agent.log.1` and is bounded at 2 MiB even when a Windows peer blocks the
rename.

#### Check which models ran

Read the message list of every session and take the model each message reports:

```sh
for id in $(curl -sS -u "$AUTH" "$API/session" | jq -r '.data[].id'); do
  curl -sS -u "$AUTH" "$API/session/$id/message" \
    | jq -r --arg id "$id" '.data[] | (.info.model // .model) as $m | select($m != null)
        | "\($id) \($m.providerID)/\($m.id)\(if $m.variant then "#" + $m.variant else "" end)"'
done | sort -u
```

A child session's model is the one its agent was pinned to. The rig does the same walk and writes the result to
`summary.json`; use that when you do not want to hand-roll `jq`.

#### Fork, revert and compaction

These three paths all change the visible history, so the plugin decides between a native Vibe branch and a re-seed. The
mode is observable in the debug log, and a re-seed also streams a visible notice.

Fork takes exactly the boundary the HTTP API exposes. Run two turns first, then fork before the second user message; a
fork before the first user message has nothing to keep and falls back to the seed.

```sh
MID=$(curl -sS -u "$AUTH" "$API/session/$S/message" \
  | jq -r '[.data[] | select((.type // .info.type // .info.role) == "user") | (.id // .info.id)][1]')
FORK=$(curl -sS -u "$AUTH" -H "$JSON" -d "{\"before\":\"$MID\"}" "$API/session/$S/fork" | jq -r '.data.id // .id')
```

`{"before": <messageID>}` is the only body this endpoint takes. ARCHITECTURE §3.4 also describes a `through` boundary;
that belongs to the plugin's internal boundary shape, and the HTTP endpoint does not take it. After the fork, prompt
`$FORK` and look for `session.forked` with the new id, then `session.fork.applied`. A `session.fork.skipped` line names
the reason (no parent, no journal edge, runtime without fork); the next turn then re-seeds and streams
`<opencode-notice> ... The Vibe session was restarted ...`.

Revert stages a message and lets OpenCode restore the workspace, so the plugin is asked not to restore files:

```sh
MID=$(curl -sS -u "$AUTH" "$API/session/$S/message" \
  | jq -r '[.data[] | select((.type // .info.type // .info.role) == "user") | (.id // .info.id)][-1]')
curl -sS -u "$AUTH" -H "$JSON" -d "{\"messageID\":\"$MID\",\"files\":false}" \
  "$API/session/$S/revert/stage"
```

Then send the next prompt. A revert whose boundary has a Vibe journal entry reports `session.rewound`. A revert to the
last user message, or any boundary with no entry to remove, falls back to a seed: `session.restarted` with
`"reason":"lineage"`, plus the notice in the answer. Both are correct outcomes; the check is which one the log reports
and that the next answer arrives on that session.

Compaction is OpenCode's own:

```sh
curl -sS -u "$AUTH" -H "$JSON" -d '{}' "$API/session/$S/compact"
```

The summary no longer extends the user messages Vibe already delivered, so the next prompt re-seeds: expect
`session.restarted` and the notice. Vibe's own compaction is separate and always on; it does not cross a host
compaction boundary.

## Hot reload and the generation router

OpenCode caches one `LanguageModelV3` per location and serves it again after a plugin reload
(`packages/core/src/aisdk.ts:270-271,337-338`). A model captured from a disposed activation would otherwise call a
disposed `Sessions` and fail every turn with "the plugin is shutting down".

The fix is `src/runtime/router.ts`. Each activation makes a new generation id, registers its `Sessions` in a map kept
on the process under `Symbol.for("opencode.vibe-agent.generations")`, and the `model.request` hook writes that id into
the `x-opencode-vibe-agent-generation` request header. The language model holds no runtime of its own: it resolves the
generation on every request, so a cached model keeps working and a request with no live generation is refused with a
message saying nothing was sent. Each generation still owns its children, permissions and storage.

A reload still ends a running turn; the cached models are routed, the interrupted stream is not resumed. Set
`OPENCODE_DISABLE_FILEWATCHER=1` on the OpenCode process to avoid the reload entirely, at the cost of hot reload. If
you only want the new source in play, restart OpenCode; that is the reliable path for a local checkout.

## Common pitfalls

- **Expecting `opencode serve` to show plugin output.** It does not forward it. Read
  `opencode-vibe-agent.log`, or use `--print-logs` for the live stderr stream.
- **Treating the first prompt as a plugin check.** The plugin loads on the first prompt, so that turn can fail with
  `provider.no-route` before the catalogue exists. `/api/provider` answering is not proof; select the model and post
  again.
- **Writing a variant on the root `model`.** It decodes and is discarded. Put it on the agent or use
  `POST /api/session/<id>/model`.
- **Pointing `title`, `compaction` or `summary` at a Vibe model.** Those requests fail by design; point them at a
  non-Vibe model.
- **Forgetting a spare retires.** `prestart` keeps one idle `vibe-acp` per location, and since 0.4.1 it sits on
  `idleTimeout` (five minutes by default, `0` or `false` never retires). A run that waits longer than that pays a cold
  start on the next message.
- **Setting `containment` or `allowPayg` in a project `opencode.json`.** They are read only from the plugin's own
  `vibe-agent.json` in the global config directory; the same key in a project file is ignored with a warning.
- **Assuming Windows has containment by default.** A host without `bun:ffi` refuses to start a child unless
  `containment: "taskkill"` is set, and that path gives up kill-on-close.
- **Trying a Vibe slash command as the first message.** The session's first prompt carries the system seed, so
  `/vibe-usage` and friends are answered as chat. Send anything else first.
- **Steering when you meant to queue.** A message typed mid-turn cancels the running turn; the answer it was writing
  is not resumed. Use `delivery: "queue"` for a message you may withdraw.
- **Passing `/c/...` paths to file tools on Windows.** Vibe's Git Bash shell can resolve them outside the workspace and
  asks for `external_directory` on `C:/c/...`; deny it, or the write lands outside the checkout.
- **Publishing a moved tag.** The workflow checks the checked-out commit against the tag and the tag against
  `package.json`. A tag that does not name that commit fails before anything is packed.
- **Retrying a live run with another prompt.** The model budget assumes one prompt plus wake turns. Fix the rig or the
  configuration and start a new run instead.
- **Running `bun run test` from a subdirectory.** The `bunfig.toml` preload is not installed, so temp files land in the
  real temp directory and can touch your own plugin log.
- **Cleaning a test's temp root.** Do not. The preload's janitor and the next run's sweep own it; `mkdtempSync` needs
  no teardown.
