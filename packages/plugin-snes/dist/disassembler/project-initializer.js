import * as fs from "node:fs";
import path from "node:path";
import { ANALYSIS_PROJECT_FORMAT, ANALYSIS_PROJECT_SCHEMA_VERSION, RomImage, SA1_ANALYSIS_STATE_FIELDS, SNES_ANALYSIS_STATE_FIELDS, SNES_ANALYSIS_STATE_MASKS, openAnalysisProjectStore, analysisProjectRevision, assertAnalysisProjectRevision, commitAnalysisProjectViewUpdate, validateAnalysisProject, validateProjectRom, publishAnalysisProject, } from "#disassembler";
import { validateSourceCodeWithdrawals, } from "#disassembler/source-project";
import { snesRomAddressSpace } from "../target/address-space.js";
import { analyzeSnes65816 } from "./65816-analysis.js";
import { createSnesAddressContext, SNES_CPU_ADDRESS_SPACE, SNES_FILE_ADDRESS_SPACE, SNES_SRAM_ADDRESS_SPACE_DESCRIPTOR, SNES_WRAM_ADDRESS_SPACE_DESCRIPTOR, } from "./address-identities.js";
import { lostCodeRanges } from "./code-preservation.js";
import { analyzeCx4RuntimeCode, CX4_PROGRAM_SPACE } from "./cx4-runtime-code.js";
import { importDizRaw } from "./dizraw-import.js";
import { detectSnesRom, isSnesMapper, } from "./rom-header.js";
import { analyzeSnesRuntimeCode } from "./runtime-code.js";
import { SPC700_ARAM_ADDRESS_SPACE_DESCRIPTOR } from "./spc700-address-space.js";
import { analyzeSpc700RuntimeCode } from "./spc700-runtime-code.js";
import { analyzeSpc700Uploads } from "./spc700-uploads.js";
import { SUPERFX_ROM_ADDRESS_SPACE_DESCRIPTOR } from "./superfx-address-space.js";
import { analyzeSuperFxRuntimeCode } from "./superfx-runtime-code.js";
/** Stable target id written to native SNES analysis projects. */
const TARGET_ID = "snes.sfc";
const ARCHITECTURE_ID = "snes.65816";
/** Stable digit grouping for progress messages, independent of the worker locale. */
const count = (value) => value.toLocaleString("en-US");
const MAX_PERSISTED_RUNTIME_ENTRY_POINTS = 1_000_000;
/** Thrown when a project operation observes an aborted signal. */
export class SnesProjectInitializationCancelledError extends Error {
    constructor() {
        super("SNES project initialization was cancelled.");
        this.name = "SnesProjectInitializationCancelledError";
    }
}
/** Return an empty shard bundle used before the first analysis pass. */
const emptyShards = () => ({
    analysis: [],
    annotations: [],
    labels: [],
    comments: [],
    regions: [],
    runtime: [],
    evidence: [],
    imports: [],
});
/**
 * Emit a structured progress event when a callback is configured.
 * @param options Operation options carrying the progress hook.
 * @param stage Current initialization stage.
 * @param message Human-readable status line.
 */
const report = (options, stage, message) => options.onProgress?.({ stage, message });
/** Throw the cancellation error when the supplied signal is already aborted. */
const throwIfCancelled = (signal) => {
    if (signal?.aborted) {
        throw new SnesProjectInitializationCancelledError();
    }
};
/** Reject compressed or misnamed Diz sidecar paths before reading bytes. */
const assertDizRawFile = (file) => {
    if (path.extname(file).toLowerCase() !== ".dizraw") {
        throw new Error("Only uncompressed .dizraw imports are supported. Compressed .diz input is not supported.");
    }
};
/** Read and import one `.dizraw` file against the expected ROM size. */
const importDizRawFile = (file, rom) => {
    assertDizRawFile(file);
    return importDizRaw(fs.readFileSync(file, "utf8"), {
        sourceName: path.basename(file),
        expectedRomSize: rom.length,
    });
};
/** Require a missing or empty directory before staging project files. */
const ensureWritableDestination = (directory) => {
    if (!fs.existsSync(directory)) {
        return;
    }
    const stat = fs.statSync(directory);
    if (!stat.isDirectory()) {
        throw new Error(`Destination '${directory}' is not a directory.`);
    }
    if (fs.readdirSync(directory).length > 0) {
        throw new Error(`Destination '${directory}' must be empty.`);
    }
};
/** Create a unique sibling temp directory under the destination parent. */
const temporarySibling = (destination, suffix) => {
    const resolved = path.resolve(destination);
    const parent = path.dirname(resolved);
    fs.mkdirSync(parent, { recursive: true });
    return fs.mkdtempSync(path.join(parent, `.${path.basename(resolved)}.${suffix}-`));
};
/** Best-effort recursive delete used when abandoning staging trees. */
const removeDirectory = (directory) => {
    fs.rmSync(directory, { recursive: true, force: true });
};
/**
 * Atomically replaces a missing or empty destination with a completely prepared staging tree.
 * Existing non-empty destinations are never merged or overwritten.
 * @param staging Fully prepared sibling directory.
 * @param destination Missing or empty destination directory.
 */
const commitStagedDirectory = (staging, destination) => {
    const resolved = path.resolve(destination);
    ensureWritableDestination(resolved);
    if (!fs.existsSync(resolved)) {
        fs.renameSync(staging, resolved);
        return;
    }
    const backup = `${resolved}.empty-${path.basename(staging)}`;
    fs.renameSync(resolved, backup);
    try {
        fs.renameSync(staging, resolved);
        fs.rmdirSync(backup);
    }
    catch (error) {
        if (!fs.existsSync(resolved) && fs.existsSync(backup)) {
            fs.renameSync(backup, resolved);
        }
        throw error;
    }
};
/**
 * Loads a ROM and optional DizRaw project without writing anything.
 * The result contains ranked mapper candidates and whether the host must ask the user to choose.
 * @param options ROM, optional DizRaw file, and operation controls.
 * @returns Ranked detection and import metadata.
 */
export const probeSnesProject = (options) => {
    throwIfCancelled(options.signal);
    report(options, "probe", "Reading ROM and detecting the SNES cartridge mapping.");
    const rom = RomImage.load(path.resolve(options.romFile), options.headerSize === undefined ? {} : { headerSize: options.headerSize });
    const detection = detectSnesRom(rom, {
        ...(options.mapper === undefined ? {} : { mapper: options.mapper }),
        ...(options.headerSize === undefined ? {} : { headerSize: options.headerSize }),
    });
    throwIfCancelled(options.signal);
    const imported = options.dizRawFile
        ? importDizRawFile(path.resolve(options.dizRawFile), rom)
        : undefined;
    const detectedMapper = detection.mapper;
    const importedMapper = imported?.mapping.mapper;
    const conflict = options.mapper === undefined &&
        detectedMapper !== undefined &&
        importedMapper !== undefined &&
        detectedMapper !== importedMapper;
    const ambiguous = options.mapper === undefined && detectedMapper === undefined;
    let mapperSelectionReason;
    if (conflict) {
        mapperSelectionReason = `.dizraw mapper '${importedMapper}' conflicts with detected mapper '${detectedMapper}'.`;
    }
    else if (ambiguous) {
        mapperSelectionReason = detection.message ?? "SNES mapper detection is ambiguous.";
    }
    return {
        target: TARGET_ID,
        architecture: ARCHITECTURE_ID,
        rom: rom.identity,
        detection,
        ...(imported
            ? {
                dizRaw: {
                    mapping: imported.mapping,
                    report: imported.report,
                    metadataBytes: imported.metadataBytes,
                },
            }
            : {}),
        mapperSelectionRequired: conflict || ambiguous,
        ...(mapperSelectionReason ? { mapperSelectionReason } : {}),
    };
};
/**
 * Creates a native analysis project through a staged sibling directory.
 * @param options ROM, mapping, import, and destination options.
 * @returns Committed project and import summary.
 */
export const createSnesAnalysisProject = (options) => {
    const projectDirectory = path.resolve(options.projectDirectory);
    ensureWritableDestination(projectDirectory);
    const probe = probeSnesProject(options);
    if (probe.mapperSelectionRequired || probe.detection.mapper === undefined) {
        throw new Error(`${probe.mapperSelectionReason ?? "SNES mapper detection is ambiguous."} Select an explicit mapper before creating the project.`);
    }
    throwIfCancelled(options.signal);
    report(options, "create", "Creating the native analysis project.");
    const rom = RomImage.load(path.resolve(options.romFile), {
        headerSize: probe.rom.headerSize,
    });
    const imported = options.dizRawFile
        ? importDizRawFile(path.resolve(options.dizRawFile), rom)
        : undefined;
    const mapper = options.mapper ?? probe.detection.mapper;
    const importWarnings = imported && options.mapper && options.mapper !== imported.mapping.mapper
        ? [
            ...imported.report.warnings,
            `Explicit mapper '${options.mapper}' overrides imported mapper '${imported.mapping.mapper}'.`,
        ]
        : imported?.report.warnings;
    const importReport = imported
        ? { ...imported.report, ...(importWarnings ? { warnings: importWarnings } : {}) }
        : undefined;
    let mappingSource = "detected";
    if (options.mapper) {
        mappingSource = "override";
    }
    else if (imported) {
        mappingSource = "import";
    }
    const mapping = {
        mapper,
        ...((imported?.mapping.speed ?? probe.detection.speed)
            ? { speed: imported?.mapping.speed ?? probe.detection.speed }
            : {}),
        ...(probe.detection.headerOffset === undefined
            ? {}
            : { headerOffset: probe.detection.headerOffset }),
        source: mappingSource,
        candidates: probe.detection.candidates,
    };
    const project = {
        manifest: {
            format: ANALYSIS_PROJECT_FORMAT,
            schemaVersion: ANALYSIS_PROJECT_SCHEMA_VERSION,
            target: TARGET_ID,
            rom: rom.identity,
            mapping,
            addressSpaces: [
                { id: SNES_FILE_ADDRESS_SPACE, name: "ROM file offset", addressBits: 24, kind: "file" },
                { id: SNES_CPU_ADDRESS_SPACE, name: "SNES CPU bus", addressBits: 24, kind: "cpu" },
                SNES_WRAM_ADDRESS_SPACE_DESCRIPTOR,
                SNES_SRAM_ADDRESS_SPACE_DESCRIPTOR,
                SPC700_ARAM_ADDRESS_SPACE_DESCRIPTOR,
                SUPERFX_ROM_ADDRESS_SPACE_DESCRIPTOR,
            ],
        },
        shards: imported
            ? { ...imported.shards, imports: importReport ? [importReport] : [] }
            : emptyShards(),
    };
    const staging = temporarySibling(projectDirectory, "analysis");
    try {
        const manifest = publishAnalysisProject(staging, project).manifest;
        validateAnalysisProject(staging, rom);
        throwIfCancelled(options.signal);
        commitStagedDirectory(staging, projectDirectory);
        return {
            projectDirectory,
            probe,
            manifest,
            ...(importReport ? { importReport } : {}),
        };
    }
    catch (error) {
        removeDirectory(staging);
        throw error;
    }
};
/** Collect half-open ROM intervals covered by published CFG nodes. */
const codeRanges = (records) => records.flatMap((record) => record.kind === "cfg-node" && record.fileOffset !== undefined
    ? [{ start: record.fileOffset, end: record.fileOffset + record.size }]
    : []);
/**
 * Runs bounded conservative 65816 analysis and atomically updates the native project.
 * Completion describes explored work, not proof that all code was found. An incomplete pass that
 * would discard previously decoded code outside reviewed ranges throws before replacing saved analysis. This synchronous
 * operation checks cancellation at phase boundaries and cannot observe queued abort callbacks mid-pass.
 * @param options Project, ROM, entry points, and work limits.
 * @returns Structured analysis counts and completion state.
 */
export const analyzeSnesProject = (options) => {
    throwIfCancelled(options.signal);
    const started = Date.now();
    const elapsed = () => `${((Date.now() - started) / 1000).toFixed(1)}s elapsed`;
    const progress = (stage, message) => report(options, stage, `${message} (${elapsed()})`);
    progress("analyze", "Phase 1/6: preparing SQL instruction indexes.");
    const projectDirectory = path.resolve(options.projectDirectory);
    const store = openAnalysisProjectStore(projectDirectory);
    let previousCode = [];
    const loaded = (() => {
        try {
            if (store.researchInputsIdentity() !== options.research?.hash) {
                throw new Error("Analysis requires the selected Git research snapshot.");
            }
            const snapshot = store.manifest();
            const revision = analysisProjectRevision(snapshot);
            store.prepareAnnotationQueries();
            progress("analyze", "Phase 2/6: grouping captured instruction variants in SQLite.");
            const groupingStarted = Date.now();
            const sa1Board = ["sa1rom", "bigsa1rom"].includes(snapshot.mapping.mapper);
            store.runtimeInstructionVariants(ARCHITECTURE_ID, SNES_CPU_ADDRESS_SPACE, sa1Board ? SA1_ANALYSIS_STATE_FIELDS : SNES_ANALYSIS_STATE_FIELDS, SNES_ANALYSIS_STATE_MASKS, (processedObservations, totalObservations) => {
                const percent = totalObservations === 0 ? 100 : (processedObservations / totalObservations) * 100;
                let remaining = "estimating remaining time";
                if (processedObservations > 0) {
                    const seconds = (Date.now() - groupingStarted) / 1000;
                    remaining = `~${((seconds * (totalObservations - processedObservations)) / processedObservations).toFixed(1)}s remaining`;
                }
                if (processedObservations === totalObservations) {
                    remaining = "grouping input complete";
                }
                throwIfCancelled(options.signal);
                options.onProgress?.({
                    stage: "analyze",
                    message: `Phase 2/6: grouped ${count(processedObservations)}/${count(totalObservations)} captured instruction observations (${percent.toFixed(1)}%, ${remaining}; ${elapsed()}).`,
                    processedObservations,
                    totalObservations,
                });
            });
            progress("analyze", "Phase 3/6: loading metadata, execution seeds and known code.");
            return store.transaction(() => {
                assertAnalysisProjectRevision(store, revision);
                const manifest = store.manifest();
                const view = {
                    labels: store.loadTable("labels"),
                    comments: store.loadTable("comments"),
                    annotations: store.loadTable("annotations"),
                    regions: store.loadTable("regions"),
                    evidence: store.loadTable("evidence"),
                    imports: [],
                    analysis: store.analysisByKinds(["target-override", "target-set"]),
                    // Static seeds consume execution PCs only. MMIO observations remain queryable evidence;
                    // materializing them here can exhaust the heap without contributing to code analysis.
                    runtime: store.runtimeExecutionSeeds(ARCHITECTURE_ID, SNES_CPU_ADDRESS_SPACE),
                };
                // Reanalysis consumes decoder variants and seed totals. All original facts stay
                // authoritative in SQLite and are excluded from the metadata-only commit below.
                store.validateView(view);
                previousCode = store.codeRanges();
                const retiredIds = view.evidence
                    .filter((record) => record.sourceId === "snes.function-roles.v1")
                    .map((record) => record.id);
                return {
                    manifest,
                    view,
                    revision,
                    retainedRuntimeEvidence: store.runtimeEvidenceReferences(retiredIds),
                };
            }, false);
        }
        finally {
            store.close();
        }
    })();
    progress("analyze", `Loaded ${count(loaded.view.annotations.length)} annotations, ${count(loaded.view.labels.length)} labels, ${count(loaded.view.runtime.length)} execution seeds and ${count(previousCode.length)} known code ranges.`);
    const rom = RomImage.load(path.resolve(options.romFile), {
        headerSize: loaded.manifest.rom.headerSize,
    });
    validateProjectRom(loaded.manifest, rom);
    const codeWithdrawals = validateSourceCodeWithdrawals(options.codeWithdrawals, rom.length);
    const mapper = loaded.manifest.mapping.mapper;
    if (!isSnesMapper(mapper)) {
        throw new Error(`Unsupported SNES mapper '${mapper}'.`);
    }
    const addressContext = createSnesAddressContext(mapper);
    const editableRecords = loaded.view.analysis.filter((record) => record.kind === "target-override" || record.kind === "target-set");
    const targetOverrides = editableRecords.filter((record) => record.kind === "target-override");
    const targetSets = editableRecords.filter((record) => record.kind === "target-set");
    const configured = new Map();
    for (const entry of options.entryPoints ?? []) {
        if (snesRomAddressSpace.toOutputOffset(entry.address, addressContext) < 0) {
            continue;
        }
        const previous = configured.get(entry.address);
        configured.set(entry.address, previous
            ? {
                ...previous,
                evidence: [
                    ...new Set([...(previous.evidence ?? []), ...(entry.evidence ?? [])]),
                ].toSorted(),
            }
            : entry);
    }
    const runtimeCandidates = new Map();
    for (const record of loaded.view.runtime) {
        if (record.kind !== "runtime-execution" ||
            record.architecture !== ARCHITECTURE_ID ||
            record.addressSpace !== SNES_CPU_ADDRESS_SPACE) {
            continue;
        }
        const candidate = runtimeCandidates.get(record.address) ?? {
            address: record.address,
            count: 0,
            evidence: new Set(),
        };
        candidate.count += record.count;
        for (const id of record.evidence) {
            candidate.evidence.add(id);
        }
        runtimeCandidates.set(record.address, candidate);
    }
    const rankedRuntime = [...runtimeCandidates.values()].toSorted((left, right) => right.count - left.count || left.address - right.address);
    const sa1Board = mapper === "sa1rom" || mapper === "bigsa1rom";
    let addedRuntimeSeeds = 0;
    for (const candidate of rankedRuntime) {
        // SA-1 bank selectors may change between visits. The captured-byte pass resolves these PCs.
        if (sa1Board) {
            break;
        }
        // RAM PCs are decoded from captured bytes below, not queued as ROM seeds.
        if (snesRomAddressSpace.toOutputOffset(candidate.address, addressContext) < 0) {
            continue;
        }
        const previous = configured.get(candidate.address);
        if (previous) {
            configured.set(candidate.address, {
                ...previous,
                evidence: [...new Set([...(previous.evidence ?? []), ...candidate.evidence])].toSorted(),
            });
            continue;
        }
        if (addedRuntimeSeeds >= MAX_PERSISTED_RUNTIME_ENTRY_POINTS) {
            continue;
        }
        configured.set(candidate.address, {
            id: `runtime-${candidate.address.toString(16).padStart(6, "0")}`,
            address: candidate.address,
            kind: "observation",
            evidence: [...candidate.evidence].toSorted(),
        });
        addedRuntimeSeeds++;
    }
    const runtimeSeeds = rankedRuntime.filter(({ address }) => configured.has(address)).length;
    progress("analyze", `Phase 4/6: exploring static control flow from ${count(configured.size)} entry points.`);
    // Retain the publication records, not the worklist CFG and its decoded abstract-state graph.
    // The latter is much larger and has no consumers during captured decoding or SQLite publication.
    const result = (() => {
        const analysis = analyzeSnes65816(rom, mapper, {
            retainGraph: false,
            compactContextIds: true,
            onProgress: ({ processedWorkItems, queuedWorkItems, instructions }) => {
                throwIfCancelled(options.signal);
                progress("analyze", `Phase 4/6: ${count(processedWorkItems)} work items processed, ${count(queuedWorkItems)} queued, ${count(instructions)} instructions decoded.`);
            },
            annotations: loaded.view.annotations,
            labels: loaded.view.labels,
            evidence: loaded.view.evidence,
            entryPoints: [...configured.values()],
            targetOverrides,
            targetSets,
            ...(options.maxWorkItems === undefined ? {} : { maxWorkItems: options.maxWorkItems }),
            ...(options.maxCallDepth === undefined ? {} : { maxCallDepth: options.maxCallDepth }),
        });
        throwIfCancelled(options.signal);
        const staticConflicts = analysis.records.reduce((total, record) => total + Number(record.kind === "conflict"), 0);
        progress("analyze", `Static pass ${analysis.status}: ${count(analysis.processedWorkItems)} work items, ${count(analysis.coverage.instructionCount)} instructions, ${count(staticConflicts)} conflicts. Phase 5/6: decoding captured instruction variants.`);
        const romBytes = rom.bytes();
        // Call contexts share immutable ROM bytes. A width change at the same offset must still
        // get its own slice, and captured instructions below retain their observed bytes.
        const bytesByOffset = new Map();
        for (const record of analysis.records) {
            if (record.kind === "cfg-node" && record.fileOffset !== undefined) {
                let bytes = bytesByOffset.get(record.fileOffset);
                if (bytes?.length !== record.size) {
                    bytes = Array.from(romBytes.subarray(record.fileOffset, record.fileOffset + record.size));
                    bytesByOffset.set(record.fileOffset, bytes);
                }
                Object.assign(record, { bytes });
            }
        }
        return {
            status: analysis.status,
            processedWorkItems: analysis.processedWorkItems,
            incompleteReasons: analysis.incompleteReasons,
            annotations: analysis.annotations,
            evidenceRecords: analysis.evidenceRecords,
            records: analysis.records,
        };
    })();
    const capturedStore = openAnalysisProjectStore(projectDirectory);
    const capturedRecords = (() => {
        try {
            const variants = capturedStore.runtimeInstructionVariants(ARCHITECTURE_ID, SNES_CPU_ADDRESS_SPACE, sa1Board ? SA1_ANALYSIS_STATE_FIELDS : SNES_ANALYSIS_STATE_FIELDS, SNES_ANALYSIS_STATE_MASKS, undefined, (representatives) => {
                throwIfCancelled(options.signal);
                progress("analyze", `Phase 5/6: staged ${count(representatives)} instruction representatives in storage order.`);
            });
            return capturedStore.transaction(() => {
                assertAnalysisProjectRevision(capturedStore, loaded.revision);
                const cpuRecords = analyzeSnesRuntimeCode(loaded.view, rom, mapper, variants, (message) => {
                    throwIfCancelled(options.signal);
                    progress("analyze", `Phase 5/6: ${message}`);
                });
                const spaces = loaded.manifest.addressSpaces;
                const sa1 = spaces.some((space) => space.id === "snes.sa1.bus")
                    ? analyzeSnesRuntimeCode(loaded.view, rom, mapper, capturedStore.runtimeRecordsByKinds(["runtime-instruction"], "snes.sa1"), undefined, "snes.sa1")
                    : [];
                const gsu = spaces.some((space) => space.id === "snes.superfx.bus")
                    ? analyzeSuperFxRuntimeCode(rom, capturedStore.runtimeRecordsByKinds(["runtime-instruction"], "snes.superfx"))
                    : [];
                const spc = analyzeSpc700RuntimeCode(rom, capturedStore.runtimeRecordsByKinds(["runtime-instruction"], "snes.spc700"));
                const cx4 = spaces.some((space) => space.id === CX4_PROGRAM_SPACE)
                    ? analyzeCx4RuntimeCode(rom, capturedStore.runtimeRecordsByKinds(["runtime-instruction"], "snes.cx4"))
                    : [];
                return cpuRecords.concat(sa1, gsu, spc, cx4);
            }, false);
        }
        finally {
            capturedStore.close();
        }
    })();
    const uploads = analyzeSpc700Uploads(rom, loaded.view, {
        maxWorkItems: options.maxWorkItems,
        maxCallDepth: options.maxCallDepth,
    }, result.processedWorkItems);
    // Allocate the final list once. Growing it by spread can keep several multi-million-slot
    // backing arrays live while the complete static and captured graphs are resident.
    const analysisRecords = new Array().concat(editableRecords, result.records, uploads.records, capturedRecords);
    const incomplete = result.status === "incomplete" || uploads.incompleteReasons.length > 0;
    let withdrawnCode;
    if (incomplete) {
        const lost = lostCodeRanges(previousCode, codeRanges(analysisRecords));
        const unreviewed = codeWithdrawals.length ? lostCodeRanges(lost, codeWithdrawals) : lost;
        if (unreviewed.length > 0) {
            const bytes = unreviewed.reduce((total, range) => total + range.end - range.start, 0);
            // Show a bounded set of exact intervals even when the decode produces many context warnings.
            const intervals = unreviewed.slice(0, 8).map(({ start, end }) => {
                const startHex = start.toString(16).toUpperCase().padStart(6, "0");
                const endHex = end.toString(16).toUpperCase().padStart(6, "0");
                return `[$${startHex}, $${endHex})`;
            });
            const omitted = unreviewed.length > intervals.length
                ? ` and ${unreviewed.length - intervals.length} more ranges`
                : "";
            throw new Error(`Incomplete analysis would discard ${bytes} known code byte(s) at ROM offsets ${intervals.join(", ")}${omitted}. ` +
                "The previous analysis was preserved. " +
                "Increase the analysis limits, narrow entry points, or record reviewed codeWithdrawals before regenerating source.");
        }
        if (lost.length) {
            withdrawnCode = lost;
        }
    }
    const annotations = [
        ...loaded.view.annotations.filter((annotation) => !annotation.id.startsWith("static:65816:")),
        ...result.annotations,
    ];
    // Only reserved detector-owned comments are removed. Manual wording is never an ownership signal.
    const comments = loaded.view.comments.filter((comment) => !comment.id.startsWith("heuristic:snes:"));
    const retainedEvidence = new Set(loaded.retainedRuntimeEvidence);
    for (const records of [
        loaded.view.labels,
        comments,
        annotations,
        loaded.view.regions,
        analysisRecords,
    ]) {
        for (const record of records) {
            for (const id of record.evidence) {
                retainedEvidence.add(id);
            }
        }
    }
    const evidence = [
        ...loaded.view.evidence.filter((record) => record.sourceId !== "snes.65816.static-v1" &&
            !uploads.evidence.has(record.id) &&
            (!record.id.startsWith("static:spc700:upload:") || retainedEvidence.has(record.id)) &&
            // User records may have adopted old detector provenance. Keep those references valid.
            (record.sourceId !== "snes.function-roles.v1" || retainedEvidence.has(record.id)) &&
            !record.id.startsWith("detector:vector:")),
        ...result.evidenceRecords,
        ...uploads.evidence.values(),
    ];
    // Compare byte unions rather than instruction counts: mirrored contexts and changed boundaries
    // must not inflate the import report's gains. Navigation retains a real instruction identity.
    const addedRanges = lostCodeRanges(codeRanges(analysisRecords), previousCode);
    const codeNodes = analysisRecords
        .filter((record) => record.kind === "cfg-node" && record.fileOffset !== undefined)
        .toSorted((left, right) => left.fileOffset - right.fileOffset);
    let codeIndex = 0;
    const addedCode = addedRanges.map((range) => {
        while (codeIndex < codeNodes.length &&
            codeNodes[codeIndex].fileOffset + codeNodes[codeIndex].size <= range.start) {
            codeIndex++;
        }
        const node = codeNodes[codeIndex];
        return {
            start: range.start,
            end: range.end,
            addressSpace: node.addressSpace,
            address: node.address,
            recordIds: [node.id],
        };
    });
    progress("commit", `Phase 6/6: publishing ${count(analysisRecords.length)} analysis records, ${count(annotations.length)} annotations, ${count(comments.length)} comments and ${count(evidence.length)} evidence records.`);
    throwIfCancelled(options.signal);
    const updates = {
        analysis: analysisRecords,
        comments,
        annotations,
        evidence,
    };
    const written = (() => {
        if (!options.research) {
            return commitAnalysisProjectViewUpdate(projectDirectory, loaded, updates).manifest;
        }
        const publication = openAnalysisProjectStore(projectDirectory);
        try {
            const manifest = publication.transaction(() => {
                options.assertResearchCurrent?.();
                throwIfCancelled(options.signal);
                assertAnalysisProjectRevision(publication, loaded.revision);
                publication.replaceResearchAnalysis(options.research, updates, (collection) => progress("commit", `Phase 6/6: prepared ${collection}; validating the atomic analysis publication.`), loaded.view);
                // Research publication validates the complete projected graph using this revision-pinned
                // view. Retained runtime provenance is checked in SQLite in the same writer transaction.
                progress("commit", "Phase 6/6: validated selected research and complete derived graph.");
                return publication.manifest();
            });
            publication.writePointer(projectDirectory);
            return manifest;
        }
        finally {
            publication.close();
        }
    })();
    return {
        projectDirectory,
        manifest: written,
        status: incomplete ? "incomplete" : "complete",
        ...(withdrawnCode ? { withdrawnCode } : {}),
        instructions: analysisRecords.filter((record) => record.kind === "cfg-node").length,
        capturedInstructions: capturedRecords.filter((record) => record.kind === "cfg-node").length,
        addedCode,
        runtimePcsWithoutCode: (() => {
            const covered = new Set(analysisRecords
                .filter((record) => record.kind === "cfg-node")
                .map((record) => record.address));
            return rankedRuntime.filter((record) => !covered.has(record.address)).length;
        })(),
        functions: analysisRecords.filter((record) => record.kind === "function").length,
        conflicts: analysisRecords.filter((record) => record.kind === "conflict").length,
        unresolved: analysisRecords.filter((record) => record.kind === "unresolved").length,
        processedWorkItems: result.processedWorkItems + uploads.processedWorkItems,
        runtimeSeeds,
        omittedRuntimeSeeds: rankedRuntime.filter(({ address }) => snesRomAddressSpace.toOutputOffset(address, addressContext) >= 0).length - runtimeSeeds,
        incompleteReasons: [...result.incompleteReasons, ...uploads.incompleteReasons],
    };
};
//# sourceMappingURL=project-initializer.js.map