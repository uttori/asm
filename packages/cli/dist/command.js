import path from "node:path";
import { PluginError } from "#core/plugin";
/**
 * Replace the input file's extension, keeping its directory and stem.
 * @param inputFile Source path whose directory and stem are reused.
 * @param extension Replacement extension, including the leading dot.
 * @returns Path in the same directory as the input.
 */
export const defaultOutputPath = (inputFile, extension) => {
    const parsed = path.parse(inputFile);
    return path.join(parsed.dir, `${parsed.name}${extension}`);
};
/** Keep diagnostics printable even for circular values thrown by third-party plugins. */
function stringifyCaught(value) {
    try {
        return JSON.stringify(value);
    }
    catch {
        return undefined;
    }
}
/**
 * Format a caught assemble/plugin failure for stderr.
 * PluginError includes plugin, module, and target identity when present.
 */
export const formatFailure = (error) => {
    if (error instanceof PluginError) {
        const context = [
            error.pluginId ? `plugin=${error.pluginId}` : undefined,
            error.pluginModule ? `module=${error.pluginModule}` : undefined,
            error.targetId ? `target=${error.targetId}` : undefined,
        ].filter(Boolean);
        return `${error.code}: ${error.message}${context.length > 0 ? ` (${context.join(", ")})` : ""}`;
    }
    return error instanceof Error ? error.message : (stringifyCaught(error) ?? "Unknown error");
};
//# sourceMappingURL=command.js.map