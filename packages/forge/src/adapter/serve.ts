import { serve as serveCore } from "@astropods/adapter-core";
import { ForgeAdapter, type ForgeAdapterConfiguration } from "./forge-adapter.js";

export type ForgeServeOptions = ForgeAdapterConfiguration & { serverAddress?: string };
export function serve(config: ForgeServeOptions): ForgeAdapter {
  const adapter = new ForgeAdapter(config);
  serveCore(adapter, { serverAddress: config.serverAddress });
  return adapter;
}
