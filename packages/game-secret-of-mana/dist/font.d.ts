import type { AssetInput } from "@uttori/asm-assets";
/** Pack glyphs left to right, then top to bottom. Bits continue across row boundaries within
 * a glyph. Optional startByte and byteLength select the physical extent of a surviving fragment.
 */
export declare function convertSomFont(source: AssetInput, options: Readonly<Record<string, unknown>>): {
    image: import("@uttori/data-tools/image/data-image-png").IndexedImage;
    bytes: Uint8Array<ArrayBuffer>;
};
//# sourceMappingURL=font.d.ts.map