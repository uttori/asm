import {
  parseStructInitializerEntries,
  splitInitializerList,
  type StructInitializerEntry,
} from "../services/struct-initializer.js";
import { parseDirectiveExpression } from "./directive-arguments.js";
import { type ExpressionNode } from "./expression-node.js";
import { compileFunctionTemplate, type FunctionTemplate } from "./function-template.js";
import {
  syntaxArray,
  syntaxExpression,
  syntaxLiteral,
  syntaxNumber,
  syntaxOptional,
  syntaxRecord,
  syntaxString,
  syntaxUnion,
} from "./syntax-codec.js";

/** Parsed declaration syntax is reusable across passes; all addresses and counts remain expressions. */
export type DeclarationNode =
  | { kind: "invalid"; context: "function" | "character" | "struct"; message: string }
  | { kind: "character"; character: string; expression: ExpressionNode }
  | { kind: "function"; name: string; template: FunctionTemplate }
  | {
      kind: "struct";
      name: string;
      parent?: string;
      layout?: string;
      base?: ExpressionNode;
      baseText?: string;
    }
  | {
      kind: "endStruct";
      options: readonly { name: "align" | "count" | "firstindex"; expression: ExpressionNode }[];
    }
  | {
      kind: "structField";
      name: string;
      storage?: { width: number; count?: ExpressionNode };
      skip?: ExpressionNode;
      error?: string;
    }
  | { kind: "typedDataStruct"; name: string; typeName: string; initializer: string }
  | { kind: "dataStruct"; reference: RecordReference; fields: readonly StructInitializerEntry[] }
  | {
      kind: "dataStructRow";
      index: ExpressionNode;
      indexText: string;
      fields: readonly StructInitializerEntry[];
    }
  | {
      kind: "dataStructs";
      name: string;
      layout?: string;
      count?: ExpressionNode;
      firstIndex?: ExpressionNode;
    }
  | { kind: "endDataStructs"; argumentCount: number };

/** The index is evaluated in the current pass, independently of the declaration's physical spelling. */
export type RecordReference = {
  /** Previously declared dataStruct record name. */
  name: string;
  /** Unevaluated logical record index; undefined addresses record 0. */
  index?: ExpressionNode;
  /** Reference spelling used in diagnostics. */
  text: string;
};

/** Parses declaration operand text as a directive expression. */
const expression = (text: string): ExpressionNode => parseDirectiveExpression(text);

/** Parse candidates only. Diagnostics are inert until the declaration is selected for execution. */
export function parseDeclarationNode(
  text: string,
  words: readonly string[],
): DeclarationNode | undefined {
  try {
    return parseDeclaration(text, words);
  } catch (cause) {
    let context: "function" | "character" | "struct" = "struct";
    if (text.toLowerCase().includes("function")) {
      context = "function";
    } else if (text.startsWith("'") || text.startsWith('"')) {
      context = "character";
    }
    return {
      kind: "invalid",
      context,
      message: cause instanceof Error ? cause.message : String(cause),
    };
  }
}

/** Grammar recognition belongs here, including context-sensitive struct fields and table rows. */
function parseDeclaration(text: string, words: readonly string[]): DeclarationNode | undefined {
  const keyword = (words[0] ?? "").toLowerCase();
  if (keyword.startsWith("'") || keyword.startsWith('"')) {
    const match = /^'([\S\s])'\s*=\s*(.+)$/.exec(text) ?? /^"([\S\s])"\s*=\s*(.+)$/.exec(text);
    if (match) {
      return { kind: "character", character: match[1], expression: expression(match[2].trim()) };
    }
    if (words.length === 3 && words[1] === "=") {
      const character = words[0].replace(/["']/g, "");
      if (character.length !== 1) {
        throw new Error("Character mapping requires format: 'char' = value");
      }
      return { kind: "character", character, expression: expression(words[2]) };
    }
  }
  const functionSource = text.includes("function") ? text.replace(/^[\w $.?]+:\s*/, "") : text;
  if (
    functionSource.toLowerCase().startsWith("function") &&
    !functionSource.trimEnd().endsWith("\\")
  ) {
    // Preserve the existing case-sensitive declaration grammar and optional parameter list.
    // eslint-disable-next-line security/detect-unsafe-regex -- Repeated fields are separated by mandatory delimiters.
    const match = /^function\s+(\w+)(?:\(([\s\w,]*)\))?\s*=\s*(.+)$/.exec(
      functionSource.replace(/\\\s*\n/g, ""),
    );
    if (!match) {
      throw new Error("Invalid function definition syntax.");
    }
    const parameters = (match.at(2) ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    return {
      kind: "function",
      name: match[1],
      template: compileFunctionTemplate(match[3].trim(), parameters),
    };
  }
  if (keyword === "struct") {
    if (words.length < 2) {
      throw new Error("Struct definition requires at least two parameters.");
    }
    if (words[2]?.toLowerCase() === "extends") {
      if (words.length < 4) {
        throw new Error("Struct extension must specify a parent struct.");
      }
      return { kind: "struct", name: words[1], parent: words[3] };
    }
    if (
      words[3]?.toLowerCase() === "using" ||
      (words.length > 3 && words[2].toLowerCase() === "using")
    ) {
      if (
        words.length !== 5 ||
        words[3].toLowerCase() !== "using" ||
        !/^[A-Z_a-z]\w*$/.test(words[4])
      ) {
        throw new Error("Expected 'struct name base using layout'.");
      }
      return {
        kind: "struct",
        name: words[1],
        base: expression(words[2]),
        baseText: words[2],
        layout: words[4],
      };
    }
    if (words.length > 2) {
      return { kind: "struct", name: words[1], base: expression(words[2]), baseText: words[2] };
    }
    return { kind: "struct", name: words[1] };
  }
  if (keyword === "endstruct") {
    const options: Extract<DeclarationNode, { kind: "endStruct" }>["options"][number][] = [];
    const seen = new Set<string>();
    for (let index = 1; index < words.length; index += 2) {
      const name = words[index].toLowerCase();
      if (
        (name !== "align" && name !== "count" && name !== "firstindex") ||
        seen.has(name) ||
        index + 1 >= words.length
      ) {
        if (words[1]?.toLowerCase() === "align") {
          throw new Error("endstruct align requires a single alignment parameter.");
        }
        throw new Error("endstruct accepts [align value] [count value] [firstindex value].");
      }
      seen.add(name);
      options.push({ name, expression: expression(words[index + 1]) });
    }
    return { kind: "endStruct", options };
  }
  if (keyword.startsWith(".")) {
    const name = words[0].replace(/:$/, "").slice(1);
    const declaration = words.slice(1).join(" ");
    // eslint-disable-next-line security/detect-unsafe-regex -- Repeated fields are separated by mandatory delimiters.
    const typed = /^(db|dw|dl|dd)(?:\s*\[([^\]]+)])?$/i.exec(declaration);
    if (typed) {
      const count = typed.at(2);
      const storage = {
        width: ["db", "dw", "dl", "dd"].indexOf(typed[1].toLowerCase()) + 1,
        ...(count === undefined ? {} : { count: expression(count) }),
      };
      return { kind: "structField", name, storage };
    }
    if (/^(db|dw|dl|dd)\b/i.test(declaration)) {
      return { kind: "structField", name, error: declaration };
    }
    if (words[1]?.toLowerCase() === "skip") {
      if (words.length !== 3) {
        throw new Error(`skip directive in struct requires exactly one parameter: ${words.length}`);
      }
      return { kind: "structField", name, skip: expression(words[2]) };
    }
    return { kind: "structField", name };
  }
  if (keyword === "datastructs") {
    const signature = words.slice(1).join(" ");
    const separator = signature.indexOf(":");
    if (separator !== -1) {
      const name = signature.slice(0, separator).trim();
      const [layout, ...options] = signature
        .slice(separator + 1)
        .trim()
        .split(/\s+/);
      const identifier = /^[A-Z_a-z]\w*$/;
      const [countKeyword, count, firstKeyword, firstIndex] = options;
      const validBounds =
        [0, 2, 4].includes(options.length) &&
        (options.length < 2 || countKeyword.toLowerCase() === "count") &&
        (options.length < 4 || firstKeyword.toLowerCase() === "firstindex");
      if (!identifier.test(name) || !identifier.test(layout) || !validBounds) {
        throw new Error("Expected dataStructs Name: Layout [count N [firstindex I]].");
      }
      return {
        kind: "dataStructs",
        name,
        layout,
        ...(count && { count: expression(count) }),
        ...(firstIndex && { firstIndex: expression(firstIndex) }),
      };
    }
    if (words.length !== 2) {
      throw new Error("dataStructs requires one previously defined struct name.");
    }
    return { kind: "dataStructs", name: words[1] };
  }
  if (keyword === "enddatastructs") {
    return { kind: "endDataStructs", argumentCount: words.length - 1 };
  }
  if (keyword === "datastruct") {
    const args = splitInitializerList(words.slice(1).join(" "));
    if (args.length !== 2) {
      throw new Error("dataStruct syntax: dataStruct Record[index], { field = value }.");
    }
    const typed = /^([A-Z_a-z]\w*)\s*:\s*([A-Z_a-z]\w*)$/.exec(args[0]);
    if (typed) {
      return { kind: "typedDataStruct", name: typed[1], typeName: typed[2], initializer: args[1] };
    }
    // oxlint-disable-next-line security/detect-unsafe-regex -- The optional index is bracket-delimited after the identifier.
    const reference = /^([A-Z_a-z][\w.]*)(?:\[([^\]]+)])?$/.exec(args[0]);
    if (!reference) {
      throw new Error(`Unknown dataStruct record '${args[0]}'.`);
    }
    const index = reference.at(2);
    return {
      kind: "dataStruct",
      reference: {
        name: reference[1],
        text: args[0],
        ...(index === undefined ? {} : { index: expression(index) }),
      },
      fields: parseStructInitializerEntries(args[1]),
    };
  }
  if (keyword.startsWith("[")) {
    const row = /^\[([^\]]+)]\s*=\s*({.*})$/s.exec(text);
    if (row) {
      return {
        kind: "dataStructRow",
        index: expression(row[1]),
        indexText: row[1],
        fields: parseStructInitializerEntries(row[2]),
      };
    }
  }
  return undefined;
}

/** Activate a saved parser diagnostic without reinterpreting a declaration's source text. */
export function checkedDeclaration(
  node: DeclarationNode | undefined,
): Exclude<DeclarationNode, { kind: "invalid" }> | undefined {
  if (node?.kind === "invalid") {
    throw new Error(node.message);
  }
  return node;
}

const initializerValue = syntaxRecord({ text: syntaxString, expression: syntaxExpression });
const initializerField = syntaxRecord({
  name: syntaxString,
  value: syntaxUnion(initializerValue, syntaxArray(initializerValue)),
  start: syntaxNumber,
  expressions: syntaxArray(syntaxRecord({ text: syntaxString, start: syntaxNumber })),
});
/** Only executable record/declaration variants cross the directive transport boundary. */
export const structDeclarationGuard = syntaxUnion(
  syntaxRecord({
    kind: syntaxLiteral("struct"),
    name: syntaxString,
    parent: syntaxOptional(syntaxString),
    layout: syntaxOptional(syntaxString),
    base: syntaxOptional(syntaxExpression),
    baseText: syntaxOptional(syntaxString),
  }),
  syntaxRecord({
    kind: syntaxLiteral("endStruct"),
    options: syntaxArray(
      syntaxRecord({
        name: syntaxUnion(
          syntaxLiteral("align"),
          syntaxLiteral("count"),
          syntaxLiteral("firstindex"),
        ),
        expression: syntaxExpression,
      }),
    ),
  }),
  syntaxRecord({
    kind: syntaxLiteral("dataStruct"),
    reference: syntaxRecord({
      name: syntaxString,
      text: syntaxString,
      index: syntaxOptional(syntaxExpression),
    }),
    fields: syntaxArray(initializerField),
  }),
  syntaxRecord({
    kind: syntaxLiteral("typedDataStruct"),
    name: syntaxString,
    typeName: syntaxString,
    initializer: syntaxString,
  }),
  syntaxRecord({
    kind: syntaxLiteral("dataStructs"),
    name: syntaxString,
    layout: syntaxOptional(syntaxString),
    count: syntaxOptional(syntaxExpression),
    firstIndex: syntaxOptional(syntaxExpression),
  }),
  syntaxRecord({ kind: syntaxLiteral("endDataStructs"), argumentCount: syntaxNumber }),
);
