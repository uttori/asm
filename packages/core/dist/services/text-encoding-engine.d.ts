/** An optional named spelling at a zero-based Unicode glyph index. */
export interface TextSpellingSelection {
    /** Source alias name scoped to the selected encoding. */
    name: string;
    /** Zero-based Unicode glyph index. Omit it when the phrase occurs once. */
    at?: number;
}
/** The same typed value is sized by text directives and dataType array fields. */
export interface EncodedText {
    /** Name of the source-declared encoding. */
    encoding: string;
    /** Decoded Unicode source literal. */
    text: string;
    /** Exact alternatives chosen for this occurrence. */
    packing: TextSpellingSelection[];
}
/** Validate source identifiers before they become encoding or alias keys. */
export declare function textEncodingName(value: string): string;
/** Character maps and stored spellings must be known during the first layout pass. */
export declare function textEncodingInteger(token: string, max?: number): number;
/** Decode quoted source literals independently of legacy table mappings and define substitution. */
export declare function textLiteral(token: string): string;
/** Read transport bytes for framing and exact spellings. */
export declare function textEncodingBytes(token: string): number[];
/** Parse the arguments shared by the standalone directive and byte-array expression. */
export declare function parseEncodedTextArguments(source: string): EncodedText;
/** Byte arrays use encode() as a whole value because their size must be available during layout. */
export declare function parseEncodedTextExpression(source: string): EncodedText | undefined;
/** Source-declared codecs are recreated in program order on every assembly pass. */
export declare class TextEncodingEngine {
    private readonly encodings;
    /** Discard declared codecs so the next pass sees definitions in source order. */
    reset(): void;
    private get;
    /** Header and trailer bytes are emitted once per encoded value, including an empty one. */
    define(name: string, prefix: number[], suffix: number[]): void;
    /** Assign each Unicode scalar a consecutive glyph ID, rejecting duplicate assignments. */
    map(name: string, literal: string, first: number): void;
    /** Give a verified alternative encoding a stable source name scoped to its profile. */
    alias(name: string, spelling: string, literal: string, bytes: number[]): void;
    /** Select how a disjoint glyph range is encoded, optionally prefixing consecutive glyphs as a run. */
    page(name: string, first: number, last: number, byteBase: number, prefix?: number, limit?: number): void;
    /** Encode the entire value before any bytes are written or its length is reserved. */
    encode(value: EncodedText): number[];
    private selectSpellings;
}
//# sourceMappingURL=text-encoding-engine.d.ts.map