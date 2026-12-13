import { getChecksumHeaderOffset } from "../../asar/compatibility.js";
import type { SnesLayoutDiagnostic } from "./check.js";
import type { SnesMovableObject } from "./relocate.js";

/** Explicit same-mapper capacity increase. All offsets and sizes are headerless ROM bytes. */
export interface SnesRomExpansionPolicy {
  /** Cartridge map that must stay unchanged across growth. */
  readonly mapper: "hirom" | "lorom";
  /** Power-of-two ceiling, at most 4 MiB. Mapper transitions require a different contract. */
  readonly maximumSize: number;
  /** Pristine value of every newly available byte, before declared object placement. */
  readonly fillByte: number;
  /** Checksum pair must be recomputed over the full expanded image. */
  readonly checksum: "recalculate";
}

/** Return the cartridge header's file offset; expansion never relocates the header. */
export const expansionHeaderOffset = (policy: SnesRomExpansionPolicy): number =>
  policy.mapper === "lorom" ? 0x7fc0 : 0xffc0;

/**
 * Reject non-positive capacities that are not exact powers of two.
 * @param value Candidate byte size.
 */
const powerOfTwo = (value: number) =>
  Number.isSafeInteger(value) && value > 0 && Number.isInteger(Math.log2(value));

/** Check an explicitly shortened Super FX build without changing the bound original ROM. */
export function checkSnesRomTruncation(
  output: Uint8Array,
  original: Uint8Array,
  size: number,
): SnesLayoutDiagnostic[] {
  const header = getChecksumHeaderOffset("sfxrom");
  const mapMode = header + 0x15;
  const cartridgeType = header + 0x16;
  if (
    !powerOfTwo(original.length) ||
    !powerOfTwo(size) ||
    size < 0x10000 ||
    size >= original.length ||
    (original[mapMode] & 0x0f) !== 0 ||
    ![0x13, 0x14, 0x15, 0x1a].includes(original[cartridgeType])
  ) {
    throw new Error("Truncation requires a smaller power-of-two Super FX ROM of at least 64 KiB.");
  }
  // The source layout reports size errors separately, before the output can be published.
  if (output.length !== size) {
    return [];
  }
  const diagnostics: SnesLayoutDiagnostic[] = [];
  if (output[mapMode] !== original[mapMode] || output[cartridgeType] !== original[cartridgeType]) {
    diagnostics.push({
      code: "truncation",
      message: "Truncation must preserve the cartridge map and chipset.",
      offset: mapMode,
    });
  }
  if (output[header + 0x17] !== Math.log2(size) - 10) {
    diagnostics.push({
      code: "truncation",
      message: "Cartridge ROM-size header does not match the truncated capacity.",
      offset: header + 0x17,
    });
  }
  const complement = output[header + 0x1c] | (output[header + 0x1d] << 8);
  const checksum = output[header + 0x1e] | (output[header + 0x1f] << 8);
  // A valid checksum pair contributes 510 to the byte sum for every power-of-two ROM.
  const sum = output.reduce((value, byte) => (value + byte) & 0xffff, 0);
  if ((checksum ^ complement) !== 0xffff || checksum !== sum) {
    diagnostics.push({
      code: "truncation",
      message: "Truncated ROM checksum/complement must cover the complete output.",
      offset: header + 0x1c,
    });
  }
  return diagnostics;
}

/** Reject unsupported capacities before allocation, including accidental shrinkage and mapper changes. */
export function assertSnesRomExpansion(
  original: Uint8Array,
  size: number,
  policy?: SnesRomExpansionPolicy,
): void {
  if (!policy) {
    if (size !== original.length) {
      throw new Error("Changing ROM capacity requires an explicit expansion policy.");
    }
    return;
  }
  if (
    !["hirom", "lorom"].includes(policy.mapper) ||
    ![original.length, size, policy.maximumSize].every(powerOfTwo) ||
    original.length < 0x10000 ||
    size < original.length ||
    size > policy.maximumSize ||
    policy.maximumSize > 0x400000 ||
    !Number.isInteger(policy.fillByte) ||
    policy.fillByte < 0 ||
    policy.fillByte > 255
  ) {
    throw new Error(
      "Expansion requires power-of-two LoROM/HiROM capacities up to 4 MiB, a byte fill and recalculated checksum.",
    );
  }
  const header = expansionHeaderOffset(policy);
  const modes = policy.mapper === "lorom" ? [0x20, 0x30] : [0x21, 0x31];
  if (
    !modes.includes(original[header + 0x15]) ||
    original[header + 0x17] !== Math.log2(original.length) - 10
  ) {
    throw new Error(
      "Expansion policy does not match the original cartridge mapper and size header.",
    );
  }
}

/**
 * Virtual pristine allocation image: preserve the original ROM and append only declared fill.
 * This is an allocation oracle, never a replacement original-ROM identity or an asset file.
 */
export function expandedPristineRom(
  original: Uint8Array,
  size: number,
  policy?: SnesRomExpansionPolicy,
): Uint8Array {
  assertSnesRomExpansion(original, size, policy);
  if (size === original.length) {
    return original;
  }
  const result = new Uint8Array(size).fill(policy!.fillByte);
  result.set(original);
  return result;
}

/** Verify header/checksum and ownership of new storage independently of assembler finalization. */
export function checkSnesRomExpansion(
  output: Uint8Array,
  original: Uint8Array,
  size: number,
  policy: SnesRomExpansionPolicy | undefined,
  objects: readonly SnesMovableObject[] = [],
): SnesLayoutDiagnostic[] {
  assertSnesRomExpansion(original, size, policy);
  if (!policy || size === original.length || output.length !== size) {
    return [];
  }
  const diagnostics: SnesLayoutDiagnostic[] = [];
  const fail = (message: string, offset?: number) =>
    diagnostics.push({ code: "expansion", message, offset });
  const header = expansionHeaderOffset(policy);
  if (output[header + 0x15] !== original[header + 0x15]) {
    fail("Expansion cannot change the cartridge mapper or speed header.", header + 0x15);
  }
  if (output[header + 0x17] !== Math.log2(size) - 10) {
    fail("Cartridge ROM-size header does not match the expanded capacity.", header + 0x17);
  }
  const complement = output[header + 0x1c] | (output[header + 0x1d] << 8);
  const checksum = output[header + 0x1e] | (output[header + 0x1f] << 8);
  // A checksum and its complement always contribute 510 to the byte sum. Power-of-two
  // capacities need no mirrored-tail weighting, so this check is independent of the encoder.
  let sum = 0;
  for (const byte of output) {
    sum = (sum + byte) & 0xffff;
  }
  if ((checksum ^ complement) !== 0xffff || checksum !== sum) {
    fail(
      "Expanded ROM checksum/complement must be recalculated for the complete output.",
      header + 0x1c,
    );
  }
  const allocated = objects
    .filter((object) => object.start + object.length > original.length)
    .toSorted((a, b) => a.start - b.start);
  let index = 0;
  for (let offset = original.length; offset < size; offset++) {
    while (index < allocated.length && allocated[index].start + allocated[index].length <= offset) {
      index++;
    }
    if (allocated[index]?.start <= offset) {
      continue;
    }
    if (output[offset] !== policy.fillByte) {
      fail("Expanded storage outside declared objects must retain its pristine fill byte.", offset);
      break;
    }
  }
  return diagnostics;
}
