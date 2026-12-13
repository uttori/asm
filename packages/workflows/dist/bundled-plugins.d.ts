import type { BundledPlugin } from "#plugin-loader-node";
/**
 * Saved projects use these exact module IDs, including when no packages are installed beside them.
 * Hosts may override a registration or add game plugins without initializing unrelated targets.
 */
export declare function createBundledPlugins(plugins?: Iterable<readonly [string, BundledPlugin]>): ReadonlyMap<string, BundledPlugin>;
//# sourceMappingURL=bundled-plugins.d.ts.map