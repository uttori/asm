import { NATIVE_WASM_BASE64 } from "./wasm-binary.js";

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

/** Raw C-ABI exports of the module built from `native/wasm`. */
interface WasmExports {
  /** Linear memory holding inputs and the last output. */
  readonly memory: WebAssembly.Memory;
  /** Allocates an input buffer. */
  uttori_alloc(length: number): number;
  /** Releases a buffer from {@link WasmExports.uttori_alloc}. */
  uttori_free(pointer: number, length: number): void;
  /** Address of the last codec output. */
  uttori_output_ptr(): number;
  /** Output length or negative error code. */
  uttori_som_lz_compress(pointer: number, length: number, mode: number, header: number): number;
  /** Output length or negative error code. */
  uttori_planar_decode(pointer: number, length: number, depth: number): number;
  /** Output length or negative error code. */
  uttori_planar_encode(pointer: number, length: number, depth: number): number;
  /** Output length or negative error code. */
  uttori_brr_decode(pointer: number, length: number, loopBlock: number, repeat: number): number;
  /** Output length or negative error code. */
  uttori_brr_encode(pointer: number, length: number, looped: number): number;
}

const WASM_FUNCTIONS = [
  "uttori_alloc",
  "uttori_free",
  "uttori_output_ptr",
  "uttori_som_lz_compress",
  "uttori_planar_decode",
  "uttori_planar_encode",
  "uttori_brr_decode",
  "uttori_brr_encode",
] as const;

/**
 * Narrows WASM instance exports to the codec ABI.
 * @param value Instance exports.
 * @returns Whether the module exposes the expected ABI.
 */
const isWasmExports = (value: object): value is WasmExports =>
  Reflect.get(value, "memory") instanceof WebAssembly.Memory &&
  WASM_FUNCTIONS.every((name) => typeof Reflect.get(value, name) === "function");

/**
 * Byte view over any typed array without copying.
 * @param view Source view.
 * @returns Byte view of the same memory.
 */
const bytesOf = (view: ArrayBufferView): Uint8Array =>
  new Uint8Array(view.buffer, view.byteOffset, view.byteLength);

/**
 * Copies little-endian PCM16 into an aligned, owned sample array.
 * @param bytes PCM16 bytes.
 * @returns Owned samples.
 */
const samplesOf = (bytes: Uint8Array): Int16Array => {
  const samples = new Int16Array(bytes.byteLength / 2);
  bytesOf(samples).set(bytes);
  return samples;
};

/**
 * Decodes the embedded module without depending on `Buffer`.
 * @param text Base64 text.
 * @returns Module bytes.
 */
const decodeBase64 = (text: string): Uint8Array<ArrayBuffer> => {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
};

/**
 * Instantiates the embedded WASM module synchronously, without consulting or changing the
 * process-wide selection.
 * @returns Codecs, or undefined when WebAssembly is unavailable or the module is incompatible.
 */
export function loadNativeCodecs(): NativeCodecs | undefined {
  if (typeof WebAssembly !== "object") {
    return undefined;
  }
  let exports: WebAssembly.Exports;
  try {
    ({ exports } = new WebAssembly.Instance(
      new WebAssembly.Module(decodeBase64(NATIVE_WASM_BASE64)),
    ));
  } catch {
    return undefined;
  }
  if (!isWasmExports(exports)) {
    return undefined;
  }
  /**
   * Runs one codec call; output stays valid only until the next call, so it is copied out.
   * @param input Bytes copied into linear memory.
   * @param invoke Export call receiving the input pointer and length.
   * @returns Owned output bytes.
   */
  const call = (
    input: Uint8Array,
    invoke: (pointer: number, length: number) => number,
  ): Uint8Array => {
    const pointer = exports.uttori_alloc(input.length);
    try {
      new Uint8Array(exports.memory.buffer, pointer, input.length).set(input);
      const length = invoke(pointer, input.length);
      if (length < 0) {
        throw new Error(`Native codec rejected its input (${length}).`);
      }
      return new Uint8Array(exports.memory.buffer, exports.uttori_output_ptr(), length).slice();
    } finally {
      exports.uttori_free(pointer, input.length);
    }
  };
  return {
    somLzCompress: (source, mode, header) =>
      call(source, (pointer, length) =>
        exports.uttori_som_lz_compress(pointer, length, mode, header),
      ),
    planarDecode: (bytes, depth) =>
      call(bytes, (pointer, length) => exports.uttori_planar_decode(pointer, length, depth)),
    planarEncode: (indexes, depth) =>
      call(indexes, (pointer, length) => exports.uttori_planar_encode(pointer, length, depth)),
    brrDecode: (bytes, loopBlock, repeatCount) =>
      samplesOf(
        call(bytes, (pointer, length) =>
          exports.uttori_brr_decode(pointer, length, loopBlock, repeatCount),
        ),
      ),
    brrEncode: (samples, looped) =>
      call(bytesOf(samples), (pointer, length) =>
        exports.uttori_brr_encode(pointer, length, Number(looped)),
      ),
  };
}

let preference: NativeBackendPreference | undefined;
let selected: NativeCodecs | null | undefined;

/**
 * Selects the codec implementation explicitly, replacing `UTTORI_ASM_NATIVE` for this process.
 * @param next `js` disables the WASM codecs; `wasm` enables them.
 */
export function selectNativeBackend(next: NativeBackendPreference): void {
  preference = next;
  selected = undefined;
}

/**
 * Resolves the WASM codecs once. Returns undefined when disabled or unable to load.
 * @returns Native codecs, or undefined when TypeScript implementations must run.
 */
export function nativeCodecs(): NativeCodecs | undefined {
  if (selected !== undefined) {
    return selected ?? undefined;
  }
  const disabled =
    (preference ??
      (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
        ?.UTTORI_ASM_NATIVE) === "js";
  const resolved = disabled ? undefined : loadNativeCodecs();
  selected = resolved ?? null;
  return resolved;
}
