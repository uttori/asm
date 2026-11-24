import type { AssetEmissionConversion } from "../addressToLine.js";
import type { Assembler } from "../assembler.js";
import type { ParsedAssetCall, AssetValueNode } from "../ir/asset-call.js";
import type { AssetFormatField, AssetFormatRegion } from "../plugin/contracts.js";
/**
 *
 */
type AssetBinding = Extract<AssetValueNode, {
    kind: "number";
}>;
/** Field spans retain the source expression separately from the cached conversion bytes. */
type BoundAssetField = AssetFormatField & {
    readonly binding?: AssetBinding;
};
/** A source label with the realized extent of its selected output region. */
type AssetSymbol = AssetFormatRegion & {
    name: string;
};
/** One build owns its bytes and conversions across all three passes. */
export declare class AssetAssemblyService {
    #private;
    readonly session: Assembler;
    /** A single asset stage may not allocate or emit more than this many bytes. */
    static readonly MAX_STAGE_BYTES: number;
    /** Paths recorded as binary or resource dependencies during asset conversion. */
    readonly dependencies: Map<string, "binary" | "resource">;
    /** Descriptor of the most recent successful statement, consumed immediately by emission metadata. */
    lastEmission?: Readonly<{
        sourcePath: string;
        format: string;
        part: string;
        size: number;
        transforms: readonly string[];
        conversion: AssetEmissionConversion;
        fields?: readonly BoundAssetField[];
        symbols?: readonly AssetSymbol[];
    }>;
    constructor(session: Assembler);
    /** Drop all snapshots before the next build; disk changes then become visible. */
    beginBuild(): void;
    /**
     * Return the exact bytes consumed by this build for dependency fingerprints.
     * @param path Provider identity.
     * @returns Owned snapshot copy, when the path was read.
     */
    snapshot(path: string): Uint8Array | undefined;
    /** Define labels in every assembly stage, before any binding can reference this output. */
    declareSymbols(): void;
    /** Emit one physical byte owner, recording its fields and applying fixed-width overrides. */
    emit(bytes: Uint8Array): void;
    /**
     * Resolve input and declared resource paths for tooling without encoding bytes.
     * @param call Typed source directive.
     */
    discoverDependencies(call: ParsedAssetCall): void;
    /**
     * Convert and select one complete byte stream before touching output state.
     * @param call Typed source directive.
     * @returns Snapshot-owned bytes shared across assembly passes.
     */
    materialize(call: ParsedAssetCall): Uint8Array;
}
export {};
//# sourceMappingURL=asset-assembly-service.d.ts.map