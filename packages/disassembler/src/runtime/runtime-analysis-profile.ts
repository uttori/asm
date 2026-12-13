import type { RuntimeStateValue } from "../model/project-types.js";

/** Versioned retention contract: paired opcode bytes, decoder state, exact counts and memory facts. */
export const SNES_ANALYSIS_TRACE_PROFILE = "65816-analysis-v3";

/** Aliases remain distinct so missing, invalid and conflicting values keep decoder fallback behavior. */
export const SNES_ANALYSIS_STATE_FIELDS = [
  "p",
  "P",
  "e",
  "E",
  "db",
  "DB",
  "d",
  "D",
  // Import and SQLite grouping must preserve the same port values and completed transactions.
  "dsp1Ports",
  "dsp1Firmware",
  "dsp1Multiply",
  "st018Ports",
  "st018Firmware",
  "st018Checksum",
] as const;
/** On SA-1 boards a logical PC alone cannot identify a ROM byte. Keep fetch and dispatch evidence through compaction. */
export const SA1_ANALYSIS_STATE_FIELDS = [
  ...SNES_ANALYSIS_STATE_FIELDS,
  "origin0",
  "origin1",
  "origin2",
  "origin3",
  "cxb",
  "dxb",
  "exb",
  "fxb",
  "bwbank",
  "bitmap2bpp",
  "vectorEntry",
] as const;
/** Non-width P flags do not change instruction decoding or captured-code identities. */
export const SNES_ANALYSIS_STATE_MASKS = {
  p: { max: 255, mask: 0x30 },
  P: { max: 255, mask: 0x30 },
} as const;

/**
 * Project a SNES snapshot before indexing. Input hashing still covers the original full snapshot.
 * Only valid integer P values are masked; malformed or unknown values must reach decoder fallbacks.
 */
export function snesAnalysisTraceState(
  state: Readonly<Record<string, RuntimeStateValue>>,
): Readonly<Record<string, RuntimeStateValue>> {
  const result: Record<string, RuntimeStateValue> = {};
  const fields = Object.hasOwn(state, "origin0")
    ? SA1_ANALYSIS_STATE_FIELDS
    : SNES_ANALYSIS_STATE_FIELDS;
  for (const field of fields) {
    if (!Object.hasOwn(state, field)) {
      continue;
    }
    const value = state[field];
    if (
      (field === "p" || field === "P") &&
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= 0 &&
      value <= 255
    ) {
      result[field] = value & 0x30;
    } else {
      result[field] = value;
    }
  }
  return result;
}

/** Retain only decoding state and versioned fetch identities when aggregating an SPC700 capture for analysis. */
export function spc700AnalysisTraceState(
  state: Readonly<Record<string, RuntimeStateValue>>,
): Readonly<Record<string, RuntimeStateValue>> {
  const result: Record<string, RuntimeStateValue> = {};
  for (const key of [
    "ipl",
    "psw",
    "origin0",
    "origin1",
    "origin2",
    "generation0",
    "generation1",
    "generation2",
  ]) {
    if (Object.hasOwn(state, key)) {
      result[key] = state[key];
    }
  }
  // Only PSW.P selects a different direct page. Loop counters and condition flags would fragment coverage.
  const psw = result.psw;
  if (typeof psw === "number" && Number.isInteger(psw) && psw >= 0 && psw <= 255) {
    result.psw = psw & 0x20;
  }
  return result;
}
