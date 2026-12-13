import { type AresFrontend } from "./launch.js";
/** Path-resolved launch inputs for the ares production sidecar executable. */
export interface AresSidecarArguments {
    /** Selects the native flags used to start the debugger. */
    readonly frontend: AresFrontend;
    /** Absolute path to the separately installed ares executable. */
    readonly executable: string;
    /** Absolute path to the selected cartridge. */
    readonly rom: string;
    /** Expected file hash from the build. Defaults to the current cartridge bytes. */
    readonly romSha256?: string;
    /** SHA-256 of the headerless SNES payload when the original includes a copier header. */
    readonly romContentSha256?: string;
    /** Optional writable settings folder independent of the executable. */
    readonly settingsDirectory?: string;
    /** Optional persistent SRAM/state root, resolved independently of the runtime. */
    readonly saveDirectory?: string;
    /** Ares system name passed through to the frontend, when overridden. */
    readonly system?: string;
    /** Whether ares fast-boot is enabled for this launch. */
    readonly fastBoot: boolean;
}
/**
 * Strict shell-independent parser for the production sidecar executable.
 * @param arguments_ Sidecar command-line arguments.
 * @returns Validated and path-resolved launch inputs.
 */
export declare const parseAresSidecarArguments: (arguments_: readonly string[]) => AresSidecarArguments;
/**
 * Runs one authenticated stdio sidecar until shutdown, EOF, signal, or protocol failure.
 * @param arguments_ Sidecar command-line arguments.
 * @param environment Environment containing the one-session token.
 * @returns Completion once stdio handlers and backend ownership are installed.
 */
export declare const runAresSidecar: (arguments_: readonly string[], environment?: NodeJS.ProcessEnv) => Promise<void>;
//# sourceMappingURL=sidecar.d.ts.map