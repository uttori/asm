import * as fs from "node:fs";
import path from "node:path";

import {
  parseAssetCall,
  Uint8ArrayDecoderSource,
  type DecodedInstruction,
  type AssemblyModuleOptions,
  type AssemblyLinkRecipe,
  type LinkMemoryRegion,
  type LinkSectionPlacement,
} from "#core";
import { canonicalJson } from "#core/canonical-json";
import {
  SOURCE_EXPORT_FORMAT,
  SOURCE_EXPORT_SCHEMA_VERSION,
  HalfOpenIntervalIndex,
  sourceExportSha256,
  projectSourceLabelNames,
  validateSourceLabelName,
  type AnalysisProjectManifest,
  type AnalysisProjectShards,
  type IntervalAnnotation,
  type RomImage,
  type SourceExportFile,
  type SourceExportManifest,
  type SourceExportSpan,
  type SourceExportSpanRole,
} from "#disassembler";
import { type InstructionExportRecord } from "#disassembler/storage";

import {
  Cpu65816Decoder,
  formatCpu65816Instruction,
  type Cpu65816DecodeState,
} from "../architectures/65816-decoder.js";
import { decodeCx4Word } from "../architectures/cx4.js";
import { formatSuperFxInstruction } from "../architectures/superfx-decoder.js";
import { snesRomAddressSpace } from "../target/address-space.js";
import {
  createSnesAddressContext,
  SNES_CPU_ADDRESS_SPACE,
  SNES_FILE_ADDRESS_SPACE,
} from "./address-identities.js";
import {
  parseSnesAssetRequirements,
  verifySnesAssetRequirements,
  type SnesAssetRequirement,
  type SnesAssetSymbolPlacement,
  type SnesTypedBindingSpan,
} from "./asset-requirements.js";
import { CX4_PROGRAM_SPACE } from "./cx4-runtime-code.js";
import {
  identifySnesHardwareRegister,
  renderSnesHardwareDefines,
  SNES_HARDWARE_DEFINES_SOURCE,
} from "./hardware-registers.js";
import {
  canonicalSnesWramAddress,
  indexSnesRamMap,
  loadSnesRamMap,
  renderSnesRamDefines,
  renderSnesRamMapSchema,
  SNES_RAM_DEFINES_SOURCE,
  SNES_RAM_MAP_SCHEMA_SOURCE,
  SNES_RAM_MAP_SOURCE,
  type SnesRamMapVariable,
} from "./ram-map.js";
import { isSnesMapper, parseSnesInternalRomHeader, type SnesMapper } from "./rom-header.js";
import {
  formatStructDeclaration,
  omitAssemblyResearchReferences,
  resolveStructInlineWidth,
  wrapAssemblyComments,
} from "./source-layout.js";
import { SPC700_ARAM_ADDRESS_SPACE } from "./spc700-address-space.js";
import { spc700Source } from "./spc700-source.js";
import {
  applySnesStructInstructionOperand,
  indexSnesStructInstructionUses,
  renderSnesStructUseComments,
  type SnesStructInstructionUse,
} from "./struct-instruction-uses.js";
import {
  indexSnesStructFields,
  loadSnesStructMap,
  planSnesStructRomFields,
  renderSnesStructData,
  renderSnesStructDefines,
  renderSnesStructInitializerFields,
  SNES_STRUCT_DEFINES_SOURCE,
  SNES_STRUCT_MAP_SOURCE,
  type LoadedSnesStructMap,
  type SnesStructRomField,
  type SnesStructRomRecord,
} from "./struct-map.js";
import { decodeCapturedSuperFx } from "./superfx-runtime-code.js";
import {
  indexSnesTypedData,
  snesTypedDataAt,
  renderSnesTypedData,
  type SnesTypedData,
} from "./typed-data.js";

/** Options for `exportSnes65816Source`. `sourceProjectSha256` is required provenance. */
export interface SnesSourceExportOptions {
  /** Emit relocatable section declarations plus a link recipe for an object-producing host. */
  readonly module?: AssemblyModuleOptions;
  /** Render immutable output to an owned sink. In this form directory supplies inputs only; no files are published or removed. */
  readonly emitFile: (file: { readonly path: string; readonly bytes: Uint8Array }) => void;
  /** Preferred width for expanded array fields, including indentation. Integer >= 40; defaults to 100. */
  readonly structLineWidth?: number;
  /** Override the project's compact-record column limit. Zero keeps all records expanded. */
  readonly structInlineWidth?: number;
  /** Wrap generated assembly comments at word boundaries; defaults to true. */
  readonly wrapComments?: boolean;
  /** Preferred comment columns including indentation and semicolon, integer >= 20; default 100. */
  readonly commentLineWidth?: number;
  /** SHA-256 of the analysis project that produced this export (provenance). */
  readonly sourceProjectSha256: string;
  /** Complete variants grouped in ascending explicit file-offset order. Consumed inside the caller's SQL read snapshot. */
  readonly instructionGroups?: Iterable<readonly InstructionExportRecord[]>;
  /** Verified native assets whose source is emitted within the bank, keyed by source-relative path. */
  readonly inlineAssembly?: ReadonlyMap<string, string>;
}

/** One accepted instruction variant scheduled for emission at a ROM offset. */
interface PlannedInstruction {
  /** Execution base for an embedded upload, independent of its physical cartridge address. */
  readonly spcAddress?: number;
  /** Enter cartridge processor assembly only for verified ROM extents. */
  readonly cartridgeArchitecture?: "superfx" | "cx4";
  /** Observed processors sharing this 65816 encoding on an SA-1 board. */
  readonly execution?: "SA-1" | "S-CPU and SA-1";
  /** Native accepted boundary, which can differ from the export's canonical bus alias. */
  readonly nativeAddress: number;
  /** Inclusive headerless ROM start of the encoded instruction. */
  readonly start: number;
  /** Exclusive end offset of the encoded instruction. */
  readonly end: number;
  /** Formatted native source line for this variant. */
  readonly source: string;
  /** CFG node ids, empty when exact manual boundaries supply the decode. */
  readonly nodeIds: readonly string[];
  /** Direct control-flow operand, resolved after final label boundaries are known. */
  readonly flow?: SourceFlowTarget;
  /** Curated rationale and directly observed evidence, emitted only at accepted instructions. */
  readonly instructionComments?: readonly string[];
}

/** Encoded target before ROM-mirror normalization; long transfers must retain this bus address. */
interface SourceFlowTarget {
  /** Encoded 24-bit destination before mirror normalization in source text. */
  readonly address: number;
  /** Operand addressing mode governing how the destination is rendered. */
  readonly mode: "absolute" | "absoluteLong" | "relative" | "relativeLong";
}

/**
 * Accepts an encoded direct-transfer mode.
 * @param value Instruction addressing mode.
 * @returns True for absolute, absolute long, relative, or relative long.
 */
function isSourceFlowMode(value: string): value is SourceFlowTarget["mode"] {
  return (
    value === "absolute" ||
    value === "absoluteLong" ||
    value === "relative" ||
    value === "relativeLong"
  );
}

/**
 * Resolve direct control flow in the exported program bank without interpreting indirect pointers.
 * @param instruction ROM-matched instruction with encoded operands and references.
 * @param sourceAddress 24-bit CPU address where the instruction will be emitted.
 * @returns Direct destination with its encoded addressing mode, or undefined for other operands.
 */
const sourceFlowTarget = (
  instruction: DecodedInstruction,
  sourceAddress: number,
): SourceFlowTarget | undefined => {
  const { mode } = instruction;
  if (!isSourceFlowMode(mode)) {
    return undefined;
  }
  const flow = instruction.references.find(
    (reference) =>
      ["call", "jump", "branch"].includes(reference.kind) &&
      !reference.indirect &&
      reference.operandIndex === 0,
  );
  const value = instruction.operands[0]?.value;
  if (!flow || value === undefined || instruction.mnemonic === "PER") {
    return undefined;
  }
  let address = flow.address;
  if (mode === "relative" || mode === "relativeLong") {
    address = (sourceAddress & 0xff0000) | ((sourceAddress + instruction.size + value) & 0xffff);
  } else if (mode === "absolute") {
    address = (sourceAddress & 0xff0000) | value;
  }
  if (address === undefined) {
    return undefined;
  }
  return { address, mode };
};

/**
 * Replace only a direct transfer operand, preserving near width and an encoded long-call mirror.
 * @param source Formatted instruction text before trailing comments are attached.
 * @param flow Direct destination resolved for the emitted instruction's bank.
 * @param name Emitted destination symbol or expression naming the exact byte of a bound field.
 * @param labelAddress Canonical 24-bit CPU address of the symbol or expression.
 * @returns Symbolic instruction text retaining the original transfer width and bus-address alias.
 */
const renderFlowLabel = (
  source: string,
  flow: SourceFlowTarget,
  name: string,
  labelAddress: number,
): string => {
  let operand = name;
  if (flow.mode === "absolute") {
    operand = `(${name} & $FFFF)`;
  } else if (flow.mode === "absoluteLong" && flow.address !== labelAddress) {
    // A label lives in the export's canonical bank; JSL/JML must keep the original encoded alias.
    if ((flow.address & 0xffff) === (labelAddress & 0xffff)) {
      operand = `((${name} & $FFFF) | ${hex(flow.address & 0xff0000, 6)})`;
    } else {
      const delta = flow.address - labelAddress;
      operand = `(${name} ${delta < 0 ? "-" : "+"} ${hex(Math.abs(delta), 6)})`;
    }
  }
  return `${source.slice(0, source.indexOf(" "))} ${operand}`;
};

/** One contiguous ROM span in the export plan with a single emission role. */
interface PlannedSpan {
  readonly start: number;
  readonly end: number;
  readonly role: SourceExportSpanRole;
  readonly instruction?: PlannedInstruction;
  readonly structured?: StructuredRomField;
  readonly structField?: SnesStructRomField;
  readonly structRecord?: SnesStructRomRecord;
  /** Project-owned include that replaces a bounded non-code ROM span. */
  readonly assetInclude?: string;
  /** Native source supplies the span and its named fields. */
  readonly nativeAssembly?: true;
  /** Assembly copied from the verified generation input for this span. */
  readonly inlineAssembly?: string;
  /** Entry identities displaced by an asset include, in original ROM record order. */
  readonly assetEntryComments?: readonly string[];
  /** Named boundaries carried by the asset assembler, in offsets relative to this span. */
  readonly assetSymbols?: ReadonlyMap<string, number>;
  /** Start metadata after removing labels emitted directly by the asset. */
  readonly assetStartMetadata?: readonly NamedLine[];
  /** Interior annotations moved beside a combined include, retaining their original file offsets. */
  readonly assetInteriorComments?: readonly {
    readonly offset: number;
    readonly lines: readonly NamedLine[];
  }[];
}

/** Parsed `asset-includes.json` describing bounded includeAsset replacements. */
interface AssetIncludeMap {
  readonly sourceBytes: Uint8Array;
  readonly requirements: readonly SnesAssetRequirement[];
  /** Relative source paths that own emitting spans, including archived inline assembly. */
  readonly nativePaths: readonly string[];
  /** Non-emitting definitions shared by the native source fragments. */
  readonly sourceDefinitions: readonly string[];
  readonly entries: readonly {
    readonly start: number;
    readonly end: number;
    readonly directive: string;
    /** Named positions emitted directly by the assembly file, measured from its start. */
    readonly assemblySymbols?: Readonly<Record<string, number>>;
    /** Source text when the generation archives this assembly instead of publishing an include. */
    readonly inlineAssembly?: string;
    /** The native code supplies the symbols for legacy bindings fully inside this span. */
    readonly replaceBindings?: true;
    /** Curated asset caption replacing displaced entry captions; native annotations remain intact. */
    readonly comment?: string;
  }[];
}

/**
 * Accept version-1 include map documents from project JSON.
 * @param value Parsed JSON root.
 */
function isAssetIncludeFile(value: unknown): value is {
  readonly version: 1;
  readonly entries: readonly unknown[];
  readonly requirements?: unknown;
  readonly sourceDefinitions?: unknown;
} {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  if (!("version" in value) || value.version !== 1) {
    return false;
  }
  return "entries" in value && Array.isArray(value.entries);
}

/** Source fragments are immutable assets in the generation payload and normal includes in the build. */
function isNativeSourcePath(value: unknown): value is string {
  const prefix = "assets/native/";
  const extension = ".asm";
  if (typeof value !== "string" || !value.startsWith(prefix) || !value.endsWith(extension)) {
    return false;
  }
  // Validate each component to keep the interpolated include inside the native source tree.
  return value
    .slice(prefix.length, -extension.length)
    .split("/")
    .every((component) => component.length > 0 && !/[^\w-]/.test(component));
}

/** Validate a native source owner before interpolating its path or symbols into assembly. */
function nativeAssemblyInclude(
  value: unknown,
  inlineAssembly: SnesSourceExportOptions["inlineAssembly"],
): (AssetIncludeMap["entries"][number] & { readonly nativePath: string }) | undefined {
  if (typeof value !== "object" || value === null || !("assembly" in value)) {
    return undefined;
  }
  if (
    !("start" in value) ||
    !("end" in value) ||
    !("symbols" in value) ||
    typeof value.start !== "number" ||
    typeof value.end !== "number" ||
    !Number.isSafeInteger(value.start) ||
    !Number.isSafeInteger(value.end) ||
    value.start < 0 ||
    value.end <= value.start ||
    !isNativeSourcePath(value.assembly) ||
    typeof value.symbols !== "object" ||
    value.symbols === null ||
    Array.isArray(value.symbols) ||
    "directive" in value ||
    ("replaceBindings" in value && value.replaceBindings !== true)
  ) {
    throw new Error("A native source include requires an assembly asset, bounds and a symbol map.");
  }
  // A native span can summarize the historical rows it replaces with one authored caption.
  const comment = "comment" in value ? value.comment : undefined;
  if (comment !== undefined && (typeof comment !== "string" || /[\n\r]/.test(comment))) {
    throw new Error("A native source comment must be a single line of text.");
  }
  const size = value.end - value.start;
  // Prototype names can be assembly symbols. Keep lookups and assignments entirely in this map.
  const symbols: Record<string, number> = {};
  Object.setPrototypeOf(symbols, null);
  const symbolEntries: [string, unknown][] = Object.entries(value.symbols);
  for (const [name, offset] of symbolEntries) {
    if (
      !/^[A-Z_a-z]\w*$/.test(name) ||
      typeof offset !== "number" ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset >= size
    ) {
      throw new Error(`Invalid native source symbol '${name}'.`);
    }
    symbols[name] = offset;
  }
  const body = inlineAssembly?.get(value.assembly);
  return {
    nativePath: value.assembly,
    start: value.start,
    end: value.end,
    directive: `incsrc "../${value.assembly}"`,
    assemblySymbols: symbols,
    ...(comment !== undefined ? { comment } : {}),
    ...(body !== undefined ? { inlineAssembly: body } : {}),
    ...("replaceBindings" in value ? { replaceBindings: true as const } : {}),
  };
}

/**
 * Validate one half-open ROM span and includeAsset directive entry.
 * @param value Candidate entry object from JSON.
 */
function isAssetIncludeEntry(value: unknown): value is AssetIncludeMap["entries"][number] {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  if (!("start" in value) || !("end" in value) || !("directive" in value)) {
    return false;
  }
  const { start, end, directive } = value;
  const validSpanAndComment =
    typeof start === "number" &&
    typeof end === "number" &&
    Number.isSafeInteger(start) &&
    Number.isSafeInteger(end) &&
    start >= 0 &&
    end > start &&
    typeof directive === "string" &&
    directive.startsWith("includeAsset(") &&
    (!("comment" in value) || (typeof value.comment === "string" && !/[\n\r]/.test(value.comment)));
  if (!validSpanAndComment) {
    return false;
  }
  // The call grammar permits multiline options; a full parse rejects any trailing command.
  try {
    return parseAssetCall(directive) !== undefined;
  } catch {
    return false;
  }
}

/**
 * Load exact ROM span replacements without making the exporter game-specific.
 * @param directory Export source directory containing the optional project-owned map.
 * @param inlineAssembly Verified source texts staged by Prepare.
 * @returns Validated replacements or undefined when the project has none.
 */
const loadAssetIncludeMap = (
  directory: string,
  inlineAssembly: SnesSourceExportOptions["inlineAssembly"],
): AssetIncludeMap | undefined => {
  const file = path.join(directory, "asset-includes.json");
  if (!fs.existsSync(file)) {
    if (inlineAssembly?.size) {
      throw new Error("Inline assembly requires an asset-includes.json owner.");
    }
    return undefined;
  }
  return parseSnesAssetIncludeMap(fs.readFileSync(file), inlineAssembly);
};

/** Parse bounded source replacements from already-read bytes without loading or emitting assets. */
export function parseSnesAssetIncludeMap(
  sourceBytes: Buffer,
  inlineAssembly?: SnesSourceExportOptions["inlineAssembly"],
): AssetIncludeMap {
  const data: unknown = JSON.parse(sourceBytes.toString("utf8"));
  if (!isAssetIncludeFile(data)) {
    throw new Error("asset-includes.json requires version 1 and an entries array.");
  }
  const entries: AssetIncludeMap["entries"][number][] = [];
  const nativePaths: string[] = [];
  for (const [index, entry] of data.entries.entries()) {
    let assembly: ReturnType<typeof nativeAssemblyInclude>;
    try {
      assembly = nativeAssemblyInclude(entry, inlineAssembly);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(detail, { cause: error });
    }
    if (assembly) {
      entries.push(assembly);
      nativePaths.push(assembly.nativePath);
      continue;
    }
    if (!isAssetIncludeEntry(entry)) {
      throw new Error("asset-includes.json has an invalid ROM span or includeAsset directive.", {
        cause: `/entries/${index}`,
      });
    }
    entries.push(entry);
  }
  const sourceDefinitions = data.sourceDefinitions === undefined ? [] : data.sourceDefinitions;
  if (
    !Array.isArray(sourceDefinitions) ||
    !sourceDefinitions.every(isNativeSourcePath) ||
    new Set(sourceDefinitions).size !== sourceDefinitions.length
  ) {
    throw new Error("Native source definitions require unique assembly asset paths.");
  }
  const ordered = [...entries];
  ordered.sort((left, right) => left.start - right.start);
  for (let index = 1; index < ordered.length; index++) {
    if (ordered[index - 1].end > ordered[index].start) {
      throw new Error("asset-includes.json has overlapping ROM spans.");
    }
  }
  for (const fragment of inlineAssembly?.keys() ?? []) {
    if (sourceDefinitions.includes(fragment) || !nativePaths.includes(fragment)) {
      throw new Error(`Inline assembly must own a native bank span: ${fragment}`);
    }
  }
  return {
    sourceBytes,
    entries: ordered,
    nativePaths,
    sourceDefinitions,
    requirements: parseSnesAssetRequirements(data.requirements),
  };
}

/** Project the legacy map onto declarations still needed by generated assembly. */
function activeStructMap(
  map: LoadedSnesStructMap | undefined,
  includes: AssetIncludeMap | undefined,
): LoadedSnesStructMap | undefined {
  const native = includes?.entries.filter((entry) => entry.replaceBindings);
  if (!map || !native?.length) {
    return map;
  }
  const retired = new Set<string>();
  const replacedLayouts = new Set<string>();
  const bindings = map.bindings.filter((binding) => {
    const start = binding.fileOffset;
    if (start === undefined) {
      return true;
    }
    const end = start + binding.count * binding.structure.size;
    const owner = native.find((entry) => entry.start <= start && end <= entry.end);
    if (!owner) {
      return true;
    }
    if (owner.assemblySymbols?.[binding.name] !== start - owner.start) {
      throw new Error(
        `Native source replacement must supply binding '${binding.name}' at its original offset.`,
      );
    }
    retired.add(binding.name);
    replacedLayouts.add(binding.structure.id);
    return false;
  });
  const needed = new Set(bindings.map((binding) => binding.structure.id));
  for (const use of map.instructionUses ?? []) {
    for (const operand of [use.operand, use.memoryOperand, use.stackOperand]) {
      for (const name of operand?.expression.match(/[A-Z_a-z]\w*/g) ?? []) {
        if (retired.has(name)) {
          throw new Error(`A struct instruction operand still uses replaced binding '${name}'.`);
        }
        needed.add(name);
      }
    }
  }
  // Shared layouts are declared in dependency order. Keep ancestors of surviving bindings and
  // explicitly declared standalone layouts that were never part of the replacement.
  const structures = map.structures
    .toReversed()
    .filter((layout) => {
      if (replacedLayouts.has(layout.id) && !needed.has(layout.id)) {
        return false;
      }
      if (layout.sharedLayout) {
        needed.add(layout.sharedLayout);
      }
      return true;
    })
    .toReversed();
  return { ...map, structures, bindings };
}

/**
 * Replace complete non-code spans and require explicit asset symbols for any interior labels.
 * @param planned Native spans from code, annotations and struct bindings.
 * @param map Project-owned includes with half-open ROM file offsets.
 * @param metadata Labels retain physical boundaries; displaced comments retain relative offsets.
 * @param bankSize ROM bytes per emitted bank for the active mapper.
 * @returns Spans with includes substituted and uncovered raw bytes retained.
 */
const applyAssetIncludes = (
  planned: readonly PlannedSpan[],
  map: AssetIncludeMap | undefined,
  metadata: ReadonlyMap<number, readonly NamedLine[]>,
  bankSize: number,
): PlannedSpan[] => {
  if (!map) {
    return [...planned];
  }
  const result: PlannedSpan[] = [];
  const spans = [...planned];
  let index = 0;
  const splitRawAt = (offset: number): void => {
    const span = index >= 0 && index < spans.length ? spans[index] : undefined;
    if (!span || span.start >= offset || span.end <= offset) {
      return;
    }
    if (span.instruction || span.structured || span.structField || span.structRecord) {
      throw new Error(
        `Asset include boundary at ROM offset ${hex(offset)} splits typed data or code.`,
      );
    }
    // Preserve both untouched sides when a generated raw span crosses the asset boundary.
    spans.splice(index, 1, { ...span, end: offset }, { ...span, start: offset });
  };
  for (const entry of map.entries) {
    while (index < spans.length && spans[index].end <= entry.start) {
      result.push(spans[index++]);
    }
    splitRawAt(entry.start);
    while (index < spans.length && spans[index].end <= entry.start) {
      result.push(spans[index++]);
    }
    if (
      spans[index]?.start !== entry.start ||
      Math.floor(entry.start / bankSize) !== Math.floor((entry.end - 1) / bankSize)
    ) {
      throw new Error(
        `Asset include at ROM offset ${hex(entry.start)} does not start on one bank-local span.`,
      );
    }
    let end = entry.start;
    const entryComments: string[] = entry.comment ? [entry.comment] : [];
    const interiorComments: NonNullable<PlannedSpan["assetInteriorComments"]>[number][] = [];
    const assetSymbols = new Map(Object.entries(entry.assemblySymbols ?? {}));
    let assetStartMetadata: readonly NamedLine[] | undefined;
    const symbolOption = entry.assemblySymbols
      ? undefined
      : parseAssetCall(entry.directive)?.options.symbols;
    const declaredNames =
      entry.assemblySymbols ?? (symbolOption?.kind === "object" ? symbolOption.entries : {});
    while (index < spans.length && end < entry.end) {
      splitRawAt(entry.end);
      const span = spans[index];
      const atStart = span.start === entry.start;
      const spanMetadata = metadata.get(span.start) ?? [];
      const remainingMetadata: NamedLine[] = [];
      for (const line of spanMetadata) {
        const { name, ...annotation } = line;
        if (name && Object.hasOwn(declaredNames, name)) {
          if (entry.assemblySymbols && entry.assemblySymbols[name] !== span.start - entry.start) {
            throw new Error(`Native source symbol '${name}' has a different ROM offset.`);
          }
          assetSymbols.set(name, span.start - entry.start);
          if (annotation.comment || annotation.inlineComment || annotation.instructionComment) {
            remainingMetadata.push(annotation);
          }
        } else {
          remainingMetadata.push(line);
        }
      }
      if (
        span.start !== end ||
        span.end > entry.end ||
        span.instruction ||
        span.structured ||
        (!atStart && remainingMetadata.some((line) => line.name))
      ) {
        throw new Error(
          `Asset include at ROM offset ${hex(entry.start)} conflicts with exported data or metadata.`,
        );
      }
      // The asset supplies the matched names. Keep their descriptions at the original byte offsets.
      if (atStart && assetSymbols.size) {
        assetStartMetadata = remainingMetadata;
      } else if (!atStart && remainingMetadata.length) {
        interiorComments.push({ offset: span.start, lines: remainingMetadata });
      }
      // An editable asset replaces the record directive, but its researched identity still
      // belongs beside the bytes. Capture it once at the record start before dropping spans.
      const record = span.structRecord ?? span.structField?.record;
      const comment = record?.binding.entryComments?.[record.index];
      // A curated asset caption identifies the whole carrier; detailed record identities
      // remain in the struct map instead of expanding into a repeated preamble.
      if (entry.comment === undefined && record?.start === span.start && comment) {
        entryComments.push(`${record.binding.name}[${record.index}]: ${comment}`);
      }
      end = span.end;
      index++;
    }
    if (end !== entry.end) {
      throw new Error(`Asset include at ROM offset ${hex(entry.start)} has no exact end boundary.`);
    }
    result.push({
      start: entry.start,
      end: entry.end,
      role: "raw",
      assetInclude: entry.directive,
      ...(entry.assemblySymbols ? { nativeAssembly: true } : {}),
      ...(entry.inlineAssembly !== undefined ? { inlineAssembly: entry.inlineAssembly } : {}),
      ...(assetSymbols.size ? { assetSymbols } : {}),
      ...(assetStartMetadata ? { assetStartMetadata } : {}),
      ...(entryComments.length ? { assetEntryComments: entryComments } : {}),
      ...(interiorComments.length ? { assetInteriorComments: interiorComments } : {}),
    });
  }
  while (index < spans.length) {
    result.push(spans[index++]);
  }
  return result;
};

/** One structured header or vector field rendered as labeled assembly lines. */
interface StructuredRomField {
  readonly start: number;
  readonly end: number;
  readonly role: "snes-header" | "vectors";
  readonly lines: readonly string[];
}

/** Structured cartridge header and vector table covering one contiguous ROM interval. */
interface StructuredRomLayout {
  readonly start: number;
  readonly end: number;
  readonly headerOffset: number;
  readonly fields: readonly StructuredRomField[];
  readonly byStart: ReadonlyMap<number, StructuredRomField>;
}

/** Research metadata attached at one export emission point. */
interface NamedLine {
  /** Original research identity survives spelling changes and fresh decode variants. */
  readonly identity?: {
    readonly id: string;
    readonly addressSpace: string;
    readonly address: number;
    readonly evidence: readonly string[];
  };
  /** Derived CFG entry marker; a surviving captured instruction can disprove its byte boundary. */
  readonly inferredFunction?: boolean;
  /** A region opens a source section at this address, including when it has no label. */
  readonly regionHeading?: boolean;
  readonly name?: string;
  readonly comment?: string;
  readonly inlineComment?: string;
  readonly instructionComment?: string;
}

/** Format ROM offsets and immediate bytes for structured header emission. */
const hex = (value: number, width = 6): string =>
  `$${value.toString(16).toUpperCase().padStart(width, "0")}`;

/** Render a comma-separated list of `$XX` byte literals. */
const byteList = (bytes: Uint8Array): string => [...bytes].map((byte) => hex(byte, 2)).join(", ");

/** Encode printable header bytes as an assembler string when every byte is ASCII. */
const asciiString = (bytes: Uint8Array): string | undefined => {
  if (![...bytes].every((byte) => byte >= 0x20 && byte <= 0x7e)) {
    return undefined;
  }
  const value = String.fromCharCode(...bytes)
    .replaceAll("\\", "\\\\")
    .replaceAll("!", "\\!")
    .replaceAll('"', '\\"');
  return `"${value}"`;
};

/** Human-readable ROM or RAM capacity for header comments. */
const capacity = (bytes: number | undefined): string => {
  if (bytes === undefined) {
    return "invalid size code";
  }
  if (bytes === 0) {
    return "none";
  }
  if (bytes >= 1024 * 1024 && bytes % (1024 * 1024) === 0) {
    return `${bytes / (1024 * 1024)} MiB`;
  }
  if (bytes >= 1024 && bytes % 1024 === 0) {
    return `${bytes / 1024} KiB`;
  }
  return `${bytes} bytes`;
};

/**
 * Emit a multi-byte header field with optional ASCII string encoding.
 * @param start ROM offset of the first byte.
 * @param bytes Raw field bytes from the cartridge.
 * @param symbol Label symbol for the field.
 * @param comment Trailing comment describing the field.
 * @param preferAscii When true, emit a string literal for all-printable bytes.
 */
const bytesField = (
  start: number,
  bytes: Uint8Array,
  symbol: string,
  comment: string,
  preferAscii = false,
): StructuredRomField => ({
  start,
  end: start + bytes.length,
  role: "snes-header",
  lines: [
    `${symbol}:`,
    `  db ${(preferAscii ? asciiString(bytes) : undefined) ?? byteList(bytes)} ; ${comment}`,
  ],
});

/** Emit a single-byte header field as `db`. */
const byteField = (
  start: number,
  value: number,
  symbol: string,
  comment: string,
): StructuredRomField => bytesField(start, Uint8Array.of(value), symbol, comment);

/** Emit a little-endian 16-bit header or vector word as `dw`. */
const wordField = (
  start: number,
  value: number,
  symbol: string,
  comment: string,
  role: StructuredRomField["role"] = "snes-header",
): StructuredRomField => ({
  start,
  end: start + 2,
  role,
  lines: [`${symbol}:`, `  dw ${hex(value, 4)} ; ${comment}`],
});

/** Escape a string for use inside an assembler comment. */
const asciiComment = (value: string): string => `"${value.replaceAll('"', '\\"')}"`;

/**
 * Builds field-aligned source for the selected internal/expanded header and all vector words.
 * @param rom Immutable headerless ROM view.
 * @param mapper Selected cartridge mapping family.
 * @returns Structured fields when a header is in range.
 */
const structuredRomLayout = (
  rom: RomImage,
  mapper: SnesMapper,
): StructuredRomLayout | undefined => {
  const header = parseSnesInternalRomHeader(rom, mapper);
  if (!header) {
    return undefined;
  }
  const base = header.offset;
  const rawHeader = rom.read(base, 0x20)!;
  const fields: StructuredRomField[] = [];
  if (header.expanded) {
    const expanded = header.expanded;
    const rawExpanded = rom.read(expanded.offset, 0x10)!;
    fields.push(
      bytesField(
        expanded.offset,
        rawExpanded.slice(0, 2),
        "SNES_EXPANDED_HEADER_MAKER_CODE",
        `Expanded header maker code ${asciiComment(expanded.makerCode)}.`,
        true,
      ),
      bytesField(
        expanded.offset + 2,
        rawExpanded.slice(2, 6),
        "SNES_EXPANDED_HEADER_GAME_CODE",
        `Expanded header game code ${asciiComment(expanded.gameCode)}.`,
        true,
      ),
      bytesField(
        expanded.offset + 6,
        rawExpanded.slice(6, 12),
        "SNES_EXPANDED_HEADER_RESERVED",
        "Expanded header reserved bytes.",
      ),
      byteField(
        expanded.offset + 0x0c,
        expanded.expansionFlashSizeCode,
        "SNES_EXPANDED_HEADER_FLASH_SIZE",
        "Expansion flash size code.",
      ),
      byteField(
        expanded.offset + 0x0d,
        expanded.expansionRamSizeCode,
        "SNES_EXPANDED_HEADER_RAM_SIZE",
        "Expansion RAM size code.",
      ),
      byteField(
        expanded.offset + 0x0e,
        expanded.specialVersion,
        "SNES_EXPANDED_HEADER_SPECIAL_VERSION",
        "Special version.",
      ),
      byteField(
        expanded.offset + 0x0f,
        expanded.chipsetSubtype,
        "SNES_EXPANDED_HEADER_CHIPSET_SUBTYPE",
        "Custom chipset subtype.",
      ),
    );
  }
  fields.push(
    bytesField(
      base,
      rawHeader.slice(0, 0x15),
      "SNES_HEADER_TITLE",
      `Cartridge title ${asciiComment(header.title)}.`,
      true,
    ),
    byteField(
      base + 0x15,
      header.mapMode,
      "SNES_HEADER_MAP_MODE",
      `${header.speed === "fast" ? "FastROM" : "SlowROM"}, ${header.mapModeName} map mode.`,
    ),
    byteField(base + 0x16, header.chipset, "SNES_HEADER_CHIPSET", header.chipsetDescription),
    byteField(
      base + 0x17,
      header.romSizeCode,
      "SNES_HEADER_ROM_SIZE",
      `Declared ROM size: ${capacity(header.romSizeBytes)}.`,
    ),
    byteField(
      base + 0x18,
      header.ramSizeCode,
      "SNES_HEADER_RAM_SIZE",
      `Declared cartridge RAM size: ${capacity(header.ramSizeBytes)}.`,
    ),
    byteField(
      base + 0x19,
      header.regionCode,
      "SNES_HEADER_REGION",
      `Destination/region: ${header.region}.`,
    ),
    byteField(
      base + 0x1a,
      header.developerId,
      "SNES_HEADER_DEVELOPER_ID",
      header.expanded ? "Developer ID uses the expanded-header marker." : "Legacy developer ID.",
    ),
    byteField(
      base + 0x1b,
      header.version,
      "SNES_HEADER_VERSION",
      `ROM revision ${header.version}.`,
    ),
    wordField(
      base + 0x1c,
      header.checksumComplement,
      "SNES_HEADER_CHECKSUM_COMPLEMENT",
      `Checksum complement${header.checksumValid ? " (valid pair)" : " (does not form a valid pair)"}.`,
    ),
    wordField(
      base + 0x1e,
      header.checksum,
      "SNES_HEADER_CHECKSUM",
      `ROM checksum${header.checksumValid ? " (valid pair)" : " (does not form a valid pair)"}.`,
    ),
  );
  for (const vector of header.vectors) {
    const mode = vector.mode === "native" ? "Native-mode" : "Emulation-mode";
    let comment = `${mode} reserved vector word.`;
    if (vector.state && vector.targetAddress === undefined) {
      comment = `${mode} ${vector.name} vector is unpopulated.`;
    } else if (vector.state) {
      comment = `${mode} ${vector.name} handler. Target bank is forced to $00 -> ${hex(vector.targetAddress!, 6)}.`;
    }
    fields.push(wordField(vector.fileOffset, vector.value, vector.symbol, comment, "vectors"));
  }
  const sorted = fields.toSorted((left, right) => left.start - right.start);
  return {
    start: sorted[0].start,
    end: sorted.at(-1)!.end,
    headerOffset: header.offset,
    fields: sorted,
    byStart: new Map(sorted.map((field) => [field.start, field])),
  };
};

/** Extract a concrete number from a known analysis-state payload field. */
const known = (value: unknown): number | undefined => {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const entry = value as { readonly kind?: unknown; readonly value?: unknown };
  return entry.kind === "known" && typeof entry.value === "number" ? entry.value : undefined;
};

/** Preserve unknown flags; only proven numeric states can select an instruction width. */
const knownFlag = (value: unknown): 0 | 1 | undefined => {
  const flag = known(value);
  if (flag === undefined) {
    return undefined;
  }
  return flag === 0 ? 0 : 1;
};

/** Project stored annotation CPU state onto decoder width and bank inputs. */
const decodeState = (record: Readonly<Record<string, unknown>>): Cpu65816DecodeState => ({
  ...(knownFlag(record.e) === undefined ? {} : { e: knownFlag(record.e) }),
  ...(knownFlag(record.m) === undefined ? {} : { m: knownFlag(record.m) }),
  ...(knownFlag(record.x) === undefined ? {} : { x: knownFlag(record.x) }),
  ...(known(record.pbr) === undefined ? {} : { programBank: known(record.pbr)! & 0xff }),
  ...(known(record.dbr) === undefined ? {} : { dataBank: known(record.dbr)! & 0xff }),
  ...(known(record.d) === undefined ? {} : { directPage: known(record.d)! & 0xffff }),
});

/**
 * Formats one decoded instruction with explicit native operand-width qualification.
 * @param instruction Decoded 65816 instruction.
 * @param [ramVariables] Canonical WRAM and explicit SRAM CPU locations to name.
 * @param [sourceAddress] Canonical address where generated source places the instruction.
 * @param [sourceLabels] Explicit names at exact exported addresses.
 * @param [structFields] Native struct expressions at known data addresses.
 * @param [indexedStructFields] Struct expressions including explicitly biased array bases.
 * @returns Native source with a `.b`, `.w`, or `.l` suffix where width is selectable.
 */
export const formatSnes65816SourceInstruction = (
  instruction: DecodedInstruction,
  ramVariables?: ReadonlyMap<number, SnesRamMapVariable>,
  sourceAddress?: number,
  sourceLabels?: ReadonlyMap<number, string>,
  structFields?: ReadonlyMap<number, string>,
  indexedStructFields?: ReadonlyMap<number, string>,
): string => {
  const decodedOperand = instruction.operands.length > 0 ? instruction.operands[0] : undefined;
  const rebaseRelative =
    sourceAddress !== undefined &&
    (instruction.mode === "relative" ||
      (instruction.mode === "relativeLong" && instruction.mnemonic !== "PER")) &&
    decodedOperand?.value !== undefined;
  const formatted = formatCpu65816Instruction(
    rebaseRelative
      ? {
          ...instruction,
          operands: [
            {
              ...decodedOperand,
              targetAddress:
                (sourceAddress & 0xff0000) |
                ((sourceAddress + instruction.size + decodedOperand.value) & 0xffff),
            },
            ...instruction.operands.slice(1),
          ],
        }
      : instruction,
  );
  const space = formatted.indexOf(" ");
  const mnemonic = space < 0 ? formatted : formatted.slice(0, space);
  const operandText = space < 0 ? "" : formatted.slice(space);
  let suffix = "";
  if (instruction.mode === "immediate") {
    suffix = instruction.operands[0]?.width === 2 ? ".w" : ".b";
  } else if (
    instruction.mode === "direct" ||
    instruction.mode === "directIndexedX" ||
    instruction.mode === "directIndexedY"
  ) {
    suffix = ".b";
  } else if (
    instruction.mode === "absolute" ||
    instruction.mode === "absoluteIndexedX" ||
    instruction.mode === "absoluteIndexedY"
  ) {
    suffix = ".w";
  } else if (instruction.mode === "absoluteLong" || instruction.mode === "absoluteLongIndexedX") {
    suffix = ".l";
  }
  let renderedOperand = operandText;
  const rawValue = instruction.operands[0]?.value;
  const dataAddress = instruction.references.find(
    (reference) => reference.kind === "data" && reference.operandIndex === 0,
  )?.address;
  const canonicalRamAddress =
    dataAddress === undefined ? undefined : canonicalSnesWramAddress(dataAddress);
  const namedAddress = canonicalRamAddress ?? dataAddress;
  // WRAM has fixed bus mirrors. SRAM names only match the CPU window declared in the map.
  const ramVariable = namedAddress === undefined ? undefined : ramVariables?.get(namedAddress);
  const indexed = [
    "absoluteLongIndexedX",
    "absoluteIndexedX",
    "absoluteIndexedY",
    "directIndexedX",
    "directIndexedY",
  ].includes(instruction.mode);
  const fields = indexed ? (indexedStructFields ?? structFields) : structFields;
  const structField = namedAddress === undefined ? undefined : fields?.get(namedAddress);
  if ((structField || ramVariable) && rawValue !== undefined) {
    const rawWidth = instruction.operands[0]?.width ?? 1;
    const encoded = `$${rawValue
      .toString(16)
      .toUpperCase()
      .padStart(rawWidth * 2, "0")}`;
    const variableOffset = ramVariable ? namedAddress! - ramVariable.address : 0;
    const variableExpression =
      structField ??
      (variableOffset === 0
        ? ramVariable!.name
        : `(${ramVariable!.name} + $${variableOffset.toString(16).toUpperCase().padStart(2, "0")})`);
    let symbolic = variableExpression;
    if (rawWidth === 3 && rawValue !== namedAddress) {
      // Naming a WRAM mirror must preserve the bank encoded in the instruction.
      // Canonical $7E variables can also be reached through $00-$3F/$80-$BF.
      symbolic = `(${variableExpression} & $FFFF)`;
      const encodedBank = rawValue & 0xff0000;
      if (encodedBank !== 0) {
        symbolic += ` | ${hex(encodedBank, 6)}`;
      }
    } else if (rawWidth !== 3) {
      symbolic = `${variableExpression} & ${rawWidth === 1 ? "$FF" : "$FFFF"}`;
    }
    renderedOperand = operandText.replace(encoded, symbolic);
  } else if (
    instruction.mode === "absolute" ||
    instruction.mode === "absoluteIndexedX" ||
    instruction.mode === "absoluteIndexedY"
  ) {
    const value = instruction.operands[0]?.value;
    const register =
      dataAddress === undefined ? undefined : identifySnesHardwareRegister(dataAddress);
    if (register && value !== undefined) {
      renderedOperand = operandText.replace(
        `$${value.toString(16).toUpperCase().padStart(4, "0")}`,
        register.symbol,
      );
    }
  } else if (
    (instruction.mode === "absoluteLong" || instruction.mode === "absoluteLongIndexedX") &&
    (instruction.operands[0]?.value ?? -1) <= 0xffff
  ) {
    const value = instruction.operands[0]?.value;
    const register =
      dataAddress === undefined ? undefined : identifySnesHardwareRegister(dataAddress);
    if (register && value !== undefined) {
      renderedOperand = operandText.replace(
        `$${value.toString(16).toUpperCase().padStart(6, "0")}`,
        register.symbol,
      );
    }
  }
  const flow = instruction.references.find(
    (reference) =>
      ["call", "jump", "branch"].includes(reference.kind) &&
      !reference.indirect &&
      reference.operandIndex === 0,
  );
  if (flow && sourceLabels && rawValue !== undefined) {
    let target = flow.address;
    if (rebaseRelative) {
      target =
        (sourceAddress & 0xff0000) | ((sourceAddress + instruction.size + rawValue) & 0xffff);
    } else if (instruction.mode === "absolute" && sourceAddress !== undefined) {
      target = (sourceAddress & 0xff0000) | rawValue;
    }
    const name = target === undefined ? undefined : sourceLabels.get(target);
    if (name) {
      renderedOperand = instruction.mode === "absolute" ? ` (${name} & $FFFF)` : ` ${name}`;
    }
  }
  return `${mnemonic}${suffix}${renderedOperand}`;
};

/** Map internal mapper ids to assembler `.mapper` directive spellings. */
const mapperDirective = (mapper: SnesMapper): string =>
  mapper === "bigsa1rom" ? "fullsa1rom" : mapper;

/**
 * Classifies one already-cut export span without rescanning every project annotation.
 * @param start Inclusive ROM file offset.
 * @param end Exclusive ROM file offset.
 * @param annotations File-space annotation index shared by the export.
 * @returns Stable source-emission role for the complete span.
 */
const roleAt = (
  start: number,
  end: number,
  annotations: HalfOpenIntervalIndex<IntervalAnnotation>,
): SourceExportSpanRole => {
  // planSpans cuts at annotation boundaries, so an indexed point lookup plus containment check is
  // sufficient here. A full-array scan at every span made large imported projects quadratic.
  if (
    annotations
      .at(start)
      .some((entry) => entry.classification === "empty" && entry.start <= start && end <= entry.end)
  ) {
    return "padding";
  }
  return "raw";
};

/**
 * Translate a project address-space address to a headerless ROM offset.
 * @param addressSpace Project address space id.
 * @param address Address within that space.
 * @param mapper Cartridge mapper for CPU bus translation.
 * @param romSize Headerless ROM size rejecting out-of-range offsets.
 */
const toFileOffset = (
  addressSpace: string,
  address: number,
  mapper: SnesMapper,
  romSize: number,
): number | undefined => {
  if (addressSpace === SNES_FILE_ADDRESS_SPACE) {
    return address < romSize ? address : undefined;
  }
  if (addressSpace !== SNES_CPU_ADDRESS_SPACE) {
    return undefined;
  }
  const offset = snesRomAddressSpace.toOutputOffset(address, createSnesAddressContext(mapper));
  return offset >= 0 && offset < romSize ? offset : undefined;
};

/**
 * Validate annotation names against generated functions, hardware definitions, and RAM names.
 * @param shards Validated native project metadata.
 * @param mapper Selected ROM mapping.
 * @param romSize Headerless ROM size.
 * @param ramNames Global symbols from RAM, layouts, bindings, and constants.
 * @returns Unique assembly names keyed by native label id.
 */
export const snesSourceLabelNames = (
  shards: AnalysisProjectShards,
  mapper: SnesMapper,
  romSize: number,
  ramNames: readonly string[] = [],
): ReadonlyMap<string, string> => {
  const offsets = new Set(
    shards.labels.map((label) => toFileOffset(label.addressSpace, label.address, mapper, romSize)),
  );
  const reserved = [...renderSnesHardwareDefines().matchAll(/^([A-Z_a-z]\w*)\s*=/gm)].map(
    (match) => match[1],
  );
  const reservedNames = new Set(reserved.map((name) => name.toLowerCase()));
  // User RAM maps can reserve arbitrarily many names. None should be lost to a call-argument limit.
  for (const name of ramNames) {
    validateSourceLabelName(name);
    if (/^snes_/i.test(name) || reservedNames.has(name.toLowerCase())) {
      throw new Error(`Source input symbol '${name}' conflicts with another symbol.`);
    }
    reserved.push(name);
    reservedNames.add(name.toLowerCase());
  }
  for (const fn of shards.analysis) {
    if (fn.kind !== "function") {
      continue;
    }
    const offset = toFileOffset(fn.addressSpace, fn.address, mapper, romSize);
    if (offset !== undefined && !offsets.has(offset)) {
      const name = `Fn_${fn.address.toString(16).toUpperCase().padStart(6, "0")}`;
      if (reservedNames.has(name.toLowerCase())) {
        throw new Error(`Generated function '${name}' conflicts with a source input symbol.`);
      }
      reserved.push(name);
      reservedNames.add(name.toLowerCase());
      // Mirrored or repeated function candidates produce just one declaration per ROM offset.
      offsets.add(offset);
    }
  }
  for (const label of shards.labels) {
    if (label.sourceName && /^snes_/i.test(label.sourceName)) {
      throw new Error(`Source label '${label.sourceName}' uses the reserved SNES_ namespace.`);
    }
  }
  return projectSourceLabelNames(shards.labels, reserved);
};

/**
 * Index research labels, comments and inferred markers by ROM file offset.
 * @param shards Project metadata supplying annotations and regions.
 * @param mapper Cartridge mapper for address translation.
 * @param romSize Headerless ROM size.
 * @param names Resolved export label names keyed by label id.
 */
const metadataLines = (
  shards: AnalysisProjectShards,
  mapper: SnesMapper,
  romSize: number,
  names: ReadonlyMap<string, string>,
): ReadonlyMap<number, readonly NamedLine[]> => {
  const values = new Map<number, NamedLine[]>();
  const append = (offset: number | undefined, line: NamedLine): void => {
    if (offset === undefined) {
      return;
    }
    values.set(offset, [...(values.get(offset) ?? []), line]);
  };
  for (const region of [...shards.regions].toSorted((a, b) => a.id.localeCompare(b.id))) {
    append(toFileOffset(region.addressSpace, region.start, mapper, romSize), {
      regionHeading: true,
      comment: `Region: ${region.name}${region.context ? ` (${region.context})` : ""}`,
    });
  }
  for (const label of [...shards.labels].toSorted((a, b) => a.id.localeCompare(b.id))) {
    const offset =
      label.addressSpace === SPC700_ARAM_ADDRESS_SPACE
        ? label.mapping?.fileOffset
        : toFileOffset(label.addressSpace, label.address, mapper, romSize);
    append(offset, {
      name: names.get(label.id),
      identity: label,
      ...(label.comment ? { comment: label.comment } : {}),
      ...(label.inlineComment ? { inlineComment: label.inlineComment } : {}),
    });
  }
  const suppressedOffsets = new Set(
    shards.labels
      .filter((label) => label.suppressed)
      .map((label) => toFileOffset(label.addressSpace, label.address, mapper, romSize)),
  );
  for (const fn of shards.analysis.filter((record) => record.kind === "function")) {
    const offset = toFileOffset(fn.addressSpace, fn.address, mapper, romSize);
    // Removing a name must not immediately recreate it as a generated function label. The native
    // label remains an analysis seed independently of its presentation suppression.
    const suppressed = suppressedOffsets.has(offset);
    if (offset === undefined || suppressed || values.get(offset)?.some((line) => line.name)) {
      continue;
    }
    append(offset, {
      name: `Fn_${fn.address.toString(16).toUpperCase().padStart(6, "0")}`,
      inferredFunction: true,
      identity: fn,
    });
  }
  for (const comment of [...shards.comments].toSorted((a, b) => a.id.localeCompare(b.id))) {
    append(
      toFileOffset(comment.addressSpace, comment.address, mapper, romSize),
      comment.placement === "inline-instruction"
        ? { instructionComment: comment.text }
        : { comment: comment.text },
    );
  }
  return values;
};

/**
 * Keep label descriptions above labels and other annotations at the owner's indentation.
 * @param lines Native metadata at this exact address.
 * @param [hasInstruction] Whether inline instruction comments will be emitted separately.
 * @param [bodyIndent] Empty for named data; two spaces for instruction bodies.
 * @returns Source lines preserving metadata order and label ownership.
 */
const renderedMetadata = (
  lines: readonly NamedLine[] | undefined,
  hasInstruction = false,
  bodyIndent = "  ",
): string[] => {
  if (!lines) {
    return [];
  }
  const output: string[] = [];
  const lastLabelIndex = lines.findLastIndex((line) => line.name);
  for (const [index, line] of lines.entries()) {
    // Label descriptions stay above their label. Comments after the last label or at an
    // unlabeled instruction belong to its body and must not terminate indentation folding.
    const indent = line.regionHeading || line.name || index < lastLabelIndex ? "" : bodyIndent;
    if (line.comment) {
      for (const text of line.comment.split(/\r\n|[\n\r\u2028\u2029]/)) {
        const body = text ? ` ${text}` : "";
        output.push(`${indent};${body}`);
      }
    }
    if (line.name) {
      output.push(`${line.name}:${line.inlineComment ? ` ; ${line.inlineComment}` : ""}`);
    } else if (line.inlineComment) {
      // An inline label comment still belongs to the same record when only its name is removed.
      output.push(`${indent}; ${line.inlineComment}`);
    }
    if (line.instructionComment && !hasInstruction) {
      output.push(
        `${indent}; [Instruction comment. Instruction unavailable] ${line.instructionComment}`,
      );
    }
  }
  return output;
};

/** Positive data classifications remain authoritative even when execution was observed. */
const rawClassifications = new Set<IntervalAnnotation["classification"]>([
  "data8",
  "data16",
  "data24",
  "data32",
  "pointer16",
  "pointer24",
  "pointer32",
  "graphics",
  "music",
  "empty",
  "text",
]);

/**
 * Only the ROM-matched runtime-code namespace establishes an observed instruction extent.
 * Static propagation may inherit the same evidence IDs without observing those bytes.
 * @param node Candidate from native runtime/static analysis.
 * @param runtimeEvidence IDs of runtime evidence retained by this project.
 * @returns Whether the candidate has direct runtime provenance.
 */
const isCapturedRomInstruction = (
  node: InstructionExportRecord,
  runtimeEvidence: ReadonlySet<string>,
): boolean =>
  node.id.startsWith("runtime:code:") && node.evidence.some((id) => runtimeEvidence.has(id));

/** Each observation occupies six bytes, written as twelve lowercase hexadecimal digits. */
function isPortObservation(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 12 &&
    value.length <= 16 * 12 &&
    value.length % 12 === 0 &&
    !/[^\da-f]/.test(value)
  );
}

/** Render only validated, bounded byte observations from ROM-matched game-side instructions. */
function dsp1CallerComments(records: readonly InstructionExportRecord[]): string[] {
  const notes = new Set<string>();
  for (const record of records) {
    const { dsp1Ports, dsp1Multiply } = record.incomingState;
    if (!record.id.startsWith("runtime:code:") || !isPortObservation(dsp1Ports)) {
      continue;
    }
    const bytes = Buffer.from(dsp1Ports, "hex");
    for (let i = 0; i < bytes.length; i += 6) {
      const flags = bytes[i + 5],
        sr = bytes[i + 4];
      if (flags & 1) {
        notes.add("DSP-1 status port");
      } else if (flags & 2 && (sr & 0x84) === 0x84) {
        notes.add("DSP-1 command " + hex(bytes[i + 3], 2));
      } else {
        notes.add(flags & 2 ? "DSP-1 data port write" : "DSP-1 data port read");
      }
    }
    if (typeof dsp1Multiply === "string" && /^[\da-f]{18}$/.test(dsp1Multiply)) {
      const words = Buffer.from(dsp1Multiply.slice(6), "hex");
      notes.add(
        "DSP-1 multiply " +
          hex(words.readUInt16LE(0), 4) +
          " × " +
          hex(words.readUInt16LE(2), 4) +
          " → " +
          hex(words.readUInt16LE(4), 4) +
          " (Q15, command at " +
          hex(parseInt(dsp1Multiply.slice(0, 6), 16), 6) +
          ")",
      );
    }
  }
  return boundedPortComments(notes, "DSP-1", 4);
}

/** Render mailbox activity on the game instruction that actually performed the transfer. */
function st018CallerComments(records: readonly InstructionExportRecord[]): string[] {
  const notes = new Set<string>();
  for (const record of records) {
    const { st018Ports, st018Checksum } = record.incomingState;
    if (!record.id.startsWith("runtime:code:") || !isPortObservation(st018Ports)) {
      continue;
    }
    const bytes = Buffer.from(st018Ports, "hex");
    for (let i = 0; i < bytes.length; i += 6) {
      const port = bytes[i] & 6;
      const value = bytes[i + 3],
        status = bytes[i + 4];
      const write = Boolean(bytes[i + 5] & 2);
      if (port === 2 && write) {
        notes.add("ST018 mailbox write " + hex(value, 2));
      }
      if (port === 4 && !write) {
        notes.add("ST018 mailbox status");
      }
      if (port === 0 && !write) {
        notes.add(status & 1 ? "ST018 mailbox read " + hex(value, 2) : "ST018 empty mailbox read");
      }
    }
    if (typeof st018Checksum === "string" && /^[\da-f]{14}$/.test(st018Checksum)) {
      const result = Buffer.from(st018Checksum.slice(6), "hex").readUInt32LE(0);
      notes.add(
        "ST018 command $F6 at " +
          hex(parseInt(st018Checksum.slice(0, 6), 16), 6) +
          " returned data-ROM checksum " +
          hex(result, 8),
      );
    }
  }
  // A single loop can own all four bytes and the completed checksum.
  return boundedPortComments(notes, "ST018", 5);
}

/** Limit source comments for frequent callers. SQLite retains every observed variant. */
function boundedPortComments(notes: Set<string>, device: string, limit: number): string[] {
  const sorted = [...notes].toSorted();
  if (sorted.length > limit) {
    const extra = sorted.length - limit;
    return [
      ...sorted.slice(0, limit),
      extra + " more " + device + (extra === 1 ? " observation" : " observations"),
    ];
  }
  return sorted;
}

/**
 * Reports whether project evidence requires one CFG instruction to remain raw bytes.
 * @param node Candidate instruction and its ROM extent.
 * @param annotations File-space annotation index shared by the export.
 * @param runtimeEvidence IDs identifying actual runtime evidence sources.
 * @param hasReviewedExtent Whether certain manual annotations establish this exact instruction.
 * @returns Whether a data classification or uncontradicted unreached interval blocks emission.
 */
const rejectedByAnnotation = (
  node: InstructionExportRecord,
  annotations: HalfOpenIntervalIndex<IntervalAnnotation>,
  runtimeEvidence: ReadonlySet<string>,
  hasReviewedExtent: (node: InstructionExportRecord) => boolean,
): boolean => {
  // analyzeSnesRuntimeCode assigns this namespace and a fileOffset only after matching captured
  // bytes to ROM. Static nodes may inherit runtime evidence, so provenance alone is insufficient.
  const capturedRomInstruction = isCapturedRomInstruction(node, runtimeEvidence);
  return (
    node.fileOffset === undefined ||
    annotations
      // Performance invariant: use one range query. Do not scan every annotation for every CFG node.
      .overlapping(node.fileOffset, node.fileOffset + node.size)
      .some(
        (entry) =>
          rawClassifications.has(entry.classification) ||
          (entry.classification === "unreached" &&
            !capturedRomInstruction &&
            !hasReviewedExtent(node)),
      )
  );
};

/**
 * Selects deterministic, conflict-free CFG nodes that can be emitted as native 65816 source.
 *
 * Annotation and metadata indexes are constructed by the caller and reused for every candidate.
 * The function still re-decodes and checks each instruction against its recorded specification so
 * an optimization cannot turn uncertain/conflicting bytes into source text.
 * Identical encodings use numeric operands when processor-state variants disagree on symbol names.
 * @param rom Immutable headerless ROM content.
 * @param mapper Selected mapper used for continuity checks.
 * @param shards Validated project evidence.
 * @param metadata Metadata keyed by ROM file offset.
 * @param annotations Reusable file-space annotation index.
 * @param ramVariables Canonical WRAM and explicit SRAM CPU locations to name.
 * @param structure Header/vector interval excluded from code.
 * @param [sourceLabels] Friendly names at exact exported addresses.
 * @param [structFields] Addressed struct fields for RAM and ROM data.
 * @param [indexedStructFields] Addressed fields including biased array bases.
 * @param [instructionGroups] Complete SQL-ordered groups, avoiding a full CFG array.
 * @param [instructionUses] Byte-checked explicit uses by ROM offset.
 * @returns Safe instructions keyed by start offset.
 */
const planInstructions = (
  rom: RomImage,
  mapper: SnesMapper,
  shards: AnalysisProjectShards,
  metadata: ReadonlyMap<number, readonly NamedLine[]>,
  annotations: HalfOpenIntervalIndex<IntervalAnnotation>,
  ramVariables: ReadonlyMap<number, SnesRamMapVariable>,
  structure: StructuredRomLayout | undefined,
  sourceLabels?: ReadonlyMap<number, string>,
  structFields?: ReadonlyMap<number, string>,
  indexedStructFields?: ReadonlyMap<number, string>,
  instructionGroups?: Iterable<readonly InstructionExportRecord[]>,
  instructionUses?: ReadonlyMap<number, SnesStructInstructionUse>,
): ReadonlyMap<number, PlannedInstruction> => {
  const decoder = new Cpu65816Decoder();
  const source = new Uint8ArrayDecoderSource(rom.bytes());
  const runtimeEvidence = new Set(
    shards.evidence.filter((record) => record.source === "runtime").map((record) => record.id),
  );
  const conflictNodes = new Set<string>();
  const staticBoundaryConflicts = new Set<string>();
  for (const record of shards.analysis) {
    if (record.kind !== "conflict") {
      continue;
    }
    // Only speculative static boundary collisions can yield to a reviewed encoding. Decode/state
    // conflicts and contradictions between captured instructions remain blocking evidence.
    const speculativeBoundary =
      record.conflictKind === "instruction-boundary" &&
      record.nodes.every((id) => id.startsWith("static:cfg:"));
    const rejected = speculativeBoundary ? staticBoundaryConflicts : conflictNodes;
    for (const id of record.nodes) {
      rejected.add(id);
    }
  }
  const manualEvidence = new Set(
    shards.evidence
      .filter((record) => record.source === "manual" && record.confidence === "certain")
      .map((record) => record.id),
  );
  const reviewedBoundaries = new HalfOpenIntervalIndex(
    shards.annotations.filter(
      (annotation) =>
        annotation.addressSpace === SNES_FILE_ADDRESS_SPACE &&
        // CFG-derived intervals inherit evidence IDs but do not certify their own boundaries.
        !annotation.id.startsWith("static:") &&
        !annotation.id.startsWith("runtime:") &&
        (annotation.classification === "opcode" || annotation.classification === "operand") &&
        annotation.evidence.some((id) => manualEvidence.has(id)),
    ),
  );
  /** A reviewed opcode byte and exact operand span establish an encoding, not inherited evidence IDs. */
  const reviewedExtent = (start: number, size: number): boolean => {
    const opcode = reviewedBoundaries
      .at(start)
      .some(
        (entry) =>
          entry.classification === "opcode" && entry.start === start && entry.end === start + 1,
      );
    if (!opcode) {
      return false;
    }
    return (
      size === 1 ||
      reviewedBoundaries
        .at(start + 1)
        .some(
          (entry) =>
            entry.classification === "operand" &&
            entry.start === start + 1 &&
            entry.end === start + size,
        )
    );
  };
  const hasReviewedExtent = (node: InstructionExportRecord): boolean =>
    node.fileOffset !== undefined && reviewedExtent(node.fileOffset, node.size);
  const metadataOffsets = [...metadata.keys()].toSorted((left, right) => left - right);
  const explicitMetadataOffsets = metadataOffsets.filter((offset) =>
    metadata.get(offset)!.some((line) => !line.inferredFunction),
  );
  const hasInteriorMetadata = (start: number, end: number, reviewed: boolean): boolean => {
    // An inferred entry may point inside an observed or manually verified operand. Explicit
    // labels/comments still require their exact source boundary, even for a reviewed instruction.
    const offsets = reviewed ? explicitMetadataOffsets : metadataOffsets;
    // Binary search the first metadata offset after start. A linear scan here would multiply label,
    // comment, and region counts by every CFG candidate.
    let low = 0;
    let high = offsets.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (offsets[middle] <= start) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    return low < offsets.length && offsets[low] < end;
  };
  const fallbackGroups = (): Iterable<readonly InstructionExportRecord[]> => {
    const grouped = new Map<number, InstructionExportRecord[]>();
    for (const record of shards.analysis) {
      if (record.kind !== "cfg-node" || record.fileOffset === undefined || record.fileOffset < 0) {
        continue;
      }
      const group = grouped.get(record.fileOffset) ?? [];
      group.push(record);
      grouped.set(record.fileOffset, group);
    }
    return [...grouped].toSorted(([a], [b]) => a - b).map(([, records]) => records);
  };
  const candidates = new Map<number, PlannedInstruction>();
  const reviewedCandidates = new Set<number>();
  const capturedExtents = new Map<number, number>();
  const useOffsetsWithNonStaticCfg = new Set<number>();
  const context = createSnesAddressContext(mapper);
  let previousOffset = -1;
  // SQL callers hold only the current offset's variants. In-memory callers retain the same semantic path.
  for (const group of instructionGroups ?? fallbackGroups()) {
    if (!group.length) {
      continue;
    }
    const offset = group[0].fileOffset;
    if (
      offset === undefined ||
      offset <= previousOffset ||
      group.some((record) => record.fileOffset !== offset)
    ) {
      throw new Error("Export instruction groups must have distinct, ascending file offsets.");
    }
    previousOffset = offset;
    if (instructionUses?.has(offset) && group.some((node) => !node.id.startsWith("static:cfg:"))) {
      useOffsetsWithNonStaticCfg.add(offset);
    }
    for (const record of group) {
      if (isCapturedRomInstruction(record, runtimeEvidence) && offset + record.size <= rom.length) {
        capturedExtents.set(offset, Math.max(capturedExtents.get(offset) ?? 0, record.size));
      }
    }
    let records = group.filter(
      (record) =>
        record.fileOffset !== undefined &&
        record.fileOffset >= 0 &&
        record.fileOffset + record.size <= rom.length &&
        !(
          structure !== undefined &&
          record.fileOffset < structure.end &&
          structure.start < record.fileOffset + record.size
        ) &&
        !conflictNodes.has(record.id) &&
        (!staticBoundaryConflicts.has(record.id) || hasReviewedExtent(record)) &&
        !rejectedByAnnotation(record, annotations, runtimeEvidence, hasReviewedExtent) &&
        !hasInteriorMetadata(
          record.fileOffset,
          record.fileOffset + record.size,
          isCapturedRomInstruction(record, runtimeEvidence) || hasReviewedExtent(record),
        ),
    );
    if (!records.length) {
      continue;
    }
    const sourceAddress = snesRomAddressSpace.fromOutputOffset(offset, context);
    if (sourceAddress < 0) {
      continue;
    }
    if (group.some((node) => node.addressSpace === SPC700_ARAM_ADDRESS_SPACE)) {
      const first = records[0];
      const bytes = rom.read(offset, first.size);
      // A different processor, execution PC or decode at the same ROM bytes is ambiguous.
      if (
        !bytes ||
        group.length !== records.length ||
        records.some(
          (node) =>
            node.addressSpace !== SPC700_ARAM_ADDRESS_SPACE || node.address !== first.address,
        )
      ) {
        continue;
      }
      const targetLabel = (pc: number) =>
        metadata
          .get(offset + pc - first.address)
          ?.find(
            (line) =>
              line.name &&
              line.identity?.addressSpace === SPC700_ARAM_ADDRESS_SPACE &&
              line.identity.address === pc,
          )?.name;
      const line = spc700Source(bytes, first, targetLabel);
      if (
        line &&
        records.slice(1).every((node) => spc700Source(bytes, node, targetLabel) === line)
      ) {
        candidates.set(offset, {
          nativeAddress: first.address,
          spcAddress: first.address,
          start: offset,
          end: offset + first.size,
          source: line,
          nodeIds: records.map((node) => node.id),
        });
      }
      continue;
    }
    const cx4 = group.some((node) => node.addressSpace === CX4_PROGRAM_SPACE);
    if (cx4 || group.some((node) => node.addressSpace === "snes.superfx.bus")) {
      let processorSpace = "snes.superfx.bus";
      if (cx4) {
        processorSpace = CX4_PROGRAM_SPACE;
      }
      // A physical byte shared by different processors or decoder variants has no unique source spelling.
      if (
        group.length !== records.length ||
        records.some((node) => node.addressSpace !== processorSpace)
      ) {
        continue;
      }
      const first = records[0];
      const bytes = rom.read(offset, first.size);
      if (!bytes) {
        continue;
      }
      const spellings = records.map((node) => {
        if (node.size !== first.size) {
          return undefined;
        }
        if (cx4) {
          if (bytes.length !== 2) {
            return undefined;
          }
          const decoded = decodeCx4Word(bytes[0] | (bytes[1] << 8), node.address);
          if (decoded.instruction.specificationId !== node.specificationId) {
            return undefined;
          }
          return decoded.source;
        }
        const decoded = decodeCapturedSuperFx(bytes, node.address, node.incomingState);
        if (
          !decoded ||
          decoded.specificationId !== node.specificationId ||
          decoded.opcode !== node.opcode
        ) {
          return undefined;
        }
        if (decoded.mode === "relative") {
          // The two-digit branch operand preserves the displacement across CPU/GSU bank aliases.
          return decoded.mnemonic + " " + hex(bytes[1], 2);
        }
        const mnemonic = formatSuperFxInstruction(decoded);
        // The assembler emits the prefix for ALT-dependent mnemonics. The captured selector already owns that byte.
        if (node.incomingState.alt !== 0) {
          return "db " + [...bytes].map((byte) => hex(byte, 2)).join(",") + " ; " + mnemonic;
        }
        return mnemonic;
      });
      const line = spellings[0];
      if (line && spellings.every((spelling) => spelling === line)) {
        const cartridgeArchitecture = cx4 ? "cx4" : "superfx";
        candidates.set(offset, {
          nativeAddress: first.address,
          start: offset,
          end: offset + first.size,
          cartridgeArchitecture,
          source: line,
          nodeIds: records.map((entry) => entry.id),
        });
      }
      continue;
    }
    const sa1 = group.some((node) => node.addressSpace === "snes.sa1.bus");
    if (sa1 && records.length !== group.length) {
      // The other CPU may have observed an incompatible width for these exact bytes.
      const accepted = new Set(records);
      if (
        group.some((node) => isCapturedRomInstruction(node, runtimeEvidence) && !accepted.has(node))
      ) {
        continue;
      }
    }
    const use = sa1 ? undefined : instructionUses?.get(offset);
    if (use) {
      const captured = group.filter((node) => isCapturedRomInstruction(node, runtimeEvidence));
      if (
        captured.length > 0 &&
        captured.every((node) => records.includes(node) && node.size === use.expectedBytes.length)
      ) {
        // Exact captured bytes settle a curated width; speculative static widths cannot consume
        // the following observed opcode. Divergent captured widths remain blocking evidence.
        records = records.filter(
          (node) => !node.id.startsWith("static:cfg:") || node.size === use.expectedBytes.length,
        );
      }
    }
    const shared =
      sa1 &&
      records.some(
        (node) =>
          node.addressSpace === SNES_CPU_ADDRESS_SPACE &&
          isCapturedRomInstruction(node, runtimeEvidence),
      );
    let execution: PlannedInstruction["execution"];
    if (sa1) {
      execution = shared ? "S-CPU and SA-1" : "SA-1";
    }
    const dynamicMap = mapper === "sa1rom" || mapper === "bigsa1rom";
    const variants = records
      .toSorted((left, right) => left.id.localeCompare(right.id))
      .map((record) => {
        const state = decodeState(record.incomingState);
        const result = decoder.decode({ source, offset, logicalAddress: record.address, state });
        if (
          result.kind !== "instruction" ||
          result.instruction.size !== record.size ||
          result.instruction.opcode !== record.opcode ||
          result.instruction.specificationId !== record.specificationId
        ) {
          return undefined;
        }
        return {
          record,
          instruction: result.instruction,
          source: formatSnes65816SourceInstruction(
            // SA-1 data operands cannot borrow S-CPU register or WRAM names.
            sa1 ? { ...result.instruction, references: [] } : result.instruction,
            ramVariables,
            sourceAddress,
            dynamicMap ? undefined : sourceLabels,
            structFields,
            indexedStructFields,
          ),
        };
      });
    const resolved = variants.filter(
      (entry): entry is NonNullable<(typeof variants)[number]> => entry !== undefined,
    );
    if (resolved.length !== variants.length) {
      continue;
    }
    const first = resolved[0];
    // Every variant reads the same ROM offset. Matching size and specification establish one encoding.
    if (
      resolved.some(
        (entry) =>
          entry.record.size !== first.record.size ||
          entry.record.specificationId !== first.record.specificationId,
      )
    ) {
      continue;
    }
    // Unknown static DBR/DP supplies no contrary address, even on an uncaptured branch. Keep every
    // runtime variant and resolved static mapping in the vote so actual disagreements stay numeric.
    const knownDataAddress = resolved.some(({ instruction }) =>
      instruction.references.some(
        (reference) =>
          reference.kind === "data" &&
          reference.operandIndex === 0 &&
          reference.address !== undefined,
      ),
    );
    const namingVariants = resolved.filter(
      ({ record, instruction }) =>
        !knownDataAddress ||
        !record.id.startsWith("static:cfg:") ||
        !instruction.references.some(
          (reference) =>
            reference.kind === "data" &&
            reference.operandIndex === 0 &&
            reference.address === undefined,
        ),
    );
    let renderedSource = namingVariants[0].source;
    if (namingVariants.some((entry) => entry.source !== renderedSource)) {
      // DBR/direct-page changes can give identical ROM instructions different RAM, struct, or
      // hardware names. Keep the instruction with a numeric operand instead of inventing a conflict.
      // Removing data references also disables hardware naming. Control-flow labels remain usable.
      const numericSources = resolved.map(({ instruction }) =>
        formatSnes65816SourceInstruction(
          {
            ...instruction,
            references: instruction.references.filter((reference) => reference.kind !== "data"),
          },
          undefined,
          sourceAddress,
          dynamicMap ? undefined : sourceLabels,
        ),
      );
      if (numericSources.some((numericSource) => numericSource !== numericSources[0])) {
        continue;
      }
      renderedSource = numericSources[0];
    }
    if (use) {
      // Every context must agree with the explicit operand contract. Observed accesses remain
      // comments even when a different DBR/direct-page context forced the numeric fallback above.
      for (const variant of resolved) {
        renderedSource = applySnesStructInstructionOperand(
          variant.instruction,
          renderedSource,
          use,
        );
      }
    }
    let instructionComments = use ? renderSnesStructUseComments(use) : undefined;
    if (records.some((record) => record.incomingState.dsp1Ports !== undefined)) {
      instructionComments = [...(instructionComments ?? []), ...dsp1CallerComments(records)];
    }
    if (records.some((record) => record.incomingState.st018Ports !== undefined)) {
      instructionComments = [...(instructionComments ?? []), ...st018CallerComments(records)];
    }
    candidates.set(offset, {
      nativeAddress: first.record.address,
      start: offset,
      end: offset + first.record.size,
      source: renderedSource,
      nodeIds: resolved.map((entry) => entry.record.id),
      execution,
      // A reset-map label can point to a different ROM bank than the executed transfer.
      flow: dynamicMap ? undefined : sourceFlowTarget(first.instruction, sourceAddress),
      instructionComments,
    });
    if (resolved.some(({ record }) => hasReviewedExtent(record))) {
      reviewedCandidates.add(offset);
    }
  }

  // A certain manual opcode/operand extent can recover stored code that the speculative CFG
  // withdrew after a boundary conflict. Never replace a non-static CFG variant or captured overlap.
  for (const [offset, use] of instructionUses ?? []) {
    const size = use.expectedBytes.length;
    if (
      candidates.has(offset) ||
      useOffsetsWithNonStaticCfg.has(offset) ||
      !reviewedExtent(offset, size)
    ) {
      continue;
    }
    const opcode = reviewedBoundaries
      .at(offset)
      .find(
        (entry) =>
          entry.classification === "opcode" &&
          entry.start === offset &&
          entry.end === offset + 1 &&
          typeof entry.state?.e === "boolean" &&
          typeof entry.state.m === "boolean" &&
          typeof entry.state.x === "boolean",
      );
    if (!opcode || hasInteriorMetadata(offset, offset + size, true)) {
      continue;
    }
    if (
      annotations
        .overlapping(offset, offset + size)
        .some((entry) => rawClassifications.has(entry.classification)) ||
      (structure !== undefined && offset < structure.end && structure.start < offset + size)
    ) {
      continue;
    }
    const sourceAddress = snesRomAddressSpace.fromOutputOffset(offset, context);
    if (sourceAddress < 0) {
      continue;
    }
    const state = opcode.state!;
    const result = decoder.decode({
      source,
      offset,
      logicalAddress: sourceAddress,
      state: { e: state.e ? 1 : 0, m: state.m ? 1 : 0, x: state.x ? 1 : 0 },
    });
    if (
      result.kind !== "instruction" ||
      result.instruction.size !== size ||
      result.instruction.opcode !== use.expectedBytes[0]
    ) {
      continue;
    }
    const renderedSource = applySnesStructInstructionOperand(
      result.instruction,
      formatSnes65816SourceInstruction(
        result.instruction,
        ramVariables,
        sourceAddress,
        sourceLabels,
        structFields,
        indexedStructFields,
      ),
      use,
    );
    candidates.set(offset, {
      nativeAddress: sourceAddress,
      start: offset,
      end: offset + size,
      source: renderedSource,
      nodeIds: [],
      flow: sourceFlowTarget(result.instruction, sourceAddress),
      instructionComments: renderSnesStructUseComments(use),
    });
    reviewedCandidates.add(offset);
  }

  // Manual boundaries cannot erase incompatible execution-time extents, including captured
  // variants rejected by their own conflict records. Those ranges still require explicit review.
  const capturedIndex = new HalfOpenIntervalIndex(
    [...capturedExtents].map(([start, size]) => ({ start, end: start + size })),
  );
  for (const start of reviewedCandidates) {
    const instruction = candidates.get(start)!;
    if (
      capturedIndex
        .overlapping(start, instruction.end)
        .some((entry) => entry.start !== start || entry.end !== instruction.end)
    ) {
      candidates.delete(start);
    }
  }

  const owners = new Map<number, number[]>();
  for (const instruction of candidates.values()) {
    for (let offset = instruction.start; offset < instruction.end; offset++) {
      owners.set(offset, [...(owners.get(offset) ?? []), instruction.start]);
    }
  }
  for (const [start, instruction] of candidates) {
    if (
      [...Array(instruction.end - instruction.start).keys()].some(
        (index) => (owners.get(start + index)?.length ?? 0) !== 1,
      )
    ) {
      candidates.delete(start);
      continue;
    }
    const firstAddress = snesRomAddressSpace.fromOutputOffset(start, context);
    const lastAddress = snesRomAddressSpace.fromOutputOffset(instruction.end - 1, context);
    if (firstAddress < 0 || lastAddress !== firstAddress + instruction.end - start - 1) {
      candidates.delete(start);
    }
  }
  return candidates;
};

/**
 * Omit inferred entry markers disproved by accepted instruction interiors, leaving native
 * records intact. Resolve overlaps first so a rejected runtime candidate cannot hide metadata.
 * @param metadata Original source metadata by ROM offset.
 * @param instructions Final nonoverlapping instruction plan.
 * @returns Metadata whose boundaries can appear in source.
 */
const reconcileInferredFunctionMarkers = (
  metadata: ReadonlyMap<number, readonly NamedLine[]>,
  instructions: ReadonlyMap<number, PlannedInstruction>,
): ReadonlyMap<number, readonly NamedLine[]> => {
  const index = new HalfOpenIntervalIndex([...instructions.values()]);
  const result = new Map<number, readonly NamedLine[]>();
  for (const [offset, lines] of metadata) {
    let retained = lines;
    if (index.overlapping(offset, offset + 1).some((instruction) => instruction.start < offset)) {
      retained = lines.filter((line) => !line.inferredFunction);
    }
    if (retained.length) {
      result.set(offset, retained);
    }
  }
  return result;
};

/**
 * Partitions the complete ROM into deterministic source-emission spans.
 *
 * All instruction, metadata, annotation, region, bank, header, and vector boundaries become cuts
 * before roles are assigned. Because spans cannot cross those boundaries, `roleAt()` can use an
 * indexed point lookup rather than repeatedly scanning the complete annotation shard.
 * @param rom Immutable headerless ROM content.
 * @param mapper Selected mapper and bank layout.
 * @param shards Validated project evidence supplying cuts.
 * @param instructions Safe native-source instructions.
 * @param metadata Metadata keyed by file offset.
 * @param annotations Reusable file-space annotation index.
 * @param structure Field-aligned header/vector source plan.
 * @param structFields Physical fields in explicitly bound ROM arrays.
 * @param structIndex Reusable index of the bound ROM fields.
 * @returns Complete, ordered, non-overlapping export plan.
 */
const planSpans = (
  rom: RomImage,
  mapper: SnesMapper,
  shards: AnalysisProjectShards,
  instructions: ReadonlyMap<number, PlannedInstruction>,
  metadata: ReadonlyMap<number, readonly NamedLine[]>,
  annotations: HalfOpenIntervalIndex<IntervalAnnotation>,
  structure: StructuredRomLayout | undefined,
  structFields: readonly SnesStructRomField[],
  structIndex: HalfOpenIntervalIndex<SnesStructRomField>,
  typedData?: HalfOpenIntervalIndex<SnesTypedData>,
): readonly PlannedSpan[] => {
  const bankSize =
    mapper === "hirom" || mapper === "exhirom" || mapper === "norom" ? 0x10000 : 0x8000;
  const cuts = new Set<number>([0, rom.length]);
  const addExternalCut = (offset: number): void => {
    if (offset <= 0 || offset >= rom.length) {
      return;
    }
    if (structure && offset > structure.start && offset < structure.end) {
      return;
    }
    cuts.add(offset);
  };
  for (let offset = bankSize; offset < rom.length; offset += bankSize) {
    cuts.add(offset);
  }
  for (const field of structure?.fields ?? []) {
    cuts.add(field.start);
    cuts.add(field.end);
  }
  const instructionIndex = new HalfOpenIntervalIndex([...instructions.values()]);
  for (const field of structFields) {
    if (structure && field.start < structure.end && structure.start < field.end) {
      throw new Error(`Struct field '${field.expression}' overlaps the cartridge header/vectors.`);
    }
    cuts.add(field.start);
    cuts.add(field.end);
  }
  for (const [offset, instruction] of instructions) {
    if (structIndex.overlapping(offset, instruction.end).length > 0) {
      throw new Error(
        `ROM struct overlaps decoded code at ${hex(offset)}. Resolve the conflicting evidence before export.`,
      );
    }
    cuts.add(offset);
    cuts.add(instruction.end);
  }
  for (const offset of metadata.keys()) {
    addExternalCut(offset);
  }
  for (const entry of shards.annotations) {
    if (entry.addressSpace !== SNES_FILE_ADDRESS_SPACE) {
      continue;
    }
    if (entry.classification === "opcode" || entry.classification === "operand") {
      continue;
    }
    // Byte-wise imported data classifications need not fragment an explicitly typed field.
    // Labels, comments, and region boundaries still receive their own cuts above/below.
    for (const offset of [entry.start, entry.end]) {
      // Generic byte classifications must not fragment an explicitly wider data element. Native
      // labels/comments still cut it and render the affected partial elements as literal bytes.
      const typed = typedData && snesTypedDataAt(typedData, offset, offset + 1);
      if (
        entry.classification === "data8" &&
        typed &&
        typed.width > 1 &&
        offset > typed.start &&
        offset < typed.end
      ) {
        continue;
      }
      // Stale coverage can split an opcode from its operands. Once an instruction is accepted,
      // those negative-coverage boundaries cannot split it back into raw source spans.
      if (
        entry.classification === "unreached" &&
        instructionIndex.overlapping(offset, offset + 1).some((node) => node.start < offset)
      ) {
        continue;
      }
      const overlappingFields = structIndex.overlapping(offset, offset + 1);
      const field = overlappingFields.length > 0 ? overlappingFields[0] : undefined;
      if (!field || offset === field.start) {
        addExternalCut(offset);
      }
    }
  }
  for (const region of shards.regions) {
    const start = toFileOffset(region.addressSpace, region.start, mapper, rom.length);
    const last = toFileOffset(region.addressSpace, region.end - 1, mapper, rom.length);
    if (start !== undefined) {
      addExternalCut(start);
    }
    if (last !== undefined) {
      addExternalCut(last + 1);
    }
  }
  const sorted = [...cuts].toSorted((left, right) => left - right);
  return sorted.slice(0, -1).map((start, index) => {
    const end = sorted[index + 1];
    const instruction = instructions.get(start);
    const structured = structure?.byStart.get(start);
    const overlappingFields = structIndex.overlapping(start, end);
    const structField = overlappingFields.length > 0 ? overlappingFields[0] : undefined;
    if (instruction?.end === end) {
      return { start, end, role: "code", instruction };
    }
    if (structured?.end === end) {
      return { start, end, role: structured.role, structured };
    }
    if (structField) {
      return { start, end, role: "raw", structField };
    }
    return { start, end, role: roleAt(start, end, annotations) };
  });
};

/**
 * Regroup only whole records. The field plan remains the authority for safety:
 * bank cuts, interior labels/comments, and region boundaries prevent grouping.
 * In those cases the old assert + db/dw renderer preserves exact byte ownership.
 * @param spans Safe field-aligned export plan.
 * @param metadata Source labels/comments by file offset.
 * @param shards Region boundaries that must remain visible.
 * @param mapper Address mapping and bank size.
 * @param romSize Headerless ROM length.
 * @returns Same byte coverage with complete records grouped.
 */
const groupStructRecords = (
  spans: readonly PlannedSpan[],
  metadata: ReadonlyMap<number, readonly NamedLine[]>,
  shards: AnalysisProjectShards,
  mapper: SnesMapper,
  romSize: number,
): readonly PlannedSpan[] => {
  const protectedCuts = new Set(metadata.keys());
  const bankSize =
    mapper === "hirom" || mapper === "exhirom" || mapper === "norom" ? 0x10000 : 0x8000;
  for (let offset = bankSize; offset < romSize; offset += bankSize) {
    protectedCuts.add(offset);
  }
  for (const region of shards.regions) {
    const start = toFileOffset(region.addressSpace, region.start, mapper, romSize);
    const last = toFileOffset(region.addressSpace, region.end - 1, mapper, romSize);
    if (start !== undefined) {
      protectedCuts.add(start);
    }
    if (last !== undefined) {
      protectedCuts.add(last + 1);
    }
  }
  const grouped: PlannedSpan[] = [];
  for (let index = 0; index < spans.length;) {
    const first = spans[index];
    const record = first.structField?.record;
    let next = index;
    if (record && first.start === record.start) {
      while (
        next < spans.length &&
        spans[next].structField?.record === record &&
        (next === index || !protectedCuts.has(spans[next].start))
      ) {
        next++;
      }
    }
    if (record && next > index && spans[next - 1].end === record.end) {
      grouped.push({ start: record.start, end: record.end, role: "raw", structRecord: record });
      index = next;
    } else {
      grouped.push(first);
      index++;
    }
  }
  return grouped;
};

/**
 * List region ids whose file-space spans cover a planned export interval.
 * @param start Inclusive ROM offset of the export span.
 * @param end Exclusive ROM offset of the export span.
 * @param shards Project regions to test for overlap.
 * @param mapper Cartridge mapper for address translation.
 * @param romSize Headerless ROM size.
 */
const regionIdsFor = (
  start: number,
  end: number,
  shards: AnalysisProjectShards,
  mapper: SnesMapper,
  romSize: number,
): readonly string[] =>
  shards.regions
    .filter((region) => {
      const regionStart = toFileOffset(region.addressSpace, region.start, mapper, romSize);
      const regionLast = toFileOffset(region.addressSpace, region.end - 1, mapper, romSize);
      return (
        regionStart !== undefined &&
        regionLast !== undefined &&
        regionStart < end &&
        start < regionLast + 1
      );
    })
    .map((region) => region.id)
    .toSorted();

/** Resolve and validate target policy and immutable input files before the first output is emitted. */
const planSnes65816Source = (
  project: { readonly manifest: AnalysisProjectManifest; readonly shards: AnalysisProjectShards },
  rom: RomImage,
  directory: string,
  options: SnesSourceExportOptions,
) => {
  if (options.module && !options.module.id.trim()) {
    throw new Error("Module export requires a stable, nonempty module identity.");
  }
  const commentLineWidth = options.commentLineWidth ?? 100;
  if (!Number.isSafeInteger(commentLineWidth) || commentLineWidth < 20) {
    throw new Error("commentLineWidth must be an integer of at least 20 columns.");
  }
  if (options.wrapComments !== undefined && typeof options.wrapComments !== "boolean") {
    throw new Error("wrapComments must be a boolean.");
  }
  const formatComments = (source: string): string => {
    const cleaned = omitAssemblyResearchReferences(source);
    return options.wrapComments === false
      ? cleaned
      : wrapAssemblyComments(cleaned, commentLineWidth);
  };
  const structLineWidth = options.structLineWidth ?? 100;
  if (!Number.isSafeInteger(structLineWidth) || structLineWidth < 40) {
    throw new Error("structLineWidth must be an integer of at least 40 columns.");
  }
  const mapper = project.manifest.mapping.mapper;
  if (!isSnesMapper(mapper)) {
    throw new Error(`Unsupported SNES mapper '${mapper}'.`);
  }
  const context = createSnesAddressContext(mapper);
  const structure = structuredRomLayout(rom, mapper);
  // Pure rendering reads an explicit input snapshot. New-project initialization owns creation of
  // the empty RAM map; a renderer must not mutate a user's inputs merely by inspecting them.
  if (!fs.existsSync(path.join(directory, SNES_RAM_MAP_SOURCE))) {
    throw new Error("Pure source rendering requires an explicit ram-map.json input.");
  }
  const assetIncludes = loadAssetIncludeMap(directory, options.inlineAssembly);
  const ramMap = loadSnesRamMap(directory);
  const ramVariables = indexSnesRamMap(ramMap.variables);
  const structMap = activeStructMap(loadSnesStructMap(directory), assetIncludes);
  const structRomFields = planSnesStructRomFields(structMap, rom.length, (offset) =>
    snesRomAddressSpace.fromOutputOffset(offset, context),
  );
  const structIndex = new HalfOpenIntervalIndex(structRomFields);
  const nativeOwners = new HalfOpenIntervalIndex(
    assetIncludes?.entries.filter((entry) => entry.replaceBindings) ?? [],
  );
  const structFields = indexSnesStructFields(structMap);
  const indexedStructFields = indexSnesStructFields(structMap, true);
  const instructionUses = indexSnesStructInstructionUses(
    structMap?.instructionUses,
    rom,
    (address) => toFileOffset(SNES_CPU_ADDRESS_SPACE, address, mapper, rom.length),
  );
  const structNames = [
    ...(structMap?.structures.map(({ id }) => id) ?? []),
    ...(structMap?.bindings.map(({ name }) => name) ?? []),
    ...(structMap?.constants?.map(({ name }) => name) ?? []),
  ];
  const ramNames = new Set(ramMap.variables.map(({ name }) => name.toLowerCase()));
  for (const name of structNames) {
    if (ramNames.has(name.toLowerCase())) {
      throw new Error(`Struct-map name '${name}' conflicts with a RAM variable.`);
    }
  }
  // A bound ROM field owns its source bytes. A speculative function there must neither
  // reserve a name nor split a record. Explicit labels and code/data overlap checks still apply.
  const typedFunctionTargets = new Map<number, SnesStructRomField>();
  const labelShards = {
    ...project.shards,
    analysis: project.shards.analysis.filter((record) => {
      if (record.kind !== "function") {
        return true;
      }
      const offset = toFileOffset(record.addressSpace, record.address, mapper, rom.length);
      if (offset !== undefined) {
        const field = structIndex.at(offset).at(0);
        if (field) {
          typedFunctionTargets.set(offset, field);
          return false;
        }
        // A native replacement still owns the old data extent even after its struct disappears.
        if (nativeOwners.at(offset).length) {
          return false;
        }
      }
      return true;
    }),
  };
  const explicitLabelOffsets = new Map<string, number>();
  for (const label of labelShards.labels) {
    if (label.suppressed || !label.sourceName) {
      continue;
    }
    const offset = toFileOffset(label.addressSpace, label.address, mapper, rom.length);
    if (offset !== undefined) {
      explicitLabelOffsets.set(label.sourceName.toLowerCase(), offset);
    }
  }
  // A label at a binding's ROM start owns that binding's public name, so it need not reserve it twice.
  const otherBindingNames =
    structMap?.bindings
      .filter(({ name, fileOffset }) => explicitLabelOffsets.get(name.toLowerCase()) !== fileOffset)
      .map(({ name }) => name) ?? [];
  const names = snesSourceLabelNames(labelShards, mapper, rom.length, [
    ...ramMap.variables.map(({ name }) => name),
    ...(structMap?.structures.map(({ id }) => id) ?? []),
    ...otherBindingNames,
    ...(structMap?.constants?.map(({ name }) => name) ?? []),
  ]);
  const initialMetadata = metadataLines(labelShards, mapper, rom.length, names);
  // Build one immutable index for both instruction rejection and raw/padding span roles. Keeping a
  // single instance is essential: these consumers collectively issue a query for most CFG nodes
  // and planned spans in a production ROM.
  const annotations = new HalfOpenIntervalIndex(
    project.shards.annotations.filter(
      ({ addressSpace }) => addressSpace === SNES_FILE_ADDRESS_SPACE,
    ),
  );
  const typedData = indexSnesTypedData(project.shards.annotations, project.shards.evidence);
  const instructions = planInstructions(
    rom,
    mapper,
    project.shards,
    initialMetadata,
    annotations,
    ramVariables,
    structure,
    undefined,
    structFields,
    indexedStructFields,
    options.instructionGroups,
    instructionUses,
  );
  const metadata = reconcileInferredFunctionMarkers(initialMetadata, instructions);
  // Rejected, overlapping and undecoded sites cannot silently acquire authoritative-looking uses.
  // Do this after instruction conflict resolution and before any generated file is written.
  for (const [offset, use] of instructionUses ?? []) {
    if (!instructions.has(offset)) {
      throw new Error(
        `Struct instruction use at ${hex(use.address)} requires an accepted instruction.`,
      );
    }
  }
  const fieldPlan = planSpans(
    rom,
    mapper,
    project.shards,
    instructions,
    metadata,
    annotations,
    structure,
    structRomFields,
    structIndex,
    typedData,
  );
  const bankSize =
    mapper === "hirom" || mapper === "exhirom" || mapper === "norom" ? 0x10000 : 0x8000;
  const planned = applyAssetIncludes(
    groupStructRecords(fieldPlan, metadata, project.shards, mapper, rom.length),
    assetIncludes,
    metadata,
    bankSize,
  );
  const requirements = assetIncludes?.requirements ?? [];
  const typedNames = new Set(
    requirements.flatMap((rule) => rule.typedBindings?.map((row) => row.binding) ?? []),
  );
  const typedSpans: SnesTypedBindingSpan[] = [];
  if (typedNames.size) {
    // Both grouped rows and field fragments must retain their native owner after include substitution.
    for (const span of planned) {
      const record = span.structRecord ?? span.structField?.record;
      if (record && typedNames.has(record.binding.name)) {
        typedSpans.push({ binding: record.binding.name, start: span.start, end: span.end });
      }
    }
  }
  verifySnesAssetRequirements(requirements, assetIncludes?.entries ?? [], structMap, typedSpans);
  // Instruction planning can suppress inferred operand-interior markers. Only labels emitted at
  // final span starts and verified asset aliases may enter the lookup.
  const emittedLabels = new Map<number, string>();
  for (const span of planned) {
    if (span.structured) {
      continue;
    }
    const name = metadata
      .get(span.start)
      ?.find(
        (line) => line.name && line.identity?.addressSpace !== SPC700_ARAM_ADDRESS_SPACE,
      )?.name;
    if (name) {
      emittedLabels.set(span.start, name);
    }
    for (const [symbol, offset] of span.assetSymbols ?? []) {
      const target = span.start + offset;
      if (!emittedLabels.has(target)) {
        emittedLabels.set(target, symbol);
      }
    }
  }
  // Global and temporary CLI installs have no schema beside the exported project.
  const defaultConfiguration = canonicalJson({
    plugins: [
      {
        module: "snes",
        options: { checksumEnabled: false, checksumMode: "asar" },
      },
    ],
    target: "snes.sfc",
    architecture: "snes.65816",
    entryPoints: ["main.asm"],
    includePaths: ["./"],
    buildOutput: "build/rebuilt-content.sfc",
  });
  const configurationPath = path.join(directory, "uttori-asm.config.json");
  // An existing source project may register asset formats and custom compressors.
  // Rewriting its build configuration would leave regenerated includes unassemblable.
  const configuration = fs.existsSync(configurationPath)
    ? fs.readFileSync(configurationPath)
    : Buffer.from(defaultConfiguration);
  const structInlineWidth = resolveStructInlineWidth(
    JSON.parse(configuration.toString("utf8")),
    options.structInlineWidth,
  );
  return {
    mapper,
    context,
    structure,
    assetIncludes,
    ramMap,
    structMap,
    typedData,
    instructions,
    metadata,
    bankSize,
    planned,
    emittedLabels,
    typedFunctionTargets,
    formatComments,
    structLineWidth,
    structInlineWidth,
    configuration,
  };
};

/** Validated target decisions and owned input snapshots, completed before the output sink is called. */
type SnesSourceRenderPlan = ReturnType<typeof planSnes65816Source>;

/** Shared export inventory plus original placements that the pure SNES build must reproduce. */
interface SnesSourceExportManifest extends SourceExportManifest {
  /** Named addresses that an include emits in place of standalone labels. */
  readonly assetSymbolPlacements?: readonly SnesAssetSymbolPlacement[];
}

/** Emit a completed plan without rereading authoring inputs or choosing instruction boundaries. */
const emitSnes65816Source = (
  project: { readonly manifest: AnalysisProjectManifest; readonly shards: AnalysisProjectShards },
  rom: RomImage,
  directory: string,
  options: SnesSourceExportOptions,
  plan: SnesSourceRenderPlan,
): SnesSourceExportManifest => {
  const {
    mapper,
    context,
    structure,
    assetIncludes,
    ramMap,
    structMap,
    typedData,
    instructions,
    metadata,
    bankSize,
    planned,
    emittedLabels,
    typedFunctionTargets,
    formatComments,
    structLineWidth,
    structInlineWidth,
    configuration,
  } = plan;
  const emitFile = (
    _root: string,
    relative: string,
    bytes: string | Uint8Array,
    kind: SourceExportFile["kind"],
    files: SourceExportFile[],
  ): void => {
    const value = typeof bytes === "string" ? Buffer.from(bytes) : bytes;
    options.emitFile({ path: relative, bytes: value });
    files.push({ path: relative, kind, size: value.length, sha256: sourceExportSha256(value) });
  };
  const files: SourceExportFile[] = [];
  {
    // Fixed original-ROM blocks keep binary identity independent of new code/data boundaries.
    // Raw includes consume slices; build validation rejects edits to bytes no longer consumed.
    const blockSize = 0x1000;
    for (let start = 0; start < rom.length; start += blockSize) {
      emitFile(
        directory,
        `assets/raw/${start.toString(16).padStart(6, "0")}.bin`,
        rom.read(start, Math.min(blockSize, rom.length - start))!,
        "asset",
        files,
      );
    }
    emitFile(
      directory,
      "source-raw.json",
      canonicalJson({
        format: "uttori-source-raw",
        version: 1,
        romSha256: rom.identity.contentSha256,
        blockSize,
      }),
      "configuration",
      files,
    );
    emitFile(
      directory,
      "source-code.json",
      canonicalJson({
        format: "uttori-source-code",
        version: 1,
        romSha256: rom.identity.contentSha256,
        ranges: planned
          .filter((span) => span.role === "code")
          .map((span) => ({ start: span.start, end: span.end })),
      }),
      "configuration",
      files,
    );
    // Stable symbol identity is deliberately smaller than a source ownership map. Editor renames
    // need the original research key, not line ranges that become stale after ordinary text edits.
    const symbols = planned.flatMap((span) => {
      if (span.structured) {
        return [];
      }
      const lines = [...(metadata.get(span.start) ?? [])];
      // Interior labels move into the asset call. Editor renames still need their original research IDs.
      for (const [name, offset] of span.assetSymbols ?? []) {
        if (offset > 0) {
          const interior = metadata.get(span.start + offset) ?? [];
          lines.push(...interior.filter((line) => line.name === name));
        }
      }
      return lines
        .filter((line) => line.name && line.identity)
        .map((line) => ({
          id: line.inferredFunction
            ? `symbol:${line.identity!.addressSpace}:${line.identity!.address.toString(16)}`
            : line.identity!.id,
          name: line.name!,
          addressSpace: line.identity!.addressSpace,
          address: line.identity!.address,
          evidence: line.identity!.evidence,
        }));
    });
    emitFile(
      directory,
      "source-symbols.json",
      canonicalJson({
        format: "uttori-source-symbols",
        version: 1,
        romSha256: rom.identity.contentSha256,
        symbols,
      }),
      "configuration",
      files,
    );
  }
  const spans: SourceExportSpan[] = [];
  const banks = new Map<number, PlannedSpan[]>();
  for (const span of planned) {
    const bank = Math.floor(span.start / bankSize);
    const entries = banks.get(bank) ?? [];
    entries.push(span);
    banks.set(bank, entries);
  }

  const bankSources: string[] = [];
  const moduleRegions: LinkMemoryRegion[] = [];
  const modulePlacements: LinkSectionPlacement[] = [];
  if (options.module && rom.identity.headerSize === 512) {
    moduleRegions.push({
      name: "copier-header",
      start: 0,
      size: 512,
      outputOffset: 0,
      initialBytes: [...rom.copierHeaderBytes()],
      addressSpace: "rom.container",
    });
  }
  for (const [bank, bankSpans] of [...banks].toSorted(([left], [right]) => left - right)) {
    const bankPath = `banks/bank-${bank.toString(16).padStart(3, "0")}.asm`;
    bankSources.push(bankPath);
    const lines = [`; Generated bank ${bank.toString(16).toUpperCase().padStart(3, "0")}.`];
    if (options.module) {
      const name = `rom_bank_${bank.toString(16).padStart(3, "0")}`;
      const start = bankSpans[0].start;
      const size = bankSpans.at(-1)!.end - start;
      lines.push(`section "${name}", code`);
      moduleRegions.push({
        name,
        start: snesRomAddressSpace.fromOutputOffset(start, context),
        size,
        outputOffset: start + rom.identity.headerSize,
        addressSpace: SNES_CPU_ADDRESS_SPACE,
      });
      modulePlacements.push({ section: name, load: name, run: name });
    }
    let architecture = "65816";
    let nextSpcAddress: number | undefined;
    let execution: PlannedInstruction["execution"];
    let nextAddress: number | undefined;
    let table: { name: string; nextIndex: number } | undefined;
    for (const [spanIndex, span] of bankSpans.entries()) {
      const address = snesRomAddressSpace.fromOutputOffset(span.start, context);
      if (address < 0) {
        throw new Error(`Mapper '${mapper}' cannot represent ROM offset ${hex(span.start)}.`);
      }
      // The include emits matching labels, including aliases at its first byte.
      const spanMetadata = span.assetStartMetadata ?? metadata.get(span.start);
      const metadataIndent = span.structRecord ? "" : "  ";
      const logical = (spanMetadata ?? []).filter(
        (line) => line.identity?.addressSpace === SPC700_ARAM_ADDRESS_SPACE,
      );
      const cartridge = logical.length
        ? (spanMetadata ?? []).filter(
            (line) => line.identity?.addressSpace !== SPC700_ARAM_ADDRESS_SPACE,
          )
        : spanMetadata;
      const named = span.structured
        ? []
        : renderedMetadata(cartridge, Boolean(span.instruction), metadataIndent);
      let closedTable = false;
      if (
        table &&
        (span.structRecord?.binding.name !== table.name ||
          span.structRecord.index !== table.nextIndex ||
          named.length > 0 ||
          nextAddress !== address)
      ) {
        lines.push("endDataStructs");
        table = undefined;
        closedTable = true;
      }
      if (span.instruction?.execution !== execution) {
        if (execution) {
          lines.push("; End " + execution + " coverage");
        }
        execution = span.instruction?.execution;
        if (execution) {
          lines.push("; Executed by " + execution);
        }
      }
      const spcAddress = span.instruction?.spcAddress;
      // Keep cartridge labels and origins outside the temporary ARAM execution base.
      if (
        nextSpcAddress !== undefined &&
        (spcAddress !== nextSpcAddress || nextAddress !== address || named.length > 0)
      ) {
        lines.push("base off");
        nextSpcAddress = undefined;
      }
      let desired = "65816";
      if (spcAddress !== undefined) {
        desired = "spc700";
      } else if (span.instruction?.cartridgeArchitecture) {
        desired = span.instruction.cartridgeArchitecture;
      }
      if (architecture !== desired) {
        lines.push("arch " + desired);
        architecture = desired;
      }
      if (nextAddress !== address) {
        if (!options.module) {
          lines.push("", `org ${hex(address)}`);
        } else if (nextAddress !== undefined) {
          throw new Error(
            "Relocatable source spans must explicitly retain every intervening byte.",
          );
        }
      }
      // Separate declarations from adjacent code/data, but keep labels and comments attached
      // to their own data and keep consecutive rows inside the same table together.
      if (
        (named.length ||
          closedTable ||
          (!table && (span.structRecord || bankSpans[spanIndex - 1]?.structRecord))) &&
        lines.at(-1) !== ""
      ) {
        lines.push("");
      }
      if (named.length) {
        // Multiple imports can attach an input-sized set of labels/comments to the same offset.
        for (const line of named) {
          lines.push(line);
        }
      }
      if (spcAddress !== undefined) {
        if (nextSpcAddress === undefined) {
          lines.push("base " + hex(spcAddress, 4));
        }
        nextSpcAddress = spcAddress + span.end - span.start;
      }
      for (const line of logical) {
        if (spcAddress !== line.identity?.address) {
          throw new Error(
            `Mapped SPC700 label '${line.name}' does not own its decoded ARAM instruction.`,
          );
        }
        lines.push(...renderedMetadata([line], true, metadataIndent));
      }
      if (span.instruction) {
        // Explicit operand-size suffixes fix the encoding. Emitting ambient M/X directives here
        // would make identical instructions churn whenever the preferred captured state changes.
        for (const comment of span.instruction.instructionComments ?? []) {
          // These comments belong to the instruction body; column zero would end label folding.
          lines.push(`  ; ${comment}`);
        }
        const inline = (metadata.get(span.start) ?? []).flatMap((line) =>
          line.instructionComment ? [line.instructionComment] : [],
        );
        let source = span.instruction.source;
        const flow = span.instruction.flow;
        if (flow) {
          const targetOffset = toFileOffset(
            SNES_CPU_ADDRESS_SPACE,
            flow.address,
            mapper,
            rom.length,
          );
          if (targetOffset !== undefined) {
            const field = typedFunctionTargets.get(targetOffset);
            let name = emittedLabels.get(targetOffset);
            // A real transfer can still encode a data address. Keep it symbolic using the owning
            // field and byte displacement instead of declaring a function inside the record.
            if (!name && field) {
              const displacement = targetOffset - field.start;
              name = displacement
                ? `(${field.expression} + ${hex(displacement, 1)})`
                : field.expression;
            }
            if (name) {
              const labelAddress = snesRomAddressSpace.fromOutputOffset(targetOffset, context);
              source = renderFlowLabel(source, flow, name, labelAddress);
            }
          }
        }
        lines.push(`  ${source}${inline.length ? ` ; ${inline.join(" | ")}` : ""}`);
        spans.push({
          id: `code:${span.start.toString(16).padStart(6, "0")}`,
          source: "analysis",
          addressSpace: SNES_FILE_ADDRESS_SPACE,
          start: span.start,
          end: span.end,
          role: "code",
          file: bankPath,
          nodeIds: span.instruction.nodeIds,
          regionIds: regionIdsFor(span.start, span.end, project.shards, mapper, rom.length),
        });
      } else if (span.assetInclude) {
        for (const comment of span.assetEntryComments ?? []) {
          lines.push(`  ; ${comment}`);
        }
        for (const annotation of span.assetInteriorComments ?? []) {
          const rendered = formatComments(renderedMetadata(annotation.lines).join("\n"));
          // Evidence-only comments can disappear during rendering. A location heading needs prose.
          if (rendered.split("\n").some((line) => /;\s*\S/.test(line))) {
            lines.push(`  ; At asset offset ${hex(annotation.offset - span.start)}:`, rendered);
          }
        }
        if (span.nativeAssembly) {
          const anchor = `NativeSourceStart${span.start.toString(16).toUpperCase().padStart(6, "0")}`;
          // Relative assertions also work for relocatable output. They guard both extent and label order.
          lines.push(
            `${anchor}:`,
            span.inlineAssembly?.trimEnd() ?? `  ${span.assetInclude}`,
            `  assert pc() - ${anchor} == ${hex(span.end - span.start)}`,
          );
          for (const [name, offset] of span.assetSymbols ?? []) {
            lines.push(`  assert ${name} - ${anchor} == ${hex(offset)}`);
          }
        } else {
          lines.push(`  ${span.assetInclude}`);
        }
        spans.push({
          id: `asset:${span.start.toString(16).padStart(6, "0")}`,
          source: "asset-includes.json",
          addressSpace: SNES_FILE_ADDRESS_SPACE,
          start: span.start,
          end: span.end,
          role: "raw",
          file: bankPath,
          regionIds: regionIdsFor(span.start, span.end, project.shards, mapper, rom.length),
        });
      } else if (span.structured) {
        const headings: string[] = [];
        if (span.start === structure?.start && structure.start < structure.headerOffset) {
          headings.push("; SNES expanded cartridge header ($FFB0-$FFBF).");
        }
        if (span.start === structure?.headerOffset) {
          headings.push("; SNES internal cartridge header ($FFC0-$FFDF).");
        }
        if (span.start === (structure?.headerOffset ?? -0x20) + 0x20) {
          headings.push("; SNES 65C816 interrupt vector table ($FFE0-$FFFF).");
        }
        lines.push("", ...headings, ...span.structured.lines);
        spans.push({
          id: `${span.role}:${span.start.toString(16).padStart(6, "0")}`,
          source: "rom",
          addressSpace: SNES_FILE_ADDRESS_SPACE,
          start: span.start,
          end: span.end,
          role: span.role,
          file: bankPath,
          regionIds: regionIdsFor(span.start, span.end, project.shards, mapper, rom.length),
        });
      } else if (span.structRecord) {
        const record = span.structRecord;
        const next = bankSpans[spanIndex + 1]?.structRecord;
        // Stop/restart tables around record labels so their addresses and source
        // lines remain independently navigable. Single records use dataStruct.
        if (
          !table &&
          next?.binding === record.binding &&
          next.start === record.end &&
          next.index === record.index + 1 &&
          !metadata.has(next.start)
        ) {
          table = { name: record.binding.name, nextIndex: record.index };
          // Bindings already name this data. Legacy guide labels never make it a code body.
          lines.push(`dataStructs ${record.binding.name}`);
        }
        const fields = renderSnesStructInitializerFields(
          record,
          rom.read(record.start, record.end - record.start)!,
        );
        // Row comments belong to the binding index, so they neither split arrays nor create labels.
        const entryComment = record.binding.entryComments?.[record.index];
        if (table) {
          lines.push(
            ...(entryComment ? [`  ; ${entryComment}`] : []),
            ...formatStructDeclaration(
              `  [${record.index}] = `,
              fields,
              structLineWidth,
              structInlineWidth,
            ),
          );
          table.nextIndex = record.index + 1;
        } else {
          const reference =
            record.binding.count === 1 && record.index === 0
              ? record.binding.name
              : `${record.binding.name}[${record.index}]`;
          lines.push(
            ...(entryComment ? [`; ${entryComment}`] : []),
            ...formatStructDeclaration(
              `dataStruct ${reference}, `,
              fields,
              structLineWidth,
              structInlineWidth,
            ),
          );
        }
        spans.push({
          id: `struct:${span.start.toString(16).padStart(6, "0")}`,
          source: SNES_STRUCT_MAP_SOURCE,
          addressSpace: SNES_FILE_ADDRESS_SPACE,
          start: span.start,
          end: span.end,
          role: "raw",
          file: bankPath,
          regionIds: regionIdsFor(span.start, span.end, project.shards, mapper, rom.length),
        });
      } else if (span.structField) {
        // Interior native metadata can force a record back to field directives. Keep its entry
        // identity once at the record start, even when that first field is itself fragmented.
        const record = span.structField.record;
        const entryComment = record?.binding.entryComments?.[record.index];
        if (record?.start === span.start && entryComment) {
          lines.push(`  ; ${entryComment}`);
        }
        // Each field always renders two lines: a placement assertion and one data directive.
        lines.push(
          ...renderSnesStructData(
            span.structField,
            span.start,
            rom.read(span.start, span.end - span.start)!,
          ),
        );
        spans.push({
          id: `struct:${span.start.toString(16).padStart(6, "0")}`,
          source: SNES_STRUCT_MAP_SOURCE,
          addressSpace: SNES_FILE_ADDRESS_SPACE,
          start: span.start,
          end: span.end,
          role: "raw",
          file: bankPath,
          regionIds: regionIdsFor(span.start, span.end, project.shards, mapper, rom.length),
        });
      } else {
        const typed = snesTypedDataAt(typedData, span.start, span.end);
        if (typed) {
          lines.push(
            ...renderSnesTypedData(rom.read(span.start, span.end - span.start)!, span.start, typed),
          );
          spans.push({
            id: `data:${span.start.toString(16).padStart(6, "0")}`,
            source: "analysis",
            addressSpace: SNES_FILE_ADDRESS_SPACE,
            start: span.start,
            end: span.end,
            role: "raw",
            file: bankPath,
            regionIds: regionIdsFor(span.start, span.end, project.shards, mapper, rom.length),
          });
        } else {
          const blockSize = 0x1000;
          const assetPath = `assets/raw/${(Math.floor(span.start / blockSize) * blockSize).toString(16).padStart(6, "0")}.bin`;
          for (let offset = span.start; offset < span.end;) {
            const block = Math.floor(offset / blockSize) * blockSize;
            const end = Math.min(span.end, block + blockSize);
            const name = `assets/raw/${block.toString(16).padStart(6, "0")}.bin`;
            lines.push(`  incbin "../${name}":${hex(offset - block, 4)}..${hex(end - block, 4)}`);
            offset = end;
          }
          spans.push({
            id: `${span.role}:${span.start.toString(16).padStart(6, "0")}`,
            source: "rom",
            addressSpace: SNES_FILE_ADDRESS_SPACE,
            start: span.start,
            end: span.end,
            role: span.role,
            file: assetPath,
            regionIds: regionIdsFor(span.start, span.end, project.shards, mapper, rom.length),
          });
        }
      }
      nextAddress = address + span.end - span.start;
    }
    if (table) {
      lines.push("endDataStructs");
    }
    if (execution) {
      lines.push("; End " + execution + " coverage");
    }
    if (nextSpcAddress !== undefined) {
      lines.push("base off");
    }
    if (architecture !== "65816") {
      lines.push("arch 65816");
    }
    emitFile(directory, bankPath, formatComments(`${lines.join("\n")}\n`), "source", files);
  }

  if (rom.identity.headerSize === 512) {
    const copier = "assets/copier-header.bin";
    emitFile(directory, copier, rom.copierHeaderBytes(), "asset", files);
    spans.push({
      id: "copier-header:000000",
      source: "rom",
      addressSpace: "rom.file-with-header",
      start: 0,
      end: 512,
      role: "copier-header",
      file: copier,
    });
  }

  const main = [
    "; Deterministic native source generated by Uttori ASM.",
    "; Edit and commit source normally. Regenerate through the project's Git history.",
    mapperDirective(mapper),
    "arch 65816",
    ".smart off",
    "",
    `incsrc "${SNES_HARDWARE_DEFINES_SOURCE}"`,
    `incsrc "${SNES_RAM_DEFINES_SOURCE}"`,
    ...(structMap ? [`incsrc "${SNES_STRUCT_DEFINES_SOURCE}"`] : []),
    ...(assetIncludes?.sourceDefinitions.map((file) => `incsrc "${file}"`) ?? []),
    "",
    ...bankSources.map((source) => `incsrc "${source}"`),
    "",
  ].join("\n");
  const hardwareSource = formatComments(renderSnesHardwareDefines());
  emitFile(directory, SNES_HARDWARE_DEFINES_SOURCE, hardwareSource, "source", files);
  emitFile(directory, SNES_RAM_MAP_SCHEMA_SOURCE, renderSnesRamMapSchema(), "configuration", files);
  emitFile(
    directory,
    SNES_RAM_DEFINES_SOURCE,
    formatComments(renderSnesRamDefines(ramMap.variables, ramMap.file)),
    "source",
    files,
  );
  emitFile(directory, "main.asm", formatComments(main), "source", files);
  if (structMap) {
    emitFile(
      directory,
      SNES_STRUCT_DEFINES_SOURCE,
      formatComments(renderSnesStructDefines(structMap)),
      "source",
      files,
    );
  }
  const annotationIssues = [...project.shards.labels, ...project.shards.comments]
    .flatMap((record) => {
      const offset = toFileOffset(record.addressSpace, record.address, mapper, rom.length);
      let reason: string | undefined;
      if (offset === undefined) {
        reason =
          "Address does not map to this ROM export. Annotation retained in the analysis project.";
      } else if (structure && structure.start <= offset && offset < structure.end) {
        reason =
          "Annotation is inside a structured header/vector field. Annotation retained in the analysis project.";
      } else if (
        "placement" in record &&
        record.placement === "inline-instruction" &&
        !instructions.has(offset)
      ) {
        reason =
          "No exportable instruction starts here. Rendered as a standalone comment. Inline placement remains saved.";
      }
      return reason
        ? [{ id: record.id, addressSpace: record.addressSpace, address: record.address, reason }]
        : [];
    })
    .toSorted((left, right) => left.id.localeCompare(right.id));
  emitFile(
    directory,
    "annotation-report.json",
    canonicalJson({ issues: annotationIssues }),
    "configuration",
    files,
  );
  const linkRecipe: AssemblyLinkRecipe = {
    target: project.manifest.target,
    targetOptions: { mapper, headerSize: rom.identity.headerSize },
    regions: moduleRegions,
    placements: modulePlacements,
    checksumPolicy: "preserve",
  };
  if (options.module) {
    emitFile(directory, "link-recipe.json", canonicalJson(linkRecipe), "configuration", files);
  }
  const assetSymbolPlacements = planned.flatMap(({ start, end, assetSymbols, nativeAssembly }) =>
    assetSymbols && !nativeAssembly
      ? [{ start, end, symbols: Object.fromEntries(assetSymbols) }]
      : [],
  );
  const manifest: SnesSourceExportManifest = {
    ...(assetSymbolPlacements.length ? { assetSymbolPlacements } : {}),
    ...(options.module
      ? { relocatable: { moduleId: options.module.id, entrySource: "main.asm", linkRecipe } }
      : {}),
    format: SOURCE_EXPORT_FORMAT,
    schemaVersion: SOURCE_EXPORT_SCHEMA_VERSION,
    target: project.manifest.target,
    architecture: "snes.65816",
    mapper,
    sourceProjectSha256: options.sourceProjectSha256,
    rom: rom.identity,
    entrySource: "main.asm",
    buildConfiguration: "uttori-asm.config.json",
    contentOutput: "build/rebuilt-content.sfc",
    finalOutput: "build/rebuilt.sfc",
    checksumPolicy: "preserve",
    inputs: [
      {
        path: "uttori-asm.config.json",
        kind: "configuration",
        size: configuration.length,
        sha256: sourceExportSha256(configuration),
      },
      ...(assetIncludes
        ? [
            {
              path: "asset-includes.json",
              kind: "metadata" as const,
              size: assetIncludes.sourceBytes.length,
              records: assetIncludes.entries.length,
              sha256: sourceExportSha256(assetIncludes.sourceBytes),
            },
          ]
        : []),
      ...(structMap
        ? [
            {
              path: SNES_STRUCT_MAP_SOURCE,
              kind: "metadata" as const,
              size: structMap.sourceBytes.length,
              records:
                structMap.structures.length +
                structMap.bindings.length +
                (structMap.instructionUses?.length ?? 0),
              sha256: sourceExportSha256(structMap.sourceBytes),
            },
          ]
        : []),
      {
        path: SNES_RAM_MAP_SOURCE,
        kind: "metadata",
        size: ramMap.sourceBytes.length,
        records: ramMap.variables.length,
        sha256: sourceExportSha256(ramMap.sourceBytes),
      },
    ],
    files: files.toSorted((left, right) => left.path.localeCompare(right.path)),
    spans: spans.toSorted(
      (left, right) => left.start - right.start || left.id.localeCompare(right.id),
    ),
  };
  return manifest;
};

/**
 * Renders a deterministic 65816 source tree that can be reassembled with this plugin.
 * Confident CFG nodes become width-qualified instructions. Unknown bytes remain
 * `incbin` assets. The internal/expanded SNES headers, vector words, and explicitly
 * bound ROM struct fields become native data source. An optional 512-byte copier
 * header remains an asset. Optional struct bindings also name RAM/ROM operands.
 * Checksums are preserved, not recomputed.
 * @param project Loaded analysis project.
 * @param rom Immutable ROM used for asset bytes and copier-header extraction.
 * @param directory Immutable input snapshot containing research recipes and build configuration.
 * @param options Provenance hash and required output sink. The renderer never publishes files.
 * @returns Rendered file inventory, spans, and rebuild configuration.
 */
export const exportSnes65816Source = (
  project: { readonly manifest: AnalysisProjectManifest; readonly shards: AnalysisProjectShards },
  rom: RomImage,
  directory: string,
  options: SnesSourceExportOptions,
): SnesSourceExportManifest =>
  emitSnes65816Source(
    project,
    rom,
    directory,
    options,
    planSnes65816Source(project, rom, directory, options),
  );
