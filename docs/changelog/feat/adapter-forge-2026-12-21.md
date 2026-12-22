# Run Claude Agent SDK workloads on forge

## Summary

`@astropods/adapter-forge` adds a Claude Agent SDK-shaped `query()` that runs Postman forge over ACP, plus an Astro `serve()` adapter. It supports custom and remote MCP servers, permission callbacks, streaming messages, resume, structured output, and OpenInference telemetry without bundling forge binaries.

## Design

Each query owns one ACP process and a temporary, private forge home. MCP backends remain connected for the query and sit behind an authenticated loopback Streamable HTTP bridge. Forge keeps its Bash-first route-B tool model: list, read the schema, then call. The adapter, as the tool host, applies Claude's permission rules before a bridge call and maps forge ACP permission requests for built-in tools.

`serve()` keeps one warm process per conversation, serializes turns, expires idle processes, and persists session ids and transcripts under the data directory for restart resume. AGENT, LLM, and TOOL spans use the shared Astro OpenTelemetry provider.

The adapter requires a forge release containing the matching ACP SDK feature advertisement; it fails early with `ForgeVersionError` rather than attempting a partial compatibility fallback.

## Migration

Replace `@anthropic-ai/claude-agent-sdk` or `@astropods/adapter-claude-agent-sdk` with `@astropods/adapter-forge` for the supported surface. Install forge separately with Node.js 22 or later, and configure an OpenAI-compatible provider or `GATEWAY_KEY`.

Review the README's option support table and known gaps before migrating. In particular, MCP tools intentionally use forge's list/schema/call discovery flow, session forking and file rewind are unavailable, and unsupported Claude-only options either warn or throw instead of being silently approximated.
