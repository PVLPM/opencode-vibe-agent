# Architecture

The design contract this package is written against. Source and test comments cite it as
`ARCHITECTURE §x.y`, so section numbering is stable: adding a section means appending, not renumbering.

The user-facing description lives in [README.md](../README.md), with the details in [CONFIGURATION.md](CONFIGURATION.md),
[USAGE.md](USAGE.md) and [TROUBLESHOOTING.md](TROUBLESHOOTING.md).

## 1. Product

An OpenCode V2 provider plugin that runs the official Mistral Vibe runtime (`vibe-acp`) over ACP as a practical coding
and research agent. Vibe keeps its own agent loop, agent context and `AGENTS.md`, sessions, compaction and caching; in
`toolMode: "vibe"` it also keeps its native capabilities — shell, file operations, search, skills and MCP — while the
default `"opencode"` mode switches those off and bridges every OpenCode tool into its loop (§4.6). The plugin does only
the integration OpenCode cannot do itself and leaves optional Vibe configuration to the user through official Vibe
mechanisms.

Out of the box: ordinary plugin install, provider registration, dynamic model and reasoning-effort discovery, official
Vibe authentication and allowance, direct assignment to OMO Slim agents, parallel independent sessions and worktrees,
streaming, available usage, cancellation, reliable Windows process cleanup.

Not in v0.2.0 (documented): enforced read-only roles (§4.5); OpenCode native-tool parity for what the bridge does not
carry — Vibe's own native equivalents, a name MCP cannot publish, and a tool the host starts passing after the Vibe
session opened (§4.3, §4.6); skills/MCP bridges or imports; configuration sync or management; `generate` requests served
by Vibe while titles are bridged and compaction is served by the runtime's summary (§3.3); provider switching with shared
native history (native fork/rewind at a Vibe prompt edge is
described in §3.4); crash recovery beyond `session/load`; OMO
host tools (e.g. `task_report`) inside Vibe; managed/organisation deployments; client fs/terminal capabilities.

## 2. Principles

1. Prefer official Vibe and OpenCode behaviour over reproducing it; a README instruction beats custom code when the
   practical result is equivalent.
2. The plugin writes no Vibe configuration and never answers a permission request with a Vibe grant.
3. OpenCode evaluates every approval request Vibe sends (§4). Nothing is presented as enforced that is not enforced;
   what bypasses OpenCode is documented at setup.
4. Fail closed only where the design requires it: credentials and billing (§5), containment (§3.5). Containment still
   fails closed by default — a Windows child that cannot be assigned to a Job Object is never started — and the
   `containment: "taskkill"` option is the one documented opt-out, available only on Windows where it also gives up the
   guarantee that a crashed host takes the tree with it.
5. No second permission engine, no agent harness, no flags or dormant modes.

## 3. Architecture

### 3.1 Process and session
- One `vibe-acp` child per OpenCode session, spawned lazily, kept alive across turns, inside a Windows Job Object
  (kill-on-close) or a POSIX process group assigned before the first ACP byte. A spawn that cannot start is a soft
  failure (§2.4) a caller can await, never an uncaught exception: it names the directory and the reason, and a
  pre-started spare is never started for a directory that does not exist.

  The runtime itself is resolved once per activation: the `binary` option, `VIBE_ACP_PATH`, the absolute entries of
  `PATH`, then the `uv` tool directory: uv's executable directory (`UV_TOOL_BIN_DIR` when set, else `XDG_BIN_HOME`,
  `$XDG_DATA_HOME/../bin`, `~/.local/bin`) and, when `UV_TOOL_DIR` is set, `UV_TOOL_DIR/mistral-vibe/bin`
  (`Scripts` on Windows) — the environment uv gives the tool, never the tool's root. Another application's private
  runtime directory is deliberately not searched — it is that application's to upgrade, and pinning this plugin to it
  would make this plugin's floor that application's release schedule; the `binary` option still points at it. The
  resolved path and the version it reports (`vibe-acp --version`) are logged once. A runtime below `MIN_VIBE_VERSION`
  (3.2.2, the release whose `/compact` returns its summary over ACP, and whose reasoning-level selector and host-tool
  descriptor this build is written against) is a *resolution failure* whose message names `uv tool upgrade
  mistral-vibe`, as finding none names `uv tool install mistral-vibe` — and neither throws. Activation still succeeds: the provider publishes exactly one
  placeholder model (`vibe-agent/vibe-not-installed` or `vibe-agent/vibe-outdated`), discovery and the catalogue cache
  are skipped, and a request to that model streams that message as ordinary assistant text and finishes with `stop`, so
  the fix reads the same in the TUI and the GUI. The TUI entrypoint (§3.10) toasts the same sentence at startup. A `binary` option that is no path,
  or an `args` option that is not a list of strings, is a resolution failure of the same kind, and its message names
  the option: falling through to `VIBE_ACP_PATH` or `PATH` there would run an install the operator did not point at,
  with nothing in the log to say so. Neither
  message downloads anything. An unparsed version is logged and accepted: §2.4 fails closed for credentials and
  containment, not for a fact the runtime reports about itself.

  Resolution also probes the interpreter the launcher names (`<python> -c "import cryptography.exceptions"`). Vibe's
  MCP client imports that module; an install missing it starts but isolates every MCP server, including the host-tool
  bridge (§4.6). The probe is bounded, and only the exact `ModuleNotFoundError` is reported: a missing interpreter, a
  timeout or an unrelated failure is `unknown`, never a warning about the wrong thing. A failure is not a resolution
  failure — the agent loop still serves turns — so activation raises an `error` notice naming the reinstall
  (`uv tool install --force mistral-vibe`) and leaves the resolved runtime in place. A connection that closes under a live child — a runtime
  that closes or is denied its stdout — retires that child the way an exit does: the entry drops it, and the next turn
  spawns one and reopens the saved session with `session/load`, because an ACP connection never reopens and every
  request written into the old one fails.

  A child whose session has nothing to do is retired the same way: when no turn is running or queued for it, no bridged
  host-tool call is parked (§4.6), no question is open (§4.7) and no background notification is waiting for its next
  request (§3.9; one whose message a compaction summarized is not) for longer than `idleTimeout` minutes — five when the setting is absent, `0` or `false` for never
  (§3.12) — the tree is ended through the teardown every other end uses (§3.5), and the entry keeps its Vibe session id
  and its delivered counts. The next turn spawns a child, or adopts the spare, and reopens that session with
  `session/load`; a retirement therefore costs one cold start and nothing else, because the lineage, the journal and the
  foreign-message record are the entry's and outlive the process. It is the only end `opencode run` reaches, since that
  command finishes its turn and exits without deleting its session; without it, nothing the plugin controls bounds how
  many such children stay resident. The clock is read again when it fires, so a session that picked up work in the
  meantime keeps its child, and a park keeps it off for as long as the call waits: no deadline in this plugin bounds a
  parked call, and this one is not the exception that ends one. A `session/load` that fails after that retirement is not
  the refusal this section gives a session that cannot be read: the plugin is what ended that child, so the turn starts a
  new Vibe session and sends the seed a first turn would have sent, and one warning says what the re-seed cost. A
  `session/load` Vibe rejects with `cannot be reconfigured after session creation` fails the same way on every retry, so
  it recovers the same way: the turn starts a new Vibe session seeded with the visible history, and one warning states
  the replacement. A row whose last request is still unproven keeps the refusal here too, because a seeded copy would
  run messages the reopened session may already hold; every other failed load keeps the refusal this section gives a
  session that cannot be read.
- One spare `vibe-acp` is kept ahead of the sessions it serves, unless the `prestart` option is `false`: at
  activation, once the runtime resolves and any catalogue refresh has finished, one child is started for the location's
  directory — or, when that ask only runs after a child was already spawned here, for the directory of that spawn — and
  driven through `initialize`. A session adopts it instead of spawning when its directory means that same place —
  compared as the normalised absolute path, case-insensitively on Windows, because the host reports its own spelling; a
  link, a junction and an 8.3 short name are different spellings of one directory, so a session that reports one of them
  spawns as before — and a new spare is warmed immediately behind the adoption, before the adopted child's own session is
  opened, so it can overlap that turn's startup. A spare still initializing is awaited rather than duplicated; one
  warmed for another directory, one that exited or whose ACP connection closed under a live process, and one whose
  handshake failed are never adopted, so the session spawns as it always did.

  The spare then follows where sessions actually spawn: once a fresh child is established for a session in directory
  D, a spare warmed for another directory is terminated and closed through the same teardown a session's child gets,
  and one is started for D once that teardown has settled, so the two trees are never up together. A worktree session
  therefore costs one cold start and leaves the next session in that worktree warm, and the instance still holds at
  most one idle child — the session that spawned is the one that re-warms, so two first turns in one directory cannot
  discard each other's spare, and a second spawn while that teardown is still pending starts no second one. Nothing
  re-warms a spare on its own: one that exited or failed its handshake is replaced by the next real spawn, which is
  what keeps a runtime that keeps failing from being restarted in a loop. Containment is unchanged and owes the spare
  nothing new: it is inside its job or process group before the first ACP byte, its `session/update`,
  `_session/retrying`, permission and form-elicitation callbacks are routed through the entry that adopted it and
  dropped before that, and dispose ends it with every other tree of that instance.

  The spare sits on the same `idleTimeout` a session's child does, and for the same reason: one is kept per activated
  location, so an app that opens many folders would otherwise hold one idle `vibe-acp` per folder for as long as it
  runs. The clock starts with the slot a spare stands in, not with its handshake, and it is cleared the moment the slot
  stops being a spare's — adopted by a session, displaced to another directory, exited, or disposed. A spare whose
  clock runs out is ended through that same teardown and reported as `child.spare-idle-retired`; nothing is warmed
  behind it, because a retirement that armed its own replacement would rebuild the pile the clock exists to end. The
  next request in that location spawns a child or asks for a spare exactly as it does after a spare that exited, so
  what the retirement costs is one cold start there and nothing else. It is one idle process per activation until then
  (CONFIGURATION.md).
- One persistent ACP session per OpenCode session (`session/new`, `cwd` = the session directory).
  `clientCapabilities` advertises no fs or terminal, so Vibe keeps its native tools and reaches the workspace only
  through the tools it contains itself. The one capability this client can advertise is `elicitation.form`, and only
  when the child can show that form in OpenCode's own question dock (§4.7): it is a UI, not an action Vibe takes through
  this process. A child that has no such surface advertises neither capability and keeps `question` on the host-tool
  bridge.
- The child uses the user's ordinary Vibe home (`~/.vibe`, or the user's `VIBE_HOME`). No generated home, no tool
  policy, no trust-store handling. The environment is inherited, with the settings file's `env` over it (§3.12), minus
  `MISTRAL_API_KEY`; Vibe still selects the credential itself (it may load its own home `.env`), and §5 checks what it
  selected.
- Plugin storage keeps `opencodeSessionId → {vibeSessionId, seen, messages, foreign, journal, inflight}` (`seen` = the count and
  hash of user messages already delivered; `messages` = how many user messages the Vibe session has accepted, one per
  prompt that became one — a command prompt leaves it where it was, §3.2; `foreign` = the assistant message ids another
  provider produced that this Vibe session already received, §3.4; `journal` = one `{ id, covers }` per Vibe journal
  entry, the id the last replay named it by and how many OpenCode user messages it carries, §3.4 — ids and counts only,
  never message text).
  `inflight` is written **before** a prompt is sent, carrying the `messages` count it starts from and, when the prompt
  adds a journal entry, the hash of the text it dispatches, and is replaced by
  the new `seen` and `messages` as soon as Vibe's first notification that can only follow an accepted prompt arrives:
  Vibe journals the user message before it runs anything (it echoes it as a `user_message_chunk` only to its VS Code
  client), and its first update of the turn follows that journal entry, so a turn cut off
  mid-flight leaves a row that already says what was delivered. Only acceptance is recorded, never dispatch: an error
  Vibe raises before a turn starts is the evidence "nothing ran" — a request JSON-RPC rejects before dispatch
  (`-32600`, `-32601`, `-32602`), and the stale-turn refusal below — so its marker is removed and those messages are
  sent again. Every other outcome leaves the marker, because the outcome is unknown: an abort, a fence, a runtime that
  died, and any code Vibe can raise *inside* a turn — rate limit, configuration, conversation limit, context too long,
  refusal, compaction failure (`vibe/acp/exceptions.py:1-30`).
  A row that still carries `inflight` is never resumed on trust. The saved session is reopened with `session/load` and
  the marker is settled against that replay, which proves delivery only when the replay ends with exactly the payload
  the marker describes **and** holds one user message more than the marker started from — the count is what tells a
  repeated message apart from the request that never arrived. A command prompt's marker is proven by that count alone:
  the runtime answers a command from its own handler and journals no user message for it, so the replay holds exactly
  what the marker started from (§3.2). A marker that recorded the text it dispatched is proven by comparing its hash
  with the replayed last message: a checkpoint replaces the visible prefix the host no longer shows, so the messages
  between the two counts are empty, and a catch-up prefixes the payload with text no message holds, so in both the
  payload alone cannot describe the prompt. That hash is the proof whenever the row has one, and a non-empty payload is
  recomputed as before only on a row written before the hash existed. The marker keeps the hash, never the text — a
  row holds no message text — and a row that still carries the prompt is hashed when read and dropped by the next
  write. Then the counts catch up and the turn continues on that session with only the messages
  it adds. A replay that does not prove it keeps the safe refusal with an explanation,
  because a compacted or trimmed replay lacks what would show the arrival, absence is not proof of non-delivery, and a
  row written before the count was kept cannot be settled at all. Nothing is resent and no marker is cleared without
  that evidence, and a recovery that cannot be recorded refuses the request instead of running on a count storage never
  took. After a plugin restart the same Vibe session is reopened with `session/load`; replayed updates are suppressed
  except for this check, and a missing saved session is reported clearly. A session another process has open is replaced
  by a new one seeded from the visible history, with a warning, unless the row carries a marker that is still unproven:
  that turn is refused, because the seed could repeat a message the other process is running.
  The turn is refused before anything is sent when the marker itself cannot be written.
- Two OpenCode processes can share one database (the desktop app and the background service), and plugin storage offers
  only get, set and remove, so a row cannot be swapped conditionally. A turn, a compaction, a fork and an undo read the
  row again before they use the Vibe session, and compare it with the row this process last read or wrote. A row
  another process wrote or removed replaces what this process holds: the child with the stale session is retired (§3.5)
  and the stored session is reopened, or a new one is seeded from the visible history when the row is gone or Vibe will
  not reopen that session, as while the other process still holds it open. The other process then follows it here. Pending
  notifications, committed notification ids, undo marks and the counted spend are kept. A read that fails keeps what
  this process holds. A row carrying another process's marker is settled like any marker; a refusal it causes lasts
  until that row changes. A compaction of a moved session restarts the Vibe session on the next turn, from the summary.
  Two turns running at the same moment in both processes are not coordinated.
- Prompts for one session are serialised. Different sessions share the Vibe home through Vibe's per-session leases;
  two sessions in the same checkout are the user's responsibility (use worktrees).
- A session reopened on a turn Vibe still calls running is recovered. A child killed mid-turn leaves that turn active,
  and `session/load` reopens the session with it still reported as running, so every prompt is refused with
  "A turn is already running". Nothing of such a prompt was admitted: the runtime raises before the turn starts. The
  plugin cancels the abandoned turn — `session/cancel` is a notification, so exactly once — and resends the identical
  prompt while the refusal stays that one, because the teardown that cancel started finishes asynchronously and a
  prompt arriving before it does is refused the same way. That teardown keeps reporting the abandoned turn as this
  session's own updates — its chunks, its tool calls, its plan and its counters (`vibe/acp/agent.py:857-861,898-901`) —
  and an ACP update carries no turn id, so from the first refusal until a resend is issued each update about the turn
  is dropped instead of read: it is not acceptance, it fires no recorded steer, it moves no counters and it enters no
  stream. An update about the session — a pushed selector, a title — is still read, because it belongs to no turn.
  The dropping ends where a resend begins, because an attempt Vibe admits streams its own updates before it answers;
  the resends follow waits of 250 ms, 500 ms, 1 s, 2 s and 4 s, and a wait ends as soon as the turn is fenced: a turn
  nobody is waiting for is not resent. A refusal that outlasts them is reported unchanged and its request is taken back
  in full — the marker removed, the delivered counts and the notification ids put back to what they were before it —
  because that refusal is the proof no turn ran, whatever the abandoned turn's teardown made the row look like.

### 3.2 Turns
- While idle, the plugin applies `model`, then `thinking`, then `mode` with `set_config_option` and checks the returned
  effective values. The first negotiation of each ACP child writes `model` and `thinking` even when they already match:
  Vibe keeps both in the shared user configuration, so an unwritten value is another session's pick and can become this
  one's effective value before the turn runs. A write leaves the session owning the model, and the level only for the
  model it landed on; a model switch, `session/load` and an unsolicited `config_option_update` write the level again,
  while later turns that repeat the same values skip both. `mode` is the session's own and stays conditional. The
  reasoning level is written to the config option ACP categorises as `thought_level`, whatever id that option holds,
  and falls back to `thinking` when the snapshot carries no such option: Vibe keeps the historical id today, so the
  lookup is by category rather than by name. Vibe persists model and thinking as the user's defaults (documented, §6).
  Windows refuses to replace `config.toml` while another process is using it, so a write Vibe refuses with `cannot write
  config file` is sent up to four more times, within about a second, before it is refused; the discovery session's writes
  do the same. Every other rejection is refused at once, and a stopped turn or discovery sends no further write.
- The first prompt of a Vibe session carries the OpenCode system/role instructions for the task, followed by the user
  input, in a system block that opens with the plugin's own note (§4.6). The model therefore sees two system inputs:
  Vibe's own system prompt, which the plugin leaves as Mistral ships it — it never sets `system_prompt_id`, which
  would switch off the per-model tuning in `model_system_prompts` — and OpenCode's, which ACP cannot append to it (no
  system-append call: [mistralai/mistral-vibe#1703](https://github.com/mistralai/mistral-vibe/issues/1703)) and so
  travels in the user turn inside `<opencode-system>`. A request carrying no system message still seeds a block
  holding the note alone in `"opencode"` mode, because that mode denies Vibe's own tools and the note is the only
  place a session learns how a call reaches a bridged one; `"vibe"` mode renders no block for such a request. Later
  prompts carry every user input admitted since the last delivered one, in order (normally one message).
  Vibe keeps the history, so the provider-side prefix cache is reused. The forwarded instructions omit the
  `Instructions from: <path>` blocks for the two `AGENTS.md` files Vibe loads itself — the session directory's own, and
  `VIBE_HOME`'s — because OpenCode renders each instruction file into that prompt and Vibe reads the same files itself.
  The directory's own file is dropped only when that session's latest `session/new` or `session/load` answer reported
  `_meta.workspace_trust.status === "trusted"` (vibe/acp/agent.py:1840-1851): Vibe builds its whole project layer from a
  trusted cwd (vibe/core/config/harness_files/_harness_manager.py:140-153), so an untrusted directory means it read no
  project file at all, and stripping the block there deletes the project's instructions instead of de-duplicating them —
  the loss a live run on an untrusted session measured. Any other status, a missing or malformed `_meta`, and a session
  that has not answered yet all keep the block, and the seed is rendered once the session is open so a first prompt is
  decided by the `session/new` answer and a reopened one by the `load`'s. Nothing renders it sooner: a turn that only
  extends the delivered messages renders their user blocks, and the system, assistant and tool blocks are built on the
  first read of a seed and kept for every later read. `session` trust also loads the file
  (vibe/core/trusted_folders.py:359-374) and the block is kept anyway: only the durable `trusted` word is taken as proof,
  which can cost a duplicate but never a loss. `VIBE_HOME`'s file is not trust-gated — `load_user_doc` reads it whenever
  the `user` source is on (same file, 274-282), and `vibe-acp` always initialises that manager with `("user", "project")`
  (vibe/acp/entrypoint.py:124) — so its block goes on the content match alone. A block has no delimiter of its own —
  OpenCode joins the parts of that system message with a blank line and puts the date, the environment and the selected
  agent's instructions after the last file block — so its extent is the header followed by exactly what the file holds
  now, compared with line endings and a leading byte-order mark treated as equal because the read path in between may
  normalise them. Anything else at that position is content the plugin cannot vouch for, and it travels unchanged. A
  parent directory's `AGENTS.md` and a subdirectory's still travel: Vibe reads a parent's only through its own trust
  store, and a subdirectory's only when the model opens a file beneath it. `CLAUDE.md`, OpenCode's own config
  `AGENTS.md` and any block this build does not recognise travel unchanged.
- The system block is sent again when it changes. OpenCode applies the agent role and its instructions on every request
  (`language-model/.../system-prompt.ts`, `snapshot: false`), so a session whose block changed — a different agent,
  different instructions, a different skills catalogue, this plugin's own note naming a different set of tools — receives
  the current block ahead of the user input, opened with `This block replaces the earlier one sent in this session.`
  The tools the note names are sorted, so a host that reorders the tools it offers is not a change, and a date line that
  moves once a day re-sends once a day. A re-send merges every system message the request carries into one block, so
  one sentence announces it and the note opens it once; the seed renders one block per system message, or the note
  alone for a request carrying none in `"opencode"` mode. A note-only block is hashed and counted the same way, so a
  changed note or a compaction sends it again. It never replaces a block that carried OpenCode's instructions: while
  such a block is tracked, a request rendering only the note sends none and leaves the tracked hash and count alone. A
  turn whose block is unchanged carries none. The block is the plugin's
  paragraph and OpenCode's render, never a user message, so no lineage key moves and no seed is needed: the session
  continues (§3.4). A command prompt carries none, because it has to open with its command (below), and a prompt that
  delivers no user message is refused rather than sent as a block alone; both leave the re-send to the next prompt that
  can carry it. What is kept is the hash of the block and the count of compactions it was sent at — memory only, so a
  plugin restart sends one block, and a turn
  Vibe refuses, fences or leaves unproven commits neither, so the retry sends the block again. A successful native undo
  forgets the tracked hash, compaction count and note-only flag, because the entry the rewind removed may have carried
  the block: the next prompt that can carry it sends it once, logged as `system.resent` with reason `rewound`, and
  acceptance records it again. A session reopened from storage, a fork child and a rewound session may hold a full block
  nothing tracks, so from then on a note-only block never claims to replace one. A lineage restart forgets
  them too, because the new Vibe session holds none of what the old one received, and a seed that carries a block
  records it on acceptance as any other prompt does.
- Attached images are prompt content, not filenames. `initialize` records
  `agentCapabilities.promptCapabilities.image`; the model advertises `input: ["text", "image"]` only when it is true, and
  a prompt carries the image blocks of exactly the messages it delivers, beside their rendered text. The text render
  keeps an `[attachment: <media type>]` label either way, so the lineage hash never depends on what the installed runtime
  supports, and a runtime that advertises nothing keeps the text-only behaviour. A picture whose *type* this runtime never
  accepts says so in that label — `[attachment: image/tiff, not sent: unsupported type]` — because the transcript would
  otherwise read as one the model was shown and was not; nothing about the payload joins it, since a size or a count
  would make the label depend on bytes the saved history no longer holds and a fork or a revert matches the request's
  render against the history's (§3.4). A document is not a dropped picture and keeps its plain label, and so does a
  picture of an accepted type whose bytes did not travel. Because the label cannot carry a reason drawn from the
  payload, the reason is said once, out loud, as a `warning` notice naming the file and the reason — unsupported
  type, over the size limit, over the per-prompt count — and the session remembers what it named, so a later turn that
  re-sends the same history says nothing again (§3.11). The runtime's answer is one for all of
  its models, so it is never the only one: the catalogue's per-model `capabilities.vision: false` also forbids the
  advertisement, while a catalogue silent about a model leaves the runtime's answer standing, because an absent fact is
  not a refusal. Only what Vibe accepts is forwarded — its four media types, 10 MiB decoded, eight blocks per prompt —
  because its out-of-bounds refusal is raised while it prepares the prompt but shares its code with an in-turn image
  failure, so a session could not tell afterwards whether a prompt ran; the placeholder stands in for the rest, exactly
  as it does for a runtime without image support. Images travel with exactly the messages
  a prompt delivers after its first undelivered one, because the slice is the one `followUp` uses: a follow-up carries
  only its own, a catch-up carries the tail it appends to its delta and not the delta's own attachments, which travel as
  the labels the delta renders, and a lineage restart starts from a cleared count, so its seed carries the images still
  visible in the history it re-sends — never one the host has already dropped from that history. A command prompt carries
  none (below).
- A lone user message that is one of Vibe's commands is sent as the command line alone. Vibe runs a command only when
  the prompt opens with one: it strips the text, takes the first whitespace-separated token, requires the `/` and
  resolves the name against its own registry, lowercasing it first (vibe/acp/commands/controller.py:123-135). A rendered
  `<user>` block never passes that test, so `followUp` unwraps it when the block's first content line is `/name` or
  `/name <args>` and the name is one of the four the plugin registers. What the block rendered besides that line — an
  `[attachment: <media type>]` label, a second line of text — goes with the wrapper: no command handler reads it, and a
  label read as an argument is wrong rather than merely redundant, while a line typed below the command would be dropped
  rather than answered. Only labels the render added, and blank lines, may follow it. Two messages delivered together
  stay wrapped, since that prompt opens with the first of them, and so does a session's first prompt, which carries the
  system seed in front of the user's text: Vibe answers both as chat.
- A command turn adds no user message to Vibe's history. The runtime answers it from its own command handler and
  journals no user message for it, and only a journal entry is what `session/load` replays; the delivered count still
  advances, because the message was delivered. What is recorded after that prompt is therefore the accepted count it
  started from, and a stranded marker for it is settled by that count alone (§3.1). Nothing already recorded moves: the
  lineage key stays the wrapped block and the replay check recomputes the same `followUp` from the same prompt, so the
  unwrapping changes what a prompt appends to that history and never how the messages before it are numbered.

### 3.3 Utility requests, and compaction
A `title` request is answered by the plugin's provider-scoped `title` hook: it sets `SessionTitle.result`, so OpenCode
skips the title model call. The fallback is the first line of the message the request carries; Vibe's own title arrives
later as a `session_info_update`, and the registry caches it. The host is asked to apply it only while the OpenCode
session still carries a title this plugin wrote — the one the hook answered with, or the last Vibe title the host
applied — so a user's rename wins. Both are offered because OpenCode publishes a hook's result only after the hook
returns: a Vibe title adopted while that write is pending is replaced by it, and the next Vibe title has to stay
adoptable rather than be refused for a title the plugin itself had just written. A title model the user sets is outside
the hook's scope, so it keeps its own answer.

`generate` requests are not served by Vibe. The `model.request` hook marks the request kind in a request header;
a request reaching the provider fails with a clear error naming the OpenCode setting to change. The same hook
writes the effective agent and the serving plugin generation, which is what a cached language model routes by
(§3.8). A `title` request that still reaches the provider means the bridge did not answer, and the refusal
names `agents.title.model` as the fallback.

`compaction` is served, by the hook that runs before the model request is built: the provider-scoped `compaction` hook
sets a result, and the host's `fromHook` path skips the model call entirely
(`packages/core/src/session/compaction.ts:903-915`). From vibe-acp 3.2.2 the hook asks Vibe to compact the session it
already has: it sends `/compact`, the one command it sends without the user typing it, and reads the summary Vibe returns
on the completed `tool_call_update` whose `toolCallId` is the one its start update announced
(`vibe/acp/commands/controller.py:206-225`, `vibe/acp/utils.py:263-296`). The event carries that start and finish through a
tool call, not an `agent_message_chunk`; the call id is the only correlation, never the summary's text. The result is
`SessionCompactionResult.summary`, so OpenCode stores its checkpoint with Vibe's own summary and still makes no model call.
The hook records what the checkpoint covered, which is what keeps the Vibe session across it (§3.4).

A turn already running, a compaction that settles without text, and an interrupted hook cannot produce a summary either.
Those are answered with the deterministic fallback built from the request the host would have sent: the objective the
conversation opened with, then the asks it ended on, bounded. A request that already opens with a checkpoint carries
that checkpoint's summary forward, because a checkpoint replaces the history before it and a second compaction would
otherwise forget the first — measured live: without it, a fact from before the first compaction was gone from the second
summary. The fallback is built in memory and the plugin stores none of it; the row OpenCode writes is its own. A
compaction that returned no text raises one warning and is not reported as an empty summary, and neither case drops
history.

A hook that is interrupted sends `session/cancel` to the child and answers `interrupted`, which the caller stores as the
deterministic summary. The hook's `Effect.promise` owns that abort signal and is the only way out: there is no deadline
on a `/compact`. The answer waits until the cancelled prompt has settled, or until the containment bound retires a child
that ignores `session/cancel`: the session queue is never released under a `/compact` still in flight. A summary that
arrived before the interrupt is still used instead of the fallback. A child the idle clock
retired is not a fallback either: the queue body spawns through `ensureClient` and opens the Vibe session through the
normal `session/load` path (`open` with no `Live`, its fence check skipped) before sending `/compact`.

The host runs this hook from two places: an actual compaction (automatic at a step boundary, or the user's `/compact`)
and its background precompute, which starts a summary near the threshold and holds it until compaction is due
(`packages/core/src/session/compaction.ts:359-425,499-530`; the hook cannot tell them apart). The precompute's result is
stored with the anchor the host chose, and a later precompute replaces it when the tail after that anchor outgrows its
share of the budget, or when a compaction/revert moved the history's first message. The plugin records the text, the
identity of every message it covered (its role and rendered lines, not the metadata a host may rewrite) and the
delivered lineage it answered with. A later request reuses that text only
while the lineage has not advanced and the request still opens with those same messages — extended deterministically
with newer asks when it carries more. A request that arrives during a live turn always falls back, and one that follows
a delivered turn is a newer checkpoint and is compacted on its own; a request whose history the host replaced with the
checkpoint itself is answered `held` from its own messages rather than by compacting a history Vibe no longer has. While
the host has not consumed the checkpoint (`compactedSeen`, cleared by the turn that takes it, §3.4), the turn that takes
it sends no second `/compact`, so Vibe compacts once per checkpoint OpenCode applies. A compaction that succeeded without
text is remembered the same way: the later request is answered from its own messages rather than by asking Vibe again.

A checkpoint the hook did not serve — a busy session or a failed `/compact` — is mirrored at the next turn in that
session: the plugin sends `/compact`, once per checkpoint, before the turn's prompt and only while the session is idle and still holds
the history the checkpoint describes, so Vibe's context and prompt cache survive the host's compaction instead of being
rebuilt from the host's summary. A `/compact` the hook already ran for that checkpoint is skipped, and only a `/compact`
Vibe accepted is a checkpoint's mirror, so one it refused is asked for again on the next turn rather than leaving the
session uncompacted for as long as the host shows that checkpoint.

Vibe's own compaction is read from the checkpoint Vibe projects for it, in both modes:
`PublicCheckpointEntry(kind="compaction", message="Compacting context")`
(`vibe/app_server/_projector.py:468-515`) crosses ACP as a `tool_call` with `status: "in_progress"` and then a
`tool_call_update` with `status: "completed"`, both carrying `_meta.checkpoint_kind: "compaction"` and `kind: "think"`,
and no `_meta.tool_name` (`vibe/acp/session_updates.py:813-849`). The session update stream reads that pair in
`update()` before the branches that stream a turn (`isCompactionCheckpoint`, `src/acp/sessions.ts`): it is session
bookkeeping and never a tool call, so it reaches neither `track` nor the stray-call judgement, and it streams no part.
Only a terminal success counts — `status: "completed"` and, when `rawOutput` is an object, `outcome` absent or
`"compacted"` and `error` absent or null. 3.2.3 sends `summaryLength`, `oldSessionId` and `newSessionId` and no
outcome; a runtime that reports one sends `"compacted"`, and `"failed"`, `"cancelled"` and a non-null `error` describe
a compaction that left the context as it was. One checkpoint counts once, keyed on its `toolCallId`, which guards a
completion delivered twice. A `session/load` replay arrives as one `tool_call` at the entry's end status, not as the
`tool_call_update` a completion needs, so it is not counted — the block a restart sends covers it (§3.2). The
`/compact` the hook sends passes its capture's call id to the same counter, so a checkpoint both paths see counts once;
the `/compact` command's own pair — no `_meta`, title `Compacting conversation history...` — carries no checkpoint and
stays the hook's path. The count is what `vibeCompacted` increments in `entry.compactions`, and the next prompt compares
it against the count its block was sent at and sends the `<opencode-system>` block again when it moved (§3.2), as it
does after the two compactions the plugin performs itself; that includes a note-only block (a `"opencode"`-mode seed
for a request with no system message, or any seed whose system message rendered nothing).

A runtime that sends no compaction checkpoint gives no notice of its own compaction, so the block is not re-sent after
one and the session keeps instructions the compaction may have dropped. That is the only remaining compaction limit.

The direction back does not exist: Vibe compacts inside a prompt and OpenCode's runner compacts between steps, no plugin
surface starts a host compaction from inside a turn, and one that did would compact the history the running request is
delivering (§6).

### 3.4 History lineage (native branch first, then the seed)
If an OpenCode request does not extend the delivered user messages (edit, revert, fork, provider switch, host
compaction, or the same text carrying a different image), the plugin first tries the runtime's native branch: a fork
uses `session/fork` at the boundary's Vibe journal id, and a revert uses Vibe's `rewind/to` extension. The anchor comes
from OpenCode's `context` hook (the only place an OpenCode message id exists) and a `session/load` replay (the only
protocol read that carries Vibe's journal ids for a non-VS-Code client). The cut is always a prompt edge: a boundary
inside a prompt that carried several messages — a seed packing the visible history, a catch-up, the notice a host
stores in front of a user message — cuts at that entry's own edge, and the messages between the cut and the boundary
are delivered again by the next request rather than dropped. A boundary no entry reaches (a fork before the first
prompt), a runtime without the methods, or a failed request falls through to the fallback below. The anchor is
positional: the `k`-th OpenCode user message is placed in the journal entry the stored `covers` counts put it in, so
repeated text ("go", "continue") names the right entry. A boundary may name a message that is not a user message — the
id OpenCode 2.4.x hands a fork is the answer that ends the last turn — and it is placed by the user messages the host
showed before it: `through` keeps the turn that answer ended, and `before` and `rewind` keep everything the host showed
before it — the same prompt edge, because a cut cannot fall inside a turn. A trailing answer leaves `rewind` no entry to
remove and the seed below runs; an id the hook never showed names nothing at all. A committed revert that arrives while
the session has a turn running or queued, including one still settling its cancellation, is queued behind that turn: the
rewind runs on the settled session and the next prompt continues the retained Vibe session. Queuing it does not hold up
branch events that follow. A prompt already queued ahead of the rewind applies it before planning. Waiting reverts are
applied oldest to newest, each with the context snapshot it was staged with (or the one current when committed), a
committed target before a newer staged one: a revert committed while one is running is queued behind it. A turn with a
parked bridged call (§4.6) keeps the fallback seed instead. A prompt that arrives with a revert still staged applies it
itself after any committed targets still waiting for that turn, and the commit that follows for that same staged revert
is recognised and does nothing; a revert staged after it is a new one, even at the same boundary. An undo staged
while others are being applied waits for its own commit or the next prompt. A boundary Vibe's journal cannot name, or
a rewind that returns early or fails, leaves the mark set and drops the waiting reverts, so the turn seeds the visible
history instead of cutting a later one by a position the journal no longer shares. A successful rewind forgets the
tracked system block, because the entry it removed may have carried it (§3.2). While an undo is still owed, the Vibe
session holds what the user took back, so it is neither compacted nor forked: the compaction hook answers with the
deterministic fallback (§3.3), and a fork is left to the seed with a `session.fork.skipped` line.

Per Vibe entry the row keeps `{ id, covers }`: the id a `session/load` replay named that entry by, and how many
OpenCode user messages it carries. The count is the part a replay cannot tell back — a seed or a catch-up packs
several messages into one entry — while the ids are rebuilt by the replay that every branch reads before cutting, so a
row whose ids are absent or stale still maps by position. What is kept is numbers and Vibe's own ids: never message
text, never a per-message hash.

`session/fork` is marked unstable in ACP, and `_rewind/to` is a Vibe extension whose wire name carries ACP's extension
prefix; `_rewind/to` has no capability flag and is called only against a runtime this build's version floor admits,
while `session/fork` is used only when `agentCapabilities.sessionCapabilities.fork` is advertised. An older runtime
that serves neither method answers the request with an error (`-32601` or `-32602`), and a newer one that changes the
payload answers one the plugin treats as a failure: either way the boundary is not native, nothing is sent twice, and
the fallback below runs.

The workspace belongs to OpenCode on both paths: it restores the tree when a revert is staged and again when that
revert is cleared, so `_rewind/to` is asked for with `restoreFiles: false`, and Vibe's snapshots for the entries a
rewind removed are dropped rather than applied — two checkpoints never meet on one tree. A fork copies history and
touches no file. Edits Vibe made through its own tools are outside OpenCode's snapshots, so a branch neither brings
them back nor takes them away.

When the native branch cannot name the boundary, the plugin starts a new Vibe session seeded with the OpenCode messages
rendered as plain text (the existing `model/prompt.ts` render), and the stream begins with a short visible notice that
the Vibe session was restarted, emitted as that prompt is sent so a turn stopped earlier claims nothing. It is owed
only when the dropped session had received history, so a session whose first prompt was never sent is replaced without
it; a restart stopped before its prompt left is announced by the turn that sends the seed. The first request after that is not cache-warm. A journal Vibe refuses to replay
(`cannot be reconfigured after session creation`) also recovers on a new seeded session, with one warning naming the
replacement (§3.1). No other recovery exists.

The user-message lineage cannot see an answer or tool round another provider added: the user sequence is unchanged, so
only the assistant message's own model tells the difference. On every turn the registry reads `ctx.session.context` and
compares the ids of assistant messages whose `model.providerID` is not `vibe-agent` with the `foreign` ids on the
session row. An id the session never received is missing history, and the plugin continues the session it has instead
of re-seeding: everything after the last user message Vibe delivered — the other provider's text, tool calls and settled
results, and the user messages Vibe never got — is rendered as one catch-up prompt, and the request's new user message
follows it in that same prompt. One prompt, so a catch-up costs one round trip and arrives in the order the turns
were written.

The boundary is proven, never guessed: every user message the visible history holds must render as the request renders
it, in order, and the delivered-th user message must still be in that history. A message the host sends as plain user
text renders as that same `<user>` block whichever row it stores — the user's own, a body it loaded for a skill, the text
it injected — so a session holding those still lines up. A row the host composes into a message of its own does not: a
shell result, an unrun location switch and a compaction checkpoint carry nothing the delta can reproduce, and a history
holding one seeds instead. An edit, a revert, a fork, a host compaction that dropped messages, or a history shorter than
the delivered count breaks the boundary the same way, and the seed above runs instead. Answers Vibe wrote itself
(`model.providerID === "vibe-agent"`) are already in its session and are skipped, so a Vibe-only conversation neither
catches up nor re-seeds. An answer with nothing to read — a reasoning part alone — is not history to deliver, and
counting it would re-seed the session on every turn over a turn Vibe could never take.

A host compaction is the one boundary the plugin places from memory rather than from the journal (§3.3). A compaction
request's own user messages are lined up against the delivered lineage by the rule above: when they extend it,
everything delivered is provably behind the checkpoint, so the messages after them are the only ones the host still
shows beside it. What the checkpoint swallowed — the ask whose turn had not run when automatic compaction fired — is
delivered ahead of those, so the session Vibe already has answers the message the host no longer shows. A checkpoint
whose messages do not extend the delivered lineage is the seed above: the seeded prompt carries the checkpoint as text,
and nothing is guessed; the turn writes the reason it could not place it. A checkpoint this process witnessed continues
even when it swallowed nothing and no ask follows it: the checkpoint itself is the one message the turn delivers, to
the session that already holds what it summarizes, rather than a fresh Vibe session.

That line is held in memory only: the delivered count and hash the row already keeps, and the swallowed messages
themselves until the turn that delivers them. A plugin restart between a compaction and its turn restarts the session
rather than resuming a checkpoint this process cannot place. A checkpoint also ends the journal mapping — the host
stops showing the messages it replaced, so no position in Vibe's journal names a boundary the host can still cut at,
and a fork or a revert on that session seeds (§3.1).

Nothing is truncated: the delta is the smallest prompt that carries what Vibe missed, and a stretch longer than the
runtime takes is refused as any other prompt is — the record stays where it was and the next request sends the same
delta, until the runtime takes it or the user starts a new OpenCode session. Sending the seed instead would not be
smaller: it renders the whole visible history.

Only what the prompt carried is recorded. A catch-up records the assistant ids it rendered; a seed records the ids of
the answers that sit in the prompt it sent — before its last user message and, when a host stamps the stored ids onto
the provider prompt, only those it still lists. The provider prompt type carries no id, so that filter is a host
courtesy rather than a contract, and the rule above holds without it. A lag — the host has not stored the message
being sent — takes the history's user messages as proven in the prompt, in order, and the answers between and after
them as rendered too, which a host that stamps no message ids cannot check further. Recording is gated on Vibe taking
the prompt: a refused prompt, a fence or a crash records neither `seen` nor `foreign`, so the next turn renders and
sends the same delta rather than skipping history. Both are counts and ids, never the text those messages carried
(§3.1, TROUBLESHOOTING.md).

A delta cannot precede a command: Vibe runs one only when the prompt opens with it (§3.2), so a command request is
answered alone. A command adds no message to Vibe's history, so the delta is still undelivered there; a later request,
whose boundary has moved past it, re-seeds once and that seed carries the turns.

A row written before `foreign` existed has none, so a session holding another provider's answers catches up once on
upgrade; a row written before `journal` existed cannot map a boundary, so a branch on that session re-seeds until a
replay has named the journal it now holds. A history read that fails is logged as `history.read-failed` and treated as
no foreign history: the turn still runs, because a failed read is not one of the fail-closed cases (§2.4). The read is
the host's latest visible window; a provider-native compaction, which §3.3 leaves to Vibe and the host, may keep older
assistant rows out of it.

What `seen` counts and hashes is a **lineage key** per user message, not the text the model reads. For a message with no
images the key *is* that text, so a record written before images were forwarded still matches and keeps extending. A
message carrying images adds one SHA-256 per payload, so a different image under identical text is a different key —
otherwise a replaced attachment would render identically and be dropped as already delivered. The key is never sent;
the model reads the text render alone.

### 3.5 Cancellation and cleanup
- Cancel: `session/cancel`, wait for the prompt to settle (bounded). If it does not settle, or the job still has a
  member other than `vibe-acp`, or membership cannot be read, terminate the job; the next turn respawns the child and
  `session/load`s the session. A prompt with an unknown outcome is never resubmitted; the cancelled turn, its external
  effects and a cache hit are not guaranteed.
- Steer: a message the host enqueues with `delivery: "steer"` for a session whose turn is live cancels that turn with
  `session/cancel` alone — no wait before it, no retirement after it — so the host's next request carries the message to
  the same child and the same Vibe session. The turn ends through its own settle path, which joins the turn's fibers and
  keeps a child that answered `cancelled`, so a steer costs neither a respawn nor a `session/load`. A
  `session.inbox.delivery.changed` is a steer on its `delivery` alone: the event carries no item type, so a change to
  `steer` cancels the running turn whatever the item is — a compaction, or a synthetic item a client promotes through
  `PATCH /api/session/:sessionID/inbox/:inboxID` (`session.inbox.update`), included. Nothing else cancels: a queued
  delivery, an enqueued item that is not a user message, a session with no live turn, the inbox event of the message the
  running turn is already serving (the `context` hook records that request's message ids), or a turn whose bridged
  host-tool call is parked (§4.6: the continuation of the same request delivers the steer). A steer that arrives
  before Vibe has taken the turn cannot cancel anything yet — the runtime ignores `session/cancel` while no turn is
  active (`vibe/acp/session.py:40-43`), so one sent early is dropped and leaves a turn that closes with nothing left to
  end it. The turn records that steer instead and sends the cancel on Vibe's first evidence that it is running it: the
  first `session/update` of the turn, which a turn the runtime has not started never sends. Vibe echoes the prompt only
  to its own VS Code client (`vibe/acp/agent.py:965,1000`), so for this plugin that update is the model's first output.
  A turn recovering from a stale-turn refusal has no update of its own to point at: the session's updates belong to the
  turn being torn down, so they are dropped between resends and do not fire the cancel there; one that lands while a resend
  is in flight is read as that resend's evidence (§3.1). A recorded steer is not a promise that its message arrives: the
  user can cancel a message still in the inbox, and the host publishes `session.inbox.cancelled` for it. The plugin then
  forgets that id — noted as `turn.steer_withdrawn` — and a turn whose recorded steers have all been forgotten fires
  nothing, because cancelling for a message nobody will send would end the turn with nothing to replace it. A turn that
  recorded several steers still fires while one of them is outstanding, and a steer whose cancel already went out is not
  taken back: that turn is closing on it, and the host sends the message next.
- `session.deleted`, dispose and child crash terminate the job; kill-on-close covers a plugin crash. No Vibe process the
  plugin did not start is ever signalled.
- `containment: "taskkill"` is the explicit Windows opt-in for a host whose runtime cannot create a Job Object (no
  `bun:ffi`). The child is started without one, and teardown runs `taskkill /PID <pid> /T /F` and reports it gone only
  when its own exit was observed; a missing Windows Job Object is otherwise the §2.4 refusal, unchanged. The option
  reaches every session and discovery child: a refresh spawns a runtime of its own, and one left on the
  Job Object default would be refused on exactly the host the option exists for, publishing no catalogue. `taskkill`
  finds the tree by pid, so a root that exits before the command runs can leave a pid Windows has already reused, and
  the kill reaches a process this plugin never started. The opt-in gives up kill-on-close: a host that crashes
  leaves the job-less child and its descendants running, and the plugin says so at activation
  (`containment.taskkill`). POSIX spawning is unchanged, because its process group is the owner there.

### 3.6 Streaming and usage
ACP updates map to OpenCode stream parts once each: text, reasoning, provider-executed tool calls (announced on first
sight, settled on completion), a `plan` as a `todowrite`, usage. OpenCode's todo panel reads that call and nothing else,
so its `todos` carry each entry's `content` and `status` (`packages/tui/src/util/todo.ts`). The `usage_update` `_meta`
counters are cumulative for the session; `PromptResponse.usage` is that turn's own delta, because Vibe subtracts the
turn's `at_start` before answering (`vibe/acp/agent.py:1043,1906-1914`). A turn's numbers therefore come from its
snapshots, and the reply speaks only for output, when the snapshots carry none. A turn reports two different kinds of
number, because OpenCode reads two different things from one message.

`outputTokens` is the turn's accumulated output: the difference from a baseline, tolerant of absent counters, errors
and resets. The baseline is a known zero at `session/new` and whatever counters a `session/load` reports; a reopened
session that reports none leaves the output baseline unknown instead of charging the whole session to one message, and that turn's output is the one its reply measured.
Output does not repeat from call to call, so this is also its consumption. A turn that reported no snapshot is counted
from what its reply reported — Vibe measures that reply from the same cumulative counters — and that number is added to
the baseline, so the snapshot arriving next finds it accounted for rather than charging it again.

What OpenCode's `Default` variant selects is the model's own settings unless the operator's file says otherwise
(§3.12): `thinking` names one level for every model, `thinkingByModel` overrides it per id, and `null` either way
publishes none — the model then carries no `thinking` setting, `input.thinking` stays absent, and the level Vibe already
holds is the one the turn runs on. A named level is published only when the model advertises it, because Vibe refuses a
level its selector does not hold: a level it does not advertise, and a per-model entry naming a model this catalogue does
not carry, are each reported once and the model keeps its own strongest level. An explicitly selected variant is merged
over these settings by the host, so it still wins.

`inputTokens` is context occupancy, not consumption. OpenCode shows occupancy from one assistant message's token sum and
compacts on that same anchor (`packages/tui/src/util/session.ts:46-60`,
`packages/core/src/session/compaction.ts:1178-1202`), so its own Claude Agent provider reports the final API call's input
there and sums only the output (`packages/core/src/plugin/provider/claude-agent/language-model/usage.ts:44-55`). This
plugin reports the final *internal* call's prompt and cache read the same way: the delta between the two `usage_update`
snapshots that bracket that call, accepted only when it reproduces `usage_update.used`, which is Vibe's own measurement
of its newest call (`_context_tokens`, `vibe/app_server/_unified_harness_backend_adapter.py:31131-31140`, whose
docstring says the cumulative counters "climb past the window on their own"). When that check fails, the prompt is a **lower bound**
instead: `used` less this turn's own output, which the real prompt is never smaller than, because a turn's accumulated
output is at least its newest call's. Cache reads are part of a prompt, so the read a bracket shows is capped at that
bound. When no measurement was reported, when a counter reset, or when the turn's own output is unknown — `used` is
then a prompt *and* an output, so stating it as the prompt would overstate the context — the prompt stays unknown
rather than being guessed, and only output travels.

A cache read that no counter reports is a known zero, not an unknown: Vibe omits `cachedReadTokens` when it is zero, so
the non-cached part of such a prompt is the whole prompt. Reading the omission as "unknown" left OpenCode's meter with
no input to show at all, because its `tokens.input` is the non-cached part alone
(`packages/core/src/session/usage.ts:11-20`).

`usage_update` is sent fire-and-forget (`vibe/acp/agent.py:1947`), so the last snapshot of a turn can arrive after the
reply it belongs to. It is still the session's newest counters: it moves the baseline the next turn starts from. A turn
whose stream ends at a bridged host call reports what it has used so far, and the continuation reports only the
remainder (§4.6).

What a session spent is measured beside those counters, because the host cannot take it. OpenCode
prices a turn from its model's `cost` list, and this plugin publishes none: the only input an AI SDK
provider can price is the final internal call's prompt, while one Vibe turn makes many calls, so a
published rate states a figure several times too low, and inflating the counters to make it add up
would corrupt the meter above. The figure is therefore kept here, in the session row, as
`cost: { usd, reading }` — the dollars accumulated so far and the cumulative reading that produced
them. The reading is stored with the total because the two are different numbers: after a restart
the reopened session reports its meter again, and turning that into a delta needs the reading this
plugin last saw, not what it has charged.

Two readings are added up, in this order of authority. `usage_update.cost` is the session's
cumulative charge in USD, priced by Vibe itself at the active model's rates
(`vibe/acp/agent.py:1916-1924`), and it wins outright: it is what the account was billed. A runtime
that reports none is reconstructed from Vibe's cumulative counters at models.dev's Mistral API price,
read from the host's own `mistral` provider in the provider transform — a close reading and not the
same statement, since it prices every call at today's rate and a session that switched model
mid-way is charged the new rate for calls the old one made. Both are cumulative, so both become a
total the same way: a reading at or above the last adds the difference, and a reading below it is a
meter that restarted, whose whole value is what ran since — a turn is never a negative charge. Every
update counts, including the last snapshot of a turn, which Vibe sends fire-and-forget and can land
after the answer. A model whose id ends in `-vibe-free` reports the zero it costs; a model with no
published price reports nothing, because an invented rate is worse than an absent figure.

The TUI shows it in the prompt footer, and does so without a build step. A slot claim's element is
`JSX.Element` (`@opencode/plugin/dist/tui/context.d.ts`, `SlotMap`), but a string is not one: the
host refuses it with `rendered bare text; wrap it in <text>`. What the claim returns is the host's
own text renderable instead, built from `@opentui/core`'s `TextRenderable` — and a TUI plugin's
modules are loaded through the host's Bun plugin, which maps `@opentui/core` and `solid-js` to the
instance the host renders with (`createRuntimePlugin`), so that import reaches the host's class
rather than a second copy. This package declares the shape it uses in `src/opentui.d.ts` and
carries no rendering dependency, which keeps §3.10's no-build-step rule.

The figure reaches the surface on the plugin's own channel, beside the notices. A claim's `render`
is synchronous, so it cannot ask the server; it reads the host's `ctx.storage.store`, which is the
host's own reactive store, and the host re-runs the claim when what it read changes — no signal of
this plugin's own, and no `solid-js` import. `cost` events update that store as each turn settles,
and a session that moved while the TUI was not listening is asked about once, through the `cost`
method on the same rpc, on its first render. Absent stays absent: a session whose model has no
published price shows nothing, while a `-vibe-free` session shows the `$0.00` it cost.

The desktop app's `session.header` slot and `ComposerPill` take a plain data descriptor
(`gui/registries.d.ts`: `{ label, icon, rows }`), so a pill needs no JSX either — but its bundle is
prebuilt CommonJS evaluated as text, and this build registers none. That surface is documented as
missing rather than implied.

Consequences, stated rather than worked around: `cacheWrite` is never reported (Vibe publishes no cache-write counter);
`usage_update.size` is Vibe's compaction budget and is not reported as the context window; and accumulated input and
cache consumption cannot travel beside occupancy through this interface, because OpenCode offers one `tokens` object for
both. The reported occupancy is close to, not identical with, the meter's sum while a turn's accumulated output is part
of that sum.

### 3.7 Models and efforts
Discovered from the installed runtime through a throwaway session with a short TTL cache; never hard-coded; no prompt.
Each model's context window is read from Vibe's own catalogue, `<vibe home>/model_catalog_cache.json`
(`max_context_length`), because ACP publishes none and `usage_update.size` is the compaction budget (§3.6). An exact id
wins; a unique alias is accepted; an id claimed by several entries with different windows counts as unknown. Every failure
— no file, unreadable, malformed, unusable size — leaves OpenCode's own default rather than a guess, and nothing is
inferred. Vibe publishes no output cap, so that figure comes from OpenCode's own models.dev catalogue: the provider
transform reads the `mistral` record the models.dev plugin has already loaded and publishes its `limit.output`, matched
first by the model's exact id and then through the aliases Vibe's catalogue lists for it, on the same claim rules and with
the same refusal to guess. A model models.dev does not publish, a cap that is not a positive integer and aliases that
disagree all leave OpenCode's default 32 000 standing, which is metadata for the host and never a capability claim
(`zai-glm-5-3-flash-vibe-free` takes the 131 072 its metered alias states). No cost is published beside it: a rate read
there prices a turn from one internal call while a Vibe turn makes many (§3.6). Advertised thinking levels are exactly the
ones Vibe reports, with `Default` meaning no variant. A model's levels are read from its own catalogue entry: in Vibe
3.2.0 the `model` option's values each carry `_meta.thinking_levels`, so a client can show a model's levels before
switching to it (`vibe/acp/utils.py:190-208`). A discovery therefore writes the model option once, to load the remote
catalogue, and the value it writes is the model the session is already on: Vibe persists every model a write names
(`vibe/acp/agent.py:1594-1602`), so naming any other one would change the user's own configuration. A runtime that
advertises no current value for that option leaves nothing to repeat, and the first advertised value loads the catalogue
then, because withholding it would cost the provider: that is the one write discovery cannot make a no-op. A runtime that
names no levels on the entry is still made current and its selector read back: no switch for the model the session is
already on, and one round trip for each other model that advertises none, then one more that returns the session to the
model it opened with. That restore is armed before the switch is sent, because Vibe writes before it answers, so a reply
that never arrives leaves no model switched behind — unless the host stops discovery first, which closes this connection
and has the restore rejected at once, and a host abort must not wait. A restore the runtime refuses costs that round trip
and one `discovery.restore` line, never the catalogue; when discovery itself failed, or the teardown did, the sentence
rides the `discovery.failed` line ahead of the reason, which is the discovery's failure or the tree not being proven gone.
`CATALOG_VERSION` is bumped whenever the shape changes, so a cache written without limits is discarded instead of served.
`CATALOG_TTL_MS` bounds the running process as much as activation: the activation's own scope re-discovers every six hours
from activation, through the same path, and every trigger reaches one flight at a time — activation, that tick,
`/vibe-refresh-models`, and the session failure event (`session.step.failed` or `session.execution.failed`) OpenCode
reports with `Model unavailable: vibe-agent/<id>` when a request names a model this provider does not hold. The tick's
first sleep is a full interval from activation rather than from the row's `fetched`, so a row a fresh cache served can be
up to twice the TTL old before the tick replaces it. Only a client that submits over the server API produces that event:
the shape is verified live on 2.4.2 and 2.6.0 through `serve`, while the 2.6.0 TUI refuses an unknown model before sending
— it shows its own `Model unavailable` toast, sends no request and raises no session error — and
`opencode run -m vibe-agent/<unknown>` fails with no event at all, so for either of those the refresh is
`/vibe-refresh-models` or the background tick. A trigger that arrives while a discovery runs joins it, so two never boot
two runtimes; the wait is discovery's own, and teardown closes the child the flight started, and a flight that is
interrupted re-checks the abort before it writes the cache or reloads the provider. The command answers with the ids
that arrived or left, measured against the list the provider is serving, or `no change`, through §3.11's sender, on the
surfaces that can show a notice and in the log a surface replays — never as a line of this plugin's own log: a run that
failed reports the line the refresh already wrote, and one that moved nothing writes nothing at all, so one failure
stays one line however many runs report it. Every run still answers, because the answer belongs to the run and not to
the sentence. The failing request itself is never retried — the refresh is what makes the resend work. A reload is the
transform run again, and the transform publishes the catalogue this activation holds when it runs, so the flight hands
it the discovered list *before* the reload that publishes it: assigned afterwards, a cold start serves the empty list it
started on and a refresh serves the one it replaced, both with no line saying so. A publish that fails before the row is
written puts the list that was actually there back, so the next flight measures the same change rather than finding
nothing to do; a reload that fails after the write keeps the discovered list, because that is what the stored row names
and what the next activation reads, and the next refresh retries that reload, because no later discovery measures a
change to publish. The refresh publishes no provider when it fails, and nothing above it looks at the cause, so each way
it can end without a published catalogue reports itself in exactly one line — the flight's own; a command reporting that
failure answers on the surfaces and writes none (§3.11). A failure reports `discovery.failed` with the failure and its
cleanup cause, or a bounded `sanitize(cause, 400)` for a shape it cannot read — a null-prototype rejection and a
throwing `cause` getter included, and an empty or whitespace-only reason counted as unreadable, because a line that
names nothing is as invisible as no line. A discovery that returns no model reports `catalog.empty` and leaves the list
the cache already held, and a catalogue that cannot be persisted, or a provider that cannot be reloaded after a
successful discovery, reports `catalog.failed`. Activation reports neither: there the condition is "no cache yet", which
every fresh start has for a second before the models arrive. A refresh aborted by teardown reports nothing. A scratch
directory that cannot be removed is reported as `discovery.cleanup` and costs no catalogue: on Windows a background
child that inherited the directory as its cwd makes the removal throw `EBUSY`, and the directory is left in place either
way, so withholding the catalogue would only turn a hygiene failure into no provider. Every discovery scratch directory
lives under one parent, `<os temp>/opencode-vibe-agent/`, which is used only when it is provably this plugin's own:
created 0700, a plain directory rather than a link, and on POSIX owned by this user with no group or other write bits.
An activation sweeps that parent's `discovery-*` entries older than 30 minutes, one removal attempt each, best effort,
never a reason to withhold a catalogue, and reported as one note in the same line. 0.1.1's own `vibe-agent-discovery-*`
directories are the second site and live in the temp root rather than under the parent, so they are swept first and
whatever the parent's verdict is: a host that crashed mid-refresh left one beside a parent this version may refuse. Both
sites are one implementation and draw on one budget of 200 removals per activation — the legacy entries first — because
an activation that finds a pile in the shared temp directory must not stall the host's loop and then start on the
parent's; a directory that is a link is skipped, and on POSIX so is one another account owns. A parent that is a link, a
file or another user's is neither swept nor entered, and discovery falls back to the plain `vibe-agent-discovery-*`
directory 0.1.1 created, so an unusable parent never costs a provider. A host that exited mid-refresh therefore costs
one empty directory, and only until the next refresh. Removing that directory retries, because Bun's `fs.rmSync` ignores
`maxRetries` and `retryDelay` (`src/temp.ts`), and the wait between attempts is a timer, so the host's event loop keeps
running while a child lets go. The timers are unref'd, so a retry never holds the process open, and the backoff is
bounded at 750 ms across five attempts. Discovery awaits the removal before it reports, so a catalogue is never handed
out beside a teardown still in flight.

### 3.8 Plugin reload and generation routing
OpenCode caches one language model per location and serves it again after this plugin's hooks are replaced, so a model
created by a retired generation would otherwise run on a disposed runtime
(`packages/core/src/aisdk.ts:270-271,337-338`). Each activation therefore registers its runtime, under a fresh
generation id, in a router shared by the whole process — a map under a `Symbol.for` key, beside the child registry —
and the `model.request` hook — which OpenCode reads from the live generation on every request
(`plugin/hooks.ts:88-96`, `session/model-request.ts:355`) — writes that id into a provider request header.
The language model holds no runtime of its own: it resolves the generation per request, which keeps locations and
sessions isolated. A request that no live generation backs is refused with a message stating that nothing was sent.
The registry is on the process because the reload replaces the module as well: a module-level map would come back
empty in the instance that replaced it, and a generation that is still serving would answer no request. The key does
not move with the plugin id, for the same reason the child registry's does not.
Each generation still owns its children, permissions and storage. Disposal retires the generation before it disposes
the runtime, and a stale finalizer cannot remove a newer registration of the same id. A reload still ends a turn that
was running: the models are routed, the interrupted stream is not resumed.

### 3.9 Wake delivery (host-tool bridge only)
With `hostTools` off this section does nothing: no ids are tracked and `input.wakes` is ignored. The `context` hook it
reads through is registered either way, because §3.5 needs the request's message ids to tell the turn's own message from
a steer; with the bridge off the hook publishes no wake and writes no provider option. With it on, every synthetic
background result OpenCode publishes reaches the session as a durable `session.inbox.enqueued` notification — a command
its shell tool moved to the background, a subagent's child, a code-mode job, generated media, and a bridged call this
plugin answered as still running (§4.6) — and each one names the work it reports (`shellID`, `childID`, `jobID`) or, for
the plugin's own, the parked call in `callID`. The plugin keeps a per-session pending set of `notificationID`s (filtered
to the `source` values `BACKGROUND_SOURCES` names, the `vibe-agent` source its own backgrounded calls use included), and
the `context` hook intersects it with the ids of the
messages the reopened session replays, publishing that intersection as `notifications` beside the request's own message
ids as `messages` under `event.options["wakes"]`. The option is written whenever the bridge is on, even when the
intersection is empty, because the pending set is restored inside `turn()` after the hook runs. The filter is over that
`source` and never over text, and it is the same set in either `toolMode` (§4.6): a wake is the bridge's delivery, not a
tool of Vibe's. A backgrounded call the user stops is posted the same way with `resume: false`, so the host holds the
cancelled result for the user's next prompt instead of waking the session; a session that stops, and a plugin that
disposes, drop the park instead and say once, as a warning, that the call's result will not reach Vibe (§4.6).
`doStream` reads the option back from `providerOptions["vibe-agent"]["wakes"]`: `notifications` becomes the request's
`wakes`, so one drained batch becomes exactly one `session/prompt`
carrying every pending block in order — one message per turn, advancing the §3.1 arithmetic by exactly one. Identity is
the `notificationID` alone: never the child session id, state or text, so repeat rounds of the same child and several
notifications arriving together each deliver as their own message.
Committed ids are persisted in the session row (and inside the in-flight marker, so a proven §3.1 recovery commits
them). A request carrying an already-committed id drops it from its wakes — one `wake.dropped` note names the dropped
ids — and the rest of the turn runs; the notification block the id names was a user message in the prompt that
committed it, so the delivered lineage excludes it and only the request's new user messages travel, while a request
that adds none still refuses in `start()`. Delivery is idempotent across reloads, and nothing is deduplicated by
content. The pending set travels in the session row beside the committed ids — every row writer stores it — so a
notification enqueued between two requests survives a reload and is delivered afterwards; it leaves the set only where
an accepted prompt commits it (`commitWakes`), where a proven §3.1 recovery does (`confirm`), or where the host cancels
that message (`session.inbox.cancelled`, so a withdrawn background result is never published), never at admission,
because an id deleted before Vibe accepted the prompt could never be delivered again. A pending id among the messages
the `compaction` hook is asked to summarize also stays in the set: the checkpoint carries its message as text, so no
later request is expected to name it, but the host may not apply that summary. From then on it no longer keeps an idle
child (§3.1). That mark is memory only, and a compaction answered by another provider's model never reaches this hook. A row written by an older plugin
has no such field and is read as an empty set, so an upgrade neither invents a wake nor drops a committed one. The
restore is not immediate, and cannot be: the row is read in `restore()`, which only `turn()` calls, while the `context`
hook that publishes the option runs before the request reaches `turn()`. A pending id the request's own message ids
carry is committed with the prompt on acceptance even when the hook could not publish it; the ids travel in that
request's option, never a per-session slot, so another request's hook cannot make this turn commit what it did not
carry, and where the host stamps the prompt's messages with ids, the id must also be among the ones the request still
renders. An id the request does not carry stays pending, and a later request that carries it publishes it as a wake.

### 3.10 TUI entrypoint

A toast is the only thing a TUI shows without a session, and OpenCode reaches one through a TUI plugin: `ui.toast.show`
takes `{ title?, message, variant: "info" | "success" | "warning" | "error", duration? }`
(`@opencode/plugin/dist/tui/context.d.ts`, `ToastOptions`). The package's `exports["./tui"]` names `src/tui.ts` and lands
there.

The id a server plugin declares is a name it shares with the host, and `opencode` is the host's own: the desktop app
refuses an id equal to `opencode` or nested under it (`packages/plugin/src/gui/host.ts`, `pluginIdAvailable`, v2.4.3), so
an id of `opencode.vibe-agent` was a GUI bundle that never ran — silently, because the plugin it belongs to is optional.
This plugin declares `opencode-vibe-agent`. The id is also the namespace of the plugin's own storage
(`plugin:<char codes of the id>:<key>`, `packages/core/src/plugin/host.ts`, `storage()`), which is why moving it orphans
what this plugin wrote under the old id: the catalogue cache described in §3.7 (`models`), and one row per OpenCode
session described in §3.1 (`session/<id>`) holding the delivered count, the in-flight marker with the wake ids it was
carrying, and the pending message ids. Nothing is migrated and nothing is deleted: the plugin cannot reach the other
namespace, because the domain prefixes its own onto every key it is handed. The cost is bounded and already a supported
path — a rediscovery for the cache, and §3.4's replay for a session whose mapping is gone. The one thing that is not
rebuilt is the wake bookkeeping in that row, so a notification a later request still carries is published again rather
than dropped as a repeat (§3.9).

The host finds that entry without any help in a user's configuration. Its loader resolves a plugin's parts by subpath —
`tui: entry(["tui"])` over `<package>/tui` (`@opencode/plugin/dist/host.js:39`) — and reports what it resolved as
`Plugin.Info.features` beside `source: { type: "package", target: "<package name>" }`
(`packages/core/src/plugin/module.ts`, v2.4.3). The TUI then loads exactly the plugins the server reports as
`state.status === "active"` with `features.tui === true` (`packages/tui/src/plugin/context.tsx:96-102`), resolving the
subpath again for itself (`resolvePlugin` → `Host.resolve(target).tui`). So the plugin entry that registers the provider
brings the toast, and nothing needs installing twice. One caveat is worth knowing when reading a report: an entry that
fails to resolve there is *skipped silently*, because a server-reported plugin is `optional: true`, so a packaging
mistake in `exports` leaves no trace at all.

`followNotices` is what makes a toast more than a second opinion: the entry calls the plugin's `pending` once at
setup and shows what it answers (§3.11), subscribes to `rpc.opencode-vibe-agent.notice` on the bus it already has
(`ctx.data.on`, whose type union carries `rpc.*`), and drops any payload that is not a whole notice before showing it.
`startupNotices` then reads what activation reads — the same settings file (§3.12), the same `resolveRuntime`, one
bounded `vibe-acp --version` spawn — and returns the notices it has: the settings file's ignored entries, an option it
cannot honour, and the resolution failure. A usable runtime and a clean file say nothing. Both readings go through one
`Notifier`, so the replay and the startup check cannot show one problem twice in two sentences, and the startup check
stays for the case the replay cannot cover: an unreachable server, or a build whose registration was refused.

The server part has no surface of its own, and the host's own `tui.toast.show` is not a door a plugin may use: it is an
ephemeral event of the host's own (`@opencode/schema/dist/tui-event.js`) that the *server* publishes internally, and
2.4.2 exposes no `tui` group in `@opencode/protocol/dist/groups` and no `showToast` in `@opencode/client/dist`. What a
server plugin does have is its own rpc (`ctx.rpc.register`, `RpcDomain` in `@opencode/plugin/dist/effect/rpc.d.ts`): a
definition of methods and events, published on the host's bus as `rpc.<id>.<name>` and callable from every client that
can reach the server. That is the channel, and the plugin registers exactly two things on it:

- `rpc.opencode-vibe-agent.notice`, one notice per event, emitted for every warning and error the activation accepts.
- `pending`, which answers the log — bounded, deduplicated by level and message — so a surface that started after
  activation is not blind to what came before it.

Both surfaces read those two and nothing else. The TUI is one; the desktop app is the other, and its entry is not a
module the app imports. `exports["./gui-experimental"]` names a Psychoscript plugin folder: `plugin.toml` in
`src/gui-experimental/`, beside the `init.js` window half the manifest hands over. `@opencode/plugin` resolves that
subpath and classifies a target whose basename is `plugin.toml` as `psychoscript` (`dist/host.js`, `Host.resolve`, 2.6.0),
then evaluates `init.js` once per window with the plugin API in scope under contract 1.21. It is hand-written JavaScript
with no build step, requiring nothing but that API, and it inlines the contract's ids and shapes instead of importing
them. OpenCode 2.4.2 and 2.5.x read only the CommonJS bundle form, so a desktop app on either loads no notices from this
package; the TUI takes its own path and is unaffected. A toast is `Toast.Show({ title, description, variant, duration })`,
where a `warning` takes the neutral `default` tone because `error` is for something that failed. The notification is
`Notifications.Notify({ id, title, body, variant })`, which the host shows while that window is not in front and
deduplicates by id across its windows; the id is a digest of the notice, so two windows replaying one log notify once
rather than twice. Nothing here reads a focus boolean, because 1.21 publishes none for a window: `Editor.Focused` is a
text field's, `Layout.RegionFocused` the side region's, and `App.VisibilityChanged` hide and minimize. What asking both
surfaces costs is a toast that stays up unseen in a window out of front, which is the case the notification covers.

The server that carries the stream is read from `ctx` at every use, never captured: `Server` reaches the server of the
session or draft the window shows, so a tab switched to another server's session reads a different one
(`AppServices.Server`). The stream follows that move and the log does not, so `Servers.Changed` is what announces it:
`Servers.Current()` answers the key, a key this window has already asked for is not asked again, and the ids it has
already shown survive the move, so the replay that covers the gap shows one problem once. An answer that is not a whole
log — a rejection, or the `404` a server whose half has not registered `pending` yet answers — costs the replay, not the
stream: the key is forgotten, and the next notice or change asks again.

One notice, one wording. The resolution failure is the case that forced the rule: activation raises it, and so does the
TUI when it cannot reach activation, and two sentences for one missing runtime read as two problems. `runtimePlaceholder`
is the sentence both raise, so the dedupe key — the level and the message — covers the overlap, and a notice whose
surfaced sentence is prose still carries its `runtime.placeholder` code in the log line (§3.11).

Where 0.2.0 went wrong, and what changed here: the entry read `binary` from the plugin options, but OpenCode hands a
server-reported TUI entry *no options at all* (`serverTuiPlugins()` in `context.tsx` builds its entries with
`{ entry, install: false, optional: true }` and no `options`). So the startup check looked for a runtime of its own —
`VIBE_ACP_PATH`, then `PATH` — and stayed silent whenever the unusable `binary` was the only thing wrong, which is
exactly what a manual check against OpenCode 2.4.3 with an unresolvable `binary` saw: the placeholder model and its
reply, and no toast. The entry now reads the plugin's own file, which the server reads too, so both parts judge one
runtime; and the toast is a notice, so the same sentence reaches the log whether or not a surface exists. The GUI entry
0.3.x never shipped is the other half of that lesson: a surface is a second entrypoint, and one the host refuses by id
is a surface that does not exist.

### 3.11 Diagnostics

Every warning and error this plugin raises goes through one sender, `Notifier` (`src/notify.ts`), and is read three
times: a line in this plugin's own log file and on stderr, which is what a support report starts from and the only
reading that survives a TUI that was not running; a toast or a system notification on whichever surface is watching
(§3.10); and the sink, which is how the server part keeps its own log and publishes each notice as it accepts it. The line
is `[vibe-agent] <message>`, and `Notifier` is the only place that composes the marker — the helpers that word a failure
(`discovery.failed`, `catalog.empty`, `catalog.failed`, `hostTools.disabled`) return the message alone, so a line cannot
be logged without it. A notice whose surfaced sentence is prose carries its code separately (`runtime.placeholder`), so
the toast says what a user has to do and the log still says what to grep for.

`info` is the line and the sink: nothing is wrong, so nothing interrupts a session. A repeat of the same level and
message is dropped, and the level is part of the notice's identity, because the same sentence promoted from a warning to
an error is a new notice. What answers "already seen" is one key set of notice ids, bounded at 256 entries, oldest first
(`src/notices.ts`), because an activation lives as long as OpenCode's process does and a turn that re-renders would
otherwise grow it for days; a key is only forgotten once the plugin has said more than a session could be told. A
command's answer is not a repeat of anything: it belongs to the run that asked for it, so it is raised with an id of its
own — its digest, the instant it was raised and a count — and reports every time (§3.7). The instant is what keeps it
news after a reload: the count belongs to the activation, while the TUI's and the desktop app's shown-set does not. The notifier never throws: a surface that went away mid-notice, or an emit whose
registration was torn down, costs the line nothing (§2.4).

The surfaced set is the two levels, at the durations OpenCode's own toasts use: an `error` for 20 s, a `warning` for 8 s.
What is surfaced is everything the plugin raises — the settings file's ignored entries (§3.12), an option it cannot
honour, a runtime that is missing or too old, a discovery that failed or found nothing, a catalogue that could not be
written, the containment opt-in (§3.5), a bridge or skill that could not be registered (§4.6), a credential refusal
a session raises (§5), and the answer to a catalogue refresh a user asked for (§3.7) — a result, raised at the warning
level because `info` is the line and the sink and a command's answer has to reach the user who ran it. That answer is the
one notice that is only surfaced: it carries no line, because the failure it reports was written when it happened (§3.7). A surface that
cannot be reached — an older host, a registration the rpc domain refused — costs
the toast and not the line, and says so once as `notices.unavailable`.

Where the lines land is this plugin's own business, because the host does not record them: OpenCode spawns the server
with stderr ignored or with an 8 KB in-memory ring, so `grep '[vibe-agent]' opencode.log` finds nothing and a line that
only went to stderr never reaches the report it was written for. `Notifier` therefore writes each line twice — stderr
unchanged, and `opencode-vibe-agent.log` in the host's log directory, `<XDG_DATA_HOME|~/.local/share>/opencode/log` on
every platform (`src/log.ts`). The directory is the host's own, resolved the way the host resolves it: XDG on every
platform (`packages/util/src/global.ts`, `@opencode/util/dist/global-roots.js`), which is the rule §3.12 records for the
config directory, and `packages/util/src/observability/logging.ts` is where the files the host rotates are built. A
Windows user therefore gets `%USERPROFILE%\.local\share\opencode\log`, and the plugin's file sits beside the host's own.
Every file line carries the instant and the pid that wrote it — `<ISO instant> [<pid>] [vibe-agent] <line>` — because two
OpenCode processes append to one file and a report has to say which process a line came from. One notice is one line
there: a notice that carries a child's stderr tail keeps the newlines `sanitize` leaves in it on stderr, and they are
escaped on the way into the file, because the file is what a report greps line by line. Both entrypoints write it — the
server part as it raises a notice, and the TUI entrypoint for what only it can raise (a runtime it could not resolve
while no server answered), while what the server already reported reaches the TUI as `show`, which writes nothing.

The file is bounded, and there is one of them rather than one per process: past 1 MiB it is renamed over
`opencode-vibe-agent.log.1` and started again, so a rotation that works leaves neither file holding more than the cap and
the line that made it exceed, and the backup the rotation replaces is the one copy it discards. The bound does not
depend on the rotation working, which is what a peer holding the file open on Windows takes away for as long as it holds
it: a line that finds the live file at 2 MiB with its rotation refused is not written to the file. The live file
therefore never holds more than 2 MiB and the one line that carried it over, the backup can be no larger than the live
file a rotation renamed — the same ceiling, because only a live file becomes a backup — so the pair is bounded at 4 MiB
and two lines in the worst case, and at 2 MiB and two lines while rotations keep up. One `log.rotation_blocked` line on
stderr, per process, says which file stopped and at what size.

Rotation is checked before each append and tolerates the two races concurrent appends produce: a peer that rotated first
(`ENOENT`, which leaves nothing to free), and a peer that holds the file open on Windows (`EBUSY`, `EPERM`). A refused
rotation past the ceiling is the one case in which a line does not reach the file, and nothing is remembered about that
decision: the next line measures the file again, so the appends return as soon as a rotation works or a peer's rotation
has taken the oversized file away, with no state to clear and no second note. A write that cannot be made for any other
reason disables the file for the rest of the process, after one `log.disabled` line on stderr — never a throw into the
plugin (§2.4). The log directory is made once per process rather than once per line, and made again only by a write that
finds it gone, which is also the one write that is retried: a host that cleans its logs out from under a running plugin
costs neither a line nor a note. stderr is written first, so the file is an addition: losing it costs the copy a report
is read from, not the notice.

`VIBE_AGENT_DEBUG=1` adds one line per lifecycle event (ids, reasons and outcomes, never prompt, file or credential
content) through the same writer, with two bounds. Each payload is `sanitize(JSON.stringify(data), 400)`, so a note that
was handed a whole tool result cannot write it through, and one activation writes at most 200 notes before counting the
rest and reporting them once as `debug.suppressed <n>` at dispose — a session that re-renders must not fill the file with
the same event. The cap belongs to the activation, so a reload starts a fresh count, and the count is written even when
the teardown before it throws. `--print-logs` on the server still shows the live stream, which is the one reading the file
does not replace.

### 3.12 Plugin configuration file

The plugin owns one file, `vibe-agent.json`, in OpenCode's global config directory: `$OPENCODE_CONFIG_DIR` when it is
set, otherwise `<XDG_CONFIG_HOME|~/.config>/opencode` — again XDG on every platform, so a Windows user gets
`%USERPROFILE%\.config\opencode`, not `%APPDATA%` (`@opencode/util/dist/global-roots.js`; the environment override is
`process.env.OPENCODE_CONFIG_DIR ?? Path.config`, `packages/util/src/global.ts:79`, so an empty value is a directory and
not an absent one). A file that is not there is the defaults and says nothing; every user without one is the ordinary
case. A file that is there and cannot be read is one warning that says so — "could not be read", never "partly
ignored", because not one entry was judged — since a permission problem must not read as "no settings".

Some settings are read from this file alone: `containment` (§3.5), which relaxes how a Windows child is owned, and
`allowPayg` (§5), the billing switch. A cloned project's `opencode.json` can carry plugin options, so a value that gives
up kill-on-close, or one that spends money, must not be reachable from a repository. `thinking` and `thinkingByModel`
(§3.2) are here for a smaller reason: the level a project picked would silently overrule the user's own in every session
opened inside it, and the level is a preference about how an answer is produced rather than about the project. `env` is
here because a variable can point Vibe at another home, configuration or endpoint. All five earn the same refusal from the plugin options, with one warning naming the file to use. Every other option still works
from either place, and the file wins — it is also what the TUI entrypoint reads, which is what keeps the two parts
judging one runtime (§3.10).

`idleTimeout` is in that second group: minutes a session may have nothing to do before its child is retired (§3.1),
`0` or `false` for never, and five when it is written nowhere. It is a memory setting, not one that gives up containment
or spends money, so a project that sets it in its own `opencode.json` is choosing how long its sessions keep a process,
and nothing else.

`env` sets variables on every `vibe-acp` this activation starts, over the environment the host was started with: a
desktop app or a long-lived background service may not carry the one the user's shell has. The order is the host's
environment, then `env`, then the variables `"opencode"` mode sets (§4.6), so `env` cannot give Vibe its own tools back
in that mode, and `MISTRAL_API_KEY` is dropped after all three (§3.1). On Windows a configured name replaces the host's
whatever its case, and the mode's own variables do so on every platform, because Vibe reads `VIBE_*` names without case.
Finding `vibe-acp` itself (§3.1) reads the host's environment and not `env`; the bridge's `node` (§4.6) is looked up on
the merged one.

`toolMode` is in that second group as well, and it is settled before `hostTools` is judged: it decides which set of
tools every session of the instance runs (§4.6), so whether a name Vibe already has can be bridged depends on it. A
value that is neither `"opencode"` nor `"vibe"` earns its own warning from either place and is ignored, so the default
applies rather than a guessed mode.

The schema is closed and the values are decoded, not probed: `binary` and `bridgeBinary` are non-empty strings, `args` an
array of non-empty strings, `prestart` a boolean, `containment` `"job"` or `"taskkill"`, `hostTools` `null` or an array
of host tool names (the same `decideHostTools` activation runs decides it, so a tool Vibe already has is refused here
too in `"vibe"` mode, as a warning and an ignored key rather than a throw), `toolMode` `"opencode"` or `"vibe"`, `allowPayg` a boolean, `idleTimeout` a non-negative number of
minutes or `false`, where `0` and `false` are the off
switch (§3.1), `thinking` a non-empty level name or `null`, and `thinkingByModel` an object of model ids to a level name
or `null` (§3.2), refused whole when any entry in it does not fit so that a map half applied never sets a level nobody
asked for. `env` is an object of variable names to strings and is refused whole for the same reason. A key this build does not know, or a value that does not fit its key, is *ignored* and reported in one
warning that names the file and lists every entry it left out; the rest of the file still applies, and nothing throws.
The same value in the plugin options is decoded the same way and earns the same kind of warning when it does not fit.

## 4. Permissions

### 4.1 Ownership
Vibe owns tool execution and decides which operations need approval. Each `session/request_permission` is correlated
with its `tool_call` by session and `toolCallId` and relayed to OpenCode's `ctx.permission.assert` with the effective
OpenCode agent and session. A sub-agent call is not streamed to the client, so its request carries the invocation
(`rawInput` and `_meta.tool_name`) itself; the session check still applies, and the request is mapped from that
invocation rather than refused for a missing announcement. OpenCode evaluates its policy and saved approvals and shows its own prompt on `ask`. The
plugin answers Vibe `allow_once` on allow, the reject option on deny or user decline, cancelled on abort. It never
answers a session or permanent grant, so an approval never rewrites Vibe's own configuration; the resources an
approval may save are carried as `save` so OpenCode's own "Allow always" persists a project rule instead.

### 4.2 Relay
The action is OpenCode's native name where a verified mapping exists, taken from the runtime-announced tool name:
`write_file`, `edit` → `edit`; `bash`, `process.start` → `shell`; `grep` → `grep`; `web_fetch` → `webfetch`;
`web_search` → `websearch`; `read_file` → `read`; a Vibe `outside_directory` scope → `external_directory` first. Any
other tool → `vibe` with the tool name as the resource. Resources are the invocation values (path, command, URL, query)
from the tool call, never Vibe's wider session patterns, slash-normalised relative to the session directory where
inside it. A known action whose resource is missing is refused, never downgraded. `save` is the same check's resources,
so "always" grants exactly what the prompt shows: a resource a rule wildcard could widen (`*`, `?`) saves nothing — the
host takes the same position for an unanalyzed shell command — while an `external_directory` glob is already the
declared pattern and is saved as that glob.

### 4.3 What OpenCode does and does not decide
This section is `"vibe"` mode's answer (§4.6). There OpenCode decides whole-action rules and the stated resources for
relayed requests. It does not reproduce its native
tool checks for Vibe (shell command parsing and path extraction, web redirect checks), and it never sees operations
Vibe performs without asking: in-workdir reads and search, allowlisted shell commands (even in `ask` mode), skills,
todo, process output/list/stop, scratchpad reads, anything the user's Vibe config, skills or MCP servers allow, and
everything the selected mode auto-approves (`accept-edits`: in-workdir edits; `smart-approve`: asks a Vibe utility
model first; `auto-approve`: everything). The README states the gap at setup, and USAGE.md lists it.

In `"opencode"` mode the question does not arise for a tool: every call is one OpenCode executes through its own tool,
under its own permission assertion and dock (§4.6), so its rules decide. What Vibe still runs is what that mode leaves
it — the runtime tools of §4.6, whose programs call back into the bridge and so through those same rules — and a native
call a layer above the mode let through, which ends the turn instead of passing silently.

### 4.4 Approval mode
A per-model option (`mode`: `ask`, `accept-edits`, `smart-approve`, `auto-approve`) settable per OMO agent through
OpenCode model options. Default `ask`. `smart-approve`'s utility model can use another provider and credential route,
outside §5's check; documented.

### 4.5 Roles
Vibe-backed agents are coding and research agents. There are no enforced read-only Vibe roles. A research role may use
Vibe in `ask` mode with OpenCode `edit` and `shell` deny rules; that refuses the edits and commands Vibe asks about,
but it is not a read-only guarantee (§4.3) and is labelled so in the README.

### 4.6 Host-tool bridge (on by default)

The `hostTools` plugin option defaults to automatic: each Vibe session advertises the tools the host passed that
request in `LanguageModelV3CallOptions.tools`, in the host's order. In `"vibe"` mode that set also drops the closed
`NATIVE_TOOL_NAMES` list — `bash`, `shell`, `read`, `write`, `edit`, `patch`, `multiedit`, `apply_patch`, `grep`,
`webfetch`, `websearch`, `task` — because there a bridged duplicate would give the model two ways to do one thing;
`"opencode"` mode drops nothing, because its child environment switches Vibe's own tools off and the host's version is
then the only one. `glob` is in neither set: Vibe has no equivalent, so it is bridged in either mode, and the same
holds for `list` when a host offers a tool by that name — OpenCode 2.5.1 does not, so the c6 live run advertised
`glob, question, skill, subagent, execute` with no `list` in it.
`subagent` is an ordinary member of that
list: OpenCode executes it, and its background child's result arrives as a wake (§3.9). An explicit array is an
allowlist by name, and `[]` or `null` is the off switch: no bridge process, no MCP server declared in a session, no
host-tool hooks. The AGENTS.md de-duplication (§3.2), the 3.2.2 runtime floor and the `thought_level` lookup hold
either way, so the switch turns off the bridge, not the rest of 0.2.0. In `"vibe"` mode naming a native duplicate is
refused: one warning names the keys and `hostTools` is ignored, so the bridge runs automatic (§3.12), while `"opencode"`
mode bridges that name like any other. A
name the host does not pass is silently inert, which is the one footgun this
replaces the old closed-set error with: the set is no longer enumerable at activation, so a typo narrows rather than
throws. A call for a tool the session does not advertise is refused with an `isError` result and a diagnostic, so a
stale `tools/list` fails closed. Two descriptors are skipped rather than failing the session, each noted once per
session as `tools.skipped` with its reason: a name outside MCP's `^[A-Za-z0-9_-]{1,64}$`, and an `inputSchema` that is
not an object schema. In `"vibe"` mode `todowrite` and `skill` are advertised with one leading sentence of their
description pointing the model at the host's version, because those render in OpenCode's interface and read OpenCode's
skill folders; both stay bridged in either mode, although Vibe has a tool by each name. `question` is bridged the same
way, with the same steer in `"vibe"` mode, except on a
session whose child advertised `elicitation.form`: there Vibe's own `ask_user_question` already renders in that same
dock, so the bridged copy would be a second path for one answer, and it is dropped in automatic mode only — an explicit
`hostTools` list is the operator's decision and is left as written (§4.7). `"opencode"` mode has no native ask to prefer,
so `question` is always the bridged one there. `subagent` is advertised with one saying its child
runs in the background and its result arrives as a new message only after the turn ends, so the model must not wait or
poll for it — the ban names Vibe's own wait tool in `"vibe"` mode, and in `"opencode"` mode no wait tool is left to name
— but finish its remaining steps and end the turn. That steer also states
what the call takes, because the host's own schema sends the model looking for a `models` tool this request cannot
carry: `model` is `provider/model` or `provider/model#variant`, passed as given or omitted; `agent` must be a subagent,
and a primary agent is refused with `Agent <name> cannot run as a subagent` (`tool/plugin/subagent.ts:130`); and a model
the user names is passed as written and called at once, with `tools.opencode.models` inside `execute` only as the retry
that refusal earns. That last route is the only way in: OpenCode publishes `models` as a CodeMode tool (`options: {
namespace: "opencode", codemode: true }`, `tool/plugin/opencode.ts:234-238`), so it never travels as a tool of its own,
and a guessed id earns the host's own `Model "<provider>/<id>" is not available.` (`tool/plugin/subagent.ts:88`).
`"opencode"` mode names that call as `tools.mcp_opencode_host.execute(...)` inside a `run_typescript` program, the only
`execute` the session has.
Every session's first prompt with a system message opens its `<opencode-system>` block with the plugin's own note,
bridge on or off, and a `"opencode"`-mode request carrying none still seeds a block holding the note alone; `"vibe"`
mode seeds no block for that request. The note opens with where the model runs: Mistral Vibe inside OpenCode, where
the user reads the replies and answers the approval asks, and where titles, compaction and slash commands are
OpenCode's. Vibe's terminal shortcuts do not apply
and its four commands reach it only as the user's `/vibe-<name>` commands (`VIBE_COMMANDS`), so the note never tells
the model to run one. Live, a session that had never been told answered "/usage isn't a command this session
supports". The note is the plugin's paragraph ahead of whatever OpenCode forwarded, never a user block, so the lineage
keys are the same with or without it and a later turn is not re-seeded; a system message that was empty, or that
stripped to nothing because Vibe already holds every file it named, still renders its block with the note as the body,
where 0.1.1 rendered the empty one with an empty body. It costs under a hundred words once per Vibe session, about
half that with no bridge, against the system prompt the seed already carries. A later prompt carries that block again
when it changed or a compaction may have emptied Vibe's context, and says in one sentence that it replaces the earlier
one (§3.2, §3.3); a note-only block (a system-less `"opencode"` seed, or any seed whose system message rendered
nothing) is tracked the same way, except that it never replaces a block carrying OpenCode's instructions.
With the bridge on, the note then says that the tools and skills the block names are OpenCode's, reached through these
`mcp_opencode_host` tools, and names the bundled skill when this activation registered it: the block is where the
model first reads a skill id, so a note that arrives only in a tool description arrives after the model has already
decided the skill does not exist. What the note can say follows the mode (`bridgeNote`). `"vibe"` mode's note names the
bridge by its prefix and says to read a bridged tool's description before its first call, since a tool Vibe also has
natively says there when to prefer it. `"opencode"` mode's note names every bridged tool the request carried as
`tools.mcp_opencode_host.<tool>` — or says that request carried none — names the five builtins a call to which is
denied, and says what the model's own list cannot tell it: a call named `mcp_opencode_host.<tool>` is refused as an
unsupported top-level tool, so the call is made inside `run_typescript`, and the note carries one literal example of
that envelope: the bridged `read` where the request carried it, and the generic
`tools.mcp_opencode_host.<tool>({ ... })` otherwise, since a named call on a tool the session lacks is one the model
cannot make. It says a program has 60 s, so a shell or subagent call that may run long gets a program of its own. It
writes the Vibe builtin beside the bridged tool that replaces it, so a model that would reach for `bash`, `git_bash`
or `read_file` reads the name it can call instead. Live, a note that named only the bridged tools was read as a
description of a list the model did not have: the
first call went to a Vibe builtin and came back `tool_denied`. A note that named them as top-level calls did worse: every
call was refused by Vibe's own dispatcher with `unsupported top-level tool "mcp_opencode_host.<tool>"` (`error.code:
"invalid_tool_call"`), in every fresh session on 3.2.3 and 3.2.4 (the 0.5.1 live runs, 2026-12-17), and the calls that
ran were `run_typescript` programs awaiting the tool on `tools`. `search_tool_functions` does list them — a query that
names the server returns every bridged tool of that session, twelve in that run
— while a generic query like `read file` puts Vibe's own denied `file_system.read_file` first and interleaves the rest
(`mcp_opencode_host.read`, `file_system.edit`, `file_system.bash`, `mcp_opencode_host.edit`), which is why the note spends
no step on a lookup: the names are already in it. The five builtins are what Vibe 3.2.x still lists to the model whatever
the six `OPENCODE_TOOL_ENV` levers say (Q1, Q8,
[mistral-vibe#1552](https://github.com/mistralai/mistral-vibe/issues/1552)), and the levers deny them per call; a
release that renames or adds a builtin needs that list updated. It adds the one thing a model cannot guess: a background
result arrives as a message, never inside the turn. The forwarded system block's `<available_skills>`
catalogue, and any `skill` tool wording in it, names the bridged loader rather than the host's `skill` tool, which that
child does not have, and gives the call form for it — awaiting `tools.mcp_opencode_host.skill({ id })` in
`run_typescript`, with the `<id>` the catalogue's entries carry — as the note does; the seed and every re-send of
the block name it the same way (§3.2). The rewrite matches OpenCode
2.5.1's exact `skill tool` wording, so a host that rewords it leaves those sentences naming a tool the child does not
have. A model that calls Vibe's own `skill` makes a call Vibe refuses before it runs, and that refusal leaves one failed
part. The detail stays in the
advertised descriptions,
which for a steered tool say when
to prefer it to Vibe's own and what its call takes, so a new steer does not edit the note.

**One mode per instance.** Every session of an activation runs the set `toolMode` selected (§3.12): `"opencode"`, the
default, or `"vibe"`. The mode is a fact about the child, not about a turn — its environment is fixed at spawn — so one
child serves one mode, and the spare and a discovery child carry the same environment as a session's. `"vibe"` mode
gets the user's environment untouched: their own `VIBE_*` levers are theirs, and this plugin overrides none of them
there.

`"opencode"` mode sets six levers on the child and nothing else: `VIBE_ENABLED_TOOLS=["opencode_host_*"]`,
`VIBE_DISABLED_TOOLS` with the eighteen catalogue names of Vibe's own tools, `VIBE_ENABLE_SUBAGENTS=false`,
`VIBE_ENABLE_BACKGROUND_PROCESSES=false`, `VIBE_ENABLE_CONNECTORS=false` and `VIBE_DISABLED_SKILLS=["*"]`
(`OPENCODE_TOOL_ENV`, `docs/spikes/0.5.0-native-mode.md` Q1/Q2). The allowlist is what excludes the tools of the
user's own MCP servers, and both lists are needed: an agent profile replaces `enabled_tools` wholesale while
`disabled_tools` is concatenated, so the denylist is the one that still holds under a profile. Those servers still
start and connect, and a failure they report stays in Vibe's output: the c1 live run printed "MCP server 'shadcn'
failed to connect" inside `"opencode"` mode. `VIBE_ENABLE_MCP` is deliberately never set
to `false`: it marks every resolved MCP server disabled, this bridge included, and in this mode the bridge is the only
route a tool has into the turn. What the mode cannot do is remove Vibe's tools from the session — they stay registered
and are denied per call (Q1, Q8) — so every tool a turn runs is a bridged one or one of the two meta tools, and a
native call is a violation this section states below.

Without a bridge that mode has no tools at all, so `Sessions.run` refuses the turn before a child is spawned
(`bridgeRefusal`): the sentence names the cause — `the "hostTools" option turns the bridge off`, or no JavaScript
runtime found to run the script — and the way back, `"toolMode": "vibe"`. A bridge that never says hello after
`session/new` is the third cause, and its check is bounded at `BRIDGE_HELLO_GRACE_MS` (10 000 ms) and paid once per
session: Vibe can answer `session/new` before its background MCP discovery has spawned the bridge, so the hello is
not ordered against that answer and the check cannot sit in `open`. A hello that arrives after the grace still
clears the refusal for the next turn; with `VIBE_AGENT_DEBUG=1` it is noted once as `bridge.hello-late` with how
late it arrived. A session whose bridge never says hello has no `mcp_opencode_host.*` tool to call, and its later
turns are refused until the child is replaced (§3.11 says the refusal once).

With the bridge on, each session's `session/new`/`session/load` declares one private stdio MCP server
(`opencode-host`): a small bridge script spawned *by Vibe* that parks each call over a per-generation pipe to the
plugin, which holds the park bound to the served session, execution and generation. The endpoint is a named pipe on
Windows; elsewhere it is a unix socket under the platform's temp directory when the whole path fits `sun_path` (103
bytes, macOS's limit), and otherwise under `/tmp` inside a directory created 0700 and removed with it — a path the
kernel truncates would leave a bridge nothing can connect to. A clean stop removes the endpoint; a crash leaves it, and
because the name is random per generation nothing would ever reach that file again, so a bridge sweeps the directory it is
about to bind in before it binds there (`sweepStaleEndpoints`, `src/acp/bridge.ts`). Staleness is a connection attempt and
not an age: two OpenCode processes run at once and a generation that has been up for hours has a socket file exactly as
old as a dead one, so an entry is a candidate by shape — `vibe-agent-bridge-<hex>.sock`, or the `vibe-agent-<hex>`
directory the short-path form uses — by an age past 30 minutes and by owner, and is removed only when nothing answers on
it. A probe that times out is treated as alive and the next activation asks again; at most 200 are probed per activation,
together, and a probe or removal that fails costs the sweep and never the activation.

That name is random for each generation and carries no secret, because a pipe name is listable; the name is in the
bridge's argv, so a descriptor cached from an older generation never attaches a stale process. The descriptor is also
cache-unique within one generation: Vibe keys the tools it discovered for an MCP server on the server's command and
argv (environment names, never their values), and a cache hit answers without spawning the stdio server, which leaves
the plugin waiting for a `hello` that cannot arrive after a `session/load` or idle reopen. Every declared descriptor
therefore carries a fresh public nonce in argv beside the socket and session arguments; `bridge.mjs` ignores it, and
the token remains only in the environment. A listener that cannot bind is not a failed activation: it is a
`hostTools.disabled` line naming the endpoint and the platform's error, the bridge is closed, no session declares the
server, and the provider keeps serving ordinary requests (§2.4). What one session actually received is written once per
Vibe session as an `info` notice — `tools.bridged <sessionID> <names>`, `(none)` when it advertises nothing — because
the set is the host's per request and a subagent's request can carry fewer tools than the root's, so a report of what
was bridged cannot be assembled from the configuration. The token that authenticates a connection is
HMAC-SHA256 of the session id under a per-generation secret, and it travels only in the environment of that session's
MCP server entry — never in argv, which a process listing shows. A `hello` that names another session is refused and
the connection is closed before it is bound, so one session's bridge speaks for that session alone.
Vibe announces the tools under the prefix it derives from the server name — `mcp_`, then that name with every
character outside `[A-Za-z0-9_]` replaced by `_`, so `mcp_opencode_host.<tool>` for `opencode-host`; the relay admits
exactly that group by answering the ask `allow_once` with zero policy reads — admission is not authorization, the
native tool's own assert on the decoded input is the single authority — and refuses anything else. The parked call is
injected into the running turn as a tool-call part without `providerExecuted` and resolved by an in-turn continuation
that never re-enters the serialised queue and sends no new prompt for the result itself (a steer the same request also
carries is sent once the running turn has settled); denials
and refusals cross the MCP boundary as `isError:true` results, never JSON-RPC errors, because a JSON-RPC error becomes
`mcp_transport_failed` and the text is dropped.

A request is that continuation when its **last `role: "tool"` message**, wherever it sits in the prompt, carries the park's
injected id — the host does not promise that the result is the request's last message, because a steer promoted into the
running turn is recorded as a user message after the just-written tool result — and the native result is read from that same
message. The host keeps the injected call and its native result in session history and replays them in every later request,
so a tool result in any earlier tool message is history, never a continuation, and a follow-up message is a new prompt
that reaches Vibe normally. A continuation that also carries a user message the session has not delivered yet (the steer)
resolves the park and then sends that message to Vibe within the same request, once the running turn has settled.
When several host calls share a turn, their continuations all await its end. Only the continuation that still owns
the stream delivers pending messages, including dynamically loaded instructions replayed across calls. A request
whose last message answers a host call that is no longer parked is a late result:
it is discarded with an `abandoned` finish and never replayed. A park leaves the registry the moment its continuation
resolves it or it is abandoned, so the registry holds only live parks — waiting or injected — and never grows without
bound. One park may be outstanding per turn: a second bridged call while one is still waiting or parked is refused with
an `isError` result, because a second host-call would be emitted after the first finish, a stream shape the host is not
promised to consume; once the first park resolves, a later call in the same turn is parked and served normally.

The provider stream that carried the injection ends at the park: the request's stream is closed at the injected
`finish` whose reason is `tool-calls`, and the turn keeps running detached inside `session/prompt` instead of holding
that stream open. A park first waits for every native call the step has already announced but not settled: a
provider-executed call whose result never reached the stream that announced it is a step the host refuses, and that
result would arrive in a later step for a call that step never saw. The wait ends the moment the last such call reaches
its terminal update, and an interrupt during it abandons the park without a host call. Holding the stream open beyond
that wait deadlocks, because the host ends the step only when the stream closes, the stream waits on the ACP turn, the
turn waits on the MCP call, and that call waits on a continuation the closed step has not been asked for yet. Events
the detached turn emits between the hand-off and the continuation are dropped; the continuation request's stream
becomes the sink. What the turn had already used travels with the parked `finish`, and the turn's real finish on the
continuation carries only what ran after the park (§3.6), so each request's stream is well formed on its own. With no
continuation the park is bounded by the abandonment paths below, never by another timer.

In `"vibe"` mode a policy `ask` cannot approve a bridged tool. The ask is raised while the host executes the call a
park injected, on
the step whose stream the plugin closed at the park, and the parked `tools/call` carries Vibe's fixed 60 s bound as
its only clock — no prompt tells a person that clock is running, and the ask has no answer path that resumes a step
that has ended. So an `ask` rule on a bridged tool is not a usable way to allow it: `allow` in policy is. The
`permission.asked` event is tied to the park by the tool call it belongs to (`source.id`, which is the call the
plugin injected), and that one request is rejected as published — `permission.reply` on the event's own `id`, since
`permission.allows` is not forwarded to plugins — and the park fails with an `isError` diagnostic naming the tool and
telling the operator to allow it in OpenCode policy (e.g.
`{permissions:[{action:"subagent",resource:"general",effect:"allow"}]}`) or run it from OpenCode directly. That is a
refusal with an explanation, never a silent deny, and it never touches another call's ask, a tool that is not
bridged, or a session this registry does not serve. An ask that names no call at all is left alone too: it is not
evidence that the parked call is the one being asked about. There is no parked-call deadline in this mode: Vibe's own
fixed 60 s MCP bound is the only clock. Abandonment (transport close,
cancel, step abort, turn end, dispose) fails the park closed with an `isError` result and discards any late native
result — a tool that may have executed is never replayed. The child's later result arrives as a wake (§3.9).

**`"opencode"` mode leaves every ask to OpenCode, and answers a slow call instead of losing the turn.** In that mode
`permissionAsked` writes nothing but which pending request belongs to which parked call, and the user's answer settles
it: `permission.replied` with `reject` is what marks the call declined, so the plugin never parses the message OpenCode
words it with. A park that has no result `BACKGROUND_AFTER_MS` (45 000 ms) after the call arrived is answered to Vibe as
still running in OpenCode, and its real result arrives later as a wake. The number is measured, not chosen: Vibe abandons
a bridged MCP call 60.08 s after it starts and fails it with `client interrupt`, the turn ending `cancelled`, while
injection takes up to ~1.9 s — 45 s leaves a 15 s margin, and a 55 s wait leaves ~3 s and is too close
(`docs/spikes/0.5.0-native-mode.md` Q5). That margin covers one call. The program the call is awaited in has a budget
of its own — `elapsed_budget_ms=60_000` (`harness/runtime/session/programs.py:5`), handed on as `max_elapsed_ms`
(`harness/runtime/session/configuration.py:26`) — counted from the program's start and paused while an approval or hook
waits: when it runs out, sleeps end early and the program stops before its next tool call, and `run_typescript`
returns `ProgramBudgetExceeded` — Core ends the program rather than throwing, so no `catch` in it sees the stop
(`harness/core/_native.pyd`). A call already running is not cut by it: a call made from a program is given the full
budget again, counted from that call's start (`harness/runtime/capabilities/execution.py:133`), so the 45 s answer
still reaches it, and the budget ends the program at its next call. The note therefore sends a shell or subagent call
that may run long into a program of its own. The park is one state machine (`Park.state`):

- `waiting` — the host call has not been emitted yet, because a native call this step announced has no terminal update,
  or because the turn is detached and no request has attached to it.
- `injected` — the stream ended at the call, OpenCode is running it, and the continuation that carries its native
  result resolves the park.
- `background` — the 45 s answer has gone out. The turn stays detached, its later output waits in the next request's
  backlog, and exactly one wake carries the call's outcome.
- `failed` — a decline, an abandonment, or a call that never started. The MCP result is an `isError` and the park leaves
  the registry.

The park's `finish` was `tool-calls` when it was injected, and the 45 s answer is the MCP result that resolves the
`tools/call` Vibe is waiting on: Vibe reads the text, and the model is told to end its turn rather than wait. The real
result is posted through `ctx.session.synthetic` (§3.9) as
`<background-result kind="tool" id="NONCE-host-N" state="completed|error|rejected|cancelled" tool="…">`. The id is
nine random lowercase base-36 characters per call, then `-host-<seq>`, so OpenCode's Mistral-family normalisation
(strip to alphanumerics, first nine, pad with `0`) keeps every call distinct across calls and reloads. Late results
can still carry the older `host-N` format. A chat whose history already contains duplicate host-call IDs is not
repaired; start a new session. When a request arrives with no result to give the detached turn, `discardLate` flushes
that turn's backlog and answers it with a stop; the turn stays detached, so its later output rides the request the
wake starts (§3.9). A host that offers no
such surface, or refuses the post, costs one `error` notice, because that outcome has no other route back to Vibe. A
second bridged call while one is `background` is refused with an `isError` naming the call that holds the step: OpenCode
runs one step at a time, and a second park would end a stream the host has already closed. A declined call is answered
`rejected by the user` — an MCP result, not a JSON-RPC error — and its turn continues: a backgrounded one gets that text
as its wake, and an injected one gets a carrier notice through the same synthetic surface, because OpenCode's declined
step sends no continuation. A call the user stops is posted with `resume: false`, so the host holds the `cancelled`
result for the next prompt instead of waking the session. A session that stops, and a plugin that disposes, lose a
`background` park — its result would need a request this object no longer answers — and one `warning` names the call and
what the session also loses with it (`park.lost`).

**A native Vibe call in `"opencode"` mode is judged at its terminal update, and one that ran ends the turn.** Vibe
announces such a call with `_meta.tool_name` and no `request_permission` (Q8), at `status: "in_progress"`, so a first
sighting cannot tell a call on its way to a refusal from one that will run; the verdict is taken where the outcome is. A
`failed` update carrying one of the three codes Vibe calls a refused call — `tool_denied`, and the runtime's own
`invalid_tool_call` and `tool_arguments_contract_mismatch` (`_session_api_projection.py:129`, "a call the Runtime
refused before running it") — is a model mistake, answered by one failed part (`strayRefused`) saying Vibe tried its own
tool and that the model was told to use OpenCode's, and the turn continues. Both refusals matter: a denylisted name can
still be attempted, and the skill the c3 live run asked for failed the runtime's argument check before the approval gate
that would have denied it, so reading only `tool_denied` took a call that never ran for one that had. A call that
completed means a layer above the environment let it through — an agent profile's `enabled_tools`, or an enforced
organisation/admin config — and any other `failed` code is treated the same way, as a call that ran: neither is a
refusal the runtime judged, so the turn cannot continue: the part says what ran, `strayRan` reaches the session as its
error and a surface as a toast, and the turn is fenced. An ask that arrives before that terminal update is answered
rejected inside the plugin, without a
`ctx.permission.assert` and without reaching the user, and the turn stops the same way with `strayAsked`. The runtime tools are exempt by name: `OPENCODE_META_TOOLS` holds `search_tool_functions` and
`run_typescript`, because they have no OpenCode equivalent, so denying them would guard nothing; a bridged tool is
reached from inside `run_typescript`, on `tools`, and not by a top-level call, which 3.2.3 and 3.2.4 refused in every
fresh session of the 0.5.1 live runs (2026-12-17). The 0.5.0 spike's `q5-program` is not the counter-example it once
read as: its prompt asked for `run_typescript`, and ACP announced only the call nested inside that program, under the
inner tool's name (Q3). `self.sleep` and `self.wait` exist only inside such a program, and
Vibe never announces one as a call of its own. They render as Vibe's own calls, and a program's budget is Vibe's
`max_elapsed_ms=60_000` ([mistral-vibe#1692](https://github.com/mistralai/mistral-vibe/issues/1692)). Nothing detects a
native name before the call: `session/new` reports no tool list (Q9), so §6 records what that costs.

The bridge also ships its own map. `skills/vibe-agent-host-tools/SKILL.md` is registered on OpenCode's skill domain
with `ctx.skill.transform` when the plugin activates and disposed with it, so `skill` serves it beside the user's own
skills, the host lists it in the skill guidance it renders (`skill/instructions.ts`), and nothing is written into a
skill folder. The entry is the frontmatter split off the body, the pairing the host's own scanner makes
(`config/plugin/skill-file.ts`): the id is the directory name and `path` is the file. A domain that publishes no
`transform` registers nothing, logs `skill.disabled` once, and leaves the bridge working (§2.4).

### 4.7 User questions (elicitation)

Vibe's `ask_user_question` is enabled only when the ACP client advertises `clientCapabilities.elicitation.form`
(`vibe/acp/agent.py:203,808`). OpenCode 2.4.x already has the surface those answers belong to: its own `question` tool
creates a `Form` and the desktop/TUI render it. The plugin uses that same API instead of adding a second UI, which is
the mapping this project wants: one side's native tool onto the other's, and no bridge for what neither lacks.

The capability is advertised only when the child can prove it is talking to its own host: it discovers the local
OpenCode service (`@opencode/client/service`), reads `server.info().pid`, and requires that pid to be this process. A
service belonging to another process would write the form into a database this session's dock never reads, so that case
is a logged `elicitation.disabled` and no capability. The question is asked for while the child boots, after the spawn
and before the handshake, so discovery never delays the runtime's cold start (§3.1); until the handshake there is
nothing to ask. `elicitation` is an UNSTABLE ACP capability, so a runtime that refuses the handshake over it is retried
once without it, and that session keeps `question` on the host-tool bridge. A runtime can also close the connection
over it, and a connection never reopens (§3.1): the retry is then asked of a child of its own, without the capability,
after the refused tree has been proven gone (§3.5) — a retry written into a dead pipe would fail the turn over a
capability the session can live without.

The surface is settled per child, not per activation (§2.4). A missing service, a service that went away, and a
runtime that refused the capability all end in the same place: no `elicitation.form` in that handshake, `question`
bridged for that session, and the next spawn asks again. That is what keeps the fallback real — a session that loses
the surface keeps a way to ask, instead of a native tool nothing can answer.

One form elicitation maps to one OpenCode form. `requestedSchema` is a JSON object with primitive properties:

- a single choice (`string` with `oneOf`, or `enum`) becomes a `string` field with `options`;
- a multi choice (`array` whose items carry `anyOf`, or `enum`) becomes a `multiselect` field with `options` and
  `minItems: 1`;
- a plain `string` becomes free text; `number`, `integer` and `boolean` map directly;
- every property is required when the schema says so, and its `title`/`description` become the dock's labels.

Vibe builds those properties as `title: header or None` and `description: question` (`vibe/acp/agent.py:299-326`), so a
question the model gave no header for carries its text in `description` only. That text is the field's label, and a
property with neither is labelled by its key: the dock must never show the user `q0`.

The form title is the ACP `message`; the schema's `description` becomes the dock's footer note. The kind is not a
label: in OpenCode 2.4.3 a pending form reaches a dock only when `metadata.kind` is `question`,
`websearch.provider` or `mcp-elicitation` (`packages/app/src/session/requests/session-request-tree.ts:83-85`), and
the app picks the dock by that value — its question dock for `question`, its elicitation dock for `mcp-elicitation`
(`packages/app/src/session/requests/model.ts:127,134-140`). So a schema that is all strings/multiselects, the shape
Vibe's `ask_user_question` produces, is created with `metadata.kind = "question"`, the kind OpenCode's own question
tool creates (`packages/core/src/tool/plugin/question.ts:76-77`); any other primitive shape uses
`metadata.kind = "mcp-elicitation"`, the kind OpenCode's own MCP elicitation creates
(`packages/core/src/mcp/index.ts:735,761`). URL elicitation is refused: the plugin never sends a user to a URL.

Only a field that says, structurally, that it collects a credential is refused: a `string` property with
`format: "password"`. Nothing is inferred from the words in a key, title, description or option label. ACP reserves no
password format, so a sender that means "secret" says so, and a question dock is not where a credential belongs —
guessing declined real questions ("What token budget should I stay under?") and told the model nothing.

The wait is event-driven. The bridge reads the form once, subscribes to the host's `form.replied`/`form.cancelled`
events for that form, and re-reads only when the stream ends or fails, at a 400 ms floor, so a host whose stream is
unavailable costs reads rather than a busy loop. A read that fails or times out is retried with backoff inside the
session's own wait: one slow read is not an answer, and it must not become a denial the user never saw. `answered`
returns an ACP `accept` with exactly the form's answer; `cancelled` returns `cancel`; an aborted ACP request cancels
the form and returns `cancel`; a form the host no longer knows returns `decline`, because nobody is left to answer it.
An answer that leaves out a required field is a `decline`, and an empty selection on a multiselect that declares
`minItems: 1` counts as leaving it out: that bound is how the mapping says a required multi choice needs a pick, `[]`
is not one, and OpenCode's own docks omit an empty selection rather than send it
(`packages/app/src/session/requests/elicitation-machine.ts:253-257`, `question-machine.ts:275-285`).

The wait is bounded at thirty minutes (`elicitationTimeoutMs` for tests). That is a bound a person can answer a
question within, not a deadline: no shorter timer in this plugin may end a parked question, the same rule §4.6 states
for a parked host-tool call. A bound expiry cancels the form rather than leaving a question nobody is waiting for, and
so does every end of the turn that opened it: a fenced turn cancels its pending forms before it tells Vibe to cancel,
which settles the wait and answers `cancel` while the child can still hear it, and the session being deleted and the
plugin being disposed cancel them the same way. A child whose connection ends takes its open question with it — the
request's own abort cancels the form — so a runtime that dies mid-question leaves no form in the dock.

Because the native tool then exists for that session, its host `question` is not advertised through the bridge: two
paths for one user answer would make the model choose between OpenCode's dock and a 60 s-bound MCP copy. This applies
to automatic `hostTools` only — an explicit list naming `question` is the operator's decision and is advertised as
written. Nothing here runs a tool, reads a file or opens a terminal.

## 5. Credentials and billing

- Authentication stays inside the official runtime; the plugin never reads, stores or forwards a credential.
- Before the first prompt of each Vibe session and after any effective model change, the plugin reads `identity/read`
  and `account/read` and requires: an identity id; status `ready`; plan kind `chat`; an API-key view absent or of scope
  `vibe`; not the organisation-managed chat plan `Team` (personal accounts also report their own workspace and
  organisation); and a budget view whose `paygEnabled` is a literal boolean. Anything missing, malformed or unknown fails
  closed before any prompt.
- Billing follows the account. `budget.paygEnabled` is read and never refused: a top-up its owner switched on is the
  allowance the account runs on, and Mistral bills whatever passes 100% of the subscription allowance to it. A budget
  view that is absent or malformed still fails closed, and so does a `paygEnabled` that is not a literal boolean, with
  its value named — neither answer says which allowance a turn draws on, and following the account means being able to
  read it.
- The allowance is read again after every turn that answered its prompt, from the child that prompt went to:
  `budget.usagePercentage` is the share of the subscription allowance spent and `budget.resetAt` the day that period
  resets. A turn spends only inside itself, so this reading is the first that can see an allowance run out. The first
  reading at or past 100% with the top-up on raises one notice per allowance period — a `[vibe-agent]` log line and a
  toast (§3.11) — that turns are now paid from the top-up credit; the period is `resetAt`, and an account that names none
  is noticed once per plugin generation, because nothing else tells one period from the next. A reading under 100%, or
  with the top-up off, says nothing: Mistral refuses that turn instead, and the translation below is the thing that
  explains it.
- `allowPayg: false` in `vibe-agent.json` (§3.12) refuses a turn before it is sent while that last reading is at or past
  100%, naming the setting and the reset day. It refuses on a reading taken after the previous turn, so a turn admitted
  just under 100% can still cross it: at most one turn per period runs while the allowance is spent, which is why the
  setting is documented as an early refusal and not as a guarantee. A reading whose reset day has already passed is
  read again before the refusal is made, so a period that has rolled over is judged on its fresh figure; a re-read that
  fails keeps the old reading and the refusal stands. An account that reports no reset day loses the date
  clause rather than being given an invented one.
- With the top-up off, Mistral enforces the allowance itself and answers an exhausted turn with its usage-limit error
  (`-31001`, `You're out of Vibe allowance.`, `vibe/acp/exceptions.py:124-137`), which says what happened and not what
  changes it. The plugin translates it into the dashboard switch and the reset day the account reports, and that
  sentence is what the turn fails with and what the notifier raises; the raw error never becomes the only reading. The
  code alone would not do: Vibe's plain rate limit shares `-31001` and has a sentence of its own, and the client keeps
  the code while dropping the error's data.
- Honest ACP client identity; no paid-API fallback; the host retry veto stays.

## 6. Documented limitations

§4.3 and §4.5, and session-grouped approval feedback (no OpenCode `source`), are `"vibe"` mode's; Vibe writes model and thinking defaults,
migrations and session logs to its own home, so starting or changing an adapter session can change the user's Vibe CLI
defaults; the user's Vibe skills and MCP servers shape every Vibe-backed agent in `"vibe"` mode, and contribute no tools
in `"opencode"` mode (those servers still start there), while Vibe's own
configuration and hooks in that home are read either way; a lineage change first tries
native fork/rewind at a Vibe prompt edge and otherwise catches up or restarts the Vibe session (§3.4), and an edit of
an assistant answer in place is not replayed at all — the user sequence is unchanged, so nothing tells the plugin that
Vibe's copy of that answer is stale; a delta is never truncated, so history too long for the runtime is refused on
every request rather than shortened (§3.4); a forced cancel restarts the child (§3.5); a Vibe compaction is not
mirrored into OpenCode's history (§3.3), so a long conversation holds two summaries; a fork or a revert after a host
compaction seeds rather than cutting the journal (§3.4); local non-managed deployments only. The context window is
catalogue-derived, not protocol-derived (§3.7),
so a model Vibe does not list keeps OpenCode's 200 000 default.

In `"opencode"` mode a native Vibe call is seen only when Vibe announces it — its first `tool_call`, judged at its
terminal update — because `session/new` reports no tool list (Q9, `docs/upstream/effective-tools-meta.md`): an
operation that must not run cannot be refused before it starts, and one whose side effect lands has spent it. The
denylist that mode sets is version-keyed: it names the tools this build knows, so a built-in a later Vibe adds is not in
it (§4.6). Each bridged call costs one OpenCode request, and a call answered at 45 s ends Vibe's turn and delivers its
result one turn later. A backgrounded call does not survive a plugin reload or a session that ends, and one warning says
so. OpenCode's `edit` and `write` tools carry an upstream `TODO: Add snapshots / undo after design exists`, so a bridged
edit has no per-call undo; OpenCode's session-level step snapshots and revert still apply.

A project-level `session.compaction.buffer` did not take effect in either of two live workspaces while manual compaction
on the same session succeeded, so automatic compaction relies on the per-model `auto_compact_threshold` Vibe reports. A
turn Vibe ends deliberately — `end_turn`, `cancelled`, `refusal` or `max_turn_requests` — finishes with `stop`
(`max_tokens` with `length`), never the `other` the host reports as a provider failure, although a forced cancel still
retires the child and the session survives (§3.5). A message typed while a turn runs cancels that turn (§3.5): what it
had already streamed stays, its tool call is interrupted, and the answer it was writing is not continued — the message
itself arrives as the next prompt, and only a cancel that cannot settle costs a respawn. Skills are advertised by both
sides: OpenCode's catalogue is forwarded with the system prompt while Vibe lists what it discovers itself, so a role
whose catalogue is broad can load skills the host already described; the per-role catalogue belongs to the host's agent
configuration. A plugin reload interrupts a running turn and does not resume its stream (§3.8): the delivered messages
survive, so the next message continues the session, but the interrupted answer is not continued. Reconciliation is
positive-only — a replay that does not end with the marker's payload keeps the session refused rather than risk a second
execution (§3.1). A request served while no plugin generation is registered, as when the plugin fails to load, is
refused with a message stating that nothing was sent; reloading the location or restarting OpenCode recovers it (§3.8).

Unverified against the host: four bridge integration points are exercised in the suite only against the fake ACP
agent, never against a live OpenCode — the `context` hook publishing `event.options["wakes"]` that core wraps into
`providerOptions["vibe-agent"]` (§3.9), the `session.inbox.enqueued` payload whose `inboxID` must equal the message id
of the request that carries it (§3.9), the `permission.asked` payload's `sessionID`/`action`/`resources`/`id` and its
`source.id` (§4.6), and the continuation request's shape: that the parked call's native result sits in the request's
last `role: "tool"` message, however the host orders the messages around it — a steer typed while the native tool
runs is promoted into the running turn and recorded as a user message after the just-written tool result, so the
result need not be the request's last message (§4.6). The mitigation in code reads only the last tool message and
takes the result from it, and park retirement keeps a replayed historical result from matching a live park. A live
OpenCode run with `hostTools` on confirms each: a
subagent wake arriving inside the model's provider options, an enqueued notification id matching a later request's
message id, a policy ask for a bridged tool publishing the event with those fields, and a steer typed during a bridged call
showing the next request carrying the native result in its last tool message.

The minimum runtime is 3.2.2 (§3.1), and a runtime whose `--version` cannot be parsed is accepted with a logged line
rather than refused; its compaction hook answers the deterministic fallback, because a detail that may be a length
alone is not a summary. The bridged tool list is fixed when a Vibe session opens: Vibe asks a server for its tools once and
does not handle `notifications/tools/list_changed` — the bridge publishes `capabilities.tools.listChanged: false` for
that reason — so a tool added to OpenCode mid-session is reachable after the next session (a plugin reload or a new
OpenCode session), never inside the current one.
