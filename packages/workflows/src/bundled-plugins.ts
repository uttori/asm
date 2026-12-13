import type { BundledPlugin } from "#plugin-loader-node";

/**
 * Saved projects use these exact module IDs, including when no packages are installed beside them.
 * Hosts may override a registration or add game plugins without initializing unrelated targets.
 */
export function createBundledPlugins(
  plugins: Iterable<readonly [string, BundledPlugin]> = [],
): ReadonlyMap<string, BundledPlugin> {
  return new Map<string, BundledPlugin>([
    ["snes", async () => (await import("#plugin-snes")).default],
    ["65xx", async () => (await import("#plugin-65xx")).default],
    ...plugins,
  ]);
}
