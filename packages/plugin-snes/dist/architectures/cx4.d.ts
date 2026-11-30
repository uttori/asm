import { type ArchitectureDecodeContext, type ArchitectureDecodeResult, type DecodedInstruction, type InstructionDescriptor, type InstructionResolutionFrame, type OperandScalar, type ParsedInstructionOperands, type TypedArchitectureEncoder, type TypedEncoderContext } from "@uttori/asm-core";
/** Supported Cx4 mnemonic and operand forms for editor completion and signature help. */
export declare const cx4Catalog: InstructionDescriptor[];
/** Portable result of matching the Cx4 operand grammar. A null form reports an invalid spelling. */
interface Cx4Syntax extends ParsedInstructionOperands {
    /** A form plus either a static register encoding or a parsed immediate/word-PC expression. */
    cx4: {
        kind: "cx4-word";
        base: number;
        mask: number;
        value: number;
        scalar?: OperandScalar;
    } | null;
}
/** Parse register selectors and numeric expressions once, before instruction sizing and emission. */
export declare function parseCx4Operands(mnemonic: string, text: string): Cx4Syntax;
/** Fixed-size little-endian words; relocatable operands retain their independent range check. */
export declare class TypedCx4 implements TypedArchitectureEncoder {
    /** Word fields retain their link expression until section placement. */
    readonly supportsRelocatable = true;
    /** Every supported form occupies exactly two output bytes. */
    estimate(frame: InstructionResolutionFrame): number;
    /** Emit the word chosen by the same form selector used in layout. */
    encode(frame: InstructionResolutionFrame, context: TypedEncoderContext): boolean;
    private run;
}
/** Dispatch PC and branch targets use words, while offsets and instruction sizes use bytes. */
export declare function decodeCx4Word(word: number, pc: number, p?: number, offset?: number): {
    instruction: DecodedInstruction;
    source: string;
};
/** Decoder for the Cx4 word-addressed program space. The byte source holds little-endian cache words. */
export declare class Cx4Decoder {
    /** Report truncated words at the byte boundary without reading past the source. */
    decode(context: ArchitectureDecodeContext<{
        p?: number;
    }>): ArchitectureDecodeResult;
}
export {};
//# sourceMappingURL=cx4.d.ts.map