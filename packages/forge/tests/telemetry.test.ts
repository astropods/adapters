import { afterEach, describe, expect, test } from "bun:test";
import { FakeCollector } from "./fixtures/fake-collector.js";
import { decodeOtlpRequest } from "./fixtures/span-decoder.js";
import { runScenario } from "./fixtures/child-runner.js";

let collector: FakeCollector | undefined;
afterEach(() => { collector?.stop(); collector = undefined; });
describe("OTel wire", () => {
  test("exports AGENT, LLM and TOOL spans", { timeout: 20_000 }, async () => {
    collector = new FakeCollector();
    const endpoint = collector.start().url;
    const run = await runScenario("telemetry.ts", { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint, ASTRO_AGENT_NAME: "forge-test", ASTRO_AGENT_BUILD: "test-build" });
    expect(run.exitCode, run.stderr).toBe(0);
    const spans = collector.requests.flatMap((request) => decodeOtlpRequest(request.body));
    const kinds = spans.map((span) => span.attributes["openinference.span.kind"]);
    expect(kinds).toContain("AGENT");
    expect(kinds).toContain("LLM");
    expect(kinds).toContain("TOOL");
    const agent = spans.find((span) => span.name === "ForgeAgent.query")!;
    expect(agent.resourceAttributes["service.name"]).toBe("forge-test");
    expect(agent.resourceAttributes["service.version"]).toBe("test-build");
    expect(agent.attributes).toMatchObject({ "input.value": "hello", "output.value": "done", "llm.token_count.prompt": 20, "llm.token_count.completion": 4 });
    // The span is in the caller's trace from the moment it starts reading, and every other span is under it.
    expect(run.result.traceAtStart).toBe(run.result.caller.traceId);
    expect(agent).toMatchObject({ traceId: run.result.caller.traceId, parentSpanId: run.result.caller.spanId });
    const inside = spans.filter((span) => span.attributes["openinference.span.kind"] === "LLM" || span.attributes["openinference.span.kind"] === "TOOL");
    expect(inside.map((span) => span.name).sort()).toEqual(["ForgeLLM", "ForgeLLM", "ForgeTool.Bash"]);
    for (const span of inside) expect(span).toMatchObject({ traceId: agent.traceId, parentSpanId: agent.spanId });
  });
});
