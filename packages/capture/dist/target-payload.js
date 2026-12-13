const snesLimits = {
    a: 65535,
    x: 65535,
    y: 65535,
    s: 65535,
    d: 65535,
    db: 255,
    pb: 255,
    pc: 65535,
    p: 255,
    e: 1,
};
const nesLimits = {
    a: 255,
    x: 255,
    y: 255,
    s: 255,
    p: 255,
    pc: 65535,
    mapper: 4,
    select: 7,
    prgMode: 1,
    chrMode: 1,
    ramEnabled: 1,
    ramWritable: 1,
    mirroring: 3,
    irqLatch: 255,
    irqEnabled: 1,
    r0: 255,
    r1: 255,
    r2: 255,
    r3: 255,
    r4: 255,
    r5: 255,
    r6: 255,
    r7: 255,
    prg0: 0xffffffff,
};
/** Accept only a non-negative integer no greater than `max`. */
const bounded = (value, max) => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max;
/** Validate and copy at the transport boundary; callers never retain an untrusted mutable input. */
export function readCaptureTargetPayload(codec, version, state) {
    if ((codec === "snes.sa1" && version === 1) || (codec === "snes.65816" && version === 2)) {
        if (!isSa1State(state, codec === "snes.65816")) {
            throw new Error("Invalid SA-1 mapped instruction state.");
        }
        const snapshot = Object.freeze({ ...state });
        if (codec === "snes.sa1") {
            return Object.freeze({ codec, version: 1, state: snapshot });
        }
        return Object.freeze({ codec, version: 2, state: snapshot });
    }
    if (version === 1 && codec === "snes.cx4") {
        const { cachePage, fillBase, p, flags, origin0, origin1, generation0, generation1 } = state;
        // Only a recorded fill generation can attribute a byte to a physical ROM origin.
        const validByte = (origin, generation) => origin === 0xffffffff || (generation > 0 && bounded(origin, 0xffffff));
        if (Object.keys(state).length !== 8 ||
            !bounded(cachePage, 1) ||
            !bounded(fillBase, 0xffffff) ||
            !bounded(p, 0x7fff) ||
            !bounded(flags, 0x1f) ||
            !bounded(generation0, 0xffffffff) ||
            !bounded(generation1, 0xffffffff) ||
            !validByte(origin0, generation0) ||
            !validByte(origin1, generation1)) {
            throw new Error("Invalid Cx4 cache instruction state.");
        }
        return Object.freeze({
            codec,
            version,
            state: Object.freeze({
                cachePage,
                fillBase,
                p,
                flags,
                origin0,
                origin1,
                generation0,
                generation1,
            }),
        });
    }
    if (version === 1 && codec === "snes.spc700") {
        const { a, x, y, s, psw, ipl, origin0, origin1, origin2, generation0, generation1, generation2, } = state;
        // A fetch origin can encode cartridge/ IPL bytes, ARAM, or the unknown sentinel.
        const validOrigin = (v) => bounded(v, 0x100003f) ||
            (bounded(v, 0xffffffff) && ((v >= 0x80000000 && v <= 0x8000ffff) || v === 0xffffffff));
        if (Object.keys(state).length !== 12 ||
            !bounded(ipl, 1) ||
            !bounded(a, 255) ||
            !bounded(x, 255) ||
            !bounded(y, 255) ||
            !bounded(s, 255) ||
            !bounded(psw, 255) ||
            !validOrigin(origin0) ||
            !validOrigin(origin1) ||
            !validOrigin(origin2) ||
            !bounded(generation0, 0xffffffff) ||
            !bounded(generation1, 0xffffffff) ||
            !bounded(generation2, 0xffffffff)) {
            throw new Error("Invalid SPC700 instruction state.");
        }
        return Object.freeze({
            codec,
            version,
            state: Object.freeze({
                a,
                x,
                y,
                s,
                psw,
                ipl,
                origin0,
                generation0,
                origin1,
                generation1,
                origin2,
                generation2,
            }),
        });
    }
    if (version === 1 && codec === "snes.superfx") {
        const { sfr, sourceRegister, destinationRegister, origin0, origin1, origin2 } = state;
        const origin = (v) => bounded(v, 0xffffff) ||
            (bounded(v, 0xffffffff) && (v === 0xffffffff || (v >= 0x80000000 && v <= 0x80ffffff)));
        if (Object.keys(state).length !== 6 ||
            !bounded(sfr, 0xffff) ||
            !bounded(sourceRegister, 15) ||
            !bounded(destinationRegister, 15) ||
            !origin(origin0) ||
            !origin(origin1) ||
            !origin(origin2)) {
            throw new Error("Invalid GSU instruction state.");
        }
        return Object.freeze({
            codec,
            version,
            state: Object.freeze({ sfr, sourceRegister, destinationRegister, origin0, origin1, origin2 }),
        });
    }
    if (version !== 1 || (codec !== "snes.65816" && codec !== "nes.2a03")) {
        throw new Error("Unsupported capture target codec/version.");
    }
    const limits = codec === "snes.65816" ? snesLimits : nesLimits;
    for (const [key, max] of Object.entries(limits)) {
        const value = state[key];
        if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max) {
            throw new Error(`Invalid ${codec} register ${key}.`);
        }
    }
    for (const key of Object.keys(state)) {
        if (Object.hasOwn(limits, key)) {
            continue;
        }
        const value = state[key];
        if (codec !== "nes.2a03" ||
            !["prg1", "prg2"].includes(key) ||
            typeof value !== "number" ||
            !Number.isInteger(value) ||
            value < 0 ||
            value > 0xffffffff) {
            throw new Error(`Unknown or invalid ${codec} field ${key}.`);
        }
    }
    if (codec === "nes.2a03" && state.mapper !== 0 && state.mapper !== 4) {
        throw new Error("Unsupported captured NES mapper.");
    }
    if (codec === "snes.65816") {
        if (!isSnesState(state)) {
            throw new Error("Invalid SNES state.");
        }
        return Object.freeze({ codec, version: 1, state: Object.freeze({ ...state }) });
    }
    if (!isNesState(state)) {
        throw new Error("Invalid NES state.");
    }
    return Object.freeze({ codec, version: 1, state: Object.freeze({ ...state }) });
}
// Register ranges and extra fields are checked above; these predicates establish the named fields.
/**
 * Confirm every SNES wire field is present after range validation.
 * @param state Candidate register map.
 * @returns Whether the map satisfies the SNES profile shape.
 */
function isSnesState(state) {
    return Object.keys(snesLimits).every((key) => typeof state[key] === "number");
}
/**
 * Confirm every NES wire field is present after range validation.
 * @param state Candidate register map.
 * @returns Whether the map satisfies the NES profile shape.
 */
function isNesState(state) {
    return Object.keys(nesLimits).every((key) => typeof state[key] === "number");
}
/** Check complete per-fetch provenance and the exact register layout before retaining mapped code. */
function isSa1State(state, host) {
    if (Object.keys(state).length !== 21 ||
        !Object.entries(snesLimits).every(([key, max]) => bounded(state[key], max))) {
        return false;
    }
    if (!["cxb", "dxb", "exb", "fxb"].every((key) => bounded(state[key], 0x87) && (state[key] & 0x78) === 0)) {
        return false;
    }
    if (!bounded(state.bwbank, host ? 31 : 255) ||
        !bounded(state.bitmap2bpp, 1) ||
        !bounded(state.vectorEntry, host ? 0 : 3)) {
        return false;
    }
    return ["origin0", "origin1", "origin2", "origin3"].every((key) => {
        const origin = state[key];
        if (!bounded(origin, 0xffffffff)) {
            return false;
        }
        return (origin <= 0xffffff ||
            origin === 0xffffffff ||
            (origin >= 0x80000000 && origin <= 0x800007ff) ||
            (origin >= 0x81000000 && origin <= 0x83ffffff));
    });
}
//# sourceMappingURL=target-payload.js.map