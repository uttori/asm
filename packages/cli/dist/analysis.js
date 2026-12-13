import * as fs from "node:fs";
import path from "node:path";
import { canonicalJson } from "#core/canonical-json";
import { ANALYSIS_PROJECT_MANIFEST, RomImage, importRuntimeTraceIntoProject, openAnalysisProjectStore, loadAnalysisProjectView, compactAnalysisProject, DEFAULT_RUNTIME_TRACE_MAX_BYTES, validateProjectRom, } from "#disassembler";
import { isSnesMapper } from "#plugin-snes/config";
import { analyzeSnesProject, createSnesAnalysisProject } from "#plugin-snes/disassembler";
import { defaultOutputPath, formatFailure } from "./command.js";
/**
 * Creates an analysis project from a ROM file.
 * @param parsed The parsed CLI arguments.
 * @param cwd The current working directory.
 * @returns The exit code.
 */
const createAnalysisProject = (parsed, cwd) => {
    const inputFile = path.resolve(cwd, parsed.input);
    if (!fs.existsSync(inputFile)) {
        console.error(`Error: ROM file '${inputFile}' not found.`);
        return 1;
    }
    const outputDirectory = parsed.output
        ? path.resolve(cwd, parsed.output)
        : defaultOutputPath(inputFile, ".analysis");
    if (fs.existsSync(path.join(outputDirectory, ANALYSIS_PROJECT_MANIFEST))) {
        console.error(`Project creation failed: '${outputDirectory}' already contains an analysis project.`);
        return 1;
    }
    try {
        const result = createSnesAnalysisProject({
            romFile: inputFile,
            projectDirectory: outputDirectory,
            ...(parsed.mapper === undefined ? {} : { mapper: parsed.mapper }),
            ...(parsed.headerSize === undefined ? {} : { headerSize: parsed.headerSize }),
            ...(parsed.dizraw === undefined ? {} : { dizRawFile: path.resolve(cwd, parsed.dizraw) }),
        });
        console.log(`Success: Analysis project written to '${outputDirectory}'.`);
        if (result.importReport) {
            console.log(`Import: ${result.importReport.imported.metadataBytes} metadata bytes. ${result.importReport.unsupported.length} unsupported field group(s).`);
        }
        return 0;
    }
    catch (error) {
        console.error(`Project creation failed: ${formatFailure(error)}`);
        return 1;
    }
};
/**
 * Validates a project's analysis and ROM identity.
 * @param parsed The parsed CLI arguments.
 * @param cwd The current working directory.
 * @returns The exit code.
 */
const validateProject = (parsed, cwd) => {
    const directory = path.resolve(cwd, parsed.input);
    try {
        // The loader validates each runtime fact before passing it to this sink. Validation should
        // neither retain millions of facts nor reload the entire project to check its ROM identity.
        const loaded = loadAnalysisProjectView(directory, () => ({
            push: () => undefined,
            finish: () => [],
        }));
        const rom = parsed.rom
            ? RomImage.load(path.resolve(cwd, parsed.rom), { headerSize: loaded.manifest.rom.headerSize })
            : undefined;
        if (rom) {
            validateProjectRom(loaded.manifest, rom);
        }
        console.log(`Success: Analysis project '${directory}' is valid${rom ? " and its ROM identity matches" : ""}.`);
        return 0;
    }
    catch (error) {
        console.error(`Project validation failed: ${formatFailure(error)}`);
        return 1;
    }
};
/**
 * Imports a native instruction recording into a verified project.
 * The shared disk importer streams the capture without loading prior runtime history.
 * @param parsed Parsed command-line arguments.
 * @param cwd Current working directory.
 * @returns Process exit code.
 */
const importProjectEvidence = async (parsed, cwd) => {
    const directory = path.resolve(cwd, parsed.input);
    if (!parsed.rom) {
        console.error("Evidence import failed: --rom is required so project identity can be verified.");
        return 1;
    }
    if (!parsed.instructionTrace) {
        console.error("Evidence import failed: provide --instruction-trace.");
        return 1;
    }
    try {
        const store = openAnalysisProjectStore(directory);
        const manifest = (() => {
            try {
                return store.transaction(() => store.manifest(), false);
            }
            finally {
                store.close();
            }
        })();
        const rom = RomImage.load(path.resolve(cwd, parsed.rom), {
            headerSize: manifest.rom.headerSize,
        });
        validateProjectRom(manifest, rom);
        if (!isSnesMapper(manifest.mapping.mapper)) {
            throw new Error(`Unsupported SNES mapper '${manifest.mapping.mapper}'.`);
        }
        const filename = path.resolve(cwd, parsed.instructionTrace);
        const result = await importRuntimeTraceIntoProject(filename, directory, {
            projectRomContentSha256: manifest.rom.contentSha256,
            sourceName: path.basename(filename),
            indexMode: parsed.traceIndex ?? "analysis",
        }, {
            maxBytes: (parsed.traceMaxMiB ?? DEFAULT_RUNTIME_TRACE_MAX_BYTES / 1024 ** 2) * 1024 ** 2,
            onStage: (stage) => console.log(stage),
            storagePolicy: parsed.storagePolicy,
        });
        console.log(`Storage: ${JSON.stringify(result.storage)}`);
        for (const warning of result.warnings) {
            console.warn(warning);
        }
        const action = result.changed ? "updated" : "no-op reimport for";
        console.log(`Success: ${action} '${directory}'. ${result.added.runtime} new runtime record(s).`);
        console.log(`Import: ${result.report.format}: ${Object.values(result.report.imported).reduce((sum, count) => sum + count, 0)} normalized item(s), ${result.report.unsupported.reduce((sum, item) => sum + item.count, 0)} unsupported.`);
        return 0;
    }
    catch (error) {
        console.error(`Evidence import failed: ${formatFailure(error)}`);
        return 1;
    }
};
/**
 * Prints or writes deterministic runtime conflict and explanation diagnostics.
 * @param parsed Parsed command-line arguments.
 * @param cwd Current working directory.
 * @returns Process exit code.
 */
const reportProjectEvidence = (parsed, cwd) => {
    const directory = path.resolve(cwd, parsed.input);
    try {
        const store = openAnalysisProjectStore(directory);
        const inspection = (() => {
            try {
                return store.transaction(() => store.inspectEvidence(), false);
            }
            finally {
                store.close();
            }
        })();
        const text = canonicalJson(inspection);
        if (parsed.output) {
            const output = path.resolve(cwd, parsed.output);
            fs.mkdirSync(path.dirname(output), { recursive: true });
            fs.writeFileSync(output, text);
            console.log(`Success: Evidence report written to '${output}'.`);
        }
        else {
            console.log(text.trimEnd());
        }
        return 0;
    }
    catch (error) {
        console.error(`Evidence report failed: ${formatFailure(error)}`);
        return 1;
    }
};
/**
 * Analyzes a project's 65816 code.
 * @param parsed The parsed CLI arguments.
 * @param cwd The current working directory.
 * @returns The exit code.
 */
const analyzeProject = (parsed, cwd) => {
    const directory = path.resolve(cwd, parsed.input);
    if (!parsed.rom) {
        console.error("Analysis failed: --rom is required so project identity can be verified.");
        return 1;
    }
    try {
        const result = analyzeSnesProject({
            projectDirectory: directory,
            romFile: path.resolve(cwd, parsed.rom),
            entryPoints: parsed.entryPoints.map((address) => ({
                id: `cli-${address.toString(16).padStart(6, "0")}`,
                address,
            })),
            ...(parsed.maxWorkItems === undefined ? {} : { maxWorkItems: parsed.maxWorkItems }),
            ...(parsed.maxCallDepth === undefined ? {} : { maxCallDepth: parsed.maxCallDepth }),
        });
        console.log(`Success: ${result.status} 65816 analysis wrote ${result.instructions} instruction(s), ${result.functions} function candidate(s), ${result.conflicts} conflict(s), and ${result.unresolved} unresolved flow(s).`);
        console.log(`Runtime evidence: ${result.runtimeSeeds} observed PC(s) seeded as code. ${result.omittedRuntimeSeeds} omitted by the safety bound. Captured instruction variants: ${result.capturedInstructions}. Observed PCs without code: ${result.runtimePcsWithoutCode}.`);
        if (result.status === "incomplete") {
            console.log(`Incomplete: ${result.incompleteReasons.map((reason) => reason.message).join(" ")}`);
        }
        return 0;
    }
    catch (error) {
        console.error(`Analysis failed: ${formatFailure(error)}`);
        return 1;
    }
};
/**
 * Dispatch a validated invocation. Unexpected failures are reported by runCli's outer boundary.
 * @param parsed Parsed options with a required input already checked.
 * @param cwd Invocation working directory, captured before asynchronous work.
 * @returns Command status after its owned resources are released.
 */
export const runAnalysisCommand = async (parsed, cwd) => {
    if (parsed.command === "disassemble") {
        return createAnalysisProject(parsed, cwd);
    }
    if (parsed.command === "evidence-import") {
        return importProjectEvidence(parsed, cwd);
    }
    if (parsed.command === "evidence-report") {
        return reportProjectEvidence(parsed, cwd);
    }
    if (parsed.command === "analyze") {
        return analyzeProject(parsed, cwd);
    }
    if (parsed.command === "project-validate") {
        return validateProject(parsed, cwd);
    }
    if (parsed.command === "project-storage") {
        let store;
        try {
            store = openAnalysisProjectStore(path.resolve(cwd, parsed.input));
            const active = store;
            store.transaction(() => {
                if (parsed.storagePolicy) {
                    active.setStoragePolicy(parsed.storagePolicy);
                }
            });
            const maintenance = store.maintainStorage();
            console.log(JSON.stringify({
                policy: store.storagePolicy(),
                storage: { ...store.storageSnapshot(), optionalCacheBytes: store.storageCacheBytes() },
                captures: store.captureCatalog(),
                maintenance,
            }, null, 2));
            return 0;
        }
        catch (error) {
            console.error(`Storage maintenance failed: ${formatFailure(error)}`);
            return 1;
        }
        finally {
            store?.close();
        }
    }
    if (parsed.command === "project-compact") {
        try {
            const result = compactAnalysisProject(path.resolve(cwd, parsed.input), {
                analysisOnly: parsed.analysisOnly,
                onProgress: (message) => console.error(message),
            });
            console.log(`Success: compacted analysis storage. Freed ${(result.maintenance.removedBytes / 1024 / 1024).toFixed(1)} MiB.`);
            return result.maintenance.warnings.length ? 1 : 0;
        }
        catch (error) {
            console.error(`Project compaction failed: ${formatFailure(error)}`);
            return 1;
        }
    }
    throw new Error("Unsupported analysis command.");
};
//# sourceMappingURL=analysis.js.map