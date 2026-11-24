import { parentPort } from "node:worker_threads";

import { pngImporter, rewriteIndexedPng } from "@uttori/asm-assets/image";

/** Narrow worker messages to plain objects before reading fields. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Requests are supplied by the extension host and must already be decoded bytes. */
function isWorkerBytes(value: unknown): value is { bytes: Uint8Array; indexes?: Uint8Array } {
  return (
    isRecord(value) &&
    value.bytes instanceof Uint8Array &&
    (value.indexes === undefined || value.indexes instanceof Uint8Array)
  );
}

/**
 * Buffers owned entirely by one result view can move to the host without a copy. Views into a
 * larger or pooled buffer are cloned instead.
 * @param view Result bytes the worker no longer reads.
 * @returns Transfer list for postMessage.
 */
const transferable = (view: Uint8Array): ArrayBuffer[] =>
  view.buffer instanceof ArrayBuffer &&
  view.byteOffset === 0 &&
  view.byteLength === view.buffer.byteLength
    ? [view.buffer]
    : [];

// Untrusted containers are decoded away from the extension host under the asset
// library's four-megapixel/32 MiB limits and the host's worker memory/time budgets.
parentPort!.on("message", (message: unknown) => {
  const id = isRecord(message) ? message.id : undefined;
  try {
    if (!isWorkerBytes(message)) {
      throw new Error(
        isRecord(message) && message.indexes !== undefined
          ? "PNG worker indexes must be bytes."
          : "PNG worker requires image bytes.",
      );
    }
    const { bytes, indexes } = message;
    if (indexes) {
      // Unsafe ancillary chunks are intentionally not copied. Their producer must
      // revalidate/reencode them after a pixel edit, as it does for external PNG tools.
      const value = rewriteIndexedPng(bytes, { indexes });
      parentPort!.postMessage({ id, value }, transferable(value));
    } else {
      const result = pngImporter.import({ bytes, mediaType: "image/png" });
      if (result.kind !== "indexed-image") {
        throw new Error(
          "This editor requires an indexed PNG. Convert truecolor images explicitly in an image tool first.",
        );
      }
      const { value } = result;
      parentPort!.postMessage(
        { id, value },
        isRecord(value) && value.indexes instanceof Uint8Array ? transferable(value.indexes) : [],
      );
    }
  } catch (error) {
    parentPort!.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  }
});
