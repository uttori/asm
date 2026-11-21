import type { AssetOutput } from "./registry.js";

/** Validate opt-in byte anchors against one fixed output extent and expose one-byte regions. */
export function byteAnchorRegions(
  anchors: unknown,
  length: number,
): NonNullable<AssetOutput["regions"]> {
  if (anchors === undefined) return [];
  if (anchors === null || typeof anchors !== "object" || Array.isArray(anchors)) {
    throw new Error("Storage anchors must be an object that maps names to byte offsets.");
  }
  return Object.entries(anchors).map(([reference, offset]: [string, unknown]) => {
    if (
      !/^[A-Za-z_][A-Za-z_0-9]*$/.test(reference) ||
      typeof offset !== "number" ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset >= length
    ) {
      throw new Error(`Invalid storage anchor '${reference}'.`);
    }
    return { reference, offset, size: 1 };
  });
}
