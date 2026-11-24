import { createHash } from "node:crypto";
import { Uint8ArrayDecoderSource } from "@uttori/asm-core";
import { SuperFxDecoder } from "../architectures/superfx-decoder.js";
import { isSuperFxAltState } from "../architectures/superfx-spec.js";
const decoder = new SuperFxDecoder();
/** Decode only consumed bytes. Looking ahead into ROM could fuse two separately executed selectors. */
export function decodeCapturedSuperFx(bytes, address, state) {
    const { alt, sourceRegister, destinationRegister } = state;
    if (typeof alt !== "number" ||
        !isSuperFxAltState(alt) ||
        typeof sourceRegister !== "number" ||
        typeof destinationRegister !== "number") {
        return undefined;
    }
    const decodeState = {
        alt,
        sourceRegister,
        destinationRegister,
        programBank: address >>> 16,
    };
    const decoded = decoder.decode({
        source: new Uint8ArrayDecoderSource(Uint8Array.from(bytes)),
        offset: 0,
        logicalAddress: address,
        state: decodeState,
    });
    return decoded.kind === "instruction" && decoded.instruction.size === bytes.length
        ? decoded.instruction
        : undefined;
}
/** Keep runtime variants as GSU sites. Grant a cartridge extent only for consecutive, matching physical fetches. */
export function analyzeSuperFxRuntimeCode(rom, runtime) {
    const nodes = new Map();
    const original = rom.bytes();
    for (const sample of runtime) {
        if (sample.kind !== "runtime-instruction" ||
            sample.architecture !== "snes.superfx" ||
            sample.addressSpace !== "snes.superfx.bus") {
            continue;
        }
        const { sfr, sourceRegister, destinationRegister } = sample.state;
        if (typeof sfr !== "number") {
            continue;
        }
        const incomingState = {
            alt: (sfr >>> 8) & 3,
            with: (sfr >>> 12) & 1,
            sourceRegister,
            destinationRegister,
        };
        const instruction = decodeCapturedSuperFx(sample.bytes, sample.address, incomingState);
        if (!instruction) {
            continue;
        }
        const origins = sample.bytes.map((_, i) => sample.state["origin" + i]);
        const start = origins[0];
        const backed = typeof start === "number" &&
            start >= 0 &&
            start + sample.bytes.length <= original.length &&
            sample.bytes.every((value, i) => origins[i] === start + i && original[start + i] === value);
        const variant = createHash("sha256")
            .update(JSON.stringify([sample.address, sample.bytes, incomingState, origins]))
            .digest("hex")
            .slice(0, 24);
        const id = "runtime:code:gsu:" + variant;
        const previous = nodes.get(id);
        if (previous) {
            nodes.set(id, {
                ...previous,
                evidence: [...new Set([...previous.evidence, ...sample.evidence])].toSorted(),
            });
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
            context: [],
            incomingState,
            outgoingState: {},
            effectiveAddresses: [],
            entryPoint: "captured:" + sample.evidence[0],
            evidencePath: [id],
            evidence: sample.evidence,
        });
    }
    return [...nodes.values()];
}
//# sourceMappingURL=superfx-runtime-code.js.map