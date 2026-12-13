import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { DEBUG_SIDECAR_SESSION_ENV } from "#debug-adapter";
import { GdbRspClient } from "./gdb-rsp-client.js";
import { aresExecutable, aresFrontend, aresSettingsDirectory, aresFileSha256, requestAresQuit, } from "./launch.js";
import { NodeTcpGdbRspTransport } from "./node-tcp-gdb-rsp-transport.js";
const sha256Pattern = /^[\dA-Fa-f]{64}$/;
/**
 * Validates a hex SHA-256 digest.
 * @param value Candidate digest.
 * @param name Field name used in the error message.
 * @returns Lowercased digest.
 */
const checkedSha256 = (value, name) => {
    if (!sha256Pattern.test(value)) {
        throw new Error(`${name} must be a 64-digit SHA-256 value.`);
    }
    return value.toLowerCase();
};
/**
 * Requires an absolute host path.
 * @param value Candidate path.
 * @param name Field name used in the error message.
 * @returns Normalized absolute path.
 */
const checkedAbsolutePath = (value, name) => {
    if (!path.isAbsolute(value)) {
        throw new Error(`${name} must be an absolute path.`);
    }
    return path.normalize(value);
};
/**
 * Normalizes a thrown value.
 * @param error Caught value.
 * @returns The value itself when it is an Error, otherwise an Error wrapping its string form.
 */
const errorValue = (error) => error instanceof Error ? error : new Error(String(error));
/**
 * Races a promise against an unref'd timer. Rejections of `promise` are not observed.
 * @param promise Promise to wait for.
 * @param timeoutMs Deadline in milliseconds.
 * @returns The resolved value, or undefined when the deadline passes first.
 */
const waitWithTimeout = async (promise, timeoutMs) => new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), timeoutMs);
    timer.unref();
    void promise.then((value) => {
        clearTimeout(timer);
        resolve(value);
        return;
    });
});
/** Node `child_process` implementation with stdin ignored and stdout/stderr piped to the launch observer. */
class NodeAresProcessHandle {
    #child;
    #exit;
    #exited = false;
    /**
     * Spawns the child immediately without a shell.
     * @param options Command, arguments, environment, and output sink.
     */
    constructor(options) {
        let spawnError;
        this.#child = spawn(options.command, [...options.args], {
            cwd: options.cwd,
            env: { ...process.env, ...options.env },
            shell: false,
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
        });
        this.#child.stdout?.on("data", (data) => options.onOutput("stdout", data));
        this.#child.stderr?.on("data", (data) => options.onOutput("stderr", data));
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
    get pid() {
        return this.#child.pid;
    }
    /** True after the child's `close` event. */
    get exited() {
        return this.#exited;
    }
    /**
     * Waits for the child's `close` event.
     * @returns Exit status, including any earlier spawn error.
     */
    waitForExit() {
        return this.#exit;
    }
    /** @inheritdoc */
    requestQuit(frontend) {
        if (!this.#exited) {
            requestAresQuit(this.#child, frontend);
        }
    }
    /** @inheritdoc */
    forceKill() {
        if (!this.#exited) {
            this.#child.kill("SIGKILL");
        }
    }
}
/**
 * Binds an ephemeral 127.0.0.1 port and closes it again. Another process may claim the port before ares binds it.
 * @returns Port number that was free at bind time.
 */
const reserveLoopbackPort = async () => {
    const server = net.createServer();
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") {
        server.close();
        throw new Error("Unable to reserve an IPv4 loopback port for ares.");
    }
    await new Promise((resolve, reject) => server.close((error) => {
        if (error) {
            reject(error);
        }
        else {
            resolve();
        }
    }));
    return address.port;
};
/** Default Node platform operations. The RSP listener itself remains numeric-loopback-only. */
export const nodeAresProcessRuntime = Object.freeze({
    sha256: aresFileSha256,
    reserveLoopbackPort,
    launch: (options) => new NodeAresProcessHandle(options),
    connect: (port, timeoutMs) => NodeTcpGdbRspTransport.connect({
        host: "127.0.0.1",
        port,
        connectTimeoutMs: timeoutMs,
    }),
    delay: (milliseconds) => new Promise((resolve) => {
        const timer = setTimeout(resolve, milliseconds);
        timer.unref();
    }),
});
/** Owns one ares process and its private RSP clients. */
export class AresProcessHost {
    #executable;
    #rom;
    #settingsDirectory;
    #saveDirectory;
    #frontend;
    /** Digest of the entire cartridge file, including any copier header. */
    romSha256;
    #system;
    #fastBoot;
    #env;
    #startupTimeoutMs;
    #requestTimeoutMs;
    #shutdownTimeoutMs;
    #connectRetryMs;
    #maxOutputBytes;
    #onOutput;
    #runtime;
    #process;
    #port;
    #outputParts = [];
    #outputBytes = 0;
    #lifecycleTail = Promise.resolve();
    /** Validate paths and bounds before taking ownership of a child process. */
    constructor(options) {
        this.#executable = aresExecutable(checkedAbsolutePath(options.executable, "Ares executable"));
        this.#frontend = aresFrontend(this.#executable, options.frontend);
        this.#rom = checkedAbsolutePath(options.rom, "Ares ROM");
        this.romSha256 = checkedSha256(options.romSha256, "ROM SHA-256");
        this.#settingsDirectory = checkedAbsolutePath(options.settingsDirectory ?? aresSettingsDirectory(), "Ares settings directory");
        this.#saveDirectory =
            options.saveDirectory === undefined
                ? undefined
                : checkedAbsolutePath(options.saveDirectory, "Ares save directory");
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
        ]) {
            if (!Number.isSafeInteger(value) || value <= 0) {
                throw new Error(`${name} must be a positive safe integer.`);
            }
        }
    }
    /**
     * Process id of the owned emulator.
     * @returns PID of the current emulator process, or undefined when none is running.
     */
    get pid() {
        return this.#process?.pid;
    }
    /**
     * Stream-tagged output captured since the latest launch, truncated to `maxOutputBytes`.
     * @returns Bounded tail of emulator stdout and stderr, never protocol stdout.
     */
    get output() {
        return this.#compactOutput().toString("utf8");
    }
    /**
     * Starts a fresh emulator for reset connects or reconnects to the preserved process.
     * @param options Backend reset policy.
     * @returns Connected, not-yet-started private RSP client.
     */
    createClient(options) {
        return this.#serializeLifecycle(async () => {
            let launched = false;
            if (options.reset ?? true) {
                await this.#terminateCurrent();
                await this.#launch();
                launched = true;
            }
            else if (!this.#process || this.#process.exited || this.#port === undefined) {
                throw new Error("Cannot reconnect to ares because no preserved process is running.");
            }
            try {
                return await this.#connect();
            }
            catch (error) {
                if (launched) {
                    await this.#terminateCurrent();
                }
                throw error;
            }
        });
    }
    /**
     * Requests a normal exit, then sends SIGKILL after `shutdownTimeoutMs`. Serialized with `createClient`.
     * @returns Bounded graceful/forced cleanup of the owned emulator process.
     */
    terminate() {
        return this.#serializeLifecycle(() => this.#terminateCurrent());
    }
    async #launch() {
        // A reset can launch after a rebuild. Never debug a ROM that no longer matches its map.
        await this.#verifyHash(this.#rom, this.romSha256, "ROM");
        await mkdir(this.#settingsDirectory, { recursive: true });
        const desktop = this.#frontend === "desktop";
        // An explicit project pin survives settings/runtime replacement. Without one,
        // desktop settings still own the location so legacy SRAM/slots remain visible.
        if (this.#saveDirectory) {
            await mkdir(this.#saveDirectory, { recursive: true });
        }
        else if (!desktop) {
            await mkdir(path.join(this.#settingsDirectory, "saves"), { recursive: true });
        }
        const port = await this.#runtime.reserveLoopbackPort();
        const args = [
            "--system",
            this.#system,
            "--settings-file",
            path.join(this.#settingsDirectory, "settings.bml"),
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
                        ? ["--setting", `Paths/Saves=${path.join(this.#settingsDirectory, "saves")}`]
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
            cwd: this.#settingsDirectory,
            env: { ...this.#env, [DEBUG_SIDECAR_SESSION_ENV]: undefined },
            onOutput: (stream, data) => this.#captureOutput(stream, data),
        });
        this.#process = processHandle;
        this.#port = port;
    }
    async #connect() {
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
            }
            catch (error) {
                lastError = errorValue(error);
            }
            await this.#runtime.delay(Math.min(this.#connectRetryMs, Math.max(1, deadline - Date.now())));
        }
        if (processHandle.exited) {
            throw await this.#exitError(processHandle, "before RSP connected");
        }
        throw new Error(`Ares RSP listener on 127.0.0.1:${port} was not ready within ${this.#startupTimeoutMs} ms: ${lastError.message}`);
    }
    async #verifyHash(file, expected, context) {
        let actual;
        try {
            actual = checkedSha256(await this.#runtime.sha256(file), `Observed ${context} SHA-256`);
        }
        catch (error) {
            throw new Error(`Unable to verify ares ${context} at '${file}': ${errorValue(error).message}`, { cause: error });
        }
        if (actual !== expected) {
            throw new Error(`Ares ${context} SHA-256 mismatch: expected ${expected}, received ${actual}.`);
        }
    }
    async #terminateCurrent() {
        const processHandle = this.#process;
        this.#process = undefined;
        this.#port = undefined;
        if (!processHandle || processHandle.exited) {
            return;
        }
        processHandle.requestQuit(this.#frontend);
        if (await waitWithTimeout(processHandle.waitForExit(), this.#shutdownTimeoutMs)) {
            return;
        }
        processHandle.forceKill();
        await processHandle.waitForExit();
    }
    async #exitError(processHandle, context) {
        const exit = await processHandle.waitForExit();
        const status = exit.signal ? `signal ${exit.signal}` : `code ${String(exit.code)}`;
        const detail = this.output.trim();
        let suffix = ".";
        if (exit.error) {
            suffix = `: ${exit.error.message}`;
        }
        else if (detail) {
            suffix = `: ${detail}`;
        }
        return new Error(`Ares exited with ${status} ${context}${suffix}`);
    }
    #captureOutput(stream, data) {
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
    #compactOutput() {
        const combined = Buffer.concat(this.#outputParts, this.#outputBytes);
        const tail = combined.subarray(Math.max(0, combined.length - this.#maxOutputBytes));
        this.#outputParts = [tail];
        this.#outputBytes = tail.length;
        return tail;
    }
    #serializeLifecycle(action) {
        const operation = this.#lifecycleTail.then(action);
        this.#lifecycleTail = operation.then(() => undefined, () => undefined);
        return operation;
    }
}
//# sourceMappingURL=ares-process-host.js.map