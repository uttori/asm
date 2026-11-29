import { nativeCodecs } from "../native/index.js";
import { invariant as assert } from "../validation.js";
/** Mode, reserved byte and big-endian decoded-size word precede every stream. */
export const LZ_HEADER_BYTES = 4;
/** High token bit selects a two-byte backward reference. */
export const LZ_COPY_FLAG = 0x80;
/** Remaining token bits share the length and distance-high fields. */
export const LZ_TOKEN_PAYLOAD_MASK = LZ_COPY_FLAG - 1;
/** Copy lengths store length minus three; MVN receives length minus one. */
export const LZ_MIN_COPY_BYTES = 3;
/** A literal token encodes one through 128 following bytes. */
export const LZ_MAX_LITERAL_BYTES = LZ_COPY_FLAG;
/** Each mask bit extends the backward distance above its eight-bit low byte. */
export const LZ_DISTANCE_LOW_VALUES = 0x100;
/** Maximum byte count representable by the header, independent of destination bank bounds. */
export const LZ_MAX_OUTPUT_BYTES = 0xffff;
/** Encoder search budget per three-byte prefix; this is a speed/ratio choice, not a format limit. */
const MATCH_CANDIDATE_LIMIT = 128;
/** Mode-dependent distance masks read by the game's $C14C30 decoder from $C14C00. */
export const DISTANCE_MASKS = [0x1f, 0x0f, 0x07, 0x03, 0x01, 0x00];
/**
 * Decode the boot/graphics LZ format, not the room tilemap codec.
 * Header: mode byte 0..5, one unused byte, big-endian uint16 output size.
 * Returns the exact encoded extent, excluding the game's speculative next-token read at completion.
 * Throws on truncated input, references before output, or runs exceeding the declared size.
 * @param source Encoded boot or graphics stream.
 * @param [offset] Index of the four-byte header.
 * @param [maxOutputBytes] Maximum accepted decoded size.
 * @returns Decoded bytes and the consumed encoded extent.
 */
export function decompressSomLz(source, offset = 0, maxOutputBytes = LZ_MAX_OUTPUT_BYTES) {
    assert(source instanceof Uint8Array, "Expected byte input.");
    assert(Number.isSafeInteger(offset) && offset >= 0 && offset + LZ_HEADER_BYTES <= source.length, "Truncated LZ header.");
    assert(Number.isSafeInteger(maxOutputBytes) && maxOutputBytes >= 0, "Invalid LZ output limit.");
    const mode = source[offset];
    assert(mode < DISTANCE_MASKS.length, "Invalid LZ mode.");
    const mask = DISTANCE_MASKS[mode];
    const size = (source[offset + 2] << 8) | source[offset + 3];
    assert(size <= maxOutputBytes, "LZ decoded size exceeds output limit.");
    const data = new Uint8Array(size);
    let cursor = offset + LZ_HEADER_BYTES;
    let written = 0;
    let literalRuns = 0;
    let copyRuns = 0;
    while (written < size) {
        assert(cursor < source.length, "Truncated LZ token.");
        const token = source[cursor++];
        if (token < LZ_COPY_FLAG) {
            const length = token + 1;
            assert(cursor + length <= source.length, "Truncated LZ literal.");
            assert(written + length <= size, "LZ literal exceeds declared output size.");
            data.set(source.subarray(cursor, cursor + length), written);
            cursor += length;
            written += length;
            literalRuns++;
        }
        else {
            assert(cursor < source.length, "Truncated LZ distance.");
            const distance = ((token & mask) << 8) + source[cursor++] + 1;
            const length = Math.floor((token & LZ_TOKEN_PAYLOAD_MASK) / (mask + 1)) + LZ_MIN_COPY_BYTES;
            assert(distance <= written, "LZ reference precedes output.");
            assert(written + length <= size, "LZ copy exceeds declared output size.");
            // Forward copying deliberately permits overlap: distance 1 repeats the last byte.
            for (let i = 0; i < length; i++) {
                data[written] = data[written - distance];
                written++;
            }
            copyRuns++;
        }
    }
    return {
        data,
        mode,
        unusedHeaderByte: source[offset + 1],
        compressedBytes: cursor - offset,
        end: cursor,
        literalRuns,
        copyRuns,
    };
}
/**
 * Store the native header and token decisions only. Literal payloads come from the editable source.
 * Pass a single complete encoded stream, excluding the decoder's final lookahead.
 */
export function createSomLzTokenPlan(native) {
    const decoded = decompressSomLz(native);
    assert(decoded.end === native.length, "Trailing bytes after LZ stream.");
    const plan = [...native.subarray(0, LZ_HEADER_BYTES)];
    let cursor = LZ_HEADER_BYTES;
    while (cursor < native.length) {
        const token = native[cursor++];
        plan.push(token);
        if (token < LZ_COPY_FLAG) {
            cursor += token + 1;
        }
        else {
            plan.push(native[cursor++]);
        }
    }
    return Uint8Array.from(plan);
}
/**
 * Replay the cartridge's literal groups and back-references when they still describe the edited
 * bytes. Recompress changed matches in the original mode and zero-fill any unused slot bytes.
 * The decoded size is fixed by the plan. Throws on malformed plans or edits that exceed the ROM slot.
 */
export function compressSomLzWithTokens(source, plan) {
    assert(source.length <= LZ_MAX_OUTPUT_BYTES, "LZ decoded size exceeds 16-bit header.");
    assert(plan.length >= LZ_HEADER_BYTES && plan.length <= LZ_HEADER_BYTES + 2 * LZ_MAX_OUTPUT_BYTES, "Invalid LZ token plan size.");
    const mode = plan[0];
    assert(mode < DISTANCE_MASKS.length, "Invalid LZ token plan mode.");
    const mask = DISTANCE_MASKS[mode];
    const size = (plan[2] << 8) | plan[3];
    assert(source.length === size, "Edited LZ data must fit its original decoded allocation exactly.");
    let matches = true;
    const output = new Uint8Array(plan.length + size);
    output.set(plan.subarray(0, LZ_HEADER_BYTES));
    let written = LZ_HEADER_BYTES;
    let decoded = 0;
    let cursor = LZ_HEADER_BYTES;
    while (cursor < plan.length) {
        const token = plan[cursor++];
        output[written++] = token;
        let length = token + 1;
        if (token < LZ_COPY_FLAG) {
            assert(decoded + length <= size, "LZ literal plan exceeds declared size.");
            output.set(source.subarray(decoded, decoded + length), written);
            written += length;
        }
        else {
            assert(cursor < plan.length, "Truncated LZ token plan distance.");
            const low = plan[cursor++];
            output[written++] = low;
            const distance = ((token & mask) << 8) + low + 1;
            length = Math.floor((token & LZ_TOKEN_PAYLOAD_MASK) / (mask + 1)) + LZ_MIN_COPY_BYTES;
            assert(distance <= decoded && decoded + length <= size, "Invalid LZ token plan back-reference.");
            // Read the edited source on both sides so overlapping copies retain the CPU's forward-copy semantics.
            for (let i = decoded; matches && i < decoded + length; i++) {
                matches = source[i] === source[i - distance];
            }
        }
        decoded += length;
    }
    assert(decoded === size, "Incomplete LZ token plan.");
    if (matches) {
        return output.slice(0, written);
    }
    const edited = compressSomLz(source, { mode, unusedHeaderByte: plan[1] });
    assert(edited.length <= written, "Edited LZ stream exceeds its original ROM allocation.");
    const stored = new Uint8Array(written);
    stored.set(edited);
    return stored;
}
/**
 * Reject non-objects before reading `mode` or `unusedHeaderByte`.
 * @param options Caller-supplied encoder options.
 */
function assertLzOptions(options) {
    assert(options && typeof options === "object" && !Array.isArray(options), "Invalid LZ options.");
}
/**
 * Encode bytes for the game's $C14C30 decoder. Each mode chooses a lowest-cost
 * token parse from bounded match candidates, preferring longer runs and then
 * nearer distances on equal cost; `auto` chooses the shortest stream, then lowest mode.
 * The unused header byte is explicit because original ROM headers may differ.
 * This does not preserve an original stream's token choices.
 * @param source Plain bytes to encode.
 * @param [options] `mode` and `unusedHeaderByte`.
 * @returns Shortest accepted stream for the selected mode.
 */
export function compressSomLz(source, options = {}) {
    assert(source instanceof Uint8Array, "Expected byte input.");
    assert(source.length <= LZ_MAX_OUTPUT_BYTES, "LZ decoded size exceeds 16-bit header.");
    assertLzOptions(options);
    assert(Object.keys(options).every((key) => ["mode", "unusedHeaderByte"].includes(key)), "Unknown LZ option.");
    const selected = options.mode ?? "auto";
    const header = options.unusedHeaderByte ?? 0;
    if (selected !== "auto" &&
        !(typeof selected === "number" &&
            Number.isInteger(selected) &&
            selected >= 0 &&
            selected < DISTANCE_MASKS.length)) {
        assert(false, "Invalid LZ mode.");
    }
    if (typeof header !== "number" || !Number.isInteger(header) || header < 0 || header > 255) {
        assert(false, "Invalid unused LZ header byte.");
    }
    const mode = selected === "auto" ? "auto" : selected;
    const unusedHeaderByte = header;
    const native = nativeCodecs();
    if (native) {
        return native.somLzCompress(source, mode === "auto" ? -1 : mode, unusedHeaderByte);
    }
    const modes = mode === "auto" ? DISTANCE_MASKS.map((_, index) => index) : [mode];
    let best;
    for (const selectedMode of modes) {
        const encoded = encodeMode(source, selectedMode, unusedHeaderByte);
        if (!best || encoded.length < best.length) {
            best = encoded;
        }
    }
    assert(best, "LZ encoder produced no candidate.");
    return best;
}
/**
 * Index previous triples, then choose the cheapest token sequence for this mode.
 * @param source Plain bytes to encode.
 * @param mode Distance-mask index.
 * @param unusedHeaderByte Reserved header byte copied into the stream.
 * @returns Encoded stream for this mode.
 */
function encodeMode(source, mode, unusedHeaderByte) {
    const mask = DISTANCE_MASKS[mode];
    const maxDistance = (mask + 1) * LZ_DISTANCE_LOW_VALUES;
    const maxLength = Math.floor(LZ_TOKEN_PAYLOAD_MASK / (mask + 1)) + LZ_MIN_COPY_BYTES;
    // Each prefix keeps ascending positions; entries before `head` have been evicted.
    const seen = new Map();
    const stride = maxLength + 1;
    const matches = new Uint16Array(source.length * stride);
    const add = (position) => {
        if (position + 2 >= source.length) {
            return;
        }
        const key = (source[position] << 16) | (source[position + 1] << 8) | source[position + 2];
        let window = seen.get(key);
        if (!window) {
            window = { positions: [], head: 0 };
            seen.set(key, window);
        }
        const { positions } = window;
        positions.push(position);
        // Older candidates cannot become useful again; keep search work bounded.
        while (positions.length - window.head > MATCH_CANDIDATE_LIMIT ||
            (positions.length > window.head && position - positions[window.head] >= maxDistance)) {
            window.head++;
        }
        if (window.head >= MATCH_CANDIDATE_LIMIT) {
            positions.splice(0, window.head);
            window.head = 0;
        }
    };
    for (let cursor = 0; cursor < source.length; cursor++) {
        if (cursor + 2 < source.length) {
            const key = (source[cursor] << 16) | (source[cursor + 1] << 8) | source[cursor + 2];
            const window = seen.get(key);
            const positions = window?.positions ?? [];
            const head = window?.head ?? 0;
            const row = cursor * stride;
            for (let index = positions.length - 1; index >= head; index--) {
                const candidateDistance = cursor - positions[index];
                if (candidateDistance > maxDistance) {
                    break;
                }
                let candidateLength = LZ_MIN_COPY_BYTES;
                while (candidateLength < maxLength &&
                    cursor + candidateLength < source.length &&
                    source[cursor + candidateLength] === source[cursor + candidateLength - candidateDistance]) {
                    candidateLength++;
                }
                for (let length = LZ_MIN_COPY_BYTES; length <= candidateLength; length++) {
                    if (matches[row + length] === 0 || candidateDistance < matches[row + length]) {
                        matches[row + length] = candidateDistance;
                    }
                }
            }
        }
        add(cursor);
    }
    const cost = new Uint32Array(source.length + 1);
    const choice = new Int16Array(source.length);
    const distance = new Uint16Array(source.length);
    for (let cursor = source.length - 1; cursor >= 0; cursor--) {
        let bestCost = Number.MAX_SAFE_INTEGER;
        let bestChoice = 0;
        for (let length = 1; length <= LZ_MAX_LITERAL_BYTES && cursor + length <= source.length; length++) {
            const candidate = 1 + length + cost[cursor + length];
            if (candidate < bestCost || (candidate === bestCost && length > bestChoice)) {
                bestCost = candidate;
                bestChoice = length;
            }
        }
        for (let length = LZ_MIN_COPY_BYTES; length <= maxLength && cursor + length <= source.length; length++) {
            const matchDistance = matches[cursor * stride + length];
            if (!matchDistance) {
                continue;
            }
            const candidate = 2 + cost[cursor + length];
            if (candidate < bestCost || (candidate === bestCost && length > Math.abs(bestChoice))) {
                bestCost = candidate;
                bestChoice = -length;
                distance[cursor] = matchDistance;
            }
        }
        cost[cursor] = bestCost;
        choice[cursor] = bestChoice;
    }
    // `cost[0]` counts every token and literal byte chosen above, so the stream size is exact.
    const output = new Uint8Array(LZ_HEADER_BYTES + cost[0]);
    output[0] = mode;
    output[1] = unusedHeaderByte;
    output[2] = source.length >>> 8;
    output[3] = source.length & 255;
    let written = LZ_HEADER_BYTES;
    for (let cursor = 0; cursor < source.length;) {
        const length = choice[cursor];
        if (length > 0) {
            output[written++] = length - 1;
            output.set(source.subarray(cursor, cursor + length), written);
            written += length;
            cursor += length;
        }
        else {
            const runLength = -length;
            const encodedDistance = distance[cursor] - 1;
            output[written++] =
                LZ_COPY_FLAG | ((runLength - LZ_MIN_COPY_BYTES) * (mask + 1)) | (encodedDistance >>> 8);
            output[written++] = encodedDistance & 255;
            cursor += runLength;
        }
    }
    return output;
}
//# sourceMappingURL=som-lz.js.map