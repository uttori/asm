import type { HalfOpenInterval } from "../internal/interval-index.js";
/** A reviewed half-open headerless ROM range whose previous code claim may be withdrawn. */
export interface SourceCodeWithdrawal extends HalfOpenInterval {
    /** Research justification retained with the generation inputs. */
    readonly reason: string;
}
/** Validate saved approvals against the original ROM size before using them as coverage. */
export declare function validateSourceCodeWithdrawals(value: unknown, romSize: number): readonly SourceCodeWithdrawal[];
/**
 * Finds previously decoded ROM bytes missing from a replacement analysis or export.
 * Compares interval coverage, so gains elsewhere cannot hide losses or mirrored CFG variants
 * inflate their size. Adjacent instructions may change boundaries without losing coverage.
 * @param previous Previously accepted ROM code intervals.
 * @param next Candidate ROM code intervals.
 * @returns Disjoint lost code ranges in ROM offset order.
 */
export declare const lostCodeRanges: (previous: readonly HalfOpenInterval[], next: readonly HalfOpenInterval[]) => readonly HalfOpenInterval[];
//# sourceMappingURL=code-preservation.d.ts.map