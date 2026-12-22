import { testProvider } from "./internal-test-options.js";
import type { Options } from "./types/options.js";

/** @internal Test-only provider for the local live stub. Production always uses forge's router. */
export function providerConfig(options: Options): Record<string, unknown> {
  const test = testProvider(options);
  if (!test?.provider) return {};
  const id = test.providerId ?? "adapter-test";
  const { baseUrl, baseURL, ...provider } = test.provider;
  return {
    providers: { [id]: { ...provider, ...(baseURL ?? baseUrl ? { baseURL: baseURL ?? baseUrl } : {}) } },
    provider: id,
  };
}

/** @internal Test-only; returned model never becomes an SDK model selection. */
export function testProviderModel(options: Options): string | undefined {
  const model = testProvider(options)?.provider?.models?.[0];
  return typeof model === "string" ? model : typeof model?.id === "string" ? model.id : undefined;
}
