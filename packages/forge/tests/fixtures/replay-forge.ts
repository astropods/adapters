import { createInterface } from "node:readline";
const lines = (await Bun.file(new URL("./recorded-acp.jsonl", import.meta.url)).text()).trim().split("\n");
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.method === "initialize") {
    const response = JSON.parse(lines[0]);
    const forge = response.result.agentCapabilities._meta.forge;
    forge.features = forge.features.filter((feature: string) => feature !== "client-hooks");
    forge.features.push("tool-aliases", "http-hooks", "fork", "agents", "approval-rules");
    console.log(JSON.stringify(response));
  }
  if (request.method === "session/new") console.log(lines[1]);
  if (request.method === "session/prompt") {
    for (const update of lines.slice(2, -1)) console.log(update);
    console.log(lines.at(-1));
  }
}
