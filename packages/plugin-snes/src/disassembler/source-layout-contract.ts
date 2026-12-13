import type { SnesFixedExtent, SnesInstructionStateContract } from "./rom-layout/check.js";
import type { SnesRomExpansionPolicy } from "./rom-layout/expansion.js";
import type {
  SnesSourceFreeSpace,
  SnesSourceObject,
  SnesSourceReference,
} from "./rom-layout/source-relocation.js";

/** Declared SNES layout bounds and CPU assumptions tied to the original headerless ROM. */
export interface SnesSourceLayout {
  /** Selects the SNES layout contract. */
  readonly format: "uttori-snes-layout";
  /** Version of the layout envelope. */
  readonly version: 1;
  /** SHA-256 identity of the original headerless ROM, even after a working-size change. */
  readonly romSha256: string;
  /** Expected headerless output size in bytes, which may differ from the original. */
  readonly size: number;
  /** CPU-state expectations at declared instruction locations. */
  readonly states: readonly SnesInstructionStateContract[];
  /** Fixed source extents checked during assembly. */
  readonly extents: readonly SnesFixedExtent[];
  /** Objects with explicit relocation rules. Presence requires references as well. */
  readonly objects?: readonly SnesSourceObject[];
  /** Declared free intervals available for relocation, when present. */
  readonly freeSpace?: readonly SnesSourceFreeSpace[];
  /** Declared links to relocatable objects. Presence requires objects as well. */
  readonly references?: readonly SnesSourceReference[];
  /** Optional working ROM expansion policy applied during the build. */
  readonly expansion?: SnesRomExpansionPolicy;
  /** Permit a smaller Super FX working image independently of pure generation. */
  readonly truncate?: true;
}

/** Check the SNES layout envelope before the build verifies its placements and evidence. */
export function assertSnesSourceLayout(
  value: unknown,
  romSha256: string,
): asserts value is SnesSourceLayout {
  if (
    typeof value !== "object" ||
    value === null ||
    !("format" in value) ||
    value.format !== "uttori-snes-layout" ||
    !("version" in value) ||
    value.version !== 1 ||
    !("romSha256" in value) ||
    value.romSha256 !== romSha256 ||
    !("size" in value) ||
    typeof value.size !== "number" ||
    !Number.isSafeInteger(value.size) ||
    value.size <= 0 ||
    !("states" in value) ||
    !Array.isArray(value.states) ||
    !("extents" in value) ||
    !Array.isArray(value.extents) ||
    ("truncate" in value && (value.truncate !== true || "expansion" in value))
  ) {
    throw new Error("Invalid SNES source layout contract.");
  }
}

/** A placement cannot describe objects or references in isolation. */
export function validateSnesPlacementArrays(layout: SnesSourceLayout): void {
  if (
    (layout.objects !== undefined || layout.references !== undefined) &&
    (!Array.isArray(layout.objects) || !Array.isArray(layout.references))
  ) {
    throw new Error("Source placements require both object and reference arrays.");
  }
}
