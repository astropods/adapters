import { createInterface } from "node:readline";
/** Answers with a fixed ACP conversation, under the session id the client asks for. */
const lines = (await Bun.file(new URL("./recorded-acp.jsonl", import.meta.url)).text()).trim().split("\n");
let session = "";
const say = (line: string): void => console.log(line.replaceAll("replay-session", session));
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  session = request.params?._meta?.forge?.sessionId ?? session;
  if (request.method === "initialize") say(lines[0]);
  if (request.method === "session/new") say(lines[1]);
  if (request.method === "session/prompt") lines.slice(2).forEach(say);
}
