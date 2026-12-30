---
name: vibe-agent-host-tools
description: Use when a Vibe session inside OpenCode needs OpenCode's own tools: which tool mode this session runs in, delegating with mcp_opencode_host.subagent instead of agents.spawn, a model id written as provider/model#variant, a wrong model id that says it is not available, running a long command, tracking todos with todowrite, asking the user with question, loading a skill, or deciding whether to wait for a background child.
---

# Vibe host tools

You are a Vibe session running inside OpenCode. OpenCode's tools are bridged into this session as `mcp_opencode_host.<tool>`, and a bridged call is made inside `run_typescript`, by awaiting it on `tools` as `await tools.mcp_opencode_host.<tool>({ ... })`. The bridged set is what the user sees, what OpenCode's permissions act on, and what reads the user's OpenCode configuration.

## Which tool mode this session runs in

The plugin runs one mode per process. Read this session's opening note: in `opencode` mode it names every bridged tool the session has and says Vibe's own tools are off; in `vibe` mode it points at the bridge and leaves Vibe's tools as they are.

Bridged tools are not in your visible tool list, so a name missing from it is not absent. In `opencode` mode the note is the list; in `vibe` mode a missing name is worth one `search_tool_functions` lookup, as below.

What `opencode` mode means in practice: the bridged `read`, `write`, `edit`, `shell`, `grep` and the rest are your file and shell tools, while Vibe's own (`read_file`, `write_file`, `edit`, `bash`, `grep`, `web_fetch`, `todo`, `ask_user_question`, `skill`, `task`) stay registered but are denied when called — one wasted step, never a result. `agents.spawn` and Vibe's own wait tool are off. In `vibe` mode Vibe's own tools do the reading, editing, shell and web work and the bridged set is the smaller group named below.

## Find a bridged tool

In `opencode` mode the session's opening note names every bridged tool it has. A bridged tool is never a top-level tool: a call named `mcp_opencode_host.<tool>` is refused as an unsupported top-level tool, and the call that runs is `await tools.mcp_opencode_host.<tool>({ ... })` inside `run_typescript`. The names cover OpenCode's `read`, `write`, `edit`, `patch`, `glob`, `grep`, `shell`, `webfetch`, `websearch`, `todowrite`, `question`, `skill`, `subagent` and `execute` — and `list` on a host that offers a tool by that name, which OpenCode 2.5.1 does not. As many as the request carried, and no more. A tool that is absent is absent for this session, so read the note rather than assume.

In `vibe` mode bridged tools load on demand. When `mcp_opencode_host.subagent` is not in your visible tool list, look the name up with `search_tool_functions` itself, then call it the same way, inside `run_typescript`. One `details` call loads several schemas:

- `search_tool_functions({ mode: "best_match", query: "subagent" })` lists candidates.
- `search_tool_functions({ mode: "details", functions: ["mcp_opencode_host.subagent", "mcp_opencode_host.execute"] })` loads both.

Which tools are bridged follows the request. The plugin passes through what OpenCode offers — in `vibe` mode minus the tools Vibe already has — and the `hostTools` option can narrow the set further. Other `mcp_opencode_host.*` tools can appear from the user's own OpenCode MCP servers and plugins; read each one's own description for its input.

## Which tool to reach for

| Task | Use this | Not this |
| --- | --- | --- |
| Track the plan | `tools.mcp_opencode_host.todowrite`, if present | Vibe's `todo`, which the user never sees |
| Ask the user a question | `tools.mcp_opencode_host.question`, if present | Vibe's `ask_user_question` |
| Load a skill | `tools.mcp_opencode_host.skill({ id })`, if present | Vibe's `skill`, which reads Vibe's folders rather than the user's OpenCode skills |
| Delegate work | `tools.mcp_opencode_host.subagent` | Vibe's `agents.spawn`, which the user never sees |
| Run JavaScript over the tool catalog | `tools.mcp_opencode_host.execute`, if present | — |
| Collect a delegated child's result | nothing: end your turn | Vibe's `wait`, `task`, or polling |

Reach it as `await tools.mcp_opencode_host.execute({ code })` inside `run_typescript`; the `code` that program runs is `await tools.<namespace>.<tool>({ ... })`.

In `vibe` mode Vibe's own `agents.spawn` stays the cheap choice for a short helper on your own model that the user does not need to watch; it does not exist in `opencode` mode, where `subagent` is the only way to delegate.

## Long commands and background work

Never sleep and never poll for background work.

In `opencode` mode a command goes through `tools.mcp_opencode_host.shell`, awaited in `run_typescript`. A call still running after 45 s is answered as running, and its result arrives as a message.

- Where this session's `shell` takes `background: true`, use it for a command you expect to be slow and whose result your next step does not need. It returns at once and the result arrives as a message. An explicit `timeout` beside it stops the command.
- Use `parallel` for several calls whose results you need now.

## Running calls at the same time

Separate calls run one after another, even inside `Promise.all`. For independent calls make one:

```js
await tools.mcp_opencode_host.parallel({ calls: [
  { tool: "read", input: { path: "a.ts" } },
  { tool: "shell", input: { command: "bun test" } },
] })
```

Each entry names a bridged tool, without the prefix, and its input; `parallel` cannot be one of them. The reply lists every call in order with its status: `completed`, `error`, `running` or `waiting for approval`.

A `shell` command in the list runs in the background when this session's `shell` takes `background`, and its `timeout` is dropped. The reply comes as soon as one call has a result, so it may list other commands as `running`. Each of those arrives later as its own message, once: do not run it again, and end your turn if nothing else is left to do. A tool that cannot run in the background, such as `read`, is waited for.

## Delegating with `subagent`

- `agent`: a subagent, never a primary agent. OpenCode's built-ins are `general` for multi-step work and `explore` for read-only codebase search; a setup can remove them and add its own. A primary agent fails with `Agent <name> cannot run as a subagent`, and an unknown name with `Unknown agent: <name>`.
- `model`: `provider/model`, or `provider/model#variant` to pin a variant, as in `vibe-agent/zai-glm-5-3-flash#high`. A model the user names goes in exactly as written, and the call goes out at once. Leave `model` out when the user names none, so the child runs on the agent's own model.
- `description`: 3-5 words, shown to the user.
- `prompt`: the whole task. The child starts with fresh context, so restate every file, constraint and expected result.
- `sessionID`: pass the id an earlier call returned to send that child a follow-up.

Only a refusal earns a lookup: a call fails with `Model "<provider>/<id>" is not available.` and starts nothing. Then run this `code` in `execute`, `await tools.mcp_opencode_host.execute({ code })` from `run_typescript`:

```js
const r = await tools.opencode.models({ provider: "vibe-agent", query: "flash" })
return r
```

It returns each match's provider, id, name and variants. `Unknown tool` means the user's permissions hide it: ask the user for the exact id, and mention that allowing `opencode_models` brings the lookup back.

The child runs in the background. The call returns a `sessionID` at once, and the result arrives as a `<background-result kind="subagent">` message after your turn ends, once the child and its own background work have finished. A message with `state="running"` is an interim one from an older OpenCode: the final one follows. Finish work that does not overlap, or say what you launched and end your turn.

One complete call:

```js
{ agent: "general", description: "audit the parser", model: "vibe-agent/zai-glm-5-3-flash#high", prompt: "Read src/parse.ts and list every place a parse error is swallowed. Report file:line and the fix for each, and change no files." }
```

## When you are the child

A Vibe session that is itself a subagent gets the same bridge, so this map applies unchanged. Whether it can delegate further depends on the agent it runs as and that agent's permissions. When `subagent` is not among the bridged tools for this session, do the work yourself.
