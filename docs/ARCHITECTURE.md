# Architecture

The design contract this package is written against. Source and test comments cite it as `ARCHITECTURE §x.y`, so section
numbers are stable: a new section is appended, and nothing is renumbered.

Each section states its rules first and gives the reason where the code alone does not show it. Paths under `vibe/` and
`harness/` are in Mistral Vibe, and paths under `packages/` are in OpenCode. The user-facing description is in
[README.md](../README.md), [CONFIGURATION.md](CONFIGURATION.md), [USAGE.md](USAGE.md) and
[TROUBLESHOOTING.md](TROUBLESHOOTING.md).

Terms used throughout:

| Term | Meaning |
| --- | --- |
| child | the `vibe-acp` process that serves one OpenCode session |
| spare | an initialized child that no session has adopted yet |
| seed | the first prompt of a new Vibe session, carrying the visible OpenCode history as text |
| row | what plugin storage keeps for one OpenCode session |
| marker | the row's `inflight` field, written before a prompt is sent |
| bridge | the MCP server that lets Vibe call OpenCode's tools |
| park | one bridged call waiting for OpenCode's result |
| fence | the plugin stopping a turn: its stream ends and nothing more is sent for it |
| wake | a background result delivered to Vibe as a new message |

## 1. Product

An OpenCode V2 provider plugin that runs Mistral's official Vibe runtime, `vibe-acp`, over ACP. Vibe keeps its own agent
loop, context, `AGENTS.md` handling, sessions, compaction and caching. The plugin switches Vibe's tools off and bridges
every OpenCode tool into its loop (§4.6).

The plugin does the integration OpenCode cannot do itself: provider registration, model and level discovery, permission
relay, streaming, usage, cancellation, the tool bridge and process cleanup. Optional Vibe configuration stays with the
user, through Vibe's own mechanisms.

Out of scope: enforced read-only roles (§4.5), importing or syncing Vibe configuration, `generate` requests (§3.3), and
the ACP client's filesystem and terminal capabilities (§3.1).

## 2. Principles

1. Prefer official Vibe and OpenCode behaviour over reproducing it. A documented instruction beats custom code when the
   practical result is the same.
2. The plugin writes no Vibe configuration file and never answers a permission request with a session or permanent
   grant.
3. OpenCode's rules decide every bridged call (§4). Nothing is presented as enforced that is not enforced, and
   what bypasses OpenCode is documented at setup.
4. Fail closed only for the user's own billing limit (§5) and containment (§3.5). Everything else fails softly, with an
   explanation. `containment: "taskkill"` is the one opt-out: it exists only on Windows and gives up the guarantee that
   a crashed host takes the process tree with it.
5. No second permission engine, no agent harness, no dormant flags or modes.

## 3. Architecture

### 3.1 Process and session

#### Finding the runtime

- The runtime is resolved once per activation, in this order: the `binary` option, `VIBE_ACP_PATH`, the absolute entries
  of `PATH`, then uv's directories. Those are uv's executable directory (`UV_TOOL_BIN_DIR`, else `XDG_BIN_HOME`,
  `$XDG_DATA_HOME/../bin`, `~/.local/bin`) and, when `UV_TOOL_DIR` is set, the tool's own `bin` (`Scripts` on Windows).
- Another application's private copy is not searched, because its version is that application's to manage. `binary` can
  point at it.
- The resolved path and its `--version` are logged once. The minimum is 3.2.2 (`MIN_VIBE_VERSION`), the first release
  whose `/compact` returns its summary over ACP. A version that cannot be parsed is logged and accepted.
- No runtime, one below the minimum, a `binary` that is not a usable path, and an `args` that is not a list of strings
  are resolution failures. A bad `binary` does not fall through to `PATH`: that would run an install the user did not
  choose.
- A resolution failure does not fail activation. The provider publishes one placeholder model,
  `vibe-agent/vibe-not-installed` or `vibe-agent/vibe-outdated`, and skips discovery and the catalogue cache. A request
  to it streams the fix as assistant text and finishes with `stop`, and the TUI shows the same sentence as a toast
  (§3.10). Nothing is downloaded.
- Resolution also runs `import cryptography.exceptions` in the launcher's interpreter. An install without that module
  starts, but disables every MCP server, the bridge included. Only that exact `ModuleNotFoundError` raises an `error`
  notice, which names `uv tool install --force mistral-vibe`. Any other probe result is ignored, and the runtime stays
  in use either way.

#### Children

- Each OpenCode session has one child, spawned on demand and kept across turns. It is inside a Windows Job Object
  (kill-on-close) or a POSIX process group before the first ACP byte (§3.5).
- A spawn that cannot start is a soft failure that names the directory and the reason. No spare is started for a
  directory that does not exist.
- A connection that closes under a live child retires the child as an exit does. An ACP connection never reopens, so the
  next turn spawns a child and reopens the session with `session/load`.
- The child uses the user's own Vibe home (`~/.vibe` or `VIBE_HOME`). The plugin generates no home, tool policy or trust
  store.
- Its environment is OpenCode's, then the settings file's `env` (§3.12), then the variables that switch Vibe's own tools
  off (§4.6). Vibe selects the credential itself, exactly as it would in a terminal, `MISTRAL_API_KEY` included (§5).
- `clientCapabilities` advertises no filesystem or terminal. The only capability advertised is `elicitation.form`, when
  the child can show a form in OpenCode's question dock (§4.7).

#### Idle children

- A child with nothing to do for `idleTimeout` minutes is ended through the normal teardown (§3.5). The default is five;
  `0` or `false` means never.
- "Nothing to do" means no turn running or queued, no parked call (§4.6), no open question (§4.7) and no undelivered
  background notification (§3.9). A notification whose message a compaction already summarized does not count.
- The conditions are checked again when the clock fires, so a session that picked up work keeps its child.
- The entry keeps its Vibe session id, delivered counts and journal, so the next turn reopens the session with
  `session/load`. This is also the only end a child gets after `opencode run`, which exits without deleting its session.
- If that `session/load` fails, the turn starts a new Vibe session from a seed and one warning says so, because the
  plugin is what ended the child.
- `/vibe-reconnect` uses the same teardown for an idle session. It refuses while that session has work to do and
  makes the session skip the shared spare, which may have started before the credential change. The next turn uses
  Vibe's usual credential resolution in a fresh child and reopens the saved session. The command submits no prompt (§5).

#### The spare

- Unless `prestart` is `false`, the activation keeps one initialized child ready for its directory. It starts after the
  runtime resolves and any catalogue refresh ends.
- A session adopts the spare when both name the same normalised absolute path, compared without case on Windows. Links,
  junctions and 8.3 names count as different directories. A spare still initializing is awaited. One that exited, lost
  its connection or failed its handshake is never adopted.
- A replacement is warmed right after an adoption. When a session spawns in another directory, the spare is closed and a
  new one is started for that directory once the old tree is gone, so an activation never holds two.
- Nothing else starts a spare. One that fails is replaced only by the next real spawn, so a broken runtime is not
  restarted in a loop.
- The spare has the same `idleTimeout`, counted from when it takes the slot. Retiring one (`child.spare-idle-retired`)
  warms nothing.
- A spare's updates, permission requests and questions are dropped until a session adopts it.

#### The Vibe session

- One persistent ACP session per OpenCode session, with `cwd` set to the session's directory.
- Prompts for one session are serialised. Different sessions share the Vibe home through Vibe's own leases. Two sessions
  in one checkout are the user's responsibility; worktrees separate them.

#### The stored row

| Field | Holds |
| --- | --- |
| `vibeSessionId` | the Vibe session that serves this OpenCode session |
| `seen` | the count and hash of the user messages delivered |
| `messages` | how many user messages the Vibe session accepted; a command adds none (§3.2) |
| `journal` | `{ id, covers }` per Vibe journal entry: its id in the last replay, and how many OpenCode user messages it carries (§3.4) |
| `foreign` | ids of other providers' assistant messages this Vibe session received (§3.4) |
| `wakes`, `pending` | delivered and undelivered background notification ids (§3.9) |
| `cost` | the dollars spent and the meter reading they came from (§3.6) |
| `inflight` | the marker of a prompt whose delivery is not proven yet |

A row holds ids, counts and hashes, never message text.

#### Proving delivery

- The marker is written before a prompt is sent. It carries the `messages` count it starts from, the wake ids, `after`
  and, when the prompt adds a journal entry, the hash of the dispatched text. `after` is Vibe's id for the last user
  message, reply or thought the session held, and `""` for a session that held none. It is left out when the plugin does
  not know it, as after an undo or a compaction in a session that has not been loaded again. Vibe 3.2.9 shows no user
  message's id live, so after a turn cancelled before any output `after` still names the entry before that message, and
  an unread message that follows ends in a new session. If the marker cannot be written, the turn is refused before
  anything is sent.
- The new counts replace it at Vibe's first notification that can only follow an accepted prompt. Vibe journals the
  message before it runs anything, so a turn cut off later still leaves a row that says what was delivered.
- The marker is removed, and the messages are sent again, when the error proves nothing ran: a request rejected before
  dispatch (`-32600`, `-32601`, `-32602`) or the stale-turn refusal below. Every other outcome leaves it, including an
  abort, a crash and any error Vibe can raise inside a turn. A later replay that shows the message unread, as below, is
  the other case in which it is removed and the messages are sent again.
- A row with a marker is reopened with `session/load` on the next message, and the replay settles it. Nothing is sent
  before the user writes again. Vibe keeps a message's id from the live turn to the replay.

  | The replay | The turn |
  | --- | --- |
  | holds one user message more than the marker started from, its last one matches the marker's hash, and the request still holds the marked messages | advances the counts and sends only the messages the request adds |
  | holds as many user messages as the marker started from and still ends with `after`, the request still holds the delivered messages and more of them than were delivered, and the marked prompt was not a command | removes the marker from storage, then sends the unread messages and the new one in one prompt |
  | anything else | starts a new Vibe session from a seed, with one warning that the earlier message may already have run |

- A marker without a hash is matched by recomputing the payload. A command's marker counts as delivered when the count
  is unchanged, because Vibe journals no message for one, and the command is not repeated.
- A marker without `messages` or `after` never counts as unread, and neither does one a compaction or a trim has moved.
- The new session is opened first. The row keeps the old session and its marker until the new session's own marker
  replaces it, so a start that fails leaves the next message to decide again. The warning is raised before that write.
- The background notification ids of an unread or unproven message are committed by the prompt that carries its text
  or the seed.
- A verdict that cannot be stored refuses the turn, and nothing is sent.
- Replayed updates are otherwise suppressed.

#### Reopening a session

| `session/load` fails because | The turn |
| --- | --- |
| the saved session is missing or unreadable | is refused with an explanation |
| the plugin retired the idle child | starts a new Vibe session from a seed, with one warning |
| Vibe answers `cannot be reconfigured after session creation` | the same, because every retry fails the same way |
| another process has the session open | the same |

A row with an unproven marker takes none of these seeds: a load that fails refuses the turn, because the old session may
still be running the message. The verdicts of *Proving delivery* apply once it loads.

#### Two OpenCode processes on one database

- The desktop app and the background service can share a database, and plugin storage has no conditional write. A turn,
  compaction, fork or undo therefore reads the row again and compares it with the one this process last read or wrote.
- A row another process changed or removed replaces what this process holds. The stale child is retired and the stored
  session is reopened, or a seed starts a new one when the row is gone or Vibe will not reopen it. Pending and committed
  notification ids, undo marks and the counted spend are kept.
- A read that fails keeps what this process holds.
- A compaction of a moved session restarts the Vibe session from the summary on the next turn.
- Two turns running at the same moment in both processes are not coordinated.

#### A turn Vibe still calls running

- A child killed mid-turn leaves that turn active, and `session/load` reopens the session with it. Every prompt is then
  refused with "A turn is already running", before anything of it is admitted.
- The plugin sends `session/cancel` once and resends the identical prompt after 250 ms, 500 ms, 1 s, 2 s and 4 s while
  that refusal repeats. Fencing the turn ends the wait.
- ACP updates carry no turn id. From the first refusal until a resend goes out, updates about a turn belong to the
  abandoned one and are dropped. Session updates such as a title or a config option are still read.
- If the refusal outlasts the retries, it is reported unchanged and the request is fully undone: marker, counts and
  notification ids.

#### Step limits

- Every request that sets a session up names its step, and the step is held to the `timeouts` limit of that name (§3.12):

  | Step | Requests |
  | --- | --- |
  | `start` | `initialize`, with its retry without elicitation; `session/new` |
  | `load` | `session/load`, also when an undo or a fork needs it |
  | `settings` | one `session/set_config_option`, with all its save retries |
  | `history` | `_rewind/to`, `session/fork`, `session/close` |
  | `discovery` | everything one model discovery sends, under a single limit (§3.7) |
  | `compact` | one `session/prompt` carrying `/compact`, from the compaction hook or the mirror (§3.3) |

- A `session/prompt` other than `/compact` is not bounded. `_account/read` keeps its own 10 s (§5).
- A step that is not answered in time may still be running, so the child is ended. A timed-out `session/load` is never
  read as a session Vibe will not open, so no replacement session is started for it and the stored row keeps its Vibe
  session id. An undo or a fork that reaches a `start`, `load` or `history` limit is handled as *Fork and undo*
  describes (§3.4).
- A `start`, `load`, `settings` or `compact` limit reached while a message is prepared restarts once: the child is
  ended and the same message, which Vibe has not received, is prepared again in a new one. A message has one such
  restart, whichever step timed out; an undo drained at the start of the message shares it (§3.4). A second limit
  fails the message with an error that names the step and its setting. A timed-out mirror is not sent again by that
  restart and its checkpoint is not mirrored again in this process (§3.3). The restart is separate from the seed of
  *Reopening a session*, which a message also has at most once.
- The restart waits for the teardown. A child that cannot be confirmed gone is not replaced (§3.5), and a stopped or
  closed session or a plugin shutting down gets no second attempt, for a message, an undo or a fork.
- A Vibe session created for that message has received no prompt, so it is forgotten with its child and another is
  created. Why the earlier child was ended is kept, so a load Vibe refuses afterwards is read as it would have been.
- The `start` clock begins with the handshake, after the lookup of OpenCode's question form, for a prestarted spare
  and for a conversation's own child alike. The lookup runs in three attempts with 200 ms between them, each waiting
  up to 2 s for the local service to answer the discovery probe and up to 2 s for its server info, so the clock can
  start as late as about 12.4 s after the spawn. A turn that adopts a spare waits on the handshake already running and
  does not restart the clock. A turn waiting on a spare whose handshake times out has had its first attempt.
- The clock counts only time the computer is awake: it ticks once a second, and one tick counts for at most two.
- A step that used more than half of its limit writes `step.slow` with the step, the time and the limit in
  milliseconds to the log file (§3.11). `VIBE_AGENT_DEBUG` is not needed, and no surface shows it.

#### The reply limit

- `timeouts.reply` bounds silence from Vibe during a turn, not the turn's duration; `0` is off. The clock starts when
  the prompt leaves and is read through `quiet(live)`, which reports when the silence began and whether it is paused.
- Any update from Vibe for the turn and `_session/retrying` restart the clock, even on a steered turn that is closing
  (which shows no retry notice). A permission request, a question and a bridged call restart it when they arrive and
  pause it while unanswered; a command OpenCode moved to the background pauses it only when it is a listed call whose
  result the list still waits for. A steered turn whose cancel Vibe never answers is still ended by the limit.
- A stale-turn refusal (`A turn is already running`) is an answer from Vibe and restarts the clock, the first refusal
  included. The plugin's wait between resends pauses the clock; each resend restarts it as it leaves, so silence after
  it is still ended at the limit, and once the limit has ended the turn no further resend is issued. Stop ends a wait
  at once.
- Past the limit the child is ended and the turn fails with an error saying the message was not sent again. The prompt
  is not sent again, nothing restarts or seeds, and the row keeps its Vibe session. The `inflight` marker stays only
  when Vibe had not shown it took the message, so it is absent once output arrived. `/compact` is not covered.
- The clock counts only time the computer is awake, as step limits do, through the same sleep-capped counter. Its timer
  does not keep the process alive and is cleared on every end: finish, Stop, `session.deleted`, dispose and child exit.

### 3.2 Turns

#### Model, level and mode

- While idle, the plugin applies `model`, then the thinking level, then `mode` with `set_config_option`, and checks the
  values Vibe returns.
- The first negotiation of each child writes the model and level even when they already match, because Vibe before 3.2.5
  keeps both in the shared user configuration and another session may have changed them. The level is written again
  after a model switch, a `session/load` or an unsolicited `config_option_update`. `mode` belongs to the session and is
  written only when it differs.
- The level goes to the option ACP categorises as `thought_level`, whatever its id, falling back to `thinking`.
- Before 3.2.5, Vibe stores the model and level as the user's own defaults (§6).
- On Windows, Vibe cannot replace `config.toml` while another process uses it. A write refused with
  `cannot write config file` is sent up to four more times, after 50, 100, 200 and 400 ms. Discovery does the same. Any
  other rejection is refused at once, and a stopped turn sends no further write.

#### What a prompt carries

- The first prompt carries the system block and then the user input. Later prompts carry every user message admitted
  since the last delivered one, in order. Vibe keeps the history, so the provider's prefix cache is reused.
- The system block, `<opencode-system>`, holds the plugin's note (§4.6) followed by OpenCode's instructions. It travels
  in the user turn because ACP cannot append to Vibe's system prompt
  ([mistral-vibe#1703](https://github.com/mistralai/mistral-vibe/issues/1703)). The plugin never sets
  `system_prompt_id`, which would switch off Vibe's per-model prompt tuning.
- A request without a system message still seeds a block with the note alone, because the note is the only explanation
  of how to call a tool.

#### Instruction files Vibe reads itself

OpenCode renders each instruction file as an `Instructions from: <path>` block. Two are left out because Vibe loads the
same files:

- `AGENTS.md` in the session's directory, only when the latest `session/new` or `session/load` answer reported
  `_meta.workspace_trust.status === "trusted"`. Vibe skips project files in an untrusted directory, so removing the
  block there would lose the instructions. Any other status keeps it, `session` trust included, at the cost of a
  duplicate.
- `AGENTS.md` in `VIBE_HOME`, which Vibe always reads.

A block is removed only when it matches the file's current content, ignoring line endings and a byte-order mark.
Everything else travels unchanged: a parent's or subdirectory's `AGENTS.md`, `CLAUDE.md`, and OpenCode's own
configuration `AGENTS.md`. The seed is rendered after the session opens, so the trust answer is known.

#### Sending the system block again

- The block is sent again when its hash changes, as after an agent switch, or when Vibe has compacted since it was sent
  (§3.3), including a `/compact` that reached its limit and may have finished on disk. It then opens with `This block
  replaces the earlier one sent in this session.` Tool names in the note are sorted, so a reordered list is not a
  change.
- A re-send merges all system messages into one block. A seed renders one block per system message.
- A command prompt carries no block, and a prompt with no user message is refused rather than sent as a block alone. The
  next prompt that can carry the block does.
- A note-only block follows the same rules but never replaces a block that carried OpenCode's instructions. That
  includes a block an untracked session may hold: one reopened from storage, forked or rewound.
- The hash and compaction count live in memory, so a plugin restart sends one block again. They are committed only when
  Vibe accepts the prompt. An undo or a lineage restart forgets them, and the next block after an undo is logged as
  `system.resent` with the reason `rewound`.
- The block is never a user message, so it does not change the lineage (§3.4).

#### Images

- A model advertises image input when the runtime reports `promptCapabilities.image` and Vibe's catalogue does not say
  `capabilities.vision: false` for it.
- A prompt carries the images of the messages it delivers. A catch-up (§3.4) carries only the images of its new
  messages, and a seed carries those still visible in the history.
- Limits match Vibe's: PNG, JPEG, GIF or WebP, 10 MiB decoded, eight per prompt. They are applied before sending because
  Vibe's refusal shares its code with an in-turn failure, so the plugin could not tell whether the prompt ran.
- The text always keeps an `[attachment: <media type>]` label. An unsupported image type adds
  `, not sent: unsupported type`. Size and count reasons stay out of the label, because it must render the same after
  the host drops the bytes. They are given once per file in a `warning` notice.

#### Commands

- Vibe runs a command only when the prompt opens with it. A lone user message whose first line is one of the four
  registered commands (`VIBE_COMMANDS`) is therefore sent as that line alone, without its `<user>` wrapper. Attachment
  labels and blank lines after it are dropped. A second line of text makes it ordinary chat.
- Two messages delivered together stay wrapped, and so does a session's first prompt. Vibe answers those as chat.
- Vibe journals no user message for a command. The delivered count advances and the accepted count does not. The lineage
  key stays that of the wrapped message.

### 3.3 Utility requests, and compaction

#### Titles and `generate`

- The `title` hook answers with the first line of the message, so OpenCode makes no model call. Vibe's own title arrives
  later as a `session_info_update` and is applied only while the session still carries a title this plugin wrote, so a
  user's rename wins. A title model the user configured is outside the hook's scope.
- The `model.request` hook marks each request's kind, agent and plugin generation (§3.8) in headers. A request of any
  other kind than a session's own turn that still reaches the provider is refused with an error that names the OpenCode
  setting to change.

#### OpenCode asks for a compaction

The `compaction` hook answers before OpenCode builds a model request:

- It sends `/compact` to the Vibe session and returns Vibe's summary, which OpenCode stores as its checkpoint. The
  summary is read from the completed `tool_call_update` that carries the id its start update announced. A retired child
  is started and its session reopened first.
- It records what the checkpoint covered, so the same Vibe session continues afterwards (§3.4).
- A running or queued turn, an undo still owed, a failed or interrupted `/compact`, one without text, and a runtime
  whose version did not parse get a deterministic fallback instead: the first ask, the latest asks and any earlier
  checkpoint's summary, all bounded. No history is lost, and a compaction without text raises one warning.
- A `/compact` past the `compact` limit ends the child and is answered like a failed compaction, with the fallback
  summary; the next turn loads the saved session in a new child (§3.1) and carries the system block again (§3.2), since
  the timed-out `/compact` may still have finished on disk. An interrupted hook sends `session/cancel` and answers once
  the prompt settles or the child is retired. A summary that arrived before the interrupt or the limit is still used.

OpenCode also runs the hook in the background to prepare a summary early, and the hook cannot tell the two apart. The
plugin keeps the last summary with the messages it covered:

- A later request reuses it while the delivered lineage has not moved and the request opens with the same messages.
  Newer asks are appended.
- A request after a delivered turn is a new checkpoint and is compacted again.
- A request whose history is already the checkpoint is answered from its own text.

A checkpoint the hook did not serve through Vibe is mirrored on the next turn: `/compact` is sent once before the
prompt, while Vibe still holds the history the checkpoint describes. If Vibe refuses it, the turn after that tries
again. A mirror past the `compact` limit ends the child and uses the message's one restart (§3.1): the restarted child
sends the message without a second `/compact`, and the same checkpoint is not mirrored again in this process. The
retried prompt carries the system block again (§3.2). If that restart was already used, the message fails unsent.

#### Vibe compacts by itself

- Vibe reports its own compaction as a `tool_call` and `tool_call_update` pair with
  `_meta.checkpoint_kind: "compaction"`. The plugin treats the pair as bookkeeping: it is never shown as a tool call or
  judged as a native one (§4.6).
- Only a success counts: `status: "completed"`, `outcome` absent or `"compacted"`, and no `error`. Each `toolCallId`
  counts once, including one the hook's own `/compact` produced. A replayed checkpoint does not count.
- Each counted compaction makes the next prompt carry the system block again (§3.2). A runtime that sends no checkpoint
  gives no sign, and its session may lose the instructions. Vibe does not document the checkpoint
  ([mistral-vibe#2039](https://github.com/mistralai/mistral-vibe/issues/2039)).
- A Vibe compaction is not mirrored into OpenCode's history. It happens inside a prompt, and no plugin surface can start
  a host compaction from inside a turn.

### 3.4 History lineage (native branch first, then the seed)

#### Choosing the path

| The request | The plugin |
| --- | --- |
| extends the delivered user messages | sends the new messages |
| extends them, after answers another provider gave | sends one catch-up prompt, then the new message |
| follows a host compaction whose messages extend the delivered lineage | continues the session with the messages after the checkpoint |
| is a fork or an undo | uses `session/fork` or `_rewind/to`, or a seed if that fails |
| changes history any other way, including an edited message or a different image | starts a new session from a seed |

`seen` counts and hashes one lineage key per user message. The key is the rendered text, plus a SHA-256 of each image,
so a replaced image under the same text is a change. The key is never sent.

#### Fork and undo

- The boundary comes from OpenCode's `context` hook, the only place its message ids appear, and Vibe's journal ids come
  from a `session/load` replay. The `k`-th user message maps to a journal entry through the stored `covers` counts, so
  repeated text still finds the right entry.
- A cut falls only on a prompt's edge. When one prompt carried several messages, the ones between the cut and the
  boundary are delivered again by the next request.
- A boundary may name an assistant message. `through` keeps the turn it ended; `before` and `rewind` keep everything
  shown before it.
- `session/fork` is used only when the runtime advertises it. `_rewind/to` has no capability flag. A runtime that lacks
  either, or answers with an unexpected payload, gets the seed.
- OpenCode restores the workspace, so the rewind asks for `restoreFiles: false`. A fork touches no files. Edits made by
  Vibe's own tools are outside OpenCode's snapshots.

Undos are applied in order:

- One committed while a turn runs, is queued or is settling waits behind it, and the next prompt continues the same Vibe
  session. A turn with a parked call (§4.6) uses the seed instead.
- Waiting undos run oldest to newest, committed ones before a staged one, each against the history it was staged on.
- A prompt that arrives with an undo still staged applies it. The commit that follows for the same undo does nothing.
- A staged undo the host clears cancels the target that waits for it. When `_rewind/to` was already sent, Vibe may
  hold the cut while the host restored its history, so the next prompt rebuilds from the visible history instead.
- One that cannot be placed or fails drops the others, and the turn seeds the visible history.
- While an undo is owed, the Vibe session still holds the undone messages. It is neither compacted nor forked
  (`session.fork.skipped`).

A frozen undo or fork:

- An undo or a fork gets one restart when a `start`, `load` or `history` step of it times out; an undo drained at the
  start of a message shares that message's one restart (§3.1). Stop, a closed conversation and plugin shutdown are
  read again before the second attempt, and no child starts past any of them.
- After an undo's restart the saved session is read again and compared with the cut the first attempt asked for. When
  the target is absent, the entry count equals the cut and the earlier ids are unchanged, the cut applied: it is
  accepted with the usual bookkeeping and no second `_rewind/to` is sent. When the target is still present and the
  replay is unchanged, it did not apply: `_rewind/to` is sent once more. Anything else, and a parent replay that
  changed while a fork was retried, is neither.
- A timeout before `_rewind/to` was sent just sends it again. A fork that times out in any step, including
  `session/close`, is made again from the parent, which the first fork did not change; an unused copy may stay in
  Vibe's storage. The parent's row is unchanged.
- A second timeout, or a saved session that matches neither, leaves the next prompt to rebuild: it starts one new Vibe
  session from the history OpenCode shows and sends the message once, with one warning that says the session was
  rebuilt. A failed fork seeds the child the same way, keeping the parent as it was. A Vibe refusal or an undo that
  cannot be placed stays quiet as before.
- A rebuild opens the new Vibe session before the stored row is replaced, so a `session/new` that fails leaves the
  row naming the old session and the undo owed.
- Stop during an undo's first attempt ends the message as stopped, with no prompt and no second attempt. The undo
  keeps its place with the cut that attempt asked for and is not turned into a rebuild: the next prompt drains it with
  its own restart, accepts the cut from the saved replay, sends `_rewind/to` once more, or rebuilds then.
- A turn waiting on its fork can be stopped: it ends as stopped, with no prompt and no child. The fork work may finish
  in the background.

#### The seed

- The visible OpenCode messages are rendered as plain text into a new Vibe session. The first request is not cache-warm.
- The stream opens with a short notice that the Vibe session was restarted, emitted when the prompt is sent. A session
  that had received nothing is replaced without it.

#### Another provider's answers

- Other providers' turns leave the user messages unchanged, so the plugin reads the session's history on every turn and
  compares assistant message ids from other providers with `foreign`.
- An id Vibe has not received produces a catch-up: everything after the last delivered user message, with text, tool
  calls, results and undelivered user messages, followed by the new message, in one prompt.
- The boundary must be proven. Every visible user message has to render as the request renders it, in order, and the
  last delivered one must still be there. A shell result, a location switch or a checkpoint in the history cannot be
  reproduced, and causes a seed.
- Vibe's own answers and answers with nothing to read are skipped.
- A command cannot follow a catch-up, because it must open the prompt. It is sent alone, and a later request seeds once.
- A history read that fails is logged as `history.read-failed`, and the turn runs without the check.

#### After a host compaction

- When the compaction request's user messages extend the delivered lineage, everything delivered is behind the
  checkpoint. The next turn delivers any message the checkpoint swallowed before Vibe saw it, then the newer ones. If
  neither exists, it delivers the checkpoint itself.
- Otherwise the turn seeds from the checkpoint's text and logs why.
- This is held in memory, so a plugin restart between the compaction and the next turn seeds.
- The checkpoint ends the journal mapping, so a later fork or undo in that session seeds.
- OpenCode 2.7.0 lists the session's running background jobs in the checkpoint. A continuing session is sent that list
  and OpenCode's note once, ahead of the next message, with a line saying that a job whose result follows has finished.
  A command goes alone, so the list waits for the prompt after it. It is not added when the checkpoint itself is sent,
  whether as a seed or because there is nothing else to send. It is read only from where OpenCode writes it: the note on
  the checkpoint's second line and the list right before the closing tag.

#### What is recorded

- `seen` and `foreign` change only when Vibe accepts the prompt, and `foreign` lists only answers that prompt carried. A
  refused prompt is rendered and sent again.
- Nothing is truncated. A prompt too long for the runtime is refused on every request until the user starts a new
  session. A seed would not be shorter.
- A row from a version without `foreign` catches up once, and one without `journal` seeds on its first branch.

### 3.5 Cancellation and cleanup

#### Cancel

- The plugin sends `session/cancel` and waits up to 5 s for the prompt to settle. If it does not, or the job still has a
  member other than `vibe-acp`, or membership cannot be read, the job is terminated. The next turn respawns the child
  and loads the session.
- A prompt with an unknown outcome is never resubmitted, and the `retry` hook refuses every retry OpenCode would make of
  a turn, because the first attempt may already have run tools. A cancelled turn's external effects are not undone.

#### Steer

- A message enqueued with `delivery: "steer"` while a turn runs cancels that turn with `session/cancel` alone. The child
  and Vibe session stay, and the host's next request carries the message.
- `session.inbox.delivery.changed` to `steer` also cancels. The event names no item type, so this applies to any inbox
  item a client promotes.
- Nothing else cancels: not a queued message, an item that is not a user message, the message the turn is already
  serving, or a session with no live turn. A turn with a waiting or injected park is left alone too, because its
  continuation delivers the steer (§4.6).
- Vibe ignores `session/cancel` before the turn is active. A steer that arrives earlier is recorded and sent at the
  turn's first `session/update`. While a stale turn is being torn down (§3.1), its updates do not count.
- A recorded steer whose message the user withdraws is forgotten (`turn.steer_withdrawn`). The turn is cancelled only
  while at least one recorded steer remains.

#### Ending processes

- `session.deleted`, dispose and a child crash terminate the job. Kill-on-close covers a crash of the host. The plugin
  never signals a Vibe process it did not start.
- A child counts as gone only when its teardown is confirmed. Until then no replacement starts beside it: the next turn
  retries the teardown and is refused with the reason while it still fails (`teardown.unconfirmed`).
- A Windows child that cannot be assigned to a Job Object is never started.
- `containment: "taskkill"` is for a Windows host without `bun:ffi`. Every child, discovery included, starts without a
  job and is ended with `taskkill /PID <pid> /T /F`. It counts as gone only when its own exit was observed.
- That option gives up kill-on-close, so a crashed host leaves the tree running. `taskkill` works by pid, so if the
  child exits first it can reach an unrelated process that reused the number. Activation logs `containment.taskkill`.
  POSIX is unaffected.

### 3.6 Streaming and usage

Each ACP update becomes one OpenCode stream part: text, reasoning, provider-executed tool calls (announced on first
sight, settled on completion) and usage. A Vibe `plan` becomes a `todowrite` call, which is what OpenCode's todo panel
reads.

#### Tokens

OpenCode reads two different numbers from one message, so a turn reports two kinds:

- `inputTokens` is context occupancy, because OpenCode's meter and its automatic compaction use it that way
  (`packages/core/src/session/compaction.ts`). It is the prompt and cache read of the turn's last internal call, taken
  from the two `usage_update` snapshots around that call and accepted only when it reproduces Vibe's own
  `usage_update.used`.
- If that check fails, the prompt is reported as a lower bound: `used` minus the turn's output. If there is no
  measurement, a counter reset or the output is unknown, no prompt figure is reported.
- `outputTokens` is the turn's accumulated output, measured from a baseline: zero for a new session, the replayed
  counters for a reopened one. Without a baseline or a snapshot, the turn's own `PromptResponse.usage` supplies it.
- An absent `cachedReadTokens` means zero. Treating it as unknown would leave OpenCode's meter with no input figure.
- `usage_update` can arrive after the reply it belongs to. It then moves the next turn's baseline.
- A turn split at a parked call reports what it used so far, and the continuation reports the rest (§4.6).

Limits that follow: `cacheWrite` is never reported, because Vibe has no such counter. `usage_update.size` is Vibe's
compaction budget and is not shown as the context window. The accumulated input of a turn's internal calls is not
reported, because OpenCode has one `tokens` object per message.

#### Cost

- The plugin publishes no price list. OpenCode would price a turn from its last internal call, while one Vibe turn makes
  many.
- The row keeps the session's cost instead, as `{ usd, reading }`: the total, and the cumulative meter reading it came
  from. A reading at or above the last adds the difference. A lower one means the meter restarted, and counts in full.
- `usage_update.cost`, Vibe's own charge in USD, is used when present. Otherwise Vibe's cumulative counters are priced
  at the models.dev rate from OpenCode's `mistral` provider, which misprices earlier calls after a model switch.
- A `-vibe-free` model reports $0.00. A model with no known price reports nothing.
- The TUI shows the figure in the prompt footer. It arrives through the plugin's RPC (§3.10) and the host's reactive
  store. The element is built from the host's own `@opentui/core`, so the package has no rendering dependency. The
  desktop app shows no cost.

### 3.7 Models and efforts

#### What is published

- Models come from the installed runtime, through a throwaway session that sends no prompt. No model is hard-coded.
- Levels are exactly those Vibe reports for the model. `Default` selects the level from `thinkingByModel`, then
  `thinking` (§3.12), then the strongest one the model advertises. `null` publishes none, and Vibe's current level
  stays. A setting that names an unknown model or level is reported once, and the strongest level is used. An explicitly
  chosen variant wins over all of these.
- The context window is `max_context_length` in Vibe's `model_catalog_cache.json`, because ACP publishes none. The
  output cap comes from OpenCode's models.dev data for `mistral`. Both match the exact id first, then an alias that
  names one model. Anything missing, malformed or ambiguous leaves OpenCode's default.

#### Discovery

- Before 3.2.5, Vibe stores every model a client selects as the user's default. Discovery therefore selects the model
  the session is already on, which loads the remote catalogue without changing the setting. If the runtime names no
  current model, the first advertised one is selected.
- Models that list their levels in `_meta.thinking_levels` need no further write. For any other, discovery selects the
  model, reads its levels, and afterwards restores the original model. A refused restore logs `discovery.restore`
  naming that model, which before 3.2.5 stays written as the user's default. A host abort can prevent the restore.

#### Refreshing

- The catalogue is cached for six hours (`CATALOG_TTL_MS`). A cache written by another `CATALOG_VERSION`, binary or
  runtime version is discarded.
- Four things start a refresh: activation, a six-hour timer, `/vibe-refresh-models`, and a
  `Model unavailable: vibe-agent/<id>` session failure. They share one run, so two never start two runtimes.
- The failed request is not retried, but resending it works after the refresh. That failure event exists only for
  clients of the server API. The TUI and `opencode run` reject an unknown model themselves, so they need the command or
  the timer.
- The new list is set before the provider reloads. If the row cannot be written, the old list is restored. If the reload
  fails after the write, the next refresh retries it.
- A failed refresh keeps the current list and logs one line: `discovery.failed` with the cause, `catalog.empty` when no
  model came back, or `catalog.failed` when the list could not be stored or published. At activation an empty cache is
  normal and is not reported. A refresh stopped by teardown logs nothing.
- The command answers on every run with the ids that arrived or left, or `no change`. The answer is a notice, not a log
  line (§3.11).

#### Scratch directories

- Discovery runs in a directory under `<os temp>/opencode-vibe-agent/`. That parent is used only when it is a plain
  directory and, on POSIX, owned by this user and not writable by others. Otherwise discovery uses a
  `vibe-agent-discovery-*` directory in the temp root.
- The directory is removed before discovery reports, with five attempts over at most 750 ms, because a child on Windows
  can still hold it. A failure logs `discovery.cleanup` and does not withhold the catalogue.
- Each activation sweeps leftovers older than 30 minutes from both places, up to 200, one attempt each. Links and other
  users' directories are skipped.

### 3.8 Plugin reload and generation routing

- OpenCode caches one language model per location and keeps using it after a plugin reload
  (`packages/core/src/aisdk.ts`). The model therefore holds no runtime of its own.
- Each activation registers its runtime under a new generation id, in a map on the process under a `Symbol.for` key. A
  module-level map would be empty after a reload, which replaces the module.
- The `model.request` hook writes the live generation's id into a request header, and the language model resolves the
  runtime from it on every request. A request with no live generation is refused with a message saying nothing was sent.
- Each generation owns its children, permissions and storage. Disposal removes the generation before the runtime, and a
  late finalizer cannot remove a newer registration.
- A reload ends a running turn. Its stream is not resumed.

### 3.9 Wake delivery (host-tool bridge only)

OpenCode publishes each background result as a synthetic `session.inbox.enqueued` item: a backgrounded shell command, a
subagent, a code-mode job, generated media, or a bridged call this plugin answered as still running (§4.6). The plugin
delivers it to Vibe as a message.

- An item counts when its `source` is in `BACKGROUND_SOURCES`. Its text is never inspected. - Its identity is the notification id. Nothing is deduplicated by content or child session.
- The id goes into the pending set, stored in the row. On each request the `context` hook publishes the pending ids that
  request carries, with the request's message ids, under `event.options["wakes"]`. `doStream` reads them back from
  `providerOptions["vibe-agent"]`.
- One request becomes one `session/prompt` carrying every pending block in order.
- An id leaves the pending set only when Vibe accepts a prompt that carried it, when a recovered marker proves it
  (§3.1), or when the user cancels the item. Accepted ids are stored in the row, so delivery survives a reload.
- A request that repeats a delivered id drops it (`wake.dropped`) and runs with the rest.
- An id whose message a `vibe-agent` compaction summarized stays pending, because the host may discard that summary. It
  no longer keeps an idle child alive.
- When the session continues past that checkpoint, a result Vibe never had is sent with the next prompt and its id is
  committed. After a restart the session is seeded instead, and the result reaches Vibe only if OpenCode's checkpoint
  text holds it. An id a checkpoint request does not carry stays pending without keeping an idle child alive.
- A row restored after the `context` hook ran cannot publish its ids in that request. They are still committed if the
  accepted prompt carried them. Otherwise a later request publishes them.
- With `hostTools` off, no ids are tracked. The hook stays registered because steering needs the message ids (§3.5).

### 3.10 TUI entrypoint

#### Entrypoints

- `exports["./tui"]` is `src/tui.ts`. OpenCode loads it for every active server plugin that has a `./tui` export, so the
  user installs nothing twice. A TUI entry that fails to resolve is skipped without an error.
- `exports["./gui-experimental"]` is a Psychoscript folder, `src/gui-experimental/`: `plugin.toml` and a hand-written
  `init.js` with no build step. It targets contract 1.21, so it needs OpenCode 2.6.0 or newer. Older desktop apps show
  no notices.
- The plugin id is `opencode-vibe-agent`. The desktop app refuses ids under `opencode`. The id is also the storage
  namespace, so changing it orphans the catalogue cache and every session row.

#### The channel

A server plugin has no surface of its own, so the server part registers an RPC that both surfaces use:

| Entry | Kind | Carries |
| --- | --- | --- |
| `notice` | event | every notice the activation accepts |
| `pending` | method | the last 50 notices, for a surface that started later |
| `cost` | event and method | what a session has spent (§3.6), read by the TUI only |

- The TUI asks for `pending` once, then follows `notice`. It also runs its own startup check, because the server may be
  unreachable. The check reads the same settings file and resolves the runtime the same way, since OpenCode passes a TUI
  entry no options.
- Both sides use the same sentence for the same problem, and the notice id is a digest of level and message, so a
  problem is shown once.
- The desktop window shows a toast and also a system notification, which the host displays only while the window is not
  in front and once per id across windows. It reads the current server at every use, and asks a newly selected server
  for its log. A failed answer is asked for again on the next notice or server change.

### 3.11 Diagnostics

#### Notices

- Every warning and error goes through one `Notifier` (`src/notify.ts`). It writes `[vibe-agent] <message>` to stderr
  and the log file, and publishes the notice to the surfaces (§3.10). It never throws.
- `info` is logged and never shown. A `warning` is shown for 8 s and an `error` for 20 s.
- A repeat of the same level and message is dropped. The last 256 ids are remembered.
- A command's answer (§3.7) is shown on every run and has no log line, because the refresh already wrote one if it
  failed.
- A notice whose text is prose carries a code for the log, such as `runtime.placeholder`.
- If no surface can be reached, the plugin logs `notices.unavailable` once.

#### The log file

- The file is `opencode-vibe-agent.log` in OpenCode's log directory, `<XDG_DATA_HOME|~/.local/share>/opencode/log` on
  every platform. The plugin writes its own file because OpenCode does not record a plugin's stderr.
- A line is `<ISO instant> [<pid>] [vibe-agent] <line>`. The pid separates OpenCode processes that share the file, and
  newlines inside a notice are escaped.
- At 1 MiB the file is renamed over `opencode-vibe-agent.log.1`. If another process blocks that on Windows, the file
  grows to 2 MiB and then takes no more lines until a rotation works. `log.rotation_blocked` is written to stderr once
  per process.
- Any other write failure disables the file for the process, after one `log.disabled` on stderr. A deleted log directory
  is recreated once per write.

#### Debug output

- `VIBE_AGENT_DEBUG=1` adds one line per lifecycle event, with ids, reasons and outcomes. It never includes prompts,
  file contents or credentials.
- A payload is sanitised and cut at 400 characters. An activation writes at most 200 debug lines and reports the rest as
  `debug.suppressed <n>` at dispose.

### 3.12 Plugin configuration file

- The file is `vibe-agent.json` in OpenCode's global config directory: `OPENCODE_CONFIG_DIR` when set, even if empty,
  otherwise `<XDG_CONFIG_HOME|~/.config>/opencode`. Windows uses the same rule, not `%APPDATA%`.
- A missing file means defaults. An unreadable one raises a warning that says so.
- Every setting except the seven below also works as a plugin option in `opencode.json`, and the file wins.

These are read from the file only, because a cloned project's `opencode.json` can set plugin options. The same key there
is ignored with a warning:

| Setting | Why |
| --- | --- |
| `containment` | gives up kill-on-close (§3.5) |
| `allowPayg` | can spend money (§5) |
| `paidUsageWarning` | would silence a billing warning (§5) |
| `env` | can point Vibe at another home, configuration or endpoint |
| `thinking`, `thinkingByModel`, `timeouts` | a project would override the user's own preference |

Accepted values:

| Setting | Value |
| --- | --- |
| `binary`, `bridgeBinary` | a non-empty string |
| `args` | an array of non-empty strings |
| `prestart`, `allowPayg`, `paidUsageWarning` | a boolean |
| `containment` | `"job"` or `"taskkill"` |
| `toolMode` | `"opencode"`; `"vibe"`, removed in 0.6.0, raises a warning that says so |
| `hostTools` | an array of tool names, or `null` |
| `idleTimeout` | minutes as a non-negative number, or `false` |
| `thinking` | a level name or `null` |
| `thinkingByModel` | an object of model ids to a level name or `null` |
| `env` | an object of variable names to strings |
| `timeouts` | an object of step and notice names to whole seconds from 0 to 86400; `0` is no limit |

- An unknown key or a value that does not fit is ignored. One warning lists every ignored entry, and the rest of the
  file applies. `thinkingByModel` and `env` are refused whole when one entry is wrong; in `timeouts` only the wrong entry
  is ignored.
- `timeouts` is also read again before each step, so an edit applies to the next one without a reload, and a step already
  waiting keeps its limit. A wrong entry added while OpenCode runs is warned about once. While the file cannot be read or
  is not a JSON object, the last good values stay in force and one warning names the file. A deleted file means the
  defaults.
- `env` applies to every `vibe-acp` the activation starts, in the order §3.1 gives. On Windows a name replaces the
  host's whatever its case. Finding `vibe-acp` uses the host's environment only; finding `node` for the bridge uses the
  merged one.

## 4. Permissions

### 4.1 Ownership

OpenCode owns every tool call: each runs as OpenCode's own tool, under its permission check (§4.6). Vibe's own tools are
switched off, and the request Vibe sends before a bridged call is answered by the plugin.

A request Vibe sends about anything else is relayed:

- Each `session/request_permission` is matched to its `tool_call` by session and `toolCallId`. A call from a Vibe
  sub-agent is not announced to the client, so its request names the tool itself; the session check still applies.
- A request for one of Vibe's own tools, announced or not, is refused without reaching OpenCode, and the turn ends with
  an error (§4.6). The relay therefore serves only the meta tools Vibe keeps.
- Such a request goes to OpenCode's `ctx.permission.assert` with the effective agent and session. OpenCode applies its
  rules and saved approvals and shows its own prompt.
- The answer to Vibe is `allow_once` on allow, the reject option on a denial or decline, and cancelled on an abort.
  "Always" is stored by OpenCode as a project rule, never by Vibe.

### 4.2 Relay

The OpenCode action is `vibe` and the resource is the tool name, which "Always" saves as shown.

A request is refused when the call is unknown or was already asked about, or when it names another session or tool.

### 4.3 What OpenCode does and does not decide

OpenCode's rules decide every bridged call, which goes through OpenCode's own tool and its permission check.

A request Vibe sends is decided on the tool's name alone. OpenCode never sees an operation Vibe performs without asking,
which needs one of Vibe's own tools to have been put back by an agent profile or an organisation's configuration (§4.6).

### 4.4 Approval mode

The per-model option `mode` can be set per agent: `ask` (default), `accept-edits` (edits inside the workspace),
`smart-approve` (a Vibe utility model decides first) or `auto-approve` (everything). It only affects what Vibe would otherwise ask or run
itself (§4.3). `smart-approve` may use another
provider and credential, which §5's account read does not describe.

### 4.5 Roles

There are no enforced read-only Vibe roles. OpenCode deny rules for `edit` and `shell` refuse the bridged calls, which
is not a read-only guarantee against a Vibe tool that runs anyway (§4.6).

### 4.6 Host-tool bridge (on by default)

#### Which tools are bridged

- Each Vibe session is offered the tools OpenCode passed in that request, in OpenCode's order.
- `hostTools` as an array is an allowlist and the session's whole tool set. `[]` or `null` turns the bridge off. A name
  OpenCode does not pass has no effect.
- A list beside the removed `toolMode: "vibe"` is named in that setting's warning, because there it only added tools to
  Vibe's own.
- A tool is skipped, with one `tools.skipped` note, when its name does not fit MCP's `^[A-Za-z0-9_-]{1,64}$` or its
  input schema is not an object.
- The list is fixed when the Vibe session opens, because Vibe ignores `tools/list_changed`. A call for a tool the
  session does not advertise is refused.
- `tools.bridged <sessionID> <names>` records once per Vibe session what it was offered.

#### Tool descriptions and the skill

- `subagent` says that its child runs in the background, that the result arrives as a message after the turn ends, and
  that the model must not wait or poll. It also explains the `model` and `agent` arguments, and how to list models
  through `execute` after one was refused.
- `skills/vibe-agent-host-tools/SKILL.md` is registered on OpenCode's skill domain while the plugin is active. No file
  is written to a skill folder. A host without that domain costs a `skill.disabled` line.

#### The note

The note opens the system block (§3.2). It says that the model runs inside OpenCode, that approvals, titles, compaction
and slash commands belong to OpenCode, and that `/vibe-*` commands are the user's. With the bridge on it also explains
how to call the tools.

The note has to correct the tool list the model sees, because Vibe 3.2.x still lists `read_file`,
`write_file`, `edit`, `bash` and `skill` and denies every call to them
([mistral-vibe#1552](https://github.com/mistralai/mistral-vibe/issues/1552)). It therefore:

- gives the one form that runs, first: a whole `async function main()` program that returns
  `tools.mcp_opencode_host.<tool>`. A top-level call to `mcp_opencode_host.<tool>` is refused by Vibe
  ([mistral-vibe#2037](https://github.com/mistralai/mistral-vibe/issues/2037)), and a program without `main` runs its
  calls and then fails;
- names the denied tools, and every bridged tool with the Vibe tool it replaces;
- says to run independent calls through `parallel`, with a whole program;
- says, where `shell`'s schema has the field, to pass `background: true` for a slow command that ends and
  `persistent: true` for a server that keeps running;
- says that a result marked running arrives as a message, and that a program stops after 60 s;
- says how to read a URL through `fetch` in `execute`, when the host has no `webfetch` tool and `execute`'s description
  offers `fetch`. OpenCode 2.7.0 removed the tool. A rule that denies `webfetch` changes that description, and the note
  then says nothing;
- names the bundled skill, when the session has the `skill` tool.

One instruction to a line, for the smallest model. The note names no tool the session lacks, and every program in it,
in the `subagent` steer and in `SKILL.md` is run against OpenCode's advertised schemas by `test/examples.test.ts`.

In the forwarded system block, OpenCode's wording about the `skill` tool is rewritten to the bridged call. The rewrite
matches OpenCode 2.5.1's text, so a host that rewords it leaves a name the model cannot call.

#### Vibe's environment

A child's environment is fixed at spawn. Every child, the spare and discovery included, gets six variables
(`OPENCODE_TOOL_ENV`):

| Variable | Value |
| --- | --- |
| `VIBE_ENABLED_TOOLS` | `["opencode_host_*"]`, which excludes the user's own MCP tools |
| `VIBE_DISABLED_TOOLS` | the 18 names of Vibe's own tools |
| `VIBE_ENABLE_SUBAGENTS`, `VIBE_ENABLE_BACKGROUND_PROCESSES`, `VIBE_ENABLE_CONNECTORS` | `false` |
| `VIBE_DISABLED_SKILLS` | `["*"]` |

- Both tool lists are needed. A Vibe agent profile replaces the allowlist, while the denylist is added to the profile's.
- Vibe's tools stay registered and are denied per call. Nothing available removes them from the session
  ([mistral-vibe#1552](https://github.com/mistralai/mistral-vibe/issues/1552)).
- `VIBE_ENABLE_MCP=false` is never set, because it would disable the bridge too. The user's own MCP servers therefore
  still start, and their connection errors appear in Vibe's output
  ([mistral-vibe#2038](https://github.com/mistralai/mistral-vibe/issues/2038)).

#### When the bridge is missing

- The model has no tools without the bridge, so a turn is refused with the cause. The causes are `hostTools` turned
  off, no JavaScript runtime, an endpoint that could not be bound, and a bridge that does not connect.
- After `session/new` or `session/load`, a turn waits up to 10 s (`BRIDGE_HELLO_GRACE_MS`) for the bridge to say hello,
  once per child. A miss refuses that turn and ends the child (§3.5), so the next turn starts a new one and waits for
  its hello.

#### The connection

- Vibe spawns `src/bridge.mjs` as a stdio MCP server named `opencode-host`, declared in `session/new` and
  `session/load`. It forwards calls to the plugin over a named pipe, or a unix socket on other platforms.
- The endpoint name is random per generation. A unix socket is in the temp directory when the path fits 103 bytes, and
  otherwise in a private directory under `/tmp`.
- The token is an HMAC of the session id under a per-generation secret. It travels only in the server's environment,
  never in its arguments, which other processes can list. A hello that names another session is refused.
- Every declaration has a new nonce in its arguments. Vibe caches discovered tools by command and arguments, and a cache
  hit would answer without starting the bridge.
- The bridge holds `tools/list` for up to 20 s (`HOLD_MS`) until the plugin sends the session's tools, because Vibe
  asks once and never again. An empty answer after that is one line on the bridge's stderr. When the pipe cannot be
  connected at all, held lists are answered at once.
- Vibe discovers the tools on one connection, closes it, and opens the connection for its calls at the first call. It does
  not replace that second one after it ends. When it is lost, by a closed pipe or a dead process, calls in that turn fail
  and the next turn ends the child and loads the same Vibe session in a new one. A load Vibe refuses starts a seeded
  session, as after an idle retirement (§3.1).
- A crashed host leaves its unix endpoint behind. Each activation removes those older than 30 minutes that belong to
  this user and answer no connection, up to 200.

#### One bridged call

1. Vibe asks permission for `mcp_opencode_host.<tool>`. The plugin answers `allow_once` for an advertised tool, because
   OpenCode's own check runs when the tool does.
2. The bridge forwards the call and the plugin parks it.
3. The park waits until every native call the step announced has settled, because OpenCode refuses a result for a call
   an earlier step announced.
4. The plugin emits the call as an ordinary tool call. OpenCode starts it as soon as the event arrives, with the stream
   still open, and sends the next request once the stream has ended and every tool of the step has finished.
5. The stream stays open, so that further calls are emitted into it and run beside the first, and ends as described
   below. The Vibe turn keeps running, detached, once the stream has ended.
6. The plugin recognises the request that follows because its last `role: "tool"` message holds the id of a known call.
   It resolves that step's calls, and the request's stream carries the rest of the turn. No new prompt is sent.

Further rules:

- The tool messages of the last step are read, and only when the last one answers a known call, because OpenCode
  replays earlier results in every request.
- A user message in the same request, such as a steer or loaded instructions, is sent to Vibe after the running turn
  settles. Only a continuation whose stream is still open sends it. A stream that ended with `tool-calls`, at a call or
  at the turn's end, leaves the message to the continuation those calls bring, even when that turn is already over.
- A second call, or one made while an earlier one is still running, is not refused.
- Refusals and denials cross MCP as `isError: true` results. Vibe drops the text of a JSON-RPC error.
- A turn that fails after its stream ended, as on a rate limit or a child crash, keeps the failure. The request that
  continues it shows what the turn wrote and then fails with it, once. A turn the user cancelled or steered stays
  silent, and a request that also carries a new user message starts its turn instead.
- A result for a call that is no longer parked is discarded. A tool that may have run is never run again.
- A closed connection, an aborted step, the turn's end or dispose fails the park. So does a cancel from Vibe, except as
  set out below.
- A user stop reaches the plugin as `session.tool.failed` with `error.type: "aborted"`, or, for a foreground `shell`
  that OpenCode 2.7.0 stops, as an ordinary failure with `metadata.interrupted: true`. The two are handled alike, and
  the message is never read: Vibe's turn is fenced, and no wake resumes the session.

#### Several calls

- Vibe 3.2.x sends the requests to one stdio MCP server one at a time. A program that awaits several bridged calls
  together therefore reaches the plugin one call after another, each starting when the one before it is answered, and a
  queued call's 60 s counts from when it was queued. `parallel`, below, is how calls run at the same time.
- The stream ends with `tool-calls` when no call it carries is still running and no native call is open. It also ends
  then when Vibe's turn finishes with calls still in the background.
- While the stream is open, or a sibling is still running, a text result is taken from `session.tool.success` and
  answers Vibe at once. A failure or a result with a file waits for the continuation, which carries it whole. A call
  listed in `parallel` is answered from the event whatever it holds, and so is a call beside a backgrounded sibling,
  where the continuation is not due. An image the event carries as a `data:` URI stays an image; any other file is named
  `[attachment: <media type>]`, as the continuation names it.
- The host publishes a declined ask and a dismissed `question` only after the stream ends, so a rejection and a
  `question` call end it at once. So does a call with no event within 5 s (`TOOL_EVENT_WAIT_MS`): a host that reports
  nothing gets one stream per step, resolved by the continuation.
- A declined ask stops the other running calls of the step. They are answered as stopped by that decline, and the turn
  continues.
- A cancel from Vibe (`notifications/cancelled`) on a turn the plugin has not marked as ending is Vibe's 60 s bound.
  A call OpenCode was already given moves to `background` and the turn goes on; a call not yet emitted is dropped and
  never runs. The plugin marks a turn it cancels, steers or disposes before it sends `session/cancel`, and a stop or
  abort fails the parks first, so a cancel that follows one of these is handled as an abandonment.

#### `parallel`

- The plugin advertises one tool of its own, `parallel({ calls: [{ tool, input }] })`, beside any
  non-empty set of host tools, a `hostTools` list included: it runs only tools of that set. A host tool named `parallel`
  takes its place and is an ordinary call.
- The list needs at least one call, each naming an advertised tool other than `parallel`, with an object or no `input`
  and no other field. A name written with the `mcp_opencode_host.` prefix is the same tool. Otherwise the whole request
  is refused with the entry at fault and nothing runs. Vibe checks the schema first and refuses a missing `input`
  itself. There is no maximum.
- Each call is an ordinary park with its own id, card, permission rules and 45 s clock, and all are emitted together.
- A `shell` call whose schema has `background` is handed over with `background: true` and no `timeout`, which would
  otherwise stop the command. An input that already sets `background: true`, or `persistent: true` where the schema has
  it, is left as written, and its start is its result.
- The start of a command handed over this way is not a result. The result is the inbox item OpenCode admits when the
  command ends, matched by the `shellID` the start reported. It is read at `session.inbox.enqueued`, so the step stays
  open for it, and one seen before its start is held until the start arrives.
- The request is answered once every call has a result, or 1 s (`PARALLEL_GRACE_MS`) after the first one, success or
  failure. A call that cannot go to the background holds the reply past that grace until it settles or its 45 s pass.
  A host whose `shell` has no `background` therefore gets one reply with every result.
- Each call is listed in input order as `[n/total] <tool>: completed|error|running|waiting for approval`, followed by
  its content. The result as a whole is not an error, whatever the calls did.
- A command listed as `running` is reported by OpenCode's own message, and the plugin posts nothing for it. Any other
  call listed as unfinished delivers its result later as a wake.
- A completion carried in the reply is committed as a delivered wake id, and the hash of its text is stored with the
  session row. OpenCode still puts that item into the session's next request: the plugin leaves it out of the prompt,
  and a request that brings nothing else starts no turn. The row keeps the newest 256 hashes (`HEARD_LIMIT`).
- The commit happens when the reply is written. Vibe reports the calls inside a `run_typescript` program and nothing
  about the program itself, so the plugin cannot tell whether the model saw the reply. A program that fails, is stopped
  or runs out of its 60 s after the reply does not hand the model what the reply held, and the completion is not sent
  again. The result stays in OpenCode's transcript.
- If Vibe cancels the request, the calls still out go to the background. A result already collected from a tool event is
  posted as a wake, an image in one as `[image omitted]`; a command's completion reaches Vibe as OpenCode's message. A
  wake is text, so an image that finishes after the reply is also omitted.
- OpenCode's session interrupt leaves background commands running. After a user stop, such a command still finishes,
  and its message wakes the session.

#### When a late result arrives

OpenCode takes inbox messages only between steps, and a step lasts until all its tool calls settle. A call this plugin
answers as still running has not settled. A sibling's result posted meanwhile therefore reaches Vibe only after the
slowest call of the step ends. A command OpenCode itself moved to the background has settled its call and does not hold
the step.

#### Approvals and slow calls in `"vibe"` mode

0.6.0 removed that mode; the section below is the only behaviour.

#### Approvals and slow calls

- Vibe abandons an MCP call after 60 s ([mistral-vibe#1692](https://github.com/mistralai/mistral-vibe/issues/1692)).
- OpenCode's prompts are left to the user.
- A single `shell` call whose schema has `timeout` and `background`, and that sets neither `background: true` nor
  `persistent: true`, is handed to OpenCode with `timeout` of at most 40 s (`SHELL_FOREGROUND_MS`); an absent or zero
  value means 120 s to the host, so it is replaced too. At the timeout OpenCode moves the command to its background,
  which settles the call and lets the step end, so OpenCode can deliver messages again. Vibe is told the command is
  still running under its `shellID`, and OpenCode's own message is its one result. The 40 s count from the command's
  start: after a late approval the 45 s answer below comes first, and the later move is not passed on as a result.
- When a command starts after Vibe was already told to wait for it, in a list or alone, the plugin posts a message that
  it now runs and under which `shellID`. OpenCode 2.7.0 prompts the model again after a step with no text and no tool
  call, and the request that follows such a start would otherwise hold nothing for Vibe. When the command's end was
  reported before its start, nothing is posted: OpenCode's own message fills that request.
- A call with no result after 45 s (`BACKGROUND_AFTER_MS`, one clock per call) is answered as still running in
  OpenCode, and the model is told to end its turn. The result arrives later as a wake (§3.9). The number leaves a 15 s margin before Vibe's own
  limit, measured at 60.08 s from the start of the call. Parking the call takes up to 1.9 s of that.
- A call that was not started within 45 s is answered as not started, with a warning. When the step has closed and
  another call of the session is still running, OpenCode can start nothing until that one ends: the answer names it and
  tells the model to end its turn, and the warning says that stopping that call frees the session.
- A `run_typescript` program has its own 60 s budget. When it runs out, the program stops before its next call, but a
  call already running keeps its own time.

| State | Meaning |
| --- | --- |
| `waiting` | not emitted yet: a native call is unsettled, or no request is attached to the detached turn |
| `injected` | OpenCode is running it; its event or the continuation resolves it |
| `background` | answered as still running; one wake carries the outcome |
| `answered` | Vibe has the result from the host's event; the continuation that repeats it is only recognised |
| `resolved` | the result was delivered |
| `failed` | declined, abandoned or never started; Vibe received an `isError` |

- The wake is `<background-result kind="tool" id="…" state="completed|error|rejected|cancelled" tool="…">`, posted
  through `ctx.session.synthetic`. If the host refuses it, one `error` notice says so.
- Call ids are nine random characters followed by `-host-<n>`. OpenCode cuts Mistral ids to nine alphanumerics, so the
  random part comes first. A chat that already contains duplicate ids from an older version is not repaired.
- A declined call is answered `rejected by the user`, followed by what to do next, and the turn continues. The plugin learns of the decline from
  `permission.replied`, not from the message text.
- A call the user stops is posted with `resume: false`, so its result waits for the next prompt.
- A session that ends or a plugin that is disposed loses its background call. One warning names it (`park.lost`).

#### Native Vibe calls

`session/new` reports no tool list, so the plugin sees a native call only when Vibe announces it, and judges it at its
last update:

| Outcome | Result |
| --- | --- |
| refused by Vibe: `tool_denied`, `invalid_tool_call` or `tool_arguments_contract_mismatch` | one failed part, and the turn continues |
| completed, or failed with any other code | the call ran, so the part says what ran and the turn ends with an error |
| asks for permission | rejected without showing the user, and the turn ends with an error |

A native call can run only when something above the environment allows it, such as an agent profile or an organisation's
configuration. `search_tool_functions` and `run_typescript` are exempt (`OPENCODE_META_TOOLS`), because bridged tools
are called through them. So are `self.sleep` and `self.wait`, Vibe's only two `self` tools: each only pauses, and Vibe
announces one a program calls as a call of its own.

### 4.7 User questions (elicitation)

Vibe's `ask_user_question` works only when the client advertises `elicitation.form`. The plugin maps it onto OpenCode's
own question form, so there is no second interface.

#### When it is available

- The child must be talking to its own host: the plugin finds the local OpenCode service and requires its pid to be this
  process. Otherwise the form would go to a database this session's interface never reads. A mismatch logs
  `elicitation.disabled`.
- This is settled for each child, and the next child checks again.
- A runtime that refuses the handshake over the capability is retried once without it. If it closed the connection, the
  retry uses a new child after the old one is gone.

#### Mapping

| Schema property | Form field |
| --- | --- |
| `string` with `oneOf` or `enum` | single choice |
| `array` of `anyOf` or `enum` items | multiple choice, at least one |
| `string` | free text |
| `number`, `integer`, `boolean` | the same type |

- The form's title is the ACP `message`. A field's label is its title, then its description, then its key.
- `metadata.kind` decides which dock shows the form: `question` when every field is a string or a choice,
  `mcp-elicitation` otherwise.
- A URL elicitation is refused, and so is a `string` with `format: "password"`. Nothing is guessed from the wording of a
  question.

#### Waiting for the answer

| Event | Answer to Vibe |
| --- | --- |
| answered | `accept` with the form's values |
| cancelled, or the request was aborted | `cancel` |
| a required field is missing, or a required choice is empty | `decline` |
| the host no longer knows the form | `decline` |

- The plugin follows the host's form events, and reads the form again when that stream ends or fails, at least 400 ms
  apart. A failed read is retried and is never treated as an answer.
- The wait is limited to 30 minutes. That limit, a cancelled turn, a deleted session, a disposed plugin and a lost
  connection all cancel the form.

## 5. Credentials and billing

#### Accounts

- Authentication stays in Vibe. The plugin never reads, stores or forwards a credential, identifies itself honestly to
  Vibe, and has no paid-API fallback of its own.
- The plugin is a bridge: it accepts whatever Vibe accepts. No plan, key scope, account status or identity refuses a
  turn. Vibe runs it or raises its own error, and a credential error is answered with the way to sign in. Spending is
  controlled in Mistral's admin dashboard.
- Vibe takes `MISTRAL_API_KEY` from its environment before `~/.vibe/.env` and the key `vibe --setup` stores
  (`vibe/utils/api_keys.py`, `api_key_sources`), so a variable in the host's environment selects the credential.

#### Allowance

- Before the first prompt of a Vibe session, and after a model change, the plugin reads `account/read`. A read that
  fails or does not answer within 10 seconds leaves no reading, and the turn runs. An abort during the read cancels the
  turn.
- Only the budget view of a `ready` account on a `chat` plan is a usage figure. Vibe reports `budget: null` to an
  organisation member without the `see_org_inference_usage` permission, for a plan with no budget and when its billing
  read fails, and runs the turn itself. A field that is absent or of another type is left out of the reading, and Mistral
  enforces the allowance.
- The read before a prompt starts a new reading. After it, a reading without a usage figure leaves an earlier one in
  place, unless the answer names another plan or `allowPayg` is `false`: that limit only ever uses the last answer.
- `paygEnabled` is followed, not refused: a top-up the owner switched on is billed by Mistral once the subscription
  allowance is spent.
- `budget.usagePercentage` and `budget.resetAt` are read again after every answered turn. The first reading at or past
  100% with the top-up on raises one notice per allowance period. Without a reset date, it is raised once per plugin
  generation.
- A `ready` account on an `api` plan raises one warning per plugin generation: turns may be billed at API rates. It is not
  raised under `allowPayg: false`, which refuses those turns. A model that is not on Mistral is answered `unavailable` and
  raises nothing.
- `paidUsageWarning: false` silences both notices. It never changes what is refused.
- `allowPayg: false` refuses a turn while the last reading is at or past 100%, and names the setting and the reset day.
  A reading whose reset day has passed is refreshed first.
- `allowPayg: false` also refuses while there is no usage figure, because the limit cannot be applied: on an API plan,
  whose refusal says every turn is billed, and after a failed or empty read. A later turn reads the account again before
  refusing.
- The reading comes from the end of the previous turn, so one turn per period can cross the limit, and one turn can run
  after the account changes. A compaction is not a turn, and the limit is not applied to it. The setting is documented as
  an early refusal, not a guarantee.
- With the top-up off, Mistral refuses an exhausted turn itself. The plugin replaces `You're out of Vibe allowance.`
  with a sentence that names the dashboard switch and the reset day. It matches the sentence because the plain rate
  limit has the same code, `-31001`.

## 6. Documented limitations

- Before 3.2.5, Vibe stores the chosen model and level as the user's defaults, so an OpenCode session changes the `vibe`
  command line's defaults ([mistral-vibe#1704](https://github.com/mistralai/mistral-vibe/issues/1704)).
- Vibe writes its logs and migrations to its own home, and reads the user's configuration and hooks from there.
- An assistant answer edited in place is not noticed, because the user messages do not change.
- History too long for the runtime is refused on every request (§3.4).
- A long conversation holds two summaries, because a Vibe compaction is not mirrored into OpenCode (§3.3).
- A fork or undo after a host compaction starts a new Vibe session from a seed (§3.4).
- A steer cancels the running turn. What it streamed stays, and the interrupted answer is not continued (§3.5).
- A plugin reload ends a running turn (§3.8).
- A last delivery that cannot be proven starts a new Vibe session, which loses Vibe's own tool, approval and cache
  state; the warning says the message may already have run (§3.1).
- A model Vibe's catalogue does not describe keeps OpenCode's 200,000-token default window (§3.7).
- Project-level `session.compaction.buffer` had no effect in either of two live workspaces, so automatic compaction
  depends on the model's published limits.
- Deliberate stops (`end_turn`, `cancelled`, `refusal`, `max_turn_requests`) finish with `stop`, and `max_tokens` with
  `length`. OpenCode would show `other` as a provider failure.
- A runtime whose version cannot be parsed runs, but its compactions use the fallback summary (§3.3).

- A native Vibe call cannot be stopped before it starts, because no tool list is reported
  ([mistral-vibe#2036](https://github.com/mistralai/mistral-vibe/issues/2036)). The denylist covers only the tools this
  version knows.
- The user's own MCP servers still start, although their tools are hidden
  ([mistral-vibe#2038](https://github.com/mistralai/mistral-vibe/issues/2038)).
- Each step of bridged calls costs one OpenCode request. A call answered at 45 s delivers its result one turn later, and is lost
  if the session ends or the plugin reloads.
- OpenCode does not see operations Vibe runs without asking (§4.3), and no role is read-only (§4.5).
- OpenCode's `edit` and `write` have no undo per call. Its session snapshots and revert still apply.

Not verified in a live run: the desktop app's notices (§3.10).
