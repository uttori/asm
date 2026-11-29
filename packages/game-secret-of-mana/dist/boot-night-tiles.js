import { readAssetPng } from "@uttori/asm-assets/image";
import { encodePlanarTiles } from "@uttori/asm-assets/snes";
/** Two consecutive 16x16 VRAM pages supply the left and right halves of the night layer. */
export const bootNightTilesFormat = {
    id: "som.boot.night-tiles",
    version: "1.0.0",
    targets: ["snes.sfc"],
    convert(source) {
        const image = readAssetPng(source.bytes).toIndexed({ copy: false });
        if (image.width !== 256 || image.height !== 128) {
            throw new Error("Ending night tiles require both 128x128 pages in one 256x128 image.");
        }
        const tiles = [];
        for (let tile = 0; tile < 512; tile++) {
            const x = (tile % 16) * 8 + (tile >>> 8) * 128;
            const y = ((tile >>> 4) & 15) * 8;
            const rows = [];
            for (let row = 0; row < 8; row++) {
                const start = (y + row) * image.width + x;
                rows.push(Array.from(image.indexes.subarray(start, start + 8)));
            }
            tiles.push(rows);
        }
        return { primaryOutput: "tiles", outputs: { tiles: { bytes: encodePlanarTiles(tiles, 2) } } };
    },
};
//# sourceMappingURL=boot-night-tiles.js.map