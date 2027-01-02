# Troubleshooting

Start with the [log](#logs). It records which `vibe-acp` the plugin found and every warning since.

## Common problems

**The only model is `vibe-not-installed` or `vibe-outdated`.** The plugin found no `vibe-acp`, or one older than 3.2.2. Send
the model any message to get the command that fixes it, then restart OpenCode. If Vibe is installed somewhere unusual, set
[`binary`](CONFIGURATION.md#how-vibe-acp-is-found).

**`Model unavailable`.** On a first start, wait a few seconds for discovery and send the message again. If Vibe has gained a
model since, run `/vibe-refresh-models`.

**Turns are billed to an API plan, or a warning says Vibe uses one.** A `MISTRAL_API_KEY` in OpenCode's environment, the
`env` setting or `~/.vibe/.env` takes the place of your `vibe --setup` sign-in. Remove it and restart OpenCode. See
[Accounts and billing](CONFIGURATION.md#accounts-and-billing).

**"Sign in to Mistral", but `vibe` works in your shell.** OpenCode may not have the variables your shell sets, such as
`VIBE_TOKEN_STORE`. Add them under [`env`](CONFIGURATION.md#environment-variables).

**The plugin refuses turns because the tool bridge could not start.** It found no JavaScript runtime. Install Node.js or
set [`bridgeBinary`](CONFIGURATION.md#settings). A `hostTools` of `[]` or `null` causes the same refusal: delete it, or list tool
names.

**A warning says `toolMode "vibe"` was removed.** The plugin now uses OpenCode's tools and permission rules. Set up the
skills and MCP servers you need in OpenCode, and delete the `toolMode` setting.

**OpenCode's tools are missing and an error asks you to reinstall Vibe.** Vibe's Python environment is incomplete. Quit
OpenCode and run `uv tool install --force mistral-vibe`.

**Vibe does not start on Windows and the log mentions containment.** The host has no `bun:ffi`. Read
[Windows process handling](CONFIGURATION.md#windows-process-handling) before you change the setting.

**A subagent has more or fewer tools than you expect.** Vibe gets the tools OpenCode allows for that
agent, unless you set `hostTools`. The log's `tools.bridged` line lists them for each session. A global rule also applies to
subagents: `"edit": "allow"` gives the read-only `explore` agent `write` and `edit`.

**`Unknown tool 'opencode.models'`.** A permission rule hides OpenCode's model lookup. Allow `opencode_models`, or give the
model the exact model ID.

**A warning says your earlier message may already have run.** Vibe stopped before it confirmed that message, and its
saved session no longer shows either way. The new session gets that message as part of the history, not as a new
request. Check what it may have changed before you repeat it.

**A `/vibe-*` command is answered as chat.** Send another message first, then the command alone.

**`MCP server '<name>' failed to connect` appears in a reply.** That server is in `~/.vibe/config.toml`. Vibe starts it in
every session, so fix or remove it there.

## Logs

The log is `opencode-vibe-agent.log`, in OpenCode's log directory:

| OS | Path |
| --- | --- |
| Linux, macOS | `~/.local/share/opencode/log/opencode-vibe-agent.log` |
| Windows | `%USERPROFILE%\.local\share\opencode\log\opencode-vibe-agent.log` |

`XDG_DATA_HOME` replaces `~/.local/share` on every platform. The file rotates at 1 MiB and keeps one backup.

Warnings and errors also appear as notifications in the TUI, and in the desktop app from OpenCode 2.6.0.

For more detail, start OpenCode with `VIBE_AGENT_DEBUG=1`. The log then records session, tool and permission events, but
never prompts, file contents or credentials. [ARCHITECTURE §3.11](ARCHITECTURE.md#311-diagnostics) describes the format.

When you [report a problem](https://github.com/PVLPM/opencode-vibe-agent/issues), include the `runtime.resolved` or
`runtime.placeholder` line and anything after it.

## Known limitations

Waiting on Vibe:

- With Vibe older than 3.2.5, choosing a model or level in OpenCode changes the defaults of your `vibe` command line
  ([#1704](https://github.com/mistralai/mistral-vibe/issues/1704)). `uv tool upgrade mistral-vibe` fixes that.
- Calls to OpenCode's tools are limited to 60 seconds ([#1692](https://github.com/mistralai/mistral-vibe/issues/1692)). The plugin
  [works around it](USAGE.md#long-running-calls).
- The model still sees some of Vibe's own tools, which costs a failed step when it tries one
  ([#1552](https://github.com/mistralai/mistral-vibe/issues/1552)).
- The MCP servers in your Vibe configuration still start, although the model cannot use their tools
  ([#2038](https://github.com/mistralai/mistral-vibe/issues/2038)).
- The plugin learns about a call to one of Vibe's own tools only when Vibe reports it, so it cannot
  guarantee that a tool added by a newer Vibe never runs.
- A session's tools are fixed when it opens. A tool added later is available in the next session.
- An undo or fork that Vibe cannot represent starts a new Vibe session from the visible conversation.

Waiting on OpenCode:

- The TUI and `opencode run` do not report an unknown model to the plugin, so new Vibe models need `/vibe-refresh-models` or
  the six-hourly refresh. Requests from the desktop app, web UI and SDK trigger a refresh by themselves.
- If another provider is configured, OpenCode 2.6.0 may answer on a different model when a Vibe model is unavailable.

By design:

- A message sent mid-turn cancels the turn.
- If `vibe-acp` crashes, the turn fails and is not retried.

## Stored files

| Location | Contents |
| --- | --- |
| OpenCode's plugin storage | The model list, and for each session its Vibe session id, message ids, counts and a hash. No message text. |
| OpenCode's log directory | `opencode-vibe-agent.log` and one backup |
| The system temp directory | Short-lived working directories, cleaned up automatically |
| `~/.vibe`, or `VIBE_HOME` | Vibe's own settings, session logs and caches, written by Vibe |
| The system keyring | Your Vibe credential, written by `vibe --setup` |

## Removing the plugin

Remove `opencode-vibe-agent` from `plugins` in your OpenCode configuration and restart. You can then delete
`vibe-agent.json` and the log. Vibe and its settings in `~/.vibe` stay; if the plugin changed your default Vibe model, set it
back in Vibe.
