/** Game-specific asset formats; ROM pointer tables remain in the research tools. */
import { AssetRegistry, convertAsset } from "#assets";
import { decodeBrrPcm, waveImporter, withAudioEncoder, resolveBrrAudioOptions, readPcmAudio, } from "#assets/audio";
import { pngImporter, readAssetPng, withImageEncoders } from "#assets/image";
import { decodeBodyFrame } from "#assets/secret-of-mana/som-body-frame";
import { convertBossImage as encodeNativeBossImage } from "#assets/secret-of-mana/som-boss-image";
import { decodePlanarTiles, encodePlanarTiles, snesNativeEncoders } from "#assets/snes";
import { definePlugin, PLUGIN_API_VERSION } from "#core";
import { bootAssemblyFormat, createBootEnvironment } from "./boot-assembly.js";
import { bootNightTilesFormat } from "./boot-night-tiles.js";
import { bootPaletteFormat } from "./boot-palette.js";
import { bootTilemapFormat } from "./boot-tilemap.js";
import { titleForestFormat } from "./title-forest.js";
export { readBossNativeReference } from "#assets/secret-of-mana/som-boss-image";
import { decodeBossTilemap, encodeBossTilemap } from "#assets/secret-of-mana/som-boss-background";
import { convertSomDialogueScript } from "#assets/secret-of-mana/som-dialogue";
import { encodeFrameAtlas, readFrameAtlasSelection, readFrameLayout, } from "#assets/secret-of-mana/som-frame-atlas";
import { compressSomLz, compressSomLzWithTokens, decompressSomLz, } from "#assets/secret-of-mana/som-lz";
import { convertRoomAsset, roomPreviewTilesetsPath } from "#assets/secret-of-mana/som-room-assets";
import { effectiveSomSourcePalette, normalizeSomSource, somSourceDependencies, } from "#assets/secret-of-mana/som-source";
import { parseSpritePaletteCatalog, readSpritePaletteCatalog, spritePaletteBytes, } from "#assets/secret-of-mana/som-sprite-palettes";
import { decodeWorldRow, encodeWorldRow } from "#assets/secret-of-mana/som-world-rle";
import { indexedSourceCodecs } from "#assets/source-codecs";
import { convertSomFont } from "./font.js";
import { convertSomWave } from "./wave.js";
import { convertPackedWorldTiles, convertWorldRows } from "./world-assets.js";
import { convertWorldOverviewColors } from "./world-overview.js";
const registry = new AssetRegistry().registerImporter(pngImporter);
for (const encoder of withImageEncoders(snesNativeEncoders)) {
    registry.registerEncoder(encoder);
}
const audioRegistry = new AssetRegistry().registerImporter(waveImporter);
for (const encoder of withAudioEncoder(snesNativeEncoders)) {
    audioRegistry.registerEncoder(encoder);
}
/** Normalize authoring representations before the independent native boss codec. Builds never write source data. */
export function convertBossImage(source, options, resources = {}, sourceCodecs = indexedSourceCodecs()) {
    if (options.layout && (options.sourceBinding || options.paletteSources)) {
        const normalized = normalizeSomSource(source, options, resources, readSpritePaletteCatalog(options, resources), sourceCodecs);
        return encodeNativeBossImage(normalized.source, options, resources, normalized);
    }
    return encodeNativeBossImage(source, options, resources);
}
/**
 * Read the native BRR chunk from a playable PCM WAVE and verify every decoded sample.
 * @param source Authored WAVE with an sBRR chunk.
 * @returns Exact complete BRR stream owned by the caller.
 */
export function verifiedBrrFromWave(source) {
    const { audio, native } = readBrrWave(source);
    if (!native) {
        throw new Error("SoM WAVE is missing its native sBRR chunk.");
    }
    const decoded = decodeBrrPcm(native);
    if (decoded.length !== audio.samples.length ||
        decoded.some((sample, index) => sample !== audio.samples[index])) {
        throw new Error("SoM WAVE PCM no longer matches its native BRR blocks.");
    }
    return native;
}
/** Read optional native bytes after the strict WAVE importer has checked every RIFF extent. */
function readBrrWave(source) {
    const document = waveImporter.import(source);
    const audio = readPcmAudio(document.value);
    const bytes = source.bytes;
    if (bytes.length < 12 ||
        String.fromCharCode(...bytes.subarray(0, 4)) !== "RIFF" ||
        String.fromCharCode(...bytes.subarray(8, 12)) !== "WAVE") {
        throw new Error("SoM BRR asset requires a RIFF/WAVE file.");
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(4, true) + 8 !== bytes.length) {
        throw new Error("SoM BRR WAVE has an invalid RIFF length.");
    }
    let native;
    for (let offset = 12; offset < bytes.length;) {
        if (offset + 8 > bytes.length) {
            throw new Error("Truncated SoM BRR WAVE chunk.");
        }
        const length = view.getUint32(offset + 4, true);
        const end = offset + 8 + length;
        if (end + (length & 1) > bytes.length) {
            throw new Error("Truncated SoM BRR WAVE data.");
        }
        const id = String.fromCharCode(...bytes.subarray(offset, offset + 4));
        if (id === "sBRR") {
            if (native) {
                throw new Error("Duplicate native BRR chunk in SoM WAVE.");
            }
            native = bytes.slice(offset + 8, end);
        }
        offset = end + (length & 1);
    }
    return { audio, native };
}
/**
 * Preserve unchanged BRR exactly; edited PCM uses the shared lossy encoder and review metadata.
 * Re-encoding requires an explicit loop policy because BRR flags do not contain the game's loop pointer.
 * Split streams retain their full byte count so a newly authored tail cannot disappear between bank slices.
 */
export function convertBrrWave(source, options = {}) {
    const { audio, native } = readBrrWave(source);
    const decoded = native ? decodeBrrPcm(native) : undefined;
    const unchanged = decoded?.length === audio.samples.length &&
        decoded.every((sample, index) => sample === audio.samples[index]);
    let loop;
    if (options.loop !== undefined) {
        loop = resolveBrrAudioOptions({ loop: options.loop, padding: options.padding }, audio).loop;
    }
    const nativeLoop = native ? Boolean(native[native.length - 9] & 2) : false;
    let output;
    if (native && unchanged && (loop === undefined || Boolean(loop) === nativeLoop)) {
        output = {
            bytes: native,
            mediaType: "application/octet-stream",
            metadata: {
                nativePreserved: true,
                sourceSamples: audio.samples.length,
                sampleRate: audio.sampleRate,
            },
        };
    }
    else {
        if (options.loop === undefined) {
            throw new Error("SoM WAVE PCM no longer matches native BRR (or its chunk was removed). Declare loop: false, 'source', or { start, end } in sample frames to review re-encoding.");
        }
        const result = convertAsset(audioRegistry, {
            source,
            format: "snes.brr",
            options: { loop: options.loop, padding: options.padding },
        });
        output = {
            ...result.outputs.brr,
            metadata: {
                ...result.outputs.brr.metadata,
                nativePreserved: false,
                fidelity: result.fidelity.kind,
            },
        };
    }
    if (options.startByte !== undefined) {
        const fullByteLength = options.fullByteLength ?? native?.length;
        if (!Number.isSafeInteger(fullByteLength) || output.bytes.length !== fullByteLength) {
            throw new Error("Split BRR editing requires the exact fullByteLength; resize the complete stream and repair both bank slices before changing its length.");
        }
    }
    return { primaryOutput: "brr", outputs: { brr: output } };
}
/**
 * Select the ROM-owned part of a verified stream after decoding the complete WAVE.
 * A bank split may occur inside a nine-byte BRR block, so slices are not decoded alone.
 * @param brr Complete native BRR stream.
 * @param options Half-open byte slice in that stream.
 * @returns Owned bytes for the selected ROM bank span.
 */
export function sliceBrrSegment(brr, options) {
    const { startByte, byteLength } = options;
    if (typeof startByte !== "number" || !Number.isSafeInteger(startByte) || startByte < 0) {
        throw new Error("BRR segment startByte must be a non-negative integer.");
    }
    if (typeof byteLength !== "number" || !Number.isSafeInteger(byteLength) || byteLength < 1) {
        throw new Error("BRR segment byteLength must be a positive integer.");
    }
    if (startByte + byteLength > brr.length) {
        throw new Error("BRR segment extends beyond the authored block stream.");
    }
    return brr.slice(startByte, startByte + byteLength);
}
/**
 * Convert native 4bpp group indexes to the game's 24-byte interleaved rows.
 * Only zero and the five colors of the selected actor group are representable;
 * native source colors 6/7 both render transparent and cannot be reconstructed.
 * @param planar Native 4bpp tiles.
 * @param group Actor palette group, 0 through 2.
 * @returns Interleaved 3bpp rows.
 */
export function encodeActor3bpp(planar, group) {
    if (!Number.isInteger(group) || group < 0 || group > 2) {
        throw new Error("actor group must be 0..2.");
    }
    const tiles = decodePlanarTiles(planar, 4);
    const native = tiles.map((tile, tileIndex) => tile.map((row, y) => row.map((pixel, x) => {
        if (pixel !== 0 && (pixel < group * 5 + 1 || pixel > group * 5 + 5)) {
            throw new Error(`Actor tile ${tileIndex} pixel ${x},${y}: palette index ${pixel} is outside group ${group}.`);
        }
        return pixel === 0 ? 0 : pixel - group * 5;
    })));
    return encodeActor3bppNative(native);
}
/**
 * Decode native interleaved rows to source indexes 0..7, retaining 0/6/7 separately.
 * @param bytes Interleaved 3bpp tiles.
 * @returns Tile, row, and pixel indexes.
 */
export function decodeActor3bppNative(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.length % 24) {
        throw new Error("Actor stream requires complete 24-byte tiles.");
    }
    return Array.from({ length: bytes.length / 24 }, (_, tileIndex) => Array.from({ length: 8 }, (_row, y) => Array.from({ length: 8 }, (_column, x) => {
        const offset = tileIndex * 24 + y * 3;
        const bit = 7 - x;
        return (((bytes[offset] >>> bit) & 1) |
            (((bytes[offset + 1] >>> bit) & 1) << 1) |
            (((bytes[offset + 2] >>> bit) & 1) << 2));
    })));
}
/**
 * Re-encode native source indexes exactly, including transparent aliases 6 and 7.
 * @param tiles Native 3bpp indexes.
 * @returns Interleaved 3bpp rows.
 */
export function encodeActor3bppNative(tiles) {
    const bytes = new Uint8Array(tiles.length * 24);
    tiles.forEach((tile, tileIndex) => {
        if (tile.length !== 8) {
            throw new Error(`Actor tile ${tileIndex} needs eight rows.`);
        }
        tile.forEach((row, y) => {
            if (row.length !== 8) {
                throw new Error(`Actor tile ${tileIndex} row ${y} needs eight pixels.`);
            }
            row.forEach((color, x) => {
                if (!Number.isInteger(color) || color < 0 || color > 7) {
                    throw new Error(`Actor tile ${tileIndex} pixel ${x},${y} needs a 3bpp index.`);
                }
                for (let plane = 0; plane < 3; plane++) {
                    bytes[tileIndex * 24 + y * 3 + plane] |= ((color >>> plane) & 1) << (7 - x);
                }
            });
        });
    });
    return bytes;
}
/** Indexed PNGs in native tile order preserve all eight source indexes. */
export const SOM_PACKED_3BPP_FORMAT = "som.tile.packed3bpp";
/** Read an 8x8 tile grid in row-major order within its allocated tile count. */
export function convertSomPacked3bpp(source, expectedTiles) {
    const png = readAssetPng(source.bytes);
    if (png.colorType !== 3) {
        throw new Error("Packed 3bpp tiles require an indexed PNG.");
    }
    const image = png.toIndexed({ copy: false });
    const { width, height, indexes } = image;
    if (width % 8 || height % 8) {
        throw new Error("Packed 3bpp images require complete 8x8 tiles.");
    }
    const tileCount = (width * height) / 64;
    if (tileCount !== expectedTiles) {
        throw new Error(`Packed 3bpp image has ${tileCount} tiles. Set tiles to the allocated count and keep the canvas within it.`);
    }
    const columns = width / 8;
    const tiles = Array.from({ length: tileCount }, (_, tile) => {
        const first = Math.floor(tile / columns) * 8 * width + (tile % columns) * 8;
        return Array.from({ length: 8 }, (_value, row) => {
            const start = first + row * width;
            return Array.from(indexes.subarray(start, start + 8));
        });
    });
    return { image, bytes: encodeActor3bppNative(tiles) };
}
/**
 * Decode authored tiles to 4bpp group indexes, refusing lossy 6/7 aliases.
 * @param bytes Interleaved 3bpp tiles.
 * @param group Actor palette group, 0 through 2.
 * @returns Native 4bpp tiles.
 */
export function decodeActor3bpp(bytes, group) {
    if (!Number.isInteger(group) || group < 0 || group > 2) {
        throw new Error("actor group must be 0..2.");
    }
    const tiles = decodeActor3bppNative(bytes).map((tile) => tile.map((row) => row.map((color) => {
        if (color >= 6) {
            throw new Error("Actor source color 6/7 has no unique 4bpp inverse.");
        }
        return color === 0 ? 0 : color + group * 5;
    })));
    return encodePlanarTiles(tiles, 4);
}
/** Reviewed forest title traversal: bottom block rows, TL/BL/BR/TR within each block. */
export const somTitleLayout = Object.freeze({
    tileOrder: "blocks",
    blockSize: [2, 2],
    blockOrder: "row-major",
    blockRows: "bottom-to-top",
    withinBlock: "tl-bl-br-tr",
});
/**
 * Group is game metadata; native PNG conversion handles palette and tile layout.
 * @param options Actor options, including `group`.
 * @returns Options without `group`.
 */
const imageOptions = (options) => {
    const { group, ...rest } = options;
    if (typeof group !== "number" || !Number.isInteger(group) || group < 0 || group > 2) {
        throw new Error("actor group must be 0..2.");
    }
    return rest;
};
/** Check authored field boundaries against the cursor used by the native sprite reader. */
function bodyFrameValidator(borrowedCollision) {
    return {
        id: borrowedCollision ? "som.body-frame.borrowed-collision" : "som.body-frame",
        validate(bytes, fields) {
            // One stored frame borrows the two collision bytes at the next frame's start.
            // The decoder needs their extent only. Their values and ownership belong to the neighbor.
            const input = borrowedCollision ? new Uint8Array(bytes.length + 2) : bytes;
            if (borrowedCollision) {
                input.set(bytes);
            }
            const frame = decodeBodyFrame(input);
            const tiles = fields.get("tile_words") ?? fields.get("tile_offsets");
            const blocks = fields.get("block_offsets");
            const collision = fields.get("collision_bytes");
            const blockStart = frame.coordinateOffsets[0].y;
            if (fields.get("header")?.offset !== 0 ||
                fields.get("header")?.size !== 1 ||
                tiles?.offset !== 1 ||
                tiles.size !== blockStart - 1) {
                throw new Error("Stored tile words must end exactly where the native reader finishes the last block's tiles.");
            }
            if (blocks?.offset !== blockStart || blocks.size !== frame.groups * 2) {
                throw new Error("Block coordinates must supply one Y/X pair per header group.");
            }
            const tail = frame.collisionBytes.length;
            if (borrowedCollision) {
                if (tail !== 2 || collision || blockStart + blocks.size !== bytes.length) {
                    throw new Error("Expected two collision bytes owned by the following frame.");
                }
            }
            else if (tail === 0
                ? collision !== undefined
                : collision?.size !== tail || collision.offset !== bytes.length - tail) {
                throw new Error("Collision field must match the presence and width in the frame header.");
            }
        },
    };
}
/** Install native SoM policy with independently registered source representations, including future editor codecs. */
export function createSomAssetPlugin(sourceCodecs = indexedSourceCodecs()) {
    return definePlugin({
        manifest: {
            id: "som.assets",
            name: "Secret of Mana assets",
            version: "1.0.0",
            apiVersion: PLUGIN_API_VERSION,
            requires: [{ pluginId: "uttori.snes", version: "1.0.0" }],
        },
        async activate(context) {
            context.registerAssetFormat(bootNightTilesFormat);
            context.registerAssetFormat(titleForestFormat);
            context.registerAssetFormat(bootPaletteFormat);
            context.registerAssetFormat(bootTilemapFormat);
            context.registerAssetFormat(bootAssemblyFormat(await createBootEnvironment()));
            context.registerDataTypeValidator(bodyFrameValidator(false));
            context.registerDataTypeValidator(bodyFrameValidator(true));
            context.registerAssetFormat({
                id: "som.wave",
                version: "1.0.0",
                targets: ["snes.sfc"],
                optionSchema: {
                    table: {
                        summary: "Game lookup table layout, selecting sample count, units and encoding.",
                    },
                    anchors: { summary: "Named byte offsets for labels inside the selected table." },
                },
                convert: convertSomWave,
            });
            context.registerAssetFormat({
                id: "som.dialogue.script",
                version: "1.0.0",
                targets: ["snes.sfc"],
                resourcePaths: (options) => (typeof options.layout === "string" ? [options.layout] : []),
                convert: convertSomDialogueScript,
            });
            context.registerAssetFormat({
                id: "som.room",
                version: "1.0.0",
                targets: ["snes.sfc"],
                resourcePaths: (options) => (typeof options.preview === "string" ? [options.preview] : []),
                resourceDependencies: (_source, options, resources) => {
                    const preview = options.preview;
                    if (typeof preview !== "string" || !Object.hasOwn(resources, preview)) {
                        return [];
                    }
                    // Reuse the one tileset key already resolved in this snapshot on subsequent passes.
                    const path = Object.keys(resources).find((key) => key !== preview) ??
                        roomPreviewTilesetsPath(resources[preview].bytes);
                    // The preview sidecar owns the relative path, including when its assembly include moves.
                    return path
                        ? [{ key: path, path, relativeTo: preview, mediaType: "application/json" }]
                        : [];
                },
                convert: convertRoomAsset,
            });
            context.registerAssetFormat({
                id: "som.world.packed-tiles",
                version: "1.0.0",
                targets: ["snes.sfc"],
                optionSchema: {
                    tiles: { summary: "Number of allocated 8x8 tiles, up to 256." },
                    paletteGroups: {
                        summary: "Use per-tile for the flight atlas to emit its palette selectors.",
                    },
                },
                convert: convertPackedWorldTiles,
            });
            context.registerAssetFormat({
                id: "som.world.rows",
                version: "1.0.0",
                targets: ["snes.sfc"],
                resourcePaths: (options) => (typeof options.layout === "string" ? [options.layout] : []),
                optionSchema: { layout: { summary: "Native bank capacities and shared-row ranges." } },
                convert: convertWorldRows,
            });
            context.registerAssetFormat({
                id: "som.world.overview-colors",
                version: "1.0.0",
                targets: ["snes.sfc"],
                optionSchema: {
                    tiles: { summary: "Extracted indexed 512 x 512 world tile grid for preview." },
                },
                resourcePaths: (options) => (typeof options.tiles === "string" ? [options.tiles] : []),
                convert: convertWorldOverviewColors,
            });
            context.registerAssetFormat({
                id: "som.palette.bgr555",
                version: "1.1.0",
                resourceDependencies: (source, options, resources) => somSourceDependencies(source, options, resources, sourceCodecs),
                targets: ["snes.sfc"],
                convert(source, options, resources) {
                    if (source.mediaType !== "application/json" || typeof options.palette !== "string") {
                        throw new Error("SoM palette asset requires a JSON catalogue and palette address.");
                    }
                    // Palette views can share trailing ROM words. Emit one bounded owner for each
                    // physical span while retaining both complete display palettes in the catalogue.
                    for (const name of ["wordOffset", "wordCount"]) {
                        if (options[name] !== undefined && typeof options[name] !== "number") {
                            throw new Error(`SoM palette ${name} must be a number.`);
                        }
                    }
                    const bytes = spritePaletteBytes(effectiveSomSourcePalette(parseSpritePaletteCatalog(source.bytes), options, resources, undefined, sourceCodecs), options.palette, {
                        wordOffset: typeof options.wordOffset === "number" ? options.wordOffset : undefined,
                        wordCount: typeof options.wordCount === "number" ? options.wordCount : undefined,
                    });
                    return { primaryOutput: "palette", outputs: { palette: { bytes } } };
                },
            });
            context.registerAssetFormat({
                id: "som.boss.graphics",
                version: "1.2.0",
                sourceRepresentations: sourceCodecs.representations(),
                resourceDependencies: (source, options, resources) => somSourceDependencies(source, options, resources, sourceCodecs),
                targets: ["snes.sfc"],
                resourcePaths: (options) => [options.layout, options.palettes, options.native].filter((path) => typeof path === "string"),
                convert: (source, options, resources) => convertBossImage(source, options, resources, sourceCodecs),
            });
            context.registerAssetFormat({
                id: "som.sprite.frames",
                version: "1.2.0",
                sourceRepresentations: sourceCodecs.representations(),
                resourceDependencies: (source, options, resources) => somSourceDependencies(source, options, resources, sourceCodecs),
                targets: ["snes.sfc"],
                resourcePaths: (options) => [options.layout, options.palettes].filter((path) => typeof path === "string"),
                convert(source, options, resources) {
                    // An omitted selector owns the whole contiguous atlas; gaps require an explicit selection.
                    const catalog = readSpritePaletteCatalog(options, resources);
                    // Existing PNG declarations keep their selection-scoped validation. Authoring bindings require
                    // complete inventory reconciliation so an unsupported edit cannot hide in an unselected owner.
                    const normalized = options.sourceBinding !== undefined || options.paletteSources !== undefined
                        ? normalizeSomSource(source, options, resources, catalog, sourceCodecs)
                        : { source, layout: readFrameLayout(options, resources), catalog };
                    const tiles = encodeFrameAtlas(normalized.source, normalized.layout, readFrameAtlasSelection(options), normalized.catalog);
                    return { primaryOutput: "tiles", outputs: { tiles: { bytes: tiles } } };
                },
            });
            context.registerAssetFormat({
                id: "som.font.1bpp",
                version: "1.0.0",
                targets: ["snes.sfc"],
                convert(source, options) {
                    const { bytes } = convertSomFont(source, options);
                    return { primaryOutput: "glyphs", outputs: { glyphs: { bytes } } };
                },
            });
            context.registerAssetFormat({
                id: SOM_PACKED_3BPP_FORMAT,
                version: "1.0.0",
                targets: ["snes.sfc"],
                convert(source, options) {
                    const { bytes } = convertSomPacked3bpp(source, options.tiles);
                    return { primaryOutput: "tiles", outputs: { tiles: { bytes } } };
                },
            });
            context.registerAssetFormat({
                id: "som.tile.actor3bpp",
                version: "1.0.0",
                targets: ["snes.sfc"],
                resourcePaths: (options) => {
                    const palette = options.palette;
                    return typeof palette === "string" && palette !== "embedded" && palette !== "auto"
                        ? [palette]
                        : [];
                },
                convert(source, options, resources) {
                    const converted = convertAsset(registry, {
                        source,
                        format: "snes.tile.4bpp",
                        options: imageOptions(options),
                        resources,
                    });
                    const native = converted.outputs.tiles.bytes;
                    const group = options.group;
                    if (typeof group !== "number") {
                        throw new Error("actor group must be 0..2.");
                    }
                    const packed = encodeActor3bpp(native, group);
                    const decoded = decodeActor3bpp(packed, group);
                    if (decoded.length !== native.length ||
                        decoded.some((byte, index) => byte !== native[index])) {
                        throw new Error("Actor conversion failed exact inverse verification.");
                    }
                    return {
                        primaryOutput: "tiles",
                        outputs: {
                            tiles: { bytes: packed },
                            tilemap: { bytes: converted.outputs.tilemap.bytes },
                            palette: { bytes: converted.outputs.palette.bytes },
                        },
                    };
                },
            });
            context.registerAssetFormat({
                id: "som.brr.pcm",
                version: "1.0.0",
                targets: ["snes.sfc"],
                convert: convertBrrWave,
            });
            context.registerAssetFormat({
                id: "som.brr.segment",
                version: "1.0.0",
                targets: ["snes.sfc"],
                convert(source, options) {
                    const brr = convertBrrWave(source, options).outputs.brr;
                    // The violin stream crosses a ROM bank inside one nine-byte BRR block.
                    // Slice only after native encoding so both banks share one editable source.
                    return {
                        primaryOutput: "brr",
                        outputs: { brr: { ...brr, bytes: sliceBrrSegment(brr.bytes, options) } },
                    };
                },
            });
            context.registerAssetTransform({
                id: "som.boss.tilemap",
                version: "1.0.0",
                targets: ["snes.sfc"],
                optionSchema: {
                    size: { type: "integer", minimum: 1, maximum: 65535 },
                    tag: { type: "integer", minimum: 0, maximum: 255 },
                },
                encode: (bytes, options) => {
                    if (bytes.length !== options.size) {
                        throw new Error("Boss tilemap size mismatch.");
                    }
                    return encodeBossTilemap(bytes, options.tag === undefined ? 1 : Number(options.tag));
                },
                decode: (bytes, options, maxOutputBytes) => {
                    const size = Number(options.size);
                    if (size > maxOutputBytes) {
                        throw new Error("Boss tilemap exceeds output limit.");
                    }
                    const result = decodeBossTilemap(bytes, size);
                    if (result.consumed !== bytes.length) {
                        throw new Error("Trailing bytes after boss tilemap.");
                    }
                    return result.data;
                },
            });
            context.registerAssetTransform({
                id: "som.world.rle",
                version: "1.0.0",
                targets: ["snes.sfc"],
                optionSchema: { size: { type: "integer", minimum: 1, maximum: 65536 } },
                encode: (bytes, options) => {
                    const size = typeof options.size === "number" ? options.size : 512;
                    if (bytes.length !== size) {
                        throw new Error("World row size mismatch.");
                    }
                    return encodeWorldRow(bytes);
                },
                decode: (bytes, options, maxOutputBytes) => {
                    const size = typeof options.size === "number" ? options.size : 512;
                    if (size > maxOutputBytes) {
                        throw new Error("World row exceeds output limit.");
                    }
                    const result = decodeWorldRow(bytes, size);
                    if (result.consumed !== bytes.length) {
                        throw new Error("Trailing bytes after world row.");
                    }
                    return result.data;
                },
            });
            context.registerAssetTransform({
                id: "som.lz",
                version: "1.0.0",
                targets: ["snes.sfc"],
                optionSchema: {
                    mode: { type: "enum", enum: ["auto", 0, 1, 2, 3, 4, 5] },
                    unusedHeaderByte: { type: "integer", minimum: 0, maximum: 255 },
                    tokenPlan: { type: "string", resource: true },
                },
                validateOptions: ({ tokenPlan, ...options }) => {
                    if (tokenPlan !== undefined && Object.keys(options).length > 0) {
                        throw new Error("The LZ token plan supplies its own mode and header byte.");
                    }
                    compressSomLz(new Uint8Array(), options);
                },
                encode: (bytes, options, resources) => {
                    if (typeof options.tokenPlan === "string") {
                        const plan = resources?.[options.tokenPlan];
                        if (!plan) {
                            throw new Error("Missing LZ token plan.");
                        }
                        return compressSomLzWithTokens(bytes, plan.bytes);
                    }
                    return compressSomLz(bytes, options);
                },
                decode: (bytes, options, maxOutputBytes) => {
                    const result = decompressSomLz(bytes, 0, maxOutputBytes);
                    // A token plan reserves its original ROM slot even when an edited stream compresses shorter.
                    const padding = bytes.subarray(result.compressedBytes);
                    if (padding.length &&
                        (options.tokenPlan === undefined || padding.some((value) => value !== 0))) {
                        throw new Error("Trailing bytes after SoM LZ stream.");
                    }
                    return result.data;
                },
            });
        },
    });
}
export default createSomAssetPlugin();
//# sourceMappingURL=assembly.js.map