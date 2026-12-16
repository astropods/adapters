import { serve } from "@astropods/adapter-core";
import type { AgentAdapter } from "@astropods/adapter-core";

// The shape most frameworks share: instructions, and a run that streams
// text and stops when its signal aborts. Map your framework's agent onto it.
export interface FrameworkAgent {
  instructions: string;
  stream(input: {
    prompt: string;
    threadId: string;
    signal?: AbortSignal;
  }): AsyncIterable<string>;
}

export function createAdapter(agent: FrameworkAgent): AgentAdapter {
  return {
    name: "My Agent",
    async stream(prompt, hooks, { conversationId, signal }) {
      hooks.onStatusUpdate({ status: "THINKING" });
      try {
        const chunks = agent.stream({ prompt, threadId: conversationId, signal });
        for await (const text of chunks) {
          hooks.onChunk(text);
        }
      } catch (err) {
        // A stop aborts the signal and the run throws. The sidecar ends a
        // stopped turn itself, so the bridge ignores this onError.
        hooks.onError(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      // Each turn ends with exactly one onFinish or one onError.
      hooks.onFinish();
    },
    getConfig() {
      return { systemPrompt: agent.instructions, tools: [] };
    },
  };
}

// A stand-in for your framework's agent.
const agent: FrameworkAgent = {
  instructions: "You are a helpful assistant.",
  async *stream({ prompt }) {
    yield `You said: ${prompt}`;
  },
};

serve(createAdapter(agent));
