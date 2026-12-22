import { query } from "../../src/index.js";
import { getOrCreateAstroTracerProvider } from "@astropods/adapter-core";
import { fakeForge } from "../helpers.js";
process.env.FAKE_FORGE_SCENARIO = "tool";
const messages = [];
for await (const message of query({ prompt: "hello", options: { cwd: "/tmp", pathToForgeExecutable: fakeForge, persistSession: false } })) messages.push(message);
await getOrCreateAstroTracerProvider()?.forceFlush();
await getOrCreateAstroTracerProvider()?.shutdown();
console.log(JSON.stringify({ messages: messages.length, result: messages.at(-1)?.type }));
