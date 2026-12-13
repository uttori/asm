/** ACT2 instruction profiles are fixed wire contracts. Unknown identities must never be guessed. */
export interface SnesInstructionState {
  /** Accumulator at the instruction boundary. */
  readonly a: number;
  /** Index X at the instruction boundary. */
  readonly x: number;
  /** Index Y at the instruction boundary. */
  readonly y: number;
  /** Stack pointer at the instruction boundary. */
  readonly s: number;
  /** Direct-page base at the instruction boundary. */
  readonly d: number;
  /** Data bank at the instruction boundary. */
  readonly db: number;
  /** Program bank at the instruction boundary. */
  readonly pb: number;
  /** Program counter at the instruction boundary. */
  readonly pc: number;
  /** Processor status byte at the instruction boundary. */
  readonly p: number;
  /** Emulation mode flag; only 0 or 1 is accepted on the wire. */
  readonly e: number;
}
/** 65816 snapshot on an SA-1 board. Origins tag ROM, I-RAM, linear BW-RAM, bitmap pixels or unknown. */
export interface Sa1InstructionState extends SnesInstructionState {
  /** Ordered fetch origins. Unused slots are 0xffffffff. */
  readonly origin0: number;
  /**
   *
   */
  readonly origin1: number;
  /**
   *
   */
  readonly origin2: number;
  /**
   *
   */
  readonly origin3: number;
  /** Raw C/D/E/F window latches, including each LoROM remap-enable bit. */
  readonly cxb: number;
  /**
   *
   */
  readonly dxb: number;
  /**
   *
   */
  readonly exb: number;
  /**
   *
   */
  readonly fxb: number;
  /** BMAPS for S-CPU or BMAP for SA-1, including its bitmap-window selector. */
  readonly bwbank: number;
  /** Zero selects 4-bit pixels, one selects 2-bit pixels. */
  readonly bitmap2bpp: number;
  /** First dispatched instruction after a witnessed reset (1), NMI (2) or IRQ (3). */
  readonly vectorEntry: number;
}
/** Mapper registers and physical fetch offsets accompany the 2A03 CPU state. */
export interface NesInstructionState {
  /** Accumulator at the instruction boundary. */
  readonly a: number;
  /** Index X at the instruction boundary. */
  readonly x: number;
  /** Index Y at the instruction boundary. */
  readonly y: number;
  /** Stack pointer at the instruction boundary. */
  readonly s: number;
  /** Processor status byte at the instruction boundary. */
  readonly p: number;
  /** Program counter at the instruction boundary. */
  readonly pc: number;
  /** iNES mapper number captured with the instruction. */
  readonly mapper: number;
  /** MMC3 register-select latch when mapper 4 is active. */
  readonly select: number;
  /** MMC3 PRG banking mode when mapper 4 is active. */
  readonly prgMode: number;
  /** MMC3 CHR banking mode when mapper 4 is active. */
  readonly chrMode: number;
  /** MMC3 WRAM enable flag when mapper 4 is active. */
  readonly ramEnabled: number;
  /** MMC3 WRAM write-protect flag when mapper 4 is active. */
  readonly ramWritable: number;
  /** Nametable mirroring selector when mapper 4 is active. */
  readonly mirroring: number;
  /** MMC3 IRQ reload latch when mapper 4 is active. */
  readonly irqLatch: number;
  /** MMC3 IRQ enable flag when mapper 4 is active. */
  readonly irqEnabled: number;
  /** MMC3 bank register r0..r7 when mapper 4 is active. */
  readonly r0: number;
  /** MMC3 bank register r0..r7 when mapper 4 is active. */
  readonly r1: number;
  /** MMC3 bank register r0..r7 when mapper 4 is active. */
  readonly r2: number;
  /** MMC3 bank register r0..r7 when mapper 4 is active. */
  readonly r3: number;
  /** MMC3 bank register r0..r7 when mapper 4 is active. */
  readonly r4: number;
  /** MMC3 bank register r0..r7 when mapper 4 is active. */
  readonly r5: number;
  /** MMC3 bank register r0..r7 when mapper 4 is active. */
  readonly r6: number;
  /** MMC3 bank register r0..r7 when mapper 4 is active. */
  readonly r7: number;
  /** Physical PRG-ROM offset of the instruction fetch window base. */
  readonly prg0: number;
  /** Optional upper PRG window anchor when the mapper exposes it. */
  readonly prg1?: number;
  /** Optional fixed PRG window anchor when the mapper exposes it. */
  readonly prg2?: number;
}
/** Frozen instruction-state envelope keyed by target codec. */
export type CaptureTargetPayload =
  | { readonly codec: "snes.cx4"; readonly version: 1; readonly state: Cx4InstructionState }
  | {
      readonly codec: "snes.spc700";
      readonly version: 1;
      readonly state: Spc700InstructionState;
    }
  | {
      readonly codec: "snes.sa1";
      readonly version: 1;
      readonly state: Readonly<Sa1InstructionState>;
    }
  | {
      readonly codec: "snes.65816";
      readonly version: 2;
      readonly state: Readonly<Sa1InstructionState>;
    }
  | {
      readonly codec: "snes.superfx";
      readonly version: 1;
      readonly state: Readonly<SuperFxInstructionState>;
    }
  | {
      /** SNES 65816 ACT2 profile identifier. */
      readonly codec: "snes.65816";
      /** Wire version; only 1 is accepted. */
      readonly version: 1;
      /** Validated register snapshot for the SNES profile. */
      readonly state: Readonly<SnesInstructionState>;
    }
  | {
      /** NES 2A03 ACT2 profile identifier. */
      readonly codec: "nes.2a03";
      /** Wire version; only 1 is accepted. */
      readonly version: 1;
      /** Validated CPU and mapper snapshot for the NES profile. */
      readonly state: Readonly<NesInstructionState>;
    };

/**
 * Cache page and byte-addressed fill base at dispatch. Each byte carries its ROM offset (or 0xffffffff)
 * and the session-local fill generation, with zero reserved for cache contents predating capture.
 */
export type Cx4InstructionState = Readonly<
  Record<
    | "cachePage"
    | "fillBase"
    | "p"
    | "flags"
    | "origin0"
    | "origin1"
    | "generation0"
    | "generation1",
    number
  >
>;

/** Registers at dispatch plus one physical origin and session-local ARAM write generation per fetch slot. */
export type Spc700InstructionState = Readonly<
  Record<
    "a" | "x" | "y" | "s" | "psw" | "ipl" | `origin${0 | 1 | 2}` | `generation${0 | 1 | 2}`,
    number
  >
>;

/** Each origin is a ROM offset, a RAM offset with bit 31 set, or 0xffffffff for an unknown backing. */
export interface SuperFxInstructionState {
  /**
   *
   */
  readonly sfr: number;
  /**
   *
   */
  readonly sourceRegister: number;
  /**
   *
   */
  readonly destinationRegister: number;
  /**
   *
   */
  readonly origin0: number;
  /**
   *
   */
  readonly origin1: number;
  /**
   *
   */
  readonly origin2: number;
}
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
const bounded = (value: unknown, max: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max;

/** Validate and copy at the transport boundary; callers never retain an untrusted mutable input. */
export function readCaptureTargetPayload(
  codec: string,
  version: number,
  state: Readonly<Record<string, unknown>>,
): CaptureTargetPayload {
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
    const validByte = (origin: unknown, generation: number): origin is number =>
      origin === 0xffffffff || (generation > 0 && bounded(origin, 0xffffff));
    if (
      Object.keys(state).length !== 8 ||
      !bounded(cachePage, 1) ||
      !bounded(fillBase, 0xffffff) ||
      !bounded(p, 0x7fff) ||
      !bounded(flags, 0x1f) ||
      !bounded(generation0, 0xffffffff) ||
      !bounded(generation1, 0xffffffff) ||
      !validByte(origin0, generation0) ||
      !validByte(origin1, generation1)
    ) {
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
    const {
      a,
      x,
      y,
      s,
      psw,
      ipl,
      origin0,
      origin1,
      origin2,
      generation0,
      generation1,
      generation2,
    } = state;
    // A fetch origin can encode cartridge/ IPL bytes, ARAM, or the unknown sentinel.
    const validOrigin = (v: unknown): v is number =>
      bounded(v, 0x100003f) ||
      (bounded(v, 0xffffffff) && ((v >= 0x80000000 && v <= 0x8000ffff) || v === 0xffffffff));
    if (
      Object.keys(state).length !== 12 ||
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
      !bounded(generation2, 0xffffffff)
    ) {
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
    const origin = (v: unknown): v is number =>
      bounded(v, 0xffffff) ||
      (bounded(v, 0xffffffff) && (v === 0xffffffff || (v >= 0x80000000 && v <= 0x80ffffff)));
    if (
      Object.keys(state).length !== 6 ||
      !bounded(sfr, 0xffff) ||
      !bounded(sourceRegister, 15) ||
      !bounded(destinationRegister, 15) ||
      !origin(origin0) ||
      !origin(origin1) ||
      !origin(origin2)
    ) {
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
    if (
      codec !== "nes.2a03" ||
      !["prg1", "prg2"].includes(key) ||
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < 0 ||
      value > 0xffffffff
    ) {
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
function isSnesState(
  state: Readonly<Record<string, unknown>>,
): state is Readonly<Record<string, unknown>> & SnesInstructionState {
  return Object.keys(snesLimits).every((key) => typeof state[key] === "number");
}
/**
 * Confirm every NES wire field is present after range validation.
 * @param state Candidate register map.
 * @returns Whether the map satisfies the NES profile shape.
 */
function isNesState(
  state: Readonly<Record<string, unknown>>,
): state is Readonly<Record<string, unknown>> & NesInstructionState {
  return Object.keys(nesLimits).every((key) => typeof state[key] === "number");
}

/** Check complete per-fetch provenance and the exact register layout before retaining mapped code. */
function isSa1State(
  state: Readonly<Record<string, unknown>>,
  host: boolean,
): state is Readonly<Record<string, unknown>> & Sa1InstructionState {
  if (
    Object.keys(state).length !== 21 ||
    !Object.entries(snesLimits).every(([key, max]) => bounded(state[key], max))
  ) {
    return false;
  }
  if (
    !["cxb", "dxb", "exb", "fxb"].every(
      (key) => bounded(state[key], 0x87) && (state[key] & 0x78) === 0,
    )
  ) {
    return false;
  }
  if (
    !bounded(state.bwbank, host ? 31 : 255) ||
    !bounded(state.bitmap2bpp, 1) ||
    !bounded(state.vectorEntry, host ? 0 : 3)
  ) {
    return false;
  }
  return ["origin0", "origin1", "origin2", "origin3"].every((key) => {
    const origin = state[key];
    if (!bounded(origin, 0xffffffff)) {
      return false;
    }
    return (
      origin <= 0xffffff ||
      origin === 0xffffffff ||
      (origin >= 0x80000000 && origin <= 0x800007ff) ||
      (origin >= 0x81000000 && origin <= 0x83ffffff)
    );
  });
}
