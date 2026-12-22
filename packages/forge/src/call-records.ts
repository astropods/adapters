import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { AgentOutput } from "./mapping/agent-watcher.js";
import type { ResolvedTool } from "./tool-aliases.js";

/** What the adapter knows about one call, from the hook that opens it to the message that reports its result. */
export type CallRecord = {
  /** The id hooks, callbacks and messages use for it. */
  id: string;
  tool: Pick<ResolvedTool, "name" | "input" | "target" | "toForge">;
  /** The MCP call this record's check covers may run once. */
  granted: boolean;
  /** Forge is running it, so an MCP call may arrive from inside it. */
  running: boolean;
  result?: CallToolResult;
  agent?: AgentOutput;
  /** What a PostToolUse hook put in place of the output. */
  replaced?: { value: unknown };
  /** Which of its two last readers are done with it: the message that reports it, and the batch hook. */
  read: Set<"message" | "batch">;
};

/**
 * One record per call, keyed by the forge session it was made in and forge's id for it: a sub-agent's calls carry their own session, and
 * a model may use an id again in a later reply, so opening a call replaces what was known under its id.
 */
export class CallRecords {
  private readonly records = new Map<string, CallRecord>();
  private readonly owners = new Map<string, string>();
  open(session: string, call: string, tool: CallRecord["tool"]): CallRecord {
    const record: CallRecord = { id: this.publicId(session, call), tool, granted: false, running: false, read: new Set() };
    this.records.set(key(session, call), record);
    return record;
  }
  get(session: string, call: string): CallRecord | undefined { return this.records.get(key(session, call)); }
  /** The record, for the last time this reader needs it. Its other reader may come before or after, so it goes once both have. */
  last(session: string, call: string, reader: "message" | "batch"): CallRecord | undefined {
    const record = this.records.get(key(session, call));
    if (record?.read.add(reader).size === 2) this.records.delete(key(session, call));
    return record;
  }
  /** Forge's own id, unless another session of this query already uses it: ids are unique in a session, and SDK consumers match on the id alone. */
  publicId(session: string, call: string): string {
    const owner = this.owners.get(call);
    if (owner === undefined) this.owners.set(call, session);
    return owner === undefined || owner === session ? call : `${call}_${session.slice(0, 8)}`;
  }
}
const key = (session: string, call: string): string => `${session}\0${call}`;
