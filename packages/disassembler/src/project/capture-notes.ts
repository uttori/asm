/** Generated import reports live beside private evidence; capture archives are disposable inputs. */
import fs from "node:fs";
import path from "node:path";

import { canonicalJson } from "#core/canonical-json";

import { durableReplace } from "../internal/durable-files.js";
import type { ImportReport } from "../model/project-types.js";

/** Newly decoded ROM interval, with its actual CPU identity for source/disassembly navigation. */
export interface CaptureAddedCode {
  /** Inclusive start and exclusive end in ROM-content bytes, excluding any copier header. */
  readonly start: number;
  /** Exclusive end in ROM-content bytes, greater than start. */
  readonly end: number;
  /** CPU address space of the interval's first byte. */
  readonly addressSpace: string;
  /** CPU address of start within addressSpace. */
  readonly address: number;
  /** Analysis record IDs that decoded this interval. */
  readonly recordIds: readonly string[];
}

/** Local generated report. Absence means a legacy import; pending reports await a successful analysis. */
export interface CaptureImportNotes {
  /** Report format marker. */
  readonly format: "uttori-capture-notes";
  /** Report schema version. */
  readonly version: 1;
  /** SHA-256 of the capture archive; also the report filename. */
  readonly sourceSha256: string;
  /** Capture basename only; directories are stripped to keep private paths out of reports. */
  readonly sourceName: string;
  /** First successful import time in Unix milliseconds; reimports retain it. */
  readonly importedAt: number;
  /** Human-readable import counts, warnings and unsupported-field losses. */
  readonly notes: readonly string[];
  /** Result of the first analysis after import; undefined while the report is pending. */
  readonly analysis?: {
    readonly status: "complete" | "incomplete";
    /** All captures awaiting this pass; new code cannot be attributed to one capture in isolation. */
    readonly sources: readonly string[];
    readonly addedCode: readonly CaptureAddedCode[];
  };
}

/** Hash-only filenames keep private archive paths out of reports and prevent path traversal. */
function notesPath(directory: string, sha256: string): string {
  if (!/^[\da-f]{64}$/.test(sha256)) {
    throw new Error("Invalid capture notes identity.");
  }
  return path.join(directory, "capture-notes", `${sha256}.json`);
}

/**
 * Accept only non-null, non-array objects.
 * @param value Candidate value.
 * @returns Whether value is a plain record.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Accept arrays whose every element is a string.
 * @param value Candidate value.
 * @returns Whether value is a string array.
 */
function isStrings(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

/** Validate ROM intervals before turning generated data into navigation commands. */
function isAddedCode(value: unknown): value is CaptureAddedCode {
  return (
    isRecord(value) &&
    typeof value.start === "number" &&
    Number.isSafeInteger(value.start) &&
    value.start >= 0 &&
    typeof value.end === "number" &&
    Number.isSafeInteger(value.end) &&
    value.end > value.start &&
    typeof value.addressSpace === "string" &&
    typeof value.address === "number" &&
    Number.isSafeInteger(value.address) &&
    value.address >= 0 &&
    isStrings(value.recordIds)
  );
}

/** Validate bounded local report data before exposing it to worker IPC or editor commands. */
export function isCaptureImportNotes(value: unknown): value is CaptureImportNotes {
  if (
    !isRecord(value) ||
    value.format !== "uttori-capture-notes" ||
    value.version !== 1 ||
    typeof value.sourceSha256 !== "string" ||
    typeof value.sourceName !== "string" ||
    typeof value.importedAt !== "number" ||
    !Number.isFinite(value.importedAt) ||
    !isStrings(value.notes)
  ) {
    return false;
  }
  const analysis = value.analysis;
  return (
    analysis === undefined ||
    (isRecord(analysis) &&
      (analysis.status === "complete" || analysis.status === "incomplete") &&
      isStrings(analysis.sources) &&
      Array.isArray(analysis.addedCode) &&
      analysis.addedCode.every(isAddedCode))
  );
}

/** Missing reports are ordinary legacy imports. Malformed existing reports fail rather than resetting history. */
export function readCaptureImportNotes(
  directory: string,
  sha256: string,
): CaptureImportNotes | undefined {
  const file = notesPath(directory, sha256);
  if (!fs.existsSync(file)) {
    return undefined;
  }
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16 * 1024 * 1024) {
    throw new Error("Capture notes exceed their 16 MiB regular-file budget.");
  }
  const notes: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!isCaptureImportNotes(notes) || notes.sourceSha256 !== sha256) {
    throw new Error("Invalid capture import notes.");
  }
  return notes;
}

/** Record the first successful import only; reimports retain the original analysis comparison. */
export function writeCaptureImportNotes(
  directory: string,
  report: ImportReport,
  assetNote?: string,
): void {
  const prior = readCaptureImportNotes(directory, report.sourceSha256);
  if (prior) {
    // A later import can add a verified device report without replacing the original analysis comparison.
    if (assetNote && !prior.notes.includes(assetNote)) {
      durableReplace(
        notesPath(directory, report.sourceSha256),
        canonicalJson({ ...prior, notes: [...prior.notes, assetNote] }),
      );
    }
    return;
  }
  const notes: CaptureImportNotes = {
    format: "uttori-capture-notes",
    version: 1,
    sourceSha256: report.sourceSha256,
    sourceName: report.sourceName.split(/[/\\]/).at(-1)!,
    importedAt: Date.now(),
    notes: [
      ...Object.entries(report.imported).map(
        ([field, count]) => `${count.toLocaleString("en-US")} ${field} imported`,
      ),
      ...report.warnings,
      ...(assetNote ? [assetNote] : []),
      ...report.unsupported.map((loss) => `${loss.field}: ${loss.reason} (${loss.count})`),
    ],
  };
  durableReplace(notesPath(directory, report.sourceSha256), canonicalJson(notes));
}

/** Snapshot pending identities before analysis so captures imported during a pass remain pending. */
export function pendingCaptureImportNotes(directory: string): CaptureImportNotes[] {
  const folder = path.join(directory, "capture-notes");
  if (!fs.existsSync(folder)) {
    return [];
  }
  return fs
    .readdirSync(folder)
    .filter((name) => /^[\da-f]{64}\.json$/.test(name))
    .flatMap((name) => {
      const notes = readCaptureImportNotes(directory, name.slice(0, 64));
      return notes && !notes.analysis ? [notes] : [];
    });
}

/** Publish new-code links only after successful analysis; failures leave reports pending for retry. */
export function completeCaptureImportNotes(
  directory: string,
  pending: readonly CaptureImportNotes[],
  status: "complete" | "incomplete",
  addedCode: readonly CaptureAddedCode[],
): void {
  const sources = pending.map((notes) => notes.sourceName).toSorted();
  for (const notes of pending) {
    durableReplace(
      notesPath(directory, notes.sourceSha256),
      canonicalJson({
        ...notes,
        analysis: { status, sources, addedCode },
      }),
    );
  }
}
