import type { CliArguments } from "./index.js";
/**
 * Dispatch a validated invocation. Unexpected failures are reported by runCli's outer boundary.
 * @param parsed Parsed options with a required input already checked.
 * @param cwd Invocation working directory, captured before asynchronous work.
 * @returns Command status after its owned resources are released.
 */
export declare const runAnalysisCommand: (parsed: CliArguments, cwd: string) => Promise<number>;
//# sourceMappingURL=analysis.d.ts.map