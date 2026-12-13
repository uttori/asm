import { parseDirectiveExpression } from "../ir/directive-arguments.js";
import type { ExpressionNode } from "../ir/expression-node.js";
import type { SyntaxParseInput } from "../ir/source-syntax.js";
import {
  syntaxArray,
  syntaxExpression,
  syntaxLiteral,
  syntaxNumber,
  syntaxOptional,
  syntaxRecord,
  syntaxUnion,
} from "../ir/syntax-codec.js";
import { splitInitializerList } from "../services/struct-initializer.js";
import type { DirectiveRegistry } from "./registry.js";
import type { FillPadDirectiveContext } from "./types.js";

/** Repeating fill pattern length. LCM of byte/word/long/dword widths. */
const FILL_PATTERN_SIZE = 12;

const PATTERN_WIDTH: Partial<Record<string, number>> = {
  fillbyte: 1,
  fillword: 2,
  filllong: 3,
  filldword: 4,
  padbyte: 1,
  padword: 2,
  padlong: 3,
  paddword: 4,
};

/**
 * Returns the little-endian unit width for a fill* or pad* pattern directive.
 * @param keyword The directive keyword.
 * @param kind Pattern family, used in the error message.
 * @returns Width in bytes.
 * @throws {Error} If `keyword` is not a recognized pattern directive for `kind`.
 */
const patternWidth = (keyword: string, kind: "fill" | "pad"): number => {
  if (!keyword.startsWith(kind)) {
    throw new Error(`Unrecognized ${kind} directive.`);
  }
  const width = PATTERN_WIDTH[keyword];
  if (width === undefined) {
    throw new Error(`Unrecognized ${kind} directive.`);
  }
  return width;
};

/**
 * Writes `length` little-endian repeats of `value` into `dest`.
 * @param value Source integer.
 * @param width Bytes consumed from `value` per repeat.
 * @param dest Destination buffer.
 * @param length Number of bytes to store.
 */
const writeLittleEndianRepeats = (
  value: number,
  width: number,
  dest: number[],
  length: number,
): void => {
  const unit = value >>> 0;
  const bytes = [unit & 0xff, (unit >>> 8) & 0xff, (unit >>> 16) & 0xff, (unit >>> 24) & 0xff];
  for (let i = 0; i < length; i++) {
    dest[i] = bytes[i % width];
  }
};

/** Shared pattern grammar; width is measured in bytes and the value remains unresolved. */
const parsePattern = (words: readonly string[], kind: "fill" | "pad") => {
  const width = patternWidth(words[0], kind);
  if (words.length !== 2) {
    throw new Error(`${words[0].toUpperCase()} directive requires exactly one parameter.`);
  }
  return { width, expression: parseDirectiveExpression(words[1]) };
};

/** Install a pattern after evaluating its value in the current assembly stage. */
const executePattern = (
  context: FillPadDirectiveContext,
  kind: "fill" | "pad",
  { width, expression }: ReturnType<typeof parsePattern>,
): void => {
  const value = context.operandResolver.getnum(expression);
  if (kind === "fill") {
    writeLittleEndianRepeats(value, width, context.session.fillbyte, FILL_PATTERN_SIZE);
  } else {
    context.session.padUnit = width;
    writeLittleEndianRepeats(value, width, context.session.padbyte, width);
  }
};

/**
 * Sets the 12-byte fill pattern used by later `fill` directives.
 * @param ctx The directive context.
 * @param words `fillbyte` / `fillword` / `filllong` / `filldword` plus value.
 * @throws {Error} If the keyword is unknown or exactly one parameter is not supplied.
 */
export const handleFillPattern = (ctx: FillPadDirectiveContext, words: readonly string[]): void => {
  executePattern(ctx, "fill", parsePattern(words, "fill"));
};

/**
 * Emits `count` bytes of the current fill pattern.
 * @param ctx The directive context.
 * @param words `fill` plus the byte count.
 * @throws {Error} If exactly one parameter is not supplied.
 */
export const handleFill = (ctx: FillPadDirectiveContext, words: readonly string[]): void => {
  executeFill(ctx, parseFill({ words }));
};

/**
 * Sets the pad unit and little-endian pad bytes used by later `pad` directives.
 * @param ctx The directive context.
 * @param words `padbyte` / `padword` / `padlong` / `paddword` plus value.
 * @throws {Error} If the keyword is unknown or exactly one parameter is not supplied.
 */
export const handlePadPattern = (ctx: FillPadDirectiveContext, words: readonly string[]): void => {
  executePattern(ctx, "pad", parsePattern(words, "pad"));
};

/**
 * Pads with the current pad pattern.
 * With no address, writes until the next 64K bank boundary. With an address, writes
 * until that logical address (mapped through output offsets). A target at or before the
 * current PC is a no-op.
 * @param ctx The directive context.
 * @param words `pad` and an optional logical address.
 * @throws {Error} If more than one parameter is supplied, or the target does not map to output.
 */
export const handlePad = (ctx: FillPadDirectiveContext, words: readonly string[]): void => {
  executePad(ctx, parsePad({ words }));
};

/**
 * Registers fill/pad pattern and emit directives.
 * @param registry The directive registry.
 * @param context The fill/pad directive context.
 */
export const registerFillPadDirectives = (
  registry: DirectiveRegistry,
  context: FillPadDirectiveContext,
): void => {
  const registerPattern = (kind: "fill" | "pad", keywords: readonly string[]): void => {
    registry.registerImmutableTyped(
      keywords,
      ({ words }) => parsePattern(words, kind),
      syntaxRecord({ width: syntaxNumber, expression: syntaxExpression }),
      (payload) => executePattern(context, kind, payload),
    );
  };
  registerPattern("fill", ["fillbyte", "fillword", "filllong", "filldword"]);
  registerPattern("pad", ["padbyte", "padword", "padlong", "paddword"]);
  registry.registerImmutableTyped(
    "fillwith",
    parseFillWith,
    syntaxRecord({
      pattern: syntaxUnion(
        syntaxExpression,
        syntaxRecord({ bytes: syntaxArray(syntaxExpression) }),
      ),
      length: syntaxExpression,
    }),
    ({ pattern, length }) => {
      const count = context.operandResolver.getnum(length);
      if (!Number.isSafeInteger(count) || count < 0 || count > 2 ** context.session.addressWidth) {
        // Forward label differences can be negative until layout assigns both endpoints.
        if (context.operandResolver.deps.shouldDeferExpressionEvaluation()) {
          return;
        }
        throw new Error(
          "fillWith length must be a nonnegative byte count within the target address space.",
        );
      }
      // Only the count determines layout. Per-byte writes retain mapper transitions across banks.
      const bytes = context.operandResolver.deps.shouldDeferExpressionEvaluation()
        ? [0]
        : resolveFillWithPattern(context, pattern);
      if (!bytes.length) {
        throw new Error("fillWith requires a nonempty pattern.");
      }
      for (let index = 0; index < count; index++) {
        context.session.write1(bytes[index % bytes.length]);
      }
    },
  );
  registry.registerImmutableTyped(
    "fill",
    parseFill,
    syntaxRecord({ expression: syntaxExpression }),
    (payload) => executeFill(context, payload),
  );
  registry.registerImmutableTyped(
    "pad",
    parsePad,
    syntaxRecord({ operation: syntaxLiteral("pad"), address: syntaxOptional(syntaxExpression) }),
    (payload) => executePad(context, payload),
  );
};

/** Keep byte-list boundaries and deferred expressions intact across assembly passes. */
function parseFillWith({ words }: SyntaxParseInput) {
  const call = words.slice(1).join(" ").trim();
  if (!call.startsWith("(") || !call.endsWith(")")) {
    throw new Error("Expected fillWith(pattern, length).");
  }
  const args = splitInitializerList(call.slice(1, -1));
  if (args.length !== 2) {
    throw new Error("fillWith requires exactly two arguments.");
  }
  const [source, length] = args;
  return { pattern: parseFillWithPattern(source), length: parseDirectiveExpression(length) };
}

/** Preserve a list of independently evaluated byte expressions or the original scalar literal. */
function parseFillWithPattern(source: string) {
  return source.startsWith("[") && source.endsWith("]")
    ? {
        bytes: splitInitializerList(source.slice(1, -1)).map((item) =>
          parseDirectiveExpression(item),
        ),
      }
    : parseDirectiveExpression(source);
}

/** Validate every element before emission, including the unused suffix of a partial repetition. */
function resolveFillWithPattern(
  context: FillPadDirectiveContext,
  input: ExpressionNode | { readonly bytes: readonly ExpressionNode[] },
): number[] {
  let pattern = input;
  // A lexical define can supply a whole list or a width-bearing literal such as $00FF.
  if ("type" in pattern && pattern.type === "template" && pattern.form === "source") {
    pattern = parseFillWithPattern(context.session.resolvedefines(pattern.text));
  }
  if (!("bytes" in pattern)) {
    return scalarPatternBytes(context, pattern);
  }
  return pattern.bytes.map((item) => {
    const value = context.operandResolver.getnum(item);
    if (!Number.isInteger(value) || value < 0 || value > 255) {
      throw new Error("fillWith byte-list elements must be integers in 0..255.");
    }
    return value;
  });
}

/** Encode literal formatting exactly. Other scalar expressions use their shortest unsigned byte width. */
function scalarPatternBytes(
  context: FillPadDirectiveContext,
  expression: ExpressionNode,
): number[] {
  const literal = expression.type === "literal" ? expression.value : "";
  let hex: string;
  // Reading the literal spelling preserves leading zeroes and values beyond Number precision.
  if (/^(?:\$|0x)[\da-f]+$/i.test(literal)) {
    hex = literal.replace(/^(?:\$|0x)/i, "");
  } else if (/^%[01]+$/.test(literal)) {
    const bits = literal.slice(1);
    hex = BigInt("0b" + bits)
      .toString(16)
      .padStart(Math.ceil(bits.length / 4), "0");
  } else if (/^\d+$/.test(literal)) {
    hex = BigInt(literal).toString(16);
  } else {
    const value = context.operandResolver.getnum(expression);
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error("fillWith scalar expression must resolve to a nonnegative safe integer.");
    }
    hex = value.toString(16);
  }
  const bytes: number[] = [];
  for (let end = hex.length; end > 0; end -= 2) {
    bytes.push(Number.parseInt(hex.slice(Math.max(0, end - 2), end), 16));
  }
  return bytes;
}

/** Shared source/public-entry grammar for `fill`. */
const parseFill = ({ words }: Pick<SyntaxParseInput, "words">) => {
  if (words.length !== 2) {
    throw new Error("FILL directive requires exactly one parameter (number of bytes to fill).");
  }
  return { expression: parseDirectiveExpression(words[1]) };
};

/** Applies a parsed `fill` operation to the current stage. */
const executeFill = (
  context: FillPadDirectiveContext,
  { expression }: ReturnType<typeof parseFill>,
): void => {
  const count = context.operandResolver.getnum(expression);
  for (let index = 0; index < count; index++) {
    context.session.write1(context.session.fillbyte[index % FILL_PATTERN_SIZE]);
  }
};

/** Shared source/public-entry grammar for `pad`. */
const parsePad = ({ words }: Pick<SyntaxParseInput, "words">) => {
  if (words.length > 2) {
    throw new Error("PAD directive accepts zero or one parameter.");
  }
  return {
    operation: "pad" as const,
    address: words.length === 2 ? parseDirectiveExpression(words[1]) : undefined,
  };
};

/** Applies a parsed `pad` operation to the current stage. */
const executePad = (
  context: FillPadDirectiveContext,
  { address }: ReturnType<typeof parsePad>,
): void => {
  const { session, operandResolver } = context;
  let gap = 0x10000 - (session.currentTargetAddress & 0xffff);
  if (address) {
    const targetAddress = operandResolver.getnum(address);
    const targetPC = session.outputWriter.toOutputOffset(targetAddress);
    if (targetPC < 0) {
      throw new Error(`Target address ${targetAddress.toString(16)} does not map to output.`);
    }
    const currentPC = session.outputWriter.toOutputOffset(session.currentTargetAddress);
    if (targetPC <= currentPC) {
      return;
    }
    gap = targetPC - currentPC;
  }
  for (let index = 0; index < gap; index++) {
    session.write1(session.padbyte[index % session.padUnit]);
  }
};
