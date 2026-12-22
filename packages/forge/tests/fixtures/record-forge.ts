/** Refresh a deterministic ACP fixture from a fake forge with the same public
 * client transport used in production. The default input is checked in so
 * replay tests remain offline and reviewable. */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { writeFile } from "node:fs/promises";
const child = spawn(fileURLToPath(new URL("./replay-forge", import.meta.url)), ["acp"], { stdio: ["pipe", "pipe", "inherit"] });
const lines: string[] = [];
child.stdout.setEncoding("utf8");
child.stdout.on("data", (chunk) => lines.push(...chunk.split("\n").filter(Boolean)));
const send = (value: unknown) => child.stdin.write(`${JSON.stringify(value)}\n`);
send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } });
send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: "replay-session", prompt: [{ type: "text", text: "hello" }] } });
await new Promise<void>((resolve) => child.on("exit", () => resolve()));
child.stdin.end();
await writeFile(new URL("./recorded-acp.jsonl", import.meta.url), `${lines.join("\n")}\n`);
console.log(`Recorded ${lines.length} ACP frames`);
