import * as fs from "node:fs";
import path from "node:path";
import { Assembler, NodeAssemblyFileProvider, createDebugMap } from "#core";
import { gzipDebugMap, serializeDebugMap } from "#core/debug-map";
import { loadProjectEnvironment, PROJECT_CONFIG_FILENAME, } from "#plugin-loader-node";
import { SNES_TARGET_ID } from "#plugin-snes/config";
import { createBundledPlugins } from "#workflows/bundled-plugins";
import { defaultOutputPath, formatFailure } from "./command.js";
import { publishOutputFiles } from "./output-files.js";
import { gamePlugins } from "./plugins.js";
/**
 * Assembles a source file into a binary output.
 * @param parsed The parsed CLI arguments.
 * @param cwd The current working directory.
 * @returns The exit code.
 */
export const assemble = async (parsed, cwd) => {
    const inputFile = path.resolve(cwd, parsed.input);
    if (!fs.existsSync(inputFile)) {
        console.error(`Error: Input file '${inputFile}' not found.`);
        return 1;
    }
    const explicitConfig = parsed.configFile
        ? path.resolve(cwd, parsed.configFile)
        : path.resolve(cwd, PROJECT_CONFIG_FILENAME);
    const hasProjectConfiguration = fs.existsSync(explicitConfig);
    const pluginModules = parsed.plugins.map((module) => ({ module }));
    const overrides = {
        ...(parsed.target === undefined ? {} : { target: parsed.target }),
        ...(parsed.architecture === undefined ? {} : { architecture: parsed.architecture }),
        ...(parsed.includePaths.length === 0 ? {} : { includePaths: parsed.includePaths }),
        ...(Object.keys(parsed.pluginOptions).length === 0
            ? {}
            : { pluginOptions: parsed.pluginOptions }),
    };
    const useSnesHostDefault = !hasProjectConfiguration && pluginModules.length === 0;
    let loaded;
    let assembler;
    try {
        loaded = await loadProjectEnvironment({
            cwd,
            ...(parsed.configFile === undefined ? {} : { configFile: parsed.configFile }),
            pluginModules,
            bundledPlugins: createBundledPlugins(gamePlugins),
            overrides,
            ...(useSnesHostDefault
                ? {
                    defaults: {
                        plugins: [{ module: "snes" }],
                        target: SNES_TARGET_ID,
                        includePaths: ["./"],
                    },
                }
                : {}),
        });
        const fileProvider = new NodeAssemblyFileProvider();
        const baseImage = parsed.baseImage
            ? fileProvider.readFile(path.resolve(cwd, parsed.baseImage))
            : undefined;
        assembler = new Assembler({
            environment: loaded.environment,
            target: loaded.target,
            architecture: loaded.architecture,
            targetOptions: loaded.targetOptions,
            baseImage,
            fileProvider,
            collectSourceMetadata: parsed.debug ? "debug-map" : false,
        });
        // The core base image supplies reads. CLI patching also preserves every unwritten byte.
        // A growable array lets source directives extend the image beyond its original length.
        if (baseImage) {
            assembler.outputBytes = Array.from(baseImage);
        }
        assembler.setIncludePaths([...new Set([path.dirname(inputFile), ...loaded.includePaths])]);
        assembler.setCurrentFile(inputFile);
        if (parsed.verbose) {
            console.log(`Plugins: ${loaded.configuration.plugins.map((plugin) => plugin.pluginId).join(", ")}`);
            console.log(`Target: ${loaded.target}`);
            console.log(`Architecture: ${loaded.architecture}`);
        }
        const source = fileProvider.readTextFile(inputFile);
        assembler.assembleProgram(assembler.buildProgramModel(source, inputFile, 0));
        const extension = loaded.environment.getTarget(loaded.target).defaultOutputExtension;
        const outputFile = parsed.output
            ? path.resolve(cwd, parsed.output)
            : defaultOutputPath(inputFile, extension);
        const output = assembler.getBinaryOutput();
        const outputs = [{ file: outputFile, contents: output }];
        let debugMapFile;
        if (parsed.debug) {
            // Includes containing only constants and binary inputs still determine the emitted bytes.
            // Record them so editor snapshots from CLI builds expire when those dependencies change.
            if (loaded.configuration.configFile) {
                fileProvider.readFiles.add(loaded.configuration.configFile);
            }
            for (const dependency of fileProvider.readFiles) {
                const snapshot = assembler.assetAssembly.snapshot(dependency);
                if (snapshot) {
                    assembler.addressToLineMapping.registerDependencySnapshot(dependency, snapshot);
                }
                else {
                    assembler.addressToLineMapping.getFileIndex(dependency);
                }
            }
            debugMapFile = parsed.debugMap
                ? path.resolve(cwd, parsed.debugMap)
                : `${outputFile}.debug.json.gz`;
            const debugMap = createDebugMap({
                target: loaded.target,
                output,
                mapping: assembler.addressToLineMapping,
                dependencyKinds: assembler.assetAssembly.dependencies,
                sourceRoot: path.dirname(inputFile),
            });
            const json = serializeDebugMap(debugMap);
            outputs.push({
                file: debugMapFile,
                contents: debugMapFile.endsWith(".gz") ? gzipDebugMap(json) : json,
            });
        }
        await publishOutputFiles(outputs, [
            inputFile,
            loaded.configuration.configFile ?? explicitConfig,
        ]);
        console.log(`Success: Output written to '${outputFile}'.`);
        if (debugMapFile) {
            console.log(`Debug map: '${debugMapFile}'.`);
        }
        return 0;
    }
    catch (error) {
        console.error(`Compilation failed: ${formatFailure(error)}`);
        return 1;
    }
    finally {
        // Session cleanup can throw too. The owned plugin environment still needs disposal.
        try {
            assembler?.dispose();
        }
        finally {
            await loaded?.dispose();
        }
    }
};
//# sourceMappingURL=assemble.js.map