/** An artifact whose chunks are consumed once, while staging its temporary file. */
export interface OutputFile {
    /** Destination checked against other outputs and protected inputs before staging. */
    readonly file: string;
    /** Binary bytes, a text string, or a stream of text or encoded bytes. */
    readonly contents: Uint8Array | Iterable<string> | AsyncIterable<Uint8Array>;
}
/**
 * Stage all artifacts before replacing destinations, then rename each file atomically. Parent
 * directories are created. Preparation failures leave existing artifacts intact. Publication is
 * atomic per file, not across multiple files or sudden termination between renames. Temporary
 * siblings are removed on ordinary failures. Forced process termination can leave them behind.
 * @param outputs Artifacts in publication order.
 * @param protectedFiles Existing inputs that must not become output destinations.
 */
export declare const publishOutputFiles: (outputs: readonly OutputFile[], protectedFiles: readonly string[]) => Promise<void>;
//# sourceMappingURL=output-files.d.ts.map