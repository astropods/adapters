# Run Claude Agent SDK workloads on forge

## Summary

`@astropods/adapter-forge` runs code written for the Claude Agent SDK on Postman
forge instead of Claude Code. It has the SDK's `query()`, `tool()` and
`createSdkMcpServer()`, with the same messages, hooks, permission modes,
sub-agents, sessions and structured output, and an Astro `serve()` adapter.

## Design

**Forge is not bundled.** The adapter starts the `forge` it finds and talks to it
over ACP. It checks at startup that this forge has every feature it needs, and
throws `ForgeVersionError` if not, rather than running with part of the surface.

**One query is one forge process**, with a private home that is removed when it
ends. MCP servers, in-process ones included, stay connected for the query behind
one loopback HTTP server with a random token.

**One place decides every tool call.** Forge asks over HTTP before each call, for
the main agent and for every sub-agent, since a sub-agent is a process of its own
that the adapter has no other link to. `PreToolUse` hooks, permission rules,
`canUseTool` and the permission mode are then applied in the SDK's order. In
`auto`, forge's own judge has the last word.

**Tools keep the names the SDK gives them** in messages, hooks and rules, whatever
forge calls them. By default the model reaches MCP tools through forge's shell,
as forge does; `toolAliases` and `forge.nativeTools` offer them natively.

**Forge chooses the model.** `model` is accepted and ignored with one warning.

`serve()` keeps one warm process per conversation, runs its turns one at a time,
closes idle processes, and resumes a conversation after a restart. Turns, model
calls and tool calls use the shared OpenTelemetry provider.

## Migration

None for the other adapters. To move an agent, change the import to
`@astropods/adapter-forge`, install forge 2.6.5 or later with its setup script,
and set `GATEWAY_KEY`. The package README lists the options that behave
differently, warn or throw.

The lockfile now resolves `@anthropic-ai/claude-agent-sdk` to 0.3.347, which this
package's type comparison is written against. The range in
`adapter-claude-agent-sdk` is unchanged.
