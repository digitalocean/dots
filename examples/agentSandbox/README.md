# Agent sandbox examples

`Sandbox.create({ agent })` (or `Sandbox.create({ manifest })`) in `@digitalocean/dots/sandbox` creates a sandbox with an
agent (`POST /v2/sandboxes` with an `agent` object) and returns an `AgentSandbox` (`kind: "session"`). The sandbox id is
also the agent session id (`sessionId`). `Sandbox.create()` with no agent is a bare sandbox, covered in the
[sandbox examples](../sandbox/README.md).

An `AgentSandbox` is a bare sandbox plus an agent. Every sandbox call (`exec`, `execStream`, `files`, `commands`,
`processes`, `spawn`, `pause`, `resume`, `createSnapshot`, `rollback`, `fork`, `getInfo`, `isRunning`, `expose`, `kill`) is the
bare sandbox call, with env, stdin and streaming. `box.agent.<call>` (`run`, `send`, `events`, `history`, `cancel`,
`approve`, `reject`, `defer`) uses `/v2/sandboxes/{id}/agent/...`. Triggers and saved agent configs stay on the Harness API.
`Sandbox.get()`, `Sandbox.connect()` and `Sandbox.list()` return an `AgentSandbox` for a sandbox with an agent (read from the response, no extra request) and a bare `Sandbox` otherwise; `info.agent` describes the agent.
`box.exec` runs as root, like a bare sandbox; wrap the command in `runuser -u agent --` for files the agent must write.
A bare `Sandbox` has no agent: calls on its `agent` reject with `UnsupportedError`.

The `agent` object takes `harness`, `model`, `permissions`, `secrets`, `system_prompt`, `skills` and `tools` (a
`manifest` can set all of them). The template must carry the agent, so it defaults to `coding-<harness>`
(for example `coding-claude-code`). `agent` combines with `workspaceId`, but not with `restoreFromSnapshotId` or `mounts`.
A snapshot of an agent sandbox cannot be restored into a new sandbox, only used for `rollback`.
A `manifest` is split into the `agent` object and the create fields (`template`, `size_slug`, `env` as `env_vars`, `egress` or
`network`, `workspace_id`, `ingress_ports`). A manifest key with no home in the create body throws `UnsupportedError`
naming the key. `name` and `manageModelAccessKey` are not supported (the sandbox API has no name field, and it creates the agent's model key itself).

Set up the same way as the [sandbox examples](../sandbox/README.md#set-up): Node.js 20.10 or later,
`npm install`, and

```shell
export DIGITALOCEAN_ACCESS_TOKEN=<your-token>
export DIGITALOCEAN_API_URL=<api-address>   # leave unset for the public API
```

Every script creates what it needs, and `await using` deletes it when the script ends (TypeScript 5.2 or
later, Node 20 or later). The manifest is [`../harness-runtime/agent.yaml`](../harness-runtime/agent.yaml): OpenCode
on a DigitalOcean model.

## Run the examples

| Script | Calls shown |
| --- | --- |
| [`01-create.ts`](01-create.ts) | `Sandbox.create({ manifest })`: YAML or object, `wait`, `timeoutMs`, and what it refuses |
| [`02-get-session.ts`](02-get-session.ts) | `Sandbox.get(id)` and `Sandbox.list()` return an `AgentSandbox` for a sandbox with an agent |
| [`03-exec.ts`](03-exec.ts) | `box.exec`: string vs argv, `cwd`, `timeout`, `check`, `env`, `stdin`, streamed output with `onStdout` and `execStream` |
| [`04-files.ts`](04-files.ts) | `box.files`: `makeDir`, `upload`, `list`, `download`, `remove` |
| [`05-run-send-events.ts`](05-run-send-events.ts) | `box.agent.run`, `box.agent.send`, `box.agent.events` (starts the agent, which uses inference) |
| [`06-spawn.ts`](06-spawn.ts) | `box.spawn` and `box.processes`: a background server and live stdin |
| [`07-lifecycle.ts`](07-lifecycle.ts) | `pause`, `resume`, `getInfo`, `createSnapshot` and `rollback`; `kill` (true, then false); `await using` |
| [`08-errors.ts`](08-errors.ts) | the sandbox error classes, `UnsupportedError`, refused options and manifest keys, and agent calls on a box with no agent |
| [`09-client.ts`](09-client.ts) | `SandboxClient`: bind the token once |
| [`10-approvals.ts`](10-approvals.ts) | human in the loop: `onApproval` on `run` (you answer on the terminal), and `events` with `box.agent.resolveApproval` (a policy answers from code) |
| [`11-agent-option.ts`](11-agent-option.ts) | `Sandbox.create({ agent: new Agent(harness, { model, env, secrets, permissions }) })` instead of a manifest (or the plain object), and `box.agent`: `run`, `send`, `history`, `cancel` |
| [`12-triggers.ts`](12-triggers.ts) | `Sandbox.trigger({ agent \| manifest, cron \| webhook })` for a fresh session per run, and `box.trigger({ ..., pause })` bound to an agent sandbox (Harness API) |
| [`13-spec-surface.ts`](13-spec-surface.ts) | the spec's shape: `Image`, `egress`, `Permissions` + `Bash`, `box.agent.run` as a property with `onApproval`, and `box.execStream` |
| [`14-skills.ts`](14-skills.ts) | A `manifest` with inline `skills`: two skills, the sandbox reports them in `info.agent`, and the agent follows the one that matches |

```shell
npx tsx examples/agentSandbox/01-create.ts
```

## Not on a bare sandbox

`send`, `run`, `events`, `agent` and the other agent-session calls exist only on an
`AgentSandbox`. A bare `Sandbox` (from `Sandbox.create()`) does not have them:

- `bare.send("hi")` is a compile error in TypeScript, and in plain JavaScript or a REPL it fails with
  `TypeError: bare.send is not a function`. No request is sent.
- `bare.agent.run("hi")` returns a promise that rejects with `UnsupportedError`. Reading `bare.agent` does not throw, so catch the rejection and carry on.
- To use them, create the sandbox with an agent: `Sandbox.create({ agent })` or `Sandbox.create({ manifest })`.

[`08-errors.ts`](08-errors.ts) shows the `UnsupportedError`.

## What is on `box.agent`

`run`, `send`, `events`, `history`, `cancel`, `approve`, `reject`, `defer`, `onApproval` and `resolveApproval`. Events are
at-least-once: the SDK drops an event id it has seen and ignores `: keepalive` lines. Checkpoints, in-place config updates and
port forwarding of the old harness session API are not on `box.agent`: use `createSnapshot`/`rollback`/`fork`, a new sandbox,
and `box.expose(port)` (see [examples/sandbox](../sandbox/README.md)). The harness examples in
[examples/harness-runtime](../harness-runtime/README.md) still use the Harness API directly.
