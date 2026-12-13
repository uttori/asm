import { createHash } from "node:crypto";
import { Uint8ArrayDecoderSource } from "#core";
import { Spc700Decoder } from "../architectures/spc700-decoder.js";
import { SPC700_ARAM_ADDRESS_SPACE } from "./spc700-address-space.js";
const decoder = new Spc700Decoder();
/** Use the executed ARAM PC for branch targets, even when the bytes came from cartridge ROM. */
export function decodeCapturedSpc700(bytes, address, directPage) {
    const decoded = decoder.decode({
        source: new Uint8ArrayDecoderSource(Uint8Array.from(bytes)),
        offset: 0,
        logicalAddress: address,
        state: { directPage },
    });
    if (decoded.kind === "instruction" && decoded.instruction.size === bytes.length) {
        return decoded.instruction;
    }
    return undefined;
}
/** Preserve IPL and writable-code versions. Only a complete observed upload can own cartridge bytes. */
export function analyzeSpc700RuntimeCode(rom, runtime) {
    const nodes = new Map();
    for (const sample of runtime) {
        if (sample.kind !== "runtime-instruction" ||
            sample.architecture !== "snes.spc700" ||
            sample.addressSpace !== SPC700_ARAM_ADDRESS_SPACE) {
            continue;
        }
        const { psw, ipl } = sample.state;
        if (typeof psw !== "number" || typeof ipl !== "number") {
            continue;
        }
        const directPage = psw & 0x20 ? 0x100 : 0;
        const instruction = decodeCapturedSpc700(sample.bytes, sample.address, directPage);
        if (!instruction) {
            continue;
        }
        const incomingState = { directPage, ipl };
        for (const [i] of sample.bytes.entries()) {
            for (const key of ["origin" + i, "generation" + i]) {
                const value = sample.state[key];
                if (typeof value === "number") {
                    incomingState[key] = value;
                }
            }
        }
        const start = incomingState.origin0;
        const backed = Number.isInteger(start) &&
            start >= 0 &&
            start + sample.bytes.length <= Math.min(rom.length, 0x1000000) &&
            sample.bytes.every((byte, i) => incomingState["origin" + i] === start + i &&
                incomingState["generation" + i] > 0 &&
                rom.readByte(start + i) === byte);
        // Write counters restart with each archive. A matching PC or generation alone cannot identify a routine.
        const id = "runtime:code:spc700:" +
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
            addressSpace: sample.addressSpace,
            ...(backed ? { fileOffset: start } : {}),
            bytes: sample.bytes,
            size: instruction.size,
            opcode: instruction.opcode,
            specificationId: instruction.specificationId,
            mnemonic: instruction.mnemonic,
            mode: instruction.mode,
            incomingState,
            outgoingState: {},
            context: [],
            effectiveAddresses: [],
            entryPoint: "captured:" + sample.evidence[0],
            evidencePath: [id],
            evidence: sample.evidence,
        });
    }
    return [...nodes.values()];
}
//# sourceMappingURL=spc700-runtime-code.js.map