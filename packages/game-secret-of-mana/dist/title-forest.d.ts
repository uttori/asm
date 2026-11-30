import type { AssetFormatContribution } from "@uttori/asm-core/plugin";
/** Predict native coefficients from the displayed PNG. The extraction tool uses the same predictor to retain only its residuals. */
export declare function predictTitleForest(png: Uint8Array, weights: number[]): {
    colors: number[][];
    blocks: Int16Array<ArrayBuffer>[];
};
/** Encode the palette and zigzag coefficients as one continuous signed-delta / zero-run stream. */
export declare const titleForestFormat: AssetFormatContribution;
//# sourceMappingURL=title-forest.d.ts.map