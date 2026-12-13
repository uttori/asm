import { readAssetPng } from "#assets/image";
import { encodeWorldRow } from "#assets/secret-of-mana/som-world-rle";
import { readWorldOverviewTileIds, WORLD_TILE_SIDE } from "./world-overview.js";
/** Pack rows of eight pixels low nibble first. A flight tile has one shared palette selector. */
export function convertPackedWorldTiles(source, options) {
    if (options.paletteGroups !== undefined && options.paletteGroups !== "per-tile") {
        throw new Error("Unknown packed world tile paletteGroups option.");
    }
    const png = readAssetPng(source.bytes);
    if (png.colorType !== 3) {
        throw new Error("Packed world tiles require an indexed PNG.");
    }
    const { width, height, indexes } = png.toIndexed({ copy: false });
    const count = (width * height) / 64;
    if (width % 8 || height % 8 || count > 256 || count !== options.tiles) {
        throw new Error("Packed world tiles require the declared number of complete 8x8 tiles.");
    }
    const tiles = new Uint8Array(count * 32);
    const selectors = new Uint8Array(Math.ceil(count / 2));
    const columns = width / 8;
    for (let tile = 0; tile < count; tile++) {
        const start = Math.floor(tile / columns) * 8 * width + (tile % columns) * 8;
        const group = indexes[start] >> 4;
        if (group && options.paletteGroups !== "per-tile") {
            throw new Error("Reveal tiles must use palette indexes 0-15.");
        }
        // The day/night loader initializes visible colors in groups 0-14.
        if (group === 15) {
            throw new Error("World tile palette group 15 has no flight palette.");
        }
        selectors[tile >> 1] |= group << ((tile % 2) * 4);
        for (let y = 0; y < 8; y++) {
            for (let x = 0; x < 8; x += 2) {
                const first = indexes[start + y * width + x];
                const second = indexes[start + y * width + x + 1];
                if (first >> 4 !== group || second >> 4 !== group) {
                    throw new Error(`World tile ${tile} uses more than one palette group.`);
                }
                tiles[tile * 32 + y * 4 + x / 2] = (first & 15) | ((second & 15) << 4);
            }
        }
    }
    return {
        primaryOutput: "tiles",
        outputs: { tiles: { bytes: tiles }, selectors: { bytes: selectors } },
    };
}
/** Return native storage geometry and aliases. Directory aliases must name an earlier, independent row. */
function worldRowLayout(source) {
    if (source?.mediaType !== "application/json") {
        throw new Error("World rows require a JSON layout.");
    }
    const layout = JSON.parse(new TextDecoder().decode(source.bytes));
    if (typeof layout !== "object" ||
        layout === null ||
        !("bankBytes" in layout) ||
        !("sharedRows" in layout)) {
        throw new Error("Invalid world row bank layout.");
    }
    const banks = layout.bankBytes;
    if (!Array.isArray(banks) ||
        banks.length !== 2 ||
        !banks.every((size) => typeof size === "number" && Number.isSafeInteger(size) && size >= 1 && size <= 0x10000) ||
        !Array.isArray(layout.sharedRows)) {
        throw new Error("Invalid world row bank layout.");
    }
    const owners = Array.from({ length: WORLD_TILE_SIDE }, (_, row) => row);
    const sharedRows = layout.sharedRows;
    for (const range of sharedRows) {
        if (typeof range !== "object" ||
            range === null ||
            !("first" in range) ||
            !("last" in range) ||
            !("owner" in range)) {
            throw new Error("Invalid world row alias.");
        }
        const { first, last, owner } = range;
        // Each declared range must fit the fixed row directory and point backward to its owner.
        if (typeof first !== "number" ||
            typeof last !== "number" ||
            typeof owner !== "number" ||
            ![first, last, owner].every(Number.isSafeInteger) ||
            owner < 0 ||
            owner >= first ||
            last < first ||
            last >= owners.length) {
            throw new Error("Invalid world row alias.");
        }
        for (let row = first; row <= last; row++) {
            if (owners[row] !== row) {
                throw new Error("Overlapping world row aliases.");
            }
            owners[row] = owner;
        }
    }
    // A later range can alias an earlier range's owner; validate the complete directory.
    if (owners.some((owner) => owners[owner] !== owner)) {
        throw new Error("A world row alias targets another alias.");
    }
    return { banks, owners };
}
/** Encode each physical row once. Row starts choose the bank bit, even when a row straddles the split. */
export function convertWorldRows(source, options, resources) {
    const tiles = readWorldOverviewTileIds(source);
    const { banks, owners } = worldRowLayout(resources[String(options.layout)]);
    const storage = new Uint8Array(banks[0] + banks[1]);
    const bankBits = new Uint8Array(WORLD_TILE_SIDE / 8);
    const offsets = new Uint8Array(WORLD_TILE_SIDE * 2);
    const starts = [];
    let used = 0;
    for (let row = 0; row < owners.length; row++) {
        const pixels = tiles.subarray(row * WORLD_TILE_SIDE, (row + 1) * WORLD_TILE_SIDE);
        const owner = owners[row];
        if (owner === row) {
            const encoded = encodeWorldRow(pixels);
            if (used + encoded.length > storage.length) {
                throw new Error("World row stream exceeds its two-bank allocation.");
            }
            starts[row] = used;
            storage.set(encoded, used);
            used += encoded.length;
        }
        else {
            // Silently ignoring a divergent aliased row would make the map preview disagree with the ROM.
            if (pixels.some((value, x) => value !== tiles[owner * WORLD_TILE_SIDE + x])) {
                throw new Error(`World row ${row} differs from its shared owner ${owner}. Update the row layout to store it independently.`);
            }
            starts[row] = starts[owner];
        }
        const address = 0x10000 - banks[0] + starts[row];
        offsets[row * 2] = address & 255;
        offsets[row * 2 + 1] = (address >> 8) & 255;
        bankBits[row >> 3] |= (address >> 16) << (row % 8);
    }
    return {
        primaryOutput: "firstBank",
        outputs: {
            firstBank: { bytes: storage.subarray(0, banks[0]) },
            secondBank: { bytes: storage.subarray(banks[0]) },
            bankBits: { bytes: bankBits },
            offsets: { bytes: offsets },
        },
    };
}
//# sourceMappingURL=world-assets.js.map