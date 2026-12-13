import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";

import { canonicalJson } from "../packages/core/src/canonical-json.js";
import {
  DEBUG_MAP_FORMAT,
  DEBUG_MAP_SCHEMA_VERSION,
  validateDebugMap,
} from "../packages/core/src/debug-map.js";
import {
  ANALYSIS_PROJECT_FORMAT,
  ANALYSIS_PROJECT_MANIFEST,
  ANALYSIS_PROJECT_SCHEMA_VERSION,
  type AnalysisProjectManifest,
} from "../packages/disassembler/src/model/project-types.js";
import { parseAnalysisProjectManifest } from "../packages/disassembler/src/project/project-store.js";
import {
  type SourceProjectConfiguration,
  readSourceProjectLocalInputs,
} from "../packages/disassembler/src/source-project/project.js";
import { parseSqlitePayload } from "../packages/disassembler/src/storage/sqlite-payload.js";
import {
  ANALYSIS_PROJECT_SQLITE_FILE,
  ANALYSIS_SQLITE_STORAGE_VERSION,
} from "../packages/disassembler/src/storage/sqlite-store.js";

const localBinding = ".uttori-local/project.json";
const buildsDirectory = ".uttori-local/builds";
const receiptMaxBytes = 16 * 1024 * 1024;
const buildArtifactMaxBytes = 256 * 1024 * 1024;
const sha256 = /^[\da-f]{64}$/;

interface PublicationCheck {
  family: string;
  schemaVersion: number | null;
  paths: readonly string[];
  status: "validated" | "failed" | "absent" | "skipped";
  validatedPaths?: readonly string[];
  error?: string;
  reason?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function isInside(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** Inspect only regular in-project files. Reject symlinks in any path component. */
function fileStat(root: string, file: string, maxBytes = Infinity): fs.Stats | undefined {
  if (!isInside(root, file)) {
    throw new Error("Publication path escapes the source project.");
  }
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || fs.realpathSync(file) !== file)) {
    throw new Error(`Expected a regular in-project file at ${path.relative(root, file)}.`);
  }
  if (stat && stat.size > maxBytes) {
    throw new Error(
      `File exceeds the ${maxBytes}-byte inspection limit at ${path.relative(root, file)}.`,
    );
  }
  return stat;
}

function readFile(root: string, file: string, maxBytes: number): Buffer {
  if (!fileStat(root, file, maxBytes)) {
    throw new Error(`Missing ${path.relative(root, file)}.`);
  }
  return fs.readFileSync(file);
}

function parseJson(bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch (cause) {
    throw new Error("Invalid publication JSON.", { cause });
  }
}

/** One failed publication does not suppress checks for unrelated, optional artifacts. */
function check(
  family: string,
  schemaVersion: number | null,
  paths: readonly string[],
  read: () => Pick<PublicationCheck, "status" | "paths" | "validatedPaths" | "reason">,
): PublicationCheck {
  try {
    return { family, schemaVersion, ...read() };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { family, schemaVersion, paths, status: "failed", error: message };
  }
}

function assertAnalysisIdentity(
  manifest: AnalysisProjectManifest,
  configuration: SourceProjectConfiguration,
): void {
  if (
    manifest.target !== configuration.target ||
    manifest.rom.contentSha256 !== configuration.romSha256
  ) {
    throw new Error("Analysis manifest target or ROM identity disagrees with the source project.");
  }
}

/** Open only stable, checkpointed evidence. Immutable mode prevents SQLite from creating sidecars. */
function readStableSqliteManifest(
  root: string,
  file: string,
): (AnalysisProjectManifest & { revision: number }) | undefined {
  const before = fileStat(root, file);
  const sidecars = () =>
    ["-wal", "-shm", "-journal"].some((suffix) =>
      fs.lstatSync(`${file}${suffix}`, { throwIfNoEntry: false }),
    );
  if (!before || sidecars()) {
    return undefined;
  }
  const changed = (): boolean => {
    const after = fileStat(root, file);
    return (
      !after ||
      sidecars() ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs
    );
  };

  const uri = pathToFileURL(file);
  uri.searchParams.set("mode", "ro");
  uri.searchParams.set("immutable", "1");
  let manifest: AnalysisProjectManifest & { revision: number };
  try {
    const db = new DatabaseSync(uri.href, { readOnly: true });
    try {
      db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF");
      const version = db.prepare("PRAGMA user_version").get()?.user_version;
      if (version !== ANALYSIS_SQLITE_STORAGE_VERSION) {
        throw new Error(`Unsupported analysis SQLite storage version ${String(version)}.`);
      }
      const tables = db
        .prepare(`
        SELECT count(*) AS count FROM sqlite_schema WHERE type='table' AND name IN (
          'meta', 'analysis', 'evidence', 'labels', 'comments', 'regions', 'annotations',
          'imports', 'runtime_prefixes', 'runtime_evidence', 'runtime_observations', 'capture_catalog'
        )
      `)
        .get();
      const meta = db.prepare("PRAGMA table_info(meta)").all();
      if (tables?.count !== 12 || !meta.some((column) => column.name === "k" && column.pk === 1)) {
        throw new Error("Analysis SQLite storage is missing a required table or the metadata key.");
      }
      // Point reads cover publication metadata only. Limit transfer before decoding a stored value.
      const read = db.prepare("SELECT v FROM meta WHERE k=? AND length(CAST(v AS BLOB)) <= ?");
      const stored = parseAnalysisProjectManifest(
        parseSqlitePayload(read.get("manifest", receiptMaxBytes)?.v),
      );
      const rawRevision = read.get("revision", 32)?.v;
      const revision = Number(rawRevision);
      if (
        typeof rawRevision !== "string" ||
        !/^[1-9]\d*$/.test(rawRevision) ||
        !Number.isSafeInteger(revision)
      ) {
        throw new Error("Invalid analysis SQLite revision.");
      }
      manifest = { ...stored, revision };
    } finally {
      db.close();
    }
  } catch (error) {
    // A concurrent writer can invalidate immutable reads. Retry when the database is checkpointed.
    if (changed()) {
      return undefined;
    }
    throw error;
  }
  return changed() ? undefined : manifest;
}

/** Read the authoritative manifest and compare a present watcher at the same published revision. */
function checkAnalysis(
  root: string,
  configuration: SourceProjectConfiguration,
  evidence: string | undefined,
): readonly PublicationCheck[] {
  let watcher: AnalysisProjectManifest | undefined;
  let watcherPath = "";
  let sqlitePath = "";
  const unavailable = (): Pick<PublicationCheck, "paths" | "status" | "reason"> => {
    if (evidence === undefined) {
      return { paths: [], status: "absent", reason: "No local analysis binding." };
    }
    return {
      paths: [],
      status: "skipped",
      reason: "The local analysis binding points outside the project.",
    };
  };
  if (evidence && isInside(root, evidence)) {
    watcherPath = path.relative(root, path.join(evidence, ANALYSIS_PROJECT_MANIFEST));
    sqlitePath = path.relative(root, path.join(evidence, ANALYSIS_PROJECT_SQLITE_FILE));
  }
  const manifestCheck = check(
    ANALYSIS_PROJECT_FORMAT,
    ANALYSIS_PROJECT_SCHEMA_VERSION,
    [watcherPath].filter(Boolean),
    () => {
      if (!watcherPath) {
        return unavailable();
      }
      const file = path.join(root, watcherPath);
      const paths = [watcherPath];
      if (!fileStat(root, file, receiptMaxBytes)) {
        return { paths, status: "absent" };
      }
      const parsed = parseAnalysisProjectManifest(parseJson(readFile(root, file, receiptMaxBytes)));
      assertAnalysisIdentity(parsed, configuration);
      watcher = parsed;
      return { paths, status: "validated", validatedPaths: paths };
    },
  );
  const sqliteCheck = check(
    "uttori-analysis-sqlite",
    ANALYSIS_SQLITE_STORAGE_VERSION,
    [sqlitePath].filter(Boolean),
    () => {
      if (!sqlitePath) {
        return unavailable();
      }
      const file = path.join(root, sqlitePath);
      const paths = [sqlitePath];
      if (!fileStat(root, file)) {
        if (watcher) {
          throw new Error("The analysis watcher points to a missing SQLite database.");
        }
        return { paths, status: "absent" };
      }
      const stored = readStableSqliteManifest(root, file);
      if (!stored) {
        return {
          paths,
          status: "skipped",
          reason: "Analysis SQLite has journal sidecars or changed during inspection.",
        };
      }
      assertAnalysisIdentity(stored, configuration);
      // The watcher is advisory and can legitimately lag a committed database revision.
      if (
        watcher?.revision !== undefined &&
        (watcher.revision > stored.revision ||
          (watcher.revision === stored.revision &&
            canonicalJson(watcher) !== canonicalJson(stored)))
      ) {
        throw new Error("The analysis watcher disagrees with the published SQLite manifest.");
      }
      return { paths, status: "validated", validatedPaths: paths };
    },
  );
  return [manifestCheck, sqliteCheck];
}

type DebugMap = Parameters<typeof validateDebugMap>[0];

const nonnegativeInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;

/** Narrow the stable envelope before validating its rows and the canonical fingerprint. */
function isDebugMap(value: unknown): value is DebugMap {
  return (
    isRecord(value) &&
    value.format === DEBUG_MAP_FORMAT &&
    value.schemaVersion === DEBUG_MAP_SCHEMA_VERSION &&
    text(value.target) &&
    isRecord(value.fingerprint) &&
    value.fingerprint.algorithm === "sha256" &&
    typeof value.fingerprint.value === "string" &&
    sha256.test(value.fingerprint.value) &&
    isRecord(value.output) &&
    nonnegativeInt(value.output.size) &&
    typeof value.output.sha256 === "string" &&
    sha256.test(value.output.sha256) &&
    Array.isArray(value.sources) &&
    Array.isArray(value.ranges) &&
    [value.instructions, value.fields, value.assets].every(
      (rows) => rows === undefined || Array.isArray(rows),
    )
  );
}

/** Half-open ranges may be empty only when the owning format permits zero-byte records. */
function fits(offset: unknown, size: unknown, total: number): boolean {
  return nonnegativeInt(offset) && nonnegativeInt(size) && size <= total - offset;
}

function stringRecord(value: unknown): boolean {
  return isRecord(value) && Object.values(value).every((entry) => typeof entry === "string");
}

/** Converter options are extensible. Resource and symbol metadata has a fixed v1 shape. */
function isAssetConversion(value: unknown): boolean {
  return (
    isRecord(value) &&
    text(value.version) &&
    isRecord(value.options) &&
    stringRecord(value.resources) &&
    (value.bindings === undefined || stringRecord(value.bindings)) &&
    (value.symbols === undefined ||
      (isRecord(value.symbols) &&
        Object.values(value.symbols).every(
          (entry) =>
            isRecord(entry) &&
            text(entry.reference) &&
            fits(entry.offset, entry.size, Number.MAX_SAFE_INTEGER),
        ))) &&
    (value.maxSize === undefined || nonnegativeInt(value.maxSize)) &&
    Array.isArray(value.transforms) &&
    value.transforms.every(
      (entry: unknown) =>
        isRecord(entry) &&
        text(entry.id) &&
        text(entry.version) &&
        isRecord(entry.options) &&
        stringRecord(entry.resources),
    )
  );
}

/** Validate catalog references and physical extents per row. Aliases may overlap in either space. */
function validateDebugMapRows(map: DebugMap, outputSize: number, location: string): void {
  const rows = (
    table: keyof Pick<DebugMap, "sources" | "ranges" | "instructions" | "fields" | "assets">,
    valid: (row: Record<string, unknown>, index: number) => boolean,
  ): void => {
    map[table]?.forEach((row, index) => {
      if (!isRecord(row) || !valid(row, index)) {
        throw new Error(`${location}: invalid debug-map ${table}[${index}] row or reference.`);
      }
    });
  };
  const sourceId = (value: unknown): value is number =>
    nonnegativeInt(value) && value < map.sources.length;
  const sourceLine = (row: Record<string, unknown>): boolean =>
    sourceId(row.sourceId) && nonnegativeInt(row.line) && row.line > 0;
  // A virtual provider can emit a zero-size, zero-CRC identity with an empty digest.
  rows(
    "sources",
    (row, index) =>
      row.id === index &&
      text(row.path) &&
      nonnegativeInt(row.size) &&
      nonnegativeInt(row.crc32) &&
      row.crc32 <= 0xffff_ffff &&
      typeof row.sha256 === "string" &&
      (sha256.test(row.sha256) || (row.sha256 === "" && row.size === 0 && row.crc32 === 0)) &&
      (row.kind === undefined || row.kind === "binary" || row.kind === "resource"),
  );
  rows("ranges", (row) => {
    if (
      !sourceLine(row) ||
      !text(row.architecture) ||
      !text(row.addressSpace) ||
      !nonnegativeInt(row.start) ||
      !nonnegativeInt(row.end) ||
      row.end <= row.start ||
      (row.source !== undefined && typeof row.source !== "string")
    ) {
      return false;
    }
    // Both output endpoints are omitted for unmapped ranges. Mapped ranges describe exact bytes.
    return (
      (row.outputStart === undefined && row.outputEnd === undefined) ||
      (nonnegativeInt(row.outputStart) &&
        nonnegativeInt(row.outputEnd) &&
        row.outputEnd <= outputSize &&
        row.outputEnd - row.outputStart === row.end - row.start)
    );
  });
  rows(
    "instructions",
    (row) =>
      sourceLine(row) &&
      text(row.architecture) &&
      text(row.addressSpace) &&
      nonnegativeInt(row.address) &&
      (row.size === undefined || nonnegativeInt(row.size)) &&
      (row.form === undefined || typeof row.form === "string") &&
      // Instructions that cross a bank have only their first physical offset here. Ranges hold the spans.
      (row.outputOffset === undefined ||
        fits(row.outputOffset, row.size === 0 ? 0 : 1, outputSize)) &&
      Array.isArray(row.operands) &&
      row.operands.every(
        (entry: unknown) =>
          isRecord(entry) && typeof entry.expression === "string" && Number.isFinite(entry.value),
      ),
  );
  rows(
    "fields",
    (row) =>
      sourceLine(row) &&
      text(row.reference) &&
      typeof row.expression === "string" &&
      (row.address === undefined || nonnegativeInt(row.address)) &&
      (row.architecture === undefined || text(row.architecture)) &&
      (row.addressSpace === undefined || text(row.addressSpace)) &&
      nonnegativeInt(row.size) &&
      row.size > 0 &&
      fits(row.outputOffset, row.size, outputSize),
  );
  rows("assets", (row) => {
    if (
      !sourceLine(row) ||
      !sourceId(row.assetSourceId) ||
      !text(row.format) ||
      !text(row.part) ||
      !nonnegativeInt(row.size) ||
      !nonnegativeInt(row.address) ||
      !Array.isArray(row.transforms) ||
      !row.transforms.every(text) ||
      (row.outputOffset !== undefined && !fits(row.outputOffset, row.size, outputSize)) ||
      (row.conversion !== undefined && !isAssetConversion(row.conversion))
    ) {
      return false;
    }
    const { inputStart, inputEnd } = row;
    const sourceSize = map.sources[row.assetSourceId].size;
    return (
      (inputStart === undefined || (nonnegativeInt(inputStart) && inputStart <= sourceSize)) &&
      (inputEnd === undefined || (nonnegativeInt(inputEnd) && inputEnd <= sourceSize)) &&
      (inputStart === undefined || inputEnd === undefined || inputStart <= inputEnd)
    );
  });
}

function checkDebugMap(bytes: Buffer, output: Buffer, target: string, location: string): string {
  const json =
    bytes[0] === 0x1f && bytes[1] === 0x8b
      ? gunzipSync(bytes, { maxOutputLength: buildArtifactMaxBytes })
      : bytes;
  const map = parseJson(json);
  if (!isDebugMap(map) || map.target !== target) {
    throw new Error(`${location}: invalid debug-map envelope or source project target.`);
  }
  validateDebugMapRows(map, output.length, location);
  const issues = validateDebugMap(map, output);
  if (issues.length) {
    throw new Error(`${location}: ${issues.join(" ")}`);
  }
  return map.fingerprint.value;
}

/** A current pointer must name one completed, content-addressed binary/map publication. */
function checkCurrentBuild(root: string, target: string): PublicationCheck {
  const currentPath = path.join(buildsDirectory, "current.json");
  const paths = [currentPath];
  return check("uttori-source-build-receipt", null, paths, () => {
    const file = path.join(root, currentPath);
    if (!fileStat(root, file, receiptMaxBytes)) {
      return { paths, status: "absent" };
    }
    const bytes = readFile(root, file, receiptMaxBytes);
    const receipt = parseJson(bytes);
    if (
      !isRecord(receipt) ||
      typeof receipt.inputSha256 !== "string" ||
      !sha256.test(receipt.inputSha256) ||
      typeof receipt.outputFile !== "string" ||
      typeof receipt.debugMapFile !== "string"
    ) {
      throw new Error("Invalid current source-build receipt.");
    }
    const build = path.join(root, buildsDirectory, receipt.inputSha256);
    const outputName = path.basename(receipt.outputFile);
    if (
      !/^[\w.-]+$/.test(outputName) ||
      receipt.outputFile !== path.join(build, outputName) ||
      receipt.debugMapFile !== `${receipt.outputFile}.debug.json`
    ) {
      throw new Error(
        "Current source-build receipt does not select one content-addressed artifact pair.",
      );
    }
    const completed = path.join(build, "build.json");
    paths.push(
      ...[completed, receipt.outputFile, receipt.debugMapFile].map((candidate) =>
        path.relative(root, candidate),
      ),
    );
    // Both pointers are written from the same canonical bytes after the immutable pair is durable.
    if (!readFile(root, completed, receiptMaxBytes).equals(bytes)) {
      throw new Error("The current and completed build receipts disagree.");
    }
    const output = readFile(root, receipt.outputFile, buildArtifactMaxBytes);
    const map = readFile(root, receipt.debugMapFile, buildArtifactMaxBytes);
    if (receipt.verification !== undefined) {
      const verification = receipt.verification;
      if (
        !isRecord(verification) ||
        createHash("sha256").update(output).digest("hex") !== verification.outputSha256 ||
        createHash("sha256").update(map).digest("hex") !== verification.debugMapSha256
      ) {
        throw new Error("The source-build artifacts disagree with the completed receipt hashes.");
      }
    }
    const fingerprint = checkDebugMap(
      map,
      output,
      target,
      path.relative(root, receipt.debugMapFile),
    );
    if (
      (receipt.outputSize !== undefined && receipt.outputSize !== output.length) ||
      (receipt.debugMapFingerprint !== undefined && receipt.debugMapFingerprint !== fingerprint)
    ) {
      throw new Error(
        "The source-build artifact size or debug-map fingerprint disagrees with its receipt.",
      );
    }
    if (!readFile(root, file, receiptMaxBytes).equals(bytes)) {
      return {
        paths,
        status: "skipped",
        reason: "The current source-build pointer changed during inspection.",
      };
    }
    return { paths, status: "validated", validatedPaths: paths };
  });
}

/** Build configuration may publish a separate binary/map pair outside the build cache. */
function checkConfiguredBuild(
  root: string,
  configuration: SourceProjectConfiguration,
  buildOutput: string | undefined,
): PublicationCheck {
  const paths = [configuration.buildConfig];
  return check("uttori-asm-debug-map", DEBUG_MAP_SCHEMA_VERSION, paths, () => {
    if (buildOutput === undefined) {
      return { paths, status: "absent", reason: "No validated build output setting." };
    }
    const configDirectory = path.dirname(path.join(root, configuration.buildConfig));
    const output = path.resolve(configDirectory, buildOutput);
    if (!isInside(root, output)) {
      return {
        paths,
        status: "skipped",
        reason: "The configured build output points outside the project.",
      };
    }
    const compressed = `${output}.debug.json.gz`;
    const map = fileStat(root, compressed, buildArtifactMaxBytes)
      ? compressed
      : `${output}.debug.json`;
    const pair = [output, map].map((candidate) => path.relative(root, candidate));
    paths.push(...pair);
    if (!fileStat(root, map, buildArtifactMaxBytes)) {
      return { paths, status: "absent" };
    }
    checkDebugMap(
      readFile(root, map, buildArtifactMaxBytes),
      readFile(root, output, buildArtifactMaxBytes),
      configuration.target,
      path.relative(root, map),
    );
    return { paths, status: "validated", validatedPaths: pair };
  });
}

/** Validate optionally materialized project artifacts without creating, recovering, or migrating them. */
export function validateSourcePublications(
  directory: string,
  configuration: SourceProjectConfiguration,
  buildOutput: string | undefined,
): readonly PublicationCheck[] {
  const root = fs.realpathSync(directory);
  let evidence: string | undefined;
  const local = check("uttori-source-local", 1, [localBinding], () => {
    const paths = [localBinding];
    if (!fileStat(root, path.join(root, localBinding), receiptMaxBytes)) {
      return { paths, status: "absent" };
    }
    try {
      evidence = readSourceProjectLocalInputs(root).evidence;
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new Error("Invalid local binding JSON.", { cause: error });
      }
      throw error;
    }
    return { paths, status: "validated", validatedPaths: paths };
  });
  return [
    local,
    ...checkAnalysis(root, configuration, evidence),
    checkCurrentBuild(root, configuration.target),
    checkConfiguredBuild(root, configuration, buildOutput),
  ];
}
