import { type ChildProcess } from "node:child_process";
/** Desktop and headless ares accept different startup flags. */
export type AresFrontend = "desktop" | "headless";
/** The macOS picker can return either the bundle or the executable inside it. */
export declare function aresExecutable(selected: string): string;
/** Explicit selection supports renamed builds. Ordinary ares executables default to desktop. */
export declare function aresFrontend(executable: string, override?: string): AresFrontend;
/** Keep writable settings outside the installation, including read-only .app bundles. */
export declare function aresSettingsDirectory(): string;
/**
 * Request shutdown of this child only. The owner waits for the actual exit before
 * another emulator can load the same settings. A rejected quit must not kill another instance.
 */
export declare function requestAresQuit(child: ChildProcess, frontend: AresFrontend): void;
/**
 * Streams a file through SHA-256.
 * @param file File path.
 * @returns Lowercase hex digest.
 */
export declare const aresFileSha256: (file: string) => Promise<string>;
//# sourceMappingURL=launch.d.ts.map