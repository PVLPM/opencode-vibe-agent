# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **OpenCode's checkpoint now carries Vibe's own compaction summary on `vibe-acp` 3.2.2 or newer.** The provider-scoped
  `compaction` hook sends Vibe's `/compact` in the existing session and reads the summary from the completed tool call
  whose `toolCallId` matches its start update, so OpenCode stores that summary and no compaction model call is made.
  `agents.compaction.model` stays unnecessary. A runtime that finishes without a summary, an old runtime, a session with
  no open child and a turn already running keep the deterministic fallback, and each says what happened without
  reporting an empty summary. A checkpoint the hook served is not compacted a second time at the next turn.

### Changed

- **An older `vibe-acp` gets a warning and the deterministic summary.** 3.2.0 and 3.2.1 report a length-only detail from
  `/compact`, so the hook does not treat it as the summary; the next turn still mirrors the checkpoint into Vibe, and the
  warning names `uv tool upgrade mistral-vibe`.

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
