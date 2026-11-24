import { fork, type ChildProcess } from "node:child_process";
import * as path from "node:path";

import { WorkerRequestSlots, readWorkerReply, workerTimeout } from "../workers/lifecycle.js";
import type { AnalysisWorkerOperation, AnalysisWorkerRequest } from "./worker.js";

/**
 * Queued worker request and its promise callbacks; the execution timer starts only after
 * dispatch.
 */
interface PendingProjection {
  readonly message: AnalysisWorkerRequest;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly coalesceKey?: string;
  /** Invalidation generation at admission; replies from an older generation never settle. */
  readonly generation: number;
  timer?: ReturnType<typeof setTimeout>;
}

/** Cache-drop requests settle nobody; their reply only frees the lane for the next request. */
const ignore = (): void => {};

/** Expected lifecycle cancellation; callers still reject, but diagnostics need no error entry. */
class AnalysisRequestCancelled extends Error {}

/**
 * Resource limits and optional process isolation for projection requests.
 * Heap limits default to 4096 MiB and must be safe integers of at least 128; timeouts default to
 * 60 seconds.
 */
export interface AnalysisWorkerOptions {
  /** Lifecycle messages contain operation names and paths, never projected evidence payloads. */
  readonly log?: (level: "debug" | "error", message: string) => void;
  /** Evaluated per request so selecting a source worktree changes external evidence query context. */
  readonly sourceRoot?: () => string | undefined;
  /** Optional per-directory heap ceiling for child worker processes. */
  readonly maxMemoryMiB?: (directory: string) => number;
  /** Optional request timeout override in milliseconds. */
  readonly timeoutMs?: number;
  /** Active plus queued distinct reads per lane. Identical requests share one slot; default 32. */
  readonly maxPending?: number;
  /** Separate manifests, viewport previews, and bulk views so one timeout cannot cancel unrelated work. */
  readonly isolateAnnotations?: boolean;
}

/**
 * Manifest operations routed to a dedicated worker when isolation is enabled, keeping
 * them out of bulk-view queues.
 */
const interactiveOperations = new Set([
  // ROM matching precedes overlays and must not queue behind bulk views.
  "manifest",
]);
/**
 * Read-only editor/DAP annotation requests routed separately from manifests and bulk views when
 * isolation is enabled.
 */
const previewOperations = new Set(["annotations", "annotationSummary", "debugAnnotations"]);

/** Shared projection process: fatal heap errors cannot terminate the extension host. */
export class AnalysisWorkerClient {
  /** Lazily allocated manifest queries remain responsive while bulk views are loading. */
  #manifests?: AnalysisWorkerClient;
  /** Viewport requests must never hold up project identity queries. */
  #previews?: AnalysisWorkerClient;
  #worker?: ChildProcess;
  #memoryMiB = 0;
  #generation = 0;
  readonly #slots: WorkerRequestSlots;
  readonly #timeoutMs: number;
  #active?: PendingProjection;
  readonly #queue: PendingProjection[] = [];
  readonly #inflight = new Map<string, Promise<unknown>>();
  constructor(
    readonly workerFile: string,
    readonly options: AnalysisWorkerOptions = {},
  ) {
    this.#slots = new WorkerRequestSlots(options.maxPending ?? 32);
    this.#timeoutMs = workerTimeout(options.timeoutMs, 60_000);
  }

  /** Whether this client has been disposed and rejects new requests. */
  get disposed(): boolean {
    return this.#slots.disposed;
  }

  /** Queue a projection read against the analysis worker for one project directory. */
  request(
    directory: string,
    operation: AnalysisWorkerOperation,
    options: Pick<
      AnalysisWorkerRequest,
      "ranges" | "sourceId" | "navigationTarget" | "evidenceRecord"
    > = {},
  ): Promise<unknown> {
    if (this.disposed) {
      return Promise.reject(new Error("Analysis worker disposed."));
    }
    if (this.options.isolateAnnotations && interactiveOperations.has(operation)) {
      this.#manifests ??= new AnalysisWorkerClient(this.workerFile, {
        ...this.options,
        isolateAnnotations: false,
      });
      return this.#manifests.request(directory, operation, options);
    }
    if (this.options.isolateAnnotations && previewOperations.has(operation)) {
      this.#previews ??= new AnalysisWorkerClient(this.workerFile, {
        ...this.options,
        isolateAnnotations: false,
      });
      return this.#previews.request(directory, operation, options);
    }
    const sourceRoot = this.options.sourceRoot?.();
    const key = JSON.stringify({ directory, operation, sourceRoot, ...options });
    const previous = this.#inflight.get(key);
    if (previous) {
      return previous;
    }
    // A queued viewport is obsolete once a newer range for the same view arrives. Active work
    // keeps its own result; independent bulk pages and project manifests are never coalesced.
    const coalesceKey = previewOperations.has(operation)
      ? JSON.stringify({ directory, operation, sourceRoot })
      : undefined;
    if (coalesceKey) {
      for (let index = this.#queue.length - 1; index >= 0; index--) {
        const stale = this.#queue[index];
        if (stale.coalesceKey !== coalesceKey) {
          continue;
        }
        this.#queue.splice(index, 1);
        this.#slots.release(stale.message.id);
        stale.reject(new AnalysisRequestCancelled("Analysis viewport request superseded."));
      }
    }
    let id: number;
    try {
      id = this.#slots.acquire();
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    const promise = new Promise<unknown>((resolve, reject) => {
      this.#queue.push({
        message: { id, directory, operation, sourceRoot, ...options },
        resolve,
        reject,
        coalesceKey,
        generation: this.#generation,
      });
    });
    this.#inflight.set(key, promise);
    const forget = (): void => {
      if (this.#inflight.get(key) === promise) {
        this.#inflight.delete(key);
      }
    };
    void promise.then(forget, (error: unknown) => {
      forget();
      if (operation !== "clear") {
        // Refreshes deliberately reject stale reads so they cannot publish old evidence.
        // Keep that lifecycle visible without presenting it as a failed analysis operation.
        const level = error instanceof AnalysisRequestCancelled ? "debug" : "error";
        this.options.log?.(level, `Analysis ${operation} (${directory}): ${String(error)}`);
      }
    });
    this.#dispatch();
    return promise;
  }

  #dispatch(): void {
    if (this.#active) {
      return;
    }
    const pending = this.#queue.shift();
    if (!pending) {
      return;
    }
    if (pending.message.operation === "clear" && !this.#worker) {
      // A process that is not running holds no caches; never start one only to clear it.
      this.#slots.release(pending.message.id);
      pending.resolve(undefined);
      this.#dispatch();
      return;
    }
    this.#active = pending;
    try {
      if (pending.message.operation !== "clear") {
        this.options.log?.(
          "debug",
          `Analysis ${pending.message.operation}: ${pending.message.directory}`,
        );
      }
      const maxMemoryMiB =
        pending.message.operation === "clear"
          ? this.#memoryMiB
          : (this.options.maxMemoryMiB?.(pending.message.directory) ?? 4096);
      if (!Number.isSafeInteger(maxMemoryMiB) || maxMemoryMiB < 128) {
        throw new Error("asm.analysis.maxMemoryMiB must be a safe integer of at least 128.");
      }
      if (this.#worker && this.#memoryMiB !== maxMemoryMiB) {
        const previous = this.#worker;
        this.#worker = undefined;
        previous.kill();
      }
      if (!this.#worker) {
        this.#start(maxMemoryMiB);
      }
      // Queueing behind another view does not consume this operation's execution budget.
      const timeoutMs = this.#timeoutMs;
      pending.timer = setTimeout(() => {
        if (pending.generation !== this.#generation) {
          // Callers of invalidated work already settled; only newer requests wait on this lane.
          this.#restart();
          return;
        }
        this.#fail(
          new Error(
            `Analysis ${pending.message.operation} process exceeded ${timeoutMs / 1000} seconds. Memory budget: ${maxMemoryMiB} MiB (asm.analysis.maxMemoryMiB). Retry the query after checking its resource limits.`,
          ),
        );
      }, timeoutMs);
      this.#worker!.send(pending.message, (error) => {
        if (error && this.#active === pending) {
          this.#fail(error);
        }
      });
    } catch (error) {
      this.#fail(error instanceof Error ? error : new Error(String(error)));
    }
  }

  #start(maxMemoryMiB: number): void {
    const worker = fork(this.workerFile, [], {
      execArgv: [`--max-old-space-size=${maxMemoryMiB}`],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      serialization: "advanced",
    });
    this.#worker = worker;
    this.#memoryMiB = maxMemoryMiB;
    let stderr = "";
    worker.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-8192);
    });
    worker.on("message", (value: unknown) => {
      if (this.#worker !== worker) {
        return;
      }
      let message;
      try {
        message = readWorkerReply(value);
      } catch (error) {
        this.#fail(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      const pending = this.#active;
      if (this.#worker !== worker || pending?.message.id !== message.id) {
        return;
      }
      clearTimeout(pending.timer);
      this.#slots.release(pending.message.id);
      this.#active = undefined;
      // Older generations were computed against pre-invalidation caches and already cancelled.
      if (pending.generation === this.#generation) {
        if (message.error) {
          const error = new Error(message.error);
          if (message.stack) {
            error.stack = message.stack;
          }
          pending.reject(error);
        } else {
          pending.resolve(message.value);
        }
      }
      this.#dispatch();
    });
    worker.on("error", (error) => {
      if (this.#worker === worker) {
        this.#fail(error);
      }
    });
    worker.on("exit", (code, signal) => {
      if (this.#worker === worker) {
        this.#fail(
          new Error(
            `Analysis ${this.#active?.message.operation ?? "view"} process exited (${signal ?? code}). Memory budget: ${maxMemoryMiB} MiB (asm.analysis.maxMemoryMiB). Expand the view to retry.${stderr ? `\n${stderr}` : ""}`,
          ),
        );
      }
    });
  }

  /**
   * Cancel in-flight work after project or evidence invalidation while keeping the process.
   * Stale results must never publish after a project switch: every pending caller is rejected,
   * the generation bump drops the active request's late reply, and a clear runs before any newer
   * request so the child closes its SQLite/cache handles first. A stale request that outlives its
   * timeout restarts the process without failing newer requests.
   */
  invalidate(): void {
    this.#manifests?.invalidate();
    this.#previews?.invalidate();
    if (this.disposed) {
      return;
    }
    this.#generation++;
    const error = new AnalysisRequestCancelled("Analysis project invalidated.");
    const pendingRequests = this.#active ? [this.#active, ...this.#queue] : [...this.#queue];
    this.#queue.length = 0;
    this.#inflight.clear();
    for (const pending of pendingRequests) {
      if (pending !== this.#active) {
        clearTimeout(pending.timer);
      }
      this.#slots.release(pending.message.id);
      pending.reject(error);
    }
    if (!this.#worker) {
      return;
    }
    let id: number;
    try {
      id = this.#slots.acquire();
    } catch {
      // Without a slot the cache cannot be cleared in order; a fresh process has none.
      this.#restart();
      return;
    }
    this.#queue.push({
      message: { id, directory: "", operation: "clear" },
      resolve: ignore,
      reject: ignore,
      generation: this.#generation,
    });
    this.#dispatch();
  }

  /** Replace the process after stale work stalls; requests of the current generation stay queued. */
  #restart(): void {
    const worker = this.#worker;
    this.#worker = undefined;
    worker?.kill();
    if (this.#active) {
      clearTimeout(this.#active.timer);
      this.#slots.release(this.#active.message.id);
      this.#active = undefined;
    }
    this.#dispatch();
  }
  /** Dispose slot tracking and terminate owned worker processes. */
  dispose(): void {
    this.#slots.dispose();
    this.#manifests?.dispose();
    this.#previews?.dispose();
    this.#fail(new AnalysisRequestCancelled("Analysis worker disposed."));
  }
  #fail(error: Error): void {
    const worker = this.#worker;
    this.#worker = undefined;
    if (worker) {
      worker.kill();
    }
    const pendingRequests = this.#active ? [this.#active, ...this.#queue] : this.#queue;
    this.#active = undefined;
    for (const pending of pendingRequests) {
      clearTimeout(pending.timer);
      this.#slots.release(pending.message.id);
      pending.reject(error);
    }
    this.#queue.length = 0;
    this.#inflight.clear();
  }
}

/**
 * Extension-host singleton initialized during activation; its owner registers disposal with the
 * extension context.
 */
let client: AnalysisWorkerClient | undefined;
/**
 * Create the shared worker client on first use, enabling separate edit and preview processes.
 * Later calls reuse it and ignore new options; the activation owner must dispose the returned
 * client.
 * @param extensionRoot Installed extension directory containing the bundled worker.
 * @param [options] First-initialization resource settings; later calls reuse the singleton.
 * @returns Shared client whose lifecycle belongs to the activation owner.
 * @see https://code.visualstudio.com/api/references/vscode-api#ExtensionContext.subscriptions
 */
export const initializeAnalysisWorker = (
  extensionRoot: string,
  options?: AnalysisWorkerOptions,
): AnalysisWorkerClient => {
  if (client?.disposed) {
    client = undefined;
  }
  return (client ??= new AnalysisWorkerClient(
    path.join(extensionRoot, "out", "analysis-worker.cjs"),
    {
      ...options,
      isolateAnnotations: true,
    },
  ));
};
/**
 * Return the initialized shared projection client; throw if activation has not created it yet.
 * @returns Shared client; throws before initialization.
 */
export const analysisWorker = (): AnalysisWorkerClient => {
  if (!client) {
    throw new Error("Analysis worker has not been initialized.");
  }
  return client;
};
