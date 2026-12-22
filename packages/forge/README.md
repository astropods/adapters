# `@astropods/adapter-forge`

A Claude Agent SDK-shaped adapter that runs [Postman forge](https://github.com/postman-eng/forge) over ACP. It provides `query()`, `tool()`, `createSdkMcpServer()`, `canUseTool`, hooks, Claude-compatible `SDKMessage` streams, resume, OpenTelemetry, and an Astro `serve()` adapter.

## Requirements

- Node.js 22 or later. Windows is not supported.
- A forge release containing the ACP SDK feature set. The adapter checks the feature advertisement at startup and throws `ForgeVersionError` for older forge versions.
- The `forge` executable on `PATH`, `FORGE_BIN`, or `options.pathToForgeExecutable`. The npm package deliberately does not install forge or any platform binaries.
- An OpenAI-compatible provider under `options.forge.provider`, or forge's default Fabric provider through `GATEWAY_KEY` / `forge login`.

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

SDK servers are connected in-process with `InMemoryTransport`. `stdio`, `http`, and `sse` servers have one long-lived MCP client per query. The adapter exposes all of them behind a loopback Streamable HTTP bridge and writes temporary HTTP entries into forge's config. The bridge has a random bearer token, host validation, and per-request cancellation.

**Forge deliberately uses route B:** the model discovers and invokes MCP tools through Bash, not native function calls:

```sh
forge mcp list <server>
forge mcp schema <server> <tool>
forge mcp call <server> <tool> '<json>'
```

Read the input schema before a call. The model reaches SDK tools exactly as it reaches every other forge MCP tool. ACP still surfaces a successful call as `mcp__<server>__<tool>` in the Claude message stream, with the structured MCP result. No shell parsing is performed by the adapter.

### Permissions

Claude permission modes map as follows:

| Claude mode | forge mode | Behavior |
|---|---|---|
| `default` | `strict` | Asks go to `canUseTool`; no callback means deny |
| `acceptEdits` | `strict` | Edit asks auto-allow; others go to `canUseTool` |
| `bypassPermissions` | `yolo` | Requires `allowDangerouslySkipPermissions: true` |
| `plan` | `plan` | MCP allows only tools with `readOnlyHint` |
| `dontAsk` | `strict` | Deny unless allowed by `allowedTools` |
| `auto` | `safe-yolo` | Forge decides; uncertain asks go to `canUseTool` |

`disallowedTools` wins first. `allowedTools` accepts Claude forms such as `Bash(npm test:*)` and `mcp__server__tool`. `canUseTool` receives `{ signal, toolUseID, requestId, title }`. Allow with `updatedPermissions` maps to `allow_always` when forge offered it. A deny's message reaches the model. `updatedInput` is honored in the MCP bridge; forge cannot change its built-in tool input, so such a request is denied.

MCP calls are gated by the adapter's bridge. Forge's own tools are gated by ACP permission requests. Calls are not double-gated. Forge auto-runs pure reads without asking, matching Claude's normal read behavior.

### Options

Supported mappings include `cwd`, `additionalDirectories`, `env`, `model`, `maxTurns`, `effort`, `thinking`, `maxThinkingTokens`, `systemPrompt`, `settingSources`, `allowedTools`, `disallowedTools`, `mcpServers`, `resume`, `continue`, `persistSession`, `abortController`, `maxBudgetUsd`, `includePartialMessages`, `stderr`, `hooks`, and `outputFormat`.

`outputFormat: { type: "json_schema", schema }` adds an adapter-owned `StructuredOutput` MCP tool and validates its argument with Ajv. The successful result contains `structured_output`.

These options throw because forge cannot implement them faithfully: `forkSession`, `resumeSessionAt`, `sessionId`, `spawnClaudeCodeProcess`, and `agent`. Unsupported Claude-only options such as `plugins`, `sandbox`, `betas`, `fallbackModel`, file checkpointing, and executable overrides warn once and are ignored.

Forge-specific settings live under `options.forge`:

```ts
forge: {
  providerId: "internal",
  provider: {
    kind: "openai",
    baseURL: "http://localhost:8080/v1",
    apiKeyEnv: "OPENAI_API_KEY",
    models: ["my-model"],
  },
  sessionDir: "/data/forge/sessions",
  approvalMode: "strict", // overrides the mode mapping
  budgetTokens: 100_000,
  startupTimeoutMs: 30_000,
}
```

Supported query controls are `interrupt`, `close`, `streamInput`, `setPermissionMode`, `setMaxThinkingTokens`, `initializationResult`, `supportedModels`, `supportedCommands` (empty), `mcpServerStatus`, and `accountInfo`. `setModel` is accepted only when it names the already-selected model; forge reserves model changes to its own configuration. File rewind and changing MCP servers mid-session throw.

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
  models: ["my-model"],
});
```

There is one warm forge process per `conversationId`, with per-conversation serialization, a five-minute idle TTL, and an eight-process LRU limit. The model is selected when the session starts; a per-turn request for a different model is rejected rather than silently changing forge's reserved model picker. `dataDir/forge/conversations.json` is written atomically, and forge transcripts live under `dataDir/forge/sessions`, so the next turn after a restart resumes the conversation. Images and attachments are forwarded as ACP content blocks. `onTraceContext` is called first; Langfuse attributes and OpenInference spans follow the other Astro adapters.

Call `adapter.close()` when constructing `ForgeAdapter` directly and shutting down outside the normal messaging lifecycle.

## Telemetry

Set `OTEL_EXPORTER_OTLP_ENDPOINT` to enable the shared Astro provider. Each turn emits an AGENT span, each model call an LLM span, and each tool call a TOOL span, with token counts, model/provider, and forge result attributes. No exporter is configured when the endpoint is absent.

## Known gaps

- Route B needs discovery and schema reads before the first MCP call. This is intentional forge behavior.
- ACP sessions omit forge's `Job` and `AgentMessage` tools, and forge's command deadline applies.
- Changed `updatedInput` for forge's built-in tools is denied.
- Only `PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `SessionStart`, `SessionEnd`, and `Stop` hooks fire. Others warn once.
- Session forking, file checkpointing/rewind, named agents, plugins, and mid-session MCP changes are unsupported.
- Windows is unsupported.

## Verification

```sh
bun install
bun run --cwd packages/core build
bunx moon run forge:build
bun test packages/forge
./packages/forge/node_modules/.bin/tsc -p packages/forge/tests/types/tsconfig.json

# Against the matching forge PR build:
FORGE_LIVE=1 FORGE_BIN=../forge/bin/forge bun test packages/forge/tests/live
```
