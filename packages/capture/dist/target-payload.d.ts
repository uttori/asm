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
export type CaptureTargetPayload = {
    readonly codec: "snes.cx4";
    readonly version: 1;
    readonly state: Cx4InstructionState;
} | {
    readonly codec: "snes.spc700";
    readonly version: 1;
    readonly state: Spc700InstructionState;
} | {
    readonly codec: "snes.sa1";
    readonly version: 1;
    readonly state: Readonly<Sa1InstructionState>;
} | {
    readonly codec: "snes.65816";
    readonly version: 2;
    readonly state: Readonly<Sa1InstructionState>;
} | {
    readonly codec: "snes.superfx";
    readonly version: 1;
    readonly state: Readonly<SuperFxInstructionState>;
} | {
    /** SNES 65816 ACT2 profile identifier. */
    readonly codec: "snes.65816";
    /** Wire version; only 1 is accepted. */
    readonly version: 1;
    /** Validated register snapshot for the SNES profile. */
    readonly state: Readonly<SnesInstructionState>;
} | {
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
export type Cx4InstructionState = Readonly<Record<"cachePage" | "fillBase" | "p" | "flags" | "origin0" | "origin1" | "generation0" | "generation1", number>>;
/** Registers at dispatch plus one physical origin and session-local ARAM write generation per fetch slot. */
export type Spc700InstructionState = Readonly<Record<"a" | "x" | "y" | "s" | "psw" | "ipl" | `origin${0 | 1 | 2}` | `generation${0 | 1 | 2}`, number>>;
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
/** Validate and copy at the transport boundary; callers never retain an untrusted mutable input. */
export declare function readCaptureTargetPayload(codec: string, version: number, state: Readonly<Record<string, unknown>>): CaptureTargetPayload;
//# sourceMappingURL=target-payload.d.ts.map