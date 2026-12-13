import type { ParsedInstructionOperands } from "#core";
/** Explain the source form without assuming register contents or the runtime direct page. */
export declare function describeSpc700Operand(mnemonic: string, syntax: ParsedInstructionOperands, index: number): string | undefined;
/** Distinguish the accumulator and stack forms from ordinary indexed addresses. */
export declare function describe65816Operand(_mnemonic: string, syntax: ParsedInstructionOperands, index: number): string | undefined;
/** GSU register numbers can select a data register or a RAM pointer. */
export declare function describeSuperFxOperand(mnemonic: string, syntax: ParsedInstructionOperands, index: number): string | undefined;
/** Describe fixed Cx4 selectors without interpreting a jump target as a register. */
export declare function describeCx4Operand(mnemonic: string, syntax: ParsedInstructionOperands, index: number): string | undefined;
//# sourceMappingURL=operand-docs.d.ts.map