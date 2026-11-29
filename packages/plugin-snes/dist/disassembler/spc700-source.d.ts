import type { InstructionExportRecord } from "@uttori/asm-disassembler/storage";
/** Match both static and observed nodes to the physical bytes. PSW.P affects effective addresses,
 * but a mixed/unknown direct page is safe to emit only when both interpretations assemble identically. */
export declare function spc700Source(bytes: Uint8Array, node: InstructionExportRecord, targetLabel: (address: number) => string | undefined): string | undefined;
//# sourceMappingURL=spc700-source.d.ts.map