import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { captureU64, DEVICE_ASSET_ROW_BYTES, verifyDeviceAssetDescriptor } from "#capture";
import { isRecord } from "../model/record-shape.js";
import { RomImage } from "../model/rom-image.js";
const unknown = 0xffff_ffff;
const maxExamples = 64;
const maxDetails = 256;
// Keep ROM extraction bounded even when one session traverses the entire cartridge.
const maxCompressedAssetBytes = 4 * 1024 * 1024;
/** On-disk event tags for the little-endian device-assets.bin format. */
const AssetEvent = {
    Sdd1Begin: 1,
    SpcTable: 2,
    TableByte: 3,
    SpcBegin: 4,
    Input: 5,
    Output: 6,
    Destination: 7,
    KeyOn: 8,
    EndPointer: 9,
    BrrPair: 10,
};
/** Require a keyed object before interpreting fields from the capture manifest. */
function record(value) {
    if (!isRecord(value)) {
        throw new Error("Invalid device asset metadata.");
    }
    return value;
}
/** Abort the import if a row contradicts its format or previously observed state. */
function requireRow(ok) {
    if (!ok) {
        throw new Error("Invalid SNES device asset row.");
    }
}
/** Reduce an authenticated native window to bounded transfer and playback examples. The original stream is disposable. */
export async function readDeviceAssets(directory, manifestValue, romFile, maxBytes, signal) {
    const manifest = record(manifestValue), files = record(manifest.files);
    const boundaries = record(manifest.boundaries);
    const artifact = record(files["device-assets.bin"]);
    verifyDeviceAssetDescriptor(manifest.scope, artifact.bytes, boundaries.deviceAssetRows);
    if (typeof artifact.bytes !== "number" ||
        artifact.bytes > maxBytes ||
        typeof artifact.sha256 !== "string" ||
        !/^[\da-f]{64}$/.test(artifact.sha256)) {
        throw new Error("Invalid device asset artifact.");
    }
    const rom = RomImage.load(romFile);
    if (rom.identity.contentSha256 !== manifest.romContentSha256) {
        throw new Error("Device asset ROM identity mismatch.");
    }
    const start = record(boundaries.start), end = record(boundaries.end);
    let clock = captureU64(start.masterClock), ordinal = captureU64(start.instructionOrdinal);
    const endClock = captureU64(end.masterClock), endOrdinal = captureU64(end.instructionOrdinal);
    requireRow(clock <= endClock && ordinal <= endOrdinal);
    const transfers = [], playbacks = [];
    const assetFiles = new Map();
    let transferCount = 0, keyOns = 0, unretainedOutputBytes = 0;
    let active, outputHash = createHash("sha256");
    let table;
    let pendingDma;
    const voices = Array.from({ length: 8 }, () => ({ address: 0, bytes: [] }));
    /** Rows from windows opened mid-transfer remain unattributed until a new decoder initialization. */
    function begin(chip, source) {
        if (active) {
            active.outputSha256 = outputHash.digest("hex");
        }
        pendingDma = undefined;
        transferCount++;
        if (transfers.length === maxExamples) {
            return undefined;
        }
        outputHash = createHash("sha256");
        const next = {
            chip,
            source,
            clock: String(clock),
            ordinal: String(ordinal),
            inputRanges: [],
            inputRangesClipped: false,
            inputReads: 0,
            unmappedReads: 0,
            outputBytes: 0,
            outputPrefix: [],
            outputSha256: "",
            destinations: {},
        };
        transfers.push(next);
        return next;
    }
    function observe(row, pos) {
        const time = row.readBigUInt64LE(pos), order = row.readBigUInt64LE(pos + 8);
        requireRow(time >= clock && time <= endClock && order >= ordinal && order <= endOrdinal);
        clock = time;
        ordinal = order;
        const kind = row[pos + 16], a = row.readUInt32LE(pos + 17), b = row.readUInt32LE(pos + 21);
        const c = row.readUInt32LE(pos + 25), d = row.readUInt32LE(pos + 29);
        switch (kind) {
            case AssetEvent.Sdd1Begin: {
                requireRow(a <= 0xffffff && b < 8 && c > 0 && c <= 65536);
                active = begin("sdd1", a);
                if (active) {
                    Object.assign(active, {
                        channel: b,
                        requestedBytes: c,
                        mapper: [...row.subarray(pos + 29, pos + 33)],
                    });
                }
                break;
            }
            case AssetEvent.SpcTable:
                requireRow(a <= 0x7fffff && b < 256 && !c && !d);
                table = { base: a, index: b, offsets: [], bytes: [] };
                break;
            case AssetEvent.TableByte:
            case AssetEvent.Input: {
                requireRow((a === 1 || a === 2) && c <= 255 && d <= 0xffffff);
                // An unmapped SPC7110 read supplies zero. It cannot justify an offset in the input ROM.
                requireRow(b === unknown ? a === 2 && c === 0 : rom.readByte(b) === c);
                if (kind === AssetEvent.TableByte) {
                    requireRow(a === 2 &&
                        !!table &&
                        table.bytes.length < 4 &&
                        d === table.base + table.index * 4 + table.bytes.length);
                    table.offsets.push(b === unknown ? null : b);
                    table.bytes.push(c);
                }
                else if (active) {
                    requireRow((a === 1) === (active.chip === "sdd1"));
                    active.inputReads++;
                    const last = active.inputRanges.at(-1);
                    if (b === unknown) {
                        active.unmappedReads++;
                    }
                    else if (last && b >= last.start && b <= last.end) {
                        last.end = Math.max(last.end, b + 1);
                    }
                    else if (active.inputRanges.length < maxDetails) {
                        active.inputRanges.push({ start: b, end: b + 1 });
                    }
                    else {
                        active.inputRangesClipped = true;
                    }
                }
                break;
            }
            case AssetEvent.SpcBegin: {
                requireRow(a <= 0x7fffff && b <= 2 && c <= 65535 && d <= 255);
                active = begin("spc7110", a);
                if (active) {
                    Object.assign(active, { mode: b, seekRows: c, stride: d });
                    if (table) {
                        // Only a latched four-byte entry can establish which selection the decoder used.
                        requireRow(table.bytes.length === 4 &&
                            (table.bytes[0] & 3) === b &&
                            (((table.bytes[1] & 0x7f) << 16) | (table.bytes[2] << 8) | table.bytes[3]) === a);
                        active.table = { ...table, offsets: [...table.offsets], bytes: [...table.bytes] };
                    }
                }
                break;
            }
            case AssetEvent.Output:
                requireRow((a === 1 || a === 2) && b <= 0xffffff && c <= 255 && (d === unknown || d <= 0xffffff));
                pendingDma = { chip: a, byte: c };
                if (!active) {
                    unretainedOutputBytes++;
                    break;
                }
                requireRow((a === 1) === (active.chip === "sdd1"));
                active.firstRead ??= { address: b, caller: d === unknown ? null : d, clock: String(clock) };
                active.outputBytes++;
                if (active.outputPrefix.length < 32) {
                    active.outputPrefix.push(c);
                }
                outputHash.update(row.subarray(pos + 25, pos + 26));
                break;
            case AssetEvent.Destination: {
                requireRow((a === 1 || a === 2) &&
                    b >= 0x2100 &&
                    b <= 0x21ff &&
                    c <= 255 &&
                    d < 8 &&
                    pendingDma?.chip === a &&
                    pendingDma.byte === c);
                if (active) {
                    const key = d + ":$" + b.toString(16);
                    active.destinations[key] = (active.destinations[key] ?? 0) + 1;
                }
                pendingDma = undefined;
                break;
            }
            case AssetEvent.KeyOn:
            case AssetEvent.EndPointer: {
                requireRow(a < 8 && b < 65536 && c < 256 && d < 65536);
                const voice = voices[a];
                if (kind === AssetEvent.KeyOn) {
                    keyOns++;
                    voice.bytes = [];
                    voice.playback = undefined;
                    voice.sampleBytes = undefined;
                    if (playbacks.length < maxExamples) {
                        voice.sampleBytes = [];
                        voice.playback = {
                            voice: a,
                            clock: String(clock),
                            directoryEntry: b,
                            sourceNumber: c,
                            startAddress: d,
                            endPointers: [],
                            endPointerReads: 0,
                            blocks: [],
                            completeBlocks: 0,
                            unstableBlocks: 0,
                        };
                        playbacks.push(voice.playback);
                    }
                }
                else if (voice.playback) {
                    voice.playback.endPointerReads++;
                    if (voice.playback.endPointers.length < maxDetails) {
                        voice.playback.endPointers.push({
                            entry: b,
                            address: d,
                            sourceNumber: c,
                            clock: String(clock),
                        });
                    }
                }
                break;
            }
            case AssetEvent.BrrPair: {
                requireRow(a < 8 && b < 65536 && [1, 3, 5, 7].includes(c) && d <= 0xffffff);
                const voice = voices[a], sample = voice.playback;
                if (!sample) {
                    break;
                }
                const header = d >>> 16;
                if (c === 1) {
                    if (voice.bytes.length) {
                        sample.unstableBlocks++;
                        voice.sampleBytes = undefined;
                    }
                    voice.address = b;
                    voice.bytes = [header];
                }
                // A changed header during the four decode clocks cannot describe one static nine-byte BRR block.
                if (voice.address !== b || voice.bytes.length !== c || voice.bytes[0] !== header) {
                    if (voice.bytes.length) {
                        sample.unstableBlocks++;
                    }
                    voice.bytes = [];
                    voice.sampleBytes = undefined;
                    break;
                }
                voice.bytes.push((d >>> 8) & 255, d & 255);
                if (c === 7) {
                    sample.completeBlocks++;
                    if (sample.blocks.length < maxDetails) {
                        sample.blocks.push({ address: b, hex: Buffer.from(voice.bytes).toString("hex") });
                    }
                    const observed = voice.sampleBytes;
                    if (observed) {
                        // ARAM may wrap or be overwritten. Abandon extraction on a gap or a second trip around RAM.
                        if (b !== ((sample.startAddress + observed.length) & 0xffff) ||
                            observed.length + 9 > 65536) {
                            voice.sampleBytes = undefined;
                        }
                        else {
                            observed.push(...voice.bytes);
                            if (header & 1) {
                                const bytes = Buffer.from(observed);
                                const sha256 = createHash("sha256").update(bytes).digest("hex");
                                const file = "brr/" + sha256 + ".brr";
                                assetFiles.set(file, bytes);
                                sample.asset = { file, bytes: bytes.length, sha256 };
                                voice.sampleBytes = undefined;
                            }
                        }
                    }
                    voice.bytes = [];
                }
                break;
            }
            default:
                throw new Error("Unknown SNES device asset row kind.");
        }
    }
    const fd = await open(path.join(directory, "device-assets.bin"), constants.O_RDONLY | constants.O_NOFOLLOW);
    const digest = createHash("sha256"), buffer = Buffer.allocUnsafe(DEVICE_ASSET_ROW_BYTES * 4096);
    try {
        const stat = await fd.stat();
        if (!stat.isFile() || stat.size !== artifact.bytes) {
            throw new Error("Device asset stream size mismatch.");
        }
        for (let offset = 0; offset < stat.size;) {
            signal?.throwIfAborted();
            const size = Math.min(buffer.length, stat.size - offset);
            for (let n = 0; n < size;) {
                const { bytesRead } = await fd.read(buffer, n, size - n, null);
                if (!bytesRead) {
                    throw new Error("Truncated device asset stream.");
                }
                n += bytesRead;
            }
            digest.update(buffer.subarray(0, size));
            for (let pos = 0; pos < size; pos += DEVICE_ASSET_ROW_BYTES) {
                observe(buffer, pos);
            }
            offset += size;
        }
        if ((await fd.stat()).size !== stat.size || digest.digest("hex") !== artifact.sha256) {
            throw new Error("Device asset stream hash mismatch.");
        }
    }
    finally {
        await fd.close();
    }
    if (active) {
        active.outputSha256 = outputHash.digest("hex");
    }
    let extractedBytes = 0;
    for (const transfer of transfers) {
        for (const range of transfer.inputRanges) {
            // Every byte in this half-open range was checked against the headerless ROM while reading the stream.
            const bytes = Buffer.from(rom.read(range.start, range.end - range.start));
            range.sha256 = createHash("sha256").update(bytes).digest("hex");
            const name = "compressed/" + range.sha256 + ".bin";
            if (assetFiles.has(name)) {
                range.file = name;
            }
            else if (extractedBytes + bytes.length <= maxCompressedAssetBytes) {
                assetFiles.set(name, bytes);
                range.file = name;
                extractedBytes += bytes.length;
            }
        }
    }
    return {
        assetFiles,
        report: {
            format: "uttori-snes-device-assets",
            version: 1,
            session: boundaries.session,
            romSha256: rom.identity.contentSha256,
            streamSha256: artifact.sha256,
            rows: boundaries.deviceAssetRows,
            transferCount,
            keyOns,
            unretainedOutputBytes,
            transfers,
            playbacks,
        },
    };
}
//# sourceMappingURL=device-assets.js.map