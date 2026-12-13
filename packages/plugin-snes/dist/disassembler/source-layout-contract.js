/** Check the SNES layout envelope before the build verifies its placements and evidence. */
export function assertSnesSourceLayout(value, romSha256) {
    if (typeof value !== "object" ||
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
        ("truncate" in value && (value.truncate !== true || "expansion" in value))) {
        throw new Error("Invalid SNES source layout contract.");
    }
}
/** A placement cannot describe objects or references in isolation. */
export function validateSnesPlacementArrays(layout) {
    if ((layout.objects !== undefined || layout.references !== undefined) &&
        (!Array.isArray(layout.objects) || !Array.isArray(layout.references))) {
        throw new Error("Source placements require both object and reference arrays.");
    }
}
//# sourceMappingURL=source-layout-contract.js.map