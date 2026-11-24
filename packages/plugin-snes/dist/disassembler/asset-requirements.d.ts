import { type AddressToLineMapping } from "@uttori/asm-core";
import type { LoadedSnesStructMap } from "./struct-map.js";
/** Exact source codec required for every ROM binding of one project-defined layout. */
export interface SnesAssetRequirement {
    /** Struct-map structure id whose bindings must be covered; unique across requirements. */
    readonly structure: string;
    /** Asset codec name that every covering `includeAsset` call must use. */
    readonly format: string;
    /** Required literal string options, such as the room section. Other options remain unrestricted. */
    readonly options?: Readonly<Record<string, string>>;
    /** Original bindings that must retain typed assembly ownership instead of a codec. */
    readonly typedBindings?: readonly SnesTypedBindingSpan[];
}
/** A native binding and its nonempty half-open extent in headerless ROM file coordinates. */
export interface SnesTypedBindingSpan {
    /** Exact struct-map binding name used in the rendered source. */
    readonly binding: string;
    /** Inclusive file offset from the first byte of headerless ROM. */
    readonly start: number;
    /** Exclusive file offset in the same coordinate space. */
    readonly end: number;
}
/** Headerless ROM interval replaced by a single asset directive. */
export interface SnesAssetIncludeEntry {
    /** Inclusive headerless ROM file offset. */
    readonly start: number;
    /** Exclusive headerless ROM file offset. */
    readonly end: number;
    /** Emitted asset directive source, parsed to recover its codec and options. */
    readonly directive: string;
}
/** Expected original-ROM placement for names emitted inside one generated asset. */
export interface SnesAssetSymbolPlacement {
    /** Inclusive, headerless ROM file offset of the owner. */
    readonly start: number;
    /** Exclusive, headerless ROM file offset of the owner. */
    readonly end: number;
    /** Each native label's original offset relative to the containing asset. */
    readonly symbols: Readonly<Record<string, number>>;
}
/** Check realized offsets even when no instruction or data cell uses the label. */
export declare function verifySnesAssetSymbolPlacements(mapping: AddressToLineMapping, placements: readonly SnesAssetSymbolPlacement[], contentOffset: number): void;
/** Project rules remain optional; malformed rules must never silently disable admission checks. */
export declare function parseSnesAssetRequirements(value: unknown): readonly SnesAssetRequirement[];
/**
 * Require complete coverage by the declared codec or the explicitly reviewed native binding.
 * Adjacent includes and larger shared owners are valid; gaps, wrong codecs and wrong
 * section options fail even when the resulting raw assembly would rebuild correctly.
 */
export declare function verifySnesAssetRequirements(requirements: readonly SnesAssetRequirement[], entries: readonly SnesAssetIncludeEntry[], catalog: LoadedSnesStructMap | undefined, typedSpans?: readonly SnesTypedBindingSpan[]): void;
//# sourceMappingURL=asset-requirements.d.ts.map