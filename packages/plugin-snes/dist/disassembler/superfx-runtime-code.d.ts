import type { AnalysisControlFlowNodeRecord, RomImage, RuntimeEvidenceRecord } from "@uttori/asm-disassembler";
/** Decode only consumed bytes. Looking ahead into ROM could fuse two separately executed selectors. */
export declare function decodeCapturedSuperFx(bytes: readonly number[] | Uint8Array, address: number, state: Readonly<Record<string, unknown>>): import("@uttori/asm-core").DecodedInstruction | undefined;
/** Keep runtime variants as GSU sites. Grant a cartridge extent only for consecutive, matching physical fetches. */
export declare function analyzeSuperFxRuntimeCode(rom: RomImage, runtime: Iterable<RuntimeEvidenceRecord>): readonly AnalysisControlFlowNodeRecord[];
//# sourceMappingURL=superfx-runtime-code.d.ts.map