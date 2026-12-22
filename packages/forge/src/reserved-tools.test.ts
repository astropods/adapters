import { afterEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { reservedToolServer } from "./reserved-tools.js";

const roots: string[] = [];
afterEach(async () => { while (roots.length) await rm(roots.pop()!, { recursive: true, force: true }); });
describe("reserved adapter tools", () => {
  test("Glob and Grep execute through ripgrep in the adapter cwd", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "adapter-reserved-tools-")); roots.push(cwd);
    await mkdir(join(cwd, "src"));
    await writeFile(join(cwd, "src", "one.ts"), "const factoryNeedle = true;\nconst other = false;\n");
    await writeFile(join(cwd, "notes.txt"), "factoryNeedle\n");
    const server = reservedToolServer({ cwd, tools: ["Glob", "Grep"] })!;
    const { client, call, close } = await connected(server);
    try {
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["Glob", "Grep"]);
      const glob = await call("Glob", { pattern: "**/*.ts" });
      expect(JSON.stringify(glob)).toContain("one.ts");
      expect(JSON.stringify(glob)).not.toContain("notes.txt");
      const grep = await call("Grep", { pattern: "factoryNeedle", glob: "*.ts", output_mode: "content" });
      expect(JSON.stringify(grep)).toContain("one.ts:1:const factoryNeedle");
      const none = await call("Grep", { pattern: "definitely absent" });
      expect(none.isError).not.toBe(true);
      expect(JSON.stringify(none)).toContain("No matches found");
    } finally { await close(); }
  });
  test("Skill returns local instructions and SubagentHandback reports delivery truthfully", async () => {
    const delivered: string[] = [];
    const server = reservedToolServer({ tools: ["Skill", "SubagentHandback"] }, {
      loadSkill: (name) => name === "local:review" ? "Review the patch carefully." : undefined,
      handback: (message) => { delivered.push(message); },
    })!;
    const { call, close } = await connected(server);
    try {
      expect(JSON.stringify(await call("Skill", { skill: "local:review", args: "src" }))).toContain("Review the patch carefully.");
      expect((await call("Skill", { skill: "missing" })).isError).toBe(true);
      const handback = await call("SubagentHandback", { message: "complete" });
      expect(handback.content[0]).toEqual({ type: "text", text: '{"success":true}' });
      expect(delivered).toEqual(["complete"]);
    } finally { await close(); }
    const root = reservedToolServer({ tools: ["SubagentHandback"] })!;
    const child = await connected(root);
    try { expect((await child.call("SubagentHandback", { message: "lost" })).isError).toBe(true); }
    finally { await child.close(); }
  });
  test("no reserved server is registered when nothing needs one", () => {
    expect(reservedToolServer({ tools: ["Bash"] })).toBeUndefined();
  });
});
async function connected(server: NonNullable<ReturnType<typeof reservedToolServer>>) {
  const client = new Client({ name: "reserved-tools-test", version: "1.0.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.instance.connect(st); await client.connect(ct);
  return { client, call: async (name: string, args: Record<string, unknown>) => await client.callTool({ name, arguments: args }), close: async () => { await client.close(); } };
}
