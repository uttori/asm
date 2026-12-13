import { readAssetPng } from "#assets/image";
/** Expand the high five bits back to the corresponding exact SNES swatch channel. */
const expanded = (channel) => (channel & 0xf8) | (channel >>> 5);
/** Eight square pixels per side make each native color directly editable in the swatch strip. */
export const bootPaletteFormat = {
    id: "som.boot.palette",
    version: "1.0.0",
    targets: ["snes.sfc"],
    convert(source) {
        const { width, height, rgba } = readAssetPng(source.bytes).toRGBA({ copy: false });
        if (height !== 8 || width % 8 !== 0 || width < 8 || width > 16 * 8) {
            throw new Error("Boot palettes require one row of up to sixteen 8x8 swatches.");
        }
        const bytes = new Uint8Array((width / 8) * 2);
        for (let column = 0; column < width; column += 8) {
            const first = column * 4;
            const [r, g, b, a] = rgba.subarray(first, first + 4);
            // Only exact 5-bit colors can survive a save and reload of this palette.
            if (a !== 255 || r !== expanded(r) || g !== expanded(g) || b !== expanded(b)) {
                throw new Error("Boot swatches must be opaque colors on the SNES BGR555 scale.");
            }
            for (let y = 0; y < height; y++) {
                for (let x = column; x < column + 8; x++) {
                    const pixel = (y * width + x) * 4;
                    if (rgba[pixel] !== r ||
                        rgba[pixel + 1] !== g ||
                        rgba[pixel + 2] !== b ||
                        rgba[pixel + 3] !== a) {
                        throw new Error("Each boot palette swatch must contain one color.");
                    }
                }
            }
            const word = (r >>> 3) | ((g >>> 3) << 5) | ((b >>> 3) << 10);
            bytes[column / 4] = word & 255;
            bytes[column / 4 + 1] = word >>> 8;
        }
        return { primaryOutput: "palette", outputs: { palette: { bytes } } };
    },
};
//# sourceMappingURL=boot-palette.js.map