import type { AnalysisProjectShards, AnalysisRecord, EvidenceRecord, RomImage, StaticAnalysisIncompleteReason, StaticAnalysisLimits } from "@uttori/asm-disassembler";
/** Project regions opt into static upload analysis with an ARAM interval, a physical ROM start and a payload SHA-256. */
export declare function analyzeSpc700Uploads(rom: RomImage, project: AnalysisProjectShards, limits?: Pick<StaticAnalysisLimits, "maxWorkItems" | "maxCallDepth">, previouslyProcessed?: number): {
    records: AnalysisRecord[];
    evidence: Map<string, EvidenceRecord>;
    processedWorkItems: number;
    incompleteReasons: StaticAnalysisIncompleteReason[];
};
//# sourceMappingURL=spc700-uploads.d.ts.map