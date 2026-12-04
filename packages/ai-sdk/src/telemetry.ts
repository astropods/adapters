import { OpenTelemetry } from "@ai-sdk/otel";
import { getOrCreateAstroTracerProvider } from "@astropods/adapter-core";
import type { Tracer } from "@opentelemetry/api";
import type { Telemetry, TelemetryOptions } from "ai";

// AI SDK 6 reads `tracer`; AI SDK 7 ignores it and sends spans only to `integrations`.
export function astroTelemetry(): TelemetryOptions & { tracer?: Tracer } {
  const provider = getOrCreateAstroTracerProvider({ register: false });
  if (!provider) return { isEnabled: false };
  const tracer = provider.getTracer("ai.sdk");
  // @ai-sdk/otel is built against ai@7.0.x; cast bridges the minor type divergence in
  // @ai-sdk/provider-utils (5.0.86→5.0.88) that makes Schema<T> structurally incompatible.
  const integration = new OpenTelemetry({ tracer }) as unknown as Telemetry;
  return { isEnabled: true, tracer, integrations: [integration] };
}
