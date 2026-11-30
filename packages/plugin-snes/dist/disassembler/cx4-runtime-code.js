import { createHash } from "node:crypto";
import { decodeCx4Word } from "../architectures/cx4.js";
/** The HG51B program address combines a 15-bit bank with an 8-bit word PC. */
export const CX4_PROGRAM_SPACE = "snes.cx4.program";
/** A program address counts words. Only the two physical cache-fill reads can identify a ROM extent. */
export function analyzeCx4RuntimeCode(rom, runtime) {
    const nodes = new Map();
    for (const sample of runtime) {
        if (sample.kind !== "runtime-instruction" ||
            sample.architecture !== "snes.cx4" ||
            sample.addressSpace !== CX4_PROGRAM_SPACE ||
            sample.bytes.length !== 2) {
            continue;
        }
        const { cachePage, fillBase, origin0, origin1, generation0, generation1, p } = sample.state;
        if (typeof p !== "number") {
            continue;
        }
        const incomingState = { cachePage, fillBase, origin0, origin1, generation0, generation1, p };
        const { instruction } = decodeCx4Word(sample.bytes[0] | (sample.bytes[1] << 8), sample.address, p);
        // A partially observed fill, an unknown byte or a ROM mismatch must stay cache-only.
        const backed = typeof origin0 === "number" &&
            origin0 >= 0 &&
            origin0 < 0xffffff &&
            origin1 === origin0 + 1 &&
            typeof generation0 === "number" &&
            generation0 > 0 &&
            generation0 === generation1 &&
            rom.readByte(origin0) === sample.bytes[0] &&
            rom.readByte(origin0 + 1) === sample.bytes[1];
        // Generation numbers restart at each capture. Include its evidence identity in the version key.
        const id = "runtime:code:cx4:" +
            createHash("sha256")
                .update(JSON.stringify([sample.evidence, sample.address, sample.bytes, incomingState]))
                .digest("hex")
                .slice(0, 24);
        if (nodes.has(id)) {
            continue;
        }
        nodes.set(id, {
            id,
            kind: "cfg-node",
            address: sample.address,
            addressSpace: CX4_PROGRAM_SPACE,
            ...(backed ? { fileOffset: origin0 } : {}),
            bytes: sample.bytes,
            size: 2,
            opcode: instruction.opcode,
            mnemonic: instruction.mnemonic,
            specificationId: instruction.specificationId,
            mode: instruction.mode,
            context: [],
            incomingState,
            outgoingState: {},
            effectiveAddresses: instruction.references.map(({ kind, address }) => ({
                kind,
                addressSpace: CX4_PROGRAM_SPACE,
                ...(address === undefined ? { indirect: true } : { address }),
            })),
            entryPoint: "captured:" + sample.evidence[0],
            evidencePath: [id],
            evidence: sample.evidence,
        });
    }
    return [...nodes.values()];
}
//# sourceMappingURL=cx4-runtime-code.js.map