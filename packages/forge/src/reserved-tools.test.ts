import { afterEach, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { reservedToolServer, type ReservedToolContext } from "./reserved-tools.js";

const clients: Client[] = [];
afterEach(async () => { while (clients.length) await clients.pop()!.close(); });
async function hosted(tools: string[], context?: ReservedToolContext): Promise<Client> {
  const client = new Client({ name: "test", version: "1.0.0" });
  const [ours, theirs] = InMemoryTransport.createLinkedPair();
  await reservedToolServer({ tools }, context)!.instance.connect(theirs);
  await client.connect(ours);
  clients.push(client);
  return client;
}
test("only the tools a caller asks for are hosted", async () => {
  expect(reservedToolServer({ tools: ["Bash"] })).toBeUndefined();
  expect((await (await hosted(["Glob", "Grep"])).listTools()).tools.map((tool) => tool.name)).toEqual(["Glob", "Grep"]);
});
test("a skill is listed with what it is for, and loaded by name", async () => {
  const client = await hosted(["Skill"], { skills: [{ qualified: "work:review", description: "Review a change" }], loadSkill: (name) => name === "work:review" ? "Look twice." : undefined });
  expect((await client.listTools()).tools[0].description).toContain("- work:review: Review a change");
  expect(await client.callTool({ name: "Skill", arguments: { skill: "work:review", args: "src" } })).toMatchObject({ content: [{ text: "Look twice.\n\nSkill arguments: src" }] });
  expect(await client.callTool({ name: "Skill", arguments: { skill: "other" } })).toMatchObject({ isError: true });
});
test("a search that cannot be made is an error result", async () => {
  expect(await (await hosted(["Glob"])).callTool({ name: "Glob", arguments: { pattern: "/etc/*" } })).toMatchObject({ isError: true });
});
