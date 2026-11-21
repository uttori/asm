import { parseAssetCall, type AddressToLineMapping } from "@uttori/asm-core";

import type { LoadedSnesStructMap } from "./struct-map.js";

/** Exact source codec required for every ROM binding of one project-defined layout. */
export interface SnesAssetRequirement {
  /** Struct-map structure id whose bindings must be covered; unique across requirements. */
  readonly structure: string;
  /** Asset codec name that every covering `includeAsset` call must use. */
  readonly format: string;
  /** Required literal string options, such as the room section. Other options remain unrestricted. */
  readonly options?: Readonly<Record<string, string>>;
}

/** Headerless ROM interval replaced by a single asset directive. */
export interface SnesAssetIncludeEntry {
  /** Inclusive headerless ROM file offset. */
  readonly start: number;
  /** Exclusive headerless ROM file offset. */
  readonly end: number;
  /** Emitted asset directive source, parsed to recover its codec and options. */
  readonly directive: string;
}

/** Expected original-ROM placement for names emitted inside one generated asset. */
export interface SnesAssetSymbolPlacement {
  /** Inclusive, headerless ROM file offset of the owner. */
  readonly start: number;
  /** Exclusive, headerless ROM file offset of the owner. */
  readonly end: number;
  /** Each native label's original offset relative to the containing asset. */
  readonly symbols: Readonly<Record<string, number>>;
}

/** Check realized offsets even when no instruction or data cell uses the label. */
export function verifySnesAssetSymbolPlacements(
  mapping: AddressToLineMapping,
  placements: readonly SnesAssetSymbolPlacement[],
  contentOffset: number,
): void {
  const assets = new Map(mapping.assets.map((asset) => [asset.outputOffset, asset]));
  for (const { start, end, symbols } of placements) {
    const asset = assets.get(contentOffset + start);
    if (asset?.size !== end - start) {
      throw new Error(
        `Asset symbol owner at ROM $${start.toString(16).toUpperCase()} has a different extent.`,
      );
    }
    const realized = asset.conversion?.symbols ?? {};
    for (const [name, offset] of Object.entries(symbols)) {
      if (!Object.hasOwn(realized, name) || realized[name].offset !== offset) {
        const expected = (start + offset).toString(16).toUpperCase();
        throw new Error(`Asset symbol '${name}' must resolve to original ROM offset $${expected}.`);
      }
    }
  }
}

/** Project rules remain optional; malformed rules must never silently disable admission checks. */
export function parseSnesAssetRequirements(value: unknown): readonly SnesAssetRequirement[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error("Asset requirements must be an array.");
  }
  const structures = new Set<string>();
  return value.map((row: unknown) => {
    if (
      typeof row !== "object" ||
      row === null ||
      !("structure" in row) ||
      typeof row.structure !== "string" ||
      !/^[A-Z_a-z]\w*$/.test(row.structure) ||
      !("format" in row) ||
      typeof row.format !== "string" ||
      !row.format.trim()
    ) {
      throw new Error("Asset requirements need a structure name and format.");
    }
    if (structures.has(row.structure)) {
      throw new Error(`Duplicate asset requirement: ${row.structure}.`);
    }
    structures.add(row.structure);
    let options: Record<string, string> | undefined;
    if ("options" in row) {
      if (typeof row.options !== "object" || row.options === null || Array.isArray(row.options)) {
        throw new Error("Asset requirement options must be literal strings.");
      }
      options = {};
      for (const [key, option] of Object.entries(row.options)) {
        if (!/^[A-Z_a-z]\w*$/.test(key) || typeof option !== "string") {
          throw new Error("Asset requirement options must be literal strings.");
        }
        options[key] = option;
      }
    }
    return { structure: row.structure, format: row.format, ...(options ? { options } : {}) };
  });
}

/**
 * Require complete coverage by the declared codec before export emits any files.
 * Adjacent includes and larger shared owners are valid; gaps, wrong codecs and wrong
 * section options fail even when the resulting raw assembly would rebuild correctly.
 */
export function verifySnesAssetRequirements(
  requirements: readonly SnesAssetRequirement[],
  entries: readonly SnesAssetIncludeEntry[],
  catalog: LoadedSnesStructMap | undefined,
): void {
  if (!requirements.length) {
    return;
  }
  if (!catalog) {
    throw new Error("Asset requirements need a struct-map.json input.");
  }
  const calls = entries.map((entry) => ({ ...entry, call: parseAssetCall(entry.directive) }));
  const rules = new Map(requirements.map((rule) => [rule.structure, rule]));
  for (const binding of catalog.bindings) {
    const rule = rules.get(binding.structure.id);
    if (!rule || binding.fileOffset === undefined) {
      continue;
    }
    const end = binding.fileOffset + binding.structure.size * binding.count;
    let covered = binding.fileOffset;
    const matching = calls
      .filter(
        (entry) =>
          entry.start < end &&
          entry.end > covered &&
          entry.call?.format.value === rule.format &&
          Object.entries(rule.options ?? {}).every(([key, value]) => {
            const option = entry.call?.options[key];
            return option?.kind === "string" && option.value === value;
          }),
      )
      .toSorted((a, b) => a.start - b.start);
    // Coverage is a union, not a requirement for one particular palette slice or
    // room filename. Aliases retain their existing physical owner and source identity.
    for (const entry of matching) {
      if (entry.start > covered) {
        break;
      }
      covered = Math.max(covered, entry.end);
      if (covered >= end) {
        break;
      }
    }
    if (covered < end) {
      const options = JSON.stringify(rule.options ?? {});
      throw new Error(
        `Missing required ${rule.format} includeAsset for ${binding.name} ` +
          `(${binding.structure.id}) at ROM $${covered.toString(16).toUpperCase()}; options ${options}.`,
      );
    }
  }
}
