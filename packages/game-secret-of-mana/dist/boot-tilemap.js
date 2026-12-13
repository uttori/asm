const width = 32;
const height = 29;
const tileSize = 8;
/** Both title maps use the same VRAM allocation. The ending loads a different set at tile zero. */
const sheets = {
    ending: [{ image: "ending-text-tiles.png", columns: 17, tilecount: 17, firstgid: 1 }],
    title: [
        { image: "logo-title-tiles.png", columns: 16, tilecount: 96, firstgid: 1 },
        { image: "title-credits-glyphs.png", columns: 8, tilecount: 32, firstgid: 97 },
    ],
};
/** Tiled reserves GID zero for an erased cell. The native blank glyph differs between scenes. */
const blankTile = { ending: 0x10, title: 0x60 };
/** Expand one native map to Tiled JSON with the PNGs that the boot program loads into VRAM. */
export function createBootTilemap(bytes, kind) {
    const tilesets = sheets[kind].map((sheet) => ({
        ...sheet,
        name: sheet.image.slice(0, -4),
        tilewidth: tileSize,
        tileheight: tileSize,
        imagewidth: sheet.columns * tileSize,
        imageheight: (sheet.tilecount / sheet.columns) * tileSize,
        margin: 0,
        spacing: 0,
    }));
    const count = tilesets.reduce((sum, sheet) => sum + sheet.tilecount, 0);
    if (bytes.length !== width * height || bytes.some((tile) => tile >= count)) {
        throw new Error("Boot tilemaps require 32 x 29 tile IDs from the scene's loaded tilesets.");
    }
    return {
        type: "map",
        version: "1.10",
        orientation: "orthogonal",
        renderorder: "right-down",
        width,
        height,
        tilewidth: tileSize,
        tileheight: tileSize,
        infinite: false,
        nextlayerid: 2,
        nextobjectid: 1,
        layers: [
            {
                id: 1,
                name: "Tiles",
                type: "tilelayer",
                x: 0,
                y: 0,
                width,
                height,
                visible: true,
                opacity: 1,
                data: Array.from(bytes, (tile) => tile + 1),
            },
        ],
        tilesets,
    };
}
/** Keep a physical tile row on each line so an individual map edit is also readable in Git. */
export function stringifyBootTilemap(bytes, kind) {
    const map = createBootTilemap(bytes, kind);
    const [layer] = map.layers;
    const cells = layer.data;
    const rows = Array.from({ length: height }, (_, y) => cells.slice(y * width, (y + 1) * width).join(", "));
    // Serialize the surrounding JSON once, leaving the tile rows to the compact formatter.
    const template = { ...map, layers: [{ ...layer, data: [] }] };
    return (JSON.stringify(template, null, 2).replace('"data": []', `"data": [\n        ${rows.join(",\n        ")}\n      ]`) + "\n");
}
/** Tiled documents and their nested entries are parsed before their fields are validated. */
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
/** Build the native one-byte tile plane. The runtime supplies the separate attribute byte. */
export const bootTilemapFormat = {
    id: "som.boot.tilemap",
    version: "1.0.0",
    targets: ["snes.sfc"],
    convert(source) {
        const map = JSON.parse(new TextDecoder().decode(source.bytes));
        const layers = isRecord(map) && Array.isArray(map.layers) ? map.layers : [];
        const layer = layers[0];
        if (!isRecord(map) ||
            map.type !== "map" ||
            map.orientation !== "orthogonal" ||
            map.infinite ||
            map.tilewidth !== tileSize ||
            map.tileheight !== tileSize ||
            map.width !== width ||
            map.height !== height ||
            layers.length !== 1 ||
            !isRecord(layer) ||
            layer.type !== "tilelayer" ||
            layer.x !== 0 ||
            layer.y !== 0 ||
            layer.width !== width ||
            layer.height !== height ||
            !Array.isArray(layer.data) ||
            layer.data.length !== width * height) {
            throw new Error("Boot tilemaps require one 32 x 29 orthogonal tile layer of 8 x 8 cells.");
        }
        const tilesets = Array.isArray(map.tilesets) ? map.tilesets : [];
        const kind = tilesets.length === 1 ? "ending" : "title";
        const expected = sheets[kind];
        if (tilesets.length !== expected.length ||
            !expected.every((sheet, i) => {
                const actual = tilesets[i];
                return (isRecord(actual) &&
                    actual.image === sheet.image &&
                    actual.columns === sheet.columns &&
                    actual.firstgid === sheet.firstgid &&
                    actual.tilecount === sheet.tilecount &&
                    actual.tilewidth === tileSize &&
                    actual.tileheight === tileSize &&
                    actual.margin === 0 &&
                    actual.spacing === 0);
            })) {
            throw new Error("Boot tilemap tilesets must match the PNG sheets and tile allocation loaded by the scene.");
        }
        const last = expected[expected.length - 1];
        const limit = last.firstgid + last.tilecount;
        const cells = layer.data;
        const bytes = Uint8Array.from(cells, (gid, index) => {
            // Tiled's flip and rotation flags cannot be stored in the compact low byte.
            if (typeof gid !== "number" || !Number.isSafeInteger(gid) || gid < 0 || gid >= limit) {
                throw new Error(`Invalid or transformed boot tile GID ${JSON.stringify(gid)} at cell ${index}.`);
            }
            return gid === 0 ? blankTile[kind] : gid - 1;
        });
        return { primaryOutput: "tiles", outputs: { tiles: { bytes } } };
    },
};
//# sourceMappingURL=boot-tilemap.js.map