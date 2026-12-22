import { context, trace } from "@opentelemetry/api";
import { getOrCreateAstroTracerProvider } from "@astropods/adapter-core";
import { query } from "../../src/index.js";
import { world } from "../helpers.js";

const w = await world({ turns: [[{ text: "running it", calls: [{ id: "c1", name: "Bash", input: { command: "printf forged" } }] }, { text: "done" }]] });
const caller = getOrCreateAstroTracerProvider()!.getTracer("caller").startSpan("caller");
const q = query({ prompt: "hello", options: w.options({ allowedTools: ["Bash"] }) });
const iterator = context.with(trace.setSpan(context.active(), caller), () => q[Symbol.asyncIterator]());
const atStart = (q as any).telemetry.agent?.spanContext();
let messages = 0;
for (let next = await iterator.next(); !next.done; next = await iterator.next()) messages++;
caller.end();
await getOrCreateAstroTracerProvider()?.forceFlush();
await getOrCreateAstroTracerProvider()?.shutdown();
await w.cleanup();
console.log(JSON.stringify({ messages, traceAtStart: atStart?.traceId, caller: caller.spanContext() }));
