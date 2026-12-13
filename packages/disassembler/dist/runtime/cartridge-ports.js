import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { captureU64, DSP1_PORT_ROW_BYTES, verifyDsp1PortDescriptor, verifySt018PortDescriptor, ST018_PORT_ROW_BYTES, ST018_STOCK_FIRMWARE, } from "#capture";
import { isRecord } from "../model/record-shape.js";
import { Dsp1Multiply } from "./dsp1-ports.js";
import { St018Checksum, validateSt018Row } from "./st018-ports.js";
/** Read a required record before using its fields to authenticate the stream. */
function object(value) {
    if (!isRecord(value)) {
        throw new Error("Invalid cartridge capture metadata.");
    }
    return value;
}
/** Open the optional native stream alongside its owning S-CPU ACT2. Rows stay in bounded buffers. */
export async function openCartridgePorts(file, maxBytes, isComplete) {
    const directory = file + ".context";
    const devices = await Promise.all(["dsp1", "st018"].map(async (chip) => {
        const name = chip + "-ports.bin";
        const ports = path.join(directory, name);
        const stat = await lstat(ports).catch((error) => {
            if (error.code !== "ENOENT") {
                throw error;
            }
        });
        return stat && { chip, name, ports, stat };
    }));
    const present = devices.filter((entry) => entry !== undefined);
    const device = present.at(0);
    if (!device || (isComplete && !(await isComplete()))) {
        return undefined;
    }
    // One S-CPU context can own only one cartridge port stream.
    if (present.length > 1) {
        throw new Error("Conflicting cartridge port streams.");
    }
    const { chip, name, ports, stat } = device;
    const st018 = chip === "st018";
    const width = st018 ? 4 : 3;
    const rowBytes = st018 ? ST018_PORT_ROW_BYTES : DSP1_PORT_ROW_BYTES;
    const readJson = async (filename) => {
        const entry = path.join(directory, filename);
        const info = await lstat(entry);
        if (!info.isFile() || info.size > 1048576) {
            throw new Error("Invalid cartridge capture metadata.");
        }
        const data = JSON.parse(await readFile(entry, "utf8"));
        return object(data);
    };
    const manifest = await readJson("manifest.json");
    const machine = await readJson("machine.json");
    const artifact = object(object(manifest.files)[name]);
    const boundaries = object(manifest.boundaries);
    const firmware = machine[chip + "Firmware"];
    const verify = st018 ? verifySt018PortDescriptor : verifyDsp1PortDescriptor;
    verify(firmware, manifest.scope, artifact.bytes, boundaries[chip + "PortRows"]);
    if (typeof firmware !== "string" ||
        !stat.isFile() ||
        stat.size > maxBytes ||
        stat.size !== artifact.bytes) {
        throw new Error("Invalid cartridge port stream.");
    }
    const start = captureU64(object(boundaries.start).masterClock), end = captureU64(object(boundaries.end).masterClock);
    const through = captureU64(object(boundaries.end).eventThrough);
    const hash = createHash("sha256"), command = new Dsp1Multiply();
    const checksum = st018 && firmware === ST018_STOCK_FIRMWARE ? new St018Checksum() : undefined;
    const buffer = Buffer.allocUnsafe(rowBytes * 1024);
    const fd = openSync(ports, constants.O_RDONLY | constants.O_NOFOLLOW);
    let finalOwnedClock;
    let consumed = 0, pos = 0, size = 0, previousClock = start, previousOrdinal = 0n;
    /** Only hash bytes consumed by this reader; the manifest binding is rechecked at publication. */
    const next = () => {
        if (pos < size) {
            return true;
        }
        if (consumed === stat.size) {
            return false;
        }
        size = Math.min(buffer.length, stat.size - consumed);
        for (let n = 0; n < size;) {
            const read = readSync(fd, buffer, n, size - n, null);
            if (!read) {
                throw new Error("Truncated cartridge port stream.");
            }
            n += read;
        }
        consumed += size;
        pos = 0;
        hash.update(buffer.subarray(0, size));
        return true;
    };
    return {
        /** Join sparse accesses to their exact ACT2 dispatch without retaining earlier chunks. */
        project(instructions) {
            if (finalOwnedClock !== undefined && finalOwnedClock > BigInt(instructions[0].cycle)) {
                throw new Error("Cartridge access extends past its owning instruction.");
            }
            finalOwnedClock = undefined;
            const details = instructions.map((entry) => entry.detail);
            const first = BigInt(instructions[0].ordinal), last = BigInt(instructions.at(-1).ordinal);
            while (next()) {
                const ordinal = buffer.readBigUInt64LE(pos + 8);
                if (ordinal > last) {
                    break;
                }
                const clock = buffer.readBigUInt64LE(pos), pc = buffer.readUIntLE(pos + 16, width);
                const address = buffer.readUIntLE(pos + 16 + width, width), value = buffer[pos + rowBytes - 3];
                const sr = buffer[pos + rowBytes - 2], flags = buffer[pos + rowBytes - 1];
                const owned = Boolean(flags & 4), index = Number(ordinal - first);
                // Reject ordinals before this chunk; Array#at would otherwise wrap a negative index.
                const instruction = index >= 0 ? instructions.at(index) : undefined;
                const successor = instructions.at(index + 1);
                if (clock < previousClock ||
                    clock > end ||
                    ordinal < previousOrdinal ||
                    ordinal > through ||
                    (st018
                        ? !validateSt018Row(pc, address, value, sr, flags)
                        : flags > 7 || (!owned && pc !== 0) || ((flags & 3) === 1 && value !== sr)) ||
                    (owned &&
                        (!instruction ||
                            instruction.address !== pc ||
                            clock < BigInt(instruction.cycle) ||
                            (successor && clock > BigInt(successor.cycle))))) {
                    throw new Error("Cartridge port row disagrees with the primary instruction window.");
                }
                const summary = st018
                    ? checksum?.observe(pc, address, value, sr, flags)
                    : command.observe(pc, value, sr, flags);
                if (owned) {
                    if (ordinal === last) {
                        finalOwnedClock = clock;
                    }
                    const detail = details[index], memory = detail.memoryAccesses ?? [];
                    // A single 65816 dispatch cannot perform this many CPU port transfers. Bound hostile inputs.
                    if (memory.length >= 16) {
                        throw new Error("Invalid cartridge access count for one instruction.");
                    }
                    const key = chip + "Ports";
                    const prior = detail.state[key] ?? "";
                    // Only owned S-CPU accesses enter the instruction projection, so their address always fits 24 bits.
                    const addrStart = pos + 16 + width;
                    const port = buffer.subarray(addrStart, addrStart + 3).toString("hex") +
                        buffer.subarray(pos + rowBytes - 3, pos + rowBytes).toString("hex");
                    details[index] = {
                        ...detail,
                        state: {
                            ...detail.state,
                            [chip + "Firmware"]: firmware,
                            [key]: String(prior) + port,
                            ...(summary ? { [st018 ? "st018Checksum" : "dsp1Multiply"]: summary } : {}),
                        },
                        memoryAccesses: [
                            ...memory,
                            {
                                addressSpace: "snes.cpu",
                                address,
                                access: flags & 2 ? "write" : "read",
                                value,
                                width: 1,
                                actor: "cpu",
                            },
                        ],
                    };
                }
                previousClock = clock;
                previousOrdinal = ordinal;
                pos += rowBytes;
            }
            return details;
        },
        /** Verify the consumed rows before the importer may publish any staged facts. */
        finish() {
            if (next() || fstatSync(fd).size !== consumed || hash.digest("hex") !== artifact.sha256) {
                throw new Error("Cartridge stream failed its terminal or digest check.");
            }
        },
        close() {
            closeSync(fd);
        },
    };
}
//# sourceMappingURL=cartridge-ports.js.map