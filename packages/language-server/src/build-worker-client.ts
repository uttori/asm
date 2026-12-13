import { Worker } from "node:worker_threads";

import type { NormalizedProjectConfiguration } from "#plugin-loader-node";

import type { BuildLogger } from "./build.js";

/** Custom asm.build response: successful artifact metadata, or a failure message. */
export type BuildResult = {
  /** True only after a nonempty binary and its matching debug map have been committed. */
  ok: boolean;
  /** Absolute committed binary path, present on success. */
  outputPath?: string;
  /** Emitted byte count, retained alongside outputSize for build-command clients. */
  bytes?: number;
  /** Committed binary size in bytes, used with outputSha256 to identify the artifact. */
  outputSize?: number;
  /** SHA-256 hex digest of the exact emitted binary. */
  outputSha256?: string;
  /** Absolute path to the committed .debug.json.gz sidecar. */
  debugMapPath?: string;
  /** Canonical debug-map fingerprint used to detect mismatched debugger metadata. */
  debugMapFingerprint?: string;
  /** Resolved target ID recorded in the debug map. */
  target?: string;
  /** Resolved architecture used for assembly. */
  architecture?: string;
  /** Whether binary contents differed from disk before the commit, including an absent file. */
  outputChanged?: boolean;
  /** Whether sidecar contents differed from disk before the commit, including an absent file. */
  debugMapChanged?: boolean;
  /** Human-readable failure reason when ok is false; failures are also written to the LSP log. */
  message?: string;
};

/** Immutable build inputs copied into a fresh worker after configuration has settled. */
export interface BuildWorkerRequest {
  /** Absolute source entry selected by the server. */
  readonly file: string;
  /** Controls the diagnostic for an empty configured root. */
  readonly usedEntryPoint: boolean;
  /** Absolute binary destination. */
  readonly outputPath: string;
  /** Existing image used to seed an absolute build when configured. */
  readonly baseImagePath?: string;
  /** Base for portable paths recorded in the debug map. */
  readonly sourceRoot: string;
  /** Unsaved source contents keyed by absolute path. */
  readonly overlays: ReadonlyMap<string, string>;
  /** Only plugins already accepted under workspace trust may be activated by the worker. */
  readonly configuration: NormalizedProjectConfiguration;
}

/** Progress is sent immediately. A terminal response is sent after plugin disposal. */
export type BuildWorkerMessage =
  | { log: string; level: keyof BuildLogger }
  | { result: BuildResult };

/** One isolate owns assembly, compression and publication. Only progress and the receipt cross back. */
export function runBuildWorker(
  request: BuildWorkerRequest,
  logger: BuildLogger,
): Promise<BuildResult> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./build-worker.mjs", import.meta.url), {
      // Keep plugin output away from the server's stdio protocol transport.
      stdout: true,
      stderr: true,
    });
    worker.stdout.on("data", (bytes: Buffer) => logger.info(bytes.toString().trimEnd()));
    worker.stderr.on("data", (bytes: Buffer) => logger.warn(bytes.toString().trimEnd()));
    worker.once("error", reject);
    worker.once("exit", (code) =>
      reject(new Error(`Build worker exited before returning a result (code ${code}).`)),
    );
    worker.on("message", (reply: BuildWorkerMessage) => {
      if ("log" in reply) {
        logger[reply.level](reply.log);
      } else {
        resolve(reply.result);
        // A third-party plugin may still own event-loop handles after its disposal hook returns.
        void worker.terminate();
      }
    });
    try {
      worker.postMessage(request);
    } catch (error) {
      // A failed structured clone leaves a worker waiting for input.
      void worker.terminate();
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}
