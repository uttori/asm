import {
  assertSourcePath,
  validateSourceCodeWithdrawals,
  type SourceGenerationOptions,
} from "#disassembler/source-project";

/** Git-tracked declaration of the original inputs used to regenerate a source project. */
export interface GenerationRecipe {
  /** Recipe discriminator supplied by the selected source target. */
  readonly format: string;
  /** Version of the on-disk recipe envelope. */
  readonly version: 1;
  /** Declared project source root. Recipe paths are relative to this root. */
  readonly sourceRoot: string;
  /** Files to archive and pass to the generator in declaration order. */
  readonly recipes: readonly string[];
  /** Repository-relative asset paths with immutable content identities. */
  readonly pristineAssets: SourceGenerationOptions["pristineAssets"];
  /** Reviewed exceptions for withdrawing code compared with the previous generation. */
  readonly codeWithdrawals?: SourceGenerationOptions["codeWithdrawals"];
}

/** Reserved repository-relative location of the tracked recipe. */
export const SOURCE_GENERATION_RECIPE_FILE = ".uttori/generation-inputs.json";

/** JSON object fields used in the recipe and in original-ROM range records. */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Keep list items unknown until their own field checks have run. */
const isUnknownArray = (value: unknown): value is readonly unknown[] => Array.isArray(value);

/** Check declarations without reading ROM bytes or resolving immutable Git objects. */
export function assertGenerationRecipe(
  value: unknown,
  sourceRoots: readonly string[],
  expectedFormat: string,
): asserts value is GenerationRecipe {
  if (
    !isRecord(value) ||
    typeof value.format !== "string" ||
    value.version !== 1 ||
    typeof value.sourceRoot !== "string" ||
    !sourceRoots.includes(value.sourceRoot) ||
    !isUnknownArray(value.recipes) ||
    !isUnknownArray(value.pristineAssets)
  ) {
    throw new Error("Invalid generation input contract.");
  }
  if (value.format !== expectedFormat) {
    throw new Error("Generation recipe does not match the selected target.");
  }
  for (const [index, file] of value.recipes.entries()) {
    if (typeof file !== "string") {
      throw new Error(`Generation recipe paths must be strings at recipes[${index}].`);
    }
    assertSourcePath(file);
  }
  const assetPaths = new Set<string>();
  for (const [index, asset] of value.pristineAssets.entries()) {
    if (
      !isRecord(asset) ||
      typeof asset.path !== "string" ||
      typeof asset.sha256 !== "string" ||
      (asset.inline !== undefined && asset.inline !== true)
    ) {
      throw new Error(`Invalid generation asset at pristineAssets[${index}].`);
    }
    const { path, sha256, romRange, originalBlob, inline } = asset;
    assertSourcePath(path);
    if (!/^[\da-f]{64}$/.test(sha256)) {
      throw new Error(`Pristine assets require original content hashes: ${path}.`);
    }
    if (
      romRange !== undefined &&
      (!isRecord(romRange) ||
        typeof romRange.start !== "number" ||
        typeof romRange.end !== "number" ||
        !Number.isSafeInteger(romRange.start) ||
        !Number.isSafeInteger(romRange.end) ||
        romRange.start < 0 ||
        romRange.end <= romRange.start)
    ) {
      throw new Error(
        `Pristine ROM assets require a bounded, half-open original file range: ${path}.`,
      );
    }
    // SHA-only declarations resolve against the prior generation. Explicit sources must agree on one origin.
    if (
      originalBlob !== undefined &&
      (romRange !== undefined ||
        typeof originalBlob !== "string" ||
        !/^(?:[\da-f]{40}|[\da-f]{64})$/.test(originalBlob))
    ) {
      throw new Error(
        `Pristine assets require one immutable original blob or ROM extraction: ${path}.`,
      );
    }
    if (
      inline &&
      (value.format !== "uttori-snes-generation-inputs" ||
        !originalBlob ||
        !path.startsWith(`${value.sourceRoot}/assets/native/`) ||
        !path.endsWith(".asm"))
    ) {
      throw new Error(`Inline assembly requires an immutable SNES native source blob: ${path}.`);
    }
    if (assetPaths.has(path)) {
      throw new Error(`Repeated pristine asset declaration: ${path}.`);
    }
    assetPaths.add(path);
  }
  // The original ROM is unavailable to preflight. Targets can enforce its actual bounds during generation.
  validateSourceCodeWithdrawals(value.codeWithdrawals, Number.MAX_SAFE_INTEGER);
}
