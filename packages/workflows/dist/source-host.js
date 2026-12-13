import path from "node:path";
import { loadProjectEnvironment, fingerprintNodeToolchain, } from "#plugin-loader-node";
import { createBundledPlugins } from "./bundled-plugins.js";
/** Compose bundled plugins at the executable boundary. Registrations override built-ins by module ID. */
export function createSourceWorkflowHost(plugins = [], targets) {
    const bundledPlugins = createBundledPlugins(plugins);
    return {
        targets,
        fingerprint: sourceToolchain,
        loadEnvironment: (configFile) => loadProjectEnvironment({ cwd: path.dirname(configFile), configFile, bundledPlugins }),
    };
}
/** Default host wiring bundled SNES and 65xx plugins for CLI and editor workers. */
export const defaultSourceHost = createSourceWorkflowHost();
/**
 * Fingerprint the active Node toolchain and plugin modules for reproducible source builds.
 * @param plugins Resolved plugin module paths participating in the operation.
 * @returns SHA-256 toolchain identity.
 */
export function sourceToolchain(plugins) {
    if (typeof UTTORI_SOURCE_BUNDLED !== "undefined" && UTTORI_SOURCE_BUNDLED) {
        return fingerprintNodeToolchain(plugins, [import.meta.url]);
    }
    return fingerprintNodeToolchain([import.meta.url, ...plugins]);
}
//# sourceMappingURL=source-host.js.map