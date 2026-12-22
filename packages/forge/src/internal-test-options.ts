import type { Options } from "./types/options.js";

/** @internal Not exported from the package. Used only by live tests with a local model stub. */
export type ForgeTestProviderOptions = {
  providerId?: string;
  provider?: {
    kind?: "openai";
    baseUrl?: string;
    baseURL?: string;
    apiKeyEnv?: string;
    apiKey?: string;
    models?: Array<string | Record<string, unknown>>;
    [key: string]: unknown;
  };
};
export type InternalTestOptions = Options & { __forgeTestProvider?: ForgeTestProviderOptions };
export function testProvider(options: Options): ForgeTestProviderOptions | undefined {
  if (process.env.FORGE_ADAPTER_TEST_PROVIDER !== "1") return undefined;
  return (options as InternalTestOptions).__forgeTestProvider;
}
