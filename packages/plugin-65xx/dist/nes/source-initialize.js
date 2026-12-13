import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { canonicalJson } from "#core/canonical-json";
import { openAnalysisProjectStore } from "#disassembler";
import { SourceInitialization, openSourceProject, sourceGit, sourceRepository, sourceContentHash, retainSourceGeneration, SOURCE_INPUT_ARCHIVE_FILE, SOURCE_GENERATION_FILE, synchronizeSourceResearch, sourceStatus, } from "#disassembler/source-project";
import { analyzeNesProject, createNesAnalysisProject, loadNesRom } from "./project.js";
import { buildNesSource } from "./source-build.js";
import { exportNesSource } from "./source-export.js";
import { nesGenerationOptionsHash } from "./source-generation.js";
/** Verify a complete cartridge in staging before adding an editable Git project beside original inputs. */
export async function initializeNesSourceProject(options) {
    const destination = path.resolve(options.directory);
    const initialization = new SourceInitialization(destination);
    if (options.mapper || options.dizRawFile) {
        throw new Error("NES initialization reads its mapper from iNES and does not import SNES research.");
    }
    const id = options.id ?? path.basename(destination).replaceAll(/[^\w.-]+/g, "-");
    if (!/^[\w.-]+$/.test(id)) {
        throw new Error("Project identity uses letters, digits, dots, underscores and hyphens.");
    }
    const romFile = path.resolve(options.rom);
    options.signal?.throwIfAborted();
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    const staging = path.join(path.dirname(destination), `.source-init-${randomUUID()}`);
    fs.mkdirSync(staging);
    const write = (name, bytes) => {
        const file = path.join(staging, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, bytes);
    };
    const json = (name, value) => write(name, canonicalJson(value));
    try {
        await sourceGit(staging, ["init", "-b", "main"]);
        // Git's configured author and signing/hooks are honored. Do not fabricate a user identity.
        await sourceGit(staging, ["var", "GIT_AUTHOR_IDENT"]);
        write(".gitignore", initialization.ignoreFile(romFile));
        fs.mkdirSync(path.join(staging, ".uttori-local"));
        fs.copyFileSync(romFile, path.join(staging, ".uttori-local/original.nes"), fs.constants.COPYFILE_EXCL);
        const localRom = path.join(staging, ".uttori-local/original.nes");
        const evidenceDirectory = path.join(staging, ".uttori-local/evidence");
        createNesAnalysisProject(evidenceDirectory, localRom);
        const { cartridge, rom } = loadNesRom(localRom);
        json(".uttori/project.json", {
            format: "uttori-source-project",
            version: 1,
            id,
            target: "65xx.nes",
            romSha256: rom.identity.contentSha256,
            sourceRoots: ["source"],
            researchRoots: [".uttori/research"],
            buildConfig: "source/uttori-asm.config.json",
            layout: ".uttori/layout.json",
            captures: ".uttori/captures.json",
            limits: options.limits,
        });
        json(".uttori/research/decisions.json", {
            format: "uttori-research",
            version: 1,
            project: id,
            romSha256: rom.identity.contentSha256,
            decisions: [],
        });
        json(".uttori/captures.json", {
            format: "uttori-capture-catalog",
            version: 1,
            romSha256: rom.identity.contentSha256,
            captures: [],
        });
        json(".uttori/layout.json", {
            format: "uttori-nes-layout",
            version: 1,
            romSha256: rom.identity.contentSha256,
            size: cartridge.size,
            states: [],
            extents: [],
        });
        const initial = exportNesSource(cartridge, [], rom.identity.contentSha256);
        for (const file of initial.files) {
            write(`source/${file.path}`, file.bytes);
        }
        const localBinding = {
            format: "uttori-source-local",
            version: 1,
            rom: ".uttori-local/original.nes",
            evidence: ".uttori-local/evidence",
            romFileSha256: rom.identity.sha256,
        };
        json(".uttori-local/project.json", localBinding);
        const project = await openSourceProject(staging);
        synchronizeSourceResearch(project);
        const analysis = analyzeNesProject({
            projectDirectory: evidenceDirectory,
            romFile: localRom,
            research: project.research,
            maxWorkItems: options.limits?.analysisWorkItems,
            maxCallDepth: options.limits?.analysisCallDepth,
            signal: options.signal,
            onProgress: (event) => options.onProgress?.(event.message),
        });
        const files = [];
        const store = openAnalysisProjectStore(evidenceDirectory);
        let evidenceSha256;
        let evidenceManifest;
        try {
            store.prepareAnnotationQueries();
            evidenceSha256 = store.transaction(() => {
                const view = store.sourceExportView();
                evidenceManifest = Buffer.from(canonicalJson(view.manifest));
                const identity = sourceContentHash(evidenceManifest);
                const exported = exportNesSource(cartridge, store.analysisByKinds(["cfg-node"]).filter((record) => record.kind === "cfg-node"), rom.identity.contentSha256);
                for (const file of exported.files) {
                    options.signal?.throwIfAborted();
                    const name = `source/${file.path}`;
                    write(name, file.bytes);
                    files.push({ ...file, path: name });
                }
                return identity;
            }, false);
        }
        finally {
            store.close();
        }
        const configFile = path.join(staging, "source/uttori-asm.config.json");
        const recipes = ["uttori-asm.config.json"].map((name) => ({
            path: name,
            bytes: fs.readFileSync(path.join(staging, "source", name)),
        }));
        json(".uttori/generation-inputs.json", {
            format: "uttori-nes-generation-inputs",
            version: 1,
            sourceRoot: "source",
            recipes: recipes.map((recipe) => recipe.path),
            pristineAssets: [],
            codeWithdrawals: [],
        });
        const inputFiles = [
            ...[
                ".uttori/project.json",
                ".uttori/generation-inputs.json",
                ".uttori/captures.json",
                ...project.research.files.map((file) => file.path),
                ...recipes.map((file) => `source/${file.path}`),
            ].map((name) => ({
                path: name,
                bytes: fs.readFileSync(path.join(staging, name)),
            })),
            { path: ".uttori/evidence-snapshot.json", bytes: evidenceManifest },
            {
                path: ".uttori/toolchain-snapshot.json",
                bytes: Buffer.from(canonicalJson(options.toolchainSnapshot ?? { sha256: options.toolchainSha256 })),
            },
        ];
        const loaded = await options.loadEnvironment(configFile);
        let baseline;
        try {
            options.onProgress?.("Verifying the complete original ROM before creating source history.");
            baseline = buildNesSource({
                root: staging,
                entrySource: "source/main.asm",
                environment: loaded.environment,
                includePaths: loaded.includePaths,
                targetOptions: loaded.targetOptions,
                expectedSize: cartridge.size,
                originalContent: cartridge.bytes(),
                outputDirectory: path.join(staging, ".uttori-local/builds"),
                configurationSha256: sourceContentHash(fs.readFileSync(configFile)),
                toolchainSha256: options.toolchainSha256,
                signal: options.signal,
            });
        }
        finally {
            await loaded.dispose();
        }
        // Keep the original map independently of the prunable rebuilt artifact cache.
        write(".uttori-local/original.debug.json", fs.readFileSync(baseline.debugMapFile));
        json(".uttori-local/project.json", {
            ...localBinding,
            originalDebugMapSha256: baseline.verification.debugMapSha256,
        });
        const repository = await sourceRepository(staging);
        const generation = await retainSourceGeneration(repository, {
            files,
            inputFiles,
            inputs: {
                project: id,
                romSha256: rom.identity.contentSha256,
                evidenceSha256,
                researchSha256: project.research.hash,
                captureCatalogSha256: sourceContentHash(canonicalJson({
                    format: "uttori-capture-catalog",
                    version: 1,
                    romSha256: rom.identity.contentSha256,
                    captures: [],
                })),
                toolchainSha256: options.toolchainSha256,
                optionsSha256: nesGenerationOptionsHash({
                    sourceRoot: "source",
                    recipes,
                    pristineAssets: [],
                    codeWithdrawals: [],
                }),
            },
        });
        // Attach the verified pure root to the initialized branch without creating another branch;
        // later source commits must retain this generation in their ancestry.
        await sourceGit(staging, ["update-ref", "HEAD", generation.commit]);
        await sourceGit(staging, ["read-tree", generation.commit]);
        write(SOURCE_INPUT_ARCHIVE_FILE, (await sourceGit(staging, ["show", `${generation.commit}:${SOURCE_INPUT_ARCHIVE_FILE}`]))
            .stdout);
        json(SOURCE_GENERATION_FILE, generation.descriptor);
        const readme = initialization.readme(`# ${id}\n\nEdit and commit source and research with Git. Private ROM, evidence and builds live in .uttori-local.\n\nBuild or run saved source from the editor. After changing evidence or research, Regenerate, review the changes, and Apply. Apply includes the saved changes in a conflict-free review. Save a Git checkpoint when the review has conflicts with saved edits. Resolve and stage any conflicts before choosing Finish.\n`);
        if (readme !== undefined) {
            write("README.md", readme);
        }
        write(".vscode/tasks.json", initialization.editorFile(".vscode/tasks.json", {
            version: "2.0.0",
            tasks: [
                {
                    label: "Build and Check",
                    type: "uttori-source",
                    action: "build",
                    project: "${workspaceFolder}",
                    group: { kind: "build", isDefault: true },
                },
            ],
        }));
        write(".vscode/launch.json", initialization.editorFile(".vscode/launch.json", {
            version: "0.2.0",
            configurations: [
                {
                    name: "Run/Debug Original ROM",
                    type: "uttori-asm",
                    request: "launch",
                    backend: "ares",
                    sourceOriginal: true,
                },
                {
                    name: "Run/Debug Rebuilt ROM",
                    type: "uttori-asm",
                    request: "launch",
                    backend: "ares",
                    sourceProject: true,
                },
            ],
        }));
        write(".vscode/settings.json", initialization.editorFile(".vscode/settings.json", {}));
        await sourceGit(staging, ["add", "--all"]);
        await initialization.commit(staging);
        // Hooks may intentionally edit or restage files; they cannot confer the earlier ROM proof on different inputs.
        if ((await sourceStatus(repository)).length ||
            files.some((file) => sourceContentHash(fs.readFileSync(path.join(staging, file.path))) !==
                sourceContentHash(file.bytes))) {
            throw new Error("Initialization hooks changed verified source. Review the hook before creating this project.");
        }
        const current = await openSourceProject(staging);
        if (current.research.hash !== project.research.hash ||
            current.configurationSha256 !== project.configurationSha256) {
            throw new Error("Initialization inputs changed before publication.");
        }
        await sourceGit(staging, ["update-ref", "-d", generation.ref, generation.commit]);
        await initialization.publish(staging, options.signal);
        return {
            directory: destination,
            entrySource: "source/main.asm",
            generation: generation.commit,
            verification: baseline.verification,
            analysis: {
                status: analysis.status,
                instructions: analysis.instructions,
                incompleteReasons: analysis.incompleteReasons,
            },
        };
    }
    finally {
        fs.rmSync(staging, { recursive: true, force: true });
    }
}
//# sourceMappingURL=source-initialize.js.map