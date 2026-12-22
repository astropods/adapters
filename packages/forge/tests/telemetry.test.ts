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
    expect(run.result.agentAtInit).toMatchObject({ recording: true });
    expect(run.result.agentAtInit.traceId).toMatch(/^[0-9a-f]{32}$/);
    const spans = collector.requests.flatMap((request) => decodeOtlpRequest(request.body));
    const kinds = spans.map((span) => span.attributes["openinference.span.kind"]);
    expect(kinds).toContain("AGENT");
    expect(kinds).toContain("LLM");
    expect(kinds).toContain("TOOL");
    const agent = spans.find((span) => span.name === "ForgeAgent.query")!;
    expect(agent.resourceAttributes["service.name"]).toBe("forge-test");
    expect(agent.resourceAttributes["service.version"]).toBe("test-build");
    expect(agent.attributes["llm.token_count.prompt"]).toBe(10);
    expect(agent.attributes["llm.token_count.completion"]).toBe(2);
    const tool = spans.find((span) => span.attributes["openinference.span.kind"] === "TOOL")!;
    expect(tool.attributes["tool.name"]).toBe("Bash");
  });
});
