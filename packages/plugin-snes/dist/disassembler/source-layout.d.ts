/** Resolve the compact-record column budget from the SNES plugin's tracked render recipe. */
export declare function resolveStructInlineWidth(configuration: {
    readonly plugins?: readonly {
        readonly module: string;
        readonly options?: {
            readonly structInlineWidth?: unknown;
        };
    }[];
}, override?: number): number;
/**
 * Keep a record on one line when it fits. Field descriptions stay above their assignments
 * in expanded records, and long numeric arrays wrap without splitting values.
 * The prefix includes indentation and ends before the initializer's opening brace.
 * Callers validate width as an integer of at least 40 columns.
 * @param prefix Declaration text before the opening brace.
 * @param fields Ordered field initializers and optional prose.
 * @param width Preferred columns for expanded arrays.
 * @param inlineWidth Maximum columns for a compact declaration, including indentation.
 * @returns Complete declaration lines, including braces.
 */
export declare const formatStructDeclaration: (prefix: string, fields: readonly {
    assignment: string;
    description?: string;
}[], width: number, inlineWidth: number) => string[];
/**
 * Remove local research citations from display prose while retaining the explanation.
 * Curated metadata keeps the complete evidence. Only the conventional research/ paths
 * are recognized; ordinary links, file names and assembly text are not rewritten.
 * @param text Unwrapped, single-line comment body.
 * @returns Display prose with local research citations removed.
 */
export declare const omitResearchReferences: (text: string) => string;
/**
 * Clean only actual assembly comments; quoted semicolons and source paths remain byte-exact.
 * @param source Assembly before comment wrapping.
 * @returns Assembly with evidence-only comment lines removed.
 */
export declare const omitAssemblyResearchReferences: (source: string) => string;
/**
 * Wrap assembly comments at whitespace without splitting words, URLs or assembly tokens.
 * Width includes indentation and `; `. Oversized inline comments move above their code;
 * existing line/paragraph boundaries and code indentation are retained. Fenced comment code
 * is verbatim, even beyond width; long prose words may also exceed width.
 * Callers validate width as an integer of at least 20 columns.
 * @param source Assembly with original comment paragraph boundaries.
 * @param width Preferred line width including indentation and comment marker.
 * @returns Equivalent assembly with bounded comment lines.
 */
export declare const wrapAssemblyComments: (source: string, width: number) => string;
//# sourceMappingURL=source-layout.d.ts.map