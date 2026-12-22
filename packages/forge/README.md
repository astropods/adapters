# `@astropods/adapter-forge`

A Claude Agent SDK-shaped adapter that runs [Postman forge](https://github.com/postman-eng/forge) over ACP. It provides `query()`, `tool()`, `createSdkMcpServer()`, `canUseTool`, hooks, Claude-compatible `SDKMessage` streams, resume, OpenTelemetry, and an Astro `serve()` adapter.

## Requirements

- Node.js 22 or later. When Node is absent but Bun is available, the adapter uses Bun to run forge. Windows is not supported.
- A forge release containing the ACP SDK feature set. The adapter checks the feature advertisement at startup and throws `ForgeVersionError` for older forge versions.
- The `forge` executable on `PATH`, `FORGE_BIN`, `options.pathToForgeExecutable`, or the optional `@postman-eng/forge` peer in `node_modules`. The npm package deliberately does not install forge or any platform binaries by default. Install forge with its own setup script. In a container image, run that script during the build and put `~/.local/bin` on `PATH`; forge's guide has the lines to copy.
- Forge chooses the model. It signs in with `GATEWAY_KEY`, taken from `options.env` or from the process's own environment. Claude's sign-in variables (`ANTHROPIC_API_KEY` and names that start with it, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_CUSTOM_HEADERS`, `CLAUDE_CODE_OAUTH_TOKEN`, `AWS_BEARER_TOKEN_BEDROCK`) and forge's own model and provider variables are not passed to it. `GATEWAY_KEY=placeholder` is enough to run the tests, which use a scripted model.
- Zod. Tools you define may use Zod 3.25 or later, or Zod 4.
- `Glob` and `Grep` need ripgrep: `rg` on `PATH`, or the copy forge installs beside itself.

## Drop-in query

Change only the import for the supported surface:

```ts
import { query, tool, createSdkMcpServer } from "@astropods/adapter-forge";
import { z } from "zod";

const echo = tool("echo", "Echo text", { text: z.string() }, async ({ text }) => ({
  content: [{ type: "text", text }],
}));

for await (const message of query({
  prompt: "Run pwd, then call echo",
  options: {
    cwd: process.cwd(),
    permissionMode: "bypassPermissions",
    allowDangerouslySkipPermissions: true,
    mcpServers: {
      local: createSdkMcpServer({ name: "local", tools: [echo] }),
    },
  },
})) {
  if (message.type === "assistant") console.log(message.message.content);
}
```

The adapter spawns one `forge acp` process per query. A string prompt has one turn; an `AsyncIterable<SDKUserMessage>` and `streamInput()` support multi-turn conversations. `resume` restores a forge session, and `continue` selects the newest transcript whose recorded cwd matches. `persistSession: false` uses a temporary session directory and removes it on close.

### Custom and remote MCP tools

SDK servers are connected in-process, and queries that run at the same time may share one. `stdio`, `http` and `sse` servers have one MCP client each for the whole query. The adapter puts all of them behind one HTTP server on loopback, with a random token, and writes its address into forge's temporary config. `${NAME}` and `${NAME:-default}` in a server's `command`, `args`, `env`, `url` and `headers` are read from the query's environment; a server that needs a variable that is not set is reported as `failed`. A `stdio` server gets the query's environment without `GATEWAY_KEY` and forge's own variables. A tool call has no time limit, and a cancelled turn cancels it.

**Unaliased forge MCP tools use route B:** the model discovers and invokes them through Bash, not native function calls:

```sh
forge mcp list <server>
forge mcp schema <server> <tool>
forge mcp call <server> <tool> '<json>'
```

Read the input schema before a call. In messages, hooks and permission checks such a call is `mcp__<server>__<tool>` with its own arguments, as if it had been called directly. That holds when it is the whole command. A `forge mcp call` inside a longer command appears as `Bash`; the call itself is checked again, under its own name, when it reaches the server, and in `auto` it is refused unless a hook or `allowedTools` allows it.

`toolAliases` maps a built-in name to `mcp__<server>__<tool>`, and the model then calls that tool natively, with the target's description and schema. Messages, hooks, permission rules and spans use the target's name. The built-in it replaces is gone, so with `Bash` aliased no model call can reach a shell on the adapter's host. `options.forge.nativeTools` offers more MCP tools natively without replacing a built-in.

`tools: string[]` is an exact list: a call to a built-in it leaves out is refused, for sub-agents too. Aliased tools are offered whether or not they are in it. `Glob`, `Grep`, `Skill`, `StructuredOutput` and `SubagentHandback` are hosted by the adapter and keep those names. They are offered when `tools` asks for them, when `skills`, `outputFormat` or `agents` need them, or, with no `tools` list, when a sub-agent's definition lists them. A tool `disallowedTools` names whole is not offered. `Glob` and `Grep` run on the adapter's host; a search outside `cwd` and `additionalDirectories` needs permission like any other call. The server names `forge_adapter` and `structured_output` are reserved.

### Sub-agents

`agents` defines sub-agents by name, and the model starts one with the `Agent` tool. A definition without `tools` has every tool of the session. A fork, or a sub-agent started without a type, has the tools of the named sub-agent it was started inside. These limits are firm when `Bash` is aliased: forge's own `Bash` is a shell on the host, and can reach whatever the process can. Its `model` is ignored, and the text of its `skills` is put in its prompt. Each sub-agent is a separate forge process with the same hooks, permission rules and servers: a hook sees its calls with `agent_id` and `agent_type`. Its messages arrive as it works, with `parent_tool_use_id` set to the call that started it, between a `task_started` and a `task_notification` message, and its tokens count toward the result and `maxBudgetUsd`. A report it sends with `SubagentHandback` is the result its parent reads, even when the sub-agent then meets a limit. An id a sub-agent's call shares with another session is given a suffix; within one session a model may use an id again in a later reply, so match a result to the call before it.

### Permissions

Claude permission modes map as follows:

| Claude mode | forge mode | Behavior |
|---|---|---|
| `default` | `strict` | Asks go to `canUseTool`; no callback means deny |
| `acceptEdits` | `strict` | Edits inside `cwd` and `additionalDirectories` are allowed; the rest go to `canUseTool` |
| `bypassPermissions` | `yolo` | Requires `allowDangerouslySkipPermissions: true` |
| `plan` | `plan` | MCP allows only tools with `readOnlyHint` |
| `dontAsk` | `strict` | Deny what would be asked about: all but `allowedTools`, reads inside `cwd`, and commands that only read |
| `auto` | `safe-yolo` | A judge model allows or denies each call by `settings.autoMode`, or by forge's default rules. Nobody is asked. Three denials in a row end the turn with `error_during_execution` |

One order decides every call, for the root and for sub-agents: `PreToolUse` hooks, then `disallowedTools`, then a hook's `ask`, then a hook's `allow` or `allowedTools`, then the mode. A hook's `ask` goes to `canUseTool` in every mode. In the modes that ask, a sub-agent's commands and edits always do. A hook that throws, or does not answer within its `timeout`, blocks the call.

- Rules take the SDK's forms: `Bash`, `Bash(npm test:*)`, `mcp__server`, `mcp__server__*` and `mcp__server__tool`. An allow rule for a command covers that one plain command, and nothing chained, piped or substituted into it. A deny rule matches any part of a longer command.
- `Read(…)`, `Edit(…)`, `Glob(…)` and `Grep(…)` take a path: `src/**` and `/src/**` start in `cwd`, `~/x` at home and `//x` at the root of the disk. A deny rule also covers a bare name at any depth, everything under a folder it names, and links to it. It covers that tool only: `Read(.env)` does not stop `cat .env`. `Agent(type)` and `Skill(name)` work too. Any other deny rule in brackets that could never apply throws.
- `canUseTool` receives `{ signal, toolUseID, requestId, title, agentID }`. A deny's message reaches the model. `updatedPermissions` may add session rules; any other update is a denial.
- An input changed by a `PreToolUse` hook is what is judged and run, for any tool. Writing to the input it was given changes nothing. An input changed by `canUseTool` is used for MCP tools, and for the root denied for forge's own.
- `setPermissionMode()` asks for the same consent as the option: `bypassPermissions` needs `allowDangerouslySkipPermissions: true`.
- `permission_denials` in the result lists calls refused by a rule, a mode, `canUseTool` or the judge. A hook's own block is not one, as in the SDK.

### Hooks

`PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `PostToolBatch`, `PermissionDenied`, `UserPromptSubmit`, `SessionStart`, `SessionEnd`, `Stop` and `PreCompact` run, with the SDK's inputs and outputs. Any other event warns once and never fires. `continue: false` ends the turn with `terminal_reason: "hook_stopped"` once the calls of that reply have their results. `PermissionDenied` fires for the judge's denials in `auto`. `tool_response` has the SDK's shape for `Agent`, `Glob` and `Grep`, is the content blocks of an MCP tool, and is plain text for forge's own `Bash`, `Read` and `Edit`.

### Options

Supported mappings include `cwd`, `additionalDirectories`, `env`, `tools`, `toolAliases`, `agents`, `skills`, `plugins` (local), `sessionId`, `forkSession`, `settings.autoMode`, `permissionPrompts`, `maxTurns`, `effort`, `thinking`, `maxThinkingTokens`, `systemPrompt`, `settingSources`, `allowedTools`, `disallowedTools`, `mcpServers`, `resume`, `continue`, `persistSession`, `abortController`, `maxBudgetUsd`, `includePartialMessages`, `stderr`, `hooks`, and `outputFormat`.

`env` is the whole environment of the forge process, as in the SDK. Without it, forge gets the current process's environment. The adapter adds `PATH` and `GATEWAY_KEY` when `env` leaves them out.

With `CLAUDE_CONFIG_DIR` in the environment, a session is kept in the SDK's folder layout: its messages in `<id>.jsonl`, and forge's own transcripts in the `<id>` folder beside it. Copy both to resume or fork the session elsewhere. `persistSession: false` writes nothing outside a temporary folder. `total_cost_usd` and `modelUsage` cover the conversation so far and `usage` the last turn, all including sub-agents and the judge; a resumed session starts from zero.

`model`, `fallbackModel`, and `setModel()` are accepted and ignored with one process-wide warning: forge owns routing and may change the model when an image arrives. `supportedModels()` returns only `auto`. `settings.autoCompactEnabled` and `settings.autoCompactWindow` configure compaction; `settings.promptCacheTtl` is Claude-only and ignored with one warning. Results include `terminal_reason`, model API failures can carry assistant `error`, and compaction emits `system/compact_boundary` with `compact_metadata`.

`outputFormat: { type: "json_schema", schema }` offers the model a `StructuredOutput` tool and checks its answer against the schema. A model that stops without a valid answer is asked again, up to five times; then the result is `error_max_structured_output_retries`.

These options throw because forge cannot implement them faithfully: `resumeSessionAt`, `spawnClaudeCodeProcess`, and `agent`. Unsupported Claude-only options such as `sandbox`, `betas`, file checkpointing, and executable overrides warn once and are ignored.

Forge-specific settings live under `options.forge`:

```ts
forge: {
  nativeTools: ["mcp__factory__slack_post"],
  sessionDir: "/data/forge/sessions",
  approvalMode: "strict", // overrides the mode mapping
  budgetTokens: 100_000,
  startupTimeoutMs: 30_000,
}
```

`interrupt()` ends the running turn and leaves the conversation open for the next message. Aborting `abortController` ends the query. Supported query controls are `interrupt`, `close`, `streamInput`, `setPermissionMode`, `setMaxThinkingTokens`, `initializationResult`, `supportedModels`, `supportedCommands` (empty), `mcpServerStatus`, and `accountInfo`. `setModel` is a warning-only no-op. File rewind and changing MCP servers mid-session throw.

## Astro serve

```ts
import { serve } from "@astropods/adapter-forge";

serve({
  name: "Engineering Agent",
  dataDir: "/data",
  options: {
    cwd: process.cwd(),
    systemPrompt: "You are an engineering assistant.",
    // Use this only in an appropriately sandboxed deployment:
    permissionMode: "bypassPermissions",
    allowDangerouslySkipPermissions: true,
  },
});
```

There is one warm forge process per `conversationId`, with per-conversation serialization, a five-minute idle TTL, and an eight-process LRU limit. Forge chooses the model when the session starts; a per-turn model name is ignored with the shared warning. `getConfig()` advertises only `auto`. `dataDir/forge/conversations.json` is written atomically, and forge transcripts live under `dataDir/forge/sessions`, so the next turn after a restart resumes the conversation. A cancelled turn leaves the conversation usable. Images and attachments are forwarded as ACP content blocks. `onTraceContext` is called first; Langfuse attributes and OpenInference spans follow the other Astro adapters.

Call `adapter.close()` when constructing `ForgeAdapter` directly and shutting down outside the normal messaging lifecycle.

## Telemetry

Set `OTEL_EXPORTER_OTLP_ENDPOINT` to enable the shared Astro provider. Each turn emits an AGENT span, each model call an LLM span, and each tool call a TOOL span, with token counts, the model that actually answered, and forge result attributes. The AGENT span starts when you begin to iterate, inside the span that is active there, so its trace is known before anything has run. Model and tool spans are under it. A sub-agent's calls have no spans of their own. No exporter is configured when the endpoint is absent.

## Known gaps

- Unaliased route B calls need discovery and schema reads before the first MCP call. Native aliases avoid that for their target tools.
- ACP sessions omit forge's `Job` and `AgentMessage` tools, and forge's command deadline applies.
- An input changed by `canUseTool` is denied for forge's built-in tools; change it in a `PreToolUse` hook.
- An answer from a hook or from `canUseTool` that takes over ten minutes comes too late: forge stops waiting and denies the call.
- Documents: text ones are put in the prompt. Any other kind is left out, with a warning, and the model is told so.
- File checkpointing/rewind and mid-session MCP changes are unsupported.
- Windows is unsupported.

## Verification

```sh
bun install
bun run --cwd packages/core build
bunx moon run forge:build
bun test packages/forge
./packages/forge/node_modules/.bin/tsc -p packages/forge/tests/types/tsconfig.json

# Against the matching forge PR build:
FORGE_LIVE=1 FORGE_BIN=/path/to/forge/bin/forge bun test packages/forge/tests/live
```
