/** What the fake forge's model does. */
export type FakeCall = {
  id: string;
  name: string;
  input: Record<string, unknown>;
  /** For an Agent call: what its sub-agent does. */
  child?: { session?: string; replies: (Pick<FakeReply, "text" | "calls" | "usage"> & { model?: string })[]; report: string; delayMs?: number; /** How it ended, when not well: its call then fails. */ status?: string };
};
export type FakeReply = {
  text?: string;
  thinking?: string;
  calls?: FakeCall[];
  usage?: Record<string, number>;
  cost?: number;
  /** Ends the turn here with this forge status. */
  status?: string;
  /** Streams its text and then waits to be cancelled. */
  hang?: boolean;
  /** The conversation is compacted after this reply's text. */
  compact?: boolean;
};
export type FakeScript = { turns: FakeReply[][]; old?: boolean; crash?: boolean; rpcError?: string; startDelayMs?: number };
export const call = (id: string, name: string, input: Record<string, unknown> = {}, child?: FakeCall["child"]): FakeCall => ({ id, name, input, ...(child ? { child } : {}) });
export const bash = (id: string, command: string): FakeCall => call(id, "Bash", { command });
export const mcpCall = (id: string, server: string, tool: string, input: Record<string, unknown>): FakeCall => bash(id, `forge mcp call ${server} ${tool} '${JSON.stringify(input)}'`);
export const scripts = {
  text: { turns: [[{ text: "hello from forge" }]] },
  "multi-turn": { turns: [[{ text: "answer 1" }], [{ text: "answer 2" }], [{ text: "answer 3" }]] },
  tool: { turns: [[{ text: "running it", calls: [bash("call_bash_1", "printf forged")] }, { text: "tool finished" }]] },
  mcp: { turns: [[{ calls: [mcpCall("call_mcp_1", "demo", "echo", { text: "hi" })] }, { text: "tool finished" }]] },
  structured: { turns: [[{ calls: [call("call_structured_1", "StructuredOutput", { value: { answer: "structured answer" } })] }, { text: "done" }]] },
  interrupt: { turns: [[{ text: "working", hang: true }], [{ text: "answer 2" }]] },
  budget: { turns: [[{ text: "costly", cost: 2 }]] },
  "max-turns": { turns: [[{ text: "still going", status: "max_turns" }]] },
  "rpc-error": { turns: [], rpcError: "scripted turn failure" },
  crash: { turns: [], crash: true },
  "old-forge": { turns: [], old: true },
} satisfies Record<string, FakeScript>;
