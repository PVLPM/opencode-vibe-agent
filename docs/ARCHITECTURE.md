# Architecture

The design contract this package is written against. Source and test comments cite it as
`ARCHITECTURE §x.y`, so section numbering is stable: adding a section means appending, not renumbering.

The user-facing description lives in [README.md](../README.md).

## 1. Product

An OpenCode V2 provider plugin that runs the official Mistral Vibe runtime (`vibe-acp`) over ACP as a practical coding
and research agent. Vibe keeps its own agent loop and native capabilities: shell, file operations, search, agent
context and `AGENTS.md`, skills, MCP, sessions, compaction and caching. The plugin does only the integration OpenCode
cannot do itself and leaves optional Vibe configuration to the user through official Vibe mechanisms.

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
  (kill-on-close) or a POSIX process group assigned before the first ACP byte.

  The runtime itself is resolved once per activation: the `binary` option, `VIBE_ACP_PATH`, the absolute entries of
  `PATH`, then the `uv` tool directory: uv's executable directory (`UV_TOOL_BIN_DIR` when set, else `XDG_BIN_HOME`,
  `$XDG_DATA_HOME/../bin`, `~/.local/bin`) and, when `UV_TOOL_DIR` is set, `UV_TOOL_DIR/mistral-vibe/bin`
  (`Scripts` on Windows) — the environment uv gives the tool, never the tool's root. Another application's private
  runtime directory is deliberately not searched — it is that application's to upgrade, and pinning this plugin to it
  would make this plugin's floor that application's release schedule; the `binary` option still points at it. The
  resolved path and the version it reports (`vibe-acp --version`) are logged once. A runtime below `MIN_VIBE_VERSION`
  (3.2.0, the release whose reasoning-level selector and host-tool descriptor this build is written against) is a
  *resolution failure* whose message names `uv tool upgrade mistral-vibe`, as finding none names `uv tool install
  mistral-vibe` — and neither throws. Vibe's own compaction summary crossed ACP in 3.2.2 (§3.3); an older runtime keeps
  the plugin's deterministic summary rather than the runtime's. Activation still succeeds: the provider publishes exactly one
  placeholder model (`vibe-agent/vibe-not-installed` or `vibe-agent/vibe-outdated`), discovery and the catalogue cache
  are skipped, and a request to that model streams that message as ordinary assistant text and finishes with `stop`, so
  the fix reads the same in the TUI and the GUI. The TUI entrypoint (§3.10) toasts the same sentence at startup. A `binary` option that is no path,
  or an `args` option that is not a list of strings, is a resolution failure of the same kind, and its message names
  the option: falling through to `VIBE_ACP_PATH` or `PATH` there would run an install the operator did not point at,
  with nothing in the log to say so. Neither
  message downloads anything. An unparsed version is logged and accepted: §2.4 fails closed for credentials and
  containment, not for a fact the runtime reports about itself. A connection that closes under a live child — a runtime
  that closes or is denied its stdout — retires that child the way an exit does: the entry drops it, and the next turn
  spawns one and reopens the saved session with `session/load`, because an ACP connection never reopens and every
  request written into the old one fails.

  A child whose session has nothing to do is retired the same way: when no turn is running or queued for it, no bridged
  host-tool call is parked (§4.6), no question is open (§4.7) and no background notification is waiting for its next
  request (§3.9) for longer than `idleTimeout` minutes — five when the setting is absent, `0` or `false` for never
  (§3.12) — the tree is ended through the teardown every other end uses (§3.5), and the entry keeps its Vibe session id
  and its delivered counts. The next turn spawns a child, or adopts the spare, and reopens that session with
  `session/load`; a retirement therefore costs one cold start and nothing else, because the lineage, the journal and the
  foreign-message record are the entry's and outlive the process. It is the only end `opencode run` reaches, since that
  command finishes its turn and exits without deleting its session; without it, nothing the plugin controls bounds how
  many such children stay resident. The clock is read again when it fires, so a session that picked up work in the
  meantime keeps its child, and a park keeps it off for as long as the call waits: no deadline in this plugin bounds a
  parked call, and this one is not the exception that ends one. A `session/load` that fails after that retirement is not
  the refusal this section gives a session that cannot be read: the plugin is what ended that child, so the turn starts a
  new Vibe session and sends the seed a first turn would have sent, and one warning says what the re-seed cost. A row
  whose last request is still unproven keeps the refusal, because a seeded copy would run messages the reopened session
  may already hold.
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
  (README).
- One persistent ACP session per OpenCode session (`session/new`, `cwd` = the session directory).
  `clientCapabilities` advertises no fs or terminal, so Vibe keeps its native tools and reaches the workspace only
  through the tools it contains itself. The one capability this client can advertise is `elicitation.form`, and only
  when the child can show that form in OpenCode's own question dock (§4.7): it is a UI, not an action Vibe takes through
  this process. A child that has no such surface advertises neither capability and keeps `question` on the host-tool
  bridge.
- The child uses the user's ordinary Vibe home (`~/.vibe`, or the user's `VIBE_HOME`). No generated home, no tool
  policy, no trust-store handling. The environment is inherited minus `MISTRAL_API_KEY`; Vibe still selects the
  credential itself (it may load its own home `.env`), and §5 checks what it selected.
- Plugin storage keeps `opencodeSessionId → {vibeSessionId, seen, messages, foreign, journal, inflight}` (`seen` = the count and
  hash of user messages already delivered; `messages` = how many user messages the Vibe session has accepted, one per
  prompt that became one — a command prompt leaves it where it was, §3.2; `foreign` = the assistant message ids another
  provider produced that this Vibe session already received, §3.4; `journal` = one `{ id, covers }` per Vibe journal
  entry, the id the last replay named it by and how many OpenCode user messages it carries, §3.4 — ids and counts only,
  never message text).
  `inflight` is written **before** a prompt is sent, carrying the `messages` count it starts from, and is replaced by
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
  what the marker started from (§3.2). Then the counts catch up and the turn continues on that session with only the
  messages it adds. A replay that does not prove it keeps the safe refusal with an explanation,
  because a compacted or trimmed replay lacks what would show the arrival, absence is not proof of non-delivery, and a
  row written before the count was kept cannot be settled at all. Nothing is resent and no marker is cleared without
  that evidence, and a recovery that cannot be recorded refuses the request instead of running on a count storage never
  took. After a plugin restart the same Vibe session is reopened with `session/load`; replayed updates are suppressed
  except for this check; a busy lease (another live owner) or a missing saved session is reported clearly.
  The turn is refused before anything is sent when the marker itself cannot be written.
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
- The first prompt of a Vibe session carries the OpenCode system/role instructions for the task, followed by the user
  input, in a system block that opens with the plugin's own note (§4.6). Later prompts carry every user input admitted
  since the last delivered one, in order (normally one message).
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
- Attached images are prompt content, not filenames. `initialize` records
  `agentCapabilities.promptCapabilities.image`; the model advertises `input: ["text", "image"]` only when it is true, and
  a prompt carries the image blocks of exactly the messages it delivers, beside their rendered text. The text render
  keeps an `[attachment: <media type>]` label either way, so the lineage hash never depends on what the installed runtime
  supports, and a runtime that advertises nothing keeps the text-only behaviour. A picture whose *type* this runtime never
  accepts says so in that label — `[attachment: image/tiff, not sent: unsupported type]` — because the transcript would
  otherwise read as one the model was shown and was not; nothing about the payload joins it, since a size or a count
  would make the label depend on bytes the saved history no longer holds and a fork or a revert matches the request's
  render against the history's (§3.4). A document is not a dropped picture and keeps its plain label, and so does a
  picture of an accepted type whose bytes did not travel. The runtime's answer is one for all of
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

A runtime older than 3.2.2 finishes `/compact` with a length-only detail, and a session with no open child, a turn already
running, or a compaction that settles without text cannot produce a summary either. Those are answered with the
deterministic fallback built from the request the host would have sent: the objective the conversation opened with, then
the asks it ended on, bounded. A request that already opens with a checkpoint carries that checkpoint's summary forward,
because a checkpoint replaces the history before it and a second compaction would otherwise forget the first — measured
live: without it, a fact from before the first compaction was gone from the second summary. The fallback is built in
memory and the plugin stores none of it; the row OpenCode writes is its own. An old runtime and a compaction that returned
no text each raise one warning naming the upgrade or the outcome; neither is reported as an empty summary, and neither
drops history. A `/compact` that did succeed is recorded even when its text was not disclosed, so the next turn does not
compact the session a second time.

The hook also fires for the background summary `precompute` starts before compaction is due
(`packages/core/src/session/compaction.ts:347-425`), and the event carries nothing that tells the two apart. If that
session is idle, asking Vibe to compact then is the same operation the checkpoint will store, so its summary is reused
when OpenCode swaps the precomputed summary in; if a turn is already running, the hook answers with the fallback rather
than waiting, because the turn cannot end while the hook that belongs to its step is still waiting. A checkpoint the hook
did not serve — an old runtime, a busy session, a failed `/compact` — is mirrored at the next turn in that session: the
plugin sends `/compact`, once per checkpoint, before the turn's prompt and only while the session is idle and still holds
the history the checkpoint describes, so Vibe's context and prompt cache survive the host's compaction instead of being
rebuilt from the host's summary. A `/compact` the hook already ran for that checkpoint is skipped, and only a `/compact`
Vibe accepted is a checkpoint's mirror, so one it refused is asked for again on the next turn rather than leaving the
session uncompacted for as long as the host shows that checkpoint. The direction back does not exist: Vibe compacts inside
a prompt and OpenCode's runner compacts between steps, no plugin surface starts a host compaction from inside a turn, and
one that did would compact the history the running request is delivering (§6).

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
remove and the seed below runs; an id the hook never showed names nothing at all.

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
the Vibe session was restarted. The first request after that is not cache-warm. No other recovery exists.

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
whose messages do not extend the delivered lineage, and one that leaves nothing to deliver, are the seed above: the
seeded prompt carries the checkpoint as text, and nothing is guessed. The second shape is the ordinary auto compaction
of a short conversation: the checkpoint is taken before the new ask enters the history and keeps that ask inside its own
text, so the seed still carries it and the turn still answers it — at the price of a fresh Vibe session for that turn.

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
courtesy rather than a contract, and the rule above holds without it. Recording is gated on Vibe taking the prompt: a
refused prompt, a fence or a crash records neither `seen` nor `foreign`, so the next turn renders and sends the same
delta rather than skipping history. Both are counts and ids, never the text those messages carried (§3.1, README).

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
of its newest call (`vibe/app_server/_unified_harness_backend_adapter.py:19252-19261`, whose docstring says the
cumulative counters "climb past the window on their own"). When that check fails, the prompt is a **lower bound**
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
wins; a unique alias is accepted; an id claimed by several entries with different windows counts as unknown. Every
failure — no file, unreadable, malformed, unusable size — leaves OpenCode's own default rather than a guess, and nothing
is inferred. Vibe publishes no output cap, so that figure comes from OpenCode's own models.dev catalogue: the provider
transform reads the `mistral` record the models.dev plugin has already loaded and publishes its `limit.output`, matched
first by the model's exact id and then through the aliases Vibe's catalogue lists for it, on the same claim rules and
with the same refusal to guess. A model models.dev does not publish, a cap that is not a positive integer and aliases
that disagree all leave OpenCode's default 32 000 standing, which is metadata for the host and never a capability claim
(`zai-glm-5-3-flash-vibe-free` takes the 131 072 its metered alias states). No cost is published beside it: a rate read
there prices a turn from one internal call while a Vibe turn makes many (§3.6). Advertised thinking levels are exactly the
ones Vibe reports, with `Default` meaning no variant. A model's levels are read from its own catalogue entry: in Vibe
3.2.0 the `model` option's values each carry `_meta.thinking_levels`, so a client can show a model's levels before
switching to it (`vibe/acp/utils.py:190-208`). A discovery therefore writes the model option once, to load the remote
catalogue. A runtime that names no levels on the entry is still made current and its selector read back: no write for
the model the session is already on, and one round trip for each other model that advertises none. `CATALOG_VERSION` is bumped whenever the shape changes, so a cache
written without limits is discarded instead of served. The refresh publishes no provider when it fails, and its own catch
is silent, so each way it can end without a published catalogue reports itself in exactly one line. A failure reports
`discovery.failed` with the failure and its cleanup cause, or a bounded `sanitize(cause, 400)` for a shape it cannot
read — a null-prototype rejection and a throwing `cause` getter included, and an empty or whitespace-only reason counted
as unreadable, because a line that names nothing is as invisible as no line. A discovery that returns no model reports
`catalog.empty` and leaves the list the cache already held, and a catalogue that cannot be persisted, or a provider that
cannot be reloaded after a successful discovery, reports `catalog.failed`. Activation reports neither: there the condition
is "no cache yet", which every fresh start has for a second before the models arrive. A refresh aborted by teardown
reports nothing. A scratch directory that cannot be removed is reported as `discovery.cleanup` and costs no
catalogue: on Windows a background child that inherited the directory as its cwd makes the removal throw `EBUSY`, and the
directory is left in place either way, so withholding the catalogue would only turn a hygiene failure into no provider.
Every discovery scratch directory lives under one parent, `<os temp>/opencode-vibe-agent/`, which is used only when it is
provably this plugin's own: created 0700, a plain directory rather than a link, and on POSIX owned by this user with no
group or other write bits. An activation sweeps that parent's `discovery-*` entries older than 30 minutes, one removal
attempt each, best effort, never a reason to withhold a catalogue, and reported as one note in the same line. 0.1.1's own
`vibe-agent-discovery-*` directories are the second site and live in the temp root rather than under the parent, so they
are swept first and whatever the parent's verdict is: a host that crashed mid-refresh left one beside a parent this
version may refuse. Both sites are one implementation and draw on one budget of 200 removals per activation — the legacy
entries first — because an activation that finds a pile in the shared temp directory must not stall the host's loop and
then start on the parent's; a directory that is a link is skipped, and on POSIX so is one another account owns. A parent
that is a link, a file or another user's is neither swept nor entered, and discovery falls back to the plain
`vibe-agent-discovery-*` directory 0.1.1 created, so an unusable parent never costs a provider. A host that exited
mid-refresh therefore costs one empty directory, and only until the next refresh. Removing that directory retries,
because Bun's `fs.rmSync` ignores `maxRetries` and `retryDelay` (`src/temp.ts`), and the wait between attempts is a
timer, so the host's event loop keeps running while a child lets go. The timers are unref'd, so a retry never holds the process open, and the backoff is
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
a steer; with the bridge off the hook publishes no wake and writes no provider option. With it on, a background child's
result reaches the parent as a durable `session.inbox.enqueued` notification; the plugin keeps a per-session pending set
of `notificationID`s (filtered to synthetic subagent items), and the `context` hook intersects it with the ids of the
messages the reopened session replays, publishing the intersection as `event.options["wakes"]`. `doStream` reads that
back as `providerOptions["vibe-agent"]["wakes"]`, so one drained batch becomes exactly one `session/prompt`
carrying every pending block in order — one message per turn, advancing the §3.1 arithmetic by exactly one. Identity is
the `notificationID` alone: never the child session id, state or text, so repeat rounds of the same child and several
notifications arriving together each deliver as their own message.
Committed ids are persisted in the session row (and inside the in-flight marker, so a proven §3.1 recovery commits
them); a request carrying an already-committed id is refused rather than replayed, and delivery is idempotent across
reloads. Nothing is deduplicated by content. The pending set travels in the session row beside the committed ids —
every row writer stores it — so a notification enqueued between two requests survives a reload and is delivered
afterwards; it leaves the set only where an accepted prompt commits it (`commitWakes`), where a proven §3.1 recovery
does (`confirm`), or where the host cancels that message (`session.inbox.cancelled`, so a withdrawn background result is
never published), never at admission, because an id deleted before Vibe accepted the prompt could never be delivered
again. A row written by an older plugin has no such field and is read as an empty set, so an upgrade neither invents a
wake nor drops a committed one. The restore is not immediate, and cannot be: the row is read in `restore()`, which only
`turn()` calls, while the `context` hook that publishes the ids runs before the request reaches `turn()`. A restored id
is therefore published from the *second* request after a reload — the reload's first request loads the row and is sent
without that wake.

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
module the app imports. It is a prebuilt CommonJS `./gui-experimental` bundle the app evaluates as text once per window
(`@opencode/plugin/dist/host.js`, `Host.resolve`, which accepts only a `.cjs`/`.js` file), which is why
`src/gui-experimental.cjs` is hand-written JavaScript that inlines the contract instead of importing it. A focused window
shows a toast (`ctx.toast.show({ title, description, variant })`, where a `warning` takes the neutral `default` tone
because `error` is for something that failed); an unfocused one sends a system notification
(`ctx.attention.notify({ id, title, message, variant })`), which the app shows once per id across its windows — and the
id is a digest of the notice, so two windows replaying one log notify once rather than twice.

The client that carries the stream is read from `ctx` at every use, never captured: the host hands a window a new one
after its server restarts (`@opencode/plugin/dist/gui/core.d.ts`, `BaseContext.client` — "read it where you call it"),
and a subscription belongs to the client it was made on. A bundle with no owner of its own cannot follow `ctx.servers`,
which is the reactive reading a TUI plugin would use, so the change is noticed wherever the window already touches the
stream: at setup, on the last frame the old client delivers, and once a replay resolves. The new client is subscribed and
asked for its log, and the ids this window has already shown survive the move, so the replay that covers the gap does not
show one problem twice.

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
message is dropped, and the level is part of the key, because the same sentence promoted from a warning to an error is a
new notice. What answers "already seen" is one key set bounded at 256 entries, oldest first (`src/notices.ts`), because an
activation lives as long as OpenCode's process does and a turn that re-renders would otherwise grow it for days; a key is
only forgotten once the plugin has said more than a session could be told. The notifier never throws: a surface that went away mid-notice, or an emit whose registration was torn down,
costs the line nothing (§2.4).

The surfaced set is the two levels, at the durations OpenCode's own toasts use: an `error` for 20 s, a `warning` for 8 s.
What is surfaced is everything the plugin raises — the settings file's ignored entries (§3.12), an option it cannot
honour, a runtime that is missing or too old, a discovery that failed or found nothing, a catalogue that could not be
written, the containment opt-in (§3.5), a bridge or skill that could not be registered (§4.6), and a credential refusal
a session raises (§5). A surface that cannot be reached — an older host, a registration the rpc domain refused — costs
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

Two settings are read from this file alone: `containment` (§3.5), which relaxes how a Windows child is owned, and
`allowPayg` (§5), the billing switch. A cloned project's `opencode.json` can carry plugin options, so a value that gives
up kill-on-close, or one that spends money, must not be reachable from a repository. `thinking` and `thinkingByModel`
(§3.2) are here for a smaller reason: the level a project picked would silently overrule the user's own in every session
opened inside it, and the level is a preference about how an answer is produced rather than about the project. All four
earn the same refusal from the plugin options, with one warning naming the file to use. Every other option still works
from either place, and the file wins — it is also what the TUI entrypoint reads, which is what keeps the two parts
judging one runtime (§3.10).

`idleTimeout` is in that second group: minutes a session may have nothing to do before its child is retired (§3.1),
`0` or `false` for never, and five when it is written nowhere. It is a memory setting, not one that gives up containment
or spends money, so a project that sets it in its own `opencode.json` is choosing how long its sessions keep a process,
and nothing else.

The schema is closed and the values are decoded, not probed: `binary` and `bridgeBinary` are non-empty strings, `args` an
array of non-empty strings, `prestart` a boolean, `containment` `"job"` or `"taskkill"`, `hostTools` `null` or an array
of host tool names (the same `decideHostTools` activation runs decides it, so a tool Vibe already has is refused here
too), `allowPayg` a boolean, `idleTimeout` a non-negative number of minutes or `false`, where `0` and `false` are the off
switch (§3.1), `thinking` a non-empty level name or `null`, and `thinkingByModel` an object of model ids to a level name
or `null` (§3.2), refused whole when any entry in it does not fit so that a map half applied never sets a level nobody
asked for. A key this build does not know, or a value that does not fit its key, is *ignored* and reported in one
warning that names the file and lists every entry it left out; the rest of the file still applies, and nothing throws.
The same value in the plugin options is decoded the same way and earns the same kind of warning when it does not fit.

## 4. Permissions

### 4.1 Ownership
Vibe owns tool execution and decides which operations need approval. Each `session/request_permission` is correlated
with its `tool_call` by session and `toolCallId` and relayed to OpenCode's `ctx.permission.assert` with the effective
OpenCode agent and session. OpenCode evaluates its policy and saved approvals and shows its own prompt on `ask`. The
plugin answers Vibe `allow_once` on allow, the reject option on deny or user decline, cancelled on abort. It never
answers a session or permanent grant and never sets `save`.

### 4.2 Relay
The action is OpenCode's native name where a verified mapping exists, taken from the runtime-announced tool name:
`write_file`, `edit` → `edit`; `bash`, `process.start` → `shell`; `grep` → `grep`; `web_fetch` → `webfetch`;
`web_search` → `websearch`; `read_file` → `read`; a Vibe `outside_directory` scope → `external_directory` first. Any
other tool → `vibe` with the tool name as the resource. Resources are the invocation values (path, command, URL, query)
from the tool call, never Vibe's wider session patterns, slash-normalised relative to the session directory where
inside it. A known action whose resource is missing is refused, never downgraded.

### 4.3 What OpenCode does and does not decide
OpenCode decides whole-action rules and the stated resources for relayed requests. It does not reproduce its native
tool checks for Vibe (shell command parsing and path extraction, web redirect checks), and it never sees operations
Vibe performs without asking: in-workdir reads and search, allowlisted shell commands (even in `ask` mode), skills,
todo, process output/list/stop, scratchpad reads, anything the user's Vibe config, skills or MCP servers allow, and
everything the selected mode auto-approves (`accept-edits`: in-workdir edits; `smart-approve`: asks a Vibe utility
model first; `auto-approve`: everything). The README states this at setup.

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
request in `LanguageModelV3CallOptions.tools`, in the host's order, minus the closed `NATIVE_TOOL_NAMES` set — `bash`,
`shell`, `read`, `write`, `edit`, `patch`, `multiedit`, `apply_patch`, `grep`, `glob`, `list`, `webfetch`, `websearch`,
`task` —
because a bridged duplicate would give the model two ways to do one thing. `subagent` is an ordinary member of that
list: OpenCode executes it, and its background child's result arrives as a wake (§3.9). An explicit array is an
allowlist by name, and `[]` or `null` is the off switch: no bridge process, no MCP server declared in a session, no
host-tool hooks. The AGENTS.md de-duplication (§3.2), the 3.2.0 runtime floor and the `thought_level` lookup hold
either way, so the switch turns off the bridge, not the rest of 0.2.0. Naming a native duplicate fails activation. A
name the host does not pass is silently inert, which is the one footgun this
replaces the old closed-set error with: the set is no longer enumerable at activation, so a typo narrows rather than
throws. A call for a tool the session does not advertise is refused with an `isError` result and a diagnostic, so a
stale `tools/list` fails closed. Two descriptors are skipped rather than failing the session, each noted once per
session as `tools.skipped` with its reason: a name outside MCP's `^[A-Za-z0-9_-]{1,64}$`, and an `inputSchema` that is
not an object schema. `todowrite` and `skill` are advertised with one leading sentence of their description pointing
the model at the host's version, because those render in OpenCode's interface and read OpenCode's skill folders, so they
stay bridged although Vibe has a tool by each name. `question` is bridged the same way, with the same steer, except on a
session whose child advertised `elicitation.form`: there Vibe's own `ask_user_question` already renders in that same
dock, so the bridged copy would be a second path for one answer, and it is dropped in automatic mode only — an explicit
`hostTools` list is the operator's decision and is left as written (§4.7). `subagent` is advertised with one saying its child
runs in the background and its result arrives as a new message only after the turn ends, so the model must not wait or
poll for it, including with its own wait tool, but finish its remaining steps and end the turn. That steer also states
what the call takes, because the host's own schema sends the model looking for a `models` tool this request cannot
carry: `model` is `provider/model` or `provider/model#variant`, passed as given or omitted; `agent` must be a subagent,
and a primary agent is refused with `Agent <name> cannot run as a subagent` (`tool/plugin/subagent.ts:130`); and a model
the user names is passed as written and called at once, with `tools.opencode.models` inside `execute` only as the retry
that refusal earns. That last route is the only way in: OpenCode publishes `models` as a CodeMode tool (`options: {
namespace: "opencode", codemode: true }`, `tool/plugin/opencode.ts:234-238`), so it never travels as a tool of its own,
and a guessed id earns the host's own `Model "<provider>/<id>" is not available.` (`tool/plugin/subagent.ts:88`).
Every session's first prompt opens its `<opencode-system>` block with the plugin's own note, bridge on or off, and the
note opens with where the model runs: Mistral Vibe inside OpenCode, where the user reads the replies and answers the
approval asks, and where titles, compaction and slash commands are OpenCode's. Vibe's terminal shortcuts do not apply
and its four commands reach it only as the user's `/vibe-<name>` commands (`VIBE_COMMANDS`), so the note never tells
the model to run one. Live, a session that had never been told answered "/usage isn't a command this session
supports". The note is the plugin's paragraph ahead of whatever OpenCode forwarded, never a user block, so the lineage
keys are the same with or without it and a later turn is not re-seeded; a system message that was empty, or that
stripped to nothing because Vibe already holds every file it named, still renders its block with the note as the body,
where 0.1.1 rendered the empty one with an empty body. It costs under a hundred words once per Vibe session, about
half that with no bridge, against the system prompt the seed already carries.
With the bridge on, the note then says that the tools and skills the block names are OpenCode's, reached through these
`mcp_opencode_host` tools, and names the bundled skill when this activation registered it: the block is where the
model first reads a skill id, so a note that arrives only in a tool description arrives after the model has already
decided the skill does not exist. The detail stays in the advertised descriptions, which for a steered tool say when
to prefer it to Vibe's own and what its call takes, so a new steer does not edit the note.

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

That name is random for each generation and carries no
secret, because a pipe name is listable; the name is in the bridge's argv, so a descriptor cached from an older
generation never attaches a stale process. A listener that cannot bind is not a failed activation: it is a
`hostTools.disabled` line naming the endpoint and the platform's error, the bridge is closed, no session declares the
server, and the provider keeps serving ordinary requests (§2.4). The token that authenticates a connection is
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
resolves the park and then sends that message to Vibe within the same request, once the running turn has settled. A request
whose last message answers a host call that is no longer parked is a late result:
it is discarded with an `abandoned` finish and never replayed. A park leaves the registry the moment its continuation
resolves it or it is abandoned, so the registry holds only injected parks and never grows without bound. One park may be
outstanding per turn: a second bridged call while one is still parked is refused with an `isError` result, because
a second host-call would be emitted after the first finish, a stream shape the host is not promised to consume; once the
first park resolves, a later call in the same turn is parked and served normally.

The provider stream that carried the injection ends at the park: the request's stream is closed at the injected
`finish` whose reason is `tool-calls`, and the turn keeps running detached inside `session/prompt` instead of holding
that stream open. Holding it open deadlocks, because the host ends the step only when the stream closes, the stream
waits on the ACP turn, the turn waits on the MCP call, and that call waits on a continuation the closed step has not
been asked for yet. Events the detached turn emits between the hand-off and the continuation are dropped; the
continuation request's stream becomes the sink. What the turn had already used travels with the parked `finish`, and the
turn's real finish on the continuation carries only what ran after the park (§3.6), so each request's stream is well
formed on its own. With no continuation the park is bounded by the abandonment paths below, never by another timer.

A policy `ask` cannot approve a bridged tool. The ask is raised while the host executes the call a park injected, on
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
evidence that the parked call is the one being asked about. There is no parked-call deadline anywhere: Vibe's own
fixed 60 s MCP bound is the only clock. Abandonment (transport close,
cancel, step abort, turn end, dispose) fails the park closed with an `isError` result and discards any late native
result — a tool that may have executed is never replayed. The child's later result arrives as a wake (§3.9).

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

§4.3 and §4.5; session-grouped approval feedback (no OpenCode `source`); Vibe writes model and thinking defaults,
migrations and session logs to its own home, so starting or changing an adapter session can change the user's Vibe CLI
defaults; the user's Vibe skills, MCP servers and hooks apply to every Vibe-backed agent; a lineage change first tries
native fork/rewind at a Vibe prompt edge and otherwise catches up or restarts the Vibe session (§3.4), and an edit of
an assistant answer in place is not replayed at all — the user sequence is unchanged, so nothing tells the plugin that
Vibe's copy of that answer is stale; a delta is never truncated, so history too long for the runtime is refused on
every request rather than shortened (§3.4); a forced cancel restarts the child (§3.5); a Vibe compaction is not
mirrored into OpenCode's history (§3.3), so a long conversation holds two summaries; a runtime older than 3.2.2 answers
OpenCode's compaction with the plugin's deterministic summary rather than Vibe's; a fork or a revert after a host
compaction seeds rather than cutting the journal (§3.4); local non-managed deployments only. The context window is
catalogue-derived, not protocol-derived (§3.7),
so a model Vibe does not list keeps OpenCode's 200 000 default.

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

The minimum runtime is 3.2.0 (§3.1), and a runtime whose `--version` cannot be parsed is accepted with a logged line
rather than refused. The bridged tool list is fixed when a Vibe session opens: Vibe asks a server for its tools once and
does not handle `notifications/tools/list_changed` — the bridge publishes `capabilities.tools.listChanged: false` for
that reason — so a tool added to OpenCode mid-session is reachable after the next session (a plugin reload or a new
OpenCode session), never inside the current one.
