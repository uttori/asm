/**
 * Replace the input file's extension, keeping its directory and stem.
 * @param inputFile Source path whose directory and stem are reused.
 * @param extension Replacement extension, including the leading dot.
 * @returns Path in the same directory as the input.
 */
export declare const defaultOutputPath: (inputFile: string, extension: string) => string;
/**
 * Format a caught assemble/plugin failure for stderr.
 * PluginError includes plugin, module, and target identity when present.
 */
export declare const formatFailure: (error: unknown) => string;
//# sourceMappingURL=command.d.ts.map