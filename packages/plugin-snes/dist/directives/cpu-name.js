/**
 * Maps a ca65 CPU name string to the SNES architecture id it should activate.
 * Returns `undefined` for names that are not SNES-owned CPU identifiers.
 * @param name CPU name as used in ca65 `.setcpu`.
 * @returns The resolved SNES architecture id.
 */
export function resolveSnesCpuName(name) {
    switch (name.toLowerCase()) {
        case "65816":
        case "65c816":
        case "65802":
            return "snes.65816";
        case "spc700":
            return "snes.spc700";
        case "cx4":
            return "snes.cx4";
        case "superfx":
            return "snes.superfx";
        default:
            return undefined;
    }
}
//# sourceMappingURL=cpu-name.js.map