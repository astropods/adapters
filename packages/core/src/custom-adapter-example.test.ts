import { describe, test, expect, mock } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentAdapter, StreamHooks, StreamOptions } from "./types.js";

// Importing the example must not start a bridge, so `serve` records its
// adapter instead.
const served: AgentAdapter[] = [];
mock.module("@astropods/adapter-core", () => ({
  serve: (adapter: AgentAdapter) => {
    served.push(adapter);
  },
}));

const { createAdapter } = await import("../examples/custom-adapter.ts");
type FrameworkAgent = Parameters<typeof createAdapter>[0];

const repoRoot = join(import.meta.dir, "..", "..", "..");
const example = readFileSync(join(import.meta.dir, "..", "examples", "custom-adapter.ts"), "utf8");

/** The first TypeScript block after `heading` in the markdown at `path`. */
function codeBlockUnder(path: string, heading: string): string | undefined {
  const markdown = readFileSync(path, "utf8");
  const section = markdown.slice(markdown.indexOf(`\n${heading}\n`));
  return /```(?:ts|typescript)\n([\s\S]*?)```/.exec(section)?.[1];
}

type Call =
  | { hook: "status"; status: string }
  | { hook: "chunk"; text: string }
  | { hook: "error"; error: Error }
  | { hook: "finish" };

function recordingHooks(calls: Call[]): StreamHooks {
  return {
    onChunk: (text) => calls.push({ hook: "chunk", text }),
    onStatusUpdate: ({ status }) => calls.push({ hook: "status", status }),
    onError: (error) => calls.push({ hook: "error", error }),
    onFinish: () => calls.push({ hook: "finish" }),
    onTranscript: () => {},
    onAudioChunk: () => {},
  };
}

async function runTurn(agent: FrameworkAgent, options: Partial<StreamOptions> = {}) {
  const calls: Call[] = [];
  await createAdapter(agent).stream("hi", recordingHooks(calls), {
    conversationId: "conv-1",
    userId: "user-1",
    ...options,
  });
  return calls;
}

describe("custom adapter example", () => {
  test.each([
    ["README.md", "## Custom adapters"],
    ["packages/core/README.md", "## Usage"],
  ])("%s shows the example file under %s", (path, heading) => {
    expect(codeBlockUnder(join(repoRoot, path), heading)).toBe(example);
  });

  test("importing it serves the adapter it builds", () => {
    expect(served).toHaveLength(1);
    expect(served[0]!.getConfig().systemPrompt).toBe("You are a helpful assistant.");
  });

  test("streams the framework's chunks in order after a status, then finishes once", async () => {
    const calls = await runTurn({
      instructions: "",
      async *stream() {
        yield "Hel";
        yield "lo";
      },
    });
    expect(calls).toEqual([
      { hook: "status", status: "THINKING" },
      { hook: "chunk", text: "Hel" },
      { hook: "chunk", text: "lo" },
      { hook: "finish" },
    ]);
  });

  test("a framework that throws mid-stream ends the turn with one onError and no onFinish", async () => {
    const calls = await runTurn({
      instructions: "",
      async *stream() {
        yield "Hel";
        throw new Error("model unavailable");
      },
    });
    expect(calls.map((c) => c.hook)).toEqual(["status", "chunk", "error"]);
    expect(calls.at(-1)).toEqual({ hook: "error", error: new Error("model unavailable") });
  });

  test("a thrown non-Error reaches onError as an Error", async () => {
    const calls = await runTurn({
      instructions: "",
      async *stream() {
        throw "boom";
      },
    });
    expect(calls.at(-1)).toEqual({ hook: "error", error: new Error("boom") });
  });

  test("passes the conversation and the stop signal to the framework", async () => {
    const controller = new AbortController();
    let received: { threadId: string; signal?: AbortSignal } | undefined;
    await runTurn(
      {
        instructions: "",
        async *stream(input) {
          received = input;
        },
      },
      { signal: controller.signal },
    );
    expect(received?.threadId).toBe("conv-1");
    expect(received?.signal).toBe(controller.signal);
  });

  test("getConfig returns the agent's instructions", () => {
    const adapter = createAdapter({ instructions: "Answer in French.", async *stream() {} });
    expect(adapter.getConfig()).toEqual({ systemPrompt: "Answer in French.", tools: [] });
  });
});
