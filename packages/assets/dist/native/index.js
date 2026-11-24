import { NATIVE_WASM_BASE64 } from "./wasm-binary.js";
const WASM_FUNCTIONS = [
    "uttori_alloc",
    "uttori_free",
    "uttori_output_ptr",
    "uttori_som_lz_compress",
    "uttori_planar_decode",
    "uttori_planar_encode",
    "uttori_brr_decode",
    "uttori_brr_encode",
];
/**
 * Narrows WASM instance exports to the codec ABI.
 * @param value Instance exports.
 * @returns Whether the module exposes the expected ABI.
 */
const isWasmExports = (value) => Reflect.get(value, "memory") instanceof WebAssembly.Memory &&
    WASM_FUNCTIONS.every((name) => typeof Reflect.get(value, name) === "function");
/**
 * Byte view over any typed array without copying.
 * @param view Source view.
 * @returns Byte view of the same memory.
 */
const bytesOf = (view) => new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
/**
 * Copies little-endian PCM16 into an aligned, owned sample array.
 * @param bytes PCM16 bytes.
 * @returns Owned samples.
 */
const samplesOf = (bytes) => {
    const samples = new Int16Array(bytes.byteLength / 2);
    bytesOf(samples).set(bytes);
    return samples;
};
/**
 * Decodes the embedded module without depending on `Buffer`.
 * @param text Base64 text.
 * @returns Module bytes.
 */
const decodeBase64 = (text) => {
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
export function loadNativeCodecs() {
    if (typeof WebAssembly !== "object") {
        return undefined;
    }
    let exports;
    try {
        ({ exports } = new WebAssembly.Instance(new WebAssembly.Module(decodeBase64(NATIVE_WASM_BASE64))));
    }
    catch {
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
    const call = (input, invoke) => {
        const pointer = exports.uttori_alloc(input.length);
        try {
            new Uint8Array(exports.memory.buffer, pointer, input.length).set(input);
            const length = invoke(pointer, input.length);
            if (length < 0) {
                throw new Error(`Native codec rejected its input (${length}).`);
            }
            return new Uint8Array(exports.memory.buffer, exports.uttori_output_ptr(), length).slice();
        }
        finally {
            exports.uttori_free(pointer, input.length);
        }
    };
    return {
        somLzCompress: (source, mode, header) => call(source, (pointer, length) => exports.uttori_som_lz_compress(pointer, length, mode, header)),
        planarDecode: (bytes, depth) => call(bytes, (pointer, length) => exports.uttori_planar_decode(pointer, length, depth)),
        planarEncode: (indexes, depth) => call(indexes, (pointer, length) => exports.uttori_planar_encode(pointer, length, depth)),
        brrDecode: (bytes, loopBlock, repeatCount) => samplesOf(call(bytes, (pointer, length) => exports.uttori_brr_decode(pointer, length, loopBlock, repeatCount))),
        brrEncode: (samples, looped) => call(bytesOf(samples), (pointer, length) => exports.uttori_brr_encode(pointer, length, Number(looped))),
    };
}
let preference;
let selected;
/**
 * Selects the codec implementation explicitly, replacing `UTTORI_ASM_NATIVE` for this process.
 * @param next `js` disables the WASM codecs; `wasm` enables them.
 */
export function selectNativeBackend(next) {
    preference = next;
    selected = undefined;
}
/**
 * Resolves the WASM codecs once. Returns undefined when disabled or unable to load.
 * @returns Native codecs, or undefined when TypeScript implementations must run.
 */
export function nativeCodecs() {
    if (selected !== undefined) {
        return selected ?? undefined;
    }
    const disabled = (preference ??
        globalThis.process?.env
            ?.UTTORI_ASM_NATIVE) === "js";
    const resolved = disabled ? undefined : loadNativeCodecs();
    selected = resolved ?? null;
    return resolved;
}
//# sourceMappingURL=index.js.map