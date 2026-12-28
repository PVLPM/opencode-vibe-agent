<p align="center"><img src="docs/assets/logo.webp" alt="opencode-vibe-agent logo" width="160"></p>

# opencode-vibe-agent

Use your Mistral Vibe allowance in [OpenCode](https://github.com/anomalyco/opencode) V2.

Mistral's Vibe plans, such as Pro, come with a separate allowance that only works through Vibe. This plugin runs Mistral's
official `vibe-acp` on your machine and connects it to OpenCode over the Agent Client Protocol (ACP). To use the allowance,
select a model from the **Vibe Agent** (`vibe-agent`) provider, as you would any other model.

![An OpenCode session on a Vibe model calling OpenCode tools, loading a skill, and running three subagents](https://raw.githubusercontent.com/PVLPM/opencode-vibe-agent/main/docs/media/demo.gif)

Vibe decides what to do next, and by default OpenCode's tools do the work. File edits, shell commands and subagents show up
in OpenCode as usual and follow your OpenCode permission rules. You can [switch to Vibe's own tools](#tools-and-permissions)
instead.

## Requirements

- OpenCode 2.4.2 or later. Desktop notifications need 2.6.0.
- `vibe-acp` 3.2.2 or later, which comes with `mistral-vibe`. The plugin never downloads it; the steps below install it with
  [uv](https://docs.astral.sh/uv/).
- A Vibe account, free tier and the Team plan included.
- Node.js on `PATH`, to run the process that connects Vibe to OpenCode's tools. Another JavaScript runtime works through
  [`bridgeBinary`](docs/CONFIGURATION.md#settings).

## Install

1. Install Vibe and sign in:

   ```sh
   uv tool install mistral-vibe
   vibe --setup
   ```

2. Add the plugin:

   ```sh
   opencode plugin add opencode-vibe-agent
   ```

   Or add it to `~/.config/opencode/opencode.json` yourself. Append a version, as in `opencode-vibe-agent@0.5.4`, to pin a
   release.

   ```json
   { "plugins": ["opencode-vibe-agent"] }
   ```

3. Restart OpenCode and pick a **Vibe Agent** model.

The first start takes a moment to discover your models. If you see `Model unavailable`, wait a few seconds and send the
message again. If the only model listed is `vibe-not-installed` or `vibe-outdated`, send it any message and it replies with
the command that fixes the problem.

## Choose a model

Models and their reasoning levels come from your Vibe installation. Each level is an OpenCode variant, so you can pick it in
the model menu, with `/variants` in the TUI, or after a `#`:

```sh
opencode run --model 'vibe-agent/deepseek-v4-1-flash-1017#high' "summarise this repository"
```

```json
{
  "agents": {
    "build": { "model": "vibe-agent/deepseek-v4-1-flash-1017#high" }
  }
}
```

Use the ids and levels your own model menu shows; the ones here are examples. OpenCode ignores a variant on the top-level
`model` setting, so put it on an agent.

After Vibe gains a model, run `/vibe-refresh-models` to pick it up without restarting.

## Tools and permissions

`toolMode` decides whose tools the model uses.

| | `"opencode"` (default) | `"vibe"` |
| --- | --- | --- |
| Files, shell, search, web | OpenCode's tools | Vibe's tools |
| Skills and MCP servers | the ones set up in OpenCode | Vibe's own, plus the ones OpenCode passes |
| Permission rules | OpenCode's rules cover every OpenCode tool call | OpenCode sees only what Vibe asks about |

**In `"vibe"` mode, your OpenCode rules do not cover everything.** Vibe runs some operations without asking, including reads
inside the project and shell commands on its own allowlist, and OpenCode never sees them. An agent with `edit` and `shell`
denied is therefore not guaranteed to be read-only in that mode.

To switch, create `vibe-agent.json` in `~/.config/opencode` (the same path under `%USERPROFILE%` on Windows) and restart:

```json
{ "toolMode": "vibe" }
```

See [Tool modes](docs/USAGE.md#tool-modes) and [Permissions in vibe mode](docs/USAGE.md#permissions-in-vibe-mode).

## Billing

Usage counts against your Vibe allowance. Past the allowance, the plugin follows your account's pay-as-you-go setting: if it
is on, Mistral bills you for the extra usage; if it is off, Mistral refuses the request.

To stop at the allowance even with pay-as-you-go on, set `"allowPayg": false` in `vibe-agent.json`. One turn per allowance
period can still go over, because the plugin learns that the allowance is spent only after the turn that spends it. The
limit does not cover compaction, which also uses the model.

The plugin accepts whatever account and credential Vibe accepts, and Vibe answers for them. Spending limits are set in
Mistral's admin dashboard, at admin.mistral.ai.

Vibe reads `MISTRAL_API_KEY` from the environment OpenCode was started with, or from the
[`env`](docs/CONFIGURATION.md#environment-variables) setting, and uses it instead of the sign-in from `vibe --setup`. A key
for an API plan is billed per turn at API rates. To use your subscription, remove the variable before you start OpenCode,
and from `~/.vibe/.env` if you put it there. When Vibe reports an API plan, you get one warning; `"paidUsageWarning": false`
turns it off.

With `"allowPayg": false`, a turn is refused when there is no usage figure to apply the limit to: on an API plan, when
Vibe reports no usage (for example to a member of an organisation plan who lacks permission to see it), or when the
account cannot be read.

The plugin does not read or store your credential.

## Side effects

- A message sent while the model is working interrupts it. Queue the message instead if you want the current turn to finish.
- With Vibe older than 3.2.5, choosing a model or level here also changes the default your `vibe` command line uses.
  `uv tool upgrade mistral-vibe` fixes that.
- Each open OpenCode session has its own `vibe-acp` process, which stops after five idle minutes and starts again with your
  next message. The conversation is kept.

See also [Known limitations](docs/TROUBLESHOOTING.md#known-limitations).

## Documentation

- [Configuration](docs/CONFIGURATION.md): every setting, model limits and approval modes
- [Usage](docs/USAGE.md): tool modes, permissions, commands, images, sessions, compaction and cost
- [Troubleshooting](docs/TROUBLESHOOTING.md): common problems, logs, limitations, stored files and removal
- [Contributing](CONTRIBUTING.md), [Development](docs/DEVELOPMENT.md) and [Architecture](docs/ARCHITECTURE.md)
- [Changelog](CHANGELOG.md)

## License

[MIT](LICENSE). [NOTICE](NOTICE) lists upstream attributions.
