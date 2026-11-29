/** Editable sources for the flight map, its bank-split row stream and Mode 7 character data. */
import type { AssetInput } from "@uttori/asm-assets";
/** Pack rows of eight pixels low nibble first. A flight tile has one shared palette selector. */
export declare function convertPackedWorldTiles(source: AssetInput, options: Readonly<Record<string, unknown>>): {
    primaryOutput: string;
    outputs: {
        tiles: {
            bytes: Uint8Array<ArrayBuffer>;
        };
        selectors: {
            bytes: Uint8Array<ArrayBuffer>;
        };
    };
};
/** Encode each physical row once. Row starts choose the bank bit, even when a row straddles the split. */
export declare function convertWorldRows(source: AssetInput, options: Readonly<Record<string, unknown>>, resources: Readonly<Record<string, AssetInput>>): {
    primaryOutput: string;
    outputs: {
        firstBank: {
            bytes: Uint8Array<ArrayBuffer>;
        };
        secondBank: {
            bytes: Uint8Array<ArrayBuffer>;
        };
        bankBits: {
            bytes: Uint8Array<ArrayBuffer>;
        };
        offsets: {
            bytes: Uint8Array<ArrayBuffer>;
        };
    };
};
//# sourceMappingURL=world-assets.d.ts.map