/** Canonical SNES cartridge target id (`snes`, `sfc`, `snes-65816` are aliases). */
export declare const SNES_TARGET_ID = "snes.sfc";
/** Supported SNES cartridge mappers, including `norom` for unmapped linear dumps. */
export declare const SNES_MAPPERS: readonly ["lorom", "hirom", "exlorom", "exhirom", "sfxrom", "sa1rom", "bigsa1rom", "norom"];
/** Cartridge mapper id matching `SNES_MAPPERS`. */
export type SnesMapper = (typeof SNES_MAPPERS)[number];
/**
 * Accepts a supported cartridge mapper id.
 * @param value Candidate mapper name.
 * @returns True when `value` is one of `SNES_MAPPERS`.
 */
export declare function isSnesMapper(value: string): value is SnesMapper;
//# sourceMappingURL=config.d.ts.map