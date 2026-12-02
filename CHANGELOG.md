# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- A title bridge: the provider-scoped `title` hook answers OpenCode with a deterministic first-message fallback and
  sets `SessionTitle.result`, so no title model call is made and `agents.title.model` is no longer required. Vibe's
  later `session_info_update` title replaces that fallback while the session still carries it; a user's rename and a
  non-Vibe title model are never overwritten.

### Changed

- The README and architecture now separate the two utility requests: titles are bridged, while compaction still needs
  `agents.compaction.model` because Vibe 3.2.0's ACP surface does not return the compaction summary.

## [0.2.0] — 2026-12-02

### Added

- Host-tool bridge: the `hostTools` plugin option (on by default in 0.2.0; `[]` or `null` turns off only the bridge —
  no bridge process, no MCP server, no host-tool hooks — while the rest of 0.2.0 still applies)
  exposes OpenCode native tools — whatever the host passes, minus the ones Vibe already has — inside Vibe-hosted
  sessions through a private per-session MCP server. Parked calls are executed by the native tool inside the running
  turn, denials and refusals return as `isError` tool results, a policy ask for a bridged tool is rejected as
  published with a diagnostic naming the OpenCode permission rule to allow, and the child's later result is
  delivered as a wake (one prompt per drained batch, committed notification ids persisted and never replayed). The
  `bridgeBinary` option selects the JavaScript runtime for the bridge (default: `node` on `PATH`); an explicit value
  must be an absolute path to an existing file and anything else fails activation.
- A TUI entrypoint (`exports["./tui"]`, `src/tui.ts`) meant to show a missing or too-old runtime as a toast at
  startup. In OpenCode 2.4.3 the toast does not appear; see Known limitations.
- A bundled skill, `vibe-agent-host-tools`, registered on OpenCode's skill registry when the plugin activates rather
  than written into a skill folder: the bridged `skill` tool serves it beside the user's own skills, OpenCode lists it
  in its skill guidance, and it goes away with the plugin. It maps the bridged host tools — which tool to reach for,
  how to delegate with `subagent` on a named model, and how to look a model id up through `execute` after a refusal.
- A session's first prompt opens its `<opencode-system>` block with one sentence: the tools and skills OpenCode names
  there load through `mcp_opencode_host`, and the bundled skill is named once it registered. Without it, a model reads
  a skill id in that block, finds it in no tool of its own, and concludes the skill does not exist.

### Changed

- `hostTools` is **on by default**. Absent means automatic: each session advertises whatever tools OpenCode passes the
  provider, minus the ones Vibe already has natively (`bash`, `shell`, `read`, `write`, `edit`, `patch`, `multiedit`,
  `apply_patch`, `grep`, `glob`, `list`, `webfetch`, `websearch`, `task`). `[]` or `null` is the off switch: no bridge
  process, no MCP server declared in a session, no host-tool hooks, nothing exposed. The AGENTS.md de-duplication, the
  3.2.0 runtime floor and the `thought_level` lookup apply regardless, so the switch turns off the bridge, not the rest
  of 0.2.0. A host with no JavaScript runtime for the bridge is a logged disable (`hostTools.disabled`), not a failed
  activation.
- The Vibe runtime is discovered independently of T3 Code: `binary`, `VIBE_ACP_PATH`, `PATH`, then the `uv` tool
  directory. `~/.t3/tools/mistral-vibe/<version>/<platform>` is no longer searched, and the README now recommends a
  separate, user-owned install (`uv tool install mistral-vibe`).
- The minimum runtime is **3.2.0**, and a missing or older runtime no longer takes activation down. The resolved path
  and version are logged once per activation; a runtime below the floor or none at all registers one placeholder model
  (`vibe-agent/vibe-not-installed` / `vibe-agent/vibe-outdated`) whose reply carries `uv tool install mistral-vibe`,
  `uv tool upgrade mistral-vibe`, and the `binary` / `VIBE_ACP_PATH` escape hatch. An unparsed `--version` is logged and accepted.
- The reasoning-level selector is resolved by its ACP `thought_level` category instead of the literal `thinking` id,
  which Vibe 3.2.0 moved to that category while keeping the id (`vibe/acp/utils.py:212-224`).
- `subagent`'s advertised description now carries what a first call needs. `model` is `provider/model` or
  `provider/model#variant`, written exactly as the user gave it and called at once, or left out so the child runs on the
  agent's own model; `agent` takes a subagent, because a primary agent fails. Only the refusal
  `Model "<provider>/<id>" is not available.` earns a lookup, which runs `tools.opencode.models` inside `execute` —
  the only reachable form of OpenCode's `models` tool, which is published as CodeMode and never travels as a tool of
  its own. The `skill` steer says the skills OpenCode lists load through the bridged tool.

### Fixed

- The project's `AGENTS.md` reached Vibe twice: OpenCode renders instruction files into the system prompt as
  `Instructions from: <path>` blocks, and Vibe loads the same files itself. Only the blocks Vibe loads are dropped
  now — `AGENTS.md` in `VIBE_HOME`, and `AGENTS.md` at the session directory — and the directory's own only when that
  session's `session/new` or `session/load` answer reported the directory `trusted` in `_meta.workspace_trust`, because
  an untrusted directory means Vibe read no project file at all and stripping the block would delete the project's
  instructions rather than de-duplicate them. Any other status, a missing `_meta` and a session with no answer yet keep
  the block. An `AGENTS.md` in a parent or subdirectory, `CLAUDE.md`, OpenCode's own `~/.config/opencode/AGENTS.md` and
  anything outside the tree still travel, and a layout this build does not recognise is forwarded unchanged. A block
  is removed only where the text is the header followed by exactly what that file holds now, so the date, the
  environment and the selected agent's instructions OpenCode appends after the last file block all reach Vibe; a render
  whose content does not match is forwarded untouched.
- A background notification enqueued between two requests no longer disappears on a reload: the pending notification
  id set is persisted in the session row by every writer, and an id leaves it only where an accepted prompt commits it.
  A restored id is published from the second request after the reload, because the row is read while the first one is
  being built.
- A completed bridged round no longer swallows later messages. The host replays the injected host call and its native
  result in every later request, and continuation matching scanned the whole prompt, so after one completed round the
  next user message matched the retired park and was answered `abandoned` without ever reaching Vibe, forever.
  Continuation matching now reads only the request's last `role: "tool"` message, wherever it sits — a steer promoted into
  the running turn is recorded as a user message after the just-written tool result, so the result need not be the
  request's last message — and takes the native result from that same message; a park still leaves the registry when its
  continuation resolves it or when it is abandoned, so a replayed historical result never matches a live park. A
  steer-carrying continuation resolves the park and sends the steer to Vibe within the same request instead of queueing
  behind the blocked turn, where the parked call's own 60 s MCP cap would abandon it after the tool had run. A second
  bridged call while one is still outstanding in the same turn is refused with an `isError` result instead of being
  injected after the first finish, a stream shape the host is not promised to consume; once the first park resolves, a
  later call in the same turn is parked and served normally.

- Discovery scratch directories no longer pile up in the OS temp directory. They live under `opencode-vibe-agent/`,
  and each activation sweeps entries older than 30 minutes. A parent that is a link or belongs to another user is
  neither entered nor swept. The test suite runs inside one temp root that removes itself, including after a killed
  run.
- The `vibe-acp --version` probe runs as an asynchronous child instead of a synchronous one, so activation and TUI
  startup no longer freeze the host's event loop for up to its 15 s bound. The outcomes are unchanged: below 3.2.0 is
  outdated, nothing found is missing, and an unparsed or absent banner is accepted without a version.

### Known limitations

- A POSIX host that crashes while its bridge is listening leaves the socket file behind, under the temp directory or
  the `/tmp` fallback. It is litter, not a conflict: the next activation binds a different random endpoint, and the
  leftover is inert once its process is gone.
- The startup toast for a missing or outdated runtime does not appear in OpenCode 2.4.3, in the TUI or the GUI. The
  placeholder model's reply is the notice.

### Deferred to 0.3.0

- Catalogue-based reasoning levels: reading each model's levels from Vibe's model catalogue instead of switching Vibe
  to that model, which is what makes a first start with an empty cache take tens of seconds.
- A Vibe process started in advance, so a new session's or a subagent child's first message does not wait for one.
- The steer change: a message typed while a bridged call runs is delivered, but not folded into the running turn.
- `subagent_wait`: waiting on a child inside one tool call, bounded by the tool's own semantics rather than a plugin
  deadline.
- Per-session tool toggles: Vibe has no ACP switch for a tool and does not handle `notifications/tools/list_changed`, so
  the advertised tool list is fixed per Vibe session.
- An "OpenCode-native mode" that turns Vibe's own built-in tools off, so only the host's tools are reachable.
- Generic tool calls that legitimately run longer than Vibe's fixed 60 s MCP cap.
- The startup toast, in the TUI and the GUI. A GUI entrypoint is a separate prebuilt `gui-experimental` CommonJS
  bundle, and the TUI entrypoint that ships in 0.2.0 does not show its toast in OpenCode 2.4.3.

## [0.1.1] — 2026-11-30

### Fixed

- A session whose turn a crash cut no longer stays wedged. Vibe reopens the session with the crashed turn still
  reported as running, and refused every later prompt with "A turn is already running"; the plugin now cancels that
  abandoned turn and sends the identical prompt once more, so the session continues where it was. Nothing of the
  refused prompt had been admitted, so no user message is duplicated. A turn the user fenced is never resent, and a
  second refusal is reported unchanged.
- README: the `turn.orphaned` diagnostic event, and what the recovery does and does not carry.

## [0.1.0] — 2026-11-29

First public release.

### Added

- The `vibe-agent` OpenCode V2 provider, serving Mistral Vibe through the official `vibe-acp` runtime over the Agent
  Client Protocol on stdio. Vibe keeps its own agent loop, tools, skills, MCP servers, sessions, compaction and caching;
  the plugin supplies the process lifecycle, the persistent ACP session and the protocol translation.
- Attached images: an image in the composer is forwarded to Vibe as an ACP image block. Image input is advertised per
  model, and only when the installed runtime takes image blocks *and* Vibe's catalogue does not report the model as
  text-only — the runtime answers once for every model it serves, so its answer alone is not enough. A runtime without
  the capability, or a model the catalogue calls text-only, is advertised as text and OpenCode substitutes its own
  "does not support image input" notice. A model the catalogue does not describe follows the runtime's answer, and that
  limitation is documented rather than guessed around. Attachments are forwarded only within what Vibe accepts — png,
  jpeg, gif, webp, 10 MiB decoded, eight per prompt — because its refusal for anything else uses the same code as an
  in-turn failure, which would leave the session uncertain over a prompt that never ran. Anything outside those bounds
  stays its `[attachment: <media type>]` label.
- Model and reasoning-effort discovery from the installed runtime, published as OpenCode models and variants. Nothing is
  hardcoded; context windows are read from Vibe's own model catalogue.
- Approval relay: every `session/request_permission` is correlated with its tool call and asserted against OpenCode's
  own permission policy, mapped to OpenCode's native actions (`edit`, `shell`, `read`, `grep`, `webfetch`, `websearch`,
  `external_directory`), with four per-model modes (`ask`, `accept-edits`, `smart-approve`, `auto-approve`).
- Credential gate: Vibe's `identity/read` and `account/read` extensions are checked before the first prompt and after any
  effective model change — local non-managed deployment, `ready` status, `chat` plan, Vibe's own credential, and
  pay-as-you-go literally disabled. Anything missing or malformed fails closed.
- Persistent sessions with `session/load` across host reloads, cancellations and child crashes, and one isolated
  `vibe-acp` child per OpenCode session so parallel agents run concurrently.
- Lineage keys over image payloads: a user message's lineage key includes a fingerprint per attached image, so the same
  text carrying a different image is recognised as a different message rather than mistaken for one already delivered.
  A message without images keys to its own rendered text, so existing session records keep matching.
- Delivery accounting: a request is recorded before the prompt leaves and replaced by Vibe's own delivered counts on its
  first notification. Only acceptance is recorded, and an ambiguous recovery is refused rather than replayed.
- Generation routing: a language model cached by the host across a plugin reload resolves the live runtime through a
  per-request header instead of failing with "the plugin is shutting down".
- Usage accounting for OpenCode's context meter and automatic compaction, with the final call's prompt derived from
  Vibe's own `usage_update.used` measurement.
- Windows process containment through a Job Object with kill-on-close; on POSIX the process group is the owner. There is
  no second containment path: a child that cannot be contained is never started.
- `VIBE_AGENT_DEBUG=1` lifecycle logging to stderr.

### Known limitations

- Interrupted turns are not resumed automatically; a later message continues the same Vibe session when delivery can be
  established, and nothing is replayed when it cannot.
- Title, compaction and generate requests are refused; `agents.title.model` and `agents.compaction.model` must name a
  non-Vibe model.
- The organisation-managed Team plan is refused, and so is an account with pay-as-you-go enabled.
- Operations Vibe performs without asking never reach OpenCode's permission rules, including shell commands on Vibe's
  own allowlist and reads inside the working directory. There are no enforced read-only Vibe roles.
- A cancelled turn finishes as `error` rather than as an interrupted turn.
- The provider serves primary requests only, and OpenCode's provider interface carries one `tokens` object, so
  accumulated input cannot be reported beside context occupancy.

[0.2.0]: https://github.com/PVLPM/opencode-vibe-agent/releases/tag/v0.2.0
[0.1.1]: https://github.com/PVLPM/opencode-vibe-agent/releases/tag/v0.1.1
[0.1.0]: https://github.com/PVLPM/opencode-vibe-agent/releases/tag/v0.1.0
