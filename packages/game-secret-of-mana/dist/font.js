import { readAssetPng } from "#assets/image";
/**
 * Pack glyphs left to right, then top to bottom. Bits continue across row boundaries within
 * a glyph. Optional startByte and byteLength select the physical extent of a surviving fragment.
 */
export function convertSomFont(source, options) {
    const png = readAssetPng(source.bytes);
    if (png.colorType !== 3) {
        throw new Error("SoM fonts require an indexed PNG.");
    }
    const image = png.toIndexed({ copy: false });
    const { width, height, indexes } = image;
    const { glyphWidth, glyphHeight, glyphCount } = options;
    if (typeof glyphWidth !== "number" ||
        !Number.isSafeInteger(glyphWidth) ||
        glyphWidth < 1 ||
        typeof glyphHeight !== "number" ||
        !Number.isSafeInteger(glyphHeight) ||
        glyphHeight < 1 ||
        typeof glyphCount !== "number" ||
        !Number.isSafeInteger(glyphCount) ||
        glyphCount < 1 ||
        width % glyphWidth ||
        height % glyphHeight ||
        (glyphWidth * glyphHeight) % 8) {
        throw new Error("SoM fonts need whole, byte-aligned glyphs on a complete cell grid.");
    }
    const columns = width / glyphWidth;
    if (Math.ceil(glyphCount / columns) !== height / glyphHeight) {
        throw new Error("SoM font glyphCount must end in the last row of the image.");
    }
    const packed = new Uint8Array((glyphCount * glyphWidth * glyphHeight) / 8);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const pixel = indexes[y * width + x];
            if (pixel === 0) {
                continue;
            }
            const glyph = Math.floor(y / glyphHeight) * columns + Math.floor(x / glyphWidth);
            // Reject ink in unused cells so an edited glyph cannot silently disappear.
            if (pixel !== 1 || glyph >= glyphCount) {
                throw new Error("Invalid ink or cell in SoM font.");
            }
            const bit = (glyph * glyphHeight + (y % glyphHeight)) * glyphWidth + (x % glyphWidth);
            packed[Math.floor(bit / 8)] |= 0x80 >> (bit % 8);
        }
    }
    // A stored fragment may share the boundary with unrelated records.
    const start = options.startByte === undefined ? 0 : options.startByte;
    if (typeof start !== "number" ||
        !Number.isSafeInteger(start) ||
        start < 0 ||
        start >= packed.length) {
        throw new Error("SoM font startByte lies outside the packed glyphs.");
    }
    const length = options.byteLength === undefined ? packed.length - start : options.byteLength;
    if (typeof length !== "number" ||
        !Number.isSafeInteger(length) ||
        length < 1 ||
        length > packed.length - start) {
        throw new Error("SoM font byteLength lies outside the packed glyphs.");
    }
    return { image, bytes: packed.subarray(start, start + length) };
}
//# sourceMappingURL=font.js.map