import type { ForgeProviderDefinition, Options } from "./types/options.js";

export function providerConfig(options: Options): Record<string, unknown> {
  const forge = options.forge;
  if (!forge?.provider || typeof forge.provider === "string") return {};
  const id = forge.providerId ?? "custom";
  const provider = normalizeProvider(forge.provider, options.model);
  return { providers: { [id]: provider }, provider: id };
}

function normalizeProvider(
  input: ForgeProviderDefinition,
  selectedModel?: string,
): Record<string, unknown> {
  const { baseUrl, apiKey, apiKeyEnv, model, models, wire, kind, ...rest } = input;
  const baseURL = input.endpoint ?? baseUrl;
  const credentials = apiKeyEnv
    ? { apiKeyEnv }
    : apiKey
      ? { apiKey }
      : {};
  const modelNames = models ?? (model ? [model] : selectedModel ? [selectedModel] : undefined);
  return {
    kind: kind ?? (wire === "anthropic-messages" ? (() => { throw new Error("forge supports only OpenAI-compatible providers"); })() : "openai"),
    ...rest,
    ...(baseURL ? { baseURL } : {}),
    ...credentials,
    ...(modelNames ? { models: modelNames } : {}),
  };
}
