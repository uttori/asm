import { splitInitializerList } from "./struct-initializer.js";

/** An optional named spelling at a zero-based Unicode glyph index. */
export interface TextSpellingSelection {
  /** Source alias name scoped to the selected encoding. */
  name: string;
  /** Zero-based Unicode glyph index. Omit it when the phrase occurs once. */
  at?: number;
}

/** The same typed value is sized by text directives and dataType array fields. */
export interface EncodedText {
  /** Name of the source-declared encoding. */
  encoding: string;
  /** Decoded Unicode source literal. */
  text: string;
  /** Exact alternatives chosen for this occurrence. */
  packing: TextSpellingSelection[];
}

/** Disjoint glyph IDs and the byte offsets and run lengths used to store them. */
interface Page {
  first: number;
  last: number;
  byteBase: number;
  prefix?: number;
  /** Maximum consecutive operands represented by one prefix. */
  limit: number;
}

/** A visible glyph sequence with a known alternative byte representation. */
interface Spelling {
  glyphs: string[];
  bytes: number[];
}

/** A codebook and the byte framing applied to each value. */
interface TextEncoding {
  glyphs: Map<string, number>;
  spellings: Map<string, Spelling>;
  pages: Page[];
  prefix: number[];
  suffix: number[];
}

const MAX_TEXT_BYTES = 65536;

/** Validate source identifiers before they become encoding or alias keys. */
export function textEncodingName(value: string): string {
  if (!/^[A-Z_a-z]\w*$/.test(value)) {
    throw new Error(`Invalid text encoding name '${value}'.`);
  }
  return value;
}

/** Character maps and stored spellings must be known during the first layout pass. */
export function textEncodingInteger(token: string, max = 0xffff): number {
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
export function textLiteral(token: string): string {
  try {
    if (token[0] !== '"') {
      throw new Error("Unquoted text.");
    }
    const value: unknown = JSON.parse(token);
    if (typeof value === "string") {
      return value;
    }
  } catch {
    // Report source syntax without exposing the JSON parser’s host-specific diagnostic.
  }
  throw new Error("Expected a double-quoted text literal with valid escapes.");
}

/** Parse one bracketed list using the assembler’s shared delimiter rules. */
function list(token: string): string[] {
  if (!token.startsWith("[") || !token.endsWith("]")) {
    throw new Error("Expected a bracketed text encoding list.");
  }
  return splitInitializerList(token.slice(1, -1));
}

/** Read transport bytes for framing and exact spellings. */
export function textEncodingBytes(token: string): number[] {
  return list(token).map((item) => textEncodingInteger(item, 255));
}

/** Parse the arguments shared by the standalone directive and byte-array expression. */
export function parseEncodedTextArguments(source: string): EncodedText {
  const args = splitInitializerList(source);
  const [encoding, literal] = args;
  const options = args.at(2);
  if (!encoding || !literal || args.length > 3) {
    throw new Error('Expected Encoding, "text"[, packing: [Spelling, ...]].');
  }
  let packing: TextSpellingSelection[] = [];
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
export function parseEncodedTextExpression(source: string): EncodedText | undefined {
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
  private readonly encodings = new Map<string, TextEncoding>();

  /** Discard declared codecs so the next pass sees definitions in source order. */
  reset(): void {
    this.encodings.clear();
  }

  private get(name: string): TextEncoding {
    const encoding = this.encodings.get(name);
    if (!encoding) {
      throw new Error(`Unknown text encoding '${name}'.`);
    }
    return encoding;
  }

  /** Header and trailer bytes are emitted once per encoded value, including an empty one. */
  define(name: string, prefix: number[], suffix: number[]): void {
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
  map(name: string, literal: string, first: number): void {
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
  alias(name: string, spelling: string, literal: string, bytes: number[]): void {
    const { spellings } = this.get(name);
    if (!literal || !bytes.length || spellings.has(spelling)) {
      throw new Error(`Invalid or duplicate text spelling '${spelling}'.`);
    }
    spellings.set(spelling, { glyphs: Array.from(literal), bytes });
  }

  /** Select how a disjoint glyph range is encoded, optionally prefixing consecutive glyphs as a run. */
  page(
    name: string,
    first: number,
    last: number,
    byteBase: number,
    prefix?: number,
    limit = 1,
  ): void {
    const { pages } = this.get(name);
    if (
      last < first ||
      byteBase + last - first > 255 ||
      limit < 1 ||
      (prefix !== undefined && prefix + limit - 1 > 255) ||
      pages.some((page) => first <= page.last && last >= page.first)
    ) {
      throw new Error(`Invalid or overlapping text page in '${name}'.`);
    }
    pages.push({ first, last, byteBase, prefix, limit });
  }

  /** Encode the entire value before any bytes are written or its length is reserved. */
  encode(value: EncodedText): number[] {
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

  private selectSpellings(
    profile: TextEncoding,
    glyphs: string[],
    packing: TextSpellingSelection[],
  ): Map<number, Spelling> {
    const selections = new Map<number, Spelling>();
    const covered = new Set<number>();
    for (const selection of packing) {
      const spelling = profile.spellings.get(selection.name);
      if (!spelling) {
        throw new Error(`Unknown text spelling '${selection.name}'.`);
      }
      const matchesAt = (start: number) =>
        spelling.glyphs.every((glyph, index) => glyphs[start + index] === glyph);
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
