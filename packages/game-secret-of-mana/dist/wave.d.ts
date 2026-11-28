import type { AssetInput } from "@uttori/asm-assets";
/** Pack the selected table and retain its logical samples for plotting independently of storage padding. */
export declare function convertSomWave(source: AssetInput, options: Readonly<Record<string, unknown>>): {
    primaryOutput: string;
    outputs: {
        table: {
            bytes: Uint8Array<ArrayBufferLike>;
            regions: readonly {
                readonly reference: string;
                readonly offset: number;
                readonly size: number;
            }[];
        };
    };
    samples: number[];
    minimum: number;
    maximum: number;
    caption: string;
};
//# sourceMappingURL=wave.d.ts.map