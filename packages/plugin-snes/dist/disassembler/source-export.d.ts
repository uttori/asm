import { type DecodedInstruction, type AssemblyModuleOptions } from "#core";
import { type AnalysisProjectManifest, type AnalysisProjectShards, type RomImage, type SourceExportManifest } from "#disassembler";
import { type InstructionExportRecord } from "#disassembler/storage";
import { type SnesAssetRequirement, type SnesAssetSymbolPlacement } from "./asset-requirements.js";
import { type SnesRamMapVariable } from "./ram-map.js";
import { type SnesMapper } from "./rom-header.js";
/** Options for `exportSnes65816Source`. `sourceProjectSha256` is required provenance. */
export interface SnesSourceExportOptions {
    /** Emit relocatable section declarations plus a link recipe for an object-producing host. */
    readonly module?: AssemblyModuleOptions;
    /** Render immutable output to an owned sink. In this form directory supplies inputs only; no files are published or removed. */
    readonly emitFile: (file: {
        readonly path: string;
        readonly bytes: Uint8Array;
    }) => void;
    /** Preferred width for expanded array fields, including indentation. Integer >= 40; defaults to 100. */
    readonly structLineWidth?: number;
    /** Override the project's compact-record column limit. Zero keeps all records expanded. */
    readonly structInlineWidth?: number;
    /** Wrap generated assembly comments at word boundaries; defaults to true. */
    readonly wrapComments?: boolean;
    /** Preferred comment columns including indentation and semicolon, integer >= 20; default 100. */
    readonly commentLineWidth?: number;
    /** SHA-256 of the analysis project that produced this export (provenance). */
    readonly sourceProjectSha256: string;
    /** Complete variants grouped in ascending explicit file-offset order. Consumed inside the caller's SQL read snapshot. */
    readonly instructionGroups?: Iterable<readonly InstructionExportRecord[]>;
    /** Verified native assets whose source is emitted within the bank, keyed by source-relative path. */
    readonly inlineAssembly?: ReadonlyMap<string, string>;
}
/** Parsed `asset-includes.json` describing bounded includeAsset replacements. */
interface AssetIncludeMap {
    readonly sourceBytes: Uint8Array;
    readonly requirements: readonly SnesAssetRequirement[];
    /** Relative source paths that own emitting spans, including archived inline assembly. */
    readonly nativePaths: readonly string[];
    /** Non-emitting definitions shared by the native source fragments. */
    readonly sourceDefinitions: readonly string[];
    readonly entries: readonly {
        readonly start: number;
        readonly end: number;
        readonly directive: string;
        /** Named positions emitted directly by the assembly file, measured from its start. */
        readonly assemblySymbols?: Readonly<Record<string, number>>;
        /** Source text when the generation archives this assembly instead of publishing an include. */
        readonly inlineAssembly?: string;
        /** The native code supplies the symbols for legacy bindings fully inside this span. */
        readonly replaceBindings?: true;
        /** Curated asset caption replacing displaced entry captions; native annotations remain intact. */
        readonly comment?: string;
    }[];
}
/** Parse bounded source replacements from already-read bytes without loading or emitting assets. */
export declare function parseSnesAssetIncludeMap(sourceBytes: Buffer, inlineAssembly?: SnesSourceExportOptions["inlineAssembly"]): AssetIncludeMap;
/**
 * Formats one decoded instruction with explicit native operand-width qualification.
 * @param instruction Decoded 65816 instruction.
 * @param [ramVariables] Canonical WRAM and explicit SRAM CPU locations to name.
 * @param [sourceAddress] Canonical address where generated source places the instruction.
 * @param [sourceLabels] Explicit names at exact exported addresses.
 * @param [structFields] Native struct expressions at known data addresses.
 * @param [indexedStructFields] Struct expressions including explicitly biased array bases.
 * @returns Native source with a `.b`, `.w`, or `.l` suffix where width is selectable.
 */
export declare const formatSnes65816SourceInstruction: (instruction: DecodedInstruction, ramVariables?: ReadonlyMap<number, SnesRamMapVariable>, sourceAddress?: number, sourceLabels?: ReadonlyMap<number, string>, structFields?: ReadonlyMap<number, string>, indexedStructFields?: ReadonlyMap<number, string>) => string;
/**
 * Validate annotation names against generated functions, hardware definitions, and RAM names.
 * @param shards Validated native project metadata.
 * @param mapper Selected ROM mapping.
 * @param romSize Headerless ROM size.
 * @param ramNames Global symbols from RAM, layouts, bindings, and constants.
 * @returns Unique assembly names keyed by native label id.
 */
export declare const snesSourceLabelNames: (shards: AnalysisProjectShards, mapper: SnesMapper, romSize: number, ramNames?: readonly string[]) => ReadonlyMap<string, string>;
/** Shared export inventory plus original placements that the pure SNES build must reproduce. */
interface SnesSourceExportManifest extends SourceExportManifest {
    /** Named addresses that an include emits in place of standalone labels. */
    readonly assetSymbolPlacements?: readonly SnesAssetSymbolPlacement[];
}
/**
 * Renders a deterministic 65816 source tree that can be reassembled with this plugin.
 * Confident CFG nodes become width-qualified instructions. Unknown bytes remain
 * `incbin` assets. The internal/expanded SNES headers, vector words, and explicitly
 * bound ROM struct fields become native data source. An optional 512-byte copier
 * header remains an asset. Optional struct bindings also name RAM/ROM operands.
 * Checksums are preserved, not recomputed.
 * @param project Loaded analysis project.
 * @param rom Immutable ROM used for asset bytes and copier-header extraction.
 * @param directory Immutable input snapshot containing research recipes and build configuration.
 * @param options Provenance hash and required output sink. The renderer never publishes files.
 * @returns Rendered file inventory, spans, and rebuild configuration.
 */
export declare const exportSnes65816Source: (project: {
    readonly manifest: AnalysisProjectManifest;
    readonly shards: AnalysisProjectShards;
}, rom: RomImage, directory: string, options: SnesSourceExportOptions) => SnesSourceExportManifest;
export {};
//# sourceMappingURL=source-export.d.ts.map