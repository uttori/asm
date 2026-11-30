import type { AnalysisControlFlowNodeRecord, RomImage, RuntimeEvidenceRecord } from "@uttori/asm-disassembler";
/** The HG51B program address combines a 15-bit bank with an 8-bit word PC. */
export declare const CX4_PROGRAM_SPACE = "snes.cx4.program";
/** A program address counts words. Only the two physical cache-fill reads can identify a ROM extent. */
export declare function analyzeCx4RuntimeCode(rom: RomImage, runtime: Iterable<RuntimeEvidenceRecord>): AnalysisControlFlowNodeRecord[];
//# sourceMappingURL=cx4-runtime-code.d.ts.map