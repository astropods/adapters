import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

export type ConversationRecord = { sessionId: string };
export class ConversationStore {
  readonly path: string;
  private records: Record<string, ConversationRecord> = {};
  private loading?: Promise<void>;
  constructor(dataDir: string) {
    this.path = join(dataDir, "forge", "conversations.json");
  }
  async get(conversationId: string): Promise<ConversationRecord | undefined> {
    await this.load();
    const record = this.records[conversationId];
    return record ? { sessionId: record.sessionId } : undefined;
  }
  async set(conversationId: string, record: ConversationRecord): Promise<void> {
    await this.load();
    this.records[conversationId] = { sessionId: record.sessionId };
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(this.records, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, this.path);
  }
  private load(): Promise<void> { return this.loading ??= this.readFile(); }
  private async readFile(): Promise<void> {
    try {
      const value = JSON.parse(await readFile(this.path, "utf8"));
      if (value && typeof value === "object" && !Array.isArray(value)) this.records = value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}
