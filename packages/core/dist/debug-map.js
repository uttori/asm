import { createHash } from "node:crypto";
import path from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { createGzip, gunzip } from "node:zlib";
import { canonicalJson } from "./canonical-json.js";
/** Format discriminator written into every serialized debug map payload. */
export const DEBUG_MAP_FORMAT = "uttori-asm-debug-map";
/** Schema version bumped when required debug-map fields change shape. */
export const DEBUG_MAP_SCHEMA_VERSION = 1;
/** Conventional binary sidecars, including plain JSON from earlier builds. */
export const DEBUG_MAP_FILE_SUFFIX = /\.debug\.json(?:\.gz)?$/;
/** Computes a lowercase hex SHA-256 digest for strings or byte payloads. */
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
/**
 * Encode top-level tables in batches so fingerprinting and publication share the same v1 bytes.
 * @yields Consecutive fragments of canonical JSON, including its final newline.
 */
export function* serializeDebugMap(payload) {
    // Object enumeration preserves JSON.stringify's numeric-key ordering after the locale sort.
    const sorted = Object.fromEntries(Object.entries(payload).toSorted(([a], [b]) => a.localeCompare(b)));
    yield "{";
    let separator = "\n";
    for (const [key, value] of Object.entries(sorted)) {
        if (!Array.isArray(value) || value.length === 0) {
            const property = canonicalJson({ [key]: value }).slice(2, -3);
            if (property) {
                yield separator + property;
                separator = ",\n";
            }
            continue;
        }
        const property = `  ${JSON.stringify(key)}: [\n`;
        yield separator + property;
        // Serialize in the property's actual nesting level, then strip the object and array wrapper.
        for (let start = 0; start < value.length; start += 1024) {
            const elements = canonicalJson({ [key]: value.slice(start, start + 1024) }).slice("{\n".length + property.length, -"\n  ]\n}\n".length);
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
/**
 * Stream one gzip member with backpressure while preserving the canonical JSON bytes.
 * @yields Compressed chunks as the consumer requests them, after destination checks have passed.
 */
export async function* gzipDebugMap(chunks) {
    const compressed = Readable.from(chunks, {
        objectMode: false,
    }).compose(createGzip());
    yield* compressed;
}
const decompress = promisify(gunzip);
/** Decode either sidecar encoding. An inspection budget applies to the expanded JSON as well. */
export async function parseDebugMapBytes(bytes, maxBytes) {
    if (maxBytes !== undefined && bytes.byteLength > maxBytes) {
        throw new Error("Debug map exceeds its inspection budget.");
    }
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // Detect the gzip signature so explicit paths and older plain JSON maps both work.
    const json = buffer[0] === 0x1f && buffer[1] === 0x8b
        ? await decompress(buffer, { maxOutputLength: maxBytes })
        : buffer;
    return JSON.parse(json.toString("utf8"));
}
/** The fingerprint excludes its own property and uses the same byte encoding as publication. */
function debugMapFingerprint(payload) {
    const hash = createHash("sha256");
    for (const chunk of serializeDebugMap(payload)) {
        hash.update(chunk);
    }
    return hash.digest("hex");
}
/**
 * Creates a deterministic debug map whose fingerprint covers every field except itself.
 * @param options Output and mapping inputs.
 * @returns Fingerprinted debug map.
 */
export const createDebugMap = (options) => {
    const sourceRoot = path.resolve(options.sourceRoot ?? process.cwd());
    const entries = options.mapping.fileList
        .map((entry, originalId) => {
        const absolute = path.resolve(entry.name);
        const relative = path.relative(sourceRoot, absolute);
        // Keep external sources absolute and normalize separators for portable debug maps.
        const portable = relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative : absolute;
        return { entry, originalId, portable: portable.split(path.sep).join("/") };
    })
        .toSorted((left, right) => left.portable.localeCompare(right.portable));
    const sourceIdByOriginal = new Map();
    const sources = entries.map(({ entry, originalId, portable }, id) => {
        sourceIdByOriginal.set(originalId, id);
        const kind = options.dependencyKinds?.get(entry.name);
        return Object.assign({}, {
            id,
            path: portable,
            size: entry.size,
            crc32: entry.crc,
            sha256: entry.sha256,
        }, kind ? { kind } : {});
    });
    const ranges = options.mapping.ranges
        .map(({ fileIdx, ...range }) => ({ ...range, sourceId: sourceIdByOriginal.get(fileIdx) ?? -1 }))
        .filter((range) => range.sourceId >= 0)
        .toSorted((left, right) => left.addressSpace.localeCompare(right.addressSpace) ||
        left.architecture.localeCompare(right.architecture) ||
        left.start - right.start ||
        left.end - right.end ||
        left.sourceId - right.sourceId ||
        left.line - right.line);
    const payload = {
        format: DEBUG_MAP_FORMAT,
        schemaVersion: DEBUG_MAP_SCHEMA_VERSION,
        target: options.target,
        output: { size: options.output.length, sha256: sha256(options.output) },
        sources,
        ranges,
        ...(options.mapping.labels.length
            ? {
                labels: options.mapping.labels
                    .map(({ fileIdx, ...label }) => ({
                    ...label,
                    sourceId: sourceIdByOriginal.get(fileIdx) ?? -1,
                }))
                    .filter((label) => label.sourceId >= 0),
            }
            : {}),
        ...(options.mapping.instructions.length
            ? {
                instructions: options.mapping.instructions
                    .map(({ fileIdx, ...entry }) => ({
                    ...entry,
                    sourceId: sourceIdByOriginal.get(fileIdx) ?? -1,
                }))
                    .filter((entry) => entry.sourceId >= 0),
            }
            : {}),
        ...(options.mapping.structFields.length
            ? {
                fields: options.mapping.structFields
                    .map(({ fileIdx, ...field }) => ({
                    ...field,
                    sourceId: sourceIdByOriginal.get(fileIdx) ?? -1,
                }))
                    .filter((field) => field.sourceId >= 0),
            }
            : {}),
        ...(options.mapping.assets.length
            ? {
                assets: options.mapping.assets
                    .map(({ fileIdx, assetFileIdx, ...entry }) => ({
                    ...entry,
                    sourceId: sourceIdByOriginal.get(fileIdx) ?? -1,
                    assetSourceId: sourceIdByOriginal.get(assetFileIdx) ?? -1,
                }))
                    .filter((entry) => entry.sourceId >= 0 && entry.assetSourceId >= 0),
            }
            : {}),
    };
    return {
        ...payload,
        fingerprint: { algorithm: "sha256", value: debugMapFingerprint(payload) },
    };
};
/**
 * Recomputes the content fingerprint and output hash for stale-map detection.
 * @param map Debug map to validate. Format fields are checked here.
 * @param output Optional exact output bytes.
 * @returns Validation issues.
 */
export const validateDebugMap = (map, output) => {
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
/**
 * Resolves a logical runtime address, falling back to an output offset for mirrors.
 * @param map Debug map.
 * @param addressSpace Address-space id.
 * @param address Logical address.
 * @param options Filters and mirror identity.
 * @returns Matching ranges.
 */
export const debugMapRangesForAddress = (map, addressSpace, address, options = {}) => map.ranges.filter((range) => {
    // Drop other CPUs when the caller names one (e.g. 65816 vs SPC700).
    if (options.architecture !== undefined && range.architecture !== options.architecture) {
        return false;
    }
    // Direct hit: logical address sits in this range's half-open [start, end) in the requested space.
    if (range.addressSpace === addressSpace && range.start <= address && address < range.end) {
        return true;
    }
    // Mirror fallback: same ROM bytes at a different bus address, matched by output offset
    // (e.g. $008000 vs $808000 both mapping to file offset 0). Unmapped ranges have no output span.
    return (options.outputOffset !== undefined &&
        range.outputStart !== undefined &&
        range.outputEnd !== undefined &&
        range.outputStart <= options.outputOffset &&
        options.outputOffset < range.outputEnd);
});
/**
 * Resolves one-based source lines to all matching logical ranges.
 * @param map Debug map.
 * @param sourcePath Source path.
 * @param line One-based line.
 * @param architecture Optional architecture filter.
 * @returns Matching logical ranges.
 */
export const debugMapRangesForSource = (map, sourcePath, line, architecture) => {
    const normalized = sourcePath.split(path.sep).join("/");
    const sourceIds = new Set(map.sources
        .filter((source) => source.path === normalized || normalized.endsWith(`/${source.path}`))
        .map((source) => source.id));
    return map.ranges.filter((range) => sourceIds.has(range.sourceId) &&
        range.line === line &&
        (architecture === undefined || range.architecture === architecture));
};
//# sourceMappingURL=debug-map.js.map