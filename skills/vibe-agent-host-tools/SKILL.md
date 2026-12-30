---
name: vibe-agent-host-tools
description: Use when a Vibe session inside OpenCode needs OpenCode's own tools: how to call one, running several at once, a slow command or a server, stopping a background command, delegating with mcp_opencode_host.subagent, a model id written as provider/model#variant, a wrong model id that says it is not available, or whether to wait for a child.
---

# Vibe host tools

You run inside OpenCode. Use OpenCode's tools from `run_typescript`. Your own file, shell, web, skill and delegation tools are off.

## Call a tool

Send `run_typescript` one `async function main()`. Do not call `main()` yourself. Always `return` the result, or you get `null`.

```ts
async function main() {
  return await tools.mcp_opencode_host.glob({ pattern: "*.md" })
}
```

- The call is `await tools.mcp_opencode_host.<tool>({ ... })`. A tool of its own named `mcp_opencode_host.<tool>` is refused.
- The opening note lists your tools. You do not have a tool it does not list.
- To see a tool's input, call `search_tool_functions` with `{"mode":"details","functions":["mcp_opencode_host.subagent"]}`.

## Several calls at once

Separate calls run one after another. For independent calls make one `parallel` call:

```ts
async function main() {
  return await tools.mcp_opencode_host.parallel({ calls: [
    { tool: "glob", input: { pattern: "*.md" } },
    { tool: "shell", input: { command: "git status" } },
  ] })
}
```

- `tool` is the name without the prefix. `input` holds all of that tool's arguments. Do not list `parallel` itself.
- The reply lists every call in order: `completed`, `error`, `running` or `waiting for approval`.
- A `shell` command in the list runs in the background when `shell` takes `background`. Its `timeout` is dropped.

## A result that is running

Its result arrives later as a message. Do not run the call again. Do not sleep or poll. Do the work that does not need it; if there is none, end your turn.

## Slow commands and servers

A `shell` command still running after 40 s moves to the background by itself. Its result arrives later as a message.

A slow command that ends, such as a build or a test run:

```ts
async function main() {
  return await tools.mcp_opencode_host.shell({ command: "bun test", background: true })
}
```

A server or watcher that must keep running after you finish, if `shell` takes `persistent`:

```ts
async function main() {
  return await tools.mcp_opencode_host.shell({ command: "node server.js", persistent: true })
}
```

Stop the commands nobody needs before your last message.

A subagent with background commands reports:
- OpenCode 2.6.0 or later: once, after the commands end.
- Older OpenCode: an early report first, then the real one later. Wait for the real one.

## Stop a background command

Do this when the user asks. It needs OpenCode 2.7.0 or later. List the running commands:

```ts
async function main() {
  return await tools.mcp_opencode_host.execute({ code: "return await (await fetch('opencode:///api/experimental/job?kind=shell&status=running&sessionID=' + sessionID)).json()" })
}
```

Then cancel one. Put its `id` in place of `JOB_ID`:

```ts
async function main() {
  return await tools.mcp_opencode_host.execute({ code: "return (await fetch('opencode:///api/experimental/job/JOB_ID/cancel', { method: 'POST' })).status" })
}
```

`204` means it was cancelled. If the call is refused, tell the user that their permissions do not allow it.

## Delegate with `subagent`

```ts
async function main() {
  return await tools.mcp_opencode_host.subagent({
    agent: "general",
    description: "audit the parser",
    prompt: "Read src/parse.ts and list every place a parse error is swallowed. Report file and line for each. Change no files.",
  })
}
```

- `agent`: a subagent, such as `general` (multi-step work) or `explore` (read-only search). A primary agent fails.
- `prompt`: the whole task. The child starts with no context, so name every file, limit and expected result.
- `model`: only when the user names one. Copy it exactly, as `provider/model` or `provider/model#variant`, such as `vibe-agent/zai-glm-5-3-flash#high`.
- `sessionID`: the id an earlier call returned, to send that child a follow-up.

The child runs in the background. Its result arrives later as a `<background-result kind="subagent">` message. Do not wait for it.

Only if the reply says `Model "<provider>/<id>" is not available.`, look the id up:

```ts
async function main() {
  return await tools.mcp_opencode_host.execute({ code: "return await tools.opencode.models({ query: 'flash' })" })
}
```

If that says `Unknown tool`, the user's permissions hide it: ask for the exact id, and say that allowing `opencode_models` brings the lookup back.

## Which tool

- Todos: `todowrite`. Questions for the user: `question`. Skills: `skill` with `{ id }`.
- Delegation: `subagent`. Your own `todo`, `ask_user_question`, `skill`, `task` and `wait` are off.
- If `subagent` is not in your tools, do the work yourself.
