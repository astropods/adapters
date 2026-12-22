import { describe, expect, test } from "bun:test";
import { forgeSpawnLimits } from "./factory-options.js";
import { normalizeOptions } from "./options.js";

describe("factory subagent spawn controls", () => {
  test("maps depth and concurrency independently without limiting the tree lifetime", () => {
    expect(forgeSpawnLimits(normalizeOptions({ env: { CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: "2", CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: "7" } }))).toEqual({ maxDepth: 2, maxLive: 7 });
    expect(forgeSpawnLimits(normalizeOptions({ env: { CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: "7" } }))).toEqual({ maxLive: 7 });
  });
  test("rejects invalid limits instead of silently running unbounded", () => {
    expect(() => forgeSpawnLimits(normalizeOptions({ env: { CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: "0" } }))).toThrow("positive integers");
  });
});
