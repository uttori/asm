import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { assertSourcePath } from "../packages/disassembler/src/internal/source-inputs.js";
import { readResearchInputs } from "../packages/disassembler/src/research-inputs/inputs.js";
import { readSourceCaptureCatalog } from "../packages/disassembler/src/source-project/captures.js";
import {
  parseSourceGeneration,
  SOURCE_GENERATION_FILE,
} from "../packages/disassembler/src/source-project/generation.js";
import {
  readSourceInputArchiveManifest,
  readSourceInputSnapshot,
  SOURCE_INPUT_ARCHIVE_FILE,
  SOURCE_INPUT_SNAPSHOT_FILE,
} from "../packages/disassembler/src/source-project/input-snapshot.js";
import { parseSourceProject } from "../packages/disassembler/src/source-project/project.js";
import { assertNesSourceLayout } from "../packages/plugin-65xx/src/nes/source-layout-contract.js";
import { validateProjectConfiguration } from "../packages/plugin-loader-node/src/configuration.js";
import {
  assertSnesSourceLayout,
  validateSnesPlacementArrays,
} from "../packages/plugin-snes/src/disassembler/source-layout-contract.js";
import {
  assertGenerationRecipe,
  SOURCE_GENERATION_RECIPE_FILE,
} from "../packages/workflows/src/generation-recipe.js";
import {
  SOM_EDITABLE_ASSET_CONTRACTS,
  validateEditableSourceAssets,
} from "./source-project-assets.js";
import {
  sourceProjectEvidenceFamilies,
  validateSourceProjectEvidence,
} from "./source-project-evidence.js";
import { sourceProjectMapContracts, sourceProjectMapFamilies } from "./source-project-maps.js";
import { validateSourcePublications } from "./validate-source-publications.js";

const usage =
  "Usage: node --conditions=uttori-source --import=tsx scripts/validate-source-project.ts --project <Git source project> [--changed-from <Git revision>]\n";
const { values } = parseArgs({
  options: {
    project: { type: "string" },
    "changed-from": { type: "string" },
    help: { type: "boolean" },
  },
});
if (values.help) {
  process.stdout.write(usage);
  process.exit(0);
}
if (!values.project) {
  process.stderr.write(usage);
  process.exit(1);
}

const contracts = {
  "uttori-source-project": 1,
  "uttori-capture-catalog": 1,
  "uttori-research": 1,
  "uttori-asm-config": null,
  "uttori-source-layout": 1,
  "uttori-generation-inputs": 1,
  "uttori-source-generation": null,
  "uttori-generation-input-archive": 1,
  "uttori-generation-input-snapshot": 1,
  ...sourceProjectMapFamilies,
  "uttori-source-local": 1,
  "uttori-asm-analysis": 3,
  "uttori-analysis-sqlite": 4,
  "uttori-source-build-receipt": null,
  "uttori-asm-debug-map": 1,
  ...Object.fromEntries(
    SOM_EDITABLE_ASSET_CONTRACTS.map(([family, versions]) => [family, versions.at(-1) ?? null]),
  ),
  ...sourceProjectEvidenceFamilies,
} as const;

/** Each check is one validation unit. The research unit verifies the configured snapshot together. */
interface Check {
  family: string;
  /** Accepted version, or null for a format whose production contract is unversioned. */
  schemaVersion: number | null;
  /** Alternate versions accepted by the owner reader, when more than one can be read. */
  acceptedVersions?: readonly number[];
  paths: readonly string[];
  status: "validated" | "failed" | "absent" | "skipped";
  validatedPaths?: readonly string[];
  /** Number of capture entries or research decisions, when applicable. */
  records?: number;
  error?: string;
  reason?: string;
  failures?: readonly { path: string; error: string }[];
}

const checks: Check[] = [];
let changedPaths: readonly string[] | undefined;
let inventoryPaths: readonly string[] | undefined;
let editableUnknownPaths: readonly string[] = [];
let assetScanError: string | undefined;

/** Paths can name a validation unit's inputs or a directory of possible dependencies. */
function affected(paths: readonly string[]): boolean {
  return (
    changedPaths === undefined ||
    changedPaths.some((changed) =>
      paths.some(
        (name) =>
          name === changed || changed.startsWith(`${name}/`) || name.startsWith(`${changed}/`),
      ),
    )
  );
}

/** Wrap existing readers so one failed family still leaves a report for independent checks. */
function validate<T>(
  family: keyof typeof contracts,
  paths: readonly string[],
  read: () => { value: T; validatedPaths: readonly string[]; records?: number; absent?: boolean },
  dependencies?: readonly string[],
): T | undefined {
  const contract = { family, schemaVersion: contracts[family], paths };
  if (dependencies && !affected(dependencies)) {
    checks.push({
      ...contract,
      status: "skipped",
      reason: "No changes in the validation unit or its dependencies.",
    });
    return undefined;
  }
  try {
    const { value, validatedPaths, records, absent } = read();
    checks.push({
      ...contract,
      status: absent ? "absent" : "validated",
      validatedPaths,
      records,
    });
    return value;
  } catch (error) {
    let detail = error instanceof Error ? error.message : String(error);
    // Owner readers can attach a JSON pointer while keeping their public diagnostic wording.
    if (error instanceof Error && typeof error.cause === "string" && error.cause.startsWith("/")) {
      detail = `${error.cause}: ${detail}`;
    }
    checks.push({ ...contract, status: "failed", error: detail });
    return undefined;
  }
}

/** Read a manifest-declared or reserved path without following links to other files. */
function readProjectFile<T>(
  root: string,
  name: string,
  parse: (bytes: Buffer) => T,
  { optional = false, maxBytes = Infinity }: { optional?: boolean; maxBytes?: number } = {},
) {
  const file = regularProjectFile(root, name, optional);
  if (!file) {
    return { value: undefined, absent: true, validatedPaths: [] };
  }
  if (file.size > maxBytes) {
    throw new Error(`Project file ${name} exceeds its ${maxBytes}-byte budget.`);
  }
  return { value: parse(fs.readFileSync(file.path)), validatedPaths: [name] };
}

/** Resolve only ordinary files inside the selected checkout. */
function regularProjectFile(root: string, name: string, optional = false) {
  assertSourcePath(name);
  const file = path.join(root, name);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat && optional) {
    return undefined;
  }
  if (!stat?.isFile() || fs.realpathSync(file) !== file) {
    throw new Error(`Expected a regular project file at ${name}.`);
  }
  return { path: file, size: stat.size };
}

/** Git supplies the candidate inventory and includes added, modified and deleted review paths. */
function gitNames(root: string, args: string[]): string[] {
  return execFileSync("git", ["-c", "core.fsmonitor=false", "-C", root, ...args], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  })
    .split("\0")
    .filter(Boolean);
}

const requested = values.project;
const manifestPath = ".uttori/project.json";
const project = validate("uttori-source-project", [manifestPath], () => {
  const root = fs.realpathSync(requested);
  return readProjectFile(root, manifestPath, (bytes) => ({
    root,
    configuration: parseSourceProject(JSON.parse(bytes.toString("utf8"))),
  }));
});

if (project) {
  const { root, configuration } = project;
  if (values["changed-from"] === undefined && fs.existsSync(path.join(root, ".git"))) {
    inventoryPaths = gitNames(root, [
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
    ]);
  }
  if (values["changed-from"] !== undefined) {
    try {
      const [base] = gitNames(root, [
        "rev-parse",
        "--verify",
        "--end-of-options",
        `${values["changed-from"]}^{commit}`,
      ]);
      changedPaths = [
        ...new Set([
          ...gitNames(root, ["diff", "--name-only", "--no-renames", "-z", base.trim(), "--"]),
          ...gitNames(root, ["ls-files", "-z", "--others", "--exclude-standard"]),
        ]),
      ].toSorted();
    } catch {
      process.stderr.write(
        "--changed-from requires a readable Git checkout and a valid base revision.\n",
      );
      process.exit(1);
    }
  }
  validate(
    "uttori-capture-catalog",
    [configuration.captures],
    () => {
      const { catalog, fileSha256 } = readSourceCaptureCatalog(
        root,
        configuration.captures,
        configuration.romSha256,
      );
      // A catalog may be absent until the first successful import.
      return {
        value: catalog,
        absent: !fileSha256,
        validatedPaths: fileSha256 ? [configuration.captures] : [],
        records: catalog.captures.length,
      };
    },
    [manifestPath, configuration.captures],
  );
  validate(
    "uttori-research",
    configuration.researchRoots,
    () => {
      const snapshot = readResearchInputs(
        root,
        configuration.researchRoots,
        { project: configuration.id, romSha256: configuration.romSha256 },
        undefined,
        configuration.limits,
      );
      return {
        value: snapshot,
        validatedPaths: snapshot.files.map((file) => file.path),
        records: snapshot.decisions.length,
      };
    },
    [manifestPath, ...configuration.researchRoots],
  );
  const buildConfig = validate("uttori-asm-config", [configuration.buildConfig], () =>
    readProjectFile(root, configuration.buildConfig, (bytes) => {
      const config = validateProjectConfiguration(JSON.parse(bytes.toString("utf8")));
      if (configuration.target === "snes.sfc" || configuration.target === "65xx.nes") {
        if (config.entryPoints?.length !== 1 || config.baseImage) {
          throw new Error(
            "Source projects require one complete ROM entry point and no base-image patch mode.",
          );
        }
      }
      if (config.target && config.target !== configuration.target) {
        throw new Error("/target does not match the source project manifest.");
      }
      return config;
    }),
  );
  const directory = path.posix.dirname(configuration.buildConfig);
  const snes = configuration.target === "snes.sfc";
  let romSize: number | undefined;
  let inlinePaths = new Set<string>();
  if (snes || configuration.target === "65xx.nes") {
    romSize = validate("uttori-source-layout", [configuration.layout], () =>
      readProjectFile(
        root,
        configuration.layout,
        (bytes) => {
          const layout: unknown = JSON.parse(bytes.toString("utf8"));
          if (snes) {
            assertSnesSourceLayout(layout, configuration.romSha256);
            validateSnesPlacementArrays(layout);
          } else {
            assertNesSourceLayout(layout, configuration.romSha256);
          }
          return layout.size;
        },
        { maxBytes: 8 * 1024 * 1024 },
      ),
    );
    const recipe = validate("uttori-generation-inputs", [SOURCE_GENERATION_RECIPE_FILE], () =>
      readProjectFile(
        root,
        SOURCE_GENERATION_RECIPE_FILE,
        (bytes) => {
          const parsed: unknown = JSON.parse(bytes.toString("utf8"));
          const format = snes ? "uttori-snes-generation-inputs" : "uttori-nes-generation-inputs";
          assertGenerationRecipe(parsed, configuration.sourceRoots, format);
          return parsed;
        },
        { optional: true, maxBytes: 8 * 1024 * 1024 },
      ),
    );
    inlinePaths = new Set(
      recipe?.pristineAssets.filter((asset) => asset.inline).map((asset) => asset.path),
    );
  } else {
    // Custom targets own their layout and recipe formats. A static audit never loads their plugins.
    const reason = `No built-in layout or generation recipe reader for '${configuration.target}'.`;
    checks.push(
      {
        family: "uttori-source-layout",
        schemaVersion: 1,
        paths: [configuration.layout],
        status: "skipped",
        reason,
      },
      {
        family: "uttori-generation-inputs",
        schemaVersion: 1,
        paths: [SOURCE_GENERATION_RECIPE_FILE],
        status: "skipped",
        reason,
      },
    );
  }
  validate("uttori-source-generation", [SOURCE_GENERATION_FILE], () =>
    readProjectFile(
      root,
      SOURCE_GENERATION_FILE,
      (bytes) => {
        const descriptor = parseSourceGeneration(JSON.parse(bytes.toString("utf8")));
        if (
          descriptor.inputs.project !== configuration.id ||
          descriptor.inputs.romSha256 !== configuration.romSha256
        ) {
          throw new Error("Generation descriptor belongs to another project or ROM.");
        }
        return descriptor;
      },
      { optional: true },
    ),
  );
  // Generations may predate either input archive. These checks validate the on-disk metadata.
  validate("uttori-generation-input-archive", [SOURCE_INPUT_ARCHIVE_FILE], () =>
    readProjectFile(root, SOURCE_INPUT_ARCHIVE_FILE, readSourceInputArchiveManifest, {
      optional: true,
      maxBytes: 1024,
    }),
  );
  validate("uttori-generation-input-snapshot", [SOURCE_INPUT_SNAPSHOT_FILE], () =>
    readProjectFile(root, SOURCE_INPUT_SNAPSHOT_FILE, readSourceInputSnapshot, {
      optional: true,
      maxBytes: 60 * 1024 * 1024,
    }),
  );

  for (const map of sourceProjectMapContracts(
    directory,
    { ...configuration, romSize, inlinePaths },
    (name) => {
      regularProjectFile(root, name);
    },
  )) {
    const file = path.posix.join(directory, map.name);
    const dependencies = [file, manifestPath, configuration.layout];
    if (map.family === "uttori-snes-asset-includes") {
      dependencies.push(SOURCE_GENERATION_RECIPE_FILE, path.posix.join(directory, "assets/native"));
    }
    validate(
      map.family,
      [file],
      () =>
        readProjectFile(root, file, map.read, {
          optional: true,
          maxBytes: 64 * 1024 * 1024,
        }),
      dependencies,
    );
  }
  if (snes && configuration.id === "secret-of-mana") {
    if (
      affected([
        manifestPath,
        path.posix.join(directory, "asset-includes.json"),
        ...configuration.sourceRoots.map((name) => path.posix.join(name, "assets")),
      ])
    ) {
      try {
        const assetAudit = validateEditableSourceAssets(root, configuration.sourceRoots);
        editableUnknownPaths = assetAudit.unknownPaths;
        for (const check of assetAudit.checks) {
          let status: Check["status"] = "absent";
          if (check.failures.length) {
            status = "failed";
          } else if (check.paths.length) {
            status = "validated";
          }
          checks.push({ ...check, status });
        }
      } catch (error) {
        assetScanError = error instanceof Error ? error.message : String(error);
      }
    }
    if (affected([manifestPath, "research"])) {
      checks.push(...validateSourceProjectEvidence(root, configuration));
    }
  }
  // Local analysis and published build artifacts are validated on a complete local audit.
  if (changedPaths === undefined) {
    checks.push(...validateSourcePublications(root, configuration, buildConfig?.buildOutput));
  }
}

const reportedFamilies = new Set(checks.map((check) => check.family));
for (const [family, schemaVersion] of Object.entries(contracts)) {
  if (!reportedFamilies.has(family)) {
    checks.push({
      family,
      schemaVersion,
      paths: [],
      status: "skipped",
      reason: "Outside the selected target or audit scope.",
    });
  }
}

const validated = new Set(checks.flatMap((check) => check.validatedPaths ?? []));
const failed = new Set(
  checks.filter((check) => check.status === "failed").map((check) => check.family),
);
const recognized = new Set(
  checks.flatMap((check) => [...check.paths, ...(check.validatedPaths ?? [])]),
);
const dataPaths = [
  ...new Set(changedPaths ?? inventoryPaths ?? [...recognized, ...editableUnknownPaths]),
]
  .filter((name) => /\.(?:jsonc?|jsonl|sqlite3?|gz|tsv|tmj)$/i.test(name))
  .toSorted();
const unclassifiedPaths = dataPaths.filter((name) => !recognized.has(name));
let inventoryBasis = "Paths listed by registered checks";
if (changedPaths) {
  inventoryBasis = "Changed and unignored new Git paths";
} else if (inventoryPaths) {
  inventoryBasis = "Git tracked and unignored new paths";
}
process.stdout.write(
  JSON.stringify(
    {
      scope: changedPaths
        ? "Changed source project inputs and dependent checks"
        : "Complete local audit of registered source project contracts",
      changedFrom: values["changed-from"],
      registeredFamilies: Object.keys(contracts).length,
      validatedFamilies: new Set(
        checks
          .filter((check) => check.status === "validated" && !failed.has(check.family))
          .map((check) => check.family),
      ).size,
      failedFamilies: failed.size,
      validatedFiles: validated.size,
      assetScanError,
      inventory: {
        basis: inventoryBasis,
        extensions: ["json", "jsonc", "jsonl", "sqlite", "sqlite3", "gz", "tsv", "tmj"],
        candidateFiles: dataPaths.length,
        classifiedFiles: dataPaths.length - unclassifiedPaths.length,
        validatedFiles: dataPaths.filter((name) => validated.has(name)).length,
        unclassifiedFiles: unclassifiedPaths.length,
        unclassifiedPaths,
      },
      checks,
    },
    null,
    2,
  ) + "\n",
);
process.exitCode = failed.size > 0 || assetScanError ? 1 : 0;
