import { createInterface } from "node:readline";
const lines = (await Bun.file(new URL("./recorded-acp.jsonl", import.meta.url)).text()).trim().split("\n");
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.method === "initialize") console.log(lines[0]);
  if (request.method === "session/new") console.log(lines[1]);
  if (request.method === "session/prompt") {
    for (const update of lines.slice(2, -1)) console.log(update);
    console.log(lines.at(-1));
  }
}
