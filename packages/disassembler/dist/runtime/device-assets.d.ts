/** Half-open ranges describe the physical cartridge bytes actually read, including decoder lookahead. */
interface InputRange {
    start: number;
    end: number;
    sha256?: string;
    /** Relative to the report. Larger sessions retain range identities after the extraction budget is spent. */
    file?: string;
}
/** One witnessed decoder initialization, followed through the last observed host read. */
interface Transfer {
    chip: "sdd1" | "spc7110";
    clock: string;
    ordinal: string;
    source: number;
    channel?: number;
    requestedBytes?: number;
    mapper?: number[];
    mode?: number;
    seekRows?: number;
    stride?: number;
    table?: {
        base: number;
        index: number;
        offsets: (number | null)[];
        bytes: number[];
    };
    inputRanges: InputRange[];
    inputRangesClipped: boolean;
    inputReads: number;
    unmappedReads: number;
    outputBytes: number;
    outputPrefix: number[];
    outputSha256: string;
    firstRead?: {
        address: number;
        caller: number | null;
        clock: string;
    };
    destinations: Record<string, number>;
}
/** Directory pointers and BRR data consumed after a single key-on on this voice. */
interface Playback {
    voice: number;
    clock: string;
    sourceNumber: number;
    directoryEntry: number;
    startAddress: number;
    /** These are consumed end pointers. The BRR header distinguishes end from end+loop. */
    endPointers: {
        entry: number;
        address: number;
        sourceNumber: number;
        clock: string;
    }[];
    endPointerReads: number;
    /** First complete blocks in decode order; bytes include the header and eight payload bytes. */
    blocks: {
        address: number;
        hex: string;
    }[];
    completeBlocks: number;
    unstableBlocks: number;
    /** Present only after a contiguous decode from the start pointer through an END header. */
    asset?: {
        file: string;
        bytes: number;
        sha256: string;
    };
}
/** Reduce an authenticated native window to bounded transfer and playback examples. The original stream is disposable. */
export declare function readDeviceAssets(directory: string, manifestValue: unknown, romFile: string, maxBytes: number, signal?: AbortSignal): Promise<{
    assetFiles: Map<string, Buffer<ArrayBufferLike>>;
    report: {
        format: string;
        version: number;
        session: unknown;
        romSha256: string;
        streamSha256: string;
        rows: unknown;
        transferCount: number;
        keyOns: number;
        unretainedOutputBytes: number;
        transfers: Transfer[];
        playbacks: Playback[];
    };
}>;
export {};
//# sourceMappingURL=device-assets.d.ts.map