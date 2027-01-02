# Configuration

The plugin works without configuration. Its settings go in `vibe-agent.json`, in OpenCode's global config directory:

- `~/.config/opencode/vibe-agent.json` on Linux and macOS
- `%USERPROFILE%\.config\opencode\vibe-agent.json` on Windows

`XDG_CONFIG_HOME` and `OPENCODE_CONFIG_DIR` move that directory, as they do for OpenCode. Restart OpenCode after editing the
file. [`timeouts`](#time-limits) is the exception: a change to it applies to the next step without a restart.

```json
{
  "thinking": "high",
  "allowPayg": false
}
```

An unknown key or a value of the wrong type is ignored with a warning, and the rest of the file still applies.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `hostTools` | every tool OpenCode offers | A list of the OpenCode tools to pass to Vibe. See [Limiting the tools](#limiting-the-tools). |
| `thinking` † | the model's strongest level | The reasoning level used when you pick `Default`. `null` keeps the level set in Vibe. |
| `thinkingByModel` † | none | The same, per model id: `{ "zai-glm-5-3-flash": "low" }`. |
| `allowPayg` † | follows your account | `false` refuses a turn once the Vibe allowance is spent, even with pay-as-you-go on, and when there is no usage figure, as on an API plan. |
| `paidUsageWarning` † | `true` | `false` turns off the two paid-use warnings: Vibe is on an API plan, and the allowance is used up and turns are paid from top-up credit. It never changes what is refused. |
| `idleTimeout` | `5` | Minutes before an idle session's `vibe-acp` process is stopped. `0` or `false` keeps it running. |
| `prestart` | `true` | Keeps one `vibe-acp` process ready so the first message starts faster. |
| `timeouts` † | see below | How long Vibe may take for one step. See [Time limits](#time-limits). |
| `binary` | found automatically | Absolute path to `vibe-acp`. |
| `args` | none | A list of extra arguments for `vibe-acp`. |
| `env` † | none | Environment variables for `vibe-acp`. See [Environment variables](#environment-variables). |
| `bridgeBinary` | `node` on `PATH` | Absolute path to the JavaScript runtime that connects Vibe to OpenCode's tools. The plugin does not load if the file is missing. |
| `containment` † | `"job"` | Windows only. See [Windows process handling](#windows-process-handling). |

† Read only from `vibe-agent.json`. A repository can ship its own `opencode.json`, and it should not be able to change what
you spend, how processes are contained, or Vibe's environment.

The other settings can also be plugin options in `opencode.json`. If both set the same key, `vibe-agent.json` wins.

```json
{
  "plugins": [
    { "package": "opencode-vibe-agent", "options": { "idleTimeout": 10 } }
  ]
}
```

### Limiting the tools

`hostTools` is an allowlist of tool names, such as `["read", "grep", "subagent"]`. The list is the model's whole tool
set. `[]` or `null` leaves it with no tools, so turns are refused.

A name OpenCode does not offer has no effect, so check for typos if a tool is missing.

### The removed `toolMode` setting

0.6.0 removed `toolMode: "vibe"`. A configuration that still says `"vibe"` loads, raises one warning and uses OpenCode's
tools. Delete the setting. In that mode a `hostTools` list only added to Vibe's own tools. It is now the whole tool set, so
add the names you need or delete it.

### Process lifetime

With `prestart` on, each folder open in OpenCode can have one spare `vibe-acp` process, even if you only use other
providers. The spare also stops after `idleTimeout`. Turn `prestart` off to avoid it; the first message then waits a second
or two for Vibe to start.

### Environment variables

`vibe-acp` inherits OpenCode's environment. A desktop app or background service may not have the variables your shell sets,
so add the ones Vibe needs:

```json
{ "env": { "VIBE_TOKEN_STORE": "<value>" } }
```

- Values must be strings. One invalid entry causes the whole `env` setting to be ignored.
- `PATH` replaces the inherited value.
- `MISTRAL_API_KEY` reaches Vibe, whether it comes from here or from OpenCode's environment. Vibe then uses it instead
  of the `vibe --setup` sign-in; see [Accounts and billing](#accounts-and-billing).
- The variables that turn off Vibe's own tools take precedence.
- `env` does not affect how the plugin finds `vibe-acp`. Use `binary` for that.

### Windows process handling

By default each `vibe-acp` process runs in a Windows Job Object, so it is closed along with everything it started, even if
OpenCode crashes. This needs `bun:ffi`. Without it, the plugin refuses to start Vibe.

`"containment": "taskkill"` is the fallback for such a host. If OpenCode crashes, Vibe's processes keep running. `taskkill`
also finds processes by id, so if Vibe has already exited and Windows has reused its id, it can close an unrelated process.

## Time limits

`timeouts` sets how long one step of Vibe may take, in whole seconds from 0 to 86400. `0` means no limit.

```json
{
  "timeouts": { "load": 600 }
}
```

| Key | Default | Covers |
| --- | --- | --- |
| `start` | 180 | Vibe's handshake and opening a new session, after the question-form lookup |
| `load` | 300 | loading a saved session |
| `settings` | 60 | one change of model, level or mode, including its save retries |
| `history` | 120 | one undo, fork or close request |
| `discovery` | 600 | one whole model discovery |
| `compact` | 0 | one `/compact`, from OpenCode's compaction hook or the mirror of a host compaction |
| `reply` | 0 | silence from Vibe during a turn |

A step that reaches its limit ends that `vibe-acp` process, because the request may still be running in it. While a
message is being prepared, a `start`, `load`, `settings` or `compact` limit is then followed by one new attempt in a new
process, and the message is sent once. The `/compact` that mirrors an OpenCode compaction is not sent again on that
retry, and a checkpoint whose mirror reached the limit is not mirrored again until the plugin restarts. If a limit is
reached again, the message is not sent and fails with an error that names the step and the setting. The saved Vibe
session is kept. A `/compact` that OpenCode's compaction hook sends answers with the plugin's fallback summary instead,
and the next turn loads the saved session in a new process. A discovery that reaches its limit keeps the models already
listed. An undo or fork that reaches a `start`, `load` or `history` limit is tried once more in a new process: the saved
session is read again, an undo is kept if it already happened and sent again if not, and a fork is made again from its
parent. A second limit, or a saved session that matches neither, rebuilds the conversation in a new Vibe session from
the history OpenCode shows on the next prompt, with one warning. An undo at the start of a message shares that
message's one retry.

Time the computer spends asleep does not count. `reply` is off by default, because a long silence can be legitimate
while the model reasons. When set, a turn that hears nothing from Vibe for that long ends that process and fails without
sending the message again. Any update, Vibe's retrying notice, a permission request, a question or a bridged call
restarts the silence clock; an unanswered tool call, a permission or a question pauses it, and a command moved to the
background does not, except a listed call of `parallel` whose result the list still waits for. A steered turn is still
covered: if Vibe never answers the cancel, the limit ends it. `/compact` is not covered. An edited `reply` applies from
the next message.

The file is read again before each step, so an edit applies to the next one in every running OpenCode. A wrong entry is
warned about and ignored. While the file cannot be read or is not valid JSON, the last good values stay in force.

## How `vibe-acp` is found

The plugin checks these in order:

1. the `binary` setting
2. `VIBE_ACP_PATH`
3. absolute entries in `PATH`
4. uv's executable directory: `UV_TOOL_BIN_DIR`, else `XDG_BIN_HOME`, `$XDG_DATA_HOME/../bin`, then `~/.local/bin`
5. `$UV_TOOL_DIR/mistral-vibe/bin` (`Scripts` on Windows), if `UV_TOOL_DIR` is set

It does not search copies of Vibe managed by other applications. Point `binary` at one if you want to use it. The path and
version in use are written to the [log](TROUBLESHOOTING.md#logs) at startup.

## Models

The plugin asks Vibe for its models at startup and every six hours. `/vibe-refresh-models` does it on demand. Models your
plan does not include are not listed.

### Choosing a level

An agent's model can be written as a string or an object:

```json
{
  "agents": {
    "build": { "model": "vibe-agent/deepseek-v4-1-flash-1017#high" },
    "plan": {
      "model": { "providerID": "vibe-agent", "model": "deepseek-v4-1-flash-1017", "variant": "max" }
    }
  }
}
```

OpenCode rejects a level the model does not have. A variant on the top-level `model` setting is discarded.

### Context window and output limit

The context window comes from Vibe's model catalogue. A model missing from the catalogue gets OpenCode's default of 200,000
tokens. You can set the real value in `opencode.json`:

```json
{
  "provider": {
    "vibe-agent": {
      "models": { "<model id>": { "limit": { "context": 123456 } } }
    }
  }
}
```

Vibe does not publish an output limit. The plugin uses the one models.dev lists for the model, or OpenCode's default of
32,000.

### Approval mode

`mode` sets what Vibe may do without asking. Vibe's own tools are off, and OpenCode's permission rules decide every
OpenCode tool call, so `mode` matters only for a Vibe tool that something above the plugin puts back.

| `mode` | Vibe does without asking |
| --- | --- |
| `ask` (default) | nothing extra, though Vibe runs some operations without ever asking |
| `accept-edits` | edits inside the working directory |
| `smart-approve` | whatever a Vibe utility model allows; that model may run on another provider and credential |
| `auto-approve` | everything |

It is set per model in `opencode.json`, and every agent using the model gets it:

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

## Accounts and billing

The plugin accepts whatever account and credential Vibe accepts: any plan, any key scope. Vibe runs the turn or reports its
own error, and spending limits are set in Mistral's admin dashboard.

Which credential Vibe uses when it has several:

1. `MISTRAL_API_KEY` in its environment, from OpenCode's environment or the `env` setting
2. `MISTRAL_API_KEY` in `~/.vibe/.env`
3. the key `vibe --setup` stored in the system keyring

So a variable left in your shell replaces your subscription sign-in. This is the order for API keys. Vibe's opt-in browser
sign-in is used instead of a key in `~/.vibe/.env`, and can be set to ignore the shell variable too.

Before a session's first prompt, after a model change and after each turn, the plugin asks Vibe which plan it is on and
how much of the allowance is used. When the plan is an API plan you get one warning; when pay-as-you-go is on and a turn
went past the allowance, one warning per allowance period. `paidUsageWarning: false` turns both off.

`allowPayg: false` refuses a turn when the allowance is spent, and when there is no usage figure to apply it to: on an API
plan, on a model that does not run on Mistral, when Vibe reports no usage for your account, and when the account cannot be
read. It does not cover compaction, which also uses the model.
