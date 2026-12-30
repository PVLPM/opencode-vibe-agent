# Usage

How the plugin behaves in a session. Settings are in [Configuration](CONFIGURATION.md).

## Tool modes

`toolMode` applies to the whole OpenCode instance and is read at startup. If the selected mode cannot run, the
plugin refuses the turn and says why. It does not switch modes for you.

### `"opencode"` mode

This is the default. The model works with the tools OpenCode offers the session: `read`, `edit`, `shell`, `subagent`,
`question`, your OpenCode skills and MCP servers, and so on. OpenCode runs each call, applies your permission rules and asks
you when a rule says `ask`.

Vibe calls these tools from a small program, so you will see Vibe's `run_typescript` and `search_tool_functions` in the
transcript next to the OpenCode calls.

Vibe's own file, shell, web, skill and delegation tools are turned off, along with its connectors. The model can still see
a few of them in its list and sometimes tries one. Vibe denies the call, the transcript shows a failed step, and the turn
continues. If Vibe runs one of its own tools anyway, for example because a newer Vibe added it or an organisation policy
enabled it, the plugin ends the turn with an error. It cannot undo what that call did.

MCP servers in `~/.vibe/config.toml` still start in this mode, but the model cannot use their tools. Configure servers in
OpenCode instead.

### `"vibe"` mode

The model uses Vibe's own tools, skills and MCP servers, plus the OpenCode tools Vibe has no equivalent for, such as `glob`,
`todowrite`, `question`, `skill` and `subagent`.

An `ask` rule does not work for those OpenCode tools in this mode: the plugin rejects the call and names the rule to
change. Set the rule to `allow`:

```json
{ "permissions": [{ "action": "subagent", "resource": "general", "effect": "allow" }] }
```

### Long-running calls

Vibe limits each call to an OpenCode tool to 60 seconds.

In `"opencode"` mode, a call still running after 45 seconds, or still waiting for your approval, continues in OpenCode while
Vibe ends its turn. The result arrives as a new message and the model carries on from there. A call that Vibe itself
gives up on, after its 60 seconds, is handled the same way. Reloading the plugin or closing the session loses the result,
with a warning.

Vibe sends the calls of one program one after another. To run several at once, the model uses the plugin's `parallel`
tool. Each call in it has its own card and permission prompt.

A shell command in a `parallel` list runs in OpenCode's background, where your `shell` tool offers that. The model gets
the reply as soon as one call has a result, with the other commands listed as still running, and each of those arrives
later as its own message. Its `timeout` is removed, because it would stop a background command. Other tools in the list,
such as `read`, are waited for, up to 45 seconds. Stopping the session does not stop a background command; stop it from
OpenCode.

The reply reaches the model when its program ends. If the program fails, is stopped or runs out of its 60 seconds after
the reply, the model does not get the results that reply held. They stay in the session in OpenCode.

OpenCode delivers new messages between steps. While a call answered as still running is unfinished, the results of the
other calls of that step wait for it.

In `"vibe"` mode, an OpenCode tool that takes longer than 60 seconds fails.

Subagents and background shell commands report back in the same way in both modes: the result arrives as a new message after
the current turn.

## Permissions in vibe mode

In `"opencode"` mode, OpenCode runs the tools and your rules apply as they do with any provider.

In `"vibe"` mode, when Vibe asks for permission, the plugin passes the request to OpenCode, which allows it, denies it or asks you:

| Vibe tool | OpenCode permission |
| --- | --- |
| `write_file`, `edit` | `edit` |
| `bash`, `git_bash`, `powershell`, `process.start` | `shell` |
| `read_file` | `read` |
| `grep` | `grep` |
| `web_fetch` | `webfetch` |
| `web_search` | `websearch` |
| anything outside the project directory | `external_directory`, checked first |
| any other tool | `vibe`, with the tool name as the resource |

OpenCode cannot see an operation Vibe does not ask about. That includes:

- reads and searches inside the working directory
- shell commands on Vibe's own allowlist, even with `mode: "ask"`
- Vibe's to-do list, scratchpad reads, and process output, list and stop
- anything your Vibe skills, hooks or MCP servers allow
- everything the selected [approval mode](CONFIGURATION.md#approval-mode) approves

OpenCode rules therefore cannot make a Vibe agent strictly read-only in this mode. In `"opencode"` mode your rules
cover every OpenCode tool, but the plugin cannot stop [a Vibe tool that runs anyway](#opencode-mode). Use another provider for
an agent that must never write.

"Always allow" saves a rule for that exact path or command in your OpenCode project. It never changes Vibe's configuration.

A Vibe tool with no OpenCode equivalent asks on every call. To allow them all:

```json
{ "permissions": [{ "action": "vibe", "resource": "*", "effect": "allow" }] }
```

This does not affect edits, shell commands or the other permissions in the table.

## Skills, MCP servers and instructions

In `"opencode"` mode, set up skills and MCP servers in OpenCode.

In `"vibe"` mode, Vibe also loads its own from `~/.vibe/skills` and `~/.vibe/config.toml`. A skill or server configured in
both places is loaded twice. To share OpenCode's skills without copying them, point Vibe at the folder:

```toml
# ~/.vibe/config.toml
skill_paths = ["<absolute path to .config/opencode/skills>"]
```

Vibe reads the project's `AGENTS.md` and the one in `~/.vibe` itself, so the plugin leaves those two out of the instructions
it forwards from OpenCode. Other instruction files are forwarded.

The plugin also registers one skill, `vibe-agent-host-tools`, which tells the model how to use OpenCode's tools from Vibe.

## Commands

| Command | What it does |
| --- | --- |
| `/vibe-usage` | Shows plan usage and when it resets |
| `/vibe-mcp [status \| login <alias> \| logout <alias>]` | Shows MCP sign-in status, or signs in or out of a server |
| `/vibe-reload` | Reloads Vibe's configuration, instructions and skills |
| `/vibe-log` | Shows the path to the session's Vibe log |
| `/vibe-refresh-models` | Looks for new Vibe models and says what changed |

The first four are sent to Vibe, so they need a Vibe model selected and at least one earlier message in the session. Send
the command alone, with no attachment or extra lines. Otherwise the model treats it as ordinary text.

`/vibe-refresh-models` works with any model selected. Use OpenCode's own `/compact` to compact a session.

## Images

You can attach PNG, JPEG, GIF and WebP images, up to 10 MiB each and eight per prompt. An image outside those limits is
replaced by a text label, with a warning naming the file.

Whether a model accepts images comes from Vibe's model catalogue. If the model is not listed there, the plugin sends the
image and Vibe decides: it either describes the image to the model or refuses it.

## Sessions

Each OpenCode session has its own Vibe session and `vibe-acp` process, so sessions and subagents run in parallel. The
conversation survives an idle stop, a crash, a plugin reload and an OpenCode restart. You can also switch providers partway
through: when you return to a Vibe model, the plugin sends it the turns it missed.

The desktop app and the background service can open the same session, but take turns. While one is answering, the plugin
refuses your message in the other. If the other only has the session open, the conversation continues in a new Vibe session
and you get a warning.

### Interrupting a turn

A message sent while the model is working cancels the running turn and starts a new one. You keep the text already written,
and anything a tool had already changed stays changed. Queue the message if you want the turn to finish first. When an
OpenCode tool is running, the plugin delivers your message along with the tool's result and cancels nothing.

Vibe does not pick up an interrupted answer by itself, so send another message to continue. After a crash the plugin
sometimes cannot tell whether Vibe received your last message. It then refuses the request, because sending it again could
run the same work twice.

### Undo and fork

The plugin uses Vibe's own rewind and fork when it can. When it can't, it starts a new Vibe session with the visible
conversation as text and shows a notice. The next turn then costs more, because nothing is cached. OpenCode restores files on
undo either way.

## Titles and compaction

Neither needs a second model. The plugin titles a session from its first message and later adopts Vibe's title, unless you
renamed the session.

When OpenCode compacts, automatically or with `/compact`, Vibe writes the summary. If Vibe cannot, for example because a
turn is running, the plugin stores a short summary of the opening request and the latest ones. If you set
`agents.title.model`, that model writes the titles.

Vibe also compacts its own session when its context fills up. OpenCode's history does not change when that happens.

## Context, speed and cost

- **Context** shows the size of the turn's last model call.
- **Tokens per second** looks lower than with a direct API, because one step can include several model calls and the tools
  Vibe runs between them. Reasoning tokens are counted as output.
- **Cost** appears in the TUI footer as `Vibe ≈ $0.42`: what the session would cost at API prices. It is an estimate, not a
  charge. Models with no published price show nothing, and the desktop app does not show it.

## Using Vibe models in other plugins

Vibe models work anywhere OpenCode accepts a `provider/model`, including other plugins' settings. For example, Oh My OpenCode
Slim (OMO Slim) is an orchestration plugin that assigns a model to each agent role. This preset gives three worker roles to
Vibe and leaves the orchestrator on the model you already use:

```json
{
  "presets": {
    "vibe": {
      "extends": "<your existing preset>",
      "agents": {
        "explorer": { "model": "vibe-agent/zai-glm-5-3-flash", "variant": "low" },
        "oracle": { "model": "vibe-agent/deepseek-v4-1-flash-1017", "variant": "high" },
        "fixer": { "model": "vibe-agent/deepseek-v4-1-flash-1017", "variant": "max" }
      }
    }
  }
}
```

Replace the ids and variants with ones from your model menu. Set `skills_include_local` to `false` on those roles, or each
one loads every local skill.
