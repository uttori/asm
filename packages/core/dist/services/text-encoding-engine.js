import { splitInitializerList } from "./struct-initializer.js";
const MAX_TEXT_BYTES = 65536;
/** Validate source identifiers before they become encoding or alias keys. */
export function textEncodingName(value) {
    if (!/^[A-Z_a-z]\w*$/.test(value)) {
        throw new Error(`Invalid text encoding name '${value}'.`);
    }
    return value;
}
/** Character maps and stored spellings must be known during the first layout pass. */
export function textEncodingInteger(token, max = 0xffff) {
    const hexadecimal = token.startsWith("$");
    const digits = hexadecimal ? token.slice(1) : token;
    const valid = hexadecimal ? /^[\dA-Fa-f]+$/.test(digits) : /^\d+$/.test(digits);
    if (!valid) {
        throw new Error(`Expected a text encoding integer, got '${token}'.`);
    }
    const value = Number.parseInt(digits, hexadecimal ? 16 : 10);
    if (!Number.isSafeInteger(value) || value > max) {
        throw new Error(`Text encoding integer out of range: ${token}.`);
    }
    return value;
}
/** Decode quoted source literals independently of legacy table mappings and define substitution. */
export function textLiteral(token) {
    try {
        if (token[0] !== '"') {
            throw new Error("Unquoted text.");
        }
        const value = JSON.parse(token);
        if (typeof value === "string") {
            return value;
        }
    }
    catch {
        // Report source syntax without exposing the JSON parser’s host-specific diagnostic.
    }
    throw new Error("Expected a double-quoted text literal with valid escapes.");
}
/** Parse one bracketed list using the assembler’s shared delimiter rules. */
function list(token) {
    if (!token.startsWith("[") || !token.endsWith("]")) {
        throw new Error("Expected a bracketed text encoding list.");
    }
    return splitInitializerList(token.slice(1, -1));
}
/** Read transport bytes for framing and exact spellings. */
export function textEncodingBytes(token) {
    return list(token).map((item) => textEncodingInteger(item, 255));
}
/** Parse the arguments shared by the standalone directive and byte-array expression. */
export function parseEncodedTextArguments(source) {
    const args = splitInitializerList(source);
    const [encoding, literal] = args;
    const options = args.at(2);
    if (!encoding || !literal || args.length > 3) {
        throw new Error('Expected Encoding, "text"[, packing: [Spelling, ...]].');
    }
    let packing = [];
    if (options !== undefined) {
        const match = /^packing:\s*(\[.*])$/s.exec(options);
        if (!match) {
            throw new Error("Expected packing: [Spelling, ...].");
        }
        packing = list(match[1]).map((item) => {
            const open = item.indexOf("(");
            if (open === -1) {
                return { name: textEncodingName(item) };
            }
            if (!item.endsWith(")")) {
                throw new Error(`Invalid text spelling selection '${item}'.`);
            }
            return {
                name: textEncodingName(item.slice(0, open)),
                at: textEncodingInteger(item.slice(open + 1, -1)),
            };
        });
    }
    return { encoding: textEncodingName(encoding), text: textLiteral(literal), packing };
}
/** Byte arrays use encode() as a whole value because their size must be available during layout. */
export function parseEncodedTextExpression(source) {
    if (!/^encode\s*\(/i.test(source)) {
        return undefined;
    }
    const match = /^encode\s*\((.*)\)$/is.exec(source);
    if (!match) {
        throw new Error("Invalid encode(...) expression.");
    }
    return parseEncodedTextArguments(match[1]);
}
/** Source-declared codecs are recreated in program order on every assembly pass. */
export class TextEncodingEngine {
    encodings = new Map();
    /** Discard declared codecs so the next pass sees definitions in source order. */
    reset() {
        this.encodings.clear();
    }
    get(name) {
        const encoding = this.encodings.get(name);
        if (!encoding) {
            throw new Error(`Unknown text encoding '${name}'.`);
        }
        return encoding;
    }
    /** Header and trailer bytes are emitted once per encoded value, including an empty one. */
    define(name, prefix, suffix) {
        if (this.encodings.has(name)) {
            throw new Error(`Duplicate text encoding '${name}'.`);
        }
        this.encodings.set(name, {
            glyphs: new Map(),
            spellings: new Map(),
            pages: [],
            prefix,
            suffix,
        });
    }
    /** Assign each Unicode scalar a consecutive glyph ID, rejecting duplicate assignments. */
    map(name, literal, first) {
        const { glyphs } = this.get(name);
        const characters = Array.from(literal);
        if (!characters.length || first + characters.length > 0x10000) {
            throw new Error("Invalid text glyph range.");
        }
        characters.forEach((glyph, offset) => {
            if (glyphs.has(glyph)) {
                throw new Error(`Duplicate glyph '${glyph}' in '${name}'.`);
            }
            glyphs.set(glyph, first + offset);
        });
    }
    /** Give a verified alternative encoding a stable source name scoped to its profile. */
    alias(name, spelling, literal, bytes) {
        const { spellings } = this.get(name);
        if (!literal || !bytes.length || spellings.has(spelling)) {
            throw new Error(`Invalid or duplicate text spelling '${spelling}'.`);
        }
        spellings.set(spelling, { glyphs: Array.from(literal), bytes });
    }
    /** Select how a disjoint glyph range is encoded, optionally prefixing consecutive glyphs as a run. */
    page(name, first, last, byteBase, prefix, limit = 1) {
        const { pages } = this.get(name);
        if (last < first ||
            byteBase + last - first > 255 ||
            limit < 1 ||
            (prefix !== undefined && prefix + limit - 1 > 255) ||
            pages.some((page) => first <= page.last && last >= page.first)) {
            throw new Error(`Invalid or overlapping text page in '${name}'.`);
        }
        pages.push({ first, last, byteBase, prefix, limit });
    }
    /** Encode the entire value before any bytes are written or its length is reserved. */
    encode(value) {
        const profile = this.get(value.encoding);
        const glyphs = Array.from(value.text);
        if (glyphs.length > MAX_TEXT_BYTES) {
            throw new Error("Encoded text exceeds 65536 glyphs.");
        }
        const selections = this.selectSpellings(profile, glyphs, value.packing);
        const result = [...profile.prefix];
        for (let i = 0; i < glyphs.length;) {
            const selected = selections.get(i);
            if (selected) {
                if (result.length + selected.bytes.length > MAX_TEXT_BYTES) {
                    throw new Error("Encoded text exceeds 65536 bytes.");
                }
                for (const byte of selected.bytes) {
                    result.push(byte);
                }
                i += selected.glyphs.length;
                continue;
            }
            const glyph = profile.glyphs.get(glyphs[i]);
            if (glyph === undefined) {
                throw new Error(`Unmapped glyph '${glyphs[i]}' in '${value.encoding}'.`);
            }
            if (!profile.pages.length && glyph <= 255) {
                result.push(glyph);
                i++;
                continue;
            }
            const page = profile.pages.find(({ first, last }) => first <= glyph && glyph <= last);
            if (!page) {
                throw new Error(`Glyph '${glyphs[i]}' is outside the pages of '${value.encoding}'.`);
            }
            // A run ends at a page boundary or before an explicit alternative spelling.
            const run = [page.byteBase + glyph - page.first];
            while (run.length < page.limit && !selections.has(i + run.length)) {
                const next = profile.glyphs.get(glyphs[i + run.length]);
                if (next === undefined || next < page.first || next > page.last) {
                    break;
                }
                run.push(page.byteBase + next - page.first);
            }
            if (page.prefix !== undefined) {
                result.push(page.prefix + run.length - 1);
            }
            for (const byte of run) {
                result.push(byte);
            }
            i += run.length;
        }
        if (result.length + profile.suffix.length > MAX_TEXT_BYTES) {
            throw new Error("Encoded text exceeds 65536 bytes.");
        }
        for (const byte of profile.suffix) {
            result.push(byte);
        }
        return result;
    }
    selectSpellings(profile, glyphs, packing) {
        const selections = new Map();
        const covered = new Set();
        for (const selection of packing) {
            const spelling = profile.spellings.get(selection.name);
            if (!spelling) {
                throw new Error(`Unknown text spelling '${selection.name}'.`);
            }
            const matchesAt = (start) => spelling.glyphs.every((glyph, index) => glyphs[start + index] === glyph);
            let at = selection.at;
            if (at === undefined) {
                for (let start = 0; start <= glyphs.length - spelling.glyphs.length; start++) {
                    if (!matchesAt(start)) {
                        continue;
                    }
                    if (at !== undefined) {
                        throw new Error(`Text spelling '${selection.name}' needs an explicit glyph index.`);
                    }
                    at = start;
                }
            }
            if (at === undefined || !matchesAt(at)) {
                throw new Error(`Text spelling '${selection.name}' does not match the glyphs.`);
            }
            for (let i = at; i < at + spelling.glyphs.length; i++) {
                if (covered.has(i)) {
                    throw new Error("Text spellings overlap.");
                }
                covered.add(i);
            }
            selections.set(at, spelling);
        }
        return selections;
    }
}
//# sourceMappingURL=text-encoding-engine.js.map