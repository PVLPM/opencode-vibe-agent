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

Choose the binary with `--vibe-acp`; it must be 3.2.2 or newer.

`live-session.mjs` is the other rig: one real OpenCode server, one real prompt, real children.
It refuses to start unless `--model` and `--child-model` are in its `ALLOWED_MODELS` table, which
is the owner's model budget for live runs. It writes `plugin-stderr.log` by importing the plugin
copy through a tap wrapper, because `opencode serve` does not forward a plugin's console output.

| Flag | Effect |
|---|---|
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

`frozen-load`, `frozen-twice` and `frozen-undo` suspend a real `vibe-acp` process this run started, found by its
executable path inside the OpenCode server's process tree and never by image name, with `NtSuspendProcess` through
`bun:ffi` on Windows (`freeze-helper.mjs`, run under Bun) or `SIGSTOP` on POSIX. Each rewrites the throwaway
`vibe-agent.json` with a short step limit (`timeouts.load` 30 s for the first two, `timeouts.history` 15 s for the
third) and restores it afterwards. `frozen-load` ends the session's Vibe process and suspends the spare adopted for
`session/load`: the load limit fires once, the same Vibe session reopens, and the new message reaches the model once
with the earlier turns once each. `frozen-twice` suspends the replacement as well: the error says the load took too
long twice and the message was not sent, nothing reaches the model, no third process serves the message (the adoption
still warms one idle spare), and the next message works. `frozen-undo` suspends the undo's branch child at
`_rewind/to`: the history limit fires once, the undone turn is out of the context and the new message is in once.
An honest step must stay below these limits; on this machine an honest reopen of a two-turn session took up to 5.6 s.

| Flag | Effect |
|---|---|
| `--only undo,two` | runs the named scenarios |
| `--plugin-root <worktree>` | tests another checkout, which needs its `node_modules` |
| `--keep` | keeps the run directory after a clean run; a failed run always keeps it |
| `--out <dir>`, `--port <n>` | where runs go, and the first of the two server ports |

It exits 1 when a check fails. The plugin copy answers Vibe's account read itself, so sign-in and the
allowance check are not tested, and neither are real answers, tool calls or background results.

## Timing each step: `step-timings.mjs`

`step-timings.mjs` measures one plugin step at a time against a real `vibe-acp`, a throwaway Vibe
profile (or, with `--cold`, one per run) and the canned model server. It needs no account, never
reads or writes `~/.vibe`, and disables the child's OS keyring with `VIBE_TEST_DISABLE_KEYRING=1`
so Windows Credential Manager and a Linux secret service are not read. It runs on Windows and Linux
under Bun, which loads the plugin's own `AcpClient` and `discover`:

```bash
bun tools/acceptance/step-timings.mjs --step <start|load|settings|history|discovery> --runs <n> \
  [--parallel <n>] [--cold] [--turns <n>] [--turn-bytes <n>] [--vibe-acp <path>]
```

`start` times `initialize` (a fresh process start included) and `session/new`; `settings` times
one `session/set_config_option` each for `model`, `thinking` and `mode`; `discovery` times one
whole model discovery through the plugin's own `discover`. `load` and `history` each build one
saved session per run in an untimed child that closes the session and the child, time their step
in a fresh child, and remove the session (and any fork) when the run ends. `load` times the first
`session/load` of that just-built session. `history` first finds its boundary in another untimed
child (it loads the session and makes trial forks, each closed and its folder removed): the middle
user message of the replay, or the middle of the history Vibe retained when compaction has dropped
older messages, since Vibe refuses to fork or rewind at a dropped message ("Cannot find user
entry"). The run's fresh child then loads the session and times its first `session/fork`,
`session/close` of the fork, and `_rewind/to` on the parent after the fork. No request carries
`mcpServers`: the script sends none, while the plugin sends its bridge server on `session/new`,
`session/load` and `session/fork`. `compact` and `reply` default to no limit and are not measured.
`--runs` sets the number of runs, `--parallel` (default 1) keeps that many going at once, and
`--vibe-acp` defaults to the lookup the plugin uses (`VIBE_ACP_PATH`, `PATH`, uv's directory).
`--cold` applies to `start` and `discovery`: each run gets its own new profile and the untimed
warm-up is skipped. Without `--cold`, one profile is warmed once before timing, so the first-run
empty-profile cost is excluded. The `vibe-acp --version` check and the discovery scratch area
(through this process's `TMP`, `TEMP` and `TMPDIR`) also stay inside the throwaway root, so the
real `~/.vibe` and temp directory are not touched.

`--turns` (default 3) and `--turn-bytes` (default 32) apply to `load` and `history`: every saved
session is built from that many prompts of that many bytes. `load` and `history` build one session
per run just before the run and remove the session and its fork when the run ends, so at most
`--parallel` saved sessions (each with its fork, and briefly a trial fork during `history`'s
boundary search) are on disk at once.

The recommended runs are 200 runs for `start --cold`, `settings` and `discovery --cold`, and 30
runs for `load` and `history` with `--turns 200 --turn-bytes 125000` (a saved session of about
26-27 MB on disk), each at `--parallel 1` and `--parallel 6`. For example:

```bash
bun tools/acceptance/step-timings.mjs --step start --runs 200 --cold --parallel 1
bun tools/acceptance/step-timings.mjs --step load --runs 30 --turns 200 --turn-bytes 125000 --parallel 1
bun tools/acceptance/step-timings.mjs --step history --runs 30 --turns 200 --turn-bytes 125000 --parallel 6
```

A batch with `failed` above 0 is not used. On Windows with Vibe 3.2.9 a 200-turn session took
about 80-110 s to build, and a fresh-child `load` of one took about 6-7 s. Because `load` and
`history` both build a session per run, the large setup adds that build time to every run: about
90-120 s per run, so 30 runs take about 45-60 minutes at `--parallel 1` and about 8-10 minutes at
`--parallel 6`. Each worker holds one session for `load` (about 27 MB; about 160 MB with six
workers) and one session plus its fork for `history` (about 55 MB per worker; about 330 MB with six
workers). `start --cold` took about 6.5-7.3 s per run, `settings` about 6-7 s per run (nearly all
of it untimed child startup and `session/new`), and `discovery --cold` about 6-7 s per run; 200
runs take roughly 22-25 minutes at `--parallel 1` and 4-5 minutes at `--parallel 6`. Vibe
auto-compacts a long history while building it and still loads and replays every prompt; for fork
and rewind it retains only the messages after its last compaction.

`settings` reports `requests.model`, `requests.thinking` and `requests.mode` separately. Each change
has its own limit, so the step's own figure is the slowest single change of a run, not their sum.
These figures apply to the Vibe version measured: by the plugin's own comments (`src/acp/sessions.ts`,
`src/catalog.ts`), Vibe before 3.2.5 saves model and thinking to the shared `config.toml`, which is
slower and contended across processes. `discovery` against the canned model excludes the real remote
catalogue and its network time.

It prints one JSON object on stdout: `{step, runs, failed, cold, parallel, platform, vibeAcpVersion,
p50, p99, max}` in milliseconds, plus `turns`, `turnBytes` and `sessionBytes` (for `load` and
`history`, the largest saved-session folder built for a run) for `load` and `history`, and
`requests` with the same figures per request where a step sends several; a failed request does not
enter `requests`. `runs` counts the timed runs and `failed` the failed ones; `p50` and `p99` are
nearest-rank, so with fewer than 100 runs `p99` equals `max`. Progress and failed runs go to
stderr. Each child has a 900 s deadline; a run that overruns its child's deadline is terminated and
counts as failed. A discovery that reports a failed restore counts as failed. A failed run is never
counted as a timing, and any failure exits non-zero. The throwaway profile(s) and every process the
script started are removed on exit, on failure and on Ctrl+C; a profile, or a saved session folder
whose resolved path is outside the throwaway profile, that cannot be removed is reported and exits
non-zero while the timing already taken is kept.
