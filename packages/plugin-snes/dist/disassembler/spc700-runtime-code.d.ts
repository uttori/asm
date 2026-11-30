import type { AnalysisControlFlowNodeRecord, RomImage, RuntimeEvidenceRecord } from "@uttori/asm-disassembler";
/** Use the executed ARAM PC for branch targets, even when the bytes came from cartridge ROM. */
export declare function decodeCapturedSpc700(bytes: readonly number[] | Uint8Array, address: number, directPage: number): import("@uttori/asm-core").DecodedInstruction | undefined;
/** Preserve IPL and writable-code versions. Only a complete observed upload can own cartridge bytes. */
export declare function analyzeSpc700RuntimeCode(rom: RomImage, runtime: Iterable<RuntimeEvidenceRecord>): AnalysisControlFlowNodeRecord[];
//# sourceMappingURL=spc700-runtime-code.d.ts.map