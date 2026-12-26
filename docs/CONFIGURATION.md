# Configuration

The plugin works without configuration. Its settings go in `vibe-agent.json`, in OpenCode's global config directory:

- `~/.config/opencode/vibe-agent.json` on Linux and macOS
- `%USERPROFILE%\.config\opencode\vibe-agent.json` on Windows

`XDG_CONFIG_HOME` and `OPENCODE_CONFIG_DIR` move that directory, as they do for OpenCode. Restart OpenCode after editing the
file.

```json
{
  "toolMode": "opencode",
  "thinking": "high",
  "allowPayg": false
}
```

An unknown key or a value of the wrong type is ignored with a warning, and the rest of the file still applies.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `toolMode` | `"opencode"` | `"opencode"` gives the model OpenCode's tools, `"vibe"` gives it Vibe's own. See [Tool modes](USAGE.md#tool-modes). |
| `hostTools` | every tool OpenCode offers | A list of the OpenCode tools to pass to Vibe. See [Limiting the tools](#limiting-the-tools). |
| `thinking` † | the model's strongest level | The reasoning level used when you pick `Default`. `null` keeps the level set in Vibe. |
| `thinkingByModel` † | none | The same, per model id: `{ "zai-glm-5-3-flash": "low" }`. |
| `allowPayg` † | follows your account | `false` refuses a turn once the Vibe allowance is spent, even with pay-as-you-go on. |
| `idleTimeout` | `5` | Minutes before an idle session's `vibe-acp` process is stopped. `0` or `false` keeps it running. |
| `prestart` | `true` | Keeps one `vibe-acp` process ready so the first message starts faster. |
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
    { "package": "opencode-vibe-agent", "options": { "toolMode": "vibe" } }
  ]
}
```

### Limiting the tools

`hostTools` is an allowlist of tool names, such as `["read", "grep", "subagent"]`.

- In `"opencode"` mode the list is the model's whole tool set. An empty list leaves it with no tools, so turns are refused.
- In `"vibe"` mode the list is added to Vibe's own tools. It cannot name a tool Vibe already has, such as `read` or `bash`;
  if it does, the whole setting is ignored with a warning. `[]` or `null` passes no OpenCode tools.

A name OpenCode does not offer has no effect, so check for typos if a tool is missing.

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
- `MISTRAL_API_KEY` is always removed.
- In `"opencode"` mode, the variables that turn off Vibe's own tools take precedence.
- `env` does not affect how the plugin finds `vibe-acp`. Use `binary` for that.

### Windows process handling

By default each `vibe-acp` process runs in a Windows Job Object, so it is closed along with everything it started, even if
OpenCode crashes. This needs `bun:ffi`. Without it, the plugin refuses to start Vibe.

`"containment": "taskkill"` is the fallback for such a host. If OpenCode crashes, Vibe's processes keep running. `taskkill`
also finds processes by id, so if Vibe has already exited and Windows has reused its id, it can close an unrelated process.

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

`mode` sets what Vibe may do without asking OpenCode. It matters in `"vibe"` mode; in `"opencode"` mode OpenCode's
permission rules decide.

| `mode` | Vibe does without asking |
| --- | --- |
| `ask` (default) | nothing extra, though some operations [never ask](USAGE.md#permissions-in-vibe-mode) |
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

## Account checks

Before a session's first prompt, and after a model change, the plugin asks Vibe which account and credential it is using.
It sends the prompt only if all of these hold:

- the account is on a Vibe plan, free tier included, and not the Team plan
- the selected model runs on Vibe's own backend
- the credential is the one Vibe's sign-in stores
- the pay-as-you-go setting can be read

If pay-as-you-go is on and a turn goes past the allowance, you get one warning per allowance period.
