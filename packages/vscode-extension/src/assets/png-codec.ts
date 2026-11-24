import { Worker } from "node:worker_threads";

import type { IndexedImage } from "@uttori/asm-assets/image";

/** Conversion budget for one request, measured from when the worker receives it. */
const REQUEST_TIMEOUT_MS = 15000;
/** Idle workers are terminated so decoded image memory is not retained after editing stops. */
const IDLE_TIMEOUT_MS = 30000;

/** One conversion waiting for or occupying the shared worker. */
interface CodecRequest {
  readonly id: number;
  readonly bytes: Uint8Array;
  readonly indexes?: Uint8Array;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
}

/** Narrow worker replies to plain objects before reading fields. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A decode reply must be a complete indexed image with RGBA palette slots. */
function isIndexedImage(value: unknown): value is IndexedImage {
  return (
    isRecord(value) &&
    value.kind === "indexed-image" &&
    typeof value.width === "number" &&
    typeof value.height === "number" &&
    value.indexes instanceof Uint8Array &&
    (value.sourceBitDepth === 1 ||
      value.sourceBitDepth === 2 ||
      value.sourceBitDepth === 4 ||
      value.sourceBitDepth === 8) &&
    Array.isArray(value.palette) &&
    value.palette.every(
      (slot) =>
        Array.isArray(slot) &&
        slot.length === 4 &&
        slot.every((channel) => typeof channel === "number"),
    )
  );
}

/** An encode reply is the rewritten PNG container. */
function isBytes(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array;
}

/**
 * One lazily started, memory-bounded worker serves conversions sequentially. Each request gets its
 * own time budget; a timeout, crash, or out-of-memory exit rejects only the active request and the
 * next queued request starts a replacement worker.
 */
export class PngCodec {
  #worker: Worker | undefined;
  #active: CodecRequest | undefined;
  readonly #queue: CodecRequest[] = [];
  #nextId = 1;
  #requestTimer: NodeJS.Timeout | undefined;
  #idleTimer: NodeJS.Timeout | undefined;
  #disposed = false;
  constructor(readonly workerFile: string) {}

  private run<T>(
    accept: (value: unknown) => value is T,
    bytes: Uint8Array,
    indexes?: Uint8Array,
  ): Promise<T> {
    if (this.#disposed) {
      return Promise.reject(new Error("PNG editor closed."));
    }
    return new Promise<T>((resolve, reject) => {
      this.#queue.push({
        id: this.#nextId++,
        bytes,
        ...(indexes ? { indexes } : {}),
        resolve: (value) => {
          if (accept(value)) {
            resolve(value);
          } else {
            reject(new Error("PNG conversion worker returned an invalid result."));
          }
        },
        reject,
      });
      this.#pump();
    });
  }

  /** Start the next queued request when the worker is free. */
  #pump(): void {
    if (this.#active || this.#disposed) {
      return;
    }
    const request = this.#queue.shift();
    if (!request) {
      this.#scheduleIdle();
      return;
    }
    clearTimeout(this.#idleTimer);
    this.#idleTimer = undefined;
    const worker = this.#ensureWorker();
    this.#active = request;
    worker.ref();
    this.#requestTimer = setTimeout(() => {
      this.#terminate();
      this.#finish(request, undefined, new Error("PNG conversion exceeded 15 seconds."));
    }, REQUEST_TIMEOUT_MS);
    // Callers keep their source bytes and indexes, so they are cloned rather than transferred.
    worker.postMessage({ id: request.id, bytes: request.bytes, indexes: request.indexes });
  }

  #ensureWorker(): Worker {
    if (this.#worker) {
      return this.#worker;
    }
    const worker = new Worker(this.workerFile, {
      resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
    worker.on("message", (message: unknown) => {
      const request = this.#active;
      if (!request || !isRecord(message) || message.id !== request.id) {
        return;
      }
      if (typeof message.error === "string") {
        this.#finish(request, undefined, new Error(message.error));
      } else {
        this.#finish(request, message.value);
      }
    });
    worker.on("error", (error) => {
      if (this.#worker !== worker) {
        return;
      }
      this.#terminate();
      if (this.#active) {
        this.#finish(
          this.#active,
          undefined,
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    });
    worker.on("exit", () => {
      if (this.#worker !== worker) {
        return;
      }
      this.#worker = undefined;
      if (this.#active) {
        this.#finish(
          this.#active,
          undefined,
          new Error("PNG conversion worker exited before returning a result."),
        );
      }
    });
    this.#worker = worker;
    return worker;
  }

  /** Settle the active request once and advance the queue. */
  #finish(request: CodecRequest, value: unknown, error?: Error): void {
    if (this.#active !== request) {
      return;
    }
    clearTimeout(this.#requestTimer);
    this.#requestTimer = undefined;
    this.#active = undefined;
    if (error) {
      request.reject(error);
    } else {
      request.resolve(value);
    }
    this.#worker?.unref();
    this.#pump();
  }

  #scheduleIdle(): void {
    if (!this.#worker || this.#idleTimer) {
      return;
    }
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined;
      if (!this.#active) {
        this.#terminate();
      }
    }, IDLE_TIMEOUT_MS);
    this.#idleTimer.unref();
  }

  /** Stop the current worker; its exit handler is detached so a replacement can start at once. */
  #terminate(): void {
    const worker = this.#worker;
    this.#worker = undefined;
    if (worker) {
      void worker.terminate();
    }
  }

  /** Decode PNG bytes into an indexed image in the shared conversion worker. */
  decode(bytes: Uint8Array): Promise<IndexedImage> {
    return this.run(isIndexedImage, bytes);
  }
  /** Rewrite palette indexes into PNG bytes in the shared conversion worker. */
  encode(bytes: Uint8Array, indexes: Uint8Array): Promise<Uint8Array> {
    return this.run(isBytes, bytes, indexes);
  }
  /** Terminate the conversion worker and reject outstanding requests when the editor closes. */
  dispose(): void {
    this.#disposed = true;
    clearTimeout(this.#idleTimer);
    this.#idleTimer = undefined;
    const exited = new Error("PNG conversion worker exited before returning a result.");
    if (this.#active) {
      this.#finish(this.#active, undefined, exited);
    }
    for (const request of this.#queue.splice(0)) {
      request.reject(exited);
    }
    this.#terminate();
  }
}
