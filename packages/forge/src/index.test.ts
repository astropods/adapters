import { describe, expect, test } from "bun:test";
import * as Claude from "@anthropic-ai/claude-agent-sdk";
import * as Forge from "./index.js";

export const KNOWN_UNSUPPORTED = new Set([
  "SYSTEM_PROMPT_DYNAMIC_BOUNDARY",
  "DirectConnectError",
  "DirectConnectTransport",
  "parseDirectConnectUrl",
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
