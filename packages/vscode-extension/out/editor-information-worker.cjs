"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));

// packages/vscode-extension/src/editor-info/worker.ts
var import_node_worker_threads = require("node:worker_threads");

// packages/vscode-extension/src/editor-info/provider.ts
var import_node_crypto2 = require("node:crypto");
var import_promises = require("node:fs/promises");
var path = __toESM(require("node:path"), 1);

// packages/core/src/debug-map.ts
var import_node_crypto = require("node:crypto");
var import_node_util = require("node:util");
var import_node_zlib = require("node:zlib");

// packages/core/src/canonical-json.ts
var compareKeys = (a, b) => a.localeCompare(b);
var isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var canonicalValue = (value) => {
  if (typeof value !== "object" || value === null) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalValue);
  }
  if (!isRecord(value)) {
    return value;
  }
  const input = value;
  const result = {};
  const keys = Object.keys(input);
  if (keys.length > 1) {
    keys.sort(compareKeys);
  }
  for (const key of keys) {
    const entry = input[key];
    if (entry === void 0) {
      continue;
    }
    const normalized = typeof entry === "object" && entry !== null ? canonicalValue(entry) : entry;
    if (key === "__proto__") {
      Object.defineProperty(result, key, {
        value: normalized,
        enumerable: true,
        writable: true,
        configurable: true
      });
    } else {
      result[key] = normalized;
    }
  }
  return result;
};
var canonicalJson = (value) => `${JSON.stringify(canonicalValue(value), void 0, 2)}
`;

// packages/core/src/debug-map.ts
var DEBUG_MAP_FORMAT = "uttori-asm-debug-map";
var DEBUG_MAP_SCHEMA_VERSION = 1;
var DEBUG_MAP_FILE_SUFFIX = /\.debug\.json(?:\.gz)?$/;
var sha256 = (value) => (0, import_node_crypto.createHash)("sha256").update(value).digest("hex");
function* serializeDebugMap(payload) {
  const sorted = Object.fromEntries(
    Object.entries(payload).toSorted(([a], [b]) => a.localeCompare(b))
  );
  yield "{";
  let separator = "\n";
  for (const [key, value] of Object.entries(sorted)) {
    if (!Array.isArray(value) || value.length === 0) {
      const property2 = canonicalJson({ [key]: value }).slice(2, -3);
      if (property2) {
        yield separator + property2;
        separator = ",\n";
      }
      continue;
    }
    const property = `  ${JSON.stringify(key)}: [
`;
    yield separator + property;
    for (let start = 0; start < value.length; start += 1024) {
      const elements = canonicalJson({ [key]: value.slice(start, start + 1024) }).slice(
        "{\n".length + property.length,
        -"\n  ]\n}\n".length
      );
      if (start > 0) {
        yield ",\n";
      }
      yield elements;
    }
    yield "\n  ]";
    separator = ",\n";
  }
  yield separator === "\n" ? "}\n" : "\n}\n";
}
var decompress = (0, import_node_util.promisify)(import_node_zlib.gunzip);
async function parseDebugMapBytes(bytes, maxBytes) {
  if (maxBytes !== void 0 && bytes.byteLength > maxBytes) {
    throw new Error("Debug map exceeds its inspection budget.");
  }
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const json = buffer[0] === 31 && buffer[1] === 139 ? await decompress(buffer, { maxOutputLength: maxBytes }) : buffer;
  return JSON.parse(json.toString("utf8"));
}
function debugMapFingerprint(payload) {
  const hash2 = (0, import_node_crypto.createHash)("sha256");
  for (const chunk of serializeDebugMap(payload)) {
    hash2.update(chunk);
  }
  return hash2.digest("hex");
}
var validateDebugMap = (map, output) => {
  const { fingerprint, ...payload } = map;
  const issues = [];
  if (map.format !== DEBUG_MAP_FORMAT) {
    issues.push(`Unsupported debug-map format '${map.format}'.`);
  }
  if (map.schemaVersion !== DEBUG_MAP_SCHEMA_VERSION) {
    issues.push(`Unsupported debug-map schema ${String(map.schemaVersion)}.`);
  }
  const actualFingerprint = debugMapFingerprint(payload);
  if (fingerprint.algorithm !== "sha256" || fingerprint.value !== actualFingerprint) {
    issues.push("Debug-map fingerprint mismatch.");
  }
  if (output) {
    if (output.length !== map.output.size) {
      issues.push("Debug-map output size mismatch.");
    }
    if (sha256(output) !== map.output.sha256) {
      issues.push("Debug-map output SHA-256 mismatch.");
    }
  }
  return issues;
};

// packages/vscode-extension/src/editor-info/format.ts
function isRecord2(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isOptionalRelocation(value) {
  return value === void 0 || isRecord2(value) && Number.isSafeInteger(value.loadAddress) && Number.isSafeInteger(value.runAddress) && value.loadAddress !== value.runAddress;
}
function isDebugMapLabel(value) {
  return isRecord2(value) && typeof value.name === "string" && typeof value.architecture === "string" && typeof value.addressSpace === "string" && Number.isSafeInteger(value.sourceId) && Number.isSafeInteger(value.line) && Number.isSafeInteger(value.address) && isOptionalRelocation(value.relocation) && (value.outputOffset === void 0 || Number.isSafeInteger(value.outputOffset)) && typeof value.referenceCount === "number" && Number.isSafeInteger(value.referenceCount) && value.referenceCount >= 0;
}

// packages/vscode-extension/src/editor-info/provider.ts
function isRecord3(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isStoredDebugMap(value) {
  return isRecord3(value) && isRecord3(value.fingerprint) && typeof value.fingerprint.algorithm === "string" && typeof value.fingerprint.value === "string" && isRecord3(value.output) && typeof value.output.size === "number" && typeof value.output.sha256 === "string" && typeof value.target === "string" && Array.isArray(value.sources) && Array.isArray(value.ranges) && (value.labels === void 0 || Array.isArray(value.labels) && value.labels.every(isDebugMapLabel)) && (value.instructions === void 0 || Array.isArray(value.instructions)) && (value.assets === void 0 || Array.isArray(value.assets));
}
function isAcceptedDebugMap(map) {
  return map.format === DEBUG_MAP_FORMAT && map.schemaVersion === DEBUG_MAP_SCHEMA_VERSION && map.fingerprint.algorithm === "sha256";
}
var DEBUG_MAP_MAX_BYTES = 256 * 1024 * 1024;
async function readStoredDebugMap(file) {
  const handle = await (0, import_promises.open)(file, import_promises.constants.O_RDONLY | import_promises.constants.O_NONBLOCK);
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile()) {
      throw new Error("Debug map must be a regular file.");
    }
    if (metadata.size > DEBUG_MAP_MAX_BYTES) {
      throw new Error("Debug map exceeds the 256 MiB inspection budget.");
    }
    const bytes = Buffer.allocUnsafe(metadata.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) {
        throw new Error("Debug map changed during inspection.");
      }
      offset += bytesRead;
    }
    if ((await handle.stat()).size !== bytes.length) {
      throw new Error("Debug map changed during inspection.");
    }
    return await parseDebugMapBytes(bytes, DEBUG_MAP_MAX_BYTES);
  } finally {
    await handle.close();
  }
}
function isExecutionSummaryRow(value) {
  return isRecord3(value) && typeof value.rangeIndex === "number" && typeof value.limited === "boolean" && Array.isArray(value.locations) && value.locations.every(
    (location) => isRecord3(location) && typeof location.addressSpace === "string" && typeof location.address === "number" && typeof location.executionCount === "number" && Array.isArray(location.outputOffsets) && location.outputOffsets.every((offset) => typeof offset === "number")
  );
}
function isAnnotationRow(value) {
  return isRecord3(value) && typeof value.line === "number" && isRecord3(value.annotation) && typeof value.annotation.id === "string" && (value.annotation.detailsLimited === void 0 || typeof value.annotation.detailsLimited === "boolean");
}
var hash = (bytes) => (0, import_node_crypto2.createHash)("sha256").update(bytes).digest("hex");
var rangeKey = (range) => JSON.stringify(range);
var SNIPPET_BYTES = 8;
async function readOutputSnippets(output, ranges) {
  const spans = /* @__PURE__ */ new Map();
  for (const range of ranges) {
    if (range.outputStart !== void 0 && range.outputEnd !== void 0) {
      spans.set(`${range.outputStart}:${range.outputEnd}`, {
        start: range.outputStart,
        end: range.outputEnd
      });
    }
  }
  let handle;
  try {
    handle = await (0, import_promises.open)(output.file, import_promises.constants.O_RDONLY);
  } catch {
    return void 0;
  }
  try {
    const metadata = await handle.stat();
    if (metadata.size !== output.size || metadata.dev !== output.dev || metadata.ino !== output.ino || metadata.mtimeMs !== output.mtimeMs) {
      return void 0;
    }
    const snippets = /* @__PURE__ */ new Map();
    for (const [key, { start, end }] of spans) {
      const length = Math.min(end, output.size, start + SNIPPET_BYTES) - start;
      if (start < 0 || length <= 0) {
        snippets.set(key, new Uint8Array());
        continue;
      }
      const buffer = new Uint8Array(length);
      const { bytesRead } = await handle.read(buffer, 0, length, start);
      snippets.set(key, buffer.subarray(0, bytesRead));
    }
    return snippets;
  } finally {
    await handle.close();
  }
}
var EditorInformationProvider = class {
  constructor(host2) {
    this.host = host2;
  }
  host;
  #artifacts;
  #projects;
  #epoch = 0;
  /** After settings change, each artifact must be rebuilt before its old interpretation is usable. */
  #currentConfigurationMaps;
  #extraMaps = /* @__PURE__ */ new Map();
  #summaries = /* @__PURE__ */ new Map();
  #details = /* @__PURE__ */ new Map();
  #pending = /* @__PURE__ */ new Map();
  #trackedFiles = /* @__PURE__ */ new Set();
  #trackedRevision = 0;
  /**
   * New successful build paths bypass workspace glob limits and invalidate old artifact facts.
   * @param mapFile Debug map published atomically with a successful output.
   * @param sourceRoot Root used to resolve portable source paths.
   */
  buildCompleted(mapFile, sourceRoot) {
    const file = path.resolve(mapFile);
    for (const [previous, roots] of this.#extraMaps) {
      if (roots.includes(sourceRoot)) {
        this.#extraMaps.delete(previous);
        this.#currentConfigurationMaps?.delete(previous);
      }
    }
    this.#currentConfigurationMaps?.add(file);
    this.#extraMaps.set(file, [sourceRoot]);
    while (this.#extraMaps.size > 16) {
      const oldest = this.#extraMaps.keys().next().value;
      this.#extraMaps.delete(oldest);
      this.#currentConfigurationMaps?.delete(oldest);
    }
    this.invalidate();
  }
  /** Hide artifacts produced under previous target/include/options settings until a successful build. */
  configurationChanged() {
    this.#currentConfigurationMaps = /* @__PURE__ */ new Set();
    this.invalidate();
  }
  /** Any changed dependency can alter layout elsewhere in the root; invalidate the whole snapshot. */
  invalidate() {
    ++this.#epoch;
    this.#artifacts = void 0;
    this.#projects = void 0;
    this.#summaries.clear();
    this.#details.clear();
    this.#pending.clear();
  }
  /**
   * Ignore unrelated filesystem churn; discovery changes still invalidate the candidate list.
   * @param file Changed absolute file path.
   * @returns Whether this file can invalidate known source facts or map discovery.
   */
  tracks(file) {
    return this.#trackedFiles.has(path.resolve(file)) || DEBUG_MAP_FILE_SUFFIX.test(file);
  }
  /** Worker responses publish dependency paths so the UI watcher can invalidate without reading maps. */
  trackedFiles() {
    return [...this.#trackedFiles];
  }
  /** Advances only when a complete current discovery snapshot replaces the watched dependency set. */
  trackedRevision() {
    return this.#trackedRevision;
  }
  /**
   * Coalesce identical work while allowing newer generations to replace invalidated requests.
   * @param key Complete artifact/project, range, and request identity.
   * @param operation Deferred host request.
   * @returns Shared result; rejection removes the in-flight entry for retry.
   */
  async #request(key, operation) {
    const existing = this.#pending.get(key);
    if (existing) {
      return existing;
    }
    const pending2 = operation();
    this.#pending.set(key, pending2);
    try {
      return await pending2;
    } finally {
      if (this.#pending.get(key) === pending2) {
        this.#pending.delete(key);
      }
    }
  }
  async #loadArtifacts(dirtyFiles) {
    const epoch = this.#epoch;
    const tracked = /* @__PURE__ */ new Set();
    const discovered = await this.host.discoverMaps();
    const candidates = new Map(
      discovered.map((entry) => [path.resolve(entry.file), entry.sourceRoots])
    );
    for (const [file, roots] of this.#extraMaps) {
      candidates.set(file, roots);
    }
    const artifacts = [];
    const rejected = [];
    const seen = /* @__PURE__ */ new Set();
    for (const [file, roots] of candidates) {
      if (epoch !== this.#epoch) {
        return { artifacts: [], rejected: [] };
      }
      const sourceFiles = /* @__PURE__ */ new Set();
      const reasons = [];
      const reject = (reason) => {
        reasons.push(reason);
      };
      if (this.#currentConfigurationMaps && !this.#currentConfigurationMaps.has(file)) {
        rejected.push({
          file,
          sources: sourceFiles,
          reasons: ["Build settings changed. Run Build Binary to refresh this map."]
        });
        continue;
      }
      try {
        tracked.add(file);
        const parsed = await readStoredDebugMap(file);
        if (!isStoredDebugMap(parsed)) {
          throw new Error(
            "Debug map is not an object with fingerprint, output, sources, and ranges."
          );
        }
        const errors = validateDebugMap(parsed);
        if (errors.length || !isAcceptedDebugMap(parsed)) {
          reject(`Invalid debug map: ${errors.join("; ")}`);
          continue;
        }
        const map = parsed;
        const resolutionRoots = [.../* @__PURE__ */ new Set([path.dirname(file), ...roots])].toSorted(
          (a, b) => Number(file.startsWith(path.resolve(b) + path.sep)) - Number(file.startsWith(path.resolve(a) + path.sep)) || b.length - a.length
        );
        const sources = /* @__PURE__ */ new Map();
        for (const source of map.sources) {
          if (epoch !== this.#epoch) {
            return { artifacts: [], rejected: [] };
          }
          const paths = path.isAbsolute(source.path) ? [source.path] : resolutionRoots.map((root) => path.resolve(root, source.path));
          for (const candidate of paths) {
            sourceFiles.add(candidate);
            tracked.add(candidate);
          }
        }
        let current = true;
        for (const source of map.sources) {
          if (epoch !== this.#epoch) {
            return { artifacts: [], rejected: [] };
          }
          const paths = path.isAbsolute(source.path) ? [source.path] : [...new Set(resolutionRoots.map((root) => path.resolve(root, source.path)))];
          let resolved;
          let failure = `Source missing or unreadable: ${source.path}. Searched: ${paths.join(", ")}.`;
          for (const candidate of paths) {
            tracked.add(candidate);
            try {
              const metadata = await (0, import_promises.stat)(candidate);
              if (!metadata.isFile()) {
                continue;
              }
              if (dirtyFiles.has(candidate)) {
                failure = `Unsaved dependency: ${candidate}. Save it and run Build Binary.`;
                break;
              }
              if (metadata.size !== source.size) {
                failure = `Source differs from build: ${candidate} (${metadata.size} bytes; expected ${source.size}). Run Build Binary after saving source.`;
                break;
              }
              const actualHash = hash(await (0, import_promises.readFile)(candidate));
              if (actualHash === source.sha256) {
                resolved = candidate;
                break;
              }
              failure = `Source differs from build: ${candidate} (SHA-256 ${actualHash}; expected ${source.sha256}). Run Build Binary after saving source.`;
              break;
            } catch {
            }
          }
          if (!resolved) {
            current = false;
            reject(failure);
            continue;
          }
          sources.set(source.id, resolved);
        }
        if (!current) {
          continue;
        }
        const sourceIdentity = `${map.fingerprint.value}:${JSON.stringify([...sources])}`;
        if (seen.has(sourceIdentity)) {
          continue;
        }
        let output;
        const outputFile = file.replace(DEBUG_MAP_FILE_SUFFIX, "");
        if (outputFile !== file) {
          tracked.add(outputFile);
          try {
            const handle = await (0, import_promises.open)(outputFile, import_promises.constants.O_RDONLY);
            let metadata;
            let bytes;
            try {
              metadata = await handle.stat();
              bytes = await handle.readFile();
            } finally {
              await handle.close();
            }
            if (bytes.length === map.output.size && hash(bytes) === map.output.sha256) {
              output = {
                file: outputFile,
                size: bytes.length,
                dev: metadata.dev,
                ino: metadata.ino,
                mtimeMs: metadata.mtimeMs
              };
            } else {
              reject(
                `Output differs from build map: ${outputFile}. Run Build Binary to publish a matching output and map.`
              );
              continue;
            }
          } catch {
          }
        }
        const lines = /* @__PURE__ */ new Map();
        const indexLine = (record) => {
          const source = sources.get(record.sourceId);
          if (!source) {
            return;
          }
          let byLine = lines.get(source);
          if (!byLine) {
            byLine = /* @__PURE__ */ new Map();
            lines.set(source, byLine);
          }
          let entries = byLine.get(record.line);
          if (!entries) {
            entries = [];
            byLine.set(record.line, entries);
          }
          entries.push(record);
        };
        map.ranges.forEach(indexLine);
        map.labels?.forEach(indexLine);
        const instructions = /* @__PURE__ */ new Map();
        for (const instruction of map.instructions ?? []) {
          const key = `${instruction.sourceId}:${instruction.line}`;
          const entries = instructions.get(key) ?? [];
          entries.push(instruction);
          instructions.set(key, entries);
        }
        const { fingerprint, output: outputIdentity, target } = map;
        artifacts.push({
          file,
          map: { fingerprint, output: outputIdentity, target },
          output,
          sources,
          lines,
          instructions
        });
        seen.add(sourceIdentity);
      } catch (error) {
        reject(`Cannot load build map: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        if (reasons.length) {
          rejected.push({ file, sources: sourceFiles, reasons });
        }
      }
    }
    if (epoch !== this.#epoch) {
      return { artifacts: [], rejected: [] };
    }
    this.#trackedFiles.clear();
    for (const file of tracked) {
      this.#trackedFiles.add(file);
    }
    this.#trackedRevision++;
    return { artifacts, rejected };
  }
  /**
   * Explain snapshot rejection for one editor, including failures in another build dependency.
   * Reuses asynchronous validation; it never builds or changes source files.
   * @param file Absolute source filename.
   * @param dirtyFiles Current unsaved dependencies.
   * @returns Actionable reasons, or an empty list for a current map.
   */
  async diagnostics(file, dirtyFiles) {
    if (this.#currentConfigurationMaps?.size === 0) {
      return ["Build settings changed. Run Build Binary to refresh inline source information."];
    }
    const snapshot = await (this.#artifacts ??= this.#loadArtifacts(dirtyFiles));
    const source = path.resolve(file);
    const matching = snapshot.artifacts.filter(
      (artifact) => [...artifact.sources.values()].includes(source)
    );
    const dirty = matching.flatMap(
      (artifact) => [...artifact.sources.values()].filter((name) => dirtyFiles.has(name))
    );
    if (dirty.length) {
      return [...new Set(dirty)].map(
        (name) => `Unsaved dependency: ${name}. Save it and run Build Binary.`
      );
    }
    if (matching.length) {
      if (matching.every((artifact) => !artifact.output)) {
        const projects = await (this.#projects ??= this.host.projects());
        const validated = matching.some(
          (artifact) => projects.some(
            ({ manifest }) => manifest.target === artifact.map.target && manifest.rom.contentSha256 === artifact.map.output.sha256 && manifest.rom.contentSize === artifact.map.output.size
          )
        );
        if (!validated) {
          return [
            "Build output is missing and no analysis project matches the map's ROM identity. Run Build Binary."
          ];
        }
      }
      return [];
    }
    const relevant = snapshot.rejected.filter((entry) => entry.sources.has(source));
    const rejected = relevant.length ? relevant : snapshot.rejected;
    return [
      "No current build map covers this file. Run Build Binary; a changed dependency suppresses information for the entire build.",
      ...rejected.flatMap((entry) => entry.reasons.map((reason) => `${entry.file}: ${reason}`))
    ];
  }
  /**
   * Query current visible/hovered lines. Dirty dependencies suppress the complete artifact, even
   * if its saved files still hash correctly. Neither hovering nor scrolling starts a build.
   * @param file Absolute source filename.
   * @param visible Inclusive one-based source-line intervals.
   * @param requirements Selected fields' provider needs.
   * @param dirtyFiles Unsaved source/dependency paths to suppress.
   * @returns Current facts grouped by source line.
   */
  async lines(file, visible, requirements, dirtyFiles) {
    if (this.#currentConfigurationMaps?.size === 0) {
      return /* @__PURE__ */ new Map();
    }
    const epoch = this.#epoch;
    const { artifacts } = await (this.#artifacts ??= this.#loadArtifacts(dirtyFiles));
    const result = /* @__PURE__ */ new Map();
    if (epoch !== this.#epoch) {
      return result;
    }
    let projects = [];
    if (requirements.counts || requirements.state || artifacts.some((artifact) => !artifact.output)) {
      projects = await (this.#projects ??= this.host.projects());
    }
    if (epoch !== this.#epoch) {
      return result;
    }
    for (const artifact of artifacts) {
      if ([...artifact.sources.values()].some((source) => dirtyFiles.has(source))) {
        continue;
      }
      const byLine = artifact.lines.get(path.resolve(file));
      if (!byLine) {
        continue;
      }
      const lines = /* @__PURE__ */ new Map();
      const ranges = [];
      let remaining = 2e3;
      for (const [line, records] of byLine) {
        if (!visible.some((range) => line >= range.start && line <= range.end)) {
          continue;
        }
        const row = { ranges: [], labels: [] };
        for (const record of records) {
          if ("start" in record) {
            ranges.push(record);
            row.ranges.push(record);
          } else {
            row.labels.push(record);
          }
          if (--remaining === 0) {
            break;
          }
        }
        lines.set(line, row);
        if (!remaining) {
          break;
        }
      }
      if (!lines.size) {
        continue;
      }
      const matching = projects.filter(
        ({ manifest }) => manifest.target === artifact.map.target && manifest.rom.contentSha256 === artifact.map.output.sha256 && manifest.rom.contentSize === artifact.map.output.size
      );
      if (!artifact.output && !matching.length) {
        continue;
      }
      let snippets;
      if (requirements.bytes && artifact.output && ranges.length) {
        snippets = await readOutputSnippets(artifact.output, ranges);
        if (epoch !== this.#epoch) {
          return /* @__PURE__ */ new Map();
        }
        if (!snippets) {
          this.invalidate();
          return /* @__PURE__ */ new Map();
        }
      }
      const contexts = matching.length ? matching : [void 0];
      for (const project of contexts) {
        const identity = `${project?.directory ?? "build"}:${artifact.file}:${artifact.map.fingerprint.value}`;
        const summaryKey = (range) => `${identity}:${rangeKey(range)}`;
        if (project && requirements.counts) {
          const missing = ranges.filter((range) => !this.#summaries.has(summaryKey(range)));
          if (missing.length) {
            const rows = await this.#request(
              `${identity}:counts:${JSON.stringify(missing)}`,
              () => this.host.request(project.directory, "annotationSummary", { ranges: missing })
            );
            if (!Array.isArray(rows) || !rows.every(isExecutionSummaryRow)) {
              throw new Error("Analysis execution summary is unavailable.");
            }
            if (epoch !== this.#epoch) {
              return /* @__PURE__ */ new Map();
            }
            for (const row of rows) {
              if (missing[row.rangeIndex]) {
                this.#summaries.set(summaryKey(missing[row.rangeIndex]), row);
              }
            }
          }
        }
        if (project && requirements.state) {
          const missing = ranges.filter((range) => !this.#details.has(summaryKey(range)));
          if (missing.length) {
            const rows = await this.#request(
              `${identity}:details:${JSON.stringify(missing)}`,
              () => this.host.request(project.directory, "annotations", { ranges: missing })
            );
            if (!Array.isArray(rows) || !rows.every(isAnnotationRow)) {
              throw new Error("Analysis annotations are unavailable.");
            }
            if (epoch !== this.#epoch) {
              return /* @__PURE__ */ new Map();
            }
            for (const range of missing) {
              this.#details.set(
                summaryKey(range),
                rows.filter((row) => row.line === range.line).map((row) => row.annotation)
              );
            }
          }
        }
        const fileSpaces = project?.manifest.addressSpaces.filter((space) => space.kind === "file").map((space) => space.id) ?? ["output.file"];
        for (const [line, row] of lines) {
          const entries = [
            ...new Map(row.ranges.map((range) => [rangeKey(range), range])).values()
          ];
          const locations = /* @__PURE__ */ new Map();
          let limited = false;
          const annotations = /* @__PURE__ */ new Map();
          const spans = /* @__PURE__ */ new Map();
          const addLocation = (addressSpace, address, offset) => {
            if (offset !== void 0) {
              for (const fileSpace of fileSpaces) {
                locations.set(`${fileSpace}:${offset}`, {
                  addressSpace: fileSpace,
                  address: offset,
                  file: true
                });
              }
            }
            locations.set(`${addressSpace}:${address}`, {
              addressSpace,
              address,
              file: fileSpaces.includes(addressSpace)
            });
          };
          for (const label of row.labels) {
            addLocation(label.addressSpace, label.address, label.outputOffset);
          }
          for (const range of entries) {
            if (range.outputStart !== void 0 && range.outputEnd !== void 0) {
              spans.set(`${range.outputStart}:${range.outputEnd}`, {
                start: range.outputStart,
                end: range.outputEnd
              });
            }
            addLocation(range.addressSpace, range.start, range.outputStart);
          }
          for (const range of entries) {
            const summary = requirements.counts ? this.#summaries.get(summaryKey(range)) : void 0;
            limited ||= summary?.limited ?? false;
            for (const location of summary?.locations ?? []) {
              locations.set(`${location.addressSpace}:${location.address}`, {
                addressSpace: location.addressSpace,
                address: location.address,
                file: fileSpaces.includes(location.addressSpace),
                executionCount: location.executionCount
              });
            }
            if (requirements.state) {
              for (const annotation of this.#details.get(summaryKey(range)) ?? []) {
                annotations.set(annotation.id, annotation);
                limited ||= annotation.detailsLimited ?? false;
              }
            }
          }
          let outputSize = 0;
          const bytes = [];
          for (const span of spans.values()) {
            outputSize += span.end - span.start;
            for (const value of snippets?.get(`${span.start}:${span.end}`) ?? []) {
              if (bytes.length >= SNIPPET_BYTES) {
                break;
              }
              bytes.push(value);
            }
          }
          const instructions = entries.flatMap(
            (range) => artifact.instructions.get(`${range.sourceId}:${line}`) ?? []
          );
          const info = {
            identity,
            label: project?.directory ?? artifact.file.replace(DEBUG_MAP_FILE_SUFFIX, ""),
            ranges: entries,
            ...row.labels.length ? { labels: row.labels } : {},
            locations: [...locations.values()],
            instructions: [...new Set(instructions)],
            ...snippets && spans.size ? { bytes } : {},
            ...spans.size ? { outputSize } : {},
            ...requirements.state ? { annotations: [...annotations.values()] } : {},
            limited
          };
          const values = result.get(line) ?? [];
          values.push(info);
          result.set(line, values);
        }
      }
    }
    if (this.#summaries.size > 8192) {
      this.#summaries.clear();
    }
    if (this.#details.size > 2048) {
      this.#details.clear();
    }
    return result;
  }
};

// packages/vscode-extension/src/editor-info/worker.ts
if (!import_node_worker_threads.parentPort) {
  throw new Error("Source information worker needs its host message port.");
}
var port = import_node_worker_threads.parentPort;
var sequence = 0;
var pending = /* @__PURE__ */ new Map();
function isRecord4(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isStringSet(value) {
  if (!(value instanceof Set)) {
    return false;
  }
  for (const entry of value) {
    if (typeof entry !== "string") {
      return false;
    }
  }
  return true;
}
function isLineRange(value) {
  return isRecord4(value) && typeof value.start === "number" && typeof value.end === "number";
}
function isRequirements(value) {
  return isRecord4(value) && typeof value.counts === "boolean" && typeof value.bytes === "boolean" && typeof value.state === "boolean";
}
function isDiscoverMaps(value) {
  return Array.isArray(value) && value.every(
    (entry) => isRecord4(entry) && typeof entry.file === "string" && Array.isArray(entry.sourceRoots) && entry.sourceRoots.every((root) => typeof root === "string")
  );
}
function isEditorProjectManifest(value) {
  return isRecord4(value) && typeof value.target === "string" && isRecord4(value.rom) && typeof value.rom.contentSha256 === "string" && typeof value.rom.contentSize === "number" && Array.isArray(value.addressSpaces) && value.addressSpaces.every(
    (space) => isRecord4(space) && typeof space.id === "string" && typeof space.kind === "string"
  );
}
function isProjects(value) {
  return Array.isArray(value) && value.every(
    (entry) => isRecord4(entry) && typeof entry.directory === "string" && isEditorProjectManifest(entry.manifest)
  );
}
function host(method, args = []) {
  const id = ++sequence;
  return new Promise((resolve2, reject) => {
    pending.set(id, { resolve: resolve2, reject });
    port.postMessage({ type: "host", id, method, args });
  });
}
var provider = new EditorInformationProvider({
  discoverMaps: async () => {
    const value = await host("discoverMaps");
    if (!isDiscoverMaps(value)) {
      throw new Error("Invalid source information map discovery.");
    }
    return value;
  },
  projects: async () => {
    const value = await host("projects");
    if (!isProjects(value)) {
      throw new Error("Invalid source information projects.");
    }
    return value;
  },
  request: (...args) => host("request", args)
});
var publishedRevision = -1;
var handleMessage = async (message) => {
  if (message.type === "hostResult") {
    const request = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) {
      request?.reject(new Error(message.error));
    } else {
      request?.resolve(message.value);
    }
    return;
  }
  try {
    let value;
    switch (message.method) {
      case "invalidate":
        provider.invalidate();
        break;
      case "configurationChanged":
        provider.configurationChanged();
        break;
      case "buildCompleted":
        if (message.args.length !== 2 || typeof message.args[0] !== "string" || typeof message.args[1] !== "string") {
          throw new Error("Invalid buildCompleted arguments.");
        }
        provider.buildCompleted(message.args[0], message.args[1]);
        break;
      case "diagnostics":
        if (message.args.length !== 2 || typeof message.args[0] !== "string" || !isStringSet(message.args[1])) {
          throw new Error("Invalid diagnostics arguments.");
        }
        value = await provider.diagnostics(message.args[0], message.args[1]);
        break;
      case "lines":
        if (message.args.length !== 4 || typeof message.args[0] !== "string" || !Array.isArray(message.args[1]) || !message.args[1].every(isLineRange) || !isRequirements(message.args[2]) || !isStringSet(message.args[3])) {
          throw new Error("Invalid lines arguments.");
        }
        value = await provider.lines(
          message.args[0],
          message.args[1],
          message.args[2],
          message.args[3]
        );
        break;
      default:
        throw new Error("Unknown source information operation.");
    }
    if (message.type === "query") {
      let tracked;
      if (publishedRevision !== provider.trackedRevision()) {
        publishedRevision = provider.trackedRevision();
        tracked = provider.trackedFiles();
      }
      port.postMessage({ type: "result", id: message.id, value, tracked });
    }
  } catch (error) {
    if (message.type === "query") {
      port.postMessage({ type: "result", id: message.id, error: String(error) });
    } else {
      port.postMessage({ type: "failure", error: String(error) });
    }
  }
};
port.on("message", (message) => {
  void handleMessage(message);
});
