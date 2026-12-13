import { parseDirectiveExpression } from "../ir/directive-arguments.js";
import { type ExpressionNode } from "../ir/expression-node.js";

/**
 * Small, deliberately separate grammar for named records. Expressions remain
 * assembler expressions. This parser only recognizes their outer delimiters.
 * Do not use split(','): arrays and functions both contain their own commas.
 * @param text Comma-separated fields or expressions.
 * @returns Complete items with their nested expressions intact.
 */
export function splitInitializerList(text: string): string[] {
  const entries: string[] = [];
  // Store the expected closer so matching a nested pair needs only a pop and comparison.
  const stack: string[] = [];
  let quote = "";
  let start = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quote) {
      if (char === quote && text[index - 1] !== "\\") {
        quote = "";
      }
      continue;
    }
    switch (char) {
      case '"':
      case "'":
        quote = char;
        break;
      case "(":
        stack.push(")");
        break;
      case "[":
        stack.push("]");
        break;
      case "{":
        stack.push("}");
        break;
      case ")":
      case "]":
      case "}":
        if (stack.pop() !== char) {
          throw new Error("Mismatched initializer delimiters.");
        }
        break;
      case ",": {
        if (stack.length !== 0) {
          break;
        }
        const entry = text.slice(start, index).trim();
        if (!entry) {
          throw new Error("Empty initializer item.");
        }
        entries.push(entry);
        start = index + 1;
        break;
      }
    }
  }
  if (quote || stack.length) {
    throw new Error("Unclosed initializer delimiter.");
  }
  const last = text.slice(start).trim();
  if (last) {
    entries.push(last);
  } // One trailing comma is allowed.
  return entries;
}

/** Locate the record's physical opening brace, skipping index expressions and braced defines. */
export function structInitializerStart(text: string): number {
  let depth = 0;
  let quote = "";
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quote) {
      if (char === "\\") {
        index++;
      } else if (char === quote) {
        quote = "";
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "{" && depth === 0 && text[index - 1] !== "!") {
      return index;
    } else if ("([{".includes(char)) {
      depth++;
    } else if (")]}".includes(char)) {
      depth--;
    }
  }
  throw new Error("dataStruct requires a brace-delimited initializer.");
}

/**
 * Parse field names and scalar/array shapes without evaluating assembler expressions.
 * @param text One brace-delimited record literal.
 * @returns Unique names and unevaluated values.
 */
export function parseStructInitializer(
  text: string,
): Map<string, StructInitializerValue | StructInitializerValue[]> {
  return new Map(parseStructInitializerEntries(text).map((field) => [field.name, field.value]));
}

/** One scalar expression; spelling is retained only for diagnostics and field attribution. */
export type StructInitializerValue = {
  /** Original field value spelling for diagnostics. */
  text: string;
  /** Parsed initializer expression evaluated during struct emission. */
  expression: ExpressionNode;
};

/** Field spelling and UTF-16 offsets into the original brace-delimited literal. */
type StructInitializerField = {
  /** Field path name including dotted struct members. */
  name: string;
  /** Start of the field identifier, including dotted field paths. */
  start: number;
  /** Original spelling and offset of each scalar or array element. */
  expressions: { text: string; start: number }[];
};

/** An initializer field with values ready for evaluation during emission. */
export type StructInitializerEntry = StructInitializerField & {
  /** Scalar or array initializer values for the field. */
  value: StructInitializerValue | StructInitializerValue[];
};

/** Read a complete fixed initializer before publishing any reference locations. */
export function scanStructInitializerFields(text: string): StructInitializerField[] {
  return readStructInitializerFields(text, (name, start, expressions) => ({
    name,
    start,
    expressions,
  }));
}

/** Parse fixed-layout values with emitter semantics and retain their source offsets. */
export function parseStructInitializerEntries(text: string): StructInitializerEntry[] {
  return readStructInitializerFields(text, (name, start, expressions, array) => {
    const value = array
      ? expressions.map((expression) => parseInitializerValue(expression.text))
      : parseInitializerValue(expressions[0].text);
    return { name, value, start, expressions };
  });
}

/** Share delimiter checks and physical offsets while letting each caller choose its field representation. */
function readStructInitializerFields<Field>(
  text: string,
  field: (
    name: string,
    start: number,
    expressions: StructInitializerField["expressions"],
    array: boolean,
  ) => Field,
): Field[] {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    throw new Error("dataStruct requires a named initializer: { field = value }.");
  }
  const fields: Field[] = [];
  const names = new Set<string>();
  let cursor = text.indexOf("{") + 1;
  for (const entry of splitInitializerList(trimmed.slice(1, -1))) {
    const start = text.indexOf(entry, cursor);
    cursor = start + entry.length;
    const match = entry.match(/^([A-Z_a-z][\w.]*)\s*=\s*(.+)$/s);
    if (!match) {
      throw new Error(`Expected 'field = value' in initializer: ${entry}`);
    }
    const [, name, value] = match;
    if (names.has(name)) {
      throw new Error(`Duplicate initializer field '${name}'.`);
    }
    names.add(name);
    const valueStart = start + entry.length - value.length;
    if (value.startsWith("[")) {
      if (!value.endsWith("]")) {
        throw new Error(`Unclosed array initializer '${name}'.`);
      }
      let elementCursor = valueStart + 1;
      const values = splitInitializerList(value.slice(1, -1));
      const expressions = values.map((expression) => {
        const expressionStart = text.indexOf(expression, elementCursor);
        elementCursor = expressionStart + expression.length;
        return { text: expression, start: expressionStart };
      });
      fields.push(field(name, start, expressions, true));
    } else {
      fields.push(field(name, start, [{ text: value, start: valueStart }], false));
    }
  }
  return fields;
}

/** Initializer values use numeric operand semantics; record delimiters have already been removed. */
function parseInitializerValue(text: string): StructInitializerValue {
  // A define may supply commas or quoting inside a call. Bind that source fragment before
  // evaluating the resulting expression, just as numeric directive operands do.
  return { text, expression: parseDirectiveExpression(text) };
}

/**
 * Only named record statements gain implicit brace continuation, not legacy source.
 * @param text Buffered command including the current physical line.
 * @returns Whether another physical line is needed to close the literal.
 */
export function isOpenStructInitializer(text: string): boolean {
  if (!/^(?:datastruct\b|\[)/i.test(text.trimStart())) {
    return false;
  }
  let depth = 0;
  let quote = "";
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quote) {
      if (char === quote && text[index - 1] !== "\\") {
        quote = "";
      }
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "{") {
      depth++;
    } else if (char === "}") {
      depth--;
    }
  }
  return depth > 0;
}
