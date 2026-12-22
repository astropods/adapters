import { query } from "../../src/index.js";
import { getOrCreateAstroTracerProvider } from "@astropods/adapter-core";
import { fakeForge } from "../helpers.js";
process.env.FAKE_FORGE_SCENARIO = "tool";
const messages = [];
const q = query({ prompt: "hello", options: { cwd: "/tmp", pathToForgeExecutable: fakeForge, persistSession: false } });
let agentAtInit: { recording: boolean; traceId: string; input: unknown } | undefined;
for await (const message of q) {
  if (message.type === "system" && message.subtype === "init") {
    const span = (q as any).telemetry.agent;
    agentAtInit = { recording: span?.isRecording(), traceId: span?.spanContext().traceId, input: span?.attributes?.["input.value"] };
  }
  messages.push(message);
}
await getOrCreateAstroTracerProvider()?.forceFlush();
await getOrCreateAstroTracerProvider()?.shutdown();
console.log(JSON.stringify({ messages: messages.length, result: messages.at(-1)?.type, agentAtInit }));
