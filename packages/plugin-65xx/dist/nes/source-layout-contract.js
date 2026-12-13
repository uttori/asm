/** Check the NES layout envelope against the project identity without rewriting JSON fields. */
export function assertNesSourceLayout(value, romSha256) {
    if (typeof value !== "object" ||
        value === null ||
        !("format" in value) ||
        value.format !== "uttori-nes-layout" ||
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
        !Array.isArray(value.extents)) {
        throw new Error("Invalid NES source layout contract.");
    }
}
//# sourceMappingURL=source-layout-contract.js.map