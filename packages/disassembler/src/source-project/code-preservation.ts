import type { HalfOpenInterval } from "../internal/interval-index.js";

/** A reviewed half-open headerless ROM range whose previous code claim may be withdrawn. */
export interface SourceCodeWithdrawal extends HalfOpenInterval {
  /** Research justification retained with the generation inputs. */
  readonly reason: string;
}

/** Validate saved approvals against the original ROM size before using them as coverage. */
export function validateSourceCodeWithdrawals(
  value: unknown,
  romSize: number,
): readonly SourceCodeWithdrawal[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error("Code withdrawals must be an array.");
  }
  return value.map((row: unknown) => {
    if (
      typeof row !== "object" ||
      row === null ||
      !("start" in row) ||
      typeof row.start !== "number" ||
      !Number.isSafeInteger(row.start) ||
      !("end" in row) ||
      typeof row.end !== "number" ||
      !Number.isSafeInteger(row.end) ||
      row.start < 0 ||
      row.end <= row.start ||
      row.end > romSize ||
      !("reason" in row) ||
      typeof row.reason !== "string" ||
      !row.reason.trim()
    ) {
      throw new Error("Code withdrawal needs a bounded ROM interval and a research reason.");
    }
    return { start: row.start, end: row.end, reason: row.reason };
  });
}

/** Merge overlapping half-open intervals after sorting by start offset. */
const union = (ranges: readonly HalfOpenInterval[]): HalfOpenInterval[] => {
  const merged: HalfOpenInterval[] = [];
  for (const range of ranges.toSorted((left, right) => left.start - right.start)) {
    const previous = merged.at(-1);
    if (previous && range.start <= previous.end) {
      merged[merged.length - 1] = {
        start: previous.start,
        end: Math.max(previous.end, range.end),
      };
    } else {
      merged.push(range);
    }
  }
  return merged;
};

/**
 * Finds previously decoded ROM bytes missing from a replacement analysis or export.
 * Compares interval coverage, so gains elsewhere cannot hide losses or mirrored CFG variants
 * inflate their size. Adjacent instructions may change boundaries without losing coverage.
 * @param previous Previously accepted ROM code intervals.
 * @param next Candidate ROM code intervals.
 * @returns Disjoint lost code ranges in ROM offset order.
 */
export const lostCodeRanges = (
  previous: readonly HalfOpenInterval[],
  next: readonly HalfOpenInterval[],
): readonly HalfOpenInterval[] => {
  const retained = union(next);
  const lost: HalfOpenInterval[] = [];
  let index = 0;
  for (const range of union(previous)) {
    let cursor = range.start;
    while (index < retained.length && retained[index].end <= cursor) {
      index++;
    }
    for (let candidate = index; candidate < retained.length; candidate++) {
      const covered = retained[candidate];
      if (covered.start >= range.end) {
        break;
      }
      if (covered.start > cursor) {
        lost.push({ start: cursor, end: covered.start });
      }
      cursor = Math.max(cursor, Math.min(range.end, covered.end));
      if (cursor === range.end) {
        break;
      }
    }
    if (cursor < range.end) {
      lost.push({ start: cursor, end: range.end });
    }
  }
  return lost;
};
