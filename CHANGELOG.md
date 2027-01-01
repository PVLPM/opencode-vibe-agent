# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Reconnect Vibe after changing credentials ([#120](https://github.com/PVLPM/opencode-vibe-agent/issues/120)).**
  Run `/vibe-reconnect` in an idle OpenCode conversation to resume it in a fresh Vibe process on the next turn.
- **Time limits on Vibe's steps.** Starting Vibe, loading a session, changing a setting, an undo or fork, model
  discovery and `/compact` no longer wait forever. A step that reaches its limit ends that Vibe process. Starting
  Vibe, loading and changing a setting are then tried once more, and so is a message whose mirroring `/compact`
  reached the limit: it is prepared again and sent without the mirror. A second limit fails the message, unsent, with
  an error naming the setting. A `/compact` that OpenCode's own compaction asked for is answered with the plugin's
  fallback summary instead, and the next turn continues the saved session in a new process. A summary that reached
  the hook before the limit is still used, and a prompt after a timed-out `/compact` sends the `<opencode-system>`
  block again because Vibe may have finished the compaction. The saved session is kept, and an undo or fork that
  reaches a limit is tried once more in a new process: an undo that already happened is accepted from the saved
  session, and a fork is made again from its parent. A second limit, or a saved session that matches neither, rebuilds
  the conversation in a new Vibe session from the history OpenCode shows on the next prompt, with one warning. A turn
  waiting on a fork can now be stopped, and Stop during a hung undo leaves the undo owed for the next prompt. Set the
  limits in `timeouts` in `vibe-agent.json`; a change applies without a restart.
- **An optional limit on a silent reply.** `timeouts.reply` (default `0`, off) ends a Vibe process that has sent nothing
  for that many seconds during a turn, and fails the message without sending it again. Updates, retry notices,
  permission requests, questions and bridged calls restart the clock; a pending tool call, permission or question
  pauses it, and a command moved to the background does not, unless a `parallel` list still waits for its result. A
  steered turn is still covered when Vibe never answers its cancel. `/compact` is not covered.

### Fixed

- **A model waiting behind a running call is told to stop retrying.** It was told to call again, which could not work
  until that call ended. The warning now says that stopping the running call frees the session.
- **A turn that fails after a tool call is no longer an empty success.** A rate limit or a Vibe crash at that point
  ended the reply with no error, also for the agent that started a Vibe subagent. The next request now fails with it.
- **A tool bridge that fails to connect no longer refuses every later turn.** That turn is refused with the cause, and
  the next one starts a new Vibe process.
- **A dropped bridge connection no longer costs a session its tools.** Every later call was refused.
  The next turn now continues the same Vibe session in a new process, also when the bridge process itself died.
- **A busy plugin no longer leaves a Vibe session without tools.** The tool bridge gave up on the tool list after 2 s,
  while the log still said the tools were bridged. It now waits up to 20 s.
- **Stopping a running command now stops the turn.** OpenCode reports a stopped `shell` as a failed command rather than
  as a stop. The turn stayed open, and about a minute later the session started again by itself and could run the command
  again.
- **A message Vibe may not have received no longer ends the conversation.** Every later message was refused. The next
  one now checks Vibe's saved session: a message it holds is continued from, an unread one is sent together with the new
  one, and when neither shows, the conversation moves to a new Vibe session built from the history OpenCode shows, with
  a warning that the earlier message may already have run.

## [0.6.1] — 2026-12-31

### Fixed

- **A login inside a URL no longer reaches an error message or the log (#116).** `https://user:password@host` was
  printed as it was. Everything before the `@` is now `[redacted]`, because a key can also stand in the user's place.
- **AWS, Google, GitHub, GitLab and Slack keys are redacted by their prefix (#116).** Before, a key shorter than 32
  characters was shown unless a word such as `token` stood before it.
- **A command that has already finished is no longer announced as running (#117).** When a command started late, usually
  after a late approval, and finished at once, the model could be told that it had just started.
- **A failed model discovery names the Windows file it could not open (#116).** A long file name looked like a key and
  was redacted. A name that is one unbroken run of 32 or more letters and digits shows its first four characters.

## [0.6.0] — 2026-12-30

### Removed

- **Breaking: `toolMode: "vibe"` is gone (#114).** The model always works with OpenCode's tools, under OpenCode's
  permission rules. A configuration that still says `"vibe"` loads and raises one warning. What to do:
  - delete the `toolMode` setting from `vibe-agent.json` and from the plugin options;
  - set up the skills and MCP servers you used in Vibe in OpenCode;
  - check your OpenCode permission rules, which now decide every file, shell and web call;
  - if you set `hostTools`, note that the list is the model's whole tool set, so add every tool it needs or delete it.
- **Asking about one of Vibe's own tools.** A request from a Vibe sub-agent, which it does not announce, used to be
  put to OpenCode's rules. It is now refused like an announced one (#114).

### Added

- **The model can run several OpenCode tools at the same time (#107).** The plugin offers a
  `parallel` tool that takes a list of calls. OpenCode runs them together, each with its own card and permission rules,
  and the list is answered in the order given. A command that sets `persistent: true` (OpenCode 2.7.0) is left as written
  and not waited for. Where the host's `shell` takes `background`, a shell command in the
  list runs in OpenCode's background: the reply comes with the first result, and each command still running reports
  in a message of its own. A user stop does not stop those commands. If the model's program fails, is stopped or runs
  out of time after the list was answered, the model does not get the results that reply held; they stay in OpenCode.
  A tool name may carry its `mcp_opencode_host.` prefix. An entry with arguments beside `input` is refused.

### Fixed

- **The guide no longer says every subagent waits for its background commands.** Only OpenCode 2.6.0 and later do; on
  2.4.2 to 2.5.1 the parent gets an early report first (#111).
- **The model is told which background jobs are still running after a compaction.** OpenCode 2.7.0 lists them in its
  checkpoint, which a continuing Vibe session was not sent, so it could forget a command or start it again (#114).
- **A background result folded into a compaction is now recorded as delivered.** Its notification stayed pending, and
  after a plugin reload the session's idle process was never ended (#114).
- **OpenCode 2.7.0 no longer tells the model that its response "had no visible output" after background work.** The
  plugin ended some steps empty, and the model took OpenCode's reminder for a complaint and could run everything again
  (#114).
- **A message sent while a slow tool is running is answered.** A steer or a background result that arrived with one
  call's result could be sent to Vibe after that stream had closed, when a later call ran past 45 s: the answer was
  lost. It now goes with the request that carries the slow call's result (#114).
- **A tool result is no longer lost when Vibe gives up on the call (#107).** A call that waited behind another could
  pass Vibe's 60 s limit: the turn stopped, and the command's result never reached the model. The
  turn now goes on and the result arrives as a new message.
- **A turn no longer fails when the model pauses.** Vibe announces `self.sleep` and `self.wait` as calls of its own,
  and the plugin ended the turn as if a switched-off tool had run (#114).
- **On OpenCode 2.7.0 the model knows how to read a web page again.** That release replaced the `webfetch` tool with
  `fetch` inside `execute`, and Vibe's own `web_fetch` is off. The session's opening note now gives
  the call, unless your rules deny `webfetch` (#111).
- **The model now knows what to do when OpenCode's model lookup is hidden (#109).** A permission rule that denies
  `opencode_models` makes OpenCode answer `Unknown tool`. The `subagent` instructions now say so and tell the model to ask
  you for the exact model ID. `docs/TROUBLESHOOTING.md` covers the error, and why a subagent can have more or fewer
  tools than you expect (#108).

### Changed

- **A call to an OpenCode tool is no longer refused while another one is still running (#107).** The
  model could not start a tool while an earlier call was waiting for approval or still running. Each call now has its
  own 45 s limit, and results come back as their own messages. A text result also returns to Vibe as soon as OpenCode
  publishes it.
- **The text the model reads is shorter and written for small models.** The session's opening note, the `parallel` and
  `subagent` descriptions, the bundled skill and the plugin's replies give one instruction per line or sentence, with
  programs that run as written. The skill adds how to stop a background command (OpenCode 2.7.0) and when to use
  `persistent: true` (#114).
- **A long shell command no longer holds up the session.** A foreground command still running after 40 seconds moves
  to OpenCode's background, and its result arrives as a new message. Before, your next prompt and other late results
  waited until it ended (#114).
- **Built and tested against the OpenCode 2.7.0 packages.** OpenCode 2.4.2 is still the oldest supported version (#111).

### Thanks

@martinderm for reporting the refused tool calls (#107), the subagent tool sets (#108) and the hidden model lookup (#109).

## [0.5.5] — 2026-12-28

### Fixed

- **A sign-in refusal from Vibe now tells you to run `vibe --setup` (#103).** Vibe 3.2.8 and newer can answer "Sign in
  to Mistral to continue.", which the plugin passed on without saying how to sign in, and a saved session that could not
  be reopened for that reason told you to start a new OpenCode session. The plugin now recognises the refusal by Vibe's
  error code.

### Thanks

@br4vesirrobin for reporting the refusal and writing the fix (#103).

## [0.5.4] — 2026-12-28

### Changed

- **The README is a short introduction.** Settings, usage and troubleshooting moved to `docs/CONFIGURATION.md`,
  `docs/USAGE.md` and `docs/TROUBLESHOOTING.md`, which ship in the package.
- **A `MISTRAL_API_KEY` in your environment now reaches Vibe, and may lead to API billing.** Vibe uses it instead of
  your `vibe --setup` sign-in, whether it comes from OpenCode's environment or the `env` setting, and a key for an API plan
  is billed at API rates. To keep using your subscription, unset the variable before starting OpenCode, remove it from the
  `env` setting and from `~/.vibe/.env`. `"allowPayg": false` also refuses turns on an API plan.
- **The plugin accepts whatever account Vibe accepts.** It no longer refuses a plan, key scope or account status, and no
  longer checks your identity; Vibe reports its own errors. Set spending limits in Mistral's admin dashboard. When Vibe
  runs on an API plan you get one warning, which `"paidUsageWarning": false` in `vibe-agent.json` turns off along with the
  used-up allowance warning.
- **`"allowPayg": false` refuses when there is no usage figure**, which includes API plans, models that are not on
  Mistral and account reads that fail.

### Fixed

- **A message is no longer refused at the first failed save of the model choice (#98).** Every `vibe-acp` process shares
  `config.toml`, and on Windows Vibe cannot replace it while another process is using it. The plugin now sends the
  choice again, up to four more times within about a second. A `config.toml` that stays unwritable, such as a read-only
  one, is refused as before.
- **Team plan accounts can use the plugin**, including an organisation member without permission to see usage, for whom
  Vibe reports none: Mistral enforces the allowance.

### Thanks

The Reddit user who reported that the Team plan was refused, for the report.

## [0.5.3] — 2026-12-25

### Added

- **The `env` setting in `vibe-agent.json` passes environment variables to `vibe-acp` (#75).** A desktop app or a
  background service may not inherit the variables your shell sets, such as `VIBE_TOKEN_STORE`, which can end in a
  "Sign in to Mistral" error. The setting is read from that file only, never from a project's `opencode.json`. Thanks to
  @d1-myst, and to @GDWhisper, whose dsh-ntr has the design it follows.

### Fixed

- **A second OpenCode process no longer reverts a session (#76).** With the desktop app and the background service on
  one database, a process kept using the Vibe session it remembered, could miss the other's answers and wrote its own
  stale row back. Each turn, compaction, fork and undo now re-reads the row and follows it when another process
  changed it. If the other process still has that session open, the conversation continues in a new Vibe session with
  its visible history, and a warning says so. While the other process is still answering, the message is refused.
  Turns running at the same moment in both processes are still not coordinated. Thanks to @chromaticsequence for the
  report.
- **Cancelling a session's first prompt no longer produces a restart notice.** When the prompt was stopped before it
  was sent, the next turn said the visible history had been re-sent although Vibe never had one.
- **Overlapping undos are applied in the order they happened, and an undo that cannot be applied falls back to a
  fresh session.** A staged undo could replace an older committed one still waiting, and a second committed undo
  replaced the first, so Vibe's journal was cut at a position computed from a different history and could keep
  messages OpenCode no longer showed. Waiting undos are now applied oldest to newest, each with its own context
  snapshot, and when one cannot be applied the later ones are left uncut and the next request reseeds the visible
  history in a new Vibe session.
- **Compaction and fork no longer bring back undone messages (#92).** While an undo has not been applied to Vibe's
  history, a compaction is answered with the deterministic summary of what OpenCode shows, and a fork starts from the
  visible history as plain text.
- **A tool note no longer claims to replace instructions Vibe still holds (#88).** After an undo or a plugin restart,
  a request with no system message could send a note saying it replaced the earlier block, which the model could read
  as withdrawing OpenCode's instructions. The `system.resent` log line names an undo as `rewound` and reports whether
  the block claimed to replace one.
- **A cancelled turn no longer says the history was re-sent (#89).** The restart notice appears only when the prompt
  is sent to Vibe.
- **A background result carried by a cancelled turn is recorded as delivered (#91).** When Vibe's replay proved the
  prompt had arrived, its notification stayed pending, so it could be offered again and kept the session's `vibe-acp`
  process from being retired.
- **A background result lost to a compaction no longer keeps an idle `vibe-acp` process running (#90).** It stays
  pending, so a request that still carries it delivers it. This needs the compaction to be run with a `vibe-agent`
  model.

### Thanks

@d1-myst for the `env` setting (#75), @GDWhisper for the design it follows, and @chromaticsequence for reporting
sessions reverting between two OpenCode processes (#76).

## [0.5.2] — 2026-12-25

### Fixed

- **A turn with several bridged tool calls no longer fails or drops its follow-up.** When more than one host call
  shared a turn, each continuation could try to deliver the same pending message, such as dynamically loaded
  instructions, and the duplicate attempt failed the turn with "this request adds no user message to the conversation".
  The turn could also finish before the follow-up reply arrived. Only the continuation that still owns the stream
  delivers pending messages, and the turn's finish is held until the follow-up decision is made, so each message is
  delivered once and the reply reaches the stream.
- **Reopening a Vibe session no longer fails because the tool bridge did not say hello (#69).** Vibe caches MCP tool
  descriptors by command line, so a `session/load` or idle reopen after the first open in the same plugin generation
  skipped spawning the bridge and the turn was refused after the hello wait. Each session declaration now carries a
  fresh nonce in its arguments, so Vibe starts the bridge and the session reopens normally, at the cost of one extra
  discovery and bridge spawn per open.
- **Host call ids no longer repeat after a plugin reload (#77).** A reload reset the counter, so a new bridged call
  reused an id the session already contained and a result could be matched to the wrong call. Each id now starts with
  nine random characters followed by `-host-<n>`, which keeps them distinct through OpenCode's Mistral-family
  normalisation and across reloads; late results with the older `host-N` ids are still recognised. Sessions whose
  history already contains duplicate ids are not repaired and need a new session.
- **A session whose saved Vibe journal can no longer be replayed is replaced instead of refusing every later turn.**
  After a cross-provider model move, Vibe can reject every `session/load` of that session with `cannot be reconfigured
  after session creation`, and the chat stayed refused forever. The turn now starts a new Vibe session seeded with the
  visible history and warns that it was replaced and why; a session whose last delivery is still unproven keeps its
  refusal.
- **A second undo while a turn is still settling or an earlier undo is being applied is honoured (#80).** A committed
  revert that arrived during either was ignored and the conversation could stay on the wrong history; a revert behind a
  running turn also held up branch events for every other session. The latest revert is now queued behind the active
  work and applied before the next prompt is planned, and only an idle session's revert is awaited. A turn with a
  parked bridged call keeps the fallback restart.
- **Undoing a message no longer makes Vibe forget OpenCode's instructions.** A native undo removed the Vibe journal
  entry that carried the `<opencode-system>` block while the plugin still tracked the block as delivered, so the next
  prompt sent none and Vibe ran without OpenCode's instructions or the note on how to reach its tools. A successful
  undo now forgets the tracked block, so the next prompt that can carry it sends it again; a lineage restart forgets
  it as well.
- **A request with no system message still learns how to reach OpenCode's tools in `"opencode"` mode (#72).** That
  block is the only place a session is told to call tools through `run_typescript`, so a bare request ran with no tool
  instructions. Such a request now seeds a block holding the plugin's note alone, while `"vibe"` mode renders as
  before; a note-only block is tracked for later changes and compactions, and never replaces a block carrying
  OpenCode's instructions.
- **The tool bridge now gets 10 seconds to say hello, and a cancelled turn or form ends the wait at once (#68).** A
  slow or busy machine could exceed the previous 2-second wait and refuse a turn even though the bridge came up
  moments later; the wait now also stops immediately on cancel, stop, disposal or process exit, and a late hello
  clears the refusal for the next turn. A turn or elicitation form cancelled before its listener was attached, for example while
  an undo was still being applied, is now actually cancelled instead of sent.
- **An already delivered background notification no longer refuses the whole turn (#71).** A request that still carried
  a delivered notification id failed every turn in the session; the id is now dropped from the request, noted once,
  and the rest of the turn runs. After a reload, a pending notification the request carries is committed when Vibe
  accepts the prompt, and a request's own message ids now travel with it so overlapping requests cannot record each
  other's notifications; with the bridge on the `wakes` option is written for every request.
- **A cancelled turn that owed a restart after an undo still restarts on the next turn.** If removing the stored
  session record failed during that cancelled turn, the next prompt continued the old Vibe session instead of
  restarting it. The owed restart is now kept across that failed removal.

### Thanks

@Johannbr for delivering pending messages on the active continuation (#66); @martinderm for the bridge descriptor
nonce on reopen (#79); @rorotheworld for host call ids across reloads (#78, #77) and queueing a revert behind a
settling turn (#81, #80); @d1-myst for recovering a poisoned journal (#74); @Lauri-Nomme for seeding the note when a
request carries no system message (#73, #72), and for reporting the missing bridge on reopen with a first fix (#69,
#70); @BerwanGus and @FNXDOOM for reporting the short hello wait (#68) and the refused notification turns (#71).

## [0.5.1] — 2026-12-18

### Fixed

- **A bridged tool is reached from `run_typescript` in the default `"opencode"` mode.** Vibe refuses a top-level call
  named `mcp_opencode_host.<tool>` with `unsupported top-level tool`, and 0.5.0's note asked the model for that call, so
  OpenCode's tools were unreachable there. The note now writes the form that runs — awaiting
  `tools.mcp_opencode_host.<tool>(…)` in an `async function main()` — names each bridged tool with the Vibe builtin it
  replaces, and says a program has 60 s. Vibe still lists `read_file`, `write_file`, `edit`, `bash` and `skill` of its
  own, every call to one is denied, and `search_tool_functions` and `run_typescript` stay beside them and run; the
  catalogue's loader line and the bundled skill carry the same call, with the `{ id }` the loader takes.
- **Discovery leaves your Vibe model as it found it.** Loading Vibe's remote catalogue writes the `model` config option,
  and Vibe persists whatever that write names as your own default, so a refresh moved it every time; the load now
  repeats the value `session/new` answered for `model`, which is a no-op for that configuration. A model entry that
  names no thinking levels is still switched to for them, and the discovery session is returned to the model it opened
  with over ACP before teardown, armed before the switch so a step that throws restores it too. A restore the runtime
  refuses is one `discovery.restore` warning beside a catalogue that is served anyway, or a sentence riding the
  `discovery.failed` line when discovery itself failed.
- **A session continued in vibe-agent no longer re-sends the turns another provider answered.** A seed renders
  the whole prompt, but the ids it recorded were cut at the stored history's last user message, so a prompt whose own
  message the host had not stored yet recorded none of the foreign answers it had just rendered, and the next request
  read them as new history: a catch-up when the last delivered user message was still there, the whole transcript again
  when it was not. The seed's edge is the prompt's last user message, not the history's.
- **A first start with an empty cache publishes the models discovery found.** The refresh handed the transform the list
  it was replacing, so a cold start registered a provider with no model and said nothing — no failure line, no
  `catalog.empty`, no notice — and `/vibe-refresh-models` named a model the provider did not hold until the next
  process. The flight now hands the transform the discovered catalogue before the reload, and a write that failed
  restores the list that was there, so the next flight measures the same change and republishes it.
- **A removed session directory no longer crashes OpenCode.** A `vibe-acp` spawn whose working directory was gone
  surfaced as an uncaught `uv_spawn ENOENT`; a directory that is not there is now refused before the spawn, with one log
  line naming the directory and the reason, no spare is warmed for it, and a turn there fails with a sentence naming it.
- **The desktop notice plugin declares the capability its server call needs.** `plugin.toml` declared `"servers"`, which
  covers only server-source registration and switching, so OpenCode's default-deny refused the window half's
  `Server.RpcAsync` replay; it now declares `"server-write"`, the capability contract 1.21 requires for that call.

### Added

- **The model catalogue refreshes while OpenCode runs.** A background tick discovers again every six hours from
  activation, through one flight that a second trigger joins instead of starting a runtime beside it; a
  `Model unavailable: vibe-agent/<id>` session error starts the same refresh, so the resend after it finds the model,
  and a reload that failed after the row was written is owed and repaid by the next refresh rather than left until the
  next process. `/vibe-refresh-models` runs it on demand and answers in one line — the model ids added or removed,
  `no change`, or the line a failed discovery wrote — as a notice on the surface that is running.

### Changed

- **Built against OpenCode 2.6.0.** `@opencode/plugin`, `@opencode/client` and `@opencode/schema` move from the 2.4.2
  pins to 2.6.0, and the 2.4.2 floor stays: nothing the plugin imports is new in 2.6.0, it calls no host
  `tools.shell()`, and it reads no return value from a command's `execute`, so 2.6.0 shortening the shell result and
  returning `void` there never reaches it.
- **The desktop notices are a Psychoscript plugin, the format OpenCode 2.6.0 reads.** `exports["./gui-experimental"]`
  points at `src/gui-experimental/plugin.toml` and the window half it names, `init.js`, and the legacy CommonJS bundle
  is gone; a warning or an error still shows once per id as a toast, with the system notification the host raises while
  the window is not in front, and an `info` notice stays a log line. A desktop app of 2.4.2 through 2.5.x reads only a
  CommonJS bundle from that subpath, so there this package loads no notice and the TUI is where they appear.
- **A `limit.context` of your own overrides the window this provider publishes.** The window still comes from Vibe's
  catalogue file, because ACP publishes none, and a model missing from that file keeps OpenCode's 200 000 default; the
  override is how a model the catalogue does not list gets its real window, verified live on 2.4.2 and 2.6.0, and the
  output limit it publishes is kept.
- **The `<available_skills>` rewrite matches the block's structure.** The loader sentence goes in at `<available_skills>`
  wherever the host's own prose sits, so a reworded catalogue is still pointed at the bridged `skill` loader, and a
  2.6.0 MCP entry's `<server>:<skill>` name — the server's `/` escaped as `%2F` — comes back byte for byte. The
  replacement ends in `call`, which keeps the host's sentence grammatical.
- **`opencode run`'s follow-up after an interrupted turn proceeds on OpenCode 2.6.0.** A 2.4.2 CLI posted nothing
  after one and waited; on 2.6.0 the follow-up proceeds and `session/load`s the session, so that limitation is gone.
- **Known limitations are grouped by who can lift them.** *Waiting on Vibe*, *Waiting on OpenCode* and *By design or in
  this plugin* separate what an upstream release fixes from what this package decides and what your own configuration
  settles, so a limit is looked up by who owns it.

## [0.5.0] — 2026-12-17

### Changed

- **Vibe's own tools are off by default.** The new `toolMode` option defaults to `"opencode"`: every tool a turn calls
  is one of OpenCode's, bridged into Vibe's loop as an `mcp_opencode_host.*` tool, so OpenCode's renderers, permission
  rules, question dock, background jobs and subagents apply to what the model does. Vibe's own tools stay registered and
  are denied per call; a native call that runs anyway stops the turn. **An install with no `toolMode` switches on
  upgrade**; `"toolMode": "vibe"` (the plugin option, or the key in `vibe-agent.json`) restores the 0.4.6 tool set.
- **`"opencode"` mode takes the tools from your Vibe home out of the session.** Six environment levers on the
  `vibe-acp` child switch off Vibe's own tools, skills, subagents, background processes and connectors, and its
  catalogue filter keeps only the bridge, so the session's tools are the ones OpenCode passed that request. The MCP
  servers you configured in Vibe's own home are not switched off by any of those levers — they still start and connect,
  because `VIBE_ENABLE_MCP` is never set to `false` (it would remove the bridge) — and only their tools are withheld; a
  server that fails to connect still reports it. The connectors and skills you configured there do not load.
- **`"vibe"` mode bridges `glob`, and `list` when the host offers it.** Vibe has no equivalent for either, so with
  `hostTools` at its default a host's `glob` is advertised, as is a tool named `list`. OpenCode 2.5.1 has no such tool
  — the c6 live run bridged `glob, question, skill, subagent, execute` — so the name is inert until a host provides it.
  Nothing else about that mode's tool set changed; `hostTools` is still on there and an explicit list is still an
  allowlist.
- **An explicit `hostTools` list is the whole tool set under the new default.** With no `toolMode` set, a list written to
  add a tool to Vibe's own now narrows the session instead: a tool it does not name cannot be called at all, so a 0.4.x
  list silently removes `read`, `shell` and the rest. Activation says so in one warning and names `"toolMode": "vibe"`
  as the way to keep 0.4.x behaviour.
- **A `hostTools` value the mode cannot use is one warning, not a failed activation.** A name that Vibe already has (in
  `"vibe"` mode), an entry that is not a string, or a value that is not an array is reported and the key is read as
  absent, so the rest of the plugin still activates.
- **The seed's note names the bridged tool for each Vibe builtin, and the forwarded skill catalogue names the bridged
  loader.** An `"opencode"` session runs none of Vibe's tools, but the note named only the bridged set and forwarded
  OpenCode's `<available_skills>` catalogue untouched: its sentences and its "use the `skill` tool" wording pointed at
  a tool that child does not have, and a model reaching for `bash`, `read_file` or `skill` was never told the call it
  could make instead. The note now maps each builtin the request offers a replacement for to that bridged tool, and
  says Vibe's own tools do not exist there; under `<available_skills>` and in the catalogue's own wording, the loader
  is named from the same bridge prefix, so a renamed bridge cannot leave text naming a tool that does not exist.
  `"vibe"` mode forwards the block untouched.
- **`shell` carries no timeout advice from this plugin.** The model reads OpenCode's own description: the call runs in
  the foreground under OpenCode's timeout, and OpenCode moves it to the background on its own terms, so the seed no
  longer asks for a `timeout` below 45000 ms.

### Added

- **`toolMode` option and settings key.** `"opencode"` or `"vibe"`, read from either place, with the file winning. One
  `vibe-acp` child serves one mode, and there is no fallback: a mode that cannot serve a turn refuses it, naming the
  cause (`hostTools` off, no JavaScript runtime for the bridge, or a bridge that never said hello after `session/new`)
  and the other mode.
- **A 45 s answer instead of a lost turn.** Vibe abandons a bridged MCP call 60.08 s after it starts, measured, and the
  turn does not survive that. In `"opencode"` mode a call with no result 45 s in is answered as still running in
  OpenCode, and its real result arrives later as one `<background-result kind="tool" id="host-N" …>` wake. An ask is
  OpenCode's own, per call: a decline returns `rejected by the user` and Vibe's turn continues, and a call the user
  stops leaves a `cancelled` result for the next prompt. Each bridged call costs one OpenCode request.
- **Every synthetic background result wakes the session, in both modes.** A shell command OpenCode moved to the
  background, a subagent, a code-mode job, a generated image or video all reach Vibe as the `<background-result …>`
  message they are, where 0.4.6 delivered only a subagent's.
- **The `<opencode-system>` block is sent again when it changes or after a compaction.** OpenCode applies the agent's
  role and instructions on every request, so a session whose block changed — a different agent, different instructions,
  a different skills catalogue, this plugin's own note naming a different set of tools — receives the current block
  ahead of the user input, opened with `This block replaces the earlier one sent in this session.`. A compaction this
  plugin performs, one it mirrors at the next turn, and Vibe's own (reported as its compaction checkpoint) all earn the
  same re-send, because the context no longer holds the earlier copy. The tools the note names are sorted, so a host
  that reorders them is not a change; the record is memory only, so a plugin restart sends one block and claims
  nothing about replacing it.

### Fixed

- **A native Vibe call the runtime refused before running it no longer ends the turn.** The verdict read only
  `tool_denied`, so a call that failed Vibe's own argument check — a disabled-mode `skill` whose name its catalogue does
  not hold, which comes back as `invalid_tool_call` — was taken for a call that ran: the turn was fenced and the session
  error blamed a configuration override that was not there. All three codes Vibe calls a refused call
  (`tool_denied`, `invalid_tool_call`, `tool_arguments_contract_mismatch`) now leave one failed part and the turn
  continues, as a model's wrong guess should.

### Known limitations

- In `"opencode"` mode, a model still reaches for one of Vibe's own tools about once a run. That call is refused
  before it runs, leaves one failed part, and the turn continues with the bridged tool.
- A runtime that sends no compaction checkpoint gives no notice of Vibe's own compaction, so the `<opencode-system>`
  block is not re-sent after one.
- In `"opencode"` mode, the `<available_skills>` rewrite matches OpenCode 2.5.1's `skill tool` wording. A host that
  rewords it leaves the catalogue naming a tool the session does not have, and a call to Vibe's own `skill` costs one
  failed part.

## [0.4.6] — 2026-12-15

### Fixed

- **A uv-installed Vibe is no longer reported as missing `cryptography.exceptions`.** The health probe resolved the
  interpreter named by `vibe-acp`'s shebang to its real path; in a uv tool environment that is the base interpreter,
  which does not read the venv's `pyvenv.cfg` and cannot see the tool's site-packages, so the probe failed on a healthy
  install and raised the reinstall notice. The probe now runs the interpreter exactly as the shebang names it —
  canonicalising only to validate it — so a healthy venv passes and one that really lacks the module still gets the
  notice. The Windows uv trampoline keeps using its embedded shebang.
- **A parked bridged call no longer ends the step before a parallel native call's result.** When one Vibe step called
  a native tool and a bridged host tool at once, the park injected the host call and finished the stream while the
  native call was still running. OpenCode settled that step without the result its provider-executed call promised
  (`Provider did not return a tool result`), and the result then arrived in the next step for a call it had never
  announced (`Tool result before call`). A park now waits for every native call the step already announced, emits
  their results in that same step, and ends only after the last one settles; an interrupt during the wait abandons the
  park without a host call, and a second park is still refused.
- **The in-flight marker keeps a hash of the text it dispatched, never the text.** A seed wrote the whole transcript
  into the session row before its prompt left, and an ordinary turn wrote its own message text, so the row carried
  message text the storage contract says it never holds and each prompt paid for a large write. The marker now stores
  `sentHash`, and recovery compares the replayed message against it whenever it is present — which is what proves a
  checkpoint, or a catch-up prompt whose prefix no message reproduces. Rows written by 0.4.5 with the text are hashed
  when read and lose the text on the next write.

### Thanks

@JeromeL-d474l7157 for the uv-install report and the reproduction behind the interpreter fix.

## [0.4.5] — 2026-12-15

### Added

- **The host tools a Vibe session received are written when it opens.** The bridge advertises whatever that request
  passed, so the set is per session and a subagent's can be narrower than the root's. One `info` line —
  `tools.bridged <sessionID> <names>`, or `(none)` — in `opencode-vibe-agent.log` is now that reading, and the README
  says a subagent session can carry fewer host tools than the one that started it.

### Fixed

- **A checkpoint OpenCode applied continues the Vibe session instead of restarting it.** The plan required a witnessed
  checkpoint to have swallowed user messages or to be followed by an ask; one produced by the background precompute
  covers exactly what Vibe was delivered, matches neither, and the turn used to start a fresh session. It now continues,
  and the checkpoint itself is what the turn delivers when nothing follows it. Where a restart is still owed, the log
  says why the checkpoint could not be placed — `compaction.unplaced` with `reason` `unverified`, `reverted`, `foreign`,
  `not-witnessed`, `lineage-moved` or `not-extended` — and a checkpoint this session already delivered is not reported
  again on the turns that follow it.
- **A summary the compaction hook captured is keyed by what a message says.** `messageKey` hashed the host message's
  whole `content`, so a request whose parts carried different metadata — part ids, provider options — read as a new
  message, the held summary went unused and Vibe could be asked for a second `/compact` over one lineage. The key is
  now the role and the lines the message renders to.
- **The session queue is no longer released while a cancelled `/compact` is still running.** When Vibe answered with
  summary text before the hook's interrupt, the captured summary returned at once: the queue opened under a command
  still in flight, a turn behind it could meet the orphan-refusal backoff, and the command's trailing updates were read
  by no capture. The queue body now waits for the cancellation to settle, retires a child that ignores it at the
  containment bound, and uses the summary that already arrived.
- **A Vibe session held by another live process is named as that, not as a lost log.** `session/load` answering
  `Session is already open` matched none of the phrases the refusal looked for, so it was reported as a session whose
  journal had been removed. The busy pattern now covers that wording, and the refusal names the other owner as what has
  to be closed before a retry.
- **A picture the prompt could not send names the file and the reason.** One `warning` per dropped image per prompt: an
  unsupported type, an invalid payload, the 10 MiB limit, or the eight-block limit for one prompt. The session remembers
  what it named, so a later turn that re-sends the same history says nothing again, and the transcript's
  `[attachment: …]` label is unchanged because the lineage hash covers it.

### Thanks

@martinderm for the two host-ergonomics reports behind the `Session is already open` wording and the bridged-tool log
line, and for the rejected-image note that became the per-drop warning.

## [0.4.4] — 2026-12-15

### Fixed

- **A Vibe install missing `cryptography.exceptions` is named at activation.** Vibe's MCP client imports that module;
  when it is absent, every MCP server is isolated, including this plugin's host-tool bridge, while Vibe's own turns
  still run. The plugin now probes the interpreter its launcher names and raises one `error` notice with the reinstall
  command, instead of leaving a session without tools and no explanation. The probe is bounded; a missing interpreter,
  a timeout or an unrelated failure stays silent, so it cannot warn about the wrong thing.

- **A Vibe sub-agent's tool ask reaches OpenCode.** Vibe does not stream a sub-agent's tool calls, so the permission
  request is the only place the invocation appears. The relay used to require a streamed announcement and refused the
  ask, which surfaced as `tool_denied` inside `agents.spawn`. It now maps the `rawInput` and `_meta.tool_name` on the
  request once the session check passes; an ask with neither is still refused.

## [0.4.3] — 2026-12-15

### Added

- **OpenCode's "Allow always" now works on a relayed Vibe permission ask.** The host only shows that answer, and only
  persists anything for it, when the request carries a non-empty `save`; the relay sent none, so every repeated ask —
  the same shell command, the same outside-directory read, the same unmapped Vibe tool — was a new prompt and the only
  workaround was a hand-written `permissions` rule. Each assertion now carries the check's own resources as `save`, so
  "always" writes the project rule the prompt shows: a resource holding a rule wildcard (`*` or `?`) saves nothing and
  offers no "always", because persisting it would grant more than the prompt named — the host takes the same position
  for a shell command it cannot analyze — while an `external_directory` glob is saved as that glob. The answer to Vibe
  is unchanged: still the unique `allow_once`, so an approval never rewrites `~/.vibe/config.toml`.

- **OpenCode's checkpoint now carries Vibe's own compaction summary.** The provider-scoped `compaction` hook sends
  Vibe's `/compact` in the existing session and reads the summary from the completed tool call whose `toolCallId` matches
  its start update, so OpenCode stores that summary and no compaction model call is made. `agents.compaction.model`
  stays unnecessary. A child the idle timeout retired is reopened through the normal `session/load` path and compacted,
  and an interrupted hook sends `session/cancel` and answers deterministically instead of leaving Vibe compacting for a
  caller that is gone; a child that ignores the cancel is retired after the containment bound, so the session queue is
  released. OpenCode's background precompute also runs this hook; while that checkpoint is still held and the request
  still opens with the history it covered, a later request reuses the summary — extended with its newer asks — rather
  than compacting a Vibe history that is already compacted. A turn that delivered newer history gets its own compaction,
  and a request whose history the host replaced with the checkpoint is answered from its own text. A live turn, a failed
  `/compact` and an empty answer keep the deterministic fallback, and each says what happened without reporting an empty
  summary. A checkpoint the hook served is not compacted a second time at the next turn.

### Changed

- **The runtime floor is `vibe-acp` 3.2.2.** 3.2.0 and 3.2.1 finish `/compact` with a length-only detail, so they can no
  longer serve OpenCode's checkpoint from Vibe's summary. They resolve as outdated through the existing placeholder
  model (`vibe-agent/vibe-outdated`), whose reply names `uv tool upgrade mistral-vibe`; activation still succeeds and
  the rest of the plugin is unchanged.

## [0.4.2] — 2026-12-09

### Added

- **A session's spend is measured and shown, in USD, in the prompt footer.** Vibe prices every turn itself and reports the
  session's cumulative charge, which OpenCode cannot take from a provider: publishing a rate instead would state a figure
  several times too low, and inflating the counters to make it add up would corrupt the context meter. So the plugin adds
  the runtime's own reading up itself — a reading at or above the last adds its rise, and a reading below it is a meter
  that restarted — and shows the total as `Vibe ≈ $0.42` where the footer already names the model, the path and the context
  meter. A runtime that reports no charge is reconstructed from Vibe's counters at models.dev's Mistral price; a
  `-vibe-free` model shows the `$0.00` it costs, and a model with no published price shows nothing rather than a guess.
  The figure is kept with the session, so it survives a restart. The desktop app shows nothing yet: its pill takes plain
  data, but this package ships no build step and registers no pill.
- **A title bridge, so a Vibe session is named without a second model.** The provider-scoped `title` hook answers
  OpenCode with a deterministic first-line fallback and sets `SessionTitle.result`, so no title model call is made and
  `agents.title.model` is no longer needed for this provider. Vibe's later `session_info_update` title replaces that
  fallback while the session still carries a title this plugin wrote; a user's rename, and a `title` request aimed at
  another provider's model, are never overwritten. OpenCode publishes a hook's result only after the hook returns, so
  the offer carries every title the plugin owns — the hook's own answer and the last Vibe title it applied — and the
  next Vibe title is still adoptable when Vibe names a session inside that window.

### Changed

- **A Vibe model now publishes the output cap OpenCode's own catalogue states for it.** ACP and Vibe's catalogue both
  describe a model's window and neither describes an output cap, so every Vibe model claimed OpenCode's generic 32 000
  and a long answer could be cut short by a number nothing published. The provider transform now reads the `mistral`
  record from models.dev — activated before this plugin, so it is already there — and publishes its `limit.output`,
  matched by the model's exact id and then through the aliases Vibe's catalogue lists for it. A model models.dev does
  not publish, a cap that is not a positive integer and aliases that disagree all keep the old default rather than a
  guess. `zai-glm-5-3-flash-vibe-free` publishes the 131 072 its metered alias states.

- **`Default` can select a reasoning level, or publish none at all.** `Default` resolved to the strongest level a
  model advertises, which is `max` on every model that has one, and a file naming a level had no way in. `thinking` in
  `vibe-agent.json` sets the level `Default` selects for every model and `thinkingByModel` overrides it per model id; a
  per-model entry beats the global value, and `null` at either level publishes no level at all, so Vibe keeps the one
  its own configuration holds instead of the plugin writing one. A named level is published only when the model
  advertises it — a level it does not is reported once and its own strongest level is used instead — and a per-model
  entry naming a model this Vibe does not list is reported once and ignored. An explicitly selected variant still wins,
  because the host merges it over the model's settings. Both keys are read from `vibe-agent.json` only, like
  `containment` and `allowPayg`.

- **The context meter shows a number instead of an empty bar.** OpenCode reads an assistant message's non-cached
  input as `tokens.input`, and Vibe omits `cachedReadTokens` when it is zero, so a session that never hit the cache
  reported an unknown split and a context of zero for every turn. An absent cache read is now a known zero, and the
  non-cached part is the whole prompt. A bracket that does not reproduce Vibe's own `used` measurement used to leave
  the prompt unknown as well; it now reports the lower bound `used` allows — `used` less the turn's own output, which
  the real prompt is never smaller than — capped at zero and never above the reading. A turn whose output is unknown,
  a counter that reset, and a turn with no `used` still report no prompt rather than a guess.

### Fixed

- **A picture dropped for its type now says so in the transcript.** Vibe takes four image types and the plugin refuses
  to hand it anything else, because its refusal is raised before the turn and shares its code with an in-turn failure.
  The message kept `[attachment: image/tiff]` either way, so the conversation read as one the model had been shown. The
  label now says `not sent: unsupported type` for a picture of a type this runtime never accepts. Nothing about the
  payload joins it — a size or a count would make the label depend on bytes the saved history no longer holds, and a
  fork or a revert matches the request's render against the history's own. A document, and a picture of an accepted type
  whose bytes did not travel, keep the plain label.
- **OpenCode's own compaction no longer fails a Vibe turn.** OpenCode compaction is on by default and runs at the start
  of every step, so a long Vibe session eventually reached it: the compaction request went to the session model, this
  provider refused every non-primary request, and the refusal failed the step and with it the user's turn. Manual
  `/compact` failed the same way. The plugin now answers the compaction in its own `compaction` hook, so no compaction
  request reaches a model at all, and the summary is built from the request OpenCode would have sent — the objective
  and the asks the conversation ended on — in memory, with nothing of it stored. A summary that follows an earlier
  checkpoint carries that checkpoint forward, so a long session is summarized once per compaction instead of losing its
  past one compaction at a time. `agents.compaction.model` no longer has to point at a non-Vibe model.
- **A host compaction no longer restarts the Vibe session.** A checkpoint stops the visible history from extending what
  Vibe was delivered, which used to re-seed the session and stream the restart notice. The plugin lines the request up
  against the delivered lineage instead: what the checkpoint swallowed is delivered ahead of what the host still shows
  after it, the next turn sends only the messages Vibe has not received, and the session's context and prompt cache
  survive. A checkpoint this process did not see, or one whose messages do not line up, still restarts rather than
  sending a context it cannot prove. A Vibe compaction now mirrors the host's at that turn, and the reverse direction —
  Vibe's own compaction reaching OpenCode — is documented as out of reach.

### Packaging

- **The tarball ships `docs/DEVELOPMENT.md`.** `CONTRIBUTING.md` sends a contributor there for the developer loops, and
  the file was not in the package's own file list, so an installed copy carried a link to a document it did not
  contain. The rest of the file list is unchanged.

## [0.4.1] — 2026-12-08

### Changed

- **A pre-started `vibe-acp` is retired after `idleTimeout`, like the session children it stands in for.** `prestart`
  keeps one spare per activated location so a first message does not wait for the runtime to boot, and nothing ended
  it: the idle clock belonged to a session, and a spare belongs to none. An app with ten folders held ten idle
  runtimes for as long as it ran. The spare now sits on the same `idleTimeout` — five minutes by default, `0` or
  `false` never retires — from the moment it stands until a session adopts it or another directory displaces it, and
  it is ended through the same contained teardown a session's child gets. Nothing is warmed behind it, so a quiet
  location holds no process at all; the next message there starts a child and pays the cold start the spare existed
  to avoid.

### Fixed

- **A fork or a revert whose boundary names a message that is not a user message still starts from Vibe's own journal.**
  OpenCode hands the boundary the newest message, which is normally the answer that ends a turn, and only user messages
  had a place in the branch map, so the native fork was skipped and the session re-seeded from the full history. A
  boundary naming an answer now carries the place of the user messages before it: `through` keeps the turn that answer
  ended, `before` keeps everything shown before it, and a revert to an answer with nothing after it still falls back to
  the seed. A message carrying media still leaves the seed.
- **A plugin reload no longer cuts the cached models off from the generation that is serving them.** OpenCode keeps
  one language model per location and serves it again after this plugin's hooks are replaced. The router that maps a
  request to its runtime was a map on the module, so the reloaded module started with an empty one and a request the
  live generation should have taken was refused as having no live generation behind it. The registry is one map per
  process now, under a symbol key beside the child registry, so every module instance reads the map the last one
  wrote. A request that genuinely has no live generation behind it is still refused, with the same message and
  nothing sent.

### Packaging

- **The tarball is the same bytes on every platform.** Line endings are pinned to LF in `.gitattributes`, so a
  checkout on Windows with `core.autocrlf=true` no longer packs CRLF into `npm pack`'s output, and the tarball packed
  there matches the one CI packs from the same commit. The file list is unchanged.

## [0.4.0] — 2026-12-07

### Upgrade notes

- **The plugin id is `opencode-vibe-agent`**, not `opencode.vibe-agent`. `opencode` is the host's own id namespace: the
  desktop app refuses an id equal to it or one that nests under it, and a refused id is a GUI entrypoint that never
  runs, with no message. The id is also what the host namespaces this plugin's storage with, so the model catalogue and
  one row per OpenCode session written by 0.3.x are not read. The first activation rediscovers the models, and an
  existing OpenCode session continues by replaying its own history as its next prompt — a one-time re-seed that keeps
  the visible conversation and starts Vibe's own tool, approval and cache state over. Nothing reads or deletes the old
  namespace, and the provider id `vibe-agent` and every model id are unchanged, so no session's model selection moves.
  A notification a later request still carries is published again rather than dropped as a repeat.
- **`vibe-agent.json` is new**, in OpenCode's global config directory: `$OPENCODE_CONFIG_DIR` when it is set, else
  `<XDG_CONFIG_HOME|~/.config>/opencode`, which on Windows is `%USERPROFILE%\.config\opencode`. `containment` and
  `allowPayg` are read from this file alone, because a cloned project's `opencode.json` can carry plugin options and
  neither a relaxed containment nor a spending switch may come from a repository; the same key there is ignored with a
  warning naming the file. Every other option works from either place, and the file wins.
- **Pay-as-you-go follows the account.** The credential gate no longer refuses an account whose top-up is on: usage past
  the allowance is billed to it, and the plugin raises one notice per allowance period when a turn crosses 100%.
  `allowPayg: false` in `vibe-agent.json` refuses such a turn before it is sent instead, naming the setting and the day
  the allowance resets. One turn per period can still cross, because the reading that shows the allowance spent arrives
  after the turn that spent it.
- **A session with nothing to do gives its child up after five minutes.** `idleTimeout` is minutes, five when absent,
  and `0` or `false` never retires. The next message spawns a `vibe-acp` or adopts the spare and reopens the same Vibe
  session with `session/load`, so a retirement spends one cold start and no re-seed; a reopen the runtime refuses is
  seeded afresh from the history OpenCode still shows, with one warning.
- **The plugin writes its own log file**, `opencode-vibe-agent.log` in OpenCode's log directory:
  `<XDG_DATA_HOME|~/.local/share>/opencode/log`, so `%USERPROFILE%\.local\share\opencode\log` on Windows. Every
  warning, error and `VIBE_AGENT_DEBUG` note lands there with the instant and the process id, because OpenCode records
  a plugin's stderr nowhere; `grep '[vibe-agent]' <file>` is where a report starts.

### Added

- Native session branching. An OpenCode fork or revert uses `session/fork`, or Vibe's `rewind/to` extension, instead
  of re-seeding a fresh session as text, so the retained session keeps its tool, approval and cache state. The cut is
  always a Vibe prompt edge. A boundary that falls inside a prompt carrying several messages — a seed packing the
  visible history, a catch-up, the `synthetic` notice OpenCode 2.4.x stores in front of each user message, which makes
  one prompt carry two — cuts at the nearest edge at or below it, and the next request delivers the messages between
  that cut and the boundary again rather than dropping them, so such a branch costs one prompt more than an exact edge
  would. The boundary is matched by position: OpenCode message ids come from the `context` hook and Vibe journal ids
  from a `session/load` replay, so three identical "go" messages name three entries. Each session row
  keeps `journal: [{ id, covers }, …]`, one pair per Vibe entry — the id the last replay named it by and the number of
  OpenCode user messages it carries — and no message text or per-message hash is written. `session/fork` is unstable in
  ACP and `_rewind/to` has no capability flag, so either method may be absent or rejected: a boundary no entry reaches
  (a fork before the first prompt), a runtime without the capability, a `-32601`/`-32602` or any other failed call, and
  a row written before `journal` existed all fall back to the lineage seed with no refusal. An answer another provider
  wrote inside the kept history stays in Vibe's context: only the ids the cut still covers are carried forward, so a
  revert re-sends one its removed entry had packed, and a fork hands its child the answers it copied. The workspace
  stays OpenCode's: it restores the files a revert touches, and the plugin asks Vibe not to.
- Native user questions. A session whose child can reach this host's own OpenCode form service advertises ACP
  `elicitation.form`, which enables Vibe's `ask_user_question`: the question is mapped to OpenCode's question dock
  (`session.form.create`) and the answer travels back as ACP content, with no bridged MCP call and no 60 s bound. The
  host's `question` tool is dropped from the automatic `hostTools` set while that surface exists, so one answer has one
  path; an explicit `hostTools` list naming `question` is left as written. A question's label is its header, else the
  question text, and only a field that declares `format: "password"` is refused — nothing is inferred from wording. The
  wait follows the host's `form.replied` and `form.cancelled` events and retries a failed read, bounded at thirty
  minutes, so a slow read no longer cancels a question a person is still reading. With no surface — no service, another
  process's service, or a runtime that refuses the unstable capability — `question` stays on the host-tool bridge, and
  the next session probes again.
- Idle retirement, the first thing that ends the child a headless run leaves behind. `opencode run` finishes its turn
  and exits without deleting its session, so `session.deleted`, dispose, a fence and a crash never fired and one
  `vibe-acp` stayed resident per run, with nothing bounding how many. A session with nothing to do — no turn running or
  queued, no bridged host-tool call parked, no question on the dock, no background notification waiting for the next
  request — now gives its child up through the same contained teardown every other end uses, and the check is repeated
  when the timer fires, so a session that picks up work keeps its child. The setting is minutes in `vibe-agent.json` or
  the plugin options, and the file wins; it is a memory setting rather than one that relaxes containment or spends
  money, so it is not file-only, and a value that is no setting is one warning rather than a silent default. The spare
  `prestart` keeps is not a session's child and is untouched. Closes #15.
- The plugin's own configuration file, `vibe-agent.json`. It is strictly validated: a key this build does not know, or
  a value that does not fit its key, is ignored with one warning that names the file and lists every entry left out,
  and the rest of the file still applies. A missing file is the defaults and says nothing. The TUI entrypoint reads the
  same file, so it judges the runtime the server judged.
- The `containment` setting, `"job"` by default. On Windows a Job Object still owns the child and a child that cannot
  be contained is never started; `containment: "taskkill"` is the explicit job-less opt-in for a host without
  `bun:ffi`, where teardown runs `taskkill /PID <pid> /T /F` and reports the child gone only when its own exit was
  observed. The choice reaches every session and discovery child, so a host without `bun:ffi` gets a model catalogue as
  well as sessions. The opt-in gives up kill-on-close, so a host crash can leave the child and its descendants running,
  and a Windows host logs one `containment.taskkill` line at activation saying so. POSIX is unchanged, and any value
  other than `"job"` or `"taskkill"` fails activation.
- `allowPayg` in `vibe-agent.json` is read from the file alone, so a cloned repository cannot set it. A reading whose
  reset day has already passed is read again before the refusal, so a period that rolled over is judged on its fresh
  figure, and an account that reports no reset day loses that clause rather than being given an invented one.
- One sender for every warning and error the plugin raises: one `[vibe-agent] <message>` line, on stderr and in the
  plugin's own log file, and one toast on whichever surface the process has, with a repeat at the same level dropped so
  a failure that recurs leaves one line per reason. The TUI entrypoint is the surface that exists today; an `error`
  stays up 20 s and a `warning` 8 s.
- The plugin's own RPC, which is how the server part tells a surface anything: `rpc.opencode-vibe-agent.notice` carries
  one notice per warning and error as it is accepted, and `pending` answers the bounded log of what was raised before a
  surface started. A host without an `rpc` group, or one whose domain refuses the registration, loses the toasts, not
  the activation.
- The plugin's own log file, and its rotation: past 1 MiB `opencode-vibe-agent.log` becomes
  `opencode-vibe-agent.log.1` and a fresh file is started, so a rotation that works leaves neither file holding more
  than 1 MiB plus the line that made it exceed, and the backup a rotation replaces is the only copy that goes. A
  rotation two processes race on is tolerated, never repaired: a live file at 2 MiB whose rotation is refused takes no
  more lines, and one `log.rotation_blocked` line on stderr says so once per process. An append that cannot be made
  disables the file for that process after one `log.disabled` line on stderr rather than throwing into a turn. A debug
  note's payload is `sanitize(JSON.stringify(data), 400)` and one activation writes at most 200 of them, then one
  `debug.suppressed <n>` line at dispose. Both entrypoints write the file, so a line only the TUI could raise is in it
  too, and a notice carrying a child's multi-line stderr tail is one line there.
- A desktop-app entrypoint, `exports["./gui-experimental"]` (`src/gui-experimental.cjs`): a prebuilt CommonJS bundle
  the app evaluates in every window. A focused window shows a toast and an unfocused one sends a system notification,
  once per notice across the app's windows. Hand-written because the app takes no build output, and it inlines the
  contract rather than importing it.

### Changed

- The plugin declares the id `opencode-vibe-agent` instead of `opencode.vibe-agent`; what that asks of a 0.3.x install
  is under [Upgrade notes](#upgrade-notes). The provider id and every model id are unchanged.
- The credential gate's billing check reads `budget.paygEnabled` instead of requiring it off. Status `ready`, plan kind
  `chat`, the Vibe-scoped or absent key and the Team-plan refusal are unchanged; an account whose budget view is absent,
  or whose `paygEnabled` is not a literal boolean, is still refused with the value named, because the plugin follows the
  account it must be able to read.
- The account is read again after every turn the plugin completes, so a turn that spends the allowance past 100% is
  noticed by that reading rather than by the turn that spent it.
- A turn Mistral refuses because the allowance is spent now fails with the dashboard switch and the day the allowance
  resets, instead of Vibe's own `You're out of Vibe allowance.` sentence, and the same sentence reaches a toast.
- The TUI entrypoint reads `vibe-agent.json` instead of the plugin options, so it judges the runtime the server judged,
  and shows what the server raised: its notices are replayed from `pending` and then published as they happen, so a
  discovery or catalogue failure, a bridge or skill that could not be registered, the containment opt-in and a
  credential refusal reach a session instead of only the log. The two readings share one dedupe, so a problem the
  server already reported is not toasted again in the TUI's words.
- A catalogue refresh that found nothing new still renews the cache row, so an activation past the six-hour mark no
  longer runs full discovery — and the runtime cold start in front of it — when nothing changed. A cached catalogue is
  also tied to the runtime that discovered it: repointing `binary`, or upgrading the runtime behind the same path,
  re-discovers models and effort levels instead of serving the previous install's for six hours.
- Discovery's scratch-directory removal waits on a timer between attempts instead of blocking OpenCode's event loop for
  up to three quarters of a second while a child lets go of the directory.
- A prompt's seed is built when it is read, and each user block is rendered once, so a later turn no longer renders the
  system, assistant and tool blocks it does not send.

### Fixed

- Discovery directories 0.1.1 created — `vibe-agent-discovery-*`, straight in the temp directory — were never swept:
  the sweep only looked inside `<temp>/opencode-vibe-agent/`, which 0.1.1 never used, so a host that crashed mid-refresh
  left one behind for good. The same sweep now runs over the temp directory as well, before anything else and whatever
  the managed parent's verdict is, and both sites share one budget of 200 removals per activation.
- A bridge endpoint a crashed host left in the temp directory stayed there for as long as the machine lived, because
  the endpoint name is random per generation and nothing would ever bind it again. A bridge now sweeps the directory it
  is about to bind in, on Linux and macOS, removing an entry older than 30 minutes only when nothing answers on it: a
  generation that has been up for hours has a socket file exactly as old as a dead one, and unlinking that would refuse
  every session the older process opens next. A probe that times out counts as alive and the next activation asks
  again.
- The set that decides a line is a repeat grew for as long as the process lived. The notifier and the notice log now
  share one set bounded at 256 keys, oldest first, so a turn that keeps raising fresh sentences cannot grow it
  unbounded; the notice log's 50-notice window is unchanged and still forgets the entry, not the repeat.
- The package loads on a Node host. Node's strip-only TypeScript mode rejects a constructor parameter property, so
  activation died with `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX` before the provider registered. Six sites became an explicit
  field declaration and a plain constructor assignment, with no change to visibility, readonly-ness or assignment
  order, and `erasableSyntaxOnly` in `tsconfig.json` now fails the type check on the syntax Bun strips without a word.
- A Vibe session that existed before another provider answered in the same OpenCode session now catches up with the
  turns it missed instead of keeping only the user messages. The registry reads the visible history every turn,
  compares the ids of assistant messages another provider produced with the ones this session already received, and
  renders the turns after the last delivered message — text, tool calls, settled results and the user messages Vibe
  never got — as one catch-up prompt in that session, the request's own message following it. Only what that prompt
  carried is recorded, and only once Vibe took it, so a refused or crashed delivery is sent again rather than skipped;
  the record is ids and counts, never message text. A seed remains for a session with no Vibe history to continue, or a
  history that cannot be lined up with it.
- The startup toast announced in 0.2.0 never appeared, because the TUI entrypoint read `binary` from the plugin options
  and OpenCode hands a server-reported TUI plugin no options at all: the entry looked for a runtime of its own through
  `VIBE_ACP_PATH` and `PATH`, and stayed silent whenever an unusable `binary` was the only thing wrong. It reads the
  file the server reads now, and the sentence is a notice, so the same line reaches the log in either case. A
  warning the server raises still reaches the log only in the server part: OpenCode 2.4.x gives a server plugin no UI
  surface and no way to publish the host's own `tui.toast.show`, and the desktop GUI loads a plugin only as a prebuilt
  CommonJS bundle.
- The log line's `[vibe-agent]` marker is composed in one place instead of by each helper that words a failure, so a
  line cannot lose it; `hostTools.disabled`, `discovery.*` and `catalog.*` read the same as before.
- A failed discovery no longer leaves a provider registered with an empty model list and no explanation. The refresh's
  catch printed `discovery.failed` only when the error's own message could be read, so a rejection with an unreadable
  shape — a null prototype, a throwing `cause` getter, an empty message — reached the silent catch around the refresh
  and left nothing in the server log. Every failure now yields exactly one `[vibe-agent] discovery.failed ` line: the
  specific message and its cleanup cause when it can be read, otherwise a bounded `sanitize(cause, 400)` fallback. A
  discovery that returns no model logs one `[vibe-agent] catalog.empty ` line, and a catalogue that is discovered but
  cannot be written or reloaded logs one `[vibe-agent] catalog.failed ` line, so an empty model list is visible in both
  cases. A discovery aborted by teardown still reports nothing.
- A bridged tool call for a name this session did not advertise returns a tool error naming the tool. It used to be a
  JSON-RPC error, which Vibe reports as `mcp_transport_failed` and whose text it drops.
- A runtime that closes its ACP stream while the process lives is retired like an exited child: the next turn spawns a
  new one and reopens the saved Vibe session with `session/load`, where every later turn in that session used to fail
  with "could not be reopened".
- A short credential whose shape names it — `sk-…`, `pk_…`, `api_key-…` — is redacted from a runtime's error
  message. A runtime error's `data` bag is no longer copied into the error this provider shows; nothing reads it.
- A `binary` or `args` plugin option that is not a path or a list of strings is reported through the placeholder model,
  with a message naming the option. It used to be ignored, and `VIBE_ACP_PATH` or `PATH` decided which runtime ran. A
  setup that ran only because of that fallback shows the placeholder after upgrading, until the option is corrected or
  removed.
- The refusal that reports no usable runtime names the path this plugin tried and the setting that carried it — the
  plugin option `binary` or the `VIBE_ACP_PATH` variable — with the reason: not an absolute path, absent, not a file, or
  one the filesystem will not resolve. A mistyped `binary` used to read exactly like a machine with no runtime at all.
- A turn whose reopened session replayed no usage counters reports the output its own reply measured. It used to report
  the whole session's output as that one message's, and a turn's output is no longer counted twice when its reply,
  rather than a snapshot, supplied it.

### Thanks

@phuchb204 for native fork and rewind (#7), native questions (#8) and the catch-up seed when the visible history gains
another provider's answer (#10); @martinderm for loading on a Node host (#17), the `taskkill` containment opt-in (#19),
the reported reason a discovery published no models (#20), passing containment to discovery and bounding the teardown
wait (#24), and the `allowPayg` opt-in that #28 took over (#18); @FabioCamin8 for the troubleshooting guide to missing
Vibe models (#5).

## [0.3.1] — 2026-12-04

### Changed

- Every Vibe session's first prompt now says where the model runs. The seed's `<opencode-system>` block opens with a
  short note naming Mistral Vibe inside OpenCode: the user reads the replies and answers the approval asks there,
  titles, compaction and slash commands are OpenCode's, and Vibe's commands reach it only as the user's `/vibe-*`
  commands. The note used to arrive only with the host-tool bridge, so a session with `hostTools: []` was told nothing
  at all, and a live one answered "/usage isn't a command this session supports". It stays a paragraph of the plugin's
  own inside that block, never a user block, so the lineage keys are unchanged and an empty system message still seeds
  it. With the bridge on it keeps the tool and skill guidance, which now points at the advertised tool descriptions and
  names the bundled skill only when this activation registered it. Cost: under a hundred words once per Vibe session,
  against the system prompt the seed already carries.

### Fixed

- A steer whose message you cancel no longer cancels the turn it was recorded for. The plugin listened to
  `session.inbox.enqueued` and `session.inbox.delivery.changed` only, so a steer recorded before Vibe had started the
  turn still fired its `session/cancel` after the message was withdrawn, and the turn ended with nothing to replace it.
  `session.inbox.cancelled` is now listened to as well: the id leaves the recorded steer, and a turn with none left
  fires nothing and runs to its own end (the withdrawal is noted as `turn.steer_withdrawn` under `VIBE_AGENT_DEBUG`).
  A cancelled background notification also leaves the pending wake set, so the `context` hook never publishes an id whose
  result you withdrew; the ids a request already delivered stay committed in the session row. Cancelling a message after
  it reached Vibe is still not a way back: that turn is already cancelled, and `delivery: "queue"` is the choice for a
  message you may withdraw.

## [0.3.0] — 2026-12-04

### Added

- Steering. A message OpenCode delivers while a Vibe turn runs — `delivery: "steer"`, which is what it gives a message
  typed mid-turn — cancels that turn with `session/cancel` and is sent as the next prompt to the same `vibe-acp` child
  and the same Vibe session, so neither the process nor the conversation is lost. A steer that arrives before Vibe has
  taken the turn is recorded and cancels on the turn's first update: the installed runtime ignores a cancel that
  reaches it while no turn is active, and the turn closed anyway, leaving it running something this side had stopped
  listening to. An approval ask still open when the turn is steered is answered `cancelled`, which withdraws the
  question from OpenCode's UI. A steer promoted from `queue` to `steer` cancels as well, whatever the item is, because
  `session.inbox.delivery.changed` carries no item type. The turn ends as a normal stop and keeps what it streamed; a
  tool call it was running is settled as an error and its side effects stay. A steer that arrives while a bridged
  host-tool call is parked does not cancel the turn: that call's continuation delivers the message, as in 0.2.0.
- Vibe's plan in OpenCode's todo panel. Vibe sends its todo list as a `plan` update, which this adapter dropped, and the
  panel reads a provider-executed `todowrite` and nothing else. Each plan now arrives as that call, settled as it is
  published so the panel moves during the turn, carrying `content` and `status` only and ids that stay unique within
  one plugin instance. A closing turn publishes no plan, and an empty plan clears the panel.
- Vibe's retry notices. `_session/retrying` arrives as a text part in the turn it belongs to, so a model call Vibe is
  retrying shows the reason where the wait is spent. The notice changes nothing else: the turn, its usage and its
  lineage are untouched. One that names another session, or arrives with no turn live, prints nothing.
- Vibe's commands as `/vibe-usage`, `/vibe-mcp`, `/vibe-reload` and `/vibe-log`, because OpenCode's own commands take
  the plain names. Each submits `/<name>` and the arguments typed after it into the current Vibe session, on the
  message's own delivery setting, so a command queues or steers like any other message. The text goes out unwrapped
  when it is the whole prompt, which is the shape Vibe reads a command out of, and the four names are the only ones
  given that shape. `/compact`, `/help` and `/retry` are left out: `/compact` already compacts a session here, `/help`
  mostly lists Vibe's terminal shortcuts, and `/retry` would make OpenCode record a second answer.
- A pre-started `vibe-acp`. The `prestart` option, on by default, starts one spare child for the directory this
  OpenCode instance opened and completes its handshake at activation, so the first session in that directory adopts it
  instead of paying for a Python boot, and the next spare starts behind the adoption. Everything about a spare is soft
  except containment: one warmed for another directory is never adopted, one that exits is dropped, one still
  initializing is awaited rather than duplicated, one whose handshake fails is retired, and one that cannot be
  contained is killed at spawn. The cost is one idle `vibe-acp` per OpenCode location for as long as the plugin runs,
  even when no message uses Vibe.

### Changed

- A model's reasoning levels are read from Vibe's own catalogue — `_meta.thinking_levels` on the `model` option's
  values — instead of switching the runtime to each model and reading its `thinking` selector back, which took 2–4 s
  per model on a first start. The switch survives as the fallback for a runtime that names no level for a model, an
  empty list answers without a switch, and a malformed level costs its own model's levels rather than the whole
  catalogue.
- Finish reasons are mapped in one place: `end_turn`, `cancelled`, `refusal` and `max_turn_requests` are `stop`,
  `max_tokens` is `length`, and any other `stopReason` is `other`. 0.2.0 mapped `end_turn` and `max_tokens` only, so a
  cancelled turn, a refusal and a turn cut off at its request cap reached OpenCode as a provider failure.

### Fixed

- Context occupancy and token usage reach OpenCode on every turn, including the first turn after `session/load` and
  the continuation of a parked host-tool call. `PromptResponse.usage` is that prompt's delta, because Vibe subtracts
  the turn's `at_start` before answering, while the `usage_update` counters are cumulative for the session; 0.2.0 read
  the delta as a snapshot, so every turn after a session's first reported unknown input and OpenCode's context meter
  showed 0. A turn now takes its numbers from the snapshots it saw: the final call's prompt from the two snapshots
  that bracket it, and only when Vibe's own `used` confirms the bracket is one call. A turn that reported no snapshot
  falls back to the reply's own output, and nothing else is guessed. A snapshot Vibe sends after its reply moves the
  next turn's baseline, and a turn that parks a bridged call reports what it has used and advances the baseline there,
  so the continuation reports the remainder instead of the whole turn.
- A message typed while a turn runs no longer waits for that turn to end before Vibe sees it. It sat in OpenCode's
  inbox and was promoted at the next step boundary, which with this provider is a whole Vibe turn — in the recorded
  case three messages reached Vibe only after a 26-minute turn. It is now a steer (above): 0.2.0's inbox subscription
  existed only for the bridge, so a session running with `hostTools: []` waited for its turn too.
- A session reopened on a turn a crash left running recovers. The plugin cancelled the abandoned turn and resent the
  prompt once, but `session/cancel` is a notification: Vibe finished tearing the turn down a moment later, so the
  immediate resend was refused with the same "A turn is already running" and the user's message was lost. The resend
  now waits that teardown out — 250 ms, 500 ms, 1 s, 2 s and 4 s before the five attempts it gets — and ends as soon
  as the turn is fenced. Nothing is duplicated: every one of those refusals is raised before Vibe starts a turn. While
  the resends wait, the abandoned turn's own updates arrive as this session's and are ignored: they are not shown,
  not counted, and not taken as the prompt being taken. A recovery that runs out of attempts reports the refusal
  unchanged, and its request is taken back with everything that teardown made it appear to deliver — the delivered
  counts and the notification ids it carried — instead of being left as an in-flight marker that the next message
  would then be refused against, or as a message recorded as sent that never was.

### Known limitations

- A `vibe-*` command is executed only as a follow-up message that is nothing but the command. Vibe runs a command when
  the prompt opens with it, so a command sent as a session's first message — whose prompt carries the plugin's system
  seed — or delivered together with another message keeps the wrapper and is answered as chat, and so does a command
  with further lines of text below it. A command's prompt carries no attachment either: `[attachment: …]` is not an
  argument, and a file or an image sent with one is not passed on.
- Steering cancels the turn it interrupts. A native Vibe tool running at that moment is interrupted and its side
  effects stay, the answer being written is not continued, and the message starts a new turn in the same session.
  OpenCode's default delivery for a message typed mid-turn is `steer`; `queue` waits for the turn to end.
- A refusal and a `max_turn_requests` stop end as a normal stop, with the text Vibe had streamed and no statement of
  why the turn ended.
- Context occupancy stays unknown for a turn Vibe sends no `usage_update.used` for: the final call's prompt cannot
  then be told apart from the session's cumulative counters, and the turn reports no prompt rather than an invented
  one.
- The spare costs one idle `vibe-acp` per OpenCode location for as long as the plugin runs, and a session in another
  directory — a worktree session usually is — gets no head start.
- `/compact`, `/help` and `/retry` are not registered as `vibe-*` commands, so they are not reachable as Vibe's own:
  `/compact` runs OpenCode's compaction and needs a non-Vibe `agents.compaction.model`.

### Deferred

- True in-turn injection: a steer cancels the turn it interrupts because ACP v1 has no method for adding a message to
  a running Vibe turn. It needs an upstream `vibe-acp` method.
- `subagent_wait`: waiting on a child inside one tool call, bounded by the tool's own semantics rather than a plugin
  deadline.
- Per-session tool toggles: Vibe has no ACP switch for a tool and does not handle
  `notifications/tools/list_changed`, so the advertised tool list is fixed per Vibe session.
- An "OpenCode-native mode" that turns Vibe's own built-in tools off, so only the host's tools are reachable.
- Generic tool calls that legitimately run longer than Vibe's fixed 60 s MCP cap.
- The startup toast, in the TUI and the GUI.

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

[0.3.1]: https://github.com/PVLPM/opencode-vibe-agent/releases/tag/v0.3.1
[0.3.0]: https://github.com/PVLPM/opencode-vibe-agent/releases/tag/v0.3.0
[0.2.0]: https://github.com/PVLPM/opencode-vibe-agent/releases/tag/v0.2.0
[0.1.1]: https://github.com/PVLPM/opencode-vibe-agent/releases/tag/v0.1.1
[0.1.0]: https://github.com/PVLPM/opencode-vibe-agent/releases/tag/v0.1.0
