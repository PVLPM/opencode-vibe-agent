# Acceptance rig

`run-acceptance.mjs` boots a real OpenCode server against a real `vibe-acp`, copies the plugin's `src/` and
`node_modules/` into a scratch run directory, drives a scenario, and prints a per-assertion verdict plus a JSON
artifact under `<out>/<label>-<timestamp>/`. It never writes to the plugin worktree.

Node builtins only — no install step.

```bash
node tools/acceptance/run-acceptance.mjs --target real --vibe-home real \
  --plugin-root <worktree> \
  --vibe-acp <path-to-vibe-acp> \
  --model vibe-agent/<explicit catalog id> \
  --label <name> --out <run-dir> --deadline-ms 205000 --port 4790
```

| Flag | Effect |
|---|---|
| `--target real` | real OpenCode host instead of the in-repo fake |
| `--vibe-home real` | read the user's profile instead of a pinned dead-port provider |
| `--park-only` | stop after the park leg (exactly one live prompt) |
| `--child-hold-ms` | how long the scripted child stays silent |
| `--deadline-ms` | hard stop for the whole run |
| `--port` | server port; confirm it is free before starting |

The mode that materialized a 3.1.5 vibe-acp is gone: this build refuses anything below 3.2.2, so a
3.1.5 compatibility smoke would test a runtime the release will not run. Choose the binary with
`--vibe-acp`.

`live-session.mjs` is the other rig: one real OpenCode server, one real prompt, real children.
It refuses to start unless `--model` and `--child-model` are in its `ALLOWED_MODELS` table, which
is the owner's model budget for live runs. It writes `plugin-stderr.log` by importing the plugin
copy through a tap wrapper, because `opencode serve` does not forward a plugin's console output.

| Flag | Effect |
|---|---|
| `--tool-mode opencode\|vibe` | writes the plugin option `toolMode`; unset leaves the plugin default |
| `--permission ask` | OpenCode asks for `shell` and `edit`; `--permission default` leaves its own policy alone |
| `--answer once,always,reject` | answers the asks of every session the run lists, in the order the rig first observes them, each after `--answer-delay-ms` (default 0) counted from that observation; asks past the list stay unanswered |
| `--linger-ms <ms>` | keeps streaming after the parent turn ends, so a wake turn is captured |
| `--second-prompt-file <file>` | posts a second prompt in the same session once the first turn has ended |
| `--second-agent <name>` | switches the session to that agent before the second prompt; the run config defines it with the session's model |
| `--second-agent-instructions <text>` | that agent's `system` text |
| `--compact-after-first` | runs the host's own `/compact` between the two turns and waits for `compaction.observed` |
| `--expect-token <text>` | records, per final text, whether the token is present |

The two-turn flags cover the mid-session agent switch and the compaction check. `summary.json`
records `prompts` with each prompt's requested and observed agent, its final text and
`tokenPresent`; `secondPrompt` with the post and agent-switch statuses; and `compaction` with the
`/compact` status, the `compaction.observed` counts either side and the matching terminal notes.

The asks and their answers land in `summary.json` (`permissions`), each with its session, tool and
resources, `askedAt` (when the rig's 500 ms poll first saw it; the delay counts from there) and
`answeredAt`/`reply` once a reply was accepted. An ask is recorded with `--permission ask` even
without `--answer`. `turnEnds` counts the turns the plugin reported per session.

Budget one delegation prompt plus the wake turns it provokes. Do not retry with a second prompt.

Traps already encoded here, do not undo them: the wake-prompt census snapshots each prompt at first observation
(vibe-acp vacuums its journal segments, so a collect-time read sees only the last turn), and `/api/provider` is not a
success signal — `session.execution.failed` with `provider.no-route` is.

## Without an allowance: `canned-live.mjs`

Real OpenCode and real `vibe-acp` against a local model server with canned replies. It needs no account, spends nothing
and leaves `~/.vibe` alone, so run it before every release:

```bash
node tools/acceptance/canned-live.mjs --vibe-acp <path-to-vibe-acp> --opencode <path-to-opencode>
```

The model server records each request, and the checks read what Vibe sent to the model: a message undone in OpenCode has
to be missing from it. The scenarios cover undo, compaction, fork, cancelling, the `env` setting, and one session used
from two OpenCode processes.

| Flag | Effect |
|---|---|
| `--only undo,two` | runs the named scenarios |
| `--plugin-root <worktree>` | tests another checkout, which needs its `node_modules` |
| `--keep` | keeps the run directory after a clean run; a failed run always keeps it |
| `--out <dir>`, `--port <n>` | where runs go, and the first of the two server ports |

It exits 1 when a check fails. The plugin copy answers Vibe's identity and account reads itself, so sign-in and the
allowance check are not tested, and neither are real answers, tool calls or background results.
