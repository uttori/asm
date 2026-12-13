import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import {
  DebugAdapterInlineImplementation,
  EventEmitter,
  Uri,
  commands,
  debug,
  window,
  StatusBarAlignment,
  ProgressLocation,
  workspace,
  type DebugAdapter,
  type DebugAdapterDescriptor,
  type DebugAdapterDescriptorFactory,
  type DebugAdapterExecutable,
  type DebugConfiguration,
  type DebugConfigurationProvider,
  type DebugSession,
  type Event,
  type ExtensionContext,
  type WorkspaceFolder,
  type OutputChannel,
} from "vscode";

import { validateCaptureResult, type NativeCaptureFilePosition } from "#capture";
import { parseDebugMapBytes, validateDebugMap, type DebugMap } from "#core/debug-map";
import {
  DebugSidecarClient,
  DebugAdapterSession,
  NodeStdioSidecarTransport,
  ReplayDebugBackend,
  SidecarDebugBackend,
  createDebugMapReplayScript,
  createDebugSidecarSessionToken,
  type DebugBackend,
  type DebugAdapterSessionOptions,
  type DapProtocolMessage,
  type DapRequest,
  type ReplayScript,
  LosslessCaptureFileRecorder,
  NativeCaptureFileRecorder,
} from "#debug-adapter";
import { ARES_RSP_BACKEND_ID, ARES_RSP_CAPABILITIES } from "#debug-sidecar-ares/profile";
import { parseAresRuntimeManifest } from "#debug-sidecar-ares/runtime-manifest";
import { DEFAULT_RUNTIME_TRACE_MAX_BYTES, RomImage } from "#disassembler";
import { parseSourceProject, readSourceProjectLocalInputs } from "#disassembler/source-project";
import type { SnesSourceBuild } from "#plugin-snes/disassembler";

import { isAcceptedDebugMap, isStoredDebugMap } from "../analysis/debug-maps.js";
import {
  missingRuntimePath,
  runtimeBindingFromLaunch,
  runtimeExecutable,
} from "../runtime/binding.js";
import {
  onDidChangeRuntimeCapture,
  runtimeCapturePhase,
  setRuntimeCapturePhase,
} from "../runtime/capture-state.js";
import { LiveBusAnalysis } from "../runtime/live-bus-analysis.js";
import { acquireTraceLease } from "../runtime/trace-lease.js";
import {
  RuntimeTraceFileRecorder,
  resolveEditorTraceDetail,
  type EditorTraceBatch,
  type EditorTraceMetadata,
} from "../runtime/trace-recorder.js";
import { chooseLiveBusProject } from "../source/evidence-selection.js";
import { findSourceRoot } from "../source/project-path.js";
import { createDebugInstructionAnnotation } from "./analysis-annotations.js";
import { saveNesPPUSnapshot } from "./nes-ppu.js";
import { createSnesDebugAddressResolvers } from "./rom-addresses.js";
import { resolveDebugSourceRoot } from "./source-root.js";

/**
 * Debugger type contributed by the extension manifest.
 * @see https://code.visualstudio.com/api/references/contribution-points#contributes.debuggers
 */
export const UTTORI_ASM_DEBUG_TYPE = "uttori-asm";
/** Command ID that selects a processor stream and begins the configured runtime capture. */
export const UTTORI_TRACE_START_COMMAND = "asm.trace.start";
/** Command ID that finalizes the active capture and offers the appropriate import action. */
export const UTTORI_TRACE_STOP_COMMAND = "asm.trace.stop";
/** Command ID that finalizes capture and imports its instruction or bus evidence into analysis. */
export const UTTORI_TRACE_STOP_ANALYZE_COMMAND = "asm.trace.stopAnalyze";
/**
 * Maintenance command invoked after instruction capture to import execution evidence and
 * regenerate source.
 */
const IMPORT_CAPTURE_COMMAND = "asm.source.importCapture";
/**
 * ROM and debug-map paths from the same successful build, with optional identities used to
 * detect changes before launch.
 */
export interface BuiltDebugArtifacts {
  /** Absolute path of the built ROM. */
  readonly outputPath: string;
  /** Absolute path of the debug map emitted with the ROM. */
  readonly debugMapPath: string;
  /** SHA-256 of the built ROM bytes, when the build reported it. */
  readonly outputSha256?: string;
  /** Fingerprint of the debug map content, when the build reported it. */
  readonly debugMapFingerprint?: string;
}

/**
 * Machine-local live-backend selection and filesystem paths, with optional ares launch settings.
 */
export interface EmulatorRuntimeBinding {
  /** Live backend kind; only ares is supported for interactive capture. */
  readonly backend: "ares";
  /** Absolute path to the runtime manifest describing the installed core. */
  readonly runtimeManifest: string;
  /** Absolute path to the emulator executable launched for debugging. */
  readonly emulator: string;
  /** Directory containing runtime assets referenced by the manifest. */
  readonly runtimeDirectory: string;
  /** Persistent SRAM/state root, retained when the selected runtime changes. */
  readonly saveDirectory?: string;
  /** Optional ares system id override for multi-system manifests. */
  readonly aresSystem?: string;
  /** Skip ares boot animation when the runtime supports fast boot. */
  readonly fastBoot?: boolean;
}

/**
 * Versioned global-state key for emulator selections indexed by workspace-folder URI; paths stay
 * outside project configuration.
 */
const EMULATOR_RUNTIME_BINDINGS_KEY = "uttoriAsm.emulatorRuntimeBindings.v1";

/** Saved emulator selections keyed by the full workspace-folder URI string. */
type EmulatorRuntimeBindings = Partial<Record<string, EmulatorRuntimeBinding>>;

/**
 * Prefer the workspace containing the resource, otherwise use the first open folder; return
 * undefined for an empty workspace.
 * @param [resource] Resource whose workspace should own the runtime selection.
 * @returns Containing folder, first open folder, or undefined without a workspace.
 */
const runtimeWorkspace = (resource?: Uri): WorkspaceFolder | undefined =>
  (resource ? workspace.getWorkspaceFolder(resource) : undefined) ??
  workspace.workspaceFolders?.[0];

/**
 * Use the full folder URI as the storage key so bindings distinguish workspace locations and URI
 * schemes.
 * @param folder Workspace folder owning the machine-local binding.
 * @returns Complete URI string used as the storage key.
 */
const runtimeWorkspaceKey = (folder: WorkspaceFolder): string => folder.uri.toString();

/**
 * Return the workspace binding saved in extension storage, falling back to an unambiguous live
 * launch configuration.
 * Returns undefined without a workspace or usable selection; runtime files are validated later.
 * @param context Extension storage containing saved machine-local bindings.
 * @param [resource] Resource used to choose the owning workspace.
 * @returns Saved or unambiguous launch binding, when available.
 * @see https://code.visualstudio.com/api/references/vscode-api#ExtensionContext.globalState
 * @see https://code.visualstudio.com/api/references/vscode-api#workspace.getConfiguration
 */
export const configuredEmulatorRuntime = (
  context: ExtensionContext,
  resource?: Uri,
): EmulatorRuntimeBinding | undefined => {
  const folder = runtimeWorkspace(resource);
  if (!folder) {
    return undefined;
  }
  const saved = context.globalState.get<EmulatorRuntimeBindings>(EMULATOR_RUNTIME_BINDINGS_KEY, {})[
    runtimeWorkspaceKey(folder)
  ];
  const launch = runtimeBindingFromLaunch(
    workspace.getConfiguration("launch", folder.uri).get<unknown[]>("configurations", []),
    folder.uri.fsPath,
  );
  // Older machine-local bindings have no save pin. Keep their runtime selection
  // while adopting an explicit, unambiguous workspace save location.
  if (saved && !saved.saveDirectory && launch?.saveDirectory) {
    return { ...saved, saveDirectory: launch.saveDirectory };
  }
  return saved ?? launch;
};

/**
 * Prompt for one file or directory; return undefined on cancellation and throw if the selected
 * URI is not file-backed.
 * @param title Dialog title also used in validation errors.
 * @param options Allowed file/folder selections and optional extension filters.
 * @returns Local filesystem path, or undefined on cancellation.
 * @see https://code.visualstudio.com/api/references/vscode-api#window.showOpenDialog
 */
const chooseLocalPath = async (
  title: string,
  options: {
    readonly files: boolean;
    readonly folders: boolean;
    readonly filters?: Record<string, string[]>;
  },
): Promise<string | undefined> => {
  const selected = await window.showOpenDialog({
    title,
    canSelectMany: false,
    canSelectFiles: options.files,
    canSelectFolders: options.folders,
    ...(options.filters ? { filters: options.filters } : {}),
  });
  const uri = selected?.[0];
  if (!uri) {
    return undefined;
  }
  if (uri.scheme !== "file") {
    throw new Error(`${title} must be on the local filesystem.`);
  }
  return uri.fsPath;
};

/**
 * Selects and validates the external runtime used by the bundled debug sidecar.
 * @param context Extension storage host.
 * @param resource Resource used to select a workspace binding.
 * @returns Saved binding, or undefined on cancel.
 * @see https://code.visualstudio.com/api/references/vscode-api#ExtensionContext.globalState
 * @see https://code.visualstudio.com/api/references/vscode-api#workspace.getConfiguration
 */
export const configureEmulatorRuntime = async (
  context: ExtensionContext,
  resource?: Uri,
): Promise<EmulatorRuntimeBinding | undefined> => {
  if (!workspace.isTrusted) {
    throw new Error("Configuring an emulator runtime requires a trusted workspace.");
  }
  const folder = runtimeWorkspace(resource);
  if (!folder) {
    throw new Error("Open a workspace folder before configuring an emulator runtime.");
  }
  const selectedBackend = await window.showQuickPick(
    [
      {
        label: "ares",
        description:
          "65816 debugging and runtime capture. Select a desktop manifest for a game window.",
        backend: "ares" as const,
      },
    ],
    { placeHolder: "Select the live emulator backend" },
  );
  if (!selectedBackend) {
    return undefined;
  }
  const runtimeManifest = await chooseLocalPath("Select the emulator runtime manifest", {
    files: true,
    folders: false,
    filters: { "Runtime manifest": ["json"] },
  });
  if (!runtimeManifest) {
    return undefined;
  }
  const emulator = await chooseLocalPath("Select the emulator executable", {
    files: true,
    folders: true,
  });
  if (!emulator) {
    return undefined;
  }
  const runtimeDirectory = await chooseLocalPath("Select the emulator runtime directory", {
    files: false,
    folders: true,
  });
  if (!runtimeDirectory) {
    return undefined;
  }

  const manifest: unknown = JSON.parse(fs.readFileSync(runtimeManifest, "utf8"));
  parseAresRuntimeManifest(manifest);
  const saveDirectory = configuredEmulatorRuntime(context, folder.uri)?.saveDirectory;
  const binding: EmulatorRuntimeBinding = {
    backend: "ares",
    runtimeManifest,
    emulator,
    runtimeDirectory,
    ...(saveDirectory ? { saveDirectory } : {}),
    aresSystem: "Super Famicom",
    fastBoot: true,
  };
  const bindings = context.globalState.get<EmulatorRuntimeBindings>(
    EMULATOR_RUNTIME_BINDINGS_KEY,
    {},
  );
  await context.globalState.update(EMULATOR_RUNTIME_BINDINGS_KEY, {
    ...bindings,
    [runtimeWorkspaceKey(folder)]: binding,
  });
  void window.showInformationMessage(
    `Assembly: ${selectedBackend.label} runtime configured for ${folder.name}.`,
  );
  return binding;
};

/**
 * Creates a live launch that names the exact successful build artifact pair.
 * @param binding Machine-local live runtime.
 * @param artifacts Exact successful build artifacts.
 * @param folder Workspace owning the build.
 * @returns Direct live launch configuration.
 */
export const liveDebugConfiguration = (
  binding: EmulatorRuntimeBinding,
  artifacts: BuiltDebugArtifacts,
  folder: WorkspaceFolder | undefined,
): DebugConfiguration => ({
  type: UTTORI_ASM_DEBUG_TYPE,
  request: "launch",
  name: "Debug Uttori ASM (ares)",
  backend: binding.backend,
  program: artifacts.outputPath,
  debugMap: artifacts.debugMapPath,
  ...(artifacts.outputSha256 ? { outputSha256: artifacts.outputSha256 } : {}),
  ...(artifacts.debugMapFingerprint ? { debugMapFingerprint: artifacts.debugMapFingerprint } : {}),
  sourceRoot: folder?.uri.fsPath ?? path.dirname(artifacts.outputPath),
  runtimeManifest: binding.runtimeManifest,
  emulator: runtimeExecutable(binding),
  runtimeDirectory: binding.runtimeDirectory,
  ...(binding.saveDirectory ? { saveDirectory: binding.saveDirectory } : {}),
  ...(binding.aresSystem ? { aresSystem: binding.aresSystem } : {}),
  ...(binding.fastBoot === undefined ? {} : { fastBoot: binding.fastBoot }),
});

/**
 * Resolved launch settings consumed by the adapter; replay is the default backend and live
 * backends require external runtime paths.
 */
interface UttoriDebugConfiguration extends DebugConfiguration {
  /** True when the private original may contain a header outside the debug map's payload. */
  readonly sourceOriginal?: boolean;
  readonly program: string;
  readonly debugMap: string;
  readonly sourceRoot?: string;
  readonly replay?: string;
  readonly backend?: "replay" | "ares";
  readonly runtimeManifest?: string;
  readonly emulator?: string;
  readonly runtimeDirectory?: string;
  /** Explicit save root independent of disposable executable/resources directories. */
  readonly saveDirectory?: string;
  readonly sidecar?: string;
  readonly aresSystem?: string;
  readonly fastBoot?: boolean;
}

/**
 * Processor stream identity and event-count limits advertised by the backend; optional detail
 * support governs full versus PC-only capture.
 */
interface TraceCapability {
  readonly instructionDetails?: boolean;
  readonly architecture: string;
  readonly addressSpace: string;
  readonly maxBufferedEvents: number;
  readonly maxBatchEvents: number;
}

/**
 * Session-owned recorder plus optional independent bus importer; stopping the recorder may leave
 * the importer draining.
 */
interface ActiveTraceRecording {
  readonly session: DebugSession;
  readonly recorder:
    | RuntimeTraceFileRecorder
    | LosslessCaptureFileRecorder
    | NativeCaptureFileRecorder;
  /** Independent worker. Failure preserves the native archive for offline import. */
  readonly live?: LiveBusAnalysis;
}

/**
 * Single interactive capture across all debug sessions; cleared before stopping/finalizing or
 * after recorder failure.
 */
let activeTraceRecording: ActiveTraceRecording | undefined;
/**
 * Installed extension directory set during debugger registration and used to locate the bundled
 * live-analysis child process.
 */
let debuggingExtensionRoot = "";
/**
 * Unfinished bus importers, including those draining stopped captures; removed on completion and
 * cancelled on extension disposal.
 */
const liveAnalyses = new Set<LiveBusAnalysis>();
/** ROM/producer identity retained for ordinary runtime trace recording. */
interface DebugTraceSessionContext {
  readonly romContentSha256?: string;
  readonly map: DebugMap;
  readonly producer: EditorTraceMetadata["producer"];
}
/**
 * Validated ROM/producer identities keyed by debug session ID; populated by adapter creation and
 * removed on session termination.
 */
const sessionContexts = new Map<string, DebugTraceSessionContext>();

/**
 * Resolve relative launch paths against the session workspace, falling back to the
 * extension-host working directory.
 * @param value Absolute or workspace-relative launch setting.
 * @param folder Session workspace, if one is associated.
 * @returns Absolute path using the host working directory as fallback.
 */
const resolvedPath = (value: string, folder: WorkspaceFolder | undefined): string =>
  path.isAbsolute(value) ? value : path.resolve(folder?.uri.fsPath ?? process.cwd(), value);

/**
 * Require a nonempty live-runtime path setting and resolve it against the session workspace;
 * throw with the missing setting name.
 * @param value Required launch setting, possibly absent.
 * @param name Configuration field name used in errors.
 * @param folder Session workspace used for relative resolution.
 * @returns Absolute runtime path; missing values throw.
 */
const requiredLivePath = (
  value: string | undefined,
  name: string,
  folder: WorkspaceFolder | undefined,
): string => {
  if (!value) {
    throw new Error(`Live Uttori ASM debugging requires '${name}'.`);
  }
  return resolvedPath(value, folder);
};

/**
 * Require a nonempty trace-identity string and throw a field-specific error instead of coercing
 * malformed metadata.
 * @param value Unvalidated identity field.
 * @param name Field path included in validation errors.
 * @returns Nonempty identity string without coercion.
 */
const stringField = (value: unknown, name: string): string => {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Trace identity '${name}' must be a non-empty string.`);
  }
  return value;
};

/** Narrow JSON and launch payloads to plain objects before reading fields. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Accept absent optional launch fields without coercing empty strings. */
function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

/** Validate optional Uttori launch fields while requiring the ROM/debug-map pair. */
function isUttoriDebugConfiguration(value: DebugConfiguration): value is UttoriDebugConfiguration {
  return (
    typeof value.program === "string" &&
    value.program.length > 0 &&
    typeof value.debugMap === "string" &&
    value.debugMap.length > 0 &&
    (value.backend === undefined || value.backend === "replay" || value.backend === "ares") &&
    optionalString(value.sourceRoot) &&
    optionalString(value.replay) &&
    optionalString(value.runtimeManifest) &&
    optionalString(value.emulator) &&
    optionalString(value.runtimeDirectory) &&
    optionalString(value.saveDirectory) &&
    optionalString(value.sidecar) &&
    optionalString(value.aresSystem) &&
    (value.fastBoot === undefined || typeof value.fastBoot === "boolean")
  );
}

/** Launch settings with the required ROM pair present and optional fields left uncoerced. */
function debugConfiguration(session: DebugSession): UttoriDebugConfiguration {
  const configuration = session.configuration;
  if (
    typeof configuration.program !== "string" ||
    !configuration.program ||
    typeof configuration.debugMap !== "string" ||
    !configuration.debugMap
  ) {
    throw new Error("Uttori ASM debugging requires 'program' and 'debugMap'.");
  }
  if (!isUttoriDebugConfiguration(configuration)) {
    throw new Error("Invalid debug configuration.");
  }
  return configuration;
}

/** Parse replay JSON and reject scripts that fail structural validation. */
function parsedReplayScript(text: string): ReplayScript {
  const value: unknown = JSON.parse(text);
  if (!isReplayScript(value)) {
    throw new Error("Invalid replay script.");
  }
  return value;
}

/** Validate trace capability metadata advertised by the live backend. */
function isTraceCapability(value: unknown): value is TraceCapability {
  return (
    isRecord(value) &&
    typeof value.architecture === "string" &&
    typeof value.addressSpace === "string" &&
    typeof value.maxBufferedEvents === "number" &&
    typeof value.maxBatchEvents === "number" &&
    (value.instructionDetails === undefined || typeof value.instructionDetails === "boolean")
  );
}

/** Validate native-side capture file progress reported during streaming. */
function isNativeFilePosition(value: unknown): value is NativeCaptureFilePosition {
  return (
    isRecord(value) &&
    (value.fileState === "preparing" ||
      value.fileState === "writing" ||
      value.fileState === "complete" ||
      value.fileState === "incomplete") &&
    typeof value.fileBytes === "string" &&
    typeof value.fileBatches === "string"
  );
}

/** Validate one editor trace batch before merging it into capture recorders. */
function isEditorTraceBatch(value: unknown): value is EditorTraceBatch {
  return (
    isRecord(value) &&
    typeof value.architecture === "string" &&
    typeof value.addressSpace === "string" &&
    typeof value.sequenceStart === "number" &&
    Array.isArray(value.addresses) &&
    value.addresses.every((address) => typeof address === "number") &&
    typeof value.droppedEvents === "number" &&
    typeof value.active === "boolean" &&
    (value.details === undefined || Array.isArray(value.details)) &&
    (value.unattributedMemoryAccesses === undefined ||
      typeof value.unattributedMemoryAccesses === "number")
  );
}

/** Shape-check replay scripts before loading snapshots into the debugger. */
function isReplayScript(value: unknown): value is ReplayScript {
  if (!isRecord(value) || !Array.isArray(value.snapshots)) {
    return false;
  }
  if (value.architectures !== undefined && !Array.isArray(value.architectures)) {
    return false;
  }
  return value.snapshots.every(
    (snapshot) =>
      isRecord(snapshot) &&
      Array.isArray(snapshot.threads) &&
      Array.isArray(snapshot.frames) &&
      isRecord(snapshot.registers) &&
      Array.isArray(snapshot.memory),
  );
}

/**
 * Combine the selected stream with the session ROM hash and producer identity; throw if
 * validated session identity is unavailable or malformed.
 * @param session Debug session with a retained validated identity.
 * @param trace Selected processor stream and negotiated limits.
 * @returns Immutable stream, ROM, and producer metadata for the recorder.
 */
const traceMetadata = (session: DebugSession, trace: TraceCapability): EditorTraceMetadata => {
  const loaded = sessionContexts.get(session.id);
  if (!loaded) {
    throw new Error("No loaded debug-session identity is available.");
  }
  const map = loaded.map;
  const romContentSha256 =
    loaded.romContentSha256 ??
    stringField(map.output.sha256, "debugMap.output.sha256").toLowerCase();
  if (!/^[\da-f]{64}$/.test(romContentSha256)) {
    throw new Error("Trace ROM content identity must be a lowercase SHA-256 value.");
  }
  return {
    ...trace,
    romContentSha256,
    ...(map.target === "65xx.nes" ? { romFileSha256: map.output.sha256 } : {}),
    producer: loaded.producer,
  };
};

/**
 * Identify replay by the map fingerprint and live runtimes by revision, patch hash, and
 * executable hash read from the manifest.
 * Missing identity fields and unreadable manifests fail capture setup.
 * @param session Session configuration selecting replay or a live runtime.
 * @param map Validated debug map supplying replay identity.
 * @returns Producer ID and revision derived from persisted build identities.
 */
const traceProducer = (session: DebugSession, map: DebugMap): EditorTraceMetadata["producer"] => {
  const configuration = debugConfiguration(session);
  const folder = session.workspaceFolder;
  const kind = configuration.backend ?? "replay";
  if (kind === "replay") {
    return {
      id: "debug-map-replay",
      revision: stringField(map.fingerprint.value, "debugMap.fingerprint.value"),
    };
  }
  const manifestFile = requiredLivePath(configuration.runtimeManifest, "runtimeManifest", folder);
  const parsed: unknown = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  const manifest = isRecord(parsed) ? parsed : {};
  const patch = stringField(manifest.patchSha256, "runtimeManifest.patchSha256");
  const revision = stringField(manifest.forkRevision, "runtimeManifest.forkRevision");
  const executable = stringField(manifest.executableSha256, "runtimeManifest.executableSha256");
  return { id: kind, revision: `${revision}:${patch}:${executable}` };
};

/**
 * Query backend trace capabilities, selecting the sole stream or prompting for a processor.
 * Throws when no stream exists; returns undefined if the picker is cancelled.
 * @param session Active session queried for trace capabilities.
 * @returns Selected stream, or undefined when selection is cancelled.
 * @see https://code.visualstudio.com/api/references/vscode-api#DebugSession.customRequest
 * @see https://code.visualstudio.com/api/references/vscode-api#window.showQuickPick
 */
const chooseTrace = async (session: DebugSession): Promise<TraceCapability | undefined> => {
  const result: unknown = await session.customRequest("uttori/traceCapabilities");
  const traces = isRecord(result) && Array.isArray(result.traces) ? result.traces : [];
  if (!traces.every(isTraceCapability) || traces.length === 0) {
    throw new Error("The active backend has no instruction trace stream.");
  }
  if (traces.length === 1) {
    return traces[0];
  }
  const selected = await window.showQuickPick(
    traces.map((trace) => ({
      label: `${trace.architecture} / ${trace.addressSpace}`,
      description: `${trace.maxBufferedEvents} buffered, ${trace.maxBatchEvents} per pull`,
      trace,
    })),
    { placeHolder: "Select the processor instruction stream to record" },
  );
  return selected?.trace;
};

/**
 * Suggest a timestamped instruction/bus capture filename under the session workspace, or the
 * first folder; return undefined without either.
 * @param session Session supplying the preferred workspace folder.
 * @param extension Capture file format suffix.
 * @param bus Whether to use the bus-trace filename prefix.
 * @returns Suggested local destination, or undefined without a workspace.
 */
const defaultTraceUri = (
  session: DebugSession,
  extension: "json" | "act2",
  bus: boolean,
): Uri | undefined => {
  const root = session.workspaceFolder?.uri.fsPath ?? workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!root) {
    return undefined;
  }
  const timestamp = new Date().toISOString().replaceAll(":", "-");
  const prefix = bus ? "bus-trace" : "instruction-trace";
  return Uri.file(path.join(root, `${prefix}-${timestamp}.${extension}`));
};

/**
 * Configure and start a recorder while the caller holds the global trace lease, publishing it as
 * the active capture.
 * Picker cancellation exits without recording; startup failures stop any armed recorder before
 * propagating.
 * @returns Completion after startup or picker cancellation; the recorder continues asynchronously.
 */
const startRuntimeTraceWithLease = async (): Promise<void> => {
  if (activeTraceRecording) {
    throw new Error("A trace recording is already active.");
  }
  const session = debug.activeDebugSession;
  if (!session || session.type !== UTTORI_ASM_DEBUG_TYPE) {
    throw new Error("Start an Uttori ASM debug session before recording a trace.");
  }
  const trace = await chooseTrace(session);
  if (!trace) {
    return;
  }
  const traceMode = workspace
    .getConfiguration("asm", session.workspaceFolder?.uri)
    .get<string>("debug.traceMode", "lossless-instructions");
  const ppu = traceMode === "lossless-bus-ppu";
  const transfers = ppu || traceMode === "lossless-bus-transfers";
  const bus = transfers || traceMode === "lossless-bus";
  const lossless = bus || traceMode === "lossless-instructions";
  const detail = lossless
    ? "full"
    : resolveEditorTraceDetail(
        workspace
          .getConfiguration("asm", session.workspaceFolder?.uri)
          .get("debug.traceDetail", "full"),
        trace.instructionDetails,
      );
  const destination = await window.showSaveDialog({
    defaultUri: defaultTraceUri(session, lossless ? "act2" : "json", bus),
    filters: { "Uttori ASM trace": [lossless ? "act2" : "json"] },
    saveLabel: "Start Recording",
  });
  if (!destination) {
    return;
  }
  if (destination.scheme !== "file") {
    throw new Error("Runtime traces must be written to a local file.");
  }
  const metadata = traceMetadata(session, trace);
  if (lossless) {
    const nes = trace.architecture === "65xx.2a03";
    if (nes && bus && !ppu) {
      throw new Error(
        "Famicom supports lossless instructions and lossless PPU bus capture; select either mode.",
      );
    }
    let captureScope: import("#capture").CaptureScopeV2 = nes
      ? "nes.2a03.instructions"
      : "snes.65816.instructions";
    if (bus) {
      captureScope = "snes.cpu-bus";
    }
    if (transfers) {
      captureScope = "snes.cpu-bus-transfers";
    }
    if (ppu) {
      captureScope = nes ? "nes.cpu-bus-ppu" : "snes.cpu-bus-ppu";
    }
    const nativeFile =
      workspace
        .getConfiguration("asm", session.workspaceFolder?.uri)
        .get<string>("debug.captureSink", "stream") === "native-file";
    const recorderType = nativeFile ? NativeCaptureFileRecorder : LosslessCaptureFileRecorder;
    const settings = workspace.getConfiguration("asm", session.workspaceFolder?.uri);
    const liveEnabled =
      !nes && nativeFile && bus && settings.get<boolean>("debug.liveBusAnalysis", false);
    // A stopped capture may still be catching up. Bound the editor to one
    // analysis worker, even if a new recording is requested during that drain.
    if (liveEnabled && liveAnalyses.size > 0) {
      throw new Error(
        "Previous live bus analysis is still finishing. Wait, or run Assembly: Stop Live Bus Analysis before starting another live recording.",
      );
    }
    const liveProject = liveEnabled
      ? await chooseLiveBusProject(metadata.romContentSha256)
      : undefined;
    if (liveEnabled && !liveProject) {
      throw new Error("Live analysis requires a matching analysis project.");
    }
    const recorder = await recorderType.create({
      ...metadata,
      file: destination.fsPath,
      format: "act2",
      scope: captureScope,
      context: settings.get<boolean>("debug.captureContext", true),
      transport: async (request) =>
        validateCaptureResult(await session.customRequest("uttori/capture", request)),
    });
    let live: LiveBusAnalysis | undefined;
    if (liveProject && recorder instanceof NativeCaptureFileRecorder) {
      const analysisSettings = workspace.getConfiguration("asm", Uri.file(liveProject));
      const status = window.createStatusBarItem(StatusBarAlignment.Left, 10);
      status.command = "asm.trace.cancelLiveAnalysis";
      status.text = "$(sync~spin) Bus analysis: waiting for capture";
      status.show();
      try {
        live = new LiveBusAnalysis(
          path.join(debuggingExtensionRoot, "out", "live-bus-analysis-process.cjs"),
          {
            file: destination.fsPath,
            projectDirectory: liveProject,
            position: recorder.position,
            maxLagBytes: settings.get<number>("debug.liveBusMaxLagMiB", 256) * 1024 * 1024,
            maxBytes:
              analysisSettings.get<number>(
                "trace.maxImportSizeMiB",
                DEFAULT_RUNTIME_TRACE_MAX_BYTES / 1024 ** 2,
              ) *
              1024 ** 2,
            maxIndexRecords: 2_000_000,
          },
          (progress) => {
            const lagMiB = Math.max(0, progress.durableBytes - progress.readBytes) / 1048576;
            status.text = `$(sync~spin) Bus: ${progress.busEvents.toLocaleString()} accesses · ${progress.distinctFacts.toLocaleString()} facts · ${lagMiB.toFixed(0)} MiB behind`;
            status.tooltip = `Provisional activity. Published after capture completion. PPU writes: ${progress.ppu?.byteWrites.toLocaleString() ?? "outside scope"}.`;
          },
          analysisSettings.get<number>("analysis.maxMemoryMiB", 512),
        );
        const analysis = live;
        liveAnalyses.add(analysis);
        // Only small validated positions cross IPC. Analysis never owns the recorder's pump.
        const polling = setInterval(() => analysis.update(recorder.position), 100);
        void recorder.completion.then(
          (summary) => {
            clearInterval(polling);
            if (!isNativeFilePosition(summary.position)) {
              throw new Error("Invalid native file state.");
            }
            analysis.update(summary.position);
            return;
          },
          () => {
            clearInterval(polling);
            analysis.cancel();
            return;
          },
        );
        void analysis.completion
          .then(
            (result) => {
              void window.showInformationMessage(
                `Assembly: live bus analysis published ${result.added.runtime.toLocaleString()} new facts from ${result.observedEvents.toLocaleString()} accesses.`,
              );
              void commands.executeCommand("asm.sources.refresh");
              return;
            },
            (error: unknown) => {
              void window.showWarningMessage(
                `Assembly live analysis stopped: ${error instanceof Error ? error.message : String(error)} The ACT2 recording remains available for offline import.`,
              );
              return;
            },
          )
          .finally(() => {
            clearInterval(polling);
            status.dispose();
            liveAnalyses.delete(analysis);
          });
      } catch (error) {
        status.dispose();
        // A worker startup error must not leave an armed, unreachable recorder.
        await recorder.finishIncomplete().catch(() => undefined);
        throw error;
      }
    }
    activeTraceRecording = { session, recorder, live };
    void recorder.completion.catch((error: unknown) => {
      if (activeTraceRecording?.recorder === recorder) {
        activeTraceRecording = undefined;
        setRuntimeCapturePhase("idle");
      }
      void window.showErrorMessage(
        `Assembly lossless capture failed: ${error instanceof Error ? error.message : String(error)}. The partial ACT2 archive retains committed evidence. Emulation remains stopped on producer failure.`,
      );
    });
    void window.showInformationMessage(
      bus
        ? "Assembly: recording lossless CPU/DMA/HDMA bus accesses to ACT2. Emulation slows when storage falls behind. Instruction bytes and registers are not recorded in this mode."
        : "Assembly: recording lossless 65816 instructions with fetched bytes and CPU state. Emulation slows when storage falls behind. Bus events are outside this capture scope.",
    );
    return;
  }
  await session.customRequest("uttori/startTrace", {
    detail,
    architecture: trace.architecture,
    addressSpace: trace.addressSpace,
  });
  let recorder: RuntimeTraceFileRecorder;
  try {
    recorder = await RuntimeTraceFileRecorder.create({
      file: destination.fsPath,
      ...metadata,
      maxBatchEvents: trace.maxBatchEvents,
      readTrace: async (maxEvents): Promise<EditorTraceBatch> => {
        const batch: unknown = await session.customRequest("uttori/readTrace", { maxEvents });
        if (!isEditorTraceBatch(batch)) {
          throw new Error("Invalid trace batch shape.");
        }
        return batch;
      },
      stopTrace: async () => {
        await session.customRequest("uttori/stopTrace");
      },
    });
  } catch (error) {
    try {
      await session.customRequest("uttori/stopTrace");
    } catch {
      // Preserve the original file-creation failure.
    }
    throw error;
  }
  activeTraceRecording = { session, recorder };
  void recorder.completion.catch((error: unknown) => {
    if (activeTraceRecording?.recorder !== recorder) {
      return;
    }
    activeTraceRecording = undefined;
    setRuntimeCapturePhase("idle");
    void window.showErrorMessage(
      `Assembly trace recording failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
  void window.showInformationMessage(
    `Assembly: recording ${trace.architecture} instructions (${detail === "full" ? "full execution details" : "PC-only"}).`,
  );
};

/**
 * Hold the global trace lease through interactive setup and recorder completion, releasing it on
 * cancellation or startup failure.
 * @returns Completion after setup; the lease remains held until an active recorder settles.
 */
const startRuntimeTrace = async (): Promise<void> => {
  const release = acquireTraceLease();
  setRuntimeCapturePhase("starting");
  try {
    await startRuntimeTraceWithLease();
    if (activeTraceRecording) {
      setRuntimeCapturePhase("recording");
      void activeTraceRecording.recorder.completion.then(release, release);
      return;
    }
  } catch (error) {
    release();
    setRuntimeCapturePhase("idle");
    throw error;
  }
  release();
  setRuntimeCapturePhase("idle");
};

/**
 * Save a named visual milestone at an acknowledged pause; leave the game paused
 * so users can inspect or step from the same recorded boundary.
 */
const markRuntimeCapture = async (): Promise<void> => {
  const active = activeTraceRecording;
  if (!active || active.recorder instanceof RuntimeTraceFileRecorder) {
    throw new Error("Start a lossless capture before adding a milestone.");
  }
  const label = await window.showInputBox({
    prompt: "Capture milestone",
    placeHolder: "Accepted payment / refund / Sprite joins",
  });
  if (!label?.trim()) {
    return;
  }
  await active.session.customRequest("uttori/capture", {
    operation: "context",
    action: "mark",
    session: active.recorder.position.session,
    label,
  });
};

/**
 * Restore a verified bundle into the active matching runtime. Replay supplies
 * recorded serial inputs until the saved endpoint; restore leaves controls live
 * for a new branch such as refusing payment or having insufficient money.
 * @param replay Whether to supply recorded console inputs after restoring.
 */
const restoreRuntimeCapture = async (replay: boolean): Promise<void> => {
  if (activeTraceRecording) {
    throw new Error("Stop the active recording before restoring a capture.");
  }
  const session = debug.activeDebugSession;
  if (!session || session.type !== UTTORI_ASM_DEBUG_TYPE) {
    throw new Error("Start a matching ares debug session first.");
  }
  const selected = await window.showOpenDialog({
    canSelectFolders: true,
    canSelectFiles: false,
    canSelectMany: false,
    openLabel: replay ? "Replay Capture" : "Restore Capture State",
  });
  if (!selected?.[0]) {
    return;
  }
  const trace = await chooseTrace(session);
  if (!trace) {
    return;
  }
  const metadata = traceMetadata(session, trace);
  await session.customRequest("uttori/capture", {
    operation: "context",
    action: replay ? "replay" : "restore",
    directory: selected[0].fsPath,
    ...(metadata.romFileSha256 ? { romFileSha256: metadata.romFileSha256 } : {}),
    romContentSha256: metadata.romContentSha256,
    producer: metadata.producer,
  });
  void window.showInformationMessage(
    replay
      ? "Assembly: capture replay is armed. Continue to replay recorded inputs and pause at the saved endpoint."
      : "Assembly: pre-action state restored. Start a new capture before trying an alternative action.",
  );
};

/**
 * Detach and finalize the active recorder, then route completed evidence to its matching
 * importer or offer an import action.
 * By default import is optional; analyze requests it immediately. Successful live bus analysis
 * already satisfies the import.
 * @param [analyze] Import immediately after finalization when true; defaults to false.
 * @returns Completion after finalization and any selected import workflow.
 */
const stopRuntimeTrace = async (analyze = false): Promise<void> => {
  const active = activeTraceRecording;
  if (!active) {
    throw new Error("No Uttori ASM trace recording is active.");
  }
  activeTraceRecording = undefined;
  setRuntimeCapturePhase("finalizing");
  // Finalization can drain a large archive and hash/sync its graphics companion. Show this
  // phase immediately and keep it non-cancellable so a stop cannot interrupt durable publication.
  const finalize = async () => {
    try {
      return await window.withProgress(
        {
          location: ProgressLocation.Notification,
          title: "Assembly: stopping recording and finalizing capture…",
          cancellable: false,
        },
        () => active.recorder.stop(),
      );
    } finally {
      // Stop owns the detached recorder until publication settles, including failure. Import
      // happens afterward and must not leave the capture controls stuck in a busy phase.
      setRuntimeCapturePhase("idle");
    }
  };
  const summary = await finalize();
  // Bus evidence has its own importer: observed accesses cannot supply instruction bytes or code seeds.
  if (
    "scope" in summary &&
    summary.scope !== "snes.65816.instructions" &&
    summary.scope !== "nes.2a03.instructions"
  ) {
    if (active.live) {
      try {
        await active.live.completion;
        return;
      } catch {
        // Worker failure does not invalidate a successfully finalized native archive.
      }
    }
    if (analyze) {
      await commands.executeCommand(IMPORT_CAPTURE_COMMAND, Uri.file(summary.file));
      return;
    }
    const action = await window.showInformationMessage(
      `Assembly: ${summary.observedEvents.toLocaleString()} bus capture event(s) retained. Zero dropped. Wrote ${summary.file}.`,
      "Import Bus Activity",
    );
    if (action === "Import Bus Activity") {
      await commands.executeCommand(IMPORT_CAPTURE_COMMAND, Uri.file(summary.file));
    }
    return;
  }
  const total = summary.observedEvents + summary.droppedEvents;
  const scope =
    "archive" in summary ? ". Lossless instruction archive saved (bus events excluded)" : "";
  const counts = `${summary.observedEvents.toLocaleString()} instruction event(s) retained. ${summary.droppedEvents.toLocaleString()} dropped${total > 0 ? ` (${((summary.droppedEvents / total) * 100).toFixed(1)}%)` : ""}${scope}`;
  const notify =
    summary.droppedEvents > 0 ? window.showWarningMessage : window.showInformationMessage;
  if (analyze) {
    void notify(`Assembly: ${counts}. Importing evidence into the selected source project…`);
    await commands.executeCommand(IMPORT_CAPTURE_COMMAND, Uri.file(summary.file));
    return;
  }
  const action = await notify(`Assembly: ${counts}. Wrote ${summary.file}.`, "Import Capture");
  if (action === "Import Capture") {
    await commands.executeCommand(IMPORT_CAPTURE_COMMAND, Uri.file(summary.file));
  }
};

/**
 * Start an asynchronous trace command and report rejection through an editor error notification
 * instead of leaving it unhandled.
 * @param command Trace operation whose failures should be shown in the editor.
 */
const runTraceCommand = (command: () => Promise<void>): void => {
  void command().catch((error: unknown) =>
    window.showErrorMessage(
      `Assembly trace: ${error instanceof Error ? error.message : String(error)}`,
    ),
  );
};

/**
 * Forget session identity and asynchronously finalize its active capture as incomplete,
 * preserving recorded evidence and reporting the outcome.
 * @param session Ended session whose identity and active recording must be released.
 * @see https://code.visualstudio.com/api/references/vscode-api#debug.onDidTerminateDebugSession
 */
const debugSessionTerminated = (session: DebugSession): void => {
  sessionContexts.delete(session.id);
  const active = activeTraceRecording;
  if (!active || active.session.id !== session.id) {
    return;
  }
  activeTraceRecording = undefined;
  setRuntimeCapturePhase("finalizing");
  void active.recorder
    .finishIncomplete()
    // Notification promises can wait for dismissal. Recording is idle as soon as publication
    // settles, so the capture controls must not wait for the user to acknowledge the result.
    .finally(() => setRuntimeCapturePhase("idle"))
    .then((summary) =>
      window.showWarningMessage(
        `Assembly: debug session ended. Preserved an incomplete ${summary.observedEvents}-event trace at ${summary.file}.`,
      ),
    )
    .catch((error: unknown) =>
      window.showErrorMessage(
        `Assembly trace finalization failed: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
};

/**
 * Construct a lazy sidecar backend for a trusted workspace using validated required paths and an
 * optional sidecar override.
 * The backend creates its transport on connection; the debug adapter owns termination and
 * disposal.
 * @param configuration Live launch settings for ares.
 * @param folder Workspace used to resolve relative runtime paths.
 * @param extensionRoot Installed extension root containing bundled sidecars.
 * @param program Absolute ROM filename to load.
 * @param romSha256 Verified full-file SHA-256 passed to the runtime.
 * @param snesPayloadSha256 Separate content identity when a copier header precedes the mapped bytes.
 * @param log Destination for sidecar stderr messages.
 * @returns Lazy live backend owned by the inline adapter.
 * @see https://code.visualstudio.com/api/references/vscode-api#workspace.isTrusted
 */
const createLiveBackend = (
  configuration: UttoriDebugConfiguration,
  folder: WorkspaceFolder | undefined,
  extensionRoot: string,
  program: string,
  romSha256: string,
  snesPayloadSha256: string | undefined,
  target: string,
  log: (message: string) => void,
): DebugBackend => {
  if (!workspace.isTrusted) {
    throw new Error("Live Uttori ASM debugging requires a trusted workspace.");
  }
  if (configuration.backend !== "ares") {
    throw new Error(`Unsupported live Uttori ASM backend '${String(configuration.backend)}'.`);
  }
  const manifest = requiredLivePath(configuration.runtimeManifest, "runtimeManifest", folder);
  const emulator = requiredLivePath(configuration.emulator, "emulator", folder);
  const runtimeDirectory = requiredLivePath(
    configuration.runtimeDirectory,
    "runtimeDirectory",
    folder,
  );
  const bundledSidecar = path.join(extensionRoot, "sidecars", "ares.mjs");
  const sidecar = configuration.sidecar
    ? resolvedPath(configuration.sidecar, folder)
    : bundledSidecar;
  return new SidecarDebugBackend({
    backend: ARES_RSP_BACKEND_ID,
    capabilities: ARES_RSP_CAPABILITIES,
    createClient: () => {
      const session = createDebugSidecarSessionToken();
      const args = [
        sidecar,
        "--manifest",
        manifest,
        "--ares",
        emulator,
        "--rom",
        program,
        "--rom-sha256",
        romSha256,
        "--runtime-dir",
        runtimeDirectory,
      ];
      if (snesPayloadSha256) {
        args.push("--rom-content-sha256", snesPayloadSha256);
      }
      if (configuration.saveDirectory !== undefined) {
        args.push(
          "--save-dir",
          requiredLivePath(configuration.saveDirectory, "saveDirectory", folder),
        );
      }
      // The paired debug map owns target selection, independent of a saved SNES runtime binding.
      args.push(
        "--system",
        target === "65xx.nes" ? "Famicom" : (configuration.aresSystem ?? "Super Famicom"),
      );
      if (configuration.fastBoot === false) {
        args.push("--no-fast-boot");
      }
      const transport = new NodeStdioSidecarTransport({
        command: process.execPath,
        args,
        cwd: runtimeDirectory,
        env: { ELECTRON_RUN_AS_NODE: "1" },
        session,
        shutdownTimeoutMs: 3_000,
        onStderr: (text) => log(text.trimEnd()),
      });
      return new DebugSidecarClient({ transport, session, requestTimeoutMs: 15_000 });
    },
  });
};

/**
 * Read and validate the ROM/debug-map pair, choose replay or live transport, and resolve the
 * most plausible source root.
 * Missing settings, invalid artifacts, and unsupported live configurations throw before adapter
 * creation.
 * @param session VS Code session with resolved launch settings.
 * @param extensionRoot Installed extension root containing bundled sidecars.
 * @param log Destination for source-root and backend diagnostics.
 * @returns Validated ROM/map, selected backend, and resolved source root.
 */
const loadConfiguration = async (
  session: DebugSession,
  extensionRoot: string,
  log: (message: string) => void,
): Promise<{
  readonly backend: DebugBackend;
  readonly map: DebugMap;
  readonly output: Uint8Array;
  readonly sourceRoot: string;
  readonly romContentSha256: string;
}> => {
  const configuration = debugConfiguration(session);
  const folder = session.workspaceFolder;
  const program = resolvedPath(configuration.program, folder);
  const requestedMap = resolvedPath(configuration.debugMap, folder);
  // Existing launch profiles may name either generation of the default sidecar. An explicitly
  // named file wins when present; only try its conventional sibling when that file is missing.
  const legacy = `${program}.debug.json`;
  let mapFile = requestedMap;
  if (!fs.existsSync(requestedMap)) {
    if (requestedMap === legacy) {
      mapFile = legacy + ".gz";
    } else if (requestedMap === legacy + ".gz") {
      mapFile = legacy;
    }
  }
  const [file, parsedMap] = await Promise.all([
    fs.promises.readFile(program),
    fs.promises.readFile(mapFile).then((bytes) => parseDebugMapBytes(bytes)),
  ]);
  if (!isStoredDebugMap(parsedMap)) {
    throw new Error("Invalid debug map.");
  }
  // A SNES original may have a copier header. The debugger maps its payload while ares opens
  // and authenticates the complete original file. NES debug maps already cover the container.
  const output =
    configuration.sourceOriginal === true && parsedMap.target === "snes.sfc"
      ? new RomImage(file).bytes()
      : file;
  const issues = [...validateDebugMap(parsedMap, output)];
  // Reject even a mutually valid ROM/map pair when it is not the successful build selected for launch.
  if (configuration.outputSha256 && configuration.outputSha256 !== parsedMap.output.sha256) {
    issues.push("ROM differs from the selected build.");
  }
  if (
    configuration.debugMapFingerprint &&
    configuration.debugMapFingerprint !== parsedMap.fingerprint.value
  ) {
    issues.push("Debug map differs from the selected build.");
  }
  if (issues.length || !isAcceptedDebugMap(parsedMap)) {
    throw new Error(issues.join(" ") || "Invalid debug map.");
  }
  const map = parsedMap;
  const romContent = map.target === "65xx.nes" ? output.subarray(16) : output;
  const romContentSha256 = createHash("sha256").update(romContent).digest("hex");
  const kind = configuration.backend ?? "replay";
  const backend =
    kind === "replay"
      ? new ReplayDebugBackend(
          configuration.replay
            ? parsedReplayScript(
                await fs.promises.readFile(resolvedPath(configuration.replay, folder), "utf8"),
              )
            : createDebugMapReplayScript(map, output),
        )
      : createLiveBackend(
          configuration,
          folder,
          extensionRoot,
          program,
          // The hashed ROM content is the complete file unless a header or NES container was removed.
          romContent.length === file.length
            ? romContentSha256
            : createHash("sha256").update(file).digest("hex"),
          map.target === "snes.sfc" && output.length !== file.length
            ? map.output.sha256
            : undefined,
          map.target,
          log,
        );
  const configuredSourceRoot = resolvedPath(configuration.sourceRoot ?? ".", folder);
  // Debug maps store portable paths that may be rooted beside the generated ROM rather
  // than at the opened workspace. Resolve that layout before DAP maps PCs back to files.
  const sourceRoot = resolveDebugSourceRoot({
    map,
    configuredRoot: configuredSourceRoot,
    debugMapFile: mapFile,
    programFile: program,
    ...(folder ? { workspaceRoot: folder.uri.fsPath } : {}),
  });
  if (sourceRoot !== configuredSourceRoot) {
    log(`Resolved debug-map source root ${configuredSourceRoot} → ${sourceRoot}.`);
  }
  return {
    backend,
    map,
    output,
    sourceRoot,
    romContentSha256,
  };
};

/**
 * Bridge VS Code protocol messages to the target-neutral DAP session inside the extension host;
 * disposal terminates its backend and event emitter.
 * @see https://code.visualstudio.com/api/references/vscode-api#DebugAdapter
 * @see https://code.visualstudio.com/api/references/vscode-api#DebugAdapterInlineImplementation
 */
class InlineDebugAdapter implements DebugAdapter {
  readonly #emitter = new EventEmitter<DapProtocolMessage>();
  readonly #session: DebugAdapterSession;
  readonly #backend: DebugBackend;
  /** Outbound DAP messages forwarded to VS Code after session normalization. */
  readonly onDidSendMessage: Event<DapProtocolMessage> = this.#emitter.event;

  constructor(
    loaded: Awaited<ReturnType<typeof loadConfiguration>>,
    instructionAnnotation?: DebugAdapterSessionOptions["instructionAnnotation"],
    log: (message: string) => void = () => {},
  ) {
    this.#backend = loaded.backend;
    this.#session = new DebugAdapterSession({
      backend: loaded.backend,
      debugMap: loaded.map,
      output: loaded.output,
      sourceRoot: loaded.sourceRoot,
      ...createSnesDebugAddressResolvers(loaded.map, loaded.output),
      ...(instructionAnnotation ? { instructionAnnotation } : {}),
      configurationHandshake: true,
      onMessage: (message) => {
        if (message.type === "response" && !message.success) {
          log(`${message.command} failed: ${message.message}`);
          if (message.command === "launch" || message.command === "attach") {
            void window.showErrorMessage(`Assembly debugger: ${message.message}`);
          }
        } else if (message.type === "event" && message.event === "stopped") {
          log(
            "Paused. Inspect CALL STACK and VARIABLES in Run and Debug. Use Step Into (F11) or Continue (F5). Capture commands observe execution only while it runs.",
          );
        } else if (message.type === "event" && message.event === "continued") {
          log("Emulator running.");
        } else if (message.type === "event" && message.event === "terminated") {
          log("Debug session ended.");
        }
        this.#emitter.fire(message);
      },
    });
  }

  /**
   * Dispatch an inbound DAP request to the shared debug adapter session.
   * @param message DAP request from VS Code.
   */
  handleMessage(message: DapRequest): void {
    void this.#session.dispatch(message);
  }

  /** Releases protocol and event resources. */
  dispose(): void {
    this.#session.dispose();
    // Some backends reject synchronously before returning a promise. Starting a promise
    // chain first contains both that throw and an asynchronous transport rejection.
    void Promise.resolve()
      .then(() => this.#backend.disconnect({ terminate: true }))
      .catch(() => undefined);
    this.#emitter.dispose();
  }
}

/** Build the launch folder's configured entry. A reported build failure cancels the launch. */
type BuildForLaunch = (folder: WorkspaceFolder) => Promise<BuiltDebugArtifacts | undefined>;

/**
 * Resolve opt-in builds and local runtimes, preserving explicit paths for prebuilt launches.
 * @see https://code.visualstudio.com/api/references/vscode-api#DebugConfigurationProvider
 */
class UttoriDebugConfigurationProvider implements DebugConfigurationProvider {
  constructor(
    private readonly context?: ExtensionContext,
    private readonly buildForLaunch?: BuildForLaunch,
  ) {}

  /**
   * Supplies a usable map-backed replay launch when `launch.json` is initially empty.
   * @param folder Selected workspace folder.
   * @param configuration Partial configuration.
   * @returns Completed configuration, or undefined on build failure or cancelled runtime selection.
   */
  async resolveDebugConfiguration(
    folder: WorkspaceFolder | undefined,
    configuration: DebugConfiguration,
  ): Promise<DebugConfiguration | undefined> {
    // Resolve F5 from one successful build receipt, never from a legacy fixed output filename.
    const gitSource = configuration.sourceProject === true || configuration.sourceOriginal === true;
    if (gitSource || configuration.buildBeforeLaunch === true) {
      if (!folder || !workspace.isTrusted) {
        throw new Error("Select and trust a workspace before debugging it.");
      }
      // A standalone assembly folder may be nested inside an unrelated Git source project.
      const sourceRoot = gitSource ? await findSourceRoot(folder.uri.fsPath) : undefined;
      const root = sourceRoot ?? folder.uri.fsPath;
      let artifacts: BuiltDebugArtifacts;
      if (configuration.sourceOriginal === true) {
        if (!sourceRoot) {
          throw new Error("Open the Git source project folder before launching its original ROM.");
        }
        const project = parseSourceProject(
          JSON.parse(await fs.promises.readFile(path.join(root, ".uttori/project.json"), "utf8")),
        );
        const { rom, romFileSha256, originalDebugMapSha256 } = readSourceProjectLocalInputs(root);
        const debugMapPath = path.join(root, ".uttori-local/original.debug.json");
        const debugMapExists = await fs.promises.access(debugMapPath).then(
          () => true,
          () => false,
        );
        if (!debugMapExists) {
          throw new Error(
            `The original ROM debug map is missing at ${debugMapPath}. Restore it from the initial import.`,
          );
        }
        const file = await fs.promises.readFile(rom);
        // RomImage hashes the complete file and its headerless content while loading.
        const image = project.target === "snes.sfc" ? new RomImage(file) : undefined;
        const fullHash = image?.identity.sha256 ?? createHash("sha256").update(file).digest("hex");
        if (romFileSha256 && fullHash !== romFileSha256) {
          throw new Error(`The original ROM file changed after import: ${rom}`);
        }
        if (
          originalDebugMapSha256 &&
          createHash("sha256")
            .update(await fs.promises.readFile(debugMapPath))
            .digest("hex") !== originalDebugMapSha256
        ) {
          throw new Error(`The original debug map changed after import: ${debugMapPath}`);
        }
        const contentHash =
          image?.identity.contentSha256 ??
          createHash("sha256").update(file.subarray(16)).digest("hex");
        if (contentHash !== project.romSha256) {
          throw new Error(`The original ROM binding does not match this project: ${rom}`);
        }
        artifacts = {
          outputPath: rom,
          debugMapPath,
          outputSha256: project.target === "snes.sfc" ? project.romSha256 : fullHash,
        };
      } else if (configuration.sourceProject === true) {
        const built = await commands.executeCommand<SnesSourceBuild | undefined>(
          "asm.source.buildProject",
          folder.uri,
        );
        if (!built) {
          return undefined;
        }
        artifacts = {
          outputPath: built.outputFile,
          debugMapPath: built.debugMapFile,
          outputSha256: built.verification.outputSha256,
          debugMapFingerprint: built.debugMapFingerprint,
        };
      } else {
        if (!this.buildForLaunch) {
          throw new Error("The assembly builder is unavailable.");
        }
        const built = await this.buildForLaunch(folder);
        if (!built) {
          return undefined;
        }
        artifacts = built;
      }
      // Portable profiles reuse this folder's private runtime or prompt on the first launch.
      let live: DebugConfiguration | undefined;
      if (this.context && configuration.backend === "ares" && !configuration.runtimeManifest) {
        const resource = Uri.file(root);
        let binding = configuredEmulatorRuntime(this.context, resource);
        const missing = binding && missingRuntimePath(binding);
        if (missing) {
          const choice = await window.showErrorMessage(
            `The configured ares runtime path is missing: ${missing}`,
            "Configure Emulator Runtime",
          );
          if (!choice) {
            return undefined;
          }
          binding = undefined;
        }
        binding ??= await configureEmulatorRuntime(this.context, resource);
        if (!binding) {
          return undefined;
        }
        live = liveDebugConfiguration(
          {
            ...binding,
            saveDirectory: binding.saveDirectory ?? path.join(root, ".uttori-local/saves"),
          },
          artifacts,
          folder,
        );
      }
      return {
        ...live,
        ...configuration,
        type: UTTORI_ASM_DEBUG_TYPE,
        request: "launch",
        program: artifacts.outputPath,
        debugMap: artifacts.debugMapPath,
        outputSha256: artifacts.outputSha256,
        debugMapFingerprint: artifacts.debugMapFingerprint,
        sourceRoot: root,
      };
    }
    const root = folder?.uri.fsPath ?? "${workspaceFolder}";
    const configuredProgram =
      typeof configuration.program === "string" ? configuration.program : undefined;
    const configuredMap =
      typeof configuration.debugMap === "string" ? configuration.debugMap : undefined;
    const configuredSourceRoot =
      typeof configuration.sourceRoot === "string" ? configuration.sourceRoot : undefined;
    const program = configuredProgram ?? path.join(root, "build", "rebuilt-content.sfc");
    return {
      ...configuration,
      type: typeof configuration.type === "string" ? configuration.type : UTTORI_ASM_DEBUG_TYPE,
      request: typeof configuration.request === "string" ? configuration.request : "launch",
      name:
        typeof configuration.name === "string" ? configuration.name : "Debug Uttori ASM (Replay)",
      program,
      debugMap: configuredMap ?? `${program}.debug.json.gz`,
      sourceRoot: configuredSourceRoot ?? root,
    };
  }
}

/**
 * Create one inline adapter per VS Code session, retain its capture identity, and load optional
 * analysis annotations without blocking startup.
 * @see https://code.visualstudio.com/api/references/vscode-api#DebugAdapterDescriptorFactory
 */
class UttoriDebugAdapterFactory implements DebugAdapterDescriptorFactory {
  readonly #extensionRoot: string;

  constructor(
    extensionRoot: string,
    readonly output: OutputChannel,
  ) {
    this.#extensionRoot = extensionRoot;
  }

  /**
   * Hosts the adapter inside the extension process.
   * @param session VS Code debug session.
   * @param _executable Ignored external adapter descriptor.
   * @returns Inline adapter descriptor.
   */
  async createDebugAdapterDescriptor(
    session: DebugSession,
    _executable: DebugAdapterExecutable | undefined,
  ): Promise<DebugAdapterDescriptor> {
    this.output.show(true);
    const log = (message: string): void => this.output.appendLine(`[${session.name}] ${message}`);
    log("Reading and validating ROM/debug map…");
    let loaded: Awaited<ReturnType<typeof loadConfiguration>>;
    try {
      if (session.configuration.backend === "ares") {
        const runtimeManifest =
          typeof session.configuration.runtimeManifest === "string"
            ? session.configuration.runtimeManifest
            : undefined;
        const manifestText = await fs.promises.readFile(
          requiredLivePath(runtimeManifest, "runtimeManifest", session.workspaceFolder),
          "utf8",
        );
        const manifestValue: unknown = JSON.parse(manifestText);
        const manifest = parseAresRuntimeManifest(manifestValue);
        log(
          manifest.frontend === "desktop"
            ? "ares desktop: a game window will open with video, audio, and controller input. Launch pauses at entry. Continue (F5) starts the game. Configure controls in ares Settings → Input."
            : "ares headless: no game window, video, or controller input. Choose a desktop runtime manifest for interactive play.",
        );
      }
      loaded = await loadConfiguration(session, this.#extensionRoot, log);
    } catch (error) {
      log(`Launch failed: ${String(error)}`);
      void window.showErrorMessage(
        `Assembly debugger: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    }
    sessionContexts.set(session.id, {
      map: loaded.map,
      romContentSha256: loaded.romContentSha256,
      producer: traceProducer(session, loaded.map),
    });
    let instructionAnnotation: DebugAdapterSessionOptions["instructionAnnotation"];
    // Analysis presentation is optional and must never prevent debugger startup.
    const updateAnnotations = async (): Promise<void> => {
      const annotation = await createDebugInstructionAnnotation(loaded.map);
      if (sessionContexts.has(session.id)) {
        instructionAnnotation = annotation;
      }
    };
    void updateAnnotations().catch((error) =>
      log(`Optional annotations unavailable: ${String(error)}`),
    );
    log("Artifacts valid. Connecting debugger. It will stop at entry…");
    return new DebugAdapterInlineImplementation(
      // VS Code's DebugAdapter contract extends the Disposable class but is implemented structurally.
      // oxlint-disable-next-line typescript/no-unsafe-class-instance-assignment
      new InlineDebugAdapter(loaded, (address) => instructionAnnotation?.(address), log),
    );
  }
}

/** Publish recorder state to contributed command and toolbar enablement. */
const updateCaptureContext = () =>
  commands.executeCommand("setContext", "uttori.capturePhase", runtimeCapturePhase());

/**
 * Registers the Uttori ASM debug configuration and inline adapter factories.
 * @param extensionRoot Absolute installed extension root containing bundled sidecars.
 * @param context Storage for the machine-local emulator binding.
 * @param buildForLaunch Bundled workspace builder used by buildBeforeLaunch profiles.
 * @returns Extension subscriptions.
 * @see https://code.visualstudio.com/api/references/vscode-api#debug.registerDebugConfigurationProvider
 * @see https://code.visualstudio.com/api/references/vscode-api#debug.registerDebugAdapterDescriptorFactory
 * @see https://code.visualstudio.com/api/extension-guides/debugger-extension
 */
export const registerDebugging = (
  extensionRoot: string,
  context?: ExtensionContext,
  buildForLaunch?: BuildForLaunch,
): readonly { dispose(): unknown }[] => {
  debuggingExtensionRoot = extensionRoot;
  // The same state drives tree rows and contributed toolbar/command enablement.
  void updateCaptureContext();
  const output = window.createOutputChannel("Uttori Emulator");
  return [
    onDidChangeRuntimeCapture(() => void updateCaptureContext()),
    {
      dispose: () => {
        for (const analysis of liveAnalyses) {
          analysis.cancel();
        }
      },
    },
    output,
    debug.registerDebugConfigurationProvider(
      UTTORI_ASM_DEBUG_TYPE,
      new UttoriDebugConfigurationProvider(context, buildForLaunch),
    ),
    debug.registerDebugAdapterDescriptorFactory(
      UTTORI_ASM_DEBUG_TYPE,
      new UttoriDebugAdapterFactory(extensionRoot, output),
    ),
    commands.registerCommand("asm.nes.ppuSnapshot", async () => {
      const session = debug.activeDebugSession;
      if (!session || session.type !== UTTORI_ASM_DEBUG_TYPE) {
        throw new Error("Start and pause a Famicom debug session first.");
      }
      const trace = await chooseTrace(session);
      if (!trace || trace.architecture !== "65xx.2a03" || !session.workspaceFolder) {
        throw new Error("PPU snapshots require a Famicom workspace session.");
      }
      return saveNesPPUSnapshot(
        session,
        traceMetadata(session, trace),
        session.workspaceFolder.uri.fsPath,
      );
    }),
    commands.registerCommand(UTTORI_TRACE_START_COMMAND, () => runTraceCommand(startRuntimeTrace)),
    commands.registerCommand("asm.trace.mark", () => runTraceCommand(markRuntimeCapture)),
    commands.registerCommand("asm.trace.replay", () =>
      runTraceCommand(() => restoreRuntimeCapture(true)),
    ),
    commands.registerCommand("asm.trace.restore", () =>
      runTraceCommand(() => restoreRuntimeCapture(false)),
    ),
    commands.registerCommand("asm.trace.cancelLiveAnalysis", () => {
      for (const analysis of liveAnalyses) {
        analysis.cancel();
      }
    }),
    commands.registerCommand(UTTORI_TRACE_STOP_COMMAND, () =>
      runTraceCommand(() => stopRuntimeTrace(false)),
    ),
    commands.registerCommand(UTTORI_TRACE_STOP_ANALYZE_COMMAND, () =>
      runTraceCommand(() => stopRuntimeTrace(true)),
    ),
    debug.onDidTerminateDebugSession(debugSessionTerminated),
  ];
};
