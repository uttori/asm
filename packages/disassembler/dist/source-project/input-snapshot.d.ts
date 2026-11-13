import type { SourceGenerationFile } from "./generation.js";
/** Historical inline input archive used by generations predating Git-backed input storage. */
export declare const SOURCE_INPUT_SNAPSHOT_FILE = ".uttori/generation-snapshot.json";
/** Manifest in the generated tree that identifies the input-only parent's Git tree. */
export declare const SOURCE_INPUT_ARCHIVE_FILE = ".uttori/generation-input-archive.json";
/** Bound exact input reads and writes without the legacy aggregate Base64 budget. */
export declare function validateSourceInputArchiveFiles(files: readonly {
    path: string;
    size: number;
    executable?: boolean;
}[]): void;
/** Bind the Git tree identity into the generation payload without embedding input bytes. */
export declare function createSourceInputArchiveManifest(tree: string): SourceGenerationFile;
/** Return the exact Git tree object ID expected at the archive parent. */
export declare function readSourceInputArchiveManifest(bytes: Uint8Array): string;
/** Serialize the legacy inline format for historical consumers and compatibility fixtures. */
export declare function createSourceInputSnapshot(files: readonly SourceGenerationFile[]): SourceGenerationFile;
/** Decode an immutable snapshot for inspection/reproduction. This function never writes into the source checkout. */
export declare function readSourceInputSnapshot(bytes: Uint8Array): readonly SourceGenerationFile[];
//# sourceMappingURL=input-snapshot.d.ts.map