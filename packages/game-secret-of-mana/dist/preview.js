import { createHash } from "node:crypto";
import { decodeBrrPcm, readPcmAudio, waveImporter, writePcmWave } from "#assets/audio";
import { readAssetPng } from "#assets/image";
import { rgbaNativePng, rgbaPreviewPng, samplePlotPng, waveformPreviewPng } from "#assets/preview";
import { encodeInspectedFrameSegment, encodeInspectedFrameSegments, frameAtlasSegmentOrder, inspectFrameAtlas, readFrameAtlasSelection, readFrameLayout, } from "#assets/secret-of-mana/som-frame-atlas";
import { convertRoomAsset, parseRoomAsset, parseRoomPreview, renderRoomAsset, } from "#assets/secret-of-mana/som-room-assets";
import { effectiveSomSourcePalette, normalizeSomSource } from "#assets/secret-of-mana/som-source";
import { parseSpritePaletteCatalog, readSpritePaletteCatalog, spritePaletteBytes, spritePalettePreview, } from "#assets/secret-of-mana/som-sprite-palettes";
import { convertBossImage, convertBrrWave, convertSomPacked3bpp, sliceBrrSegment, SOM_PACKED_3BPP_FORMAT, } from "./assembly.js";
import { convertSomFont } from "./font.js";
import { titleForestFormat } from "./title-forest.js";
import { convertSomWave } from "./wave.js";
import { convertPackedWorldTiles, convertWorldRows } from "./world-assets.js";
import { composeWorldOverview, convertWorldOverviewColors, readWorldOverviewTileIds, WORLD_OVERVIEW_SIDE, worldOverviewRgba, } from "./world-overview.js";
/** Preview a native-order boss sheet after validating its full compressed ROM output. */
function convertBossSheetPreview(input) {
    const { outputs, primaryOutput } = convertBossImage(input.source, input.options, input.resources);
    if (input.output !== undefined && input.output !== primaryOutput) {
        throw new Error(`Asset format '${input.format}' has no output '${input.output}'.`);
    }
    const { width, height, rgba } = readAssetPng(input.source.bytes).toRGBA();
    const composedPngBase64 = Buffer.from(input.source.bytes).toString("base64");
    return {
        kind: "image",
        sourceBytes: input.source.bytes.length,
        encodedBytes: outputs.graphics.bytes.length,
        format: input.format,
        output: primaryOutput,
        thumbnailPngBase64: Buffer.from(rgbaPreviewPng(rgba, width, height, 192)).toString("base64"),
        composedPngBase64,
        storagePngBase64: composedPngBase64,
    };
}
/**
 * Preview the authored frame arrangement while validating the same source tiles as assembly.
 * @param input Resolved source and sidecars from the editor.
 * @returns Display PNG and the validated native byte count.
 */
function convertSomFramePreview(input) {
    if (input.format === "som.boss.graphics" && !input.options.layout) {
        return convertBossSheetPreview(input);
    }
    let layout = readFrameLayout(input.options, input.resources);
    let catalog = readSpritePaletteCatalog(input.options, input.resources);
    let source = input.source;
    if (input.options.sourceBinding !== undefined || input.options.paletteSources !== undefined) {
        const normalized = normalizeSomSource(source, input.options, input.resources, catalog);
        source = normalized.source;
        layout = normalized.layout;
        catalog = normalized.catalog;
    }
    const selection = readFrameAtlasSelection(input.options);
    if (input.format === "som.boss.graphics" && typeof selection !== "string") {
        throw new Error("Frame atlas preview requires a segment name.");
    }
    const named = typeof selection === "string";
    const inspected = inspectFrameAtlas(source, layout, catalog, {
        segmentName: named ? selection : undefined,
        whole: !named,
    });
    const segments = named ? [selection] : frameAtlasSegmentOrder(layout, selection);
    let encodedBytes;
    let output;
    if (input.format === "som.boss.graphics") {
        const result = convertBossImage(input.source, input.options, input.resources);
        encodedBytes = result.outputs.graphics.bytes.length;
        output = "graphics";
    }
    else {
        if (named) {
            encodedBytes = encodeInspectedFrameSegment(inspected, selection).length;
        }
        else {
            encodedBytes = encodeInspectedFrameSegments(inspected, segments).length;
        }
        output = "tiles";
    }
    if (input.output !== undefined && input.output !== output) {
        throw new Error(`Asset format '${input.format}' has no output '${input.output}'.`);
    }
    const image = inspected.image;
    const rgba = new Uint8Array(image.width * image.height * 4);
    for (let pixel = 0; pixel < image.indexes.length; pixel++) {
        const colorIndex = image.indexes[pixel];
        const color = colorIndex >= 0 && colorIndex < image.palette.length ? image.palette[colorIndex] : undefined;
        if (!color) {
            throw new Error(`Frame atlas pixel ${pixel} has no palette color.`);
        }
        rgba.set(color, pixel * 4);
    }
    const paletteIds = [
        ...new Set(segments.map((name) => layout.paletteRefs[layout.segments[name].palette])),
    ];
    const palettes = paletteIds.map((paletteId) => {
        const palette = Object.hasOwn(catalog.palettes, paletteId)
            ? catalog.palettes[paletteId]
            : undefined;
        if (!palette) {
            throw new Error(`Unknown sprite palette ${paletteId}.`);
        }
        return { paletteId, paletteRomAddress: palette.romAddress, paletteUsers: palette.users };
    });
    // Preserve the single-palette metadata contract; combined spans also expose every palette user.
    const primaryPalette = palettes[0];
    return {
        kind: "image",
        sourceBytes: input.source.bytes.length,
        encodedBytes,
        format: input.format,
        output,
        metadata: {
            segment: named ? selection : undefined,
            segments,
            ...primaryPalette,
            palettes,
        },
        thumbnailPngBase64: Buffer.from(rgbaPreviewPng(rgba, image.width, image.height, 192)).toString("base64"),
        // The source PNG already carries the grid, frame labels and full native tile strip.
        composedPngBase64: Buffer.from(source.bytes).toString("base64"),
    };
}
/**
 * Preview one shared ROM palette with native 8x8 swatches and its exact encoded size.
 * @param input Catalogue source and selected address.
 * @returns BGR555 metadata and a magnifiable swatch PNG.
 */
function convertSomPalettePreview(input) {
    const id = input.options.palette;
    if (input.source.mediaType !== "application/json" || typeof id !== "string") {
        throw new Error("SoM palette preview requires a JSON catalogue and palette address.");
    }
    if (input.output !== undefined && input.output !== "palette") {
        throw new Error(`Asset format '${input.format}' has no output '${input.output}'.`);
    }
    const catalog = effectiveSomSourcePalette(parseSpritePaletteCatalog(input.source.bytes), input.options, input.resources);
    const bytes = spritePaletteBytes(catalog, id);
    const preview = spritePalettePreview(catalog, id);
    const png = Buffer.from(rgbaPreviewPng(preview.rgba, preview.width, preview.height));
    const palette = catalog.palettes[id];
    return {
        kind: "image",
        sourceBytes: input.source.bytes.length,
        encodedBytes: bytes.length,
        format: input.format,
        output: "palette",
        metadata: {
            paletteId: id,
            paletteRomAddress: palette.romAddress,
            paletteUsers: palette.users,
            previewWidth: preview.width,
        },
        thumbnailPngBase64: png.toString("base64"),
        composedPngBase64: png.toString("base64"),
    };
}
/**
 * Render current room placements after checking every encoded section.
 * @param input Editable room JSON, selected section and captured preview-resource dependency.
 * @returns Native-scale image preview with the selected section's encoded byte count.
 */
function convertSomRoomPreview(input) {
    const converted = convertRoomAsset(input.source, input.options);
    const output = input.output ?? converted.primaryOutput;
    if (!Object.hasOwn(converted.outputs, output)) {
        throw new Error(`Unknown room output '${output}'.`);
    }
    const resourcePath = input.options.preview;
    const room = parseRoomAsset(input.source);
    // Detached words and incomplete or empty placements have bytes to inspect without a composable background.
    if (output === "storedTriggers" ||
        room.assemblyStorage ||
        (!resourcePath && !room.pieces.length)) {
        return {
            kind: "binary",
            format: input.format,
            output,
            sourceBytes: input.source.bytes.length,
            encodedBytes: converted.outputs[output].bytes.length,
            metadata: { room: room.id, name: room.name, section: output },
        };
    }
    const resource = typeof resourcePath === "string" && Object.hasOwn(input.resources, resourcePath)
        ? input.resources[resourcePath]
        : undefined;
    if (!resource) {
        throw new Error("Room preview requires its shared preview JSON resource.");
    }
    if (resource.mediaType !== "application/json") {
        throw new Error("Room preview resource must be JSON.");
    }
    const parsed = parseRoomPreview(resource.bytes, {
        readTilesets(path) {
            const shared = Object.hasOwn(input.resources, path) ? input.resources[path] : undefined;
            if (shared && shared.mediaType !== "application/json") {
                throw new Error(`Shared room tilesets '${path}' must be JSON.`);
            }
            return shared?.bytes;
        },
        hashTilesets: (json) => createHash("sha256").update(json).digest("hex"),
    });
    const preview = renderRoomAsset(room, parsed, { layer: input.options.layer });
    return {
        kind: "image",
        sourceBytes: input.source.bytes.length,
        encodedBytes: converted.outputs[output].bytes.length,
        format: input.format,
        output,
        metadata: {
            room: room.id,
            name: room.name,
            width: preview.width,
            height: preview.height,
            activePieces: preview.activePieces,
            tileset: preview.tileset,
            limitation: preview.limitation,
        },
        thumbnailPngBase64: Buffer.from(rgbaPreviewPng(preview.rgba, preview.width, preview.height, 192)).toString("base64"),
        composedPngBase64: Buffer.from(rgbaNativePng(preview.rgba, preview.width, preview.height)).toString("base64"),
    };
}
/**
 * Preview the playable source and verified native BRR stream used by the SoM plugin.
 * Segment playback uses the complete stream because a bank split can cut through a BRR block.
 * @param input Authored WAVE and literal segment options, when present.
 * @returns Full-stream audio with the selected ROM byte count.
 */
function convertSomBrrPreview(input) {
    if (input.output !== undefined && input.output !== "brr") {
        throw new Error(`Asset format '${input.format}' has no output '${input.output}'.`);
    }
    const converted = convertBrrWave(input.source, input.options).outputs.brr;
    const native = converted.bytes;
    const sourceAudio = readPcmAudio(waveImporter.import(input.source).value);
    const segment = input.format === "som.brr.segment";
    const selected = segment ? sliceBrrSegment(native, input.options) : native;
    const decoded = decodeBrrPcm(native);
    const metadata = { ...converted.metadata, previewScope: "full-stream" };
    if (segment) {
        metadata.segmentStartByte = input.options.startByte;
        metadata.segmentByteLength = selected.length;
        metadata.fullStreamBytes = native.length;
    }
    return {
        kind: "audio",
        sourceBytes: input.source.bytes.length,
        encodedBytes: selected.length,
        format: input.format,
        output: "brr",
        metadata,
        waveformPngBase64: Buffer.from(waveformPreviewPng(sourceAudio.samples)).toString("base64"),
        sourceWavBase64: Buffer.from(input.source.bytes).toString("base64"),
        decodedWavBase64: Buffer.from(writePcmWave(decoded, sourceAudio.sampleRate)).toString("base64"),
    };
}
/** Render current swatch colors against the same extracted tile IDs used by the game. */
function convertWorldOverviewPreview(input) {
    const { primaryOutput, outputs } = convertWorldOverviewColors(input.source);
    if (input.output !== undefined && input.output !== primaryOutput) {
        throw new Error(`Asset format '${input.format}' has no output '${input.output}'.`);
    }
    const tilesPath = input.options.tiles;
    if (typeof tilesPath !== "string" || !Object.hasOwn(input.resources, tilesPath)) {
        throw new Error("Flammie overview preview requires the extracted world tile grid.");
    }
    const colors = outputs.colors.bytes;
    const tiles = readWorldOverviewTileIds(input.resources[tilesPath]);
    const rgba = worldOverviewRgba(composeWorldOverview(tiles, colors));
    const size = WORLD_OVERVIEW_SIDE;
    return {
        kind: "image",
        sourceBytes: input.source.bytes.length,
        encodedBytes: colors.length,
        format: input.format,
        output: primaryOutput,
        metadata: { width: size, height: size, name: "Flammie world overview" },
        thumbnailPngBase64: Buffer.from(rgbaPreviewPng(rgba, size, size, 192)).toString("base64"),
        composedPngBase64: Buffer.from(rgbaNativePng(rgba, size, size)).toString("base64"),
    };
}
/** Display the authored indexed image after validating the selected native output. */
function convertSourceImagePreview(input) {
    let converted;
    if (input.format === titleForestFormat.id) {
        converted = titleForestFormat.convert(input.source, input.options, input.resources);
    }
    else if (input.format === "som.world.rows") {
        converted = convertWorldRows(input.source, input.options, input.resources);
    }
    else {
        converted = convertPackedWorldTiles(input.source, input.options);
    }
    const selected = input.output ?? converted.primaryOutput;
    if (!Object.hasOwn(converted.outputs, selected)) {
        throw new Error(`Asset format '${input.format}' has no output '${selected}'.`);
    }
    const { rgba, width, height } = readAssetPng(input.source.bytes).toRGBA({ copy: false });
    return {
        kind: "image",
        format: input.format,
        sourceBytes: input.source.bytes.length,
        encodedBytes: converted.outputs[selected].bytes.length,
        output: selected,
        metadata: { width, height },
        thumbnailPngBase64: Buffer.from(rgbaPreviewPng(rgba, width, height, 192)).toString("base64"),
        composedPngBase64: Buffer.from(input.source.bytes).toString("base64"),
    };
}
/** Display the source palette so distinct transparent indexes remain editable. */
function convertSomIndexedImagePreview(input) {
    const font = input.format === "som.font.1bpp";
    const output = font ? "glyphs" : "tiles";
    if (input.output !== undefined && input.output !== output) {
        throw new Error(`Asset format '${input.format}' has no output '${input.output}'.`);
    }
    const { image, bytes } = font
        ? convertSomFont(input.source, input.options)
        : convertSomPacked3bpp(input.source, input.options.tiles);
    const { width, height, indexes, palette } = image;
    const rgba = new Uint8Array(indexes.length * 4);
    for (let pixel = 0; pixel < indexes.length; pixel++) {
        rgba.set(palette[indexes[pixel]], pixel * 4);
    }
    const composed = Buffer.from(rgbaNativePng(rgba, width, height)).toString("base64");
    return {
        kind: "image",
        sourceBytes: input.source.bytes.length,
        encodedBytes: bytes.length,
        format: input.format,
        output,
        metadata: font
            ? { width, height }
            : {
                width,
                height,
                tiles: bytes.length / 24,
                bytesPerTile: 24,
                palette: "Native source indexes 0-7. Display colors come from the PNG.",
            },
        thumbnailPngBase64: Buffer.from(rgbaPreviewPng(rgba, width, height, 192)).toString("base64"),
        composedPngBase64: composed,
        storagePngBase64: composed,
    };
}
/** Plot decoded samples in the units used by the selected game reader. */
function convertSomWavePreview(input) {
    const wave = convertSomWave(input.source, input.options);
    if (input.output !== undefined && input.output !== wave.primaryOutput) {
        throw new Error(`Unknown wave output '${input.output}'.`);
    }
    const png = samplePlotPng(wave.samples, wave.minimum, wave.maximum);
    const base64 = Buffer.from(png).toString("base64");
    return {
        kind: "image",
        format: input.format,
        output: wave.primaryOutput,
        sourceBytes: input.source.bytes.length,
        encodedBytes: wave.outputs.table.bytes.length,
        metadata: { plotCaption: wave.caption },
        thumbnailPngBase64: base64,
        composedPngBase64: base64,
    };
}
/** Game previews validate through the same portable codecs as assembly without publishing files. */
export const somPreviewAdapters = Object.freeze([
    { formats: ["som.wave"], convert: convertSomWavePreview },
    { formats: ["som.room"], convert: convertSomRoomPreview },
    {
        formats: ["som.world.rows", "som.world.packed-tiles", titleForestFormat.id],
        convert: convertSourceImagePreview,
    },
    { formats: ["som.world.overview-colors"], convert: convertWorldOverviewPreview },
    { formats: ["som.brr.pcm", "som.brr.segment"], convert: convertSomBrrPreview },
    { formats: ["som.palette.bgr555"], convert: convertSomPalettePreview },
    { formats: ["som.sprite.frames", "som.boss.graphics"], convert: convertSomFramePreview },
    { formats: [SOM_PACKED_3BPP_FORMAT, "som.font.1bpp"], convert: convertSomIndexedImagePreview },
]);
//# sourceMappingURL=preview.js.map