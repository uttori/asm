import { Worker } from "node:worker_threads";

import {
  WORKSPACE_ANALYSIS_SNAPSHOT_VERSION,
  type WorkspaceAnalysisSnapshot,
} from "@uttori/asm-core/tooling";

import type { ProjectEnvironmentSettings } from "./project-environment.js";

/** One analysis revision sent to the index worker. */
export interface IndexWorkerRequest {
  /** Client revision; responses for any other revision are ignored. */
  readonly id: number;
  /** Environment settings; a change in their JSON identity reloads the worker environment. */
  readonly settings: ProjectEnvironmentSettings;
  /** Complete open-buffer set keyed by absolute path, in editor order. */
  readonly overlays: readonly (readonly [string, string])[];
  /** Disk paths reported changed since the previous posted request. */
  readonly changedFiles: readonly string[];
  /** Discard any retained environment and load plugins and configuration again. */
  readonly reload: boolean;
  /** Keep the environment and index after publication for incremental follow-up requests. */
  readonly retain: boolean;
}

/** Worker reply for one request revision. */
export type IndexWorkerResponse =
  | { readonly id: number; readonly snapshot: WorkspaceAnalysisSnapshot }
  | { readonly id: number; readonly error: string };

/** Construction options for {@link IndexWorkerClient}. */
export interface IndexWorkerClientOptions {
  /**
   * Keep the worker's environment and index between requests so later revisions reindex only
   * dependent roots. False reloads the environment for every request; defaults to true.
   */
  readonly retainEnvironment?: boolean;
  /** Worker `execArgv`; defaults to none. */
  readonly execArgv?: readonly string[];
  /** Per-request budget before the worker is terminated and recreated; defaults to 120 seconds. */
  readonly timeoutMs?: number;
}

/** The single request whose result callers are still waiting for. */
interface PendingAnalysis {
  readonly id: number;
  readonly settle: (error?: Error, snapshot?: WorkspaceAnalysisSnapshot) => void;
}

/**
 * Owns one long-lived index worker. At most one analysis is awaited at a time: a new revision
 * rejects the previous one as superseded and the worker drops its result, but the worker itself
 * keeps running so its retained environment and index serve the next revision. The worker is only
 * terminated after a timeout, an error, disposal, or an unexpected exit, and is recreated lazily.
 */
export class IndexWorkerClient {
  #revision = 0;
  #disposed = false;
  #worker?: Worker;
  #pending?: PendingAnalysis;
  /** Set until a request carrying the reload has been posted to a live worker. */
  #reload = false;
  /** Disk changes accumulated until the next request is posted. */
  readonly #changedFiles = new Set<string>();

  /**
   * Create a client that launches `index-worker.mjs` unless another worker URL is supplied.
   * @param file Worker module URL.
   * @param options Worker retention, runtime arguments and timeout.
   */
  constructor(
    readonly file = new URL("./index-worker.mjs", import.meta.url),
    readonly options: IndexWorkerClientOptions = {},
  ) {}

  /** Reject the awaited revision as superseded and bump the revision so its result is ignored. */
  invalidate(): void {
    this.#revision++;
    this.#pending?.settle(new Error("Analysis revision superseded."));
  }

  /**
   * Supersede the awaited revision and make the next request load a fresh environment, for
   * configuration content that may have changed without changing the settings identity.
   */
  reloadEnvironment(): void {
    this.#reload = true;
    this.invalidate();
  }

  /**
   * Record disk changes for the retained worker index; the next request marks them dirty.
   * @param files Absolute changed paths.
   */
  invalidateFiles(files: Iterable<string>): void {
    for (const file of files) {
      this.#changedFiles.add(file);
    }
  }

  /**
   * Run workspace analysis in the worker. A later call supersedes any awaited result.
   * Calls made in the same tick are coalesced so only the newest revision reaches the worker.
   * @param settings Project environment used to configure the worker.
   * @param overlays Open-buffer text keyed by absolute path.
   * @returns The complete snapshot, owned by the caller.
   */
  async analyze(
    settings: ProjectEnvironmentSettings,
    overlays: ReadonlyMap<string, string>,
  ): Promise<WorkspaceAnalysisSnapshot> {
    if (this.#disposed) {
      throw new Error("Index worker disposed.");
    }
    this.invalidate();
    const id = this.#revision;
    const timeoutMs = this.options.timeoutMs ?? 120_000;
    return new Promise((resolve, reject) => {
      let settled = false;
      const settle = (error?: Error, snapshot?: WorkspaceAnalysisSnapshot): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (this.#pending?.id === id) {
          this.#pending = undefined;
          this.#worker?.unref();
        }
        if (error) {
          reject(error);
        } else {
          resolve(snapshot!);
        }
      };
      const timer = setTimeout(() => {
        this.#terminate();
        settle(new Error(`Workspace indexing exceeded ${timeoutMs / 1000} seconds.`));
      }, timeoutMs);
      timer.unref();
      this.#pending = { id, settle };
      // Overlays are read now so a deferred post still describes this revision's buffers.
      const entries = [...overlays];
      queueMicrotask(() => {
        if (this.#pending?.id !== id) {
          return;
        }
        try {
          const worker = this.#ensureWorker();
          const request: IndexWorkerRequest = {
            id,
            settings,
            overlays: entries,
            changedFiles: [...this.#changedFiles],
            reload: this.#reload,
            retain: this.options.retainEnvironment ?? true,
          };
          worker.postMessage(request);
          this.#changedFiles.clear();
          this.#reload = false;
          worker.ref();
        } catch (error) {
          settle(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });
  }

  /** Stop accepting analysis and terminate the worker. */
  dispose(): void {
    this.#disposed = true;
    this.invalidate();
    this.#terminate();
  }

  /** Return the live worker, starting one with listeners bound to that instance when needed. */
  #ensureWorker(): Worker {
    if (this.#worker) {
      return this.#worker;
    }
    const worker = new Worker(this.file, {
      execArgv: [...(this.options.execArgv ?? [])],
      resourceLimits: { maxOldGenerationSizeMb: 4096 },
    });
    this.#worker = worker;
    worker.on("message", (message: Partial<IndexWorkerResponse> | null | undefined) => {
      const pending = this.#pending;
      if (this.#worker !== worker || !pending) {
        return;
      }
      if (!message || typeof message.id !== "number") {
        this.#terminate();
        return pending.settle(new Error("Invalid indexing response identity."));
      }
      // Responses for superseded revisions are dropped; the worker stays alive for the next one.
      if (message.id !== pending.id) {
        return;
      }
      if ("error" in message && typeof message.error === "string") {
        return pending.settle(new Error(message.error));
      }
      const snapshot = "snapshot" in message ? message.snapshot : undefined;
      if (
        !snapshot ||
        // oxlint-disable-next-line typescript/no-unnecessary-condition -- Worker messages are structured-clone data validated before publication.
        snapshot.version !== WORKSPACE_ANALYSIS_SNAPSHOT_VERSION ||
        !Array.isArray(snapshot.roots) ||
        !Array.isArray(snapshot.files) ||
        !Array.isArray(snapshot.symbols) ||
        !Array.isArray(snapshot.references)
      ) {
        return pending.settle(new Error("Invalid indexing snapshot."));
      }
      pending.settle(undefined, snapshot);
    });
    worker.on("error", (error) => {
      if (this.#worker !== worker) {
        return;
      }
      this.#terminate();
      this.#pending?.settle(error instanceof Error ? error : new Error(String(error)));
    });
    worker.on("exit", (code) => {
      if (this.#worker !== worker) {
        return;
      }
      this.#worker = undefined;
      this.#pending?.settle(new Error(`Index worker exited before publication (${code}).`));
    });
    return worker;
  }

  /** Terminate the current worker; its retained state is lost and the next request starts fresh. */
  #terminate(): void {
    const worker = this.#worker;
    this.#worker = undefined;
    void worker?.terminate();
  }
}
