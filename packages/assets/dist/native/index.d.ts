/**
 * Rust implementations of pure byte codecs, compiled to an embedded WASM module. Each function
 * returns exactly the bytes of its TypeScript reference implementation for already-validated
 * inputs; callers keep validation and error messages in TypeScript and fall back to it when the
 * module cannot load. Set `UTTORI_ASM_NATIVE=js` to force the TypeScript implementations.
 */
export interface NativeCodecs {
    /**
     * SoM LZ stream for validated options.
     * @param source Plain bytes, at most 0xffff.
     * @param mode Distance mode, or -1 for the shortest stream over every mode.
     * @param unusedHeaderByte Reserved header byte.
     * @returns Encoded stream.
     */
    somLzCompress(source: Uint8Array, mode: number, unusedHeaderByte: number): Uint8Array;
    /**
     * Flat row-major planar decode, 64 indexes per tile.
     * @param bytes Complete tile stream.
     * @param depth Bit planes per pixel.
     * @returns Owned indexes.
     */
    planarDecode(bytes: Uint8Array, depth: number): Uint8Array;
    /**
     * Flat row-major planar encode; throws when an index exceeds the depth.
     * @param indexes Whole tiles of 64 indexes.
     * @param depth Bit planes per pixel.
     * @returns Owned tile bytes.
     */
    planarEncode(indexes: Uint8Array, depth: number): Uint8Array;
    /**
     * BRR to PCM16 with predictor history carried across loop replays.
     * @param bytes Whole nine-byte blocks.
     * @param loopBlock Loop start block, or -1 for no replay.
     * @param repeatCount Extra loop passes.
     * @returns Owned samples.
     */
    brrDecode(bytes: Uint8Array, loopBlock: number, repeatCount: number): Int16Array;
    /**
     * PCM16 to BRR with the reference filter/range search.
     * @param samples Whole 16-sample blocks.
     * @param looped Whether the final block carries LOOP.
     * @returns Owned BRR bytes.
     */
    brrEncode(samples: Int16Array, looped: boolean): Uint8Array;
}
/** Process-wide codec choice; `js` disables the WASM codecs. */
export type NativeBackendPreference = "js" | "wasm";
/**
 * Instantiates the embedded WASM module synchronously, without consulting or changing the
 * process-wide selection.
 * @returns Codecs, or undefined when WebAssembly is unavailable or the module is incompatible.
 */
export declare function loadNativeCodecs(): NativeCodecs | undefined;
/**
 * Selects the codec implementation explicitly, replacing `UTTORI_ASM_NATIVE` for this process.
 * @param next `js` disables the WASM codecs; `wasm` enables them.
 */
export declare function selectNativeBackend(next: NativeBackendPreference): void;
/**
 * Resolves the WASM codecs once. Returns undefined when disabled or unable to load.
 * @returns Native codecs, or undefined when TypeScript implementations must run.
 */
export declare function nativeCodecs(): NativeCodecs | undefined;
//# sourceMappingURL=index.d.ts.map