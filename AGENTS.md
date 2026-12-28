# opencode-vibe-agent

An OpenCode V2 provider plugin (`vibe-agent`) that runs Mistral's official Vibe runtime, `vibe-acp`, over ACP. Vibe
keeps its own agent loop and `AGENTS.md` handling; in `toolMode: "vibe"` it also keeps its own tools, skills and MCP
servers, while the default `"opencode"` mode switches those off and bridges every OpenCode tool into its loop. The
plugin provides only the integration OpenCode cannot do itself: provider registration, model and reasoning-effort
discovery, permission relay, stream conversion, the host-tool bridge, and process containment.

This file is the rule set for contributors and coding agents. [CONTRIBUTING.md](CONTRIBUTING.md) is the human-facing
guide and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) is the design contract. Both outrank this file; when they change,
this file is wrong and should be fixed in the same commit.

## Where things are

| Path | What lives there |
| --- | --- |
| `src/plugin.ts` | OpenCode plugin entry: registration, discovery, hooks, disposal |
| `src/tui.ts` | TUI entrypoint: the startup notices, toasted where a plugin has a surface (§3.10) |
| `src/notify.ts`, `src/log.ts`, `src/settings.ts` | One sender for warnings and errors (§3.11), the bounded log file it writes; the plugin's own config file (§3.12) |
| `src/acp/` | ACP client, the per-session child and Vibe session, permission relay |
| `src/model/` | `LanguageModelV3` adapter, stream conversion, prompt rendering, context limits |
| `src/runtime/` | locating `vibe-acp`, spawning and containing it, generation routing |
| `src/catalog.ts`, `src/config.ts` | model discovery and the shared identifiers |
| `src/bridge.mjs` | stdio MCP server Vibe spawns to call OpenCode's tools (§4.6) |
| `test/fake/` | scripted ACP agent and the child fixtures |
| `test/lib/harness.ts` | drives one turn against the fake without OpenCode |
| `scripts/` | release tooling, never shipped in the package |
| `tools/acceptance/` | opt-in live runs against a real OpenCode and Vibe |
| `tools/oxlint/anti-slop/` | vendored Oxlint plugin; `UPSTREAM.md` records its provenance |

How those parts are allowed to interact is in ARCHITECTURE.md. Read the relevant section before changing behaviour it
describes, and cite it as `ARCHITECTURE §x.y` in comments the way the existing code does.

## Setup

```sh
bun install --frozen-lockfile
```

Bun 1.3.14 is the runtime (`packageManager`), and it is what OpenCode loads plugins with. There is no build step: the
package ships TypeScript sources and OpenCode transpiles them. Windows is a first-class platform here; the containment
path uses `bun:ffi` directly.

Vibe is installed and authenticated separately, and the plugin never downloads it:

```sh
uv tool install mistral-vibe     # or: uv tool upgrade mistral-vibe
```

The 0.5.x line requires `vibe-acp` 3.2.2 or newer. It resolves the binary from the plugin's `binary` option,
`VIBE_ACP_PATH`, the absolute entries of `PATH`, or the `uv` tool directory, instead of T3 Code's managed copy.

The test suite needs none of that: no Vibe, no account, no network, no model call.

## Explore before you grep

Each worktree keeps its own local index, and `.codegraph/` stays out of git:

```sh
codegraph init -y .                 # once per fresh worktree
codegraph explore "<question>"      # relevant symbols' source plus the call paths between them
codegraph node canonicalPath        # one symbol's source, callers and callees
codegraph sync .                    # after your own edits, before querying again
```

Put a symbol or file name in the question; you get the current on-disk source and what depends on it, including
dynamic dispatch that grep cannot follow. Fall back to `rg` and file reads when CodeGraph is not installed.

## Verify before you say done

| Command | What it proves |
| --- | --- |
| `bun run typecheck` | `tsc --noEmit` is clean |
| `bun run test` | the suite passes against `test/fake` |
| `bun run lint` | Oxlint and the vendored anti-slop rules accept the change |
| `bun run dup` | no clone outside `.jscpd-baseline.json` |
| `bun run knip` | no unused file, dependency, export or exported type outside the entries and exceptions in `knip.jsonc` |
| `bun run check` | the full gate: `lint`, then `dup`, then `knip`, then `verify` |
| `bun run verify` | `typecheck`, then `test` |

`lint` reports two classes. Rules the code already satisfies are errors and fail the run; rules with a recorded backlog
are warnings that must not grow. `dup` compares against a committed baseline, so only new duplication fails. `knip`
reads its entries and exceptions from `knip.jsonc`; each exception carries its reason there. Fix the code, or fix the
configuration with a stated reason. Do not downgrade a rule, add a baseline entry, or skip a check to get a change
through.

CI runs `lint`, `dup` and `knip` on Ubuntu before `verify`, which runs on both platforms. The three checks share the
docs-only condition; if one fails the other two still report and the job fails overall. Platform-specific tests skip off
their own platform; CI runs both, so a skip is not a failure to chase. Live evidence
comes from `tools/acceptance/`, which boots a real OpenCode and Vibe. It is opt-in: read
`tools/acceptance/README.md` before running it, and record what a live run showed in the commit message or issue rather
than in the suite.

## Tests are the design

Write the failing test first. A test asserts the decision a change makes: the exact error, the exact JSON sent, the
exact marker left on disk. It must not re-implement the algorithm it is testing, because two copies of one mistake
agree with each other.

Drive `test/fake` and `test/lib/harness.ts` against a real contained child process. Do not mock modules. One test proves
one contract, and table-driven cases beat near-copies of the same assertion. When you deliberately change behaviour a
test describes, change the test in the same commit and say why in the message.

## Invariants worth repeating

- Fail closed only where the design requires it: the user's `allowPayg: false` limit (§5) and containment (§3.5). No
  account, plan or key is refused (§5). Everywhere else a soft failure with an explanation is the intended behaviour
  (§2.4).
- Refusals cross the MCP boundary as `isError` results, never as JSON-RPC errors (§4.6).
- In `"vibe"` mode no deadline in this plugin bounds a parked host-tool call: Vibe's fixed 60 s MCP bound is the only
  clock, and abandonment fails the park closed. In `"opencode"` mode a call with no result at 45 s is answered as still
  running in OpenCode and its real result arrives as a wake — that answer ends Vibe's turn, never the call (§4.6).
- The plugin never downloads anything, including Vibe itself (§3, README).
- Nothing is presented as enforced that is not enforced. In `"vibe"` mode, operations Vibe performs without asking never
  reach OpenCode's permission rules, and the README says so at setup (§4.3, §4.6).

## Commits

Conventional commits, one concern each, imperative after the colon:

```
feat(config): hostTools is on by default
fix(acp): settle the inflight marker from the replayed session
docs(agents): add the rule set for coding agents
```

Branch names are human-facing: `feat/…`, `fix/…`, `docs/…`. Keep generated branch names out of anything shared.

Commit bodies explain the decision and what it costs. A coding agent ends the body with its own `Co-Authored-By:`
trailer; a person needs none.

Do not push, tag, publish or rewrite history unless the task asks for it.

## Writing

Docs and `CHANGELOG.md` are read by people deciding whether to install this. State the fact and let it stand: no
importance puffery, no "not X but Y" constructions, no closing paragraph that restates the piece. Describe behaviour and
the constraint behind it, never the change or the review that produced it. ARCHITECTURE.md section numbers are stable:
appending a section is fine, renumbering is not.

Keep agent instructions in this file. A personal `CLAUDE.md` or `CLAUDE.local.md` stops Claude Code from reading
`AGENTS.md` unless its Project instructions setting is `claude-md-and-agents-md`.
