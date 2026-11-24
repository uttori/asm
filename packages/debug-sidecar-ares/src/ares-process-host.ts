import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import net from "node:net";
import path from "node:path";

import {
  DEBUG_SIDECAR_SESSION_ENV,
  type DebugBackendConnectOptions,
} from "@uttori/asm-debug-adapter";

import { GdbRspClient, type GdbRspTransport } from "./gdb-rsp-client.js";
import { NodeTcpGdbRspTransport } from "./node-tcp-gdb-rsp-transport.js";

/** Only ares runtime manifest schema version accepted by `parseAresRuntimeManifest`. */
export const ARES_RUNTIME_MANIFEST_VERSION = 1 as const;

/** One separately distributed runtime resource resolved relative to the portable runtime root. */
export interface AresRuntimeResource {
  /** Normalized POSIX path relative to the runtime directory; never absolute and never contains `..`. */
  readonly path: string;
  /** Lowercase hex SHA-256 of the resource file contents. */
  readonly sha256: string;
}

/** Versioned identity required before a native ares process may be launched. */
export interface AresRuntimeManifest {
  /** Manifest schema version; must equal `ARES_RUNTIME_MANIFEST_VERSION`. */
  readonly schemaVersion: typeof ARES_RUNTIME_MANIFEST_VERSION;
  /** Emulator family discriminator; always `ares`. */
  readonly emulator: "ares";
  /** Omitted by legacy manifests, which launch the headless frontend. */
  readonly frontend?: "headless" | "desktop";
  /** Lowercase 40-digit upstream ares git revision the fork is based on. */
  readonly upstreamRevision: string;
  /** Lowercase 40-digit revision the headless frontend patch was applied to. */
  readonly headlessBaseRevision: string;
  /** Lowercase 40-digit revision of the built fork checkout. */
  readonly forkRevision: string;
  /** Lowercase hex SHA-256 of the headless frontend patch. */
  readonly headlessPatchSha256: string;
  /** Lowercase hex SHA-256 of the debugger protocol patch. */
  readonly patchSha256: string;
  /** Lowercase hex SHA-256 the executable must match before every launch. */
  readonly executableSha256: string;
  /** Lowercase hex SHA-256 of the entire ROM file, including any copier header. */
  readonly romSha256: string;
  /** Node platform the executable was built for; must equal the host platform. */
  readonly platform: NodeJS.Platform;
  /** Node architecture the executable was built for; must equal the host architecture. */
  readonly architecture: string;
  /** Non-empty build configuration label, such as a compiler profile. */
  readonly buildConfiguration: string;
  /** Additional files verified by hash before launch; paths are unique. */
  readonly resources: readonly AresRuntimeResource[];
}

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
  /**
   * Sends a signal to a running process. No-op after exit.
   * @param signal Graceful `SIGTERM` or forced `SIGKILL`.
   */
  kill(signal: "SIGTERM" | "SIGKILL"): void;
}

/** Platform operations injected for deterministic tests and future non-Node native hosts. */
export interface AresProcessRuntime {
  /** Host platform compared against the manifest before launch. */
  readonly platform: NodeJS.Platform;
  /** Host architecture compared against the manifest before launch. */
  readonly architecture: string;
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

/** Configuration for one restartable, manifest-verified ares process. */
export interface AresProcessHostOptions {
  /** Absolute path to the executable whose hash is pinned by the manifest. */
  readonly executable: string;
  /** Absolute ROM file path. The manifest hashes the entire file, including any copier header. */
  readonly rom: string;
  /** Absolute working directory containing the declared runtime resources. */
  readonly runtimeDirectory: string;
  /** Absolute persistent SRAM/state root, independent of runtime builds. Omitted preserves existing frontend defaults. */
  readonly saveDirectory?: string;
  /** Validated identity for this executable, ROM, platform, and native protocol. */
  readonly manifest: AresRuntimeManifest;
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
  /** Positive integer wait after SIGTERM in milliseconds, before SIGKILL. Defaults to 2,000. */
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

const sha256Pattern = /^[\dA-Fa-f]{64}$/;
const revisionPattern = /^[\dA-Fa-f]{40}$/;

/**
 * Validates a hex SHA-256 digest.
 * @param value Candidate digest.
 * @param name Field name used in the error message.
 * @returns Lowercased digest.
 */
const checkedSha256 = (value: string, name: string): string => {
  if (!sha256Pattern.test(value)) {
    throw new Error(`${name} must be a 64-digit SHA-256 value.`);
  }
  return value.toLowerCase();
};

/**
 * Validates a full 40-digit git revision.
 * @param value Candidate revision.
 * @param name Field name used in the error message.
 * @returns Lowercased revision.
 */
const checkedRevision = (value: string, name: string): string => {
  if (!revisionPattern.test(value)) {
    throw new Error(`${name} must be a 40-digit git revision.`);
  }
  return value.toLowerCase();
};

/**
 * Requires an absolute host path.
 * @param value Candidate path.
 * @param name Field name used in the error message.
 * @returns Normalized absolute path.
 */
const checkedAbsolutePath = (value: string, name: string): string => {
  if (!path.isAbsolute(value)) {
    throw new Error(`${name} must be an absolute path.`);
  }
  return path.normalize(value);
};

/**
 * Rejects manifest resource paths that are absolute, non-normalized, backslashed, or escape the runtime root.
 * @param value Manifest resource path.
 * @returns The unchanged path.
 */
const checkedResourcePath = (value: string): string => {
  if (
    value === "." ||
    value.includes("\\") ||
    path.posix.isAbsolute(value) ||
    path.posix.normalize(value) !== value ||
    value.split("/").includes("..")
  ) {
    throw new Error(`Ares resource path '${value}' must be normalized and relative.`);
  }
  return value;
};

/**
 * Normalizes a thrown value.
 * @param error Caught value.
 * @returns The value itself when it is an Error, otherwise an Error wrapping its string form.
 */
const errorValue = (error: unknown): Error =>
  error instanceof Error ? error : new Error(String(error));

/**
 * Races a promise against an unref'd timer. Rejections of `promise` are not observed.
 * @param promise Promise to wait for.
 * @param timeoutMs Deadline in milliseconds.
 * @returns The resolved value, or undefined when the deadline passes first.
 */
const waitWithTimeout = async <Value>(
  promise: Promise<Value>,
  timeoutMs: number,
): Promise<Value | undefined> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), timeoutMs);
    timer.unref();
    void promise.then((value) => {
      clearTimeout(timer);
      resolve(value);
      return;
    });
  });

/** Node `child_process` implementation with stdin ignored and stdout/stderr piped to the launch observer. */
class NodeAresProcessHandle implements AresProcessHandle {
  readonly #child: ReturnType<typeof spawn>;
  readonly #exit: Promise<AresProcessExit>;
  #exited = false;

  /**
   * Spawns the child immediately without a shell.
   * @param options Command, arguments, environment, and output sink.
   */
  constructor(options: AresProcessLaunch) {
    let spawnError: Error | undefined;
    this.#child = spawn(options.command, [...options.args], {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    this.#child.stdout?.on("data", (data: Buffer) => options.onOutput("stdout", data));
    this.#child.stderr?.on("data", (data: Buffer) => options.onOutput("stderr", data));
    this.#child.once("error", (error) => {
      spawnError = error;
    });
    this.#exit = new Promise((resolve) => {
      this.#child.once("close", (code, signal) => {
        this.#exited = true;
        resolve({ code, signal, ...(spawnError ? { error: spawnError } : {}) });
      });
    });
  }

  /** OS process id, or undefined when spawning failed. */
  get pid(): number | undefined {
    return this.#child.pid;
  }

  /** True after the child's `close` event. */
  get exited(): boolean {
    return this.#exited;
  }

  /**
   * Waits for the child's `close` event.
   * @returns Exit status, including any earlier spawn error.
   */
  waitForExit(): Promise<AresProcessExit> {
    return this.#exit;
  }

  /**
   * Signals the child unless it has already closed.
   * @param signal Graceful `SIGTERM` or forced `SIGKILL`.
   */
  kill(signal: "SIGTERM" | "SIGKILL"): void {
    if (!this.#exited) {
      this.#child.kill(signal);
    }
  }
}

/**
 * Streams a file through SHA-256.
 * @param file File path.
 * @returns Lowercase hex digest.
 */
const nodeSha256 = async (file: string): Promise<string> => {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(file)) {
    if (!Buffer.isBuffer(chunk)) {
      throw new Error(`Expected binary bytes while hashing ${file}.`);
    }
    digest.update(chunk);
  }
  return digest.digest("hex");
};

/**
 * Binds an ephemeral 127.0.0.1 port and closes it again. Another process may claim the port before ares binds it.
 * @returns Port number that was free at bind time.
 */
const reserveLoopbackPort = async (): Promise<number> => {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Unable to reserve an IPv4 loopback port for ares.");
  }
  await new Promise<void>((resolve, reject) =>
    server.close((error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    }),
  );
  return address.port;
};

/** Default Node platform operations. The RSP listener itself remains numeric-loopback-only. */
export const nodeAresProcessRuntime = Object.freeze<AresProcessRuntime>({
  platform: process.platform,
  architecture: process.arch,
  sha256: nodeSha256,
  reserveLoopbackPort,
  launch: (options) => new NodeAresProcessHandle(options),
  connect: (port, timeoutMs) =>
    NodeTcpGdbRspTransport.connect({
      host: "127.0.0.1",
      port,
      connectTimeoutMs: timeoutMs,
    }),
  delay: (milliseconds) =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, milliseconds);
      timer.unref();
    }),
});

/**
 * Tests for a non-null, non-array object.
 * @param value Untrusted value.
 * @returns True when `value` can be read as a string-keyed record.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Requires a manifest object or resource entry.
 * @param value Untrusted value.
 * @returns The value as a record.
 */
const manifestRecord = (value: unknown): Record<string, unknown> => {
  if (!isRecord(value)) {
    throw new Error("Ares runtime manifest must be an object.");
  }
  return value;
};

const NODE_PLATFORMS = [
  "aix",
  "android",
  "darwin",
  "freebsd",
  "haiku",
  "linux",
  "openbsd",
  "sunos",
  "win32",
  "cygwin",
  "netbsd",
] as const satisfies readonly NodeJS.Platform[];

/**
 * Narrows a manifest platform string to a known Node platform.
 * @param value Manifest platform.
 * @returns Matching Node platform.
 */
const manifestPlatform = (value: string): NodeJS.Platform => {
  const platform = NODE_PLATFORMS.find((candidate) => candidate === value);
  if (!platform) {
    throw new Error(`Ares manifest platform '${value}' is not a Node platform.`);
  }
  return platform;
};

/**
 * Requires a non-empty manifest string.
 * @param value Untrusted field value.
 * @param name Field name used in the error message.
 * @returns The string.
 */
const manifestString = (value: unknown, name: string): string => {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${name} must be a non-empty string.`);
  }
  return value;
};

/**
 * Parses and freezes an untrusted versioned ares runtime manifest.
 * @param value Parsed JSON-like value.
 * @returns Validated immutable runtime identity.
 */
export const parseAresRuntimeManifest = (value: unknown): AresRuntimeManifest => {
  const manifest = manifestRecord(value);
  if (manifest.schemaVersion !== ARES_RUNTIME_MANIFEST_VERSION) {
    throw new Error(`Unsupported ares runtime manifest version ${String(manifest.schemaVersion)}.`);
  }
  if (manifest.emulator !== "ares") {
    throw new Error("Runtime manifest is not for ares.");
  }
  if (
    manifest.frontend !== undefined &&
    manifest.frontend !== "headless" &&
    manifest.frontend !== "desktop"
  ) {
    throw new Error("Ares runtime frontend must be 'headless' or 'desktop'.");
  }
  const buildConfiguration = manifestString(
    manifest.buildConfiguration,
    "Ares build configuration",
  );
  if (!Array.isArray(manifest.resources)) {
    throw new Error("Ares runtime manifest resources must be an array.");
  }
  const resources = Object.freeze(
    manifest.resources.map((entry, index) => {
      const resource = manifestRecord(entry);
      const resourcePath = checkedResourcePath(
        manifestString(resource.path, `Ares resource ${index} path`),
      );
      return Object.freeze({
        path: resourcePath,
        sha256: checkedSha256(
          manifestString(resource.sha256, `Resource '${resourcePath}' SHA-256`),
          `Resource '${resourcePath}' SHA-256`,
        ),
      });
    }),
  );
  if (new Set(resources.map((resource) => resource.path)).size !== resources.length) {
    throw new Error("Ares runtime manifest contains duplicate resource paths.");
  }
  return Object.freeze({
    schemaVersion: ARES_RUNTIME_MANIFEST_VERSION,
    emulator: "ares",
    ...(manifest.frontend === undefined ? {} : { frontend: manifest.frontend }),
    upstreamRevision: checkedRevision(
      manifestString(manifest.upstreamRevision, "Ares upstream revision"),
      "Ares upstream revision",
    ),
    headlessBaseRevision: checkedRevision(
      manifestString(manifest.headlessBaseRevision, "Ares headless base revision"),
      "Ares headless base revision",
    ),
    forkRevision: checkedRevision(
      manifestString(manifest.forkRevision, "Ares fork revision"),
      "Ares fork revision",
    ),
    headlessPatchSha256: checkedSha256(
      manifestString(manifest.headlessPatchSha256, "Ares headless patch SHA-256"),
      "Ares headless patch SHA-256",
    ),
    patchSha256: checkedSha256(
      manifestString(manifest.patchSha256, "Ares patch SHA-256"),
      "Ares patch SHA-256",
    ),
    executableSha256: checkedSha256(
      manifestString(manifest.executableSha256, "Ares executable SHA-256"),
      "Ares executable SHA-256",
    ),
    romSha256: checkedSha256(manifestString(manifest.romSha256, "ROM SHA-256"), "ROM SHA-256"),
    platform: manifestPlatform(manifestString(manifest.platform, "Ares manifest platform")),
    architecture: manifestString(manifest.architecture, "Ares manifest architecture"),
    buildConfiguration,
    resources,
  });
};

/** Owns one verified ares process and creates private RSP clients for a neutral backend. */
export class AresProcessHost {
  readonly #executable: string;
  readonly #rom: string;
  readonly #runtimeDirectory: string;
  readonly #saveDirectory: string | undefined;
  readonly #manifest: AresRuntimeManifest;
  readonly #system: string;
  readonly #fastBoot: boolean;
  readonly #env: Readonly<Record<string, string | undefined>>;
  readonly #startupTimeoutMs: number;
  readonly #requestTimeoutMs: number;
  readonly #shutdownTimeoutMs: number;
  readonly #connectRetryMs: number;
  readonly #maxOutputBytes: number;
  readonly #onOutput: ((stream: "stdout" | "stderr", text: string) => void) | undefined;
  readonly #runtime: AresProcessRuntime;
  #process: AresProcessHandle | undefined;
  #port: number | undefined;
  #outputParts: Buffer[] = [];
  #outputBytes = 0;
  #lifecycleTail: Promise<void> = Promise.resolve();

  /**
   * Validates paths, manifest, and bounds without launching or hashing anything.
   * @param options Paths, manifest, bounds, and platform runtime.
   */
  constructor(options: AresProcessHostOptions) {
    this.#executable = checkedAbsolutePath(options.executable, "Ares executable");
    this.#rom = checkedAbsolutePath(options.rom, "Ares ROM");
    this.#runtimeDirectory = checkedAbsolutePath(
      options.runtimeDirectory,
      "Ares runtime directory",
    );
    this.#manifest = parseAresRuntimeManifest(options.manifest);
    this.#saveDirectory =
      options.saveDirectory === undefined
        ? undefined
        : checkedAbsolutePath(options.saveDirectory, "Ares save directory");
    const executableRelative = path.relative(this.#runtimeDirectory, this.#executable);
    if (
      executableRelative === "" ||
      executableRelative === ".." ||
      executableRelative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(executableRelative)
    ) {
      throw new Error("Ares executable must be contained within its portable runtime directory.");
    }
    this.#system = options.system ?? "Super Famicom";
    if (this.#system.length === 0) {
      throw new Error("Ares system name must be non-empty.");
    }
    this.#fastBoot = options.fastBoot ?? true;
    this.#env = options.env ?? {};
    this.#startupTimeoutMs = options.startupTimeoutMs ?? 10_000;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? 3_000;
    this.#shutdownTimeoutMs = options.shutdownTimeoutMs ?? 2_000;
    this.#connectRetryMs = options.connectRetryMs ?? 25;
    this.#maxOutputBytes = options.maxOutputBytes ?? 65_536;
    this.#onOutput = options.onOutput;
    this.#runtime = options.runtime ?? nodeAresProcessRuntime;
    for (const [name, value] of [
      ["Ares startup timeout", this.#startupTimeoutMs],
      ["Ares RSP request timeout", this.#requestTimeoutMs],
      ["Ares shutdown timeout", this.#shutdownTimeoutMs],
      ["Ares connect retry delay", this.#connectRetryMs],
      ["Ares output limit", this.#maxOutputBytes],
    ] as const) {
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new Error(`${name} must be a positive safe integer.`);
      }
    }
  }

  /**
   * Manifest parsed at construction.
   * @returns Normalized immutable launch identity.
   */
  get manifest(): AresRuntimeManifest {
    return this.#manifest;
  }

  /**
   * Process id of the owned emulator.
   * @returns PID of the current emulator process, or undefined when none is running.
   */
  get pid(): number | undefined {
    return this.#process?.pid;
  }

  /**
   * Stream-tagged output captured since the latest launch, truncated to `maxOutputBytes`.
   * @returns Bounded tail of emulator stdout and stderr, never protocol stdout.
   */
  get output(): string {
    return this.#compactOutput().toString("utf8");
  }

  /**
   * Starts a fresh verified emulator for reset connects or reconnects to the preserved process.
   * @param options Backend reset policy.
   * @returns Connected, not-yet-started private RSP client.
   */
  createClient(options: DebugBackendConnectOptions): Promise<GdbRspClient> {
    return this.#serializeLifecycle(async () => {
      let launched = false;
      if (options.reset ?? true) {
        await this.#terminateCurrent();
        await this.#launch();
        launched = true;
      } else if (!this.#process || this.#process.exited || this.#port === undefined) {
        throw new Error("Cannot reconnect to ares because no preserved process is running.");
      }
      try {
        return await this.#connect();
      } catch (error) {
        if (launched) {
          await this.#terminateCurrent();
        }
        throw error;
      }
    });
  }

  /**
   * Sends SIGTERM, then SIGKILL after `shutdownTimeoutMs`. Serialized with `createClient`.
   * @returns Bounded graceful/forced cleanup of the owned emulator process.
   */
  terminate(): Promise<void> {
    return this.#serializeLifecycle(() => this.#terminateCurrent());
  }

  async #launch(): Promise<void> {
    await this.#verifyIdentity();
    const desktop = this.#manifest.frontend === "desktop";
    // An explicit project pin survives settings/runtime replacement. Without one,
    // desktop settings still own the location so legacy SRAM/slots remain visible.
    if (this.#saveDirectory) {
      await mkdir(this.#saveDirectory, { recursive: true });
    } else if (!desktop) {
      await mkdir(path.join(this.#runtimeDirectory, "saves"), { recursive: true });
    }
    const port = await this.#runtime.reserveLoopbackPort();
    const args = [
      "--system",
      this.#system,
      "--settings-file",
      path.join(this.#runtimeDirectory, "settings.bml"),
      ...(desktop
        ? [
            `Developer/DebugServerPort=${port}`,
            "Developer/DebugServerEnabled=true",
            "Developer/DebugServerUseIPv4=true",
            "Boot/AwaitGDBClient=true",
            "Boot/Debugger=false",
            `Boot/Fast=${this.#fastBoot}`,
            // Switching focus to VS Code must not silently freeze capture or execution.
            "Input/Defocus=Allow",
            // Speculative/replayed frames would contaminate an executed-instruction trace.
            "General/RunAhead=false",
            "General/Rewind=false",
          ].flatMap((setting) => ["--setting", setting])
        : [
            ...(!this.#saveDirectory
              ? ["--setting", `Paths/Saves=${path.join(this.#runtimeDirectory, "saves")}`]
              : []),
            "--gdb-port",
            String(port),
            "--gdb-ipv4",
            "--wait-on-gdb",
            "--quiet",
            ...(this.#fastBoot ? ["--fast-boot"] : []),
          ]),
      // ares concatenates the system name onto this root instead of joining paths.
      // Include its separator explicitly to avoid siblings such as savesSuper Famicom.
      ...(this.#saveDirectory
        ? ["--setting", `Paths/Saves=${path.join(this.#saveDirectory, path.sep)}`]
        : []),
      this.#rom,
    ];
    this.#outputParts = [];
    this.#outputBytes = 0;
    const processHandle = this.#runtime.launch({
      command: this.#executable,
      args,
      cwd: this.#runtimeDirectory,
      env: { ...this.#env, [DEBUG_SIDECAR_SESSION_ENV]: undefined },
      onOutput: (stream, data) => this.#captureOutput(stream, data),
    });
    this.#process = processHandle;
    this.#port = port;
  }

  async #connect(): Promise<GdbRspClient> {
    const processHandle = this.#process;
    const port = this.#port;
    if (!processHandle || port === undefined) {
      throw new Error("Ares process is not running.");
    }
    const deadline = Date.now() + this.#startupTimeoutMs;
    let lastError = new Error("Ares RSP listener was not ready.");
    while (Date.now() < deadline) {
      if (processHandle.exited) {
        throw await this.#exitError(processHandle, "before RSP connected");
      }
      try {
        const remaining = Math.max(1, deadline - Date.now());
        const transport = await this.#runtime.connect(port, Math.min(remaining, 250));
        return new GdbRspClient({ transport, requestTimeoutMs: this.#requestTimeoutMs });
      } catch (error) {
        lastError = errorValue(error);
      }
      await this.#runtime.delay(Math.min(this.#connectRetryMs, Math.max(1, deadline - Date.now())));
    }
    if (processHandle.exited) {
      throw await this.#exitError(processHandle, "before RSP connected");
    }
    throw new Error(
      `Ares RSP listener on 127.0.0.1:${port} was not ready within ${this.#startupTimeoutMs} ms: ${lastError.message}`,
    );
  }

  async #verifyIdentity(): Promise<void> {
    if (this.#runtime.platform !== this.#manifest.platform) {
      throw new Error(
        `Ares manifest platform '${this.#manifest.platform}' does not match '${this.#runtime.platform}'.`,
      );
    }
    if (this.#runtime.architecture !== this.#manifest.architecture) {
      throw new Error(
        `Ares manifest architecture '${this.#manifest.architecture}' does not match '${this.#runtime.architecture}'.`,
      );
    }
    const runtimeInfo = await stat(this.#runtimeDirectory).catch(() => undefined);
    if (runtimeInfo && !runtimeInfo.isDirectory()) {
      throw new Error("Ares runtime path exists but is not a directory.");
    }
    await this.#verifyHash(this.#executable, this.#manifest.executableSha256, "executable");
    await this.#verifyHash(this.#rom, this.#manifest.romSha256, "ROM");
    for (const resource of this.#manifest.resources) {
      // path.join already normalizes manifest separators. Keep the path as one argument.
      await this.#verifyHash(
        path.join(this.#runtimeDirectory, resource.path),
        resource.sha256,
        `resource '${resource.path}'`,
      );
    }
  }

  async #verifyHash(file: string, expected: string, context: string): Promise<void> {
    let actual: string;
    try {
      actual = checkedSha256(await this.#runtime.sha256(file), `Observed ${context} SHA-256`);
    } catch (error) {
      throw new Error(
        `Unable to verify ares ${context} at '${file}': ${errorValue(error).message}`,
        { cause: error },
      );
    }
    if (actual !== expected) {
      throw new Error(
        `Ares ${context} SHA-256 mismatch: expected ${expected}, received ${actual}.`,
      );
    }
  }

  async #terminateCurrent(): Promise<void> {
    const processHandle = this.#process;
    this.#process = undefined;
    this.#port = undefined;
    if (!processHandle || processHandle.exited) {
      return;
    }
    processHandle.kill("SIGTERM");
    if (await waitWithTimeout(processHandle.waitForExit(), this.#shutdownTimeoutMs)) {
      return;
    }
    processHandle.kill("SIGKILL");
    await processHandle.waitForExit();
  }

  async #exitError(processHandle: AresProcessHandle, context: string): Promise<Error> {
    const exit = await processHandle.waitForExit();
    const status = exit.signal ? `signal ${exit.signal}` : `code ${String(exit.code)}`;
    const detail = this.output.trim();
    let suffix = ".";
    if (exit.error) {
      suffix = `: ${exit.error.message}`;
    } else if (detail) {
      suffix = `: ${detail}`;
    }
    return new Error(`Ares exited with ${status} ${context}${suffix}`);
  }

  #captureOutput(stream: "stdout" | "stderr", data: Uint8Array): void {
    const text = Buffer.from(data).toString("utf8");
    this.#onOutput?.(stream, text);
    const tagged = Buffer.from(`[ares ${stream}] ${text}`, "utf8");
    this.#outputParts.push(tagged);
    this.#outputBytes += tagged.length;
    if (this.#outputBytes > this.#maxOutputBytes * 2) {
      this.#compactOutput();
    }
  }

  /**
   * Collapses retained output fragments to the newest `maxOutputBytes` bytes.
   * @returns The bounded output tail; fragments are only joined when read or when retention doubles the limit.
   */
  #compactOutput(): Buffer {
    const combined = Buffer.concat(this.#outputParts, this.#outputBytes);
    const tail = combined.subarray(Math.max(0, combined.length - this.#maxOutputBytes));
    this.#outputParts = [tail];
    this.#outputBytes = tail.length;
    return tail;
  }

  #serializeLifecycle<Value>(action: () => Promise<Value>): Promise<Value> {
    const operation = this.#lifecycleTail.then(action);
    this.#lifecycleTail = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }
}
