import { captureU64 } from "./capture-v2.js";

/** Native rows hold clock and instruction ordinal (u64), PC and bus address (u24), value, SR and flags. */
export const DSP1_PORT_ROW_BYTES = 25;

/** ST018 rows retain both 32-bit ARM addresses, including the device-side owner PC. */
export const ST018_PORT_ROW_BYTES = 27;
/**
 *
 */
export const ST018_STOCK_FIRMWARE =
  "6df209ab5d2524d1839c038be400ae5eb20dafc14a3771a3239cd9e8acd53806";

/** These identify the exact little-endian program and data ROMs loaded by the emulator. */
const firmwareHashes = new Set([
  "91e87d11e1c30d172556bed2211cce2efa94ba595f58c5d264809ef4d363a97b",
  "d789cb3c36b05c0b23b6c6f23be7aa37c6e78b6ee9ceac8d2d2aa9d8c4d35fa9",
]);

/** Require the exact native terminal row count, including zero on an idle DSP-1 board. */
export function verifyDsp1PortDescriptor(
  firmware: unknown,
  scope: unknown,
  bytes: unknown,
  rows: unknown,
): void {
  if (firmware !== undefined && (typeof firmware !== "string" || !firmwareHashes.has(firmware))) {
    throw new Error("Unknown DSP-1 firmware identity.");
  }
  verifyPortLength(firmware, scope, bytes, rows, DSP1_PORT_ROW_BYTES);
}

/** Custom ST018 firmware can supply raw mailbox observations. Only the stock image has a known protocol. */
export function verifySt018PortDescriptor(
  firmware: unknown,
  scope: unknown,
  bytes: unknown,
  rows: unknown,
): void {
  if (firmware !== undefined && (typeof firmware !== "string" || !/^[\da-f]{64}$/.test(firmware))) {
    throw new Error("Invalid ST018 firmware identity.");
  }
  verifyPortLength(firmware, scope, bytes, rows, ST018_PORT_ROW_BYTES);
}

/** Bind a sparse device stream to the primary instruction context and its native terminal. */
function verifyPortLength(
  firmware: unknown,
  scope: unknown,
  bytes: unknown,
  rows: unknown,
  rowBytes: number,
): void {
  if (firmware === undefined || scope !== "snes.65816.instructions") {
    if (bytes !== undefined || rows !== undefined) {
      throw new Error("Unexpected cartridge port stream.");
    }
    return;
  }
  if (
    typeof bytes !== "number" ||
    !Number.isSafeInteger(bytes) ||
    bytes < 0 ||
    BigInt(bytes) !== captureU64(rows) * BigInt(rowBytes)
  ) {
    throw new Error("Cartridge capture length disagrees with its native terminal.");
  }
}

/** Device-asset reads share the primary clock/ordinal and carry a one-byte kind plus four u32 fields. */
export const DEVICE_ASSET_ROW_BYTES = 33;

/** Legacy contexts omit both fields. New S-CPU contexts seal even an empty device stream. */
export function verifyDeviceAssetDescriptor(scope: unknown, bytes: unknown, rows: unknown): void {
  if (rows === undefined && bytes === undefined) {
    return;
  }
  if (
    scope !== "snes.65816.instructions" ||
    typeof bytes !== "number" ||
    !Number.isSafeInteger(bytes) ||
    bytes < 0 ||
    BigInt(bytes) !== captureU64(rows) * BigInt(DEVICE_ASSET_ROW_BYTES)
  ) {
    throw new Error("Device asset stream disagrees with the native terminal.");
  }
}
