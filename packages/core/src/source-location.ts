/**
 * A half-open source range.
 */
export type SourceSpan = {
  /** Start offset, inclusive. */
  start: number;
  /** End offset, exclusive. */
  end: number;
  /** Optional 0-based line number. */
  line?: number;
  /** Optional 0-based start column. */
  columnStart?: number;
  /** Optional 0-based end column. */
  columnEnd?: number;
};

/** Zero-based line and UTF-16 character position in a source file. */
export type SourcePosition = {
  /** Zero-based line index. */
  line: number;
  /** Zero-based UTF-16 character offset on the line. */
  character: number;
};

/** Inclusive start and exclusive end positions for editor ranges. */
export type SourceRange = {
  /** Inclusive range start in line/character space. */
  start: SourcePosition;
  /** Exclusive range end in line/character space. */
  end: SourcePosition;
};

/**
 * Creates a source span.
 * @param start The inclusive starting offset.
 * @param end The exclusive ending offset.
 * @param [line] Optional 0-based line number. Operand-local spans omit the property.
 * @returns The source span.
 */
export function createSourceSpan(start: number, end: number, line?: number): SourceSpan {
  // Use fixed shapes to avoid allocating and spreading a temporary object for each token.
  if (line === undefined) {
    return { start, end, columnStart: start, columnEnd: end };
  }
  return { start, end, line, columnStart: start, columnEnd: end };
}

/**
 * Returns a span covering an entire single-line string.
 * @param text The source text.
 * @param [line] Optional 0-based line number.
 * @returns The full-line span.
 */
export function createLineSpan(text: string, line?: number): SourceSpan {
  return createSourceSpan(0, text.length, line);
}

/** Map a token's UTF-16 offsets in a continued command to its physical source line and columns. */
export function createTextSpan(
  text: string,
  start: number,
  end: number,
  line: number,
  lineStarts = sourceLineStarts(text),
): SourceSpan {
  let low = 0;
  let high = lineStarts.length;
  while (low + 1 < high) {
    const middle = (low + high) >>> 1;
    if (lineStarts[middle] <= start) {
      low = middle;
    } else {
      high = middle;
    }
  }
  const column = start - lineStarts[low];
  return createSourceSpan(column, column + end - start, line + low);
}

/** Index physical lines once for large record literals; per-token prefix scans are quadratic. */
export function sourceLineStarts(text: string): number[] {
  const starts = [0];
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) {
    starts.push(at + 1);
  }
  return starts;
}

/**
 * Shifts a span by a column offset.
 * @param span The span to shift.
 * @param offset The offset delta.
 * @param [line] Optional line override.
 * @returns The shifted span.
 */
export function shiftSourceSpan(span: SourceSpan, offset: number, line = span.line): SourceSpan {
  return {
    start: span.start + offset,
    end: span.end + offset,
    line,
    columnStart: span.columnStart === undefined ? undefined : span.columnStart + offset,
    columnEnd: span.columnEnd === undefined ? undefined : span.columnEnd + offset,
  };
}

/**
 * Derives token spans by scanning a normalized line from left to right.
 * @param text The source text to scan.
 * @param tokens The already-tokenized command words.
 * @param [line] Optional 0-based line number.
 * @returns The token spans in token order.
 */
export function deriveTokenSpans(
  text: string,
  tokens: readonly string[],
  line?: number,
): SourceSpan[] {
  if (tokens.length === 0) {
    return [];
  }

  const spans: SourceSpan[] = [];
  let cursor = 0;

  for (const token of tokens) {
    if (!token) {
      spans.push(createSourceSpan(cursor, cursor, line));
      continue;
    }

    const tokenStart = text.indexOf(token, cursor);
    if (tokenStart === -1) {
      spans.push(createSourceSpan(cursor, cursor + token.length, line));
      cursor += token.length;
      continue;
    }

    const tokenEnd = tokenStart + token.length;
    spans.push(createSourceSpan(tokenStart, tokenEnd, line));
    cursor = tokenEnd;
  }

  return spans;
}

/**
 * Converts a span into an explicit line/character range for editor tooling.
 * The current assembler spans are line-local and use zero-based columns.
 * @param span The span to convert.
 * @param [fallbackLine] Optional line when the span omits one.
 * @returns The normalized source range.
 */
export function sourceSpanToRange(span: SourceSpan, fallbackLine = span.line ?? 0): SourceRange {
  const line = span.line ?? fallbackLine;
  const startCharacter = span.columnStart ?? span.start;
  const endCharacter = span.columnEnd ?? span.end;
  return {
    start: {
      line,
      character: startCharacter,
    },
    end: {
      line,
      character: endCharacter,
    },
  };
}
