import { byteAnchorRegions } from "./data-anchors.js";
import type { AssetDocument, AssetEncoder, AssetImporter } from "./registry.js";
import { integer } from "./validation.js";
export { byteAnchorRegions } from "./data-anchors.js";
export { type ScalarArrayOptions, decodeScalarArray, encodeScalarArray } from "./data-scalar.js";
export {
  type StructField,
  type StructLayout,
  type StructRecords,
  decodeStructRecords,
  encodeStructRecords,
  type PointerTableOptions,
  decodePointerTable,
  encodePointerTable,
  type IndexTableOptions,
  decodeIndexTable,
  encodeIndexTable,
} from "./data-structured.js";
export {
  type TaggedValueRange,
  type TaggedField,
  type TaggedRecordLayout,
  type TaggedRecord,
  type TaggedByteRange,
  type DecodedTaggedRecord,
  type TaggedRecordDecode,
  type TaggedRecordRoot,
  type TaggedPhysicalRecord,
  type TaggedRecordOverlap,
  type TaggedRecordViews,
  decodeTaggedRecords,
  decodeTaggedRecordViews,
  encodeTaggedRecords,
  taggedRecordEncoder,
} from "./data-tagged.js";
export {
  type SingleByteTextOptions,
  type SingleByteText,
  decodeSingleByteText,
  encodeSingleByteText,
} from "./data-text.js";

/** Raw byte importer copies input so the result is independent of host buffers. */
export const rawImporter: AssetImporter = Object.freeze({
  id: "uttori.import.raw",
  version: "1.0.0",
  mediaTypes: ["application/octet-stream"],
  import: (input: import("./registry.js").AssetInput): AssetDocument => ({
    kind: "raw",
    value: input.bytes.slice(),
  }),
});

/** Read exact bytes from binary input or a JSON raw asset with optional display metadata. */
function rawBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) {
    return value.slice();
  }
  if (
    typeof value !== "object" ||
    value === null ||
    !("bytes" in value) ||
    !Array.isArray(value.bytes)
  ) {
    throw new Error("Raw document requires bytes.");
  }
  const bytes: readonly unknown[] = value.bytes;
  return Uint8Array.from(bytes, (byte, index) => integer(byte, `Raw byte ${index}`, 0, 255));
}

/** Identity encoder for files or JSON byte arrays. */
export const rawEncoder: AssetEncoder = Object.freeze({
  id: "uttori.data.raw",
  version: "1.0.0",
  inputKinds: ["raw"],
  primaryOutput: "data",
  encode: (document: AssetDocument, options: Readonly<Record<string, unknown>>) => {
    if (Object.keys(options).some((key) => key !== "anchors")) {
      throw new Error("Raw encoding accepts only the anchors option.");
    }
    const bytes = rawBytes(document.value);
    const regions = byteAnchorRegions(options.anchors, bytes.length);
    return {
      outputs: {
        data: {
          bytes,
          mediaType: "application/octet-stream",
          ...(regions.length ? { regions } : {}),
        },
      },
      fidelity: { kind: "exact" as const, verification: "byte equality" },
      normalizedOptions: options,
    };
  },
});

/** JSON authoring input for native models; validation belongs to the selected encoder. */
export const jsonImporter: AssetImporter = Object.freeze({
  id: "uttori.import.json",
  version: "1.0.0",
  mediaTypes: ["application/json"],
  import: (input: import("./registry.js").AssetInput): AssetDocument => {
    const value: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(input.bytes),
    );
    if (
      value === null ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      !("kind" in value) ||
      typeof value.kind !== "string"
    ) {
      throw new Error("Asset JSON requires an object with a kind string.");
    }
    return { kind: value.kind, value };
  },
});
