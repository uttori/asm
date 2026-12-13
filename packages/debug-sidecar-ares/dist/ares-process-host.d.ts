import { type DebugBackendConnectOptions } from "#debug-adapter";
import { GdbRspClient, type GdbRspTransport } from "./gdb-rsp-client.js";
import { type AresFrontend } from "./launch.js";
/** Spawn parameters kept independent from Node so lifecycle policy can be tested deterministically. */
export interface AresProcessLaunch {
    /** Absolute executable path, spawned without a shell. */
    readonly command: string;
    /** Argument vector passed verbatim to the executable. */
    readonly args: readonly string[];
    /** Absolute working directory for the child. */
    readonly cwd: string;
    /** Overrides merged over the inherited environment; `undefined` removes an inherited value. */
    readonly env: Readonly<Record<string, string | undefined>>;
    /** Receives raw child stdout/stderr chunks as they arrive. */
    readonly onOutput: (stream: "stdout" | "stderr", data: Uint8Array) => void;
}
/** Terminal status of one sidecar-owned ares process. */
export interface AresProcessExit {
    /** Exit code, or null when the process ended by signal or failed to spawn. */
    readonly code: number | null;
    /** Terminating signal, or null for a normal exit. */
    readonly signal: NodeJS.Signals | null;
    /** Spawn or process error observed before close, when any. */
    readonly error?: Error;
}
/** Minimal native process surface used by the portable host policy. */
export interface AresProcessHandle {
    /** OS process id, or undefined when spawning failed. */
    readonly pid: number | undefined;
    /** True once the process has closed; never returns to false. */
    readonly exited: boolean;
    /**
     * Waits for process close.
     * @returns The same settled exit status on every call.
     */
    waitForExit(): Promise<AresProcessExit>;
    /** Give a desktop application the opportunity to flush pending settings. */
    requestQuit(frontend: AresFrontend): void;
    /** Stop an unresponsive child once its graceful exit deadline has expired. */
    forceKill(): void;
}
/** Platform operations injected for deterministic tests and future non-Node native hosts. */
export interface AresProcessRuntime {
    /**
     * Hashes a file's full contents.
     * @param file Absolute file path.
     * @returns Hex SHA-256 digest.
     */
    sha256(file: string): Promise<string>;
    /**
     * Picks a currently free IPv4 loopback TCP port. The port is released before return, so it is advisory.
     * @returns Port number on 127.0.0.1.
     */
    reserveLoopbackPort(): Promise<number>;
    /**
     * Spawns the emulator process.
     * @param options Command, arguments, environment, and output sink.
     * @returns Handle owning the spawned process.
     */
    launch(options: AresProcessLaunch): AresProcessHandle;
    /**
     * Opens one RSP connection attempt to the loopback listener.
     * @param port Loopback port the emulator was told to listen on.
     * @param timeoutMs Positive connection deadline in milliseconds.
     * @returns Connected transport; rejects when the listener is not ready.
     */
    connect(port: number, timeoutMs: number): Promise<GdbRspTransport>;
    /**
     * Waits without keeping the event loop alive.
     * @param milliseconds Delay in milliseconds.
     */
    delay(milliseconds: number): Promise<void>;
}
/** Options for a restartable ares process paired with the current debug build. */
export interface AresProcessHostOptions {
    /** Absolute path to a native executable or its macOS app bundle. */
    readonly executable: string;
    /** Override filename detection for a renamed desktop or headless build. */
    readonly frontend?: AresFrontend;
    /** Absolute path to the cartridge file, including any copier header. */
    readonly rom: string;
    /** Full-file hash of the selected build, rechecked on every process launch. */
    readonly romSha256: string;
    /** Writable settings location. Defaults to ~/.uttori-asm/ares. */
    readonly settingsDirectory?: string;
    /** Absolute persistent SRAM/state root, independent of runtime builds. Omitted preserves existing frontend defaults. */
    readonly saveDirectory?: string;
    /** Emulator system name. Defaults to Super Famicom. */
    readonly system?: string;
    /** Skip the emulator boot sequence when supported. Defaults to true. */
    readonly fastBoot?: boolean;
    /** Child environment overrides. Inherited values are used unless overridden. */
    readonly env?: Readonly<Record<string, string | undefined>>;
    /** Positive integer startup deadline in milliseconds. Defaults to 10,000. */
    readonly startupTimeoutMs?: number;
    /** Positive integer native request deadline in milliseconds. Defaults to 3,000. */
    readonly requestTimeoutMs?: number;
    /** Positive integer wait for a normal exit in milliseconds, before SIGKILL. Defaults to 2,000. */
    readonly shutdownTimeoutMs?: number;
    /** Positive integer delay between startup connection attempts in milliseconds. Defaults to 25. */
    readonly connectRetryMs?: number;
    /** Positive integer retained stdout/stderr tail size in bytes. Defaults to 65,536. */
    readonly maxOutputBytes?: number;
    /** Synchronous output observer. Must not throw. */
    readonly onOutput?: (stream: "stdout" | "stderr", text: string) => void;
    /** Platform operations. Defaults to `nodeAresProcessRuntime`. */
    readonly runtime?: AresProcessRuntime;
}
/** Default Node platform operations. The RSP listener itself remains numeric-loopback-only. */
export declare const nodeAresProcessRuntime: Readonly<AresProcessRuntime>;
/** Owns one ares process and its private RSP clients. */
export declare class AresProcessHost {
    #private;
    /** Digest of the entire cartridge file, including any copier header. */
    readonly romSha256: string;
    /** Validate paths and bounds before taking ownership of a child process. */
    constructor(options: AresProcessHostOptions);
    /**
     * Process id of the owned emulator.
     * @returns PID of the current emulator process, or undefined when none is running.
     */
    get pid(): number | undefined;
    /**
     * Stream-tagged output captured since the latest launch, truncated to `maxOutputBytes`.
     * @returns Bounded tail of emulator stdout and stderr, never protocol stdout.
     */
    get output(): string;
    /**
     * Starts a fresh emulator for reset connects or reconnects to the preserved process.
     * @param options Backend reset policy.
     * @returns Connected, not-yet-started private RSP client.
     */
    createClient(options: DebugBackendConnectOptions): Promise<GdbRspClient>;
    /**
     * Requests a normal exit, then sends SIGKILL after `shutdownTimeoutMs`. Serialized with `createClient`.
     * @returns Bounded graceful/forced cleanup of the owned emulator process.
     */
    terminate(): Promise<void>;
}
//# sourceMappingURL=ares-process-host.d.ts.map