import {
  DEFAULT_STATIC_ANALYSIS_MAX_CALL_DEPTH,
  DEFAULT_STATIC_ANALYSIS_MAX_WORK_ITEMS,
} from "#disassembler/defaults";
import type { AnalysisStoragePolicy } from "#disassembler/storage";
import { SNES_MAPPERS, isSnesMapper, type SnesMapper } from "#plugin-snes/config";

import { assetUsage, runAssetCli } from "./asset-interchange/cli.js";
import { assemblyBuildUsage, runAssemblyBuildCli } from "./build.js";
import { runSourceCli, sourceUsage } from "./source.js";

/** Explicit subcommands. An invocation without one defaults to assemble. */
export type CliCommand =
  | "analyze"
  | "assemble"
  | "disassemble"
  | "evidence-import"
  | "evidence-report"
  | "project-compact"
  | "project-storage"
  | "project-validate";

/** Parsed values only: no filesystem access, configuration loading, or path resolution has occurred. */
export interface CliArguments {
  /** Subcommand selected from the first positional token. */
  readonly command: CliCommand;
  /** First positional path: source file, project directory, or capture, depending on command. */
  readonly input?: string;
  /** Optional second positional argument. Its default and meaning depend on command/target. */
  readonly output?: string;
  /** Path to the JSON config; relative paths resolve from the current working directory. */
  readonly configFile?: string;
  /** Plugin modules from `--plugin`. An empty list lets the command's default plugins load. */
  readonly plugins: readonly string[];
  /** Target contribution ID or alias. Undefined uses the config or the SNES default. */
  readonly target?: string;
  /** Architecture ID or alias within the target. Undefined uses the target default. */
  readonly architecture?: string;
  /** Path to initial patch bytes. Source may extend them and target finalization still applies. */
  readonly baseImage?: string;
  /** Enabled by either --debug or --debug-map. Source metadata is otherwise not collected. */
  readonly debug: boolean;
  /** Optional debug-map output path. Written only when debug collection is enabled. */
  readonly debugMap?: string;
  /** Include directories from `--include-path`, replacing any configured list. */
  readonly includePaths: readonly string[];
  /** Values are JSON-decoded when possible. Repeated plugin/key assignments keep the last value. */
  readonly pluginOptions: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** SNES mapper for `source init`. Undefined lets the initializer detect it from the ROM. */
  readonly mapper?: SnesMapper;
  /** Copier-header bytes. Undefined requests automatic detection during creation. */
  readonly headerSize?: 0 | 512;
  /** Optional DiztinGUIsh research file imported during `source init`. */
  readonly dizraw?: string;
  /** Original ROM path for capture or source commands that bind one. */
  readonly rom?: string;
  /** Instruction-trace capture path for evidence-import. */
  readonly instructionTrace?: string;
  /** Positive integer MiB limit. Undefined delegates to the shared 32 GiB import default. */
  readonly traceMaxMiB?: number;
  /** Trace index density. `full` retains every sample; `analysis` keeps the compact form. */
  readonly traceIndex?: "full" | "analysis";
  /** Optional storage-policy overrides for project-compact. Unset fields keep the stored policy. */
  readonly storagePolicy?: Partial<AnalysisStoragePolicy>;
  /** Explicitly consolidate SNES register snapshots before physical compaction. */
  readonly analysisOnly?: boolean;
  /** Repeatable 24-bit SNES CPU bus addresses, not ROM file offsets. */
  readonly entryPoints: readonly number[];
  /** Positive work-item limit. Undefined delegates to {@link DEFAULT_STATIC_ANALYSIS_MAX_WORK_ITEMS}. */
  readonly maxWorkItems?: number;
  /** Nonnegative call-context depth. Undefined delegates to {@link DEFAULT_STATIC_ANALYSIS_MAX_CALL_DEPTH}. */
  readonly maxCallDepth?: number;
  /** When true, progress is written to stderr. */
  readonly verbose: boolean;
  /** When true, print usage and exit without running a command. */
  readonly help: boolean;
}

/** True when the token names a supported CLI command. */
function isCliCommand(value: string): value is CliCommand {
  return Object.hasOwn(commandOptions, value);
}

/**
 * Flags accepted by each subcommand. Unknown flags fail parse instead of being ignored.
 * `--help` is allowed on every command through `knownOptions`.
 */
const commandOptions: Readonly<Record<CliCommand, readonly string[]>> = {
  assemble: [
    "--config",
    "--plugin",
    "--target",
    "--architecture",
    "--base-image",
    "--debug",
    "--debug-map",
    "--include-path",
    "--plugin-option",
    "--verbose",
  ],
  disassemble: ["--mapper", "--header-size", "--dizraw"],
  analyze: ["--rom", "--entry", "--max-work-items", "--max-call-depth"],
  "project-validate": ["--rom"],
  "project-compact": ["--analysis-only"],
  "project-storage": ["--cache-max-mib", "--storage-max-mib"],
  "evidence-import": [
    "--rom",
    "--instruction-trace",
    "--trace-max-mib",
    "--trace-index",
    "--cache-max-mib",
    "--storage-max-mib",
  ],
  "evidence-report": [],
};
/** Union of every command flag plus `--help`. Unknown tokens fail parse. */
const knownOptions = new Set(["--help", ...Object.values(commandOptions).flat()]);
/** Flags that take no value. Presence sets the corresponding boolean true. */
const booleanOptions = new Set(["--help", "--verbose", "--debug", "--analysis-only"]);
/** Commands that accept an optional output path as the second positional. */
const commandsWithOutput = new Set<CliCommand>(["assemble", "disassemble", "evidence-report"]);

/** Installed executable's help text. All flags are long options. -- ends option parsing. */
export const usage = `Usage: uttori-asm <input.asm> [output] [assemble-options]
  uttori-asm assemble <input.asm> [output] [assemble-options]
  uttori-asm disassemble <rom> [project-directory] [creation-options]
  uttori-asm analyze <project-directory> --rom <rom> [analysis-options]
  uttori-asm evidence-import <project-directory> --rom <rom> [evidence-options]
  uttori-asm evidence-report <project-directory> [report.json]
  uttori-asm project-validate <project-directory> [--rom <rom>]
  uttori-asm project-compact <project-directory> [--analysis-only]
  uttori-asm project-storage <project-directory> [storage-options]

Creation options (disassemble):
  --mapper <${SNES_MAPPERS.join("|")}>
  --header-size <0|512>
  --dizraw <path>              Import uncompressed DiztinGUIsh XML
  Defaults: <rom stem>.analysis. Copier header and mapper detected unless overridden.

ROM identity (analyze, evidence-import):
  --rom <path>                Required original ROM. Optional with project-validate

Evidence options (evidence-import):
  --instruction-trace <path>   Import a native explicit instruction recording
  --trace-max-mib <count>      Native trace import size limit in MiB (default 32768)
  --trace-index <mode>         analysis (default) or full (retains all registers)

Analysis options (analyze):
  --entry <address>            Repeatable 24-bit CPU address ($hex/0xhex/decimal, quote $hex in shells)
  --max-work-items <count>     Positive work limit (default ${DEFAULT_STATIC_ANALYSIS_MAX_WORK_ITEMS})
  --max-call-depth <count>     Nonnegative call-context depth (default ${DEFAULT_STATIC_ANALYSIS_MAX_CALL_DEPTH})

Storage options (project-storage, budget options also accepted by evidence-import):
  --cache-max-mib <count>      Disposable projection budget (default 256)
  --storage-max-mib <count>    Project database publication ceiling (0 disables)
  --analysis-only             project-compact: keep counted SNES decoder variants and memory evidence

Assemble options:
  --config <uttori-asm.config.json>
  --plugin <module>            Repeatable. Appended after configured plugins
  --target <target-id>
  --architecture <architecture-id>
  --base-image <path>          Patch a copy, preserving unwritten bytes
  --debug                      Collect metadata and write <output>.debug.json.gz
  --debug-map <path>           Write gzip for .gz paths or JSON for other explicit paths
  --include-path <path>        Repeatable
  --plugin-option <plugin:key=value>
  --verbose
  --help                      Print usage (available for every command)

Use --flag=value or --flag value for valued options. Boolean flags take no value.
Use -- before positional paths beginning with --. Quote paths containing spaces.
Exit status: 0 success/help (including explicitly incomplete analysis), 1 failure.
Terminal signals retain Node's default termination behavior. No graceful cancellation is installed.`;

/**
 * Parse arguments without reading files or loading plugins. Unknown/inapplicable flags, boolean
 * values, invalid numeric limits, and excess positionals throw Error. Required input/ROM presence
 * is checked by runCli so a bare --help remains valid. -- treats all following strings as paths.
 * @param argv Tokens excluding the Node executable and script name. Not mutated.
 * @returns New parsed object. List fields and the outer option map are shallow-frozen.
 */
export const parseCliArguments = (argv: readonly string[]): CliArguments => {
  const positional: string[] = [];
  const plugins: string[] = [];
  const includePaths: string[] = [];
  const pluginOptions: Record<string, Record<string, unknown>> = {};
  let command: CliCommand = "assemble";
  let startIndex = 0;
  const requestedCommand = argv.at(0);
  if (requestedCommand !== undefined && isCliCommand(requestedCommand)) {
    command = requestedCommand;
    startIndex = 1;
  }
  let configFile: string | undefined;
  let target: string | undefined;
  let architecture: string | undefined;
  let baseImage: string | undefined;
  let debugBuild = false;
  let debugMap: string | undefined;
  let mapper: SnesMapper | undefined;
  let headerSize: 0 | 512 | undefined;
  let dizraw: string | undefined;
  let rom: string | undefined;
  let instructionTrace: string | undefined;
  let traceMaxMiB: number | undefined;
  const storagePolicy: Partial<Record<keyof AnalysisStoragePolicy, number>> = {};
  let traceIndex: "full" | "analysis" | undefined;
  const entryPoints: number[] = [];
  let maxWorkItems: number | undefined;
  let maxCallDepth: number | undefined;
  let verbose = false;
  let help = false;
  let analysisOnly = false;
  const suppliedOptions = new Set<string>();

  const requireValue = (
    flag: string,
    inlineValue: string | undefined,
    index: number,
  ): [string, number] => {
    const nextIndex = index + 1;
    const nextArgument = nextIndex >= 0 && nextIndex < argv.length ? argv[nextIndex] : undefined;
    const value = inlineValue ?? nextArgument;
    if (
      value === undefined ||
      value === "" ||
      (inlineValue === undefined && value.startsWith("--"))
    ) {
      throw new Error(`${flag} requires a value.`);
    }
    return [value, inlineValue === undefined ? index + 1 : index];
  };

  for (let index = startIndex; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === "--") {
      positional.push(...argv.slice(index + 1));
      break;
    }
    if (!argument.startsWith("--")) {
      positional.push(argument);
      continue;
    }
    const equals = argument.indexOf("=");
    const flag = equals < 0 ? argument : argument.slice(0, equals);
    const inlineValue = equals < 0 ? undefined : argument.slice(equals + 1);
    if (!knownOptions.has(flag)) {
      throw new Error(`Unknown option '${flag}'.`);
    }
    // A boolean flag with an explicit value must not silently enable the option.
    if (booleanOptions.has(flag) && inlineValue !== undefined) {
      throw new Error(`${flag} takes no value. Omit it to disable it.`);
    }
    suppliedOptions.add(flag);
    if (flag === "--help") {
      help = true;
      continue;
    }
    if (flag === "--verbose") {
      verbose = true;
      continue;
    }
    if (flag === "--debug") {
      debugBuild = true;
      continue;
    }
    if (flag === "--analysis-only") {
      analysisOnly = true;
      continue;
    }
    const [value, consumedIndex] = requireValue(flag, inlineValue, index);
    index = consumedIndex;
    switch (flag) {
      case "--config":
        configFile = value;
        break;
      case "--plugin":
        plugins.push(value);
        break;
      case "--target":
        target = value;
        break;
      case "--architecture":
        architecture = value;
        break;
      case "--base-image":
        baseImage = value;
        break;
      case "--debug-map":
        debugBuild = true;
        debugMap = value;
        break;
      case "--include-path":
        includePaths.push(value);
        break;
      case "--mapper":
        if (!isSnesMapper(value)) {
          throw new Error(`--mapper must be one of: ${SNES_MAPPERS.join(", ")}.`);
        }
        mapper = value;
        break;
      case "--header-size":
        if (value === "0") {
          headerSize = 0;
        } else if (value === "512") {
          headerSize = 512;
        } else {
          throw new Error("--header-size must be 0 or 512.");
        }
        break;
      case "--dizraw":
        dizraw = value;
        break;
      case "--rom":
        rom = value;
        break;
      case "--instruction-trace":
        instructionTrace = value;
        break;
      case "--trace-max-mib":
        traceMaxMiB = Number(value);
        if (
          !Number.isSafeInteger(traceMaxMiB) ||
          traceMaxMiB < 1 ||
          !Number.isSafeInteger(traceMaxMiB * 1024 * 1024)
        ) {
          throw new Error(
            "--trace-max-mib must be a positive integer representing a safe byte limit.",
          );
        }
        break;
      case "--cache-max-mib":
      case "--storage-max-mib": {
        const keys: Record<string, keyof AnalysisStoragePolicy> = {
          "--cache-max-mib": "cacheMaxBytes",
          "--storage-max-mib": "databaseMaxBytes",
        };
        const amount = Number(value) * 1024 ** 2;
        if (!Number.isSafeInteger(amount) || amount < 0) {
          throw new Error(`${flag} requires a nonnegative safe integer limit.`);
        }
        storagePolicy[keys[flag]] = amount;
        break;
      }
      case "--trace-index":
        if (value !== "full" && value !== "analysis") {
          throw new Error("--trace-index must be full or analysis.");
        }
        traceIndex = value;
        break;
      case "--entry": {
        const normalized = value.startsWith("$") ? `0x${value.slice(1)}` : value;
        const address = Number(normalized);
        if (!Number.isSafeInteger(address) || address < 0 || address > 0xffffff) {
          throw new Error("--entry must be a 24-bit $hex, 0xhex, or decimal address.");
        }
        entryPoints.push(address);
        break;
      }
      case "--max-work-items":
        maxWorkItems = Number(value);
        if (!Number.isSafeInteger(maxWorkItems) || maxWorkItems <= 0) {
          throw new Error("--max-work-items must be a positive integer.");
        }
        break;
      case "--max-call-depth":
        maxCallDepth = Number(value);
        if (!Number.isSafeInteger(maxCallDepth) || maxCallDepth < 0) {
          throw new Error("--max-call-depth must be a non-negative integer.");
        }
        break;
      case "--plugin-option": {
        const colon = value.indexOf(":");
        const equalsAt = value.indexOf("=", colon + 1);
        if (colon <= 0 || equalsAt <= colon + 1) {
          throw new Error("--plugin-option must use <plugin:key=value> syntax.");
        }
        const plugin = value.slice(0, colon);
        const key = value.slice(colon + 1, equalsAt);
        const rawValue = value.slice(equalsAt + 1);
        let optionValue: unknown = rawValue;
        // Accept JSON values while preserving unquoted strings as written.
        try {
          optionValue = JSON.parse(rawValue);
        } catch {
          // Non-JSON plugin options remain strings.
        }
        pluginOptions[plugin] = {
          ...pluginOptions[plugin],
          [key]: optionValue,
        };
        break;
      }
      default:
        throw new Error(`Unknown option '${flag}'.`);
    }
  }
  for (const flag of suppliedOptions) {
    if (flag !== "--help" && !commandOptions[command].includes(flag)) {
      throw new Error(`Option '${flag}' is not supported by '${command}'.`);
    }
  }
  const positionalLimit = commandsWithOutput.has(command) ? 2 : 1;
  if (positional.length > positionalLimit) {
    throw new Error(`Unexpected positional argument '${positional[positionalLimit]}'.`);
  }
  return {
    command,
    input: positional[0],
    output: positional[1],
    configFile,
    plugins: Object.freeze(plugins),
    target,
    architecture,
    baseImage,
    debug: debugBuild,
    debugMap,
    includePaths: Object.freeze(includePaths),
    pluginOptions: Object.freeze(pluginOptions),
    mapper,
    headerSize,
    dizraw,
    rom,
    instructionTrace,
    traceMaxMiB,
    traceIndex,
    ...(analysisOnly ? { analysisOnly: true } : {}),
    ...(Object.keys(storagePolicy).length ? { storagePolicy } : {}),
    entryPoints: Object.freeze(entryPoints),
    maxWorkItems,
    maxCallDepth,
    verbose,
    help,
  };
};

/**
 * Run one invocation using process.cwd(), the real filesystem, and the process console. Status/help
 * goes to stdout. Errors/warnings go to stderr. Output is human-readable, not a stable JSON protocol.
 * Owns and disposes its assembler/plugin environment. Failures including cleanup return 1. Plugins
 * execute trusted code in-process. The host must serialize calls if it changes cwd or intercepts console.
 * No AbortSignal or signal handlers are installed: terminal termination can skip cleanup. Use the
 * underlying libraries for cooperative cancellation or structured results. This function neither
 * calls process.exit nor sets process.exitCode. The executable wrapper sets the returned status.
 * @param [argv] Argument tokens, defaulting to process.argv.slice(2). Not mutated.
 * @returns 0 for success/help (including incomplete analysis), 1 for reported failure.
 */
export const runCli = async (argv: readonly string[] = process.argv.slice(2)): Promise<number> => {
  if (["assemble-object", "library", "link", "build"].includes(argv[0])) {
    return runAssemblyBuildCli(argv);
  }
  if (argv[0] === "asset") {
    return runAssetCli(argv.slice(1));
  }
  if (argv[0] === "source") {
    return runSourceCli(argv.slice(1));
  }
  let parsed: CliArguments;
  try {
    parsed = parseCliArguments(argv);
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}\n\n${usage}`);
    return 1;
  }
  if (parsed.help) {
    console.log(`${usage}\n\n${assemblyBuildUsage}\n\n${sourceUsage}\n\n${assetUsage}`);
    return 0;
  }
  if (!parsed.input) {
    console.error(usage);
    return 1;
  }
  try {
    // Await inside the error boundary so disposal failures become exit codes too.
    const cwd = process.cwd();
    if (parsed.command === "assemble") {
      const { assemble } = await import("./assemble.js");
      return await assemble(parsed, cwd);
    }
    const { runAnalysisCommand } = await import("./analysis.js");
    return await runAnalysisCommand(parsed, cwd);
  } catch (error) {
    const { formatFailure } = await import("./command.js");
    console.error(`Command failed: ${formatFailure(error)}`);
    return 1;
  }
};

// Node resolves npm bin symlinks and platform path aliases before identifying the entry module.
// Comparing argv paths to import.meta.url would silently skip CLI execution in those installs.
if (import.meta.main) {
  process.exitCode = await runCli();
}
