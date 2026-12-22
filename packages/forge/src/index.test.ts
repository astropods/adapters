import { describe, expect, test } from "bun:test";
import * as Claude from "@anthropic-ai/claude-agent-sdk";
import * as Forge from "./index.js";

export const KNOWN_UNSUPPORTED = new Set([
  "SYSTEM_PROMPT_DYNAMIC_BOUNDARY",
  // Claude-only built-in catalog; forge has its own, intentionally smaller set.
  "BUILTIN_TOOL_NAMES",
  "CommandMatcher",
  "DirectConnectError",
  "DirectConnectTransport",
  "parseDirectConnectUrl",
  "FileIndex",
  "LEGACY_TOOL_NAME_ALIASES",
  "ORG_POLICY_LIMIT_PREFIXES",
  "USAGE_LIMIT_ERROR_PREFIXES",
  "USAGE_TRANSITION_PREFIXES",
  "USAGE_WARNING_PREFIXES",
  "archiveSession",
  "unarchiveSession",
  "matchDeniedModels",
  "prewarm",
  "HOOK_EVENTS",
  "EXIT_REASONS",
  "startup",
  "listSessions",
  "getSessionInfo",
  "getSessionMessages",
  "getSubagentMessages",
  "listSubagents",
  "deleteSession",
  "forkSession",
  "renameSession",
  "tagSession",
  "importSessionToStore",
  "InMemorySessionStore",
  "filterEscalatingDefaultMode",
  "resolveSettings",
  "foldSessionSummary",
]);
describe("export parity", () => {
  test("every Claude runtime export is supported or explicitly documented", () => {
    for (const name of Object.keys(Claude)) {
      expect(name in Forge || KNOWN_UNSUPPORTED.has(name), `${name} needs an implementation or KNOWN_UNSUPPORTED entry`).toBe(true);
    }
  });
});
