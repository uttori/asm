import { DEFAULT_STATIC_ANALYSIS_MAX_WORK_ITEMS, matchesResearchMapping } from "#disassembler";
import type {
  AnalysisProjectShards,
  AnalysisRecord,
  EvidenceRecord,
  ProjectRegion,
  RomImage,
  StaticAnalysisIncompleteReason,
  StaticAnalysisLimits,
  AnalysisTargetOverrideRecord,
  AnalysisTargetSetRecord,
} from "#disassembler";

import { Spc700AramImage, SPC700_ARAM_ADDRESS_SPACE } from "./spc700-address-space.js";
import { analyzeSpc700Aram } from "./spc700-analysis.js";

/** The last byte of an upload is at end minus one. Adjacent uploads can start at end. */
const covers = (region: ProjectRegion, address: number) =>
  region.start <= address && address < region.end;

/** Project regions opt into static upload analysis with an ARAM interval, a physical ROM start and a payload SHA-256. */
export function analyzeSpc700Uploads(
  rom: RomImage,
  project: AnalysisProjectShards,
  limits: Pick<StaticAnalysisLimits, "maxWorkItems" | "maxCallDepth"> = {},
  previouslyProcessed = 0,
) {
  const records: AnalysisRecord[] = [],
    evidence = new Map<string, EvidenceRecord>();
  const incompleteReasons: StaticAnalysisIncompleteReason[] = [];
  let processedWorkItems = 0;
  const uploads = project.regions.filter((region) => region.context === "spc700-upload");
  const owners = new Set<string>();
  const projectBudget = limits.maxWorkItems ?? DEFAULT_STATIC_ANALYSIS_MAX_WORK_ITEMS;
  for (const upload of uploads) {
    const fileOffset = upload.mapping?.fileOffset;
    if (
      upload.addressSpace !== SPC700_ARAM_ADDRESS_SPACE ||
      fileOffset === undefined ||
      !upload.evidence.length ||
      upload.end <= upload.start ||
      !Number.isSafeInteger(upload.end) ||
      !Number.isSafeInteger(upload.start)
    ) {
      throw new Error(
        `SPC700 upload '${upload.id}' requires a bounded fixed ROM mapping and evidence.`,
      );
    }
    const id = fileOffset + ":" + upload.start;
    if (owners.has(id)) {
      throw new Error(`Duplicate SPC700 upload at ${id}.`);
    }
    owners.add(id);
    const bytes = rom.read(fileOffset, upload.end - upload.start);
    if (!bytes) {
      throw new Error(`SPC700 upload '${upload.id}' exceeds its original ROM.`);
    }
    const image = new Spc700AramImage(bytes, upload.start);
    if (image.contentSha256 !== upload.attributes?.sha256) {
      throw new Error(`SPC700 upload '${upload.id}' does not match its payload SHA-256.`);
    }

    // ARAM can be reused by different uploads. A physical qualifier selects the right incarnation;
    // an unqualified seed is usable only where a single uploaded image owns that address.
    const accepts = (space: string, address: number, mapping?: ProjectRegion["mapping"]) => {
      if (space !== SPC700_ARAM_ADDRESS_SPACE || !covers(upload, address)) {
        return false;
      }
      const matches = (region: ProjectRegion) =>
        matchesResearchMapping(mapping, {
          fileOffset: region.mapping!.fileOffset! + address - region.start,
          state: region.mapping?.state,
        });
      if (!matches(upload)) {
        return false;
      }
      if (uploads.some((other) => other !== upload && covers(other, address) && matches(other))) {
        throw new Error(
          `Ambiguous SPC700 upload at ARAM $${address.toString(16)}. Qualify the research location.`,
        );
      }
      return true;
    };
    const annotations = project.annotations.flatMap((row) => {
      if (
        row.addressSpace !== SPC700_ARAM_ADDRESS_SPACE ||
        row.end <= upload.start ||
        row.start >= upload.end
      ) {
        return [];
      }
      const start = Math.max(upload.start, row.start);
      const mapping = { ...row.mapping };
      if (mapping.fileOffset !== undefined) {
        mapping.fileOffset += start - row.start;
      }
      if (!accepts(row.addressSpace, start, mapping)) {
        return [];
      }
      // Clipping data across an image boundary must not introduce an entry point on the first surviving byte.
      return [
        {
          ...row,
          start,
          end: Math.min(row.end, upload.end),
          points: start === row.start ? row.points : undefined,
        },
      ];
    });
    const labels = project.labels.filter(
      (row) =>
        row.analysisEntryPoint !== false && accepts(row.addressSpace, row.address, row.mapping),
    );
    const targetSets = project.analysis
      .filter(
        (row): row is AnalysisTargetSetRecord =>
          row.kind === "target-set" && row.addressSpace === SPC700_ARAM_ADDRESS_SPACE,
      )
      .flatMap((row) => {
        if (row.mapping?.fileOffset !== undefined) {
          throw new Error(
            "SPC700 target sets require an upload state selector for multiple targets.",
          );
        }
        const targets = row.targets.filter((address) =>
          accepts(row.addressSpace, address, row.mapping),
        );
        return targets.length ? [{ ...row, targets }] : [];
      });
    const targetOverrides = project.analysis.filter(
      (row): row is AnalysisTargetOverrideRecord =>
        row.kind === "target-override" && accepts(row.addressSpace, row.address, row.mapping),
    );
    // The host CPU and every ARAM upload share the project worklist limit.
    const remaining = projectBudget - previouslyProcessed - processedWorkItems;
    const exhausted = (address: number): StaticAnalysisIncompleteReason => ({
      kind: "work-limit",
      address,
      limit: projectBudget,
      message: `Project static analysis reached ${projectBudget} work items in SPC700 upload '${upload.id}'.`,
    });
    if (remaining <= 0) {
      if (
        labels.length ||
        targetSets.length ||
        annotations.some((row) => row.points?.includes("in"))
      ) {
        incompleteReasons.push(exhausted(upload.start));
      }
      continue;
    }
    const result = analyzeSpc700Aram(image, {
      ...limits,
      maxWorkItems: remaining,
      uploadFileOffset: fileOffset,
      annotations,
      labels,
      targetSets,
      targetOverrides,
      evidence: project.evidence,
    });
    for (const original of result.records) {
      const row = {
        ...original,
        evidence: [...new Set([...original.evidence, ...upload.evidence])].toSorted(),
      };
      if (row.kind === "cfg-node" && row.fileOffset !== undefined) {
        records.push({
          ...row,
          bytes: Array.from(
            bytes.subarray(row.fileOffset - fileOffset, row.fileOffset - fileOffset + row.size),
          ),
        });
      } else {
        records.push(row);
      }
    }
    for (const item of result.evidenceRecords) {
      evidence.set(item.id, item);
    }
    processedWorkItems += result.processedWorkItems;
    for (const reason of result.incompleteReasons) {
      incompleteReasons.push(reason.kind === "work-limit" ? exhausted(reason.address) : reason);
    }
  }
  return { records, evidence, processedWorkItems, incompleteReasons };
}
