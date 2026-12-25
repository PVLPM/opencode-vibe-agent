<p align="center"><img src="docs/assets/logo.webp" alt="opencode-vibe-agent logo" width="160"></p>

# opencode-vibe-agent

Mistral Vibe as an [OpenCode](https://github.com/anomalyco/opencode) V2 provider. The package registers the provider
**`vibe-agent`**, and each of its models is the official Mistral Vibe runtime (`vibe-acp`) driven over the Agent Client
Protocol on stdio, authenticated by your own Vibe sign-in.

![An OpenCode session on a Vibe model calling bridged host tools, loading the bundled host-tools skill, and running three subagents](https://raw.githubusercontent.com/PVLPM/opencode-vibe-agent/main/docs/media/demo.gif)

It is a general-purpose provider. Any OpenCode agent, subagent or plain interactive session can select a Vibe model,
and nothing in the package depends on a particular orchestration setup. OMO Slim is one optional way to route roles onto
it, covered [below](#using-vibe-models-with-omo-slim-optional).

Vibe keeps its own agent loop: model calls, `AGENTS.md` and project context, sessions, compaction and caching, plus its
own tools, skills and MCP servers in `toolMode: "vibe"`. The default, `toolMode: "opencode"`, switches its own tools
off, so every tool call is one of OpenCode's, bridged into Vibe's loop under `mcp_opencode_host.` and reached from
`run_typescript` — OpenCode's renderers, permission rules and background jobs apply to what the model does. `toolMode: "vibe"` is the previous
arrangement, where Vibe's own shell, file, search and web tools do the work ([Tool modes](#tool-modes)). The plugin
supplies the integration OpenCode cannot do itself: one `vibe-acp` child per OpenCode session, one persistent Vibe
session inside it, the approval relay, and usage reported back. It writes no Vibe configuration file and generates no
Vibe home.

| Who | Does what |
| --- | --- |
| OpenCode | sessions, messages, permission policy, the tools a turn runs in `"opencode"` mode, token accounting, and which model answers |
| Vibe | its own agent loop, compaction and caching; its own tools, skills and MCP servers in `"vibe"` mode |
| this package | the boundary: process lifecycle, ACP session, approval relay, the host-tool bridge, usage mapping |

## Requirements

- **OpenCode V2**, built against `@opencode/plugin` 2.6.0 and the AI SDK `LanguageModelV3` interface. It works on
  2.4.2 and later. A desktop app of 2.4.2 through 2.5.x loads no notice from this package, so there the TUI is where
  they appear; 2.6.0's shows them through the Psychoscript plugin the package ships
  (`src/gui-experimental/plugin.toml`) ([The startup notice](#the-startup-notice)).
- **The official `vibe-acp` runtime, 3.2.2 or newer** (3.2.3 and 3.2.4 are the versions this line is tested on),
  installed and signed in. The plugin never downloads it. A missing
  or older runtime does not fail activation: the provider registers one placeholder model (`vibe-not-installed` /
  `vibe-outdated`) whose reply is the command that fixes it. Keep this install your own: `uv tool install mistral-vibe`
  puts `vibe-acp` in `~/.local/bin`, and another application's managed copy is upgraded on that application's schedule.
  Vibe's compaction summary, which OpenCode's checkpoint carries, crossed ACP in
  [v3.2.2](https://github.com/mistralai/mistral-vibe/releases/tag/v3.2.2).
- **A Vibe subscription** — see [Sign in](#sign-in-once). The plugin follows the account's own pay-as-you-go setting:
  usage past the allowance is billed to the top-up when it is on, and refused by Mistral when it is off.
- **Bun**, or a host that loads plugins under Node: the package is plain TypeScript that Node's strip-only mode
  erases, and `erasableSyntaxOnly` in `tsconfig.json` keeps it to syntax both runtimes accept. The Windows containment
  path uses `bun:ffi` and fails closed when the runtime cannot provide it, so on Windows a host without it needs
  `containment: "taskkill"` ([Options](#options)).

## Install

Install it with one command, then restart OpenCode:

```sh
opencode plugin add opencode-vibe-agent
```

The command installs the package from npm and adds it to your global OpenCode configuration. To pin a release, name it:
`opencode plugin add opencode-vibe-agent@0.5.2`.

To edit the configuration by hand instead, add the package to OpenCode's plugin list. Put it in
`~/.config/opencode/opencode.json` for every project, or in `opencode.json` at the root of one project:

```json
{
  "plugins": ["opencode-vibe-agent"]
}
```

An entry is either a bare npm specifier or an object with `options`. Both forms below work; a bare name installs the
`latest` dist-tag at install time — it does not auto-update.

```json
{
  "plugins": [
    { "package": "opencode-vibe-agent", "options": { "binary": "C:/Users/you/.local/bin/vibe-acp.exe" } }
  ]
}
```

To stay on one release, pin the version in the specifier — OpenCode installs exactly the specifier you give it:

```json
{
  "plugins": ["opencode-vibe-agent@0.5.2"]
}
```

Then restart OpenCode. On a hot-reload setup it also picks the plugin up when the config changes; when in doubt,
restart. The provider appears as **Vibe Agent** (`vibe-agent`).

### Options

| Option | Type | Meaning |
| --- | --- | --- |
| `binary` | absolute path | The `vibe-acp` executable. Must be an absolute path to an existing file; anything else is treated as no runtime found. |
| `args` | string array | Extra arguments for `vibe-acp`. Must be a list of strings; anything else is treated as no runtime found. |
| `prestart` | boolean | On by default. Starts one `vibe-acp` at activation and completes its handshake, so a session's first message does not wait for the runtime to boot. See below, including what it costs. |
| `toolMode` | `"opencode"` or `"vibe"` | Which set of tools every session of this instance runs with. `"opencode"` by default: Vibe's own tools, skills, connectors and the tools of its MCP servers are off, and every tool is one of OpenCode's, reached through the bridge ([Known limitations](#known-limitations)). `"vibe"` runs Vibe's own tools plus the host tools it has no equivalent for. Works from either place, and the file wins. There is no fallback: a mode that cannot serve a turn refuses it and names the other ([Tool modes](#tool-modes)). |
| `hostTools` | string array, or `null` | On by default, and by default it exposes whatever tools OpenCode passes the provider. In `"vibe"` mode that set drops the tools Vibe already has (`bash`, `shell`, `read`, `write`, `edit`, `patch`, `multiedit`, `apply_patch`, `grep`, `webfetch`, `websearch`, `task`); `"opencode"` mode drops nothing. An explicit array is an allowlist by name. `[]` or `null` turns off the bridge and only the bridge: no bridge process, no MCP server, no host-tool hooks — which in `"opencode"` mode leaves a session with no tools at all, so its turns are refused with a sentence naming the mode to use instead. The AGENTS.md de-dup, the 3.2.2 floor and the `thought_level` lookup apply either way. See below. |
| `bridgeBinary` | absolute path | The JavaScript runtime that runs the private host-tool bridge. Must be an absolute path to an existing file — anything else fails activation. Defaults to `node` on `PATH`; with no runtime at all the bridge is disabled with a `hostTools.disabled` log line. Everything else keeps working in `"vibe"` mode; in `"opencode"` mode the bridge is the only route a tool has, so the session's turns refuse and name this option. |
| `containment` | `"job"`, or `"taskkill"` | Read from [`vibe-agent.json`](#the-configuration-file) only. `"job"` by default. On Windows the child is assigned to a Job Object before the first ACP byte, and a child that cannot be contained is never started. `"taskkill"` opts into a job-less spawn on Windows, for a host without `bun:ffi`: teardown then runs `taskkill /PID <pid> /T /F` and the child's own exit is the only confirmation. That gives up kill-on-close, so a host that crashes leaves the child and its descendants running. POSIX ignores the option. Any value other than `"job"` or `"taskkill"` fails activation. |
| `idleTimeout` | number of minutes, or `false` | Five by default. How long a session may have nothing to do — no turn running or queued, no tool call OpenCode is executing for Vibe, no question waiting for an answer, no background result waiting for the next message — before its `vibe-acp` child is ended. The next message spawns one and reopens the same Vibe session, so the cost is the runtime's cold start, never the conversation. `0` or `false` keeps every child for as long as OpenCode runs. See below, including what each choice costs. |

`containment` keeps the default fail-closed: on a Windows host without `bun:ffi` a Vibe child is refused unless
`containment: "taskkill"` is set. The option changes only how Windows owns and ends the tree; it never relaxes a
permission, the budget gate or the runtime floor. `taskkill` finds the tree by pid, so a root that exits before the
command runs can leave a pid Windows has already handed to another process, and the kill reaches that process's tree
instead.

When `binary` is unset the plugin looks, in order, at `VIBE_ACP_PATH`, the absolute entries of `PATH`, and the `uv`
tool directory: `UV_TOOL_BIN_DIR` when it is set, else `XDG_BIN_HOME`, then `$XDG_DATA_HOME/../bin`, then
`~/.local/bin`; and, when `UV_TOOL_DIR` is set, the tool's own environment at `UV_TOOL_DIR/mistral-vibe/bin`
(`Scripts` on Windows). Another application's private runtime directory is never searched — a managed copy is that
application's to upgrade, and this plugin needs a runtime it can trust to be current. The `binary` option still points
at a managed copy. A candidate is accepted only when it is an absolute path to an existing file and `realpath`
resolves it to one; a relative `PATH` entry is skipped, so nothing resolves against the current working directory. That
is the whole check: the executable is followed to its target and no ownership, mode or provenance test is made, and a
`PATH` entry is trusted the way any CLI trusts it. The resolved path and the version it reports are logged once per
activation (`[vibe-agent] runtime.resolved … v3.2.2`). When nothing is found — or the runtime reports a version below
3.2.2 — activation still succeeds, with exactly one placeholder model (`vibe-agent/vibe-not-installed` or
`vibe-agent/vibe-outdated`) whose reply is the command that fixes it, and the TUI shows the same sentence at startup.
A user with no usable runtime can still select that model and read the fix.

A runtime that resolves can still be installed incompletely. If its interpreter cannot import
`cryptography.exceptions`, Vibe's MCP client isolates every MCP server, including this plugin's host-tool bridge.
Activation raises an `error` notice naming the reinstall (`uv tool install --force mistral-vibe`, after quitting
OpenCode); turns still run, but host tools stay unavailable until the runtime is repaired.

`prestart` is on by default: at activation, once the runtime resolves, the plugin starts one `vibe-acp` for the
directory this OpenCode instance opened and drives it through `initialize`, so the runtime's boot is already paid when
the first message arrives. A session whose directory is that one adopts the process rather than spawning one, and the
plugin starts the next spare behind it. A session elsewhere — a worktree session, usually — spawns as it always did,
and the spare then moves to the directory that spawned, so the next session there is warm too. A spare that exits, or
whose handshake fails, is not restarted in its place; the next session's own spawn replaces it, so a runtime that keeps
failing is never restarted in a loop. The pre-start is a head start, never a dependency. The cost is at most one idle
`vibe-acp` per activation — one per OpenCode location — until `idleTimeout` passes, even when every message goes
to another provider, because the plugin cannot know at activation whether any message will use Vibe. `false` turns it
off and starts nothing.

`idleTimeout` decides when a quiet session gives its process back, and it is the one end a headless run reaches:
`opencode run` finishes its turn and exits without deleting its session, so before this setting one `vibe-acp` stayed
resident per run, with nothing bounding how many. Five minutes is the default. A session is only retired when it has
genuinely nothing to do — no turn running or queued, no bridged tool call OpenCode is still executing, no question on
the dock, no background result waiting for the next message — and the check is repeated when the timer fires, so a
session that picks up work keeps its child. The next message then spawns a child and `session/load`s the same Vibe
session: the conversation, its journal and its native state are exactly as they were, and what the retirement costs is
the runtime's cold start — a second or two, the same wait a `prestart` of `false` leaves on the first message. `0` or
`false` never retires, for a machine with memory to spare and no patience for that wait; a larger number keeps sessions
warm across longer pauses at the price of the memory. The spare `prestart` keeps is not a session's child, but the same
`idleTimeout` reaches it: a spare nothing adopts is ended after that long, so a location that stays quiet holds no
process at all, and the next message there starts one as the first one did.

A reopen that fails — the log was removed, the Vibe home changed, another client holds the session — is not the error it
is for a crashed child: the plugin is what ended that child, so the next message starts a new Vibe session and seeds it
with the history OpenCode still shows, and one warning says what that cost. The messages survive; Vibe's own tool,
approval and cache state starts over.

`hostTools` is on by default and exposes whatever OpenCode passes this provider on each request. In `"vibe"` mode
that set is narrowed by the tools Vibe already has natively, because bridging `bash` or `read` there would only give
the model two ways to do one thing; in `"opencode"` mode nothing is narrowed, because Vibe's own tools are off and the
host's version is the only one ([Tool modes](#tool-modes)). What is reached through a private MCP server the plugin declares on every Vibe session, so Vibe can call an OpenCode native
tool — an MCP server's, a plugin's, `todowrite`, `skill` — inside its own loop; the call is executed by OpenCode, and
`subagent`'s background result reaches the session as a wake. The list is fixed when the Vibe session opens, because
Vibe asks a server for its tools once and never again: a tool that appears later arrives with the next session — a
plugin reload, or a new OpenCode session. A subagent session can receive a narrower set than the root session, because
it is whatever that request passed; the `tools.bridged` line written when the session opens names what it got. An
explicit array narrows the list to the names you give, and in
`"vibe"` mode naming one of Vibe's own earns a warning and the option is ignored, so the bridge runs automatic;
`"opencode"` mode bridges that name like any other. A name
the host does not pass is inert: the advertised set is whatever the host sends, so
it cannot be enumerated at activation, and a typo narrows instead of failing. Two descriptors are skipped rather than
costing the session: a name outside MCP's `^[A-Za-z0-9_-]{1,64}$`, and an `inputSchema` that is not an object schema,
each logged once per session as `tools.skipped` with the reason. In `"vibe"` mode `todowrite` and `skill` are
advertised with one leading sentence that points the model at the host's version, because those render in OpenCode's interface and read
OpenCode's skill folders. `question` prefers Vibe's own ask when that child advertised the form capability, so one
answer never has two docks ([§4.7](docs/ARCHITECTURE.md#47-user-questions-elicitation)); otherwise it is bridged like
the rest. `subagent` is advertised with a steer saying its child runs in the background and its result arrives as a
message after the turn ends; the rest of it, including the model-id lookup, is in the
[bundled skill](skills/vibe-agent-host-tools/SKILL.md).
Every session's first prompt carries one seed, and what the model sees there is Vibe's own system prompt as Mistral
ships it (the plugin never sets `system_prompt_id`, which would switch off the per-model tuning in
`model_system_prompts`) plus OpenCode's system prompt inside the user turn as an `<opencode-system>` block, because
ACP has no system append ([mistral-vibe#1703](https://github.com/mistralai/mistral-vibe/issues/1703)). That block
opens with a short note on where the model runs, which of OpenCode's tools it can reach — naming the bridged tool that
replaces each Vibe builtin — and points the catalogue's `<available_skills>` at the bridged `skill` loader. The loader
is named inside that block, so a reworded catalogue and an MCP server's own `<server>:<skill>` entry are pointed at it
too. The block is carried again when it changed, with one sentence saying it replaces the earlier one, and after a
compaction — Vibe's own included, reported as its compaction checkpoint. The record is memory only, so a plugin
restart re-sends it once. In `"opencode"` mode a first request that carries no system message still seeds the block
holding the note alone; `"vibe"` mode seeds no block for it
([ARCHITECTURE §3.2](docs/ARCHITECTURE.md#32-turns), [§4.6](docs/ARCHITECTURE.md#46-host-tool-bridge-on-by-default)).
A request that passes no `subagent` leaves the session with no delegation tool at all, which is said once as
`tools.no-delegation`.

An `ask` rule on a bridged tool is usable in `"opencode"` mode only, where OpenCode executes the call itself and its
own rules and dock answer the ask ([Tool modes](#tool-modes)). In `"vibe"` mode a policy `ask` is not a usable way to
approve a bridged tool: the ask is raised while the host
executes a call the plugin already parked, so it lands on a step whose stream has ended, and the parked MCP call has
Vibe's fixed 60 s bound as its only clock — nothing could wait for a person, and a late answer would leave a tool that
ran for a caller already gone. The pending request is therefore rejected immediately with a diagnostic that names the
tool and the OpenCode permission rule to allow (for example
`{ "permissions": [{ "action": "subagent", "resource": "general", "effect": "allow" }] }`), or the call can be run
from OpenCode directly. Denials come back as tool errors, never as silent failures. `[]` or `null` turns off the
bridge and only the bridge: no bridge process, no MCP server declared in a session, no host-tool hooks, nothing
exposed. Everything else 0.2.0 changed still holds — the AGENTS.md de-duplication, the 3.2.2 runtime floor with its
placeholder model, and the `thought_level` reasoning-level lookup.

### Tool modes

`toolMode` selects one of two tool sets, for the whole instance:

| `toolMode` | What the model's tools are |
| --- | --- |
| `opencode` (default) | Every tool is one of OpenCode's, reached inside `run_typescript` as `tools.mcp_opencode_host.*`. Vibe's own tools, skills, connectors and the tools of its MCP servers are not available. |
| `vibe` | Vibe's own tools do the work, plus the host tools it has no equivalent for: `glob`, `todowrite`, `question`, `skill`, `subagent` and whatever else the host passes — `list` too when the host offers a tool by that name, which OpenCode 2.5.1 does not. This is the arrangement 0.4.6 had, with `glob` bridged and every background result delivered as a wake. |

Set it as the plugin option `toolMode`, or as `toolMode` in `vibe-agent.json`; the file wins, as it does for every key
both places accept. The mode is read once at activation, and one `vibe-acp` child serves it — a session, the spare and
a discovery child all get the same environment. There is no fallback in either direction: when `opencode` mode cannot
serve a turn it refuses it, and the sentence names the cause and the way back:

> vibe-agent: toolMode "opencode" needs the OpenCode tool bridge, which could not start (…). Set "toolMode": "vibe"
> (plugin option or vibe-agent.json) to use Vibe's own tools.

The cause is one of `the "hostTools" option turns the bridge off`, no JavaScript runtime found to run the bridge (that
sentence names the `bridgeBinary` option and `PATH`), or a bridge that did not say hello after `session/new`. Every
install that had no `toolMode` moves to `opencode` on upgrade; `"toolMode": "vibe"` restores the previous tool set.

#### What `opencode` mode sets on the child

Six Vibe environment variables, merged over your own environment, and nothing else:

- `VIBE_ENABLED_TOOLS=["opencode_host_*"]` — the allowlist. Vibe's catalogue filter keeps the bridge's tools and
  drops every other catalogue name it might have offered.
- `VIBE_DISABLED_TOOLS=[…]` — the denylist: `bash`, `git_bash`, `powershell`, `read_file`, `write_file`, `edit`,
  `grep`, `web_fetch`, `web_search`, `todo`, `task`, `skill`, `ask_user_question` and the five `process.*` tools. Both
  lists are needed, because an agent profile replaces `enabled_tools` outright while `disabled_tools` is concatenated:
  the denylist is what still holds when a profile is active.
- `VIBE_ENABLE_SUBAGENTS=false`, `VIBE_ENABLE_BACKGROUND_PROCESSES=false`, `VIBE_ENABLE_CONNECTORS=false` — Vibe's own
  delegation, background processes and connectors. The first two have an OpenCode counterpart here — `subagent`, and a
  shell command OpenCode moves to the background — and connectors have none.
- `VIBE_DISABLED_SKILLS=["*"]` — Vibe's skill catalogue, so a skill loads through OpenCode's registry instead.

`VIBE_ENABLE_MCP` is never set to `false`: that marks every resolved MCP server disabled, the bridge included, and in
this mode the bridge is the only route a tool has into the turn.

What that leaves is a session whose tools are the ones OpenCode passed, and nothing else: your Vibe connectors and
`~/.vibe/skills` are switched off, and what happens to a `~/.vibe/config.toml` server is in
[Known limitations](#known-limitations). Vibe still lists five of its own tools to the model — `read_file`, `write_file`,
`edit`, `bash` and `skill` — and each call to one is denied, while what OpenCode passed stays out of that list: a bridged
call is made inside `run_typescript`, as `await tools.mcp_opencode_host.<tool>(…)` in an `async function main()`. A
top-level call named `mcp_opencode_host.<tool>` is refused with `unsupported top-level tool`, `search_tool_functions`
lists them all for a query that names the server, and the session's opening note names each bridged tool by its exact
`tools.mcp_opencode_host.<tool>` call name and writes the Vibe builtin beside the bridged tool that replaces it. Every
OpenCode tool is bridged, including the ones `vibe` mode withholds because Vibe has an equivalent, so `read`, `write`,
`edit`, `grep`, `glob`, `shell`, `webfetch`, `websearch`, `todowrite`, `question`, `skill`, `subagent` and `execute` are
all OpenCode's own code, renderers and permission rules — plus `list` on a host that offers it.

#### Long calls, asks and wakes

A bridged call costs one OpenCode request: the turn's stream ends at the call, OpenCode runs the tool, and the next
request carries the result back into the same turn. Four calls therefore cost five OpenCode requests, where the same task
with Vibe's own tools cost one (measured, `docs/spikes/0.5.0-native-mode.md`).

Vibe abandons a bridged MCP call 60.08 s after it starts: the call fails with `client interrupt` and the turn settles
`cancelled`. So a call that has no result 45 s in is answered instead of left to that bound, and Vibe's turn ends
normally:

> OpenCode is still running `<tool>` as call `NONCE-host-N`: it is waiting for the user's approval or for the tool to finish.
> Its result will arrive later as a message `<background-result kind="tool" id="NONCE-host-N" …>`. Do not call `<tool>` again
> for it; end your turn unless your remaining work does not depend on it.

That answer is timed per call. The `run_typescript` program the call is awaited in has a 60 s budget of its own,
counted from the program's start and paused while an approval or hook waits: when it runs out, sleeps end early and
the program stops before its next tool call: the call is not made, and `run_typescript` returns
`ProgramBudgetExceeded`. A call already running is not cut by it: each call made from a program gets the full budget
again, counted from that call's start, so it still reaches its 45 s answer. A shell or subagent call that may run long
belongs in a program of its own, which is what the note tells the model.

The real result then arrives as a new turn carrying
`<background-result kind="tool" id="NONCE-host-N" state="completed" tool="<tool>">…</background-result>`, or one of the other
states a call can end in: `error`, `rejected` for a decline, and `cancelled` for a call the user stopped.
OpenCode runs one step at a time, so a second bridged call while one is still running there is refused with a sentence
naming the call that holds the step; the model is told to end its turn and call again once that result arrives.

OpenCode's own permission rules and dock are the only approval layer. A policy `ask` on a bridged tool is answered by
the user while the call waits, and per call. A declined ask returns `rejected by the user` to Vibe, and its turn
continues. A call the user stops is reported with `state="cancelled"` and left for the next prompt instead of waking
the session. A plugin reload, or a session that ends, loses a call OpenCode is still running, and one warning says so:
`vibe-agent: the plugin stopped while <tool> (NONCE-host-N) was still running in OpenCode; its result will not reach Vibe.`

With the bridge on, both modes deliver every synthetic background result OpenCode publishes — a shell command it moved
to the background, a `subagent`, a code-mode job, a generated image or video — as one `<background-result …>` message
that wakes the session after the turn it was started in.

#### What an agent profile or an enforced config can still do

An agent profile's `enabled_tools` replaces the allowlist, so it can offer Vibe's tools again. The denylist still
refuses the names it lists at the approval gate, and the model sees a failed part reading:

> Vibe tried its own `read_file`. In OpenCode mode Vibe's tools are off; the model was told to use OpenCode's tools.

The turn continues, because a wrong guess by the model is not the session's failure. The same part answers a call Vibe
refused before it ran for another reason: `invalid_tool_call`, which is what a skill its disabled skill catalogue does
not hold fails with, and `tool_arguments_contract_mismatch`. Those are the three codes Vibe calls a refused call
(`_session_api_projection.py:129`), so a refusal that never reached the denylist's gate costs the call, not the turn.

A name the denylist does not know — one a newer Vibe adds — or one an enforced organisation/admin config puts back
above the environment runs, and then the turn cannot continue: its part says what happened, and the session ends with
an error and a toast reading:

> vibe-agent: Vibe ran its own `bash` although toolMode is "opencode". …

An ask for such a call never reaches the user: the plugin answers it rejected itself, so nothing runs, and the same
error and toast follow with a sentence saying the ask was refused.

Vibe's discovery and programmatic routes are the exception and stay allowed, because they have no OpenCode equivalent
and denying them would guard nothing: `search_tool_functions` and `run_typescript`, the latter including `self.sleep`
and `self.wait` inside one program. They render as Vibe's own calls, and `run_typescript` is also the only route to a
bridged one ([Tool modes](#tool-modes)). That program's budget is Vibe's
(`max_elapsed_ms=60_000`, [mistral-vibe#1692](https://github.com/mistralai/mistral-vibe/issues/1692)).

A native call is only detected when Vibe announces it — at its first sight, with the verdict at its terminal update —
because `session/new` reports no tool list. An operation that must not run at all therefore cannot be stopped before
it starts ([the upstream request](docs/upstream/effective-tools-meta.md)).

### The configuration file

The plugin reads one file of its own, `vibe-agent.json`, in OpenCode's global config directory:
`$OPENCODE_CONFIG_DIR` when it is set, otherwise `<XDG_CONFIG_HOME|~/.config>/opencode`. OpenCode roots its global
directories on XDG on every platform, so on Windows that is `%USERPROFILE%\.config\opencode`, not `%APPDATA%`. Creating
the file is optional and nothing else needs to be done after editing it: restart OpenCode, and the plugin reads it at
activation.

```json
{
  "binary": "/home/you/.local/bin/vibe-acp",
  "prestart": true,
  "containment": "job",
  "hostTools": ["subagent"],
  "thinking": "high"
}
```

| Key | Value | Meaning |
| --- | --- | --- |
| `binary` | non-empty string | The `vibe-acp` executable, as the `binary` option. |
| `args` | array of non-empty strings | Extra arguments for `vibe-acp`, as the `args` option. |
| `prestart` | boolean | As the `prestart` option. |
| `bridgeBinary` | non-empty string | The JavaScript runtime for the host bridge, as the option of the same name. |
| `hostTools` | `null`, or an array of names | As the `hostTools` option; `null` turns the bridge off. |
| `toolMode` | `"opencode"` or `"vibe"` | Which tool set every session runs with, as the option of the same name. Absent is `"opencode"`. |
| `containment` | `"job"` or `"taskkill"` | The Windows containment mode ([Options](#options)). **Read from this file only.** |
| `allowPayg` | boolean | `false` refuses a turn before it is sent while the account's Vibe allowance is spent, naming this setting and the reset day; absent follows the account, which is what Mistral does anyway. At most one turn per allowance period can still cross 100%, because the reading that shows it arrives after the turn that spent it. **Read from this file only.** |
| `idleTimeout` | number of minutes, or `false` | How long a session may have nothing to do before its child is ended, as the option of the same name. Five when absent; `0` or `false` never retires. |
| `thinking` | a reasoning level name, or `null` | The level OpenCode's `Default` variant selects for every model. Absent is the model's own strongest advertised level, which is what happened before this setting existed. `null` publishes no level at all, so Vibe keeps the level its own configuration holds. A level the model does not advertise is reported once and its strongest level is used instead; a variant you select explicitly still wins. **Read from this file only.** |
| `thinkingByModel` | object of model ids to a level name, or `null` | Per-model overrides of `thinking`, keyed by the model id Vibe publishes. A model id this Vibe does not list is reported once and ignored. **Read from this file only.** |
| `env` | object of variable names to string values | Environment variables set on `vibe-acp`, over the ones OpenCode was started with. Use it when OpenCode did not inherit a variable Vibe needs, such as `VIBE_TOKEN_STORE`: a desktop app or a background service may not carry your shell's environment. If any entry does not fit, the whole object is ignored with a warning. In `"opencode"` mode the variables that switch off Vibe's own tools still win, and `MISTRAL_API_KEY` is never passed on. It does not affect how the plugin finds `vibe-acp`; use `binary` for that. A `PATH` set here replaces the whole value, and the host-tool bridge looks for `node` on it. **Read from this file only.** |

Two rules decide where a setting may come from. `containment`, `allowPayg`, `thinking`, `thinkingByModel` and `env` are
read from this file **only**, because a cloned project's `opencode.json` can carry plugin options and neither a relaxed
containment, nor a spending switch, nor the level an answer is produced at, nor Vibe's environment may be set by a
repository; the same key in the plugin options is ignored with a warning that names this file. Everything else works from either place, and **the
file wins** over the same option in `opencode.json`.

The file is validated strictly and never fails a start. A key the plugin does not know, and a value that does not fit its
key, are ignored; one warning names the file and lists every entry it left out, and the rest of the file still applies.
A file that is not there is the defaults, with no warning.

### The bundled skill

The package ships one skill, `skills/vibe-agent-host-tools/SKILL.md`, and registers it on OpenCode's own skill registry
when the plugin activates: the `skill` tool serves it beside the user's own skills, OpenCode lists it in its skill
guidance, and it goes when the plugin is disposed. Nothing is written into a skill folder, so no machine needs write
access to one. It is a map of the tools this bridge offers — which tool to reach for, how to delegate with `subagent`
on a named model, and how to look a model id up through `execute` after a refusal — and it is written to stand on its
own in a primary session, in a child session and in a setup with no other plugin installed. A host whose skill registry publishes no
`transform` registers nothing, logs `skill.disabled` once, and keeps serving.

### The startup notice

When the runtime is missing or below 3.2.2, the notice is the placeholder model's reply: pick
`vibe-agent/vibe-not-installed` or `vibe-agent/vibe-outdated` and any message returns the explanation and the command
that fixes it. This works the same in the TUI and the desktop GUI, so it is the reading to rely on.

The package also exports a TUI entrypoint (`exports["./tui"]`, `src/tui.ts`), which the host loads for a plugin whose
`./tui` export resolves, and the TUI shows an `error` toast titled **Vibe Agent** at startup when the runtime does not
resolve — the failure's own message, the command that fixes it, and the note that the placeholder model carries the full
steps. The entry judges the runtime named by [`vibe-agent.json`](#the-configuration-file) or, failing that, the option in
`opencode.json`, so it and the server refuse the same install; a settings file it had to ignore is a `warning` toast in
the same place. A usable runtime and a clean file say nothing at all.

A warning the server raises reaches both surfaces. The server part has no surface of its own and cannot publish the
TUI's own toast event, so it publishes its notices over its own RPC instead: the TUI calls `pending` once at startup and
subscribes to `rpc.opencode-vibe-agent.notice`, shows one `error` or `warning` toast per notice, and drops a problem the
server already reported rather than wording it a second time.

The desktop app reads the same two, through a GUI plugin the package ships: `src/gui-experimental/plugin.toml`, and the
`init.js` window half the manifest hands over, published as `exports["./gui-experimental"]`. A notice shows once per
problem, and the host decides what it looks like: the window shows a toast, and the host shows a system notification
while that window is not in front (`Notifications.Notify`, "shows a notification when the window is not in front"), so
nothing here reads a focus boolean. Pending notices are replayed when a window starts, and when it moves to a server it
has not asked yet, and an id already shown is not shown a second time, so the replay that covers the move leaves one
toast for one problem. An `info` notice is a log line and never a toast. That manifest is OpenCode 2.6.0's format: 2.4.2 and 2.5.x
read only a CommonJS bundle from that subpath and load no notices from this package, so on a desktop app of either, the
TUI is where this plugin's notices appear.

The GUI entry is the reason the plugin declares the id `opencode-vibe-agent`: the app refuses a plugin id that is
`opencode` or nests under it, and the plugin used to declare `opencode.vibe-agent`.

Both surfaces also word the one notice they can raise themselves — a runtime that is missing or too old — with the same
sentence the server uses, so one problem is one toast. What the id change costs is stated in the
[CHANGELOG](CHANGELOG.md#040--2026-12-07): the id names the plugin's storage, so a catalogue cache and a session
mapping written by 0.3.x are not read.

### From source

For development only — normal use should install from npm. Clone the repository and point the plugin entry at the
checkout directory (an absolute path is loaded as a local plugin), then install its dependencies with Bun:

```sh
git clone https://github.com/PVLPM/opencode-vibe-agent
cd opencode-vibe-agent && bun install
```

```json
{
  "plugins": [{ "package": "/absolute/path/to/opencode-vibe-agent" }]
}
```

## Sign in (once)

1. Install the official runtime so `vibe-acp` exists: `uv tool install mistral-vibe`, which links it into uv's
   executable directory — `~/.local/bin` by default, on `PATH` and one of the automatic search roots.
   `uv tool upgrade mistral-vibe` updates it.
2. Sign in with Vibe's own setup flow, on the account that holds the Vibe subscription:

   ```sh
   vibe --setup
   ```

   The browser sign-in stores the Vibe key in the OS keyring (service `ai.mistral.vibe`) and deletes any plaintext copy
   from that run's home `.env`. The plugin reads nothing, stores nothing and copies nothing.
3. **Decide where usage past the allowance goes.** Pay-as-you-go is the account's own setting and the plugin follows it:
   with the top-up off, Mistral refuses a turn past 100% of the subscription allowance; with it on, Mistral bills that
   usage to the top-up. Set [`allowPayg: false` in `vibe-agent.json`](#the-configuration-file) to have the plugin refuse
   such a turn before it is sent instead.
4. Add the plugin entry and restart OpenCode.

The child inherits your environment, with [`env`](#the-configuration-file) from the settings file on top, the variables
`"opencode"` mode sets, and `MISTRAL_API_KEY` always removed. Vibe then selects the credential itself, as it does for a plain `vibe` run — from the OS keyring, or from its own home `.env` if you keep one there. The
plugin does not care which; it checks what Vibe selected.

### What the credential gate verifies

Before the first prompt of each Vibe session, and again after any effective model change, the plugin calls Vibe's two ACP
extensions — `_identity/read` and `_account/read` — and requires all of:

- **not the Team plan** — this provider serves local, non-managed deployments only (every account reports its own
  personal workspace and organisation; those are fine);
- **status `ready`** — Vibe answers this only when the selected model runs on its own inference backend;
- **plan kind `chat`** — every Vibe subscription tier, the free tier included. Plan kind `api` and `mistral_code` are
  other product lines on other allowances;
- **the credential is Vibe's** — either an `apiKey` view whose scope is `vibe` (what the official sign-in stores) or no
  `apiKey` at all, which is Vibe's own user token;
- **a budget view whose `paygEnabled` is a literal boolean.** The setting itself is followed, never overridden: it says
  which allowance the account runs on. An answer the plugin cannot read — no budget view, or a `paygEnabled` that is
  not a boolean — is refused before any prompt, with the value named, because following the account means being able to
  read it.

Anything missing or malformed fails closed. Pay-as-you-go is otherwise the account's own setting, and Mistral enforces
the allowance. The plugin reads the account again after every turn it completes, so a turn that spends the allowance
past 100% with the top-up on is reported once per allowance period (a log line and a toast) instead of billing silently.
With the top-up off, the same turn is refused by Mistral, and the plugin turns that refusal into the sentence that names
the dashboard switch and the day the allowance resets. [`allowPayg: false`](#the-configuration-file) refuses the turn
locally instead, at the cost of at most one turn per period: the reading that shows the allowance is spent arrives after
the turn that spent it.

## Models and reasoning effort

This is an ordinary OpenCode V2 provider. Its models and their reasoning-effort levels are discovered from the installed
runtime and then appear wherever OpenCode offers model selection — Desktop, the TUI, agent configuration and the CLI —
with nothing declared by hand: no `provider` block and no per-model entries are needed to use these models. The one
exception is optional, and it only sets an approval policy (see [Approval modes](#approval-modes)).

Discovery runs one throwaway `vibe-acp` child in an empty directory, sends no prompt, caches the result in plugin storage
and refreshes it in the background after six hours. Each thinking level Vibe reports for a model becomes an OpenCode
**variant** of that model, carrying `thinking`. The levels come from the model's own catalogue entry, so discovery does
not switch Vibe to every model; a runtime that names no levels for one still switches to it, 2–4 s for that model.
Models the account's plan does not include never appear, because Vibe's own model option already leaves them out
(`vibe-acp` 3.2.3 and 3.2.4). On one pinned runtime the ids were `deepseek-v4-1-flash-1017` (`off`, `low`, `high`,
`max`) and `zai-glm-5-3-flash` (`low`, `high`, `max`). **Take the exact ids and levels from discovery** — those are
what one Vibe build advertised, not a contract. OpenCode rejects a variant a model does not have, so never invent a
level.

Four things start a refresh. Activation does, and the background tick does every six hours from activation, so a list a
fresh cache served can be up to about twelve hours old before the tick replaces it. A request for a model this provider
does not hold does too, but only when the client submits over the server API — the desktop app, the web UI, the SDK,
`opencode serve` — because OpenCode reports that refusal as a session failure event; the refresh that follows publishes
the model, and the resend works. `/vibe-refresh-models` does it on demand: it submits nothing to Vibe, so it runs
whichever model the session is on, and it answers in one line — the model ids that were added or removed, `no change`,
or the line a failed discovery wrote ([Vibe commands](#vibe-commands)). The TUI and
`opencode run` raise no such event: the TUI refuses an unlisted model itself, before sending, and
`opencode run -m vibe-agent/<id>` fails with nothing raised, so after adding a model on either, run
`/vibe-refresh-models` rather than waiting for the tick.

Choosing `Default` in the variant menu means **no variant**, so the model runs with Vibe's own `thinking` setting. Every
other menu entry is an explicit level. Discovery publishes the strongest level a model advertises as its settings, which
is what `Default` resolves to; a model that advertises no levels gets no default rather than an invented one.

Each model's **context window** comes from Vibe's own catalogue, because ACP publishes none. Discovery reads
`<vibe home>/model_catalog_cache.json` — the file the runtime fetches for itself — and maps each model's
`max_context_length` onto OpenCode's `limit.context`. An exact id wins; a unique alias is accepted; an id claimed by
several entries with different windows is treated as unknown. Nothing is inferred: a missing, unreadable or malformed
catalogue, or a model it does not list, leaves OpenCode's own default (200 000) in place.

A `limit.context` of your own overrides the window this provider publishes, which is how a model the catalogue does not
list gets its real window. Verified live on 2.4.2 and 2.6.0; the output limit is kept:

```json
{ "provider": { "vibe-agent": { "models": { "<model id>": { "limit": { "context": 123456 } } } } } }
```

### Choosing a model and an effort

**1 — Desktop and the TUI.** Pick a **Vibe Agent** model in the model menu; that model's reasoning-effort levels are its
variants. In the TUI, `/variants` (aliases `/effort` and `/thinking`) lists them, and `Ctrl+T` cycles them. Both lists
come from discovery, so there is nothing to configure first.

**2 — An agent's model.** `agents.<name>.model` takes `provider/model` or `provider/model#variant`:

```json
{
  "agents": {
    "build": { "model": "vibe-agent/deepseek-v4-1-flash-1017#high" }
  }
}
```

**3 — The same selection, structured.** The object form is equivalent, with the variant as its own field:

```json
{
  "agents": {
    "build": {
      "model": { "providerID": "vibe-agent", "model": "deepseek-v4-1-flash-1017", "variant": "high" }
    }
  }
}
```

**4 — The command line.** `opencode run` carries the variant after `#`:

```sh
opencode run --model 'vibe-agent/deepseek-v4-1-flash-1017#high' "summarise this repository"
```

**The root `model` setting keeps no variant.** `model` at the top level of a configuration chooses the default model
only: a variant written there decodes and is then discarded, so a session started from that default runs at the model's
own default effort. Put the effort on the agent, or pick it in the model menu, when it matters.

A fifth path exists — writing Vibe models into an OMO Slim preset — and it is covered in
[its own section](#using-vibe-models-with-omo-slim-optional). It is optional; nothing here depends on it.

### When a model is missing

`vibe-agent/vibe-not-installed` and `vibe-agent/vibe-outdated` are the two placeholder models: either one means the
plugin found no `vibe-acp`, or found one below 3.2.2, instead of a catalogue. Install or upgrade the runtime with the
command that model's reply prints, then restart OpenCode, which runs activation again and resolves the runtime once
more. Activation logs the runtime it settled on — `[vibe-agent] runtime.resolved <binary> v<version>`, or
`runtime.placeholder` with the failure — which is the line a support report starts with ([Diagnostics](#diagnostics)).

With a current runtime, what OpenCode shows may be the cached catalogue rather than what discovery would publish now. A
cache due for a refresh is served while that refresh runs, and the new model appears when it publishes. To see what
discovery finds with no cache in the way, start OpenCode on an in-memory database from the same project folder:
`OPENCODE_DB=:memory: opencode --standalone`, or in PowerShell `$env:OPENCODE_DB=":memory:"; opencode --standalone`.
That run reads and writes a cache of its own and leaves your usual one as it was.

## Images

Attach an image in OpenCode's composer and it reaches Vibe as an ACP image block, so the model sees the pixels. The
provider advertises image input only when two answers agree: the runtime advertises that it takes image blocks
(`agentCapabilities.promptCapabilities.image`), and Vibe's catalogue does not say this
model is text-only (`capabilities.vision`). Both are needed — `zai-glm-5-3` reports `vision: false` while its runtime
accepts images, so the runtime alone would promise a picture to a model that cannot read one. Images travel with
exactly the messages a prompt delivers: a follow-up sends only its own, and a restart's seed carries the images still
visible in the history it re-sends.

**Four media types, 10 MiB, eight per prompt.** Vibe accepts `image/png`, `image/jpeg`, `image/gif` and `image/webp`,
at most 10 MiB decoded each and at most eight image blocks in one prompt. It answers anything outside that with an
error raised while it prepares the prompt — using the same code as an in-turn image failure — so afterwards nobody can
tell a prompt that never ran from one that did. This provider therefore sends only what is inside those bounds, and an
attachment outside them travels as its `[attachment: <media type>]` label instead: the same honest degradation as a
runtime without image support, never a session left uncertain over a picture that never arrived. One warning names the
file and the reason the first time it is dropped — unsupported type, an invalid payload, the 10 MiB limit, or the
per-prompt count — and a later turn that re-sends the same history says nothing again.

A message's lineage key carries a fingerprint of each image it holds, so replacing an attachment with a different image
of the same media type is recognised as a different message instead of being dropped as one already delivered. A
message with no image keys to its own text, so session records written before this existed keep matching.

**The per-model answer comes only from Vibe's local catalogue** (`<vibe home>/model_catalog_cache.json`). ACP cannot
give it: `initialize` publishes one `promptCapabilities` for every model the runtime serves. If that file is missing,
unreadable, or does not list a model, the model is advertised as taking images whenever the runtime does, and what
happens next is Vibe's decision, not this provider's: Vibe describes the image with its own vision fallback when the
active model's provider has one — every model on one Vibe deployment shares a provider, so usually it does — and only
refuses with `Model … does not support images` when none exists.

On a runtime that advertises no image input the provider advertises text only, and OpenCode then replaces the attachment
with its own notice — `ERROR: Cannot read "<name>" (this model does not support image input). Inform the user.` — before
the prompt ever reaches this provider. Vibe reads that notice as text, which is what it is. The provider's own
`[attachment: <media type>]` label is the render for a file part that does reach it.

In `"vibe"` mode two other image paths never pass through OpenCode, and work either way: Vibe's own `read_file` on an
image inside the workspace, and image results from MCP servers you configure in Vibe's own `config.toml` (a Blender
render, for example) are delivered inside Vibe's tool loop. `"opencode"` mode has neither: Vibe's own tools are off
there and the MCP servers in its home contribute no tools (they still start), so an image reaches the model as a prompt
attachment or through one of OpenCode's tools.

## Approval modes

`mode` is a per-model option with four values, default **`ask`**:

| `mode` | What Vibe may do without asking OpenCode |
| --- | --- |
| `ask` (default) | nothing is auto-approved, so every operation Vibe considers an effect asks. It is not a guarantee that OpenCode sees everything: operations Vibe never asks about still bypass it |
| `accept-edits` | edits inside the working directory |
| `smart-approve` | whatever a Vibe utility model decides to allow |
| `auto-approve` | everything |

It is a setting of the model, so a model entry carries it and every agent that selects that model inherits it:

```json
{
  "provider": {
    "vibe-agent": {
      "models": {
        "deepseek-v4-1-flash-1017": { "settings": { "mode": "accept-edits" } }
      }
    }
  }
}
```

That entry sets an option; it does not define the model, which discovery still owns, so nothing else has to be filled
in. OpenCode 2.4.2 has no per-agent form of it: an agent selects a model and a `variant`, and the model carries its own
settings. The mode is applied per session while the session is idle, so it does not leak to your Vibe CLI.

In `"opencode"` mode the setting is still applied to the Vibe session, and there is almost nothing left for it to
decide: Vibe's own tools are off, every tool a turn runs is one of OpenCode's apart from Vibe's two runtime tools, and
OpenCode's own rules answer each call ([Tool modes](#tool-modes)). `auto-approve` therefore moves no tool decision into
Vibe in that mode.

`smart-approve`'s utility model is Vibe's own; it may run on another provider and credential route, outside the gate
above. In `"vibe"` mode `auto-approve` moves every decision into Vibe — OpenCode sees nothing at all.

## What OpenCode does and does not decide

This section describes `"vibe"` mode, where Vibe runs its own tools and asks OpenCode about the effects it considers.
In `"opencode"` mode there is no such gap: apart from Vibe's two runtime tools, every tool a turn runs is one of
OpenCode's, executed by OpenCode under its own rules, and its dock is the only approval layer
([Tool modes](#tool-modes)).

Every `session/request_permission` Vibe emits over ACP is correlated with its tool call and relayed to OpenCode's own
permission assertion, with the effective OpenCode agent and session, mapped to OpenCode's native actions:

| Vibe tool | OpenCode action |
| --- | --- |
| `write_file`, `edit` | `edit` |
| `bash`, `git_bash`, `powershell`, `process.start` | `shell` |
| `read_file` | `read` |
| `grep` | `grep` |
| `web_fetch` | `webfetch` |
| `web_search` | `websearch` |
| an `outside_directory` scope | `external_directory`, asserted first |
| anything else | `vibe`, with the tool name as the resource |

**The relay is per request, not per operation.** What Vibe does without asking is outside it entirely, so the table
above is what a request maps to — never a description of everything Vibe may do, and never a list you can widen by
configuration.

The resources are the invocation values from the call — the path, command, URL or query — relative to the session
directory where they are inside it. A known action whose resource is missing is refused, never downgraded. OpenCode
answers allow, deny or its own interactive prompt; a denial is returned to Vibe as the reject option and a plain
rejection cancels the step. The plugin never answers a session or permanent grant, so no approval ever rewrites
`~/.vibe/config.toml`. When OpenCode's prompt offers "Allow always", that answer is persisted by OpenCode as a project
rule — the exact resource, never a wider pattern: a resource holding a rule wildcard (`*` or `?`) saves nothing and
offers no "always", and an `external_directory` glob is saved as that glob.

**A Vibe tool outside that table asks once per call.** It reaches OpenCode as the generic `vibe` action, with the
tool's own name as the resource, so with no rule for it OpenCode asks every time the tool is invoked — a prompt per
call for a tool Vibe uses in a loop. A rule whose resource is `*` covers them all:

```json
{ "permissions": [{ "action": "vibe", "resource": "*", "effect": "allow" }] }
```

That allows every Vibe tool this table does not map, without asking: the tools your Vibe configuration, your skills and
your MCP servers add, and Vibe's own built-ins that have no native equivalent here. The mapped actions keep their own
rules — `edit`, `shell`, `read`, `grep`, `webfetch`, `websearch` and `external_directory` — so a `vibe` rule does not
allow a shell command or an edit. A narrower rule names the tool: `{ "action": "vibe", "resource": "<tool name>",
"effect": "allow" }`, using the name the ask's resource carries. `permissions` is read at the top level of
`opencode.json`, or on an agent for that agent alone.

**In `"vibe"` mode, OpenCode decides** whole-action rules and those resources. It does **not** reproduce its own
native tool checks for Vibe (shell command parsing, path extraction, web redirect checks), and it never sees an
operation Vibe performs without asking. That includes, at minimum:

- reads and search inside the working directory, and anything your Vibe skills, `AGENTS.md`, hooks or MCP servers allow;
- shell commands on Vibe's shell allowlist — even in `ask` mode;
- `todo`, process output/list/stop and Vibe's scratchpad reads;
- everything the selected mode auto-approves.

This is the trade for `"vibe"` mode's Vibe-native loop. It is stated here because it is the one thing this provider
does differently from an OpenCode-native agent, and no rule of yours can widen or narrow it beyond what Vibe asks
about.

**There are no enforced read-only Vibe roles in `"vibe"` mode.** A research role may use Vibe in `ask` mode with
OpenCode `edit` and `shell` deny rules: that refuses the edits and commands Vibe asks about, but it is not enforced
read-only, because an operation that asks nothing never reaches OpenCode. Label such an agent "not enforced read-only",
or keep strictly read-only work on a non-Vibe agent. In `"opencode"` mode the agent's OpenCode rules are simply the
rules: every call the model makes is one OpenCode executes.

## Skills and MCP

In `"vibe"` mode, configure both with Vibe's own mechanisms, in your own Vibe home — nothing is bridged, imported or
synced:

- skills in `~/.vibe/skills/` (or per project); Vibe discovers them itself;
- MCP servers in `~/.vibe/config.toml`; Vibe launches them natively.

Whatever you configure there applies to every Vibe-backed OpenCode agent in that mode. The provider advertises no ACP
client filesystem or terminal capability, so Vibe runs its own tools and servers, plus the host tools the bridge
exposes. A bridged call is executed by OpenCode's own tool, under OpenCode's own policy.

In `"opencode"` mode neither contributes tools: the session's skills and MCP servers are the ones OpenCode has, a skill
loads through the bridged `skill` tool and OpenCode's own registry, and an MCP server's tools reach the model only if
OpenCode passes them on that request. What a `~/.vibe/config.toml` server does there is in
[Known limitations](#known-limitations); configure servers in OpenCode, as for any other provider.

**In `"vibe"` mode, skills can be advertised twice, and loaded twice.** OpenCode appends its `<available_skills>`
catalogue to the system prompt, and this adapter forwards that prompt verbatim; Vibe in turn advertises the skills it
discovers for itself.
Neither side is wrong, but a model that sees both can load a skill the host already described and pay its full content
on top. The forwarded catalogue is also what Vibe's slash-command preprocessing acts on, so a prompt that mentions a
skill name can be executed as a command rather than read; upstream:
[mistral-vibe#1703](https://github.com/mistralai/mistral-vibe/issues/1703). Vibe's search order is `skill_paths` →
project `.vibe/skills` → project `.agents/skills` → `~/.vibe/skills` → `~/.agents/skills`. **Point `skill_paths` at the
store you already have rather than copying files into a second one**:

```toml
# ~/.vibe/config.toml — reuse OpenCode's store; no copies, no sync
skill_paths = ["<absolute path to .config/opencode/skills>"]
```

The same double-plumbing applies to MCP servers in `"vibe"` mode: one declared in `~/.vibe/config.toml` runs natively
inside Vibe even when OpenCode already runs its own copy of that server for the same session.

**Instructions are sent once.** OpenCode renders each instruction file into the system prompt as an
`Instructions from: <path>` block, and Vibe loads `AGENTS.md` itself, so the two files Vibe is certain to read are
dropped from the forwarded prompt: the session directory's own `AGENTS.md`, and `VIBE_HOME`'s `AGENTS.md` (`~/.vibe`
unless you set it). An `AGENTS.md` in a parent directory or in a subdirectory of the session is still forwarded — Vibe
reads a parent's file only through its own trust store, and a subdirectory's only when the model reads a file beneath
it — and so are `CLAUDE.md`, OpenCode's own `~/.config/opencode/AGENTS.md`, and any layout this build does not
recognise.

## Vibe commands

Vibe's commands that OpenCode lacks are registered as OpenCode commands under a `vibe-` prefix, because OpenCode's own
commands take the plain names. Each one sends `/<name>` and whatever you typed after it into the current Vibe session:

| Command | What it does |
| --- | --- |
| `/vibe-usage` | Shows Vibe plan usage and when it resets. |
| `/vibe-mcp [status \| login <alias> \| logout <alias>]` | Shows MCP OAuth status, logs in to a server, or logs one out. |
| `/vibe-reload` | Reloads Vibe's configuration, agent instructions and skills from disk. |
| `/vibe-log` | Shows the path to the current session's log directory. |

Vibe's other commands are not registered. `/proxy-setup`, `/leanstall`, `/unleanstall`, `/data-retention`, `/help` and
`/retry` typed in a session stay ordinary prompt text and are answered as chat, because only the four above are sent
unwrapped. A name OpenCode claims itself runs OpenCode's command instead: `/compact` is OpenCode's own compaction,
which this plugin answers and mirrors into Vibe ([Compaction](#compaction)).

One command is the plugin's own: `/vibe-refresh-models` discovers the installed runtime's models again and says what
changed. Nothing is submitted to Vibe, so it works whichever model is selected — the one a request has just failed for
included — and it answers in one line: the model ids that were added or removed, `no change`, or the line a failed
discovery wrote. The answer is published as a notice, so a running TUI or desktop window shows it, and it never becomes
a line of the plugin's own log ([Diagnostics](#diagnostics)). It joins a discovery already in flight rather than
starting a second runtime.

The four are offered for every model in the location; with a non-Vibe model selected the text goes to that model
unchanged. Whether one steers or queues is OpenCode's own delivery setting for the message: a steered command
cancels the running turn, a queued one waits its turn.

Typing a name from the table as the whole of a message has the same effect as its `vibe-` command: `/usage` sends the
text `/vibe-usage` sends, and Vibe runs it. What reaches Vibe is decided by the text of the message alone, not by which
command produced it.

Vibe runs a command only when the prompt opens with it, so a command sent on its own after the first message reaches
Vibe as `/name` and its arguments, without the wrapper every other message is rendered into. That prompt carries
nothing else: Vibe's commands take no attachments, so a file or an image sent with one is not passed on, and a command
with further lines of text below it is answered as chat rather than from its first line alone. A session's first
message carries the plugin's system seed in front of it, so a command sent there reaches Vibe as plain text — send
anything else first, then the command. A command delivered together with another message keeps that message's wrapper
and is answered as chat.

## Parallel agents

Each OpenCode session gets its own `vibe-acp` child and its own persistent Vibe session, so several agents run at once:
parallel background tasks, subagent fan-out and OMO-style worker pools each hold an independent child, Vibe session and
approval stream. Turns *within* one session are serialised, because a Vibe session runs one prompt at a time; two
sessions never wait on each other.

Nothing is shared between them beyond your Vibe home. That is also why each session writes its own model and reasoning
level on its first turn even when they already match — otherwise Vibe would inherit them from the shared
`config.toml`, and parallel workers with different selections would overwrite each other.

## Using Vibe models with OMO Slim (optional)

Optional, and only if you already use OMO Slim: the provider works without it, and this section is the only place its
own configuration appears. Vibe works with any OpenCode agent configuration; OMO Slim is one way to route roles. If you
use it, **keep the
orchestrator on the host provider and put Vibe on the worker roles.** The orchestrator's job is to call host tools —
`subagent`, `read`, `grep`, `edit`, the skills and MCP servers OpenCode provides — and with `hostTools` at its default
this adapter bridges that list into Vibe: all of it in `"opencode"` mode, all but the tools Vibe already has in
`"vibe"` mode. What it cannot do is decide when to call them the way the host's own
loop does: Vibe's model chooses its calls, the list is frozen when the Vibe session opens, and a call for a tool that
list does not carry is refused. The workers are where Vibe fits: they receive a task as text and act inside the
workspace.

That is a statement about the orchestrator role, not a restriction on the provider. A Vibe model works as an ordinary
**primary** model: pick it for a session and it answers directly — with OpenCode's tools in `"opencode"` mode, with its
own in `"vibe"` mode — and it can delegate through the bridged `subagent`. Two settings must point at a non-Vibe model
before that is pleasant — see the next section.

```json
{
  "presets": {
    "vibe": {
      "extends": "<your existing preset>",
      "agents": {
        "explorer": { "model": "vibe-agent/zai-glm-5-3-flash", "variant": "low" },
        "oracle": { "model": "vibe-agent/deepseek-v4-1-flash-1017", "variant": "high" },
        "fixer": { "model": "vibe-agent/deepseek-v4-1-flash-1017", "variant": "max" },
        "observer": { "model": "vibe-agent/zai-glm-5-3-flash", "variant": "low" }
      }
    }
  }
}
```

`extends` names the preset you already use, so it inherits everything else — including the orchestrator's model. Replace
`<your existing preset>`, both ids and every `variant` with what your discovery returned, and keep such a preset
non-default: switching back to your own preset is the rollback path. On roles you route to Vibe, set `skills_include_local` to `false`, or the role's catalogue merges
every local skill.

## Titles and compaction need no other model

Neither of OpenCode's non-primary requests has to run on a Vibe model, because neither of them reaches a model at all.

**Titles are bridged.** OpenCode asks the session's model for a title before the first turn. The plugin's `title` hook
answers it with a deterministic title taken from the first message, which is what makes OpenCode skip the title model
call. When Vibe later names the session — its own auto title, or a title after a compaction — the plugin applies that
title too, but only while the session still carries the title the plugin wrote. A rename by the user always wins. If you
set `agents.title.model` yourself, the hook is not called for that request, so your title model keeps its own answer.

**Compaction is answered, not proxied.** The plugin's `compaction` hook returns OpenCode's summary itself — Vibe's own
summary, or a deterministic fallback when Vibe cannot supply one — so no compaction request reaches a model and
`agents.compaction.model` no longer has to point at a non-Vibe model ([Compaction](#compaction)).

A model selection is `"<provider>/<model>"` or `{ "providerID", "model", "variant" }`, and the agent takes one. Any
provider works. A `title` or `generate` request that still reaches this provider fails with an error naming the OpenCode
setting to change, and nothing is sent to Vibe; for `title` that means the bridge did not answer, and
`agents.title.model` is the fallback.

## Compaction

OpenCode compacts a session when its own estimate of the context reaches the window, and when you run `/compact`. Those
requests never reach a model: the plugin answers them in its own `compaction` hook, which asks Vibe to compact the
session the host's history stands for.

- **Vibe writes the summary.** The hook sends Vibe's own `/compact` in the existing Vibe session and returns the summary
  Vibe emits on the completed tool call, so OpenCode stores its checkpoint with Vibe's summary and makes no compaction
  model call. The two updates Vibe sends are correlated by the call id from the start update; the summary's text is never
  used to find its own update. Nothing of the summary is kept in this plugin's session row: the checkpoint is OpenCode's.
- **One Vibe compaction per checkpoint.** OpenCode can write a background summary before compaction is due, and that
  precompute also runs this hook. While the checkpoint the hook answered is still held — no turn has consumed it — a later
  request reuses that text, extended with the asks the newer request carries, instead of compacting a Vibe history that is
  already compacted. A child the idle clock retired is reopened through the normal `session/load` path before `/compact`.
- **A live turn, a failure, an empty answer and an interruption fall back.** The hook answers with a deterministic
  summary built from the request OpenCode would have sent — the objective the conversation opened with and the asks it
  ended on, bounded — and never with an empty summary. A compaction that settles without text is answered the same way and
  is not asked for again. A request that already opens with an earlier checkpoint carries that checkpoint's summary
  forward, so a second compaction deepens the first instead of forgetting it. An interrupted hook sends `session/cancel`
  and answers with the same deterministic text, so Vibe never keeps compacting for a caller that is gone. Leaving
  `agents.compaction.model` unset, the default, is what a Vibe model needs; pointing it at another model is only useful if
  you want that model writing the summary.
- **The Vibe session survives it.** A checkpoint makes the visible history shorter than what Vibe was delivered, and the
  plugin lines the request up against what it delivered rather than against the checkpoint's text: everything delivered
  is behind the checkpoint, so what follows it — and whatever it swallowed on the way, such as the ask that triggered an
  automatic compaction — is all Vibe has not been given. The next turn sends exactly that, in the session it already
  has. A checkpoint this process did not see, one whose messages no longer line up, or one that left nothing to deliver
  restarts the session the way an edit or a fork does: a seeded copy, the checkpoint's own text, and the short notice the
  stream already carries. The last case is real — a compaction taken before your ask entered the history keeps that ask
  inside the checkpoint — and it costs a fresh Vibe session for that turn, never a wrong one.
- **A checkpoint the hook did not serve is mirrored at the next turn.** A turn already running, or a failed `/compact`,
  leaves the plugin to send Vibe's `/compact` before the next turn's prompt, once
  per checkpoint, so Vibe's history and prompt cache are still summarized down to Vibe's own tail instead of being
  rebuilt from the host's summary. A checkpoint the hook already served is not compacted twice. It runs only while that
  session is idle and still holds the history the checkpoint describes.
- **A fork or a revert after a compaction seeds.** The host stops showing the messages a checkpoint replaced, so no
  position in Vibe's journal names a boundary the host can still cut at. Both still work; both pay for a fresh Vibe
  session, as any boundary the journal cannot name does.
- **Vibe's own compaction is not mirrored back.** Vibe compacts inside a prompt and OpenCode compacts in its own runner
  between steps; no plugin surface starts a host compaction from a Vibe turn, and one that did would compact the history
  the running request is still delivering. A long conversation therefore holds two summaries — Vibe's, inside Vibe, and
  OpenCode's — and OpenCode's is the one its context meter counts.

## Token accounting and context

- **Token usage** comes from two ACP sources that mean the same thing: `PromptResponse.usage` (`inputTokens`,
  `outputTokens`, `totalTokens`, `cachedReadTokens`) and the `_meta` of each `usage_update`. Both are cumulative for the
  Vibe session and agree at the end of a turn. A cache read is part of the input, so this provider reports `total` = the
  whole prompt, `cacheRead` = the cached part and `noCache` = the rest.
- **Context occupancy** — what OpenCode's context meter and its automatic compaction read — is one assistant message's
  token sum. A Vibe turn makes many internal model calls, so reporting the turn's cumulative prompt there showed a whole
  turn's consumption as one context (`Context: 100% — 9.5M of 1.0M`). This provider therefore reports the final call's
  prompt and cache read, as OpenCode's own Claude Agent provider does, and keeps the turn's accumulated output. The
  final call is taken from the two `usage_update` snapshots that bracket it, and only when they reproduce
  `usage_update.used`; when that check fails, or a counter reset, the prompt stays unknown rather than being guessed.
  Accumulated input cannot travel beside occupancy through OpenCode's provider interface, which offers one `tokens`
  object for both. Upstream: [opencode#67166](https://github.com/anomalyco/opencode/issues/67166).
- **Tokens per second** is OpenCode's own figure, computed per step as output plus reasoning tokens over that step's
  streaming window — first token to end of stream (`packages/util/src/session-turn.ts`). With a direct API a step is one
  model call, so the window is that call's generation and the tool time around it is outside. Through this provider a
  step is a Vibe turn, or the stretch of one up to a call to an OpenCode tool, which ends the step: several model calls
  and Vibe's own tool runs share one window, so the same model speed reads as a lower figure here. The window is the
  same wall-clock measurement either way, so the duration is comparable; the rate answers how much of a step's wall
  time produced text, and a turn spends part of it running tools. Vibe counts reasoning tokens inside its output count
  and reports no split, so the figure includes them and OpenCode shows reasoning as zero.
- **Cost** — what the session has spent, valued as the API would price it — is shown in the prompt footer as
  `Vibe ≈ $0.42`. Vibe prices a turn itself and reports a cumulative figure; that meter is added up turn by turn, where a
  reading at or above the last contributes its rise and a reading below it is a meter that restarted, so its whole value is
  what has run since. This provider still publishes no price of its own: the only input an AI SDK provider could price is
  one internal call's prompt out of many, so a rate here would read far below the truth and inflating the counters to
  compensate would corrupt both the context meter above and compaction. When the runtime reports no price, the figure is
  reconstructed from Vibe's cumulative tokens at models.dev's Mistral price. A `-vibe-free` model reads `$0.00`; a model
  with no published price shows nothing rather than a guess. The desktop app's session slots take plain data and this build
  registers none, so the figure is a TUI view for now.
- **Output limit** is the figure OpenCode's own models.dev catalogue states for the same model, because Vibe publishes no
  output cap: it is not a Vibe capability. The provider transform reads the `mistral` record models.dev has already
  loaded and publishes its `limit.output`, matched first by the model's exact id and then through the aliases Vibe's
  catalogue lists for it, so `zai-glm-5-3-flash-vibe-free` takes the 131 072 its metered alias states. A model that
  catalogue does not publish, a cap that is not a positive integer and aliases that disagree all leave OpenCode's own
  default (32 000) standing, which is a figure the host chose rather than this plugin's guess. It is metadata for the
  host and never a capability claim, so a request should not be sized to it.
- **Two compactions exist, and both are served.** Vibe compacts its own session when its context reaches the model's
  threshold (`auto_compact_threshold`); OpenCode's own automatic compaction fires from the measured prompt and is
  answered by this plugin, which asks Vibe to compact and stores the summary Vibe emits
  ([Compaction](#compaction)). A checkpoint the hook could not serve is mirrored at the next turn, and OpenCode keeps the
  plugin's deterministic summary. OpenCode's summary is the one its context meter counts.

## Sessions, reloads and recovery

- **One persistent Vibe session per OpenCode session.** A plugin restart, a cancelled turn, a crashed child and an idle
  retirement all respawn `vibe-acp` and `session/load` the same Vibe session, so context survives host reloads. A steer
  is the exception: it keeps the child it cancelled.
- **A message sent while a turn runs steers it.** OpenCode delivers a message typed mid-turn as a steer: the plugin
  cancels the running Vibe turn with `session/cancel`, and the host's next request carries the message to the same
  session, so neither the child nor the conversation is lost. The cancelled turn ends as a normal stop, keeps what it
  had already streamed, and any tool call it was running is settled as an error. A message sent with
  `delivery: "queue"`, a notification from a background child, and a session with no turn running all leave the running
  turn alone; a delivery change that promotes anything to `steer` cancels it, because that event carries no item type
  and a compaction or a background result promoted that way steers like a typed message. A steer typed while a bridged
  host-tool call runs is delivered by the continuation that carries the tool result, so that call is not cancelled.
  Cancelling a steered message before it reached Vibe cancels nothing: the recorded steer goes with it. After it reached
  Vibe the cancel is already sent, and taking the message back does not bring the interrupted turn — or the answer it
  was writing — back. `delivery: "queue"` is the choice for a message you may withdraw, because it leaves the running
  turn alone until that turn ends.
- **Interrupted turns end safely; they are not resumed automatically.** A turn cut off by a reload, a crash or a cancel
  ends without continuing the answer it was writing, and nothing is replayed on your behalf. Send another message and
  the conversation continues on the same Vibe session — the delivery accounting below is what decides whether that
  message *or the lost one* is sent.
- **A request of unknown outcome is never replayed.** The plugin records a request as in flight before the prompt
  leaves, then replaces that record with the delivered counts as soon as Vibe's own first notification arrives, because
  Vibe journals a prompt and echoes it before it runs anything. Only acceptance is recorded, never dispatch: a request
  the runtime rejects before it starts a turn — a protocol error, or the stale-turn refusal below — is taken back, so
  the next turn sends that message again instead of skipping it. Every error a turn can raise once it is running stays
  uncertain and keeps the marker.
- **Ambiguous recovery is fail-closed.** A row that still carries only the in-flight marker is reopened with
  `session/load` and settled on evidence: the replay must end with exactly the message that marker describes *and* hold
  one user message more than the marker started from, which is what tells a repeated "Continue" apart from the request
  that never arrived. When it cannot prove that, a compacted or trimmed replay cannot show the message never arrived, so
  the session keeps its refusal and nothing is sent — and a recovery that cannot be recorded refuses the request rather
  than run on a count that was never stored.
- **A session reopened on a turn Vibe still calls running is recovered.** A crash can leave Vibe's own turn active,
  and `session/load` reopens the session with it still reported as running, so the next prompt is refused with
  "A turn is already running" and every later one would be too. Nothing of that prompt was admitted, so the plugin
  cancels the abandoned turn and resends the identical prompt while the refusal stays that one: `session/cancel` is a
  notification, Vibe finishes the teardown asynchronously, and a prompt that arrives before it does is refused the same
  way. The abandoned turn keeps reporting while it is torn down, and those updates arrive as this session's own, so
  between resends they are ignored rather than shown, counted or read as the prompt being taken; one that lands while a
  resend is in flight can still count, and is taken back if every resend is then refused. The resends
  wait 250 ms, 500 ms, 1 s, 2 s and then 4 s, and the wait ends as soon as the turn is fenced. The session then
  continues where it was instead of being wedged. A refusal that survives those five resends is reported to you
  unchanged, and its request is taken back: nothing of it stays recorded as delivered, so that message goes out with
  your next one instead of being skipped.
- **History lineage prefers a native branch, then restarts.** If an OpenCode request no longer extends the user messages
  already delivered (you edited or reverted a message, switched provider, restored a fork), the plugin first uses Vibe's
  `session/fork` or `rewind/to` when the boundary is the edge of one Vibe prompt. That keeps the retained session's tool,
  approval and cache state. The boundary is found by position: the plugin stores one small count per Vibe journal entry,
  the `session/load` replay supplies the entry ids, and the `k`-th OpenCode user message is placed in the entry those
  counts put it in — so three identical "go" messages name three different entries. A boundary inside a multi-message
  prompt, a runtime without those methods, or a failed branch operation falls back to a new Vibe session seeded with the
  rendered OpenCode history, with a short visible notice; that first request is not cache-warm. The workspace stays
  OpenCode's: it restores the files a revert touches, and the plugin asks Vibe not to.
- **A host plugin reload ends running Vibe turns**, and the next turn respawns. OpenCode also keeps the language model
  it built before the reload, so each activation routes its cached models by a per-request generation header and they
  keep working instead of failing with "the plugin is shutting down"; a request that arrives while no generation is
  registered is refused with a message saying nothing was sent. `OPENCODE_DISABLE_FILEWATCHER=1` on the OpenCode process
  avoids the reload entirely, at the cost of hot reload. Underlying host behaviour:
  [opencode#67116](https://github.com/anomalyco/opencode/issues/67116).
- **A background result survives a plugin reload.** A bridged `subagent` notification enqueued between two requests no
  longer disappears when the plugin reloads: its id is stored in the session row beside the committed ones. The reload's
  first request is sent without the row's wake ids, because the wake ids are published while that request is being built
  and the row is read later; a pending id that request's own message ids carry is committed when the prompt is accepted,
  and one it does not carry is published as a wake on the later request that carries it. An id leaves the pending set
  only where an accepted prompt commits it, or where you cancel that message. A notification id the ledger already
  commits is dropped from a request rather than refusing the whole turn, and only the request's new message runs.
- **A backgrounded bridged call does not survive one.** Its result would have to be posted back as a wake, and the
  object that owned the park is gone with the reload, so one warning names the call and says its result will not reach
  Vibe ([Tool modes](#tool-modes)).

## Known limitations and planned work

### Known limitations

#### Waiting on Vibe

- **In `"opencode"` mode, Vibe still lists five of its own tools to the model, and a bridged tool is callable only from
  inside a program.** `read_file`, `write_file`, `edit`, `bash` and `skill` stay in the model's own list on 3.2.3 and
  3.2.4 whatever the six levers say, and every call to one is denied; `search_tool_functions` and `run_typescript` stay
  beside them and run. A server declared on the ACP session is programmatic-only, so a bridged call is written
  `await tools.mcp_opencode_host.<tool>(…)` in an `async function main()`, a top-level call named
  `mcp_opencode_host.<tool>` is refused with `unsupported top-level tool`, and the program it runs in has a 60 s budget:
  a call after that is not made, and `run_typescript` returns `ProgramBudgetExceeded`
  ([docs/upstream/acp-mcp-model-access.md](docs/upstream/acp-mcp-model-access.md),
  [Long calls, asks and wakes](#long-calls-asks-and-wakes)). The session's opening note names each bridged tool by that
  call name, so the route is in the model's own instructions ([Tool modes](#tool-modes)). Upstream:
  [mistral-vibe#1552](https://github.com/mistralai/mistral-vibe/issues/1552),
  [mistral-vibe#1692](https://github.com/mistralai/mistral-vibe/issues/1692).
- **In `"opencode"` mode, a native Vibe call is detected only when Vibe announces it.** A call arrives as a tool update —
  first sight, with the verdict at its terminal update — and `session/new` reports no tool list, so the plugin cannot
  refuse one before it starts ([docs/upstream/effective-tools-meta.md](docs/upstream/effective-tools-meta.md)). A
  denied call costs a failed part; a call that ran ends the turn, and its side effects stay.
- **The `"opencode"` denylist is version-keyed.** It names the tools this build knows about, so a built-in a newer Vibe
  adds is not in it. That call is the one that ends the turn, and it is the reason the agent-profile and enforced-config
  overrides are named in the error
  ([docs/upstream/builtin-tool-families-off.md](docs/upstream/builtin-tool-families-off.md)).
- **In `"opencode"` mode Vibe still starts your own MCP servers.** Their processes and connections are Vibe's, not this
  plugin's, and none of the six levers switches them off: `VIBE_ENABLE_MCP` is deliberately never set, because it would
  remove the bridge too. The allowlist keeps their tools from the model only, so a failing server's
  `MCP server '<name>' failed to connect: …` line still appears in Vibe's reply. A server that is noisy or slow to start
  there is fixed in your Vibe config, not in this mode
  ([docs/upstream/session-mcp-servers-only.md](docs/upstream/session-mcp-servers-only.md)).
- **Native branch needs a prompt-edge boundary.** Vibe's fork cursor is a user-message journal id and its rewind cursor
  removes that whole journal entry. A boundary inside a prompt that carried several OpenCode user messages cannot be
  named exactly, so it uses the lineage seed instead. Forking before the first message is an empty fork, which Vibe
  rejects; that boundary also falls back.
- **`session/fork` is unstable in ACP, and `rewind/to` is Vibe's own.** Vibe 3.2.0 marks the fork method unstable and
  serves `rewind/to` as an extension whose wire name carries ACP's `_` prefix, with no capability flag for it; the plugin
  only forks when the runtime advertises the capability and only rewinds on a runtime this build's version floor admits.
  An older runtime answers the request with `-32601` or `-32602`, and a newer one whose payload changes answers with an
  error too. Either way nothing is cut and the seed above runs, so an upgrade or a downgrade costs the native session,
  never the turn.
- **In `"vibe"` mode, host MCP tools are capped at 60 s.** Vibe caps every tool call an ACP *client* provides, and this
  plugin declares its bridged tools that way; a call that outlasts the cap fails closed with an `isError` result and
  the step aborts. Servers in Vibe's own `config.toml` run natively and are not affected. Upstream:
  [mistral-vibe#1692](https://github.com/mistralai/mistral-vibe/issues/1692).
- **In `"opencode"` mode, each bridged call costs one OpenCode request, and a call with no result at 45 s becomes a
  wake** ([Long calls, asks and wakes](#long-calls-asks-and-wakes)). That answer is timed per call; the
  `run_typescript` program the call runs in has its own 60 s budget, and a call after that is not made: `run_typescript`
  returns `ProgramBudgetExceeded`. A shell or subagent call that may run long belongs in a program of its own.
- **The tools offered to a Vibe session are fixed for that session.** Vibe has no per-tool switch over ACP and asks
  a server for its tools once, so a tool that appears later arrives with the next session
  ([Options](#options)).
- **Steering cancels the running turn.** A native Vibe tool running at that moment — in `"vibe"` mode — is interrupted
  and its side effects stay, the answer being written is not continued, and the message starts a new turn in the same
  session. A steer typed while a bridged call is parked is delivered by the continuation that carries the call's
  result, so that call is not cancelled. OpenCode's default delivery for a message typed mid-turn is `steer`; a message
  set to `queue` waits for the turn
  ([Sessions, reloads and recovery](#sessions-reloads-and-recovery)). A steered message you withdraw before it is sent
  cancels nothing, and one that already reached Vibe cannot be taken back: the interrupted turn is not resumed.
- **A forced cancel restarts the child.** On cancel the plugin sends `session/cancel` and waits a bounded time. If the
  prompt does not settle, or the child's tree holds anything besides `vibe-acp`, the tree is terminated; the next turn
  joins that retirement, respawns and `session/load`s the session. A cancelled turn's external effects and cache state
  are not guaranteed, and a prompt with an unknown outcome is never resubmitted.
- **Vibe writes to its own home.** Applying `model` and `thinking` persists them as your Vibe CLI defaults, and Vibe
  writes migration notes, session logs and caches there. Starting an adapter session can change what `vibe` runs by
  default; `mode` is per session and does not leak. Upstream:
  [mistral-vibe#1704](https://github.com/mistralai/mistral-vibe/issues/1704).
- **A runtime that sends no compaction checkpoint gives no notice of Vibe's own compaction.** The `<opencode-system>`
  block is not re-sent after one, so the session keeps instructions the compaction may have dropped
  ([docs/upstream/compaction-event.md](docs/upstream/compaction-event.md)).
- **ACP publishes no context window.** It is read from Vibe's catalogue file instead, so a model missing from that file
  keeps OpenCode's 200 000 default. A `limit.context` of your own overrides both
  ([Models and reasoning effort](#models-and-reasoning-effort)).

#### Waiting on OpenCode

- **OpenCode's `edit` and `write` tools carry an upstream "TODO: Add snapshots / undo after design exists".** A bridged
  edit is a real edit with its diff in the tool part, and OpenCode's session-level step snapshots and revert still
  apply; per-call undo does not exist yet.
- **In `"vibe"` mode, approval feedback is grouped by session.** No OpenCode tool-call id reaches a provider, so
  OpenCode's UI attributes
  a relayed approval to the session, not to a specific message.
- **A model added to Vibe after the last refresh is refused by OpenCode, before a request reaches this plugin.** The
  client reports `Model unavailable`; with another provider configured, OpenCode 2.6.0 can answer the same prompt on a
  different configured model instead, and then no automatic refresh starts from it, so `/vibe-refresh-models` is how
  the new model is picked up. A client that submits over OpenCode's server API — the desktop app, the web UI, the
  SDK, `opencode serve` — reports that refusal as a session failure event, and the plugin's refresh runs from it, so the
  resend after the refresh works; `/vibe-refresh-models` makes the model appear without one. The
  TUI refuses an unlisted model itself, before sending, and `opencode run -m` fails with no event at all: there the
  refresh is `/vibe-refresh-models`, or the background tick, which runs every six hours from activation, so a
  long-running OpenCode can hold a list up to about twelve hours old. Activation is not held on an empty cache either:
  the first start registers the provider and begins its discovery pass, so a message sent while that pass runs can fail
  once with `Model unavailable`, and a resend after it finishes works
  ([Models and reasoning effort](#models-and-reasoning-effort)).

#### By design or in this plugin

- **A session's first message waits for Vibe to start when no spare is ready.** `prestart` warms one process per
  OpenCode location, and a session in another directory spawns on its first message
  ([Options](#options), [Parallel agents](#parallel-agents)).
- **A `vibe-*` command runs only as a follow-up message that is nothing but the command.** Sent as a session's first
  message, with further lines of text below it, or delivered together with another message, it is ordinary text and is
  answered as chat, and a command's prompt carries no attachment ([Vibe commands](#vibe-commands)).
- **A delegated `subagent` child runs in the background.** Its later result reaches the session as a wake, delivered
  after Vibe ends its current turn.
- **In `"vibe"` mode, operations Vibe performs without asking never reach OpenCode's permission rules.** It is not a
  guarantee that
  OpenCode sees everything: operations Vibe never asks about still bypass it
  ([What OpenCode does and does not decide](#what-opencode-does-and-does-not-decide)).
- **A crashed child is retired, not inherited.** If `vibe-acp` exits on its own mid-turn, the plugin terminates what is
  left in its containment — descendants included — and the turn fails; it is not retried.
- **On Windows, in `"vibe"` mode, a model may pass Git Bash paths to file tools.** Vibe's shell there is Git Bash, and
  a model sometimes
  writes `/c/Users/...` into `write_file` or `edit`. Vibe resolves that outside the workspace and asks for an
  outside-directory scope, which reaches OpenCode as `external_directory` on `C:/c/Users/...`. Deny it: approving would
  write under `C:\c\...`.
- **Local, non-managed deployments only.** The organisation-managed Team plan is refused.

### Planned

- `subagent_wait`: waiting for a child inside one tool call.
- Delivering a message typed mid-turn into the running turn instead of cancelling it. It needs an upstream `vibe-acp`
  method: the steer this version sends cancels the turn
  ([Sessions, reloads and recovery](#sessions-reloads-and-recovery)).
- Per-session tool toggles, if Vibe adds a switch for them.
- Notifications in the desktop app for a notice raised before the app window exists. The window replays the server's log
  when it starts, so nothing is lost; what is missing is a toast for a window that has not opened yet.

### Diagnostics

Every warning and error the plugin raises is one line, written twice: on stderr and in the plugin's own log file. The
line is `[vibe-agent] <message>`, and it is in `opencode-vibe-agent.log` inside OpenCode's log directory, next to the
files OpenCode rotates itself ([Troubleshooting: where the logs are](#troubleshooting-where-the-logs-are)) — OpenCode
does not keep a plugin's stderr, so the file is the copy a report is read from. A repeat of the same line at the same
level is dropped, so a discovery that fails on every refresh leaves one line per reason rather than one per attempt.
`info` notices (`runtime.resolved`, `skill.registered`, `tools.bridged`) are log lines only. The one notice shown
without a line of its own is `/vibe-refresh-models`'s answer: it reports the run that just happened, and the failure it
can carry is the line the refresh already wrote ([Vibe commands](#vibe-commands)).

Every one of those lines is also a toast on the surface that is running, and so is the catalogue command's answer
([The startup notice](#the-startup-notice)): the TUI shows what the server replayed or published — the settings file's
ignored entries, an option it cannot honour, a runtime that is missing or too old, a discovery or catalogue failure, the
containment opt-in, a bridge or skill that could not be registered, a credential refusal — plus what it reads itself at
startup. An `error` stays up 20 s and a `warning` 8 s. In the desktop app a window shows a toast, and the host shows a system
notification while that window is not in front. An `info` notice is never a toast.

One line is printed at every activation whatever `VIBE_AGENT_DEBUG` says: `runtime.resolved <binary> v<version>`, or
`runtime.placeholder` with the failure. The catalogue reports itself as well, because an activation that offers no model
is otherwise silent: one `discovery.failed` line carrying the reason and its cleanup cause, or a bounded reason for an
error shape it cannot read; `catalog.empty` when discovery returned no models, so the list the cache held stays as it
was; and `catalog.failed` when a discovered catalogue could not be written, or the provider could not be reloaded after
it. A refresh aborted by teardown reports nothing, and a settings file with an entry the plugin could not use is one line
naming the file. Set `VIBE_AGENT_DEBUG=1` in the OpenCode process environment to write
one line per lifecycle event as well (`child.started`, `session.created|loaded|reused`, `config.selected`,
`permission.answered`, `turn.fenced`, `turn.orphaned`, `turn.orphan_retry`, `turn.orphan_update`, `session.retired`,
`tools.received`,
`tools.advertised`, `tools.skipped`, `tools.no-delegation`, `wake.enqueued`, `wake.dropped`,
`park.injected|background|resolved|refused|abandoned|lost`, ...). The lines carry session ids, tool names, outcomes and reasons, never
prompt, file or credential content, each payload is capped at 400 characters after the same redaction every message
crosses, and one activation writes at most 200 of them — then one `debug.suppressed <n>` line says how many it dropped.
Start the server with `--print-logs` to watch the same lines live.

## Troubleshooting: where the logs are

OpenCode does not record a plugin's stderr, so the plugin keeps its own log file beside OpenCode's. Every warning and
error it raises, and every line `VIBE_AGENT_DEBUG` adds, is appended there with the instant and the process id:

| OS | File |
| --- | --- |
| Linux | `~/.local/share/opencode/log/opencode-vibe-agent.log` |
| macOS | `~/.local/share/opencode/log/opencode-vibe-agent.log` |
| Windows | `%USERPROFILE%\.local\share\opencode\log\opencode-vibe-agent.log` |

`XDG_DATA_HOME` replaces `~/.local/share` when it is set, on every platform, which is the rule OpenCode itself uses for
the directory — on Windows too, so the file is never under `%LOCALAPPDATA%`. `grep '\[vibe-agent\]' <file>` is the
starting point for a report; the same lines are on the server's stderr, which `--print-logs` shows live.

Each line looks like `2026-12-07T08:24:47.123Z [4242] [vibe-agent] runtime.resolved /usr/local/bin/vibe-acp v3.2.0`, and
every OpenCode process appends to the same file.

The file is bounded and nothing has to be cleaned up by hand. Past 1 MiB it is renamed to `opencode-vibe-agent.log.1`
and a fresh file is started, so a rotation that works leaves neither file holding more than 1 MiB plus the line that
made it exceed, and there is only ever one backup: the one a rotation replaces is the only copy that goes. A refused
rotation does not lift that bound either, which is what another process's open handle on Windows causes for as long as it
holds the file: once the live file reaches 2 MiB, a line whose rotation was refused stays on stderr instead of entering
it. The live file therefore never holds more than 2 MiB plus one line, and the backup no more than the live file a
rotation renamed, so the pair is bounded at 4 MiB in the worst case and at 2 MiB while rotations keep up. One
`log.rotation_blocked` line on stderr says which file stopped and at what size, and the file takes lines again by itself
once a rotation succeeds or another process has rotated the oversized file away. A write that fails — a directory with no
room, a permission problem — disables the file for that process after one `log.disabled` line on stderr: the plugin keeps
serving turns and keeps writing its stderr lines.

## What is written where, and rollback

| Location | What | Written by |
| --- | --- | --- |
| `vibe-agent.json` in OpenCode's global config directory | Your own settings for this plugin ([The configuration file](#the-configuration-file)). Read at activation and by the TUI entrypoint; never written. | you |
| OpenCode plugin storage | `opencodeSessionId → {vibeSessionId, seen, messages, foreign, journal, wakes, pending, inflight}`, where `seen` is a count and a hash over the delivered messages' lineage keys — their rendered text plus a fingerprint per attached image, never the text or the payload itself, `foreign` is the ids of the assistant messages another provider produced that this Vibe session already received, `journal` is one `{ id, covers }` per Vibe journal entry — the id a `session/load` replay named it by and how many OpenCode user messages it carries, ids and counts only — `wakes` and `pending` are message ids a background result and a delivery still owe this session, and `inflight` marks a request that was admitted but whose outcome was never recorded. No message text. | this plugin |
| The OS temp directory, `opencode-vibe-agent/` | one `discovery-*` directory per catalogue refresh, removed when that refresh ends; `discovery-*` entries older than 30 minutes are swept at the next activation, and so are 0.1.1's own `vibe-agent-discovery-*` directories beside it, within one budget of 200 removals per activation. A parent that is a link, a file or another user's directory is neither entered nor swept, and discovery falls back to `vibe-agent-discovery-*` beside it. On Linux and macOS, a bridge socket a crashed host left in the temp directory is swept at the next activation once nothing answers on it, and is never removed while it does. | this plugin |
| OpenCode's log directory, `log/` | `opencode-vibe-agent.log`, one line per warning, error and debug note, each stamped with the instant and the process id; past 1 MiB it becomes `opencode-vibe-agent.log.1` and a fresh file starts, so a rotation that works leaves each file under 1 MiB plus the line that made it exceed, and a rotation that is refused stops the live file at 2 MiB plus one line instead of letting it grow ([Troubleshooting](#troubleshooting-where-the-logs-are)). | this plugin |
| Your Vibe home (`~/.vibe`, or your `VIBE_HOME`) | Vibe's own `config.toml` defaults (model and thinking, when a session selects them), migration notes, session logs, caches | Vibe |
| OS keyring | the Vibe credential | Vibe's setup flow |

Nothing else is written: no generated home, no copied config, no credentials, no logs of prompts. To roll back, remove
the plugin entry from your OpenCode configuration and restart. The provider and its models disappear; delete the
plugin's storage if you want the session mapping forgotten. Your Vibe home is yours — restore it from your own backup if
a session's model selection overwrote a default you cared about.

## Development

```sh
bun install
bun run verify                       # type check, then the test suite
bun run test                         # scripted fake Vibe, real contained child, no model calls
bun run pack:release-package         # pack the release tarball once into package-artifacts/
bun run verify:release-artifact      # prove the recorded tarball is unchanged
bun run verify:package-contents      # review the tarball's own file list
bun run smoke:packed-package         # install the tarball in an empty directory and load it
```

The test suite needs no Vibe account and makes no model call: it drives a scripted fake runtime over a real contained
child.

[`CONTRIBUTING.md`](CONTRIBUTING.md) covers the layout, the conventions and the release process.
[`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md) covers the scripted harness, live runs against a real OpenCode, hot
reload and the common pitfalls.
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) is the design contract the code is written against, cited from source
comments as `ARCHITECTURE §x.y`.

## License

MIT. The full text is in [LICENSE](LICENSE); [NOTICE](NOTICE) records the upstream attribution — the streaming adapter
follows OpenCode's MIT-licensed `claude-agent` provider, and Mistral Vibe (Apache-2.0) is driven over ACP rather than
vendored.
