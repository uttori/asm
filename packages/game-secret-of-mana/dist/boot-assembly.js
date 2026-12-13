import { Assembler, definePlugin, MemoryAssemblyFileProvider, PluginManager, PLUGIN_API_VERSION, } from "#core";
import snes from "#plugin-snes";
import { bootPaletteFormat } from "./boot-palette.js";
import { bootTilemapFormat } from "./boot-tilemap.js";
/** The nested overlay needs the game data formats but cannot recursively assemble another overlay. */
export async function createBootEnvironment() {
    const manager = new PluginManager();
    const images = definePlugin({
        manifest: {
            id: "som.boot-data",
            name: "Boot scene data",
            version: "1.0.0",
            apiVersion: PLUGIN_API_VERSION,
        },
        activate(context) {
            context.registerAssetFormat(bootPaletteFormat);
            context.registerAssetFormat(bootTilemapFormat);
        },
    });
    await manager.activatePlugins([{ plugin: snes }, { plugin: images }]);
    return manager.freeze();
}
/** Assemble a standalone WRAM image. Every incsrc is served from the enclosing asset's snapshot. */
export function bootAssemblyFormat(environment) {
    return {
        id: "som.boot.assembly",
        version: "1.0.0",
        targets: ["snes.sfc"],
        optionSchema: {
            includes: {
                summary: "Map overlay source and asset filenames to resources relative to the bank source.",
            },
        },
        resourcePaths: (options) => Object.values(bootIncludes(options)),
        convert(source, options, resources) {
            const files = new Map();
            for (const [name, resource] of Object.entries(bootIncludes(options))) {
                files.set(name, resources[resource].bytes);
            }
            // A separate PC and symbol table keep runtime WRAM labels out of the cartridge namespace.
            const assembler = new Assembler({
                environment,
                target: "snes.sfc",
                targetOptions: { checksumEnabled: false },
                fileProvider: new MemoryAssemblyFileProvider(files),
                collectSourceMetadata: false,
            });
            try {
                assembler.assembleSource(new TextDecoder("utf-8", { fatal: true }).decode(source.bytes), "boot.asm");
                return {
                    primaryOutput: "bytes",
                    outputs: { bytes: { bytes: Uint8Array.from(assembler.getBinaryOutput()) } },
                };
            }
            finally {
                assembler.dispose();
            }
        },
    };
}
/** Keys are virtual include names. The values are the only external files visible to the assembly. */
function bootIncludes(options) {
    const includes = options.includes ?? {};
    if (Object.keys(options).some((key) => key !== "includes") ||
        typeof includes !== "object" ||
        Array.isArray(includes)) {
        throw new Error("Boot assembly includes must map filenames to resource paths.");
    }
    const paths = [];
    const entries = Object.entries(includes);
    for (const [name, file] of entries) {
        if (!name || typeof file !== "string" || !file) {
            throw new Error("Boot assembly includes must map filenames to resource paths.");
        }
        paths.push([name, file]);
    }
    return Object.fromEntries(paths);
}
//# sourceMappingURL=boot-assembly.js.map