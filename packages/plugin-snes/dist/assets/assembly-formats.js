import { AssetRegistry, convertAsset } from "@uttori/asm-assets";
import { waveImporter, withAudioEncoder } from "@uttori/asm-assets/audio";
import { rawEncoder, rawImporter, jsonImporter, taggedRecordEncoder, } from "@uttori/asm-assets/data";
import { pngImporter, withImageEncoders } from "@uttori/asm-assets/image";
import { snesNativeEncoders } from "@uttori/asm-assets/snes";
import { asepriteRasterImporter, indexedSourceCodecs } from "@uttori/asm-assets/source-codecs";
/** Shared portable converter; no assembler state or file access enters this registry. */
const registry = new AssetRegistry()
    .registerImporter(rawImporter)
    .registerImporter(jsonImporter)
    .registerImporter(pngImporter)
    .registerImporter(asepriteRasterImporter)
    .registerImporter(waveImporter);
const encoders = [
    ...withAudioEncoder(withImageEncoders(snesNativeEncoders)),
    rawEncoder,
    taggedRecordEncoder,
];
for (const encoder of encoders) {
    registry.registerEncoder(encoder);
}
const aliases = {
    "snes.tile.1bpp": ["1bpp"],
    "snes.tile.2bpp": ["2bpp"],
    "snes.tile.3bpp": ["3bpp"],
    "snes.tile.4bpp": ["4bpp"],
    "snes.tile.8bpp": ["8bpp"],
    "snes.tile.mode7": ["mode7"],
    "snes.palette.bgr555": ["palette"],
    "snes.tilemap.bg": ["bgmap"],
    "snes.tilemap.mode7": ["mode7map"],
    "snes.brr": ["brr"],
    "uttori.data.raw": ["raw"],
};
/** Named byte anchors use the same option on raw files and tile output. */
const anchorsOption = {
    summary: "Named byte offsets within the output",
    valueSyntax: "{ entry: $10 }",
};
/** Editor metadata mirrors the converter's accepted top-level options. */
const imageOptions = {
    anchors: anchorsOption,
    startByte: { summary: "First encoded tile byte of a bounded slice", valueSyntax: "$00" },
    byteLength: {
        summary: "Number of encoded tile bytes to emit with startByte",
        valueSyntax: "$08",
    },
    palette: { summary: "Embedded, exact external, or auto palette", valueSyntax: '"embedded"' },
    paletteExpansion: { summary: "RGB8/BGR555 expansion profile", valueSyntax: '"bit-replicate"' },
    layout: { summary: "Tile traversal and block order", valueSyntax: '{ tileOrder: "row-major" }' },
    tilemap: { summary: "Map index and attribute options", valueSyntax: "{ startTileIndex: 0 }" },
};
const audioOptions = {
    padding: { summary: "PCM tail padding policy", valueSyntax: '"reject"' },
    loop: { summary: "Playback loop in sample frames", valueSyntax: "false" },
};
/**
 * Select only options accepted by this format's importer/encoder path.
 * @param id Canonical encoder ID.
 * @returns Editor option hints.
 */
const optionSchemaFor = (id) => {
    if (id.startsWith("snes.tile.")) {
        return imageOptions;
    }
    if (id === "snes.brr") {
        return audioOptions;
    }
    if (id === rawEncoder.id) {
        return { anchors: anchorsOption };
    }
    if (id === taggedRecordEncoder.id) {
        return {
            layout: { summary: "Shared tagged record layout JSON", valueSyntax: '"events.layout.json"' },
            byteLength: { summary: "Exact owner size in bytes", valueSyntax: "$20" },
            bind: {
                summary: "Assembler operands for named fixed-size fields",
                valueSyntax: '{ "owner.call.fields.target": Label }',
            },
        };
    }
    return {};
};
/** Narrow portable encoder metadata before handing it to the assembler's extent validator. */
function isAssetFormatRegion(value) {
    return (typeof value === "object" &&
        value !== null &&
        "reference" in value &&
        typeof value.reference === "string" &&
        "offset" in value &&
        typeof value.offset === "number" &&
        "size" in value &&
        typeof value.size === "number");
}
/** Narrow tagged field metadata; scalar widths and endianness are checked by the assembler. */
function isAssetFormatField(value) {
    return (isAssetFormatRegion(value) &&
        "expression" in value &&
        typeof value.expression === "string" &&
        (!("scalar" in value) ||
            value.scalar === undefined ||
            (typeof value.scalar === "object" && value.scalar !== null)));
}
/** Adapts one converter ID to the neutral assembler contribution contract. */
export const snesAssetFormats = encoders.map((encoder) => ({
    id: encoder.id,
    version: encoder.version,
    aliases: aliases[encoder.id] ?? [],
    targets: ["snes.sfc"],
    optionSchema: optionSchemaFor(encoder.id),
    sourceRepresentations: encoder.id.startsWith("snes.tile.")
        ? indexedSourceCodecs().representations()
        : undefined,
    resourcePaths: (options) => {
        if (encoder.id === taggedRecordEncoder.id) {
            return typeof options.layout === "string" ? [options.layout] : [];
        }
        const palette = options.palette;
        if (typeof palette === "string" && palette !== "embedded" && palette !== "auto") {
            return [palette];
        }
        return [];
    },
    convert: (source, options, resources) => {
        const result = convertAsset(registry, {
            source,
            format: encoder.id,
            options,
            resources,
        });
        if (encoder.id === taggedRecordEncoder.id) {
            const { data } = result.outputs;
            // Only the registered tagged encoder supplies this layout metadata.
            const fields = data.metadata?.taggedFields;
            const regions = data.metadata?.taggedRegions;
            if (fields !== undefined && (!Array.isArray(fields) || !fields.every(isAssetFormatField))) {
                throw new Error("Tagged record encoder returned invalid asset fields.");
            }
            if (regions !== undefined &&
                (!Array.isArray(regions) || !regions.every(isAssetFormatRegion))) {
                throw new Error("Tagged record encoder returned invalid asset regions.");
            }
            return {
                primaryOutput: result.primaryOutput,
                outputs: { data: { bytes: data.bytes, fields, regions } },
            };
        }
        return { primaryOutput: result.primaryOutput, outputs: result.outputs };
    },
}));
//# sourceMappingURL=assembly-formats.js.map