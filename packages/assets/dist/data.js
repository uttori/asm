import { byteAnchorRegions } from "./data-anchors.js";
export { byteAnchorRegions } from "./data-anchors.js";
export { decodeScalarArray, encodeScalarArray } from "./data-scalar.js";
export { decodeStructRecords, encodeStructRecords, decodePointerTable, encodePointerTable, decodeIndexTable, encodeIndexTable, } from "./data-structured.js";
export { decodeTaggedRecords, decodeTaggedRecordViews, encodeTaggedRecords, taggedRecordEncoder, } from "./data-tagged.js";
export { decodeSingleByteText, encodeSingleByteText, } from "./data-text.js";
/** Raw byte importer copies input so the result is independent of host buffers. */
export const rawImporter = Object.freeze({
    id: "uttori.import.raw",
    version: "1.0.0",
    mediaTypes: ["application/octet-stream"],
    import: (input) => ({
        kind: "raw",
        value: input.bytes.slice(),
    }),
});
/** Identity encoder for files or independently assembled code images. */
export const rawEncoder = Object.freeze({
    id: "uttori.data.raw",
    version: "1.0.0",
    inputKinds: ["raw"],
    primaryOutput: "data",
    encode: (document, options) => {
        if (Object.keys(options).some((key) => key !== "anchors")) {
            throw new Error("Raw encoding accepts only the anchors option.");
        }
        if (!(document.value instanceof Uint8Array)) {
            throw new Error("Raw document requires bytes.");
        }
        const regions = byteAnchorRegions(options.anchors, document.value.length);
        return {
            outputs: {
                data: {
                    bytes: document.value.slice(),
                    mediaType: "application/octet-stream",
                    ...(regions.length ? { regions } : {}),
                },
            },
            fidelity: { kind: "exact", verification: "byte equality" },
            normalizedOptions: options,
        };
    },
});
/** JSON authoring input for native models; validation belongs to the selected encoder. */
export const jsonImporter = Object.freeze({
    id: "uttori.import.json",
    version: "1.0.0",
    mediaTypes: ["application/json"],
    import: (input) => {
        const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input.bytes));
        if (value === null ||
            typeof value !== "object" ||
            Array.isArray(value) ||
            !("kind" in value) ||
            typeof value.kind !== "string") {
            throw new Error("Asset JSON requires an object with a kind string.");
        }
        return { kind: value.kind, value };
    },
});
//# sourceMappingURL=data.js.map