# opencode-vibe-agent

Mistral Vibe as an [OpenCode](https://github.com/anomalyco/opencode) V2 provider. The package registers the provider
**`vibe-agent`**, and each of its models is the official Mistral Vibe runtime (`vibe-acp`) driven over the Agent Client
Protocol on stdio, authenticated by your own Vibe sign-in.

![An OpenCode session on a Vibe model calling bridged host tools, loading the bundled host-tools skill, and running three subagents](https://raw.githubusercontent.com/PVLPM/opencode-vibe-agent/main/docs/media/demo.gif)

It is a general-purpose provider. Any OpenCode agent, subagent or plain interactive session can select a Vibe model,
and nothing in the package depends on a particular orchestration setup. OMO Slim is one optional way to route roles onto
it, covered [below](#using-vibe-models-with-omo-slim-optional).

Vibe keeps its own agent loop and its native capabilities: shell, file operations, search, `AGENTS.md` and project
context, skills, MCP servers, sessions, compaction and caching. The plugin supplies only the integration OpenCode cannot
do itself: one `vibe-acp` child per OpenCode session, one persistent Vibe session inside it, every ACP permission
request Vibe emits relayed to OpenCode, and usage reported back. It writes no Vibe configuration file itself, generates no Vibe home and has no tool
policy of its own.

| Who | Does what |
| --- | --- |
| OpenCode | sessions, messages, permission policy, token accounting, and which model answers |
| Vibe | its own agent loop, tools, skills, MCP servers, compaction and caching |
| this package | the boundary: process lifecycle, ACP session, approval relay, usage mapping |

## Requirements

- **OpenCode V2**, built against `@opencode/plugin` 2.4.2 and the AI SDK `LanguageModelV3` interface.
- **The official `vibe-acp` runtime, 3.2.0 or newer**, installed and signed in. The plugin never downloads it. A missing
  or older runtime does not fail activation: the provider registers one placeholder model (`vibe-not-installed` /
  `vibe-outdated`) whose reply is the command that fixes it. Keep this install your own: `uv tool install mistral-vibe`
  puts `vibe-acp` in `~/.local/bin`, and another application's managed copy is upgraded on that application's schedule.
- **A Vibe subscription** with pay-as-you-go **disabled** — see [Sign in](#sign-in-once).
- **Bun** on the host that runs OpenCode. The Windows containment path uses `bun:ffi` and fails closed when the runtime
  cannot provide it.

## Install

Install it with one command, then restart OpenCode:

```sh
opencode plugin add opencode-vibe-agent
```

The command installs the package from npm and adds it to your global OpenCode configuration. To pin a release, name it:
`opencode plugin add opencode-vibe-agent@0.2.0`.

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
  "plugins": ["opencode-vibe-agent@0.2.0"]
}
```

Then restart OpenCode. On a hot-reload setup it also picks the plugin up when the config changes; when in doubt,
restart. The provider appears as **Vibe Agent** (`vibe-agent`).

### Options

| Option | Type | Meaning |
| --- | --- | --- |
| `binary` | absolute path | The `vibe-acp` executable. Must be an absolute path to an existing file; anything else is treated as no runtime found. |
| `args` | string array | Extra arguments for `vibe-acp`. |
| `hostTools` | string array, or `null` | On by default, and by default it exposes whatever tools OpenCode passes the provider, minus the ones Vibe already has (`bash`, `shell`, `read`, `write`, `edit`, `patch`, `multiedit`, `apply_patch`, `grep`, `glob`, `list`, `webfetch`, `websearch`, `task`). An explicit array is an allowlist by name. `[]` or `null` turns off the bridge and only the bridge: no bridge process, no MCP server, no host-tool hooks. The AGENTS.md de-dup, the 3.2.0 floor and the `thought_level` lookup apply either way. See below. |
| `bridgeBinary` | absolute path | The JavaScript runtime that runs the private host-tool bridge. Must be an absolute path to an existing file — anything else fails activation. Defaults to `node` on `PATH`; with no runtime at all the bridge is disabled with a `hostTools.disabled` log line and everything else keeps working. |

When `binary` is unset the plugin looks, in order, at `VIBE_ACP_PATH`, the absolute entries of `PATH`, and the `uv`
tool directory: `UV_TOOL_BIN_DIR` when it is set, else `XDG_BIN_HOME`, then `$XDG_DATA_HOME/../bin`, then
`~/.local/bin`; and, when `UV_TOOL_DIR` is set, the tool's own environment at `UV_TOOL_DIR/mistral-vibe/bin`
(`Scripts` on Windows). Another application's private runtime directory is never searched — a managed copy is that
application's to upgrade, and this plugin needs a runtime it can trust to be current. The `binary` option still points
at a managed copy. A candidate is accepted only when it is an absolute path to an existing file and `realpath`
resolves it to one; a relative `PATH` entry is skipped, so nothing resolves against the current working directory. That
is the whole check: the executable is followed to its target and no ownership, mode or provenance test is made, and a
`PATH` entry is trusted the way any CLI trusts it. The resolved path and the version it reports are logged once per
activation (`[vibe-agent] runtime.resolved … v3.2.0`). When nothing is found — or the runtime reports a version below
3.2.0 — activation still succeeds, with exactly one placeholder model (`vibe-agent/vibe-not-installed` or
`vibe-agent/vibe-outdated`) whose reply is the command that fixes it, and the TUI shows the same sentence at startup.
A user with no usable runtime can still select that model and read the fix.

`hostTools` is on by default and exposes whatever OpenCode passes this provider on each request, minus the tools Vibe
already has natively: bridging `bash` or `read` would only give the model two ways to do one thing. What is left is
reached through a private MCP server the plugin declares on every Vibe session, so Vibe can call an OpenCode native
tool — an MCP server's, a plugin's, `todowrite`, `skill` — inside its own loop; the call is executed by OpenCode, and
`subagent`'s background result reaches the session as a wake. The list is fixed when the Vibe session opens, because
Vibe asks a server for its tools once and never again: a tool that appears later arrives with the next session — a
plugin reload, or a new OpenCode session. An explicit array narrows the list to the names you give, and naming one of
Vibe's own fails activation. A name the host does not pass is inert: the advertised set is whatever the host sends, so
it cannot be enumerated at activation, and a typo narrows instead of failing. Two descriptors are skipped rather than
costing the session: a name outside MCP's `^[A-Za-z0-9_-]{1,64}$`, and an `inputSchema` that is not an object schema,
each logged once per session as `tools.skipped` with the reason. `todowrite`, `question` and `skill` are advertised with
one leading sentence that points the model at the host's version, because those render in OpenCode's interface and read
OpenCode's skill folders. `subagent` is advertised with one saying its child runs in the background and its result
arrives as a new message only after the turn ends, so the model must not wait or poll for it, including with its own
wait tool, but finish its remaining steps and end the turn. The same steer says what the call takes: `model` is
`provider/model` or `provider/model#variant`, written exactly as the user gave it and called at once, or left out so the
child runs on the agent's own model; `agent` takes a subagent, because a primary agent fails. Only the refusal
`Model "<provider>/<id>" is not available.` earns a lookup, and it runs `tools.opencode.models` inside `execute`, since
OpenCode publishes `models` as a CodeMode tool that no request carries by name. A session's first prompt opens its
`<opencode-system>` block with one sentence saying so: the tools and skills OpenCode names there load through these
`mcp_opencode_host` tools, and the bundled skill is named when this activation registered it.
A request that passes no `subagent` leaves the session with no delegation tool at all, which is said once as
`tools.no-delegation`. A policy `ask` is not a usable way to approve a bridged tool: the ask is raised while the host
executes a call the plugin already parked, so it lands on a step whose stream has ended, and the parked MCP call has
Vibe's fixed 60 s bound as its only clock — nothing could wait for a person, and a late answer would leave a tool that
ran for a caller already gone. The pending request is therefore rejected immediately with a diagnostic that names the
tool and the OpenCode permission rule to allow (for example
`{ "permissions": [{ "action": "subagent", "resource": "general", "effect": "allow" }] }`), or the call can be run
from OpenCode directly. Denials come back as tool errors, never as silent failures. `[]` or `null` turns off the
bridge and only the bridge: no bridge process, no MCP server declared in a session, no host-tool hooks, nothing
exposed. Everything else 0.2.0 changed still holds — the AGENTS.md de-duplication, the 3.2.0 runtime floor with its
placeholder model, and the `thought_level` reasoning-level lookup.

### The bundled skill

The package ships one skill, `skills/vibe-agent-host-tools/SKILL.md`, and registers it on OpenCode's own skill registry
when the plugin activates: the `skill` tool serves it beside the user's own skills, OpenCode lists it in its skill
guidance, and it goes when the plugin is disposed. Nothing is written into a skill folder, so no machine needs write
access to one. It is a map of the tools this bridge offers — which tool to reach for, how to delegate with `subagent`
on a named model, and how to look a model id up through `execute` after a refusal — and it is written to stand on its
own in a primary session, in a child session and in a setup with no other plugin installed. A host whose skill registry publishes no
`transform` registers nothing, logs `skill.disabled` once, and keeps serving.

### The startup notice

When the runtime is missing or below 3.2.0, the notice is the placeholder model's reply: pick
`vibe-agent/vibe-not-installed` or `vibe-agent/vibe-outdated` and any message returns the explanation and the command
that fixes it. This works the same in the TUI and the desktop GUI.

The package also exports a TUI entrypoint (`exports["./tui"]`, `src/tui.ts`) meant to show the same message as a
startup toast. In OpenCode 2.4.3 that toast does not appear, in the TUI or the GUI, so do not rely on it. Making it
appear is planned for 0.3.0 ([Planned for 0.3.0](#planned-for-030)).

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
3. **Turn off pay-as-you-go billing** for that account. The plugin refuses to send a prompt when Vibe reports
   `budget.paygEnabled` anything other than `false`, so an enabled top-up stops the provider rather than billing you
   past the subscription.
4. Add the plugin entry and restart OpenCode.

The child inherits your environment with exactly one name removed: `MISTRAL_API_KEY`. Vibe then selects the credential
itself, as it does for a plain `vibe` run — from the OS keyring, or from its own home `.env` if you keep one there. The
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
- **`budget.paygEnabled === false`**, literally. A budget view that is absent or malformed is not evidence that
  pay-as-you-go is off, so the request is refused before any prompt rather than risk billing past the allowance.

Anything missing or malformed fails closed. What the gate does **not** verify is the remaining allowance: Vibe enforces
that itself and a quota error surfaces as Vibe reports it.

## Models and reasoning effort

This is an ordinary OpenCode V2 provider. Its models and their reasoning-effort levels are discovered from the installed
runtime and then appear wherever OpenCode offers model selection — Desktop, the TUI, agent configuration and the CLI —
with nothing declared by hand: no `provider` block and no per-model entries are needed to use these models. The one
exception is optional, and it only sets an approval policy (see [Approval modes](#approval-modes)).

Discovery runs one throwaway `vibe-acp` child in an empty directory, sends no prompt, caches the result in plugin storage
and refreshes it in the background after six hours. Each thinking level Vibe reports for a model becomes an OpenCode
**variant** of that model, carrying `thinking`. On one pinned runtime the ids were `deepseek-v4-1-flash-1017` (`off`,
`low`, `high`, `max`) and `zai-glm-5-3-flash` (`low`, `high`, `max`). **Take the exact ids and levels from discovery** —
those are what one Vibe build advertised, not a contract. OpenCode rejects a variant a model does not have, so never
invent a level.

Choosing `Default` in the variant menu means **no variant**, so the model runs with Vibe's own `thinking` setting. Every
other menu entry is an explicit level. Discovery publishes the strongest level a model advertises as its settings, which
is what `Default` resolves to; a model that advertises no levels gets no default rather than an invented one.

Each model's **context window** comes from Vibe's own catalogue, because ACP publishes none. Discovery reads
`<vibe home>/model_catalog_cache.json` — the file the runtime fetches for itself — and maps each model's
`max_context_length` onto OpenCode's `limit.context`. An exact id wins; a unique alias is accepted; an id claimed by
several entries with different windows is treated as unknown. Nothing is inferred: a missing, unreadable or malformed
catalogue, or a model it does not list, leaves OpenCode's own default (200 000) in place.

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
runtime without image support, never a session left uncertain over a picture that never arrived.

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

Two other image paths never pass through OpenCode, and work either way: Vibe's own `read_file` on an image inside the
workspace, and image results from MCP servers you configure in Vibe's own `config.toml` (a Blender render, for example)
are delivered inside Vibe's tool loop.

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

`smart-approve`'s utility model is Vibe's own; it may run on another provider and credential route, outside the gate
above. `auto-approve` moves every decision into Vibe — OpenCode sees nothing at all.

## What OpenCode does and does not decide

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
rejection cancels the step. The plugin never answers a session or permanent grant and never saves an approval.

**OpenCode decides** whole-action rules and those resources. It does **not** reproduce its own native tool checks for
Vibe (shell command parsing, path extraction, web redirect checks), and it never sees an operation Vibe performs without
asking. That includes, at minimum:

- reads and search inside the working directory, and anything your Vibe skills, `AGENTS.md`, hooks or MCP servers allow;
- shell commands on Vibe's shell allowlist — even in `ask` mode;
- `todo`, process output/list/stop and Vibe's scratchpad reads;
- everything the selected mode auto-approves.

This is the trade for keeping Vibe's native loop. It is stated here because it is the one thing this provider does
differently from an OpenCode-native agent, and no rule of yours can widen or narrow it beyond what Vibe asks about.

**There are no enforced read-only Vibe roles.** A research role may use Vibe in `ask` mode with OpenCode `edit` and
`shell` deny rules: that refuses the edits and commands Vibe asks about, but it is not enforced read-only, because an
operation that asks nothing never reaches OpenCode. Label such an agent "not enforced read-only", or keep strictly
read-only work on a non-Vibe agent.

## Skills and MCP

Configure both with Vibe's own mechanisms, in your own Vibe home — nothing is bridged, imported or synced:

- skills in `~/.vibe/skills/` (or per project); Vibe discovers them itself;
- MCP servers in `~/.vibe/config.toml`; Vibe launches them natively.

Whatever you configure applies to every Vibe-backed OpenCode agent. The provider advertises no ACP client filesystem or
terminal capability, so Vibe runs its own tools and servers, plus the host tools the bridge exposes. A bridged call is
executed by OpenCode's own tool, under OpenCode's own policy.

**Skills can be advertised twice, and loaded twice.** OpenCode appends its `<available_skills>` catalogue to the system
prompt, and this adapter forwards that prompt verbatim; Vibe in turn advertises the skills it discovers for itself.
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

The same double-plumbing applies to MCP servers: one declared in `~/.vibe/config.toml` runs natively inside Vibe even
when OpenCode already runs its own copy of that server for the same session.

**Instructions are sent once.** OpenCode renders each instruction file into the system prompt as an
`Instructions from: <path>` block, and Vibe loads `AGENTS.md` itself, so the two files Vibe is certain to read are
dropped from the forwarded prompt: the session directory's own `AGENTS.md`, and `VIBE_HOME`'s `AGENTS.md` (`~/.vibe`
unless you set it). An `AGENTS.md` in a parent directory or in a subdirectory of the session is still forwarded — Vibe
reads a parent's file only through its own trust store, and a subdirectory's only when the model reads a file beneath
it — and so are `CLAUDE.md`, OpenCode's own `~/.config/opencode/AGENTS.md`, and any layout this build does not
recognise.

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
this adapter bridges most of that list into Vibe. What it cannot do is decide when to call them the way the host's own
loop does: Vibe's model chooses its calls, the list is frozen when the Vibe session opens, and a call for a tool that
list does not carry is refused. The workers are where Vibe fits: they receive a task as text and act inside the
workspace.

That is a statement about the orchestrator role, not a restriction on the provider. A Vibe model works as an ordinary
**primary** model: pick it for a session and it answers directly with its own tools, and it can delegate through the
bridged `subagent`. Two settings must point at a non-Vibe model before that is pleasant — see the next section.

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

## Compaction needs a non-Vibe model; titles do not

OpenCode asks the session's model for a title before the first turn, and asks a separate `compaction` agent for a
summary when its own history is compacted. Those are different problems.

**Titles are bridged.** The plugin's `title` hook answers the request with a deterministic title from the first
message, which is what makes OpenCode skip the title model call. When Vibe later names the session — its own auto title,
or a title after a compaction — the plugin applies that title too, but only while the session still carries the title
the plugin wrote. A rename by the user always wins. If you set `agents.title.model` yourself, the hook is not called for
that request, so your title model keeps its own answer.

**Compaction is not.** Vibe compacts its own session, but Vibe 3.2.0's ACP surface reports only the "Compacted
conversation history" status - it does not send the summary text. OpenCode cannot use a summary it never receives, so point its compaction
agent at a model you already run:

```json
{
  "agents": {
    "compaction": { "model": "anthropic/claude-haiku-4-5" }
  }
}
```

The model selection is `"<provider>/<model>"` or `{ "providerID", "model", "variant" }`. Any provider works — point it
at a model you already run. The legacy `small_model` is migrated to the `title` agent only, so it never moves
compaction. A `compaction` or `generate` request that still reaches this provider fails with an error naming
`agents.compaction.model`; nothing is sent to Vibe. A `title` request that reaches it means the title bridge did not
answer, and the error names `agents.title.model` as the fallback.

See [Known limitations](#known-limitations-and-planned-work) for why compaction stays on a non-Vibe model.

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
- **Output limit** is OpenCode's own default (32 000), carried so the field is not a zero. Vibe publishes no output cap:
  it is not a Vibe capability, and requests should not be sized to it.
- **Two compactions exist, and this provider only supplies one of them.** Vibe compacts its own session, always on, when
  the context reaches the model's threshold (`auto_compact_threshold`). OpenCode's own automatic compaction is separate
  and fires from the measured prompt; it runs on `agents.compaction.model`, which is why that agent must not be a Vibe
  model. Vibe's ACP surface reports that its compaction finished but not the summary text, so the two summaries cannot
  be the same object.
- **Compacting OpenCode's history restarts the Vibe session.** The summary the host keeps as history no longer extends
  the user messages already delivered, so the next request starts a new Vibe session seeded with the visible history and
  streams a short notice. Vibe's own context and its own compaction do not carry across that boundary.

## Sessions, reloads and recovery

- **One persistent Vibe session per OpenCode session.** A plugin restart, a cancelled turn or a crashed child respawns
  `vibe-acp` and `session/load`s the same Vibe session, so context survives host reloads.
- **Interrupted turns end safely; they are not resumed automatically.** A turn cut off by a reload, a crash or a cancel
  finishes as an error, and nothing is replayed on your behalf. Send another message and the conversation continues on
  the same Vibe session — the delivery accounting below is what decides whether that message *or the lost one* is sent.
- **A request of unknown outcome is never replayed.** The plugin records a request as in flight before the prompt
  leaves, then replaces that record with the delivered counts as soon as Vibe's own first notification arrives, because
  Vibe journals a prompt and echoes it before it runs anything. Only acceptance is recorded, never dispatch: a request
  the runtime *rejects before dispatch* is taken back, so the next turn sends that message again instead of skipping it.
  Every error a turn can raise once it is running stays uncertain and keeps the marker.
- **Ambiguous recovery is fail-closed.** A row that still carries only the in-flight marker is reopened with
  `session/load` and settled on evidence: the replay must end with exactly the message that marker describes *and* hold
  one user message more than the marker started from, which is what tells a repeated "Continue" apart from the request
  that never arrived. When it cannot prove that, a compacted or trimmed replay cannot show the message never arrived, so
  the session keeps its refusal and nothing is sent — and a recovery that cannot be recorded refuses the request rather
  than run on a count that was never stored.
- **History lineage restarts the Vibe session.** If an OpenCode request no longer extends the user messages already
  delivered (you edited or reverted a message, switched provider, restored a fork), the plugin starts a new Vibe session
  seeded with the rendered OpenCode history and streams a short visible notice. That first request is not cache-warm.
- **A host plugin reload ends running Vibe turns**, and the next turn respawns. OpenCode also keeps the language model
  it built before the reload, so each activation routes its cached models by a per-request generation header and they
  keep working instead of failing with "the plugin is shutting down"; a request that arrives while no generation is
  registered is refused with a message saying nothing was sent. `OPENCODE_DISABLE_FILEWATCHER=1` on the OpenCode process
  avoids the reload entirely, at the cost of hot reload. Underlying host behaviour:
  [opencode#67116](https://github.com/anomalyco/opencode/issues/67116).
- **A background result survives a plugin reload.** A bridged `subagent` notification enqueued between two requests no
  longer disappears when the plugin reloads: its id is stored in the session row beside the committed ones. The reload's
  first request is sent without it, because the row is read while that request is being built and the wake ids are
  published before then, so the notification is delivered with the second request. An id leaves the pending set only
  where an accepted prompt commits it.

## Known limitations and planned work

### Known limitations in 0.2.0

- **The first start with an empty cache takes 20–35 s before Vibe's models appear.** Discovery reads each model's
  reasoning levels by switching Vibe to that model, 2–4 s each. A message sent in that window fails with "Model
  unavailable"; send it again once the models are listed. Later starts use the cached list
  ([Models and reasoning effort](#models-and-reasoning-effort)).
- **A session's first message waits about 8–14 s for Vibe to start.** Every OpenCode session starts its own
  `vibe-acp` process on its first message — a subagent child on a `vibe-agent` model included — and later messages
  in the session reuse the process ([Parallel agents](#parallel-agents)).
- **A delegated `subagent` child runs in the background.** Its later result reaches the session as a wake, delivered
  after Vibe ends its current turn.
- **Host MCP tools are capped at 60 s.** Vibe caps every tool call provided by an ACP *client* at 60 s, and this
  plugin declares its bridged tools that way, so with `hostTools` at its default every bridged call is under that cap.
  A call that is not fails closed with an `isError` result and the step aborts, rather than hanging.
  Servers you configure in Vibe's own `config.toml` run natively inside Vibe and are not affected. Upstream:
  [mistral-vibe#1692](https://github.com/mistralai/mistral-vibe/issues/1692).
- **The tools offered to a Vibe session are fixed for that session.** Vibe has no per-tool switch over ACP and asks
  a server for its tools once, so a tool that appears later arrives with the next session
  ([Options](#options)).
- **Titles are bridged; compaction still needs a non-Vibe model.** The title hook answers OpenCode with a first-message
  fallback and applies Vibe's later title while the session still carries it; a non-Vibe `agents.title.model` keeps its
  own answer. OpenCode's compaction request has no summary from Vibe 3.2.0's ACP surface, so set
  `agents.compaction.model` to a non-Vibe model
  ([Compaction needs a non-Vibe model; titles do not](#compaction-needs-a-non-vibe-model-titles-do-not)).
- **Vibe's compaction summary is unavailable to ACP clients.** `/compact` reports its start and finish through a tool
  call, and a reload replay carries only a checkpoint with `summaryLength`; the app-server `session/compact` response
  has the summary, but ACP has no method that returns it. Until Vibe emits the ACP `compaction_update` summary or adds
  a compact extension, OpenCode's compaction cannot reuse Vibe's summary.
- **Operations Vibe performs without asking never reach OpenCode's permission rules.** It is not a guarantee that
  OpenCode sees everything: operations Vibe never asks about still bypass it
  ([What OpenCode does and does not decide](#what-opencode-does-and-does-not-decide)).
- **Approval feedback is grouped by session.** No OpenCode tool-call id reaches a provider, so OpenCode's UI attributes
  a relayed approval to the session, not to a specific message.
- **Vibe writes to its own home.** Applying `model` and `thinking` persists them as your Vibe CLI defaults, and Vibe
  writes migration notes, session logs and caches there. Starting an adapter session can change what `vibe` runs by
  default; `mode` is per session and does not leak. Upstream:
  [mistral-vibe#1704](https://github.com/mistralai/mistral-vibe/issues/1704).
- **A cancelled turn finishes as `error`, not as an interrupted turn.** The turn is torn down correctly — the session
  stays usable, the next prompt answers, and the child returns to the baseline process count — but the assistant message
  carries `finish: "error"` and the running tool `status: "error"`, so a client cannot tell a cancel from a failure.
- **A forced cancel restarts the child.** On cancel the plugin sends `session/cancel` and waits a bounded time. If the
  prompt does not settle, or the child's tree holds anything besides `vibe-acp`, the tree is terminated; the next turn
  joins that retirement, respawns and `session/load`s the session. A cancelled turn's external effects and cache state
  are not guaranteed, and a prompt with an unknown outcome is never resubmitted.
- **A crashed child is retired, not inherited.** If `vibe-acp` exits on its own mid-turn, the plugin terminates what is
  left in its containment — descendants included — and the turn fails; it is not retried.
- **A session reopened on a turn Vibe still calls running is recovered, once.** A crash can leave Vibe's own turn
  active, and `session/load` reopens the session with it still reported as running, so the next prompt is refused with
  "A turn is already running" and every later one would be too. Nothing of that prompt was admitted, so the plugin
  cancels the abandoned turn and sends the identical prompt once more. The session then continues where it was instead
  of being wedged. A second refusal is reported to you unchanged.
- **On Windows a model may pass Git Bash paths to file tools.** Vibe's shell there is Git Bash, and a model sometimes
  writes `/c/Users/...` into `write_file` or `edit`. Vibe resolves that outside the workspace and asks for an
  outside-directory scope, which reaches OpenCode as `external_directory` on `C:/c/Users/...`. Deny it: approving would
  write under `C:\c\...`.
- **`opencode run` can stall after an interrupted turn** (OpenCode 2.4.2 CLI, observed live): the client posts nothing
  and waits. The same follow-up through the TUI or the server API proceeds and `session/load`s the session normally.
- **Local, non-managed deployments only.** The organisation-managed Team plan is refused.
- **The context window is read from Vibe's catalogue, not from ACP.** A model missing from that file keeps OpenCode's
  200 000 default.

### Planned for 0.3.0

- Reading reasoning levels from Vibe's model catalogue instead of switching Vibe to each model, to shorten the first
  start.
- A Vibe process started in advance, so a new session or a subagent child does not wait for it on its first message.
- `subagent_wait`: waiting for a child inside one tool call.
- Host tool calls that legitimately run longer than Vibe's fixed 60 s MCP cap.
- Delivering a message typed during a bridged call into the running turn.
- Per-session tool toggles, if Vibe adds a switch for them.
- An OpenCode-native mode in which Vibe's own built-in tools are off.
- A startup toast for a missing or outdated runtime, in the TUI and the GUI app. Until then the placeholder model's
  reply is the notice ([The startup notice](#the-startup-notice)).

### Diagnostics

One line is printed at every activation whatever `VIBE_AGENT_DEBUG` says: `runtime.resolved <binary> v<version>`, or
`runtime.placeholder` with the failure. Set `VIBE_AGENT_DEBUG=1` in the OpenCode process environment to print one line
per lifecycle event to stderr as well (`child.started`, `session.created|loaded|reused`, `config.selected`,
`permission.answered`, `turn.fenced`, `turn.orphaned`, `session.retired`, `tools.received`, `tools.advertised`,
`tools.skipped`, `tools.no-delegation`, `wake.enqueued`, `park.injected|resolved|refused|abandoned`, ...). The lines
carry session ids, tool names, outcomes and reasons, never prompt, file or credential content. Start the server with
`--print-logs` to see them.

## What is written where, and rollback

| Location | What | Written by |
| --- | --- | --- |
| OpenCode plugin storage | `opencodeSessionId → {vibeSessionId, seen, messages, inflight}`, where `seen` is a count and a hash over the delivered messages' lineage keys — their rendered text plus a fingerprint per attached image, never the text or the payload itself and `inflight` marks a request that was admitted but whose outcome was never recorded. No message text. | this plugin |
| The OS temp directory, `opencode-vibe-agent/` | one `discovery-*` directory per catalogue refresh, removed when that refresh ends; `discovery-*` entries older than 30 minutes are swept at the next activation, at most 200 per activation. A parent that is a link, a file or another user's directory is neither entered nor swept, and discovery falls back to `vibe-agent-discovery-*` beside it. | this plugin |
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
bun test                             # scripted fake Vibe, real contained child, no model calls
bun run pack:release-package         # pack the release tarball once into package-artifacts/
bun run verify:release-artifact      # prove the recorded tarball is unchanged
bun run verify:package-contents      # review the tarball's own file list
bun run smoke:packed-package         # install the tarball in an empty directory and load it
```

The test suite needs no Vibe account and makes no model call: it drives a scripted fake runtime over a real contained
child.

[`CONTRIBUTING.md`](CONTRIBUTING.md) covers the layout, the conventions and the release process.
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) is the design contract the code is written against, cited from source
comments as `ARCHITECTURE §x.y`.

## License

MIT. The full text is in [LICENSE](LICENSE); [NOTICE](NOTICE) records the upstream attribution — the streaming adapter
follows OpenCode's MIT-licensed `claude-agent` provider, and Mistral Vibe (Apache-2.0) is driven over ACP rather than
vendored.
