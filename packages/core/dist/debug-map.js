import { createHash } from "node:crypto";
import path from "node:path";
import { canonicalJson } from "./canonical-json.js";
/** Format discriminator written into every serialized debug map payload. */
export const DEBUG_MAP_FORMAT = "uttori-asm-debug-map";
/** Schema version bumped when required debug-map fields change shape. */
export const DEBUG_MAP_SCHEMA_VERSION = 1;
/** Computes a lowercase hex SHA-256 digest for strings or byte payloads. */
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
/** Hash the v1 canonical JSON bytes without copying all debug-map tables into one string. */
function debugMapFingerprint(payload) {
    const hash = createHash("sha256");
    // Object enumeration preserves JSON.stringify's numeric-key ordering after the locale sort.
    const keys = Object.keys(Object.fromEntries(Object.keys(payload)
        .toSorted((a, b) => a.localeCompare(b))
        .map((key) => [key, true])));
    hash.update("{");
    let separator = "\n";
    for (const key of keys) {
        const value = payload[key];
        if (!Array.isArray(value) || value.length === 0) {
            const property = canonicalJson({ [key]: value }).slice(2, -3);
            if (property) {
                hash.update(separator).update(property);
                separator = ",\n";
            }
            continue;
        }
        hash.update(`${separator}  ${JSON.stringify(key)}: [\n`);
        // Each batch uses the same canonical escaping and key order as the original serializer.
        // Indent only structural LF characters. JSON strings can contain literal Unicode line separators.
        for (let start = 0; start < value.length; start += 1024) {
            const elements = canonicalJson(value.slice(start, start + 1024)).slice(2, -3);
            if (start > 0) {
                hash.update(",\n");
            }
            hash.update(`  ${elements.replaceAll("\n", "\n  ")}`);
        }
        hash.update("\n  ]");
        separator = ",\n";
    }
    return hash.update(`${separator === "\n" ? "" : "\n"}}\n`).digest("hex");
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