import type { SourceSpan } from "../source-location.js";
import type { ExpressionNode } from "./expression-node.js";
import type { CommandProvenance, NormalizedCommand } from "./normalized-command.js";
import type { LabelStatement, NumericDataStatement } from "./statement-node.js";

/** JSON-safe plugin data. No live state, resolved values, capabilities or callbacks belong here. */
export type SyntaxValue =
  | null
  | boolean
  | number
  | string
  | readonly SyntaxValue[]
  | { readonly [key: string]: SyntaxValue };
/** Exact lexical occurrence; spans use UTF-16 columns and zero-based physical lines. */
export type SyntaxToken = {
  /** Exact source spelling for the token. */
  readonly text: string;
  /** UTF-16 span on the physical source line. */
  readonly span: SourceSpan;
};
/** A pure parse result; errors become active only if execution reaches this occurrence. */
export type ContributionSyntax = {
  readonly kind: "plugin";
  readonly contributionId: string;
  readonly grammarVersion: string;
} & (
  | { readonly payload: SyntaxValue; readonly error?: never }
  | { readonly error: string; readonly payload?: never }
);

/** Contracts for the later declaration/data/resource migrations; leaves retain source spelling. */
export type DeclarationSyntax = {
  /** Discriminator fixed to declaration for syntax tree narrowing. */
  readonly kind: "declaration";
  /** Which declaration grammar produced this syntax subtree. */
  readonly declaration:
    | "assignment"
    | "define"
    | "function"
    | "macro"
    | "struct"
    | "union"
    | "dataStruct"
    | "namespace"
    | "characterTable";
  /** Primary identifier token for the declaration. */
  readonly name: SyntaxToken;
  /** Formal parameter tokens when the declaration accepts arguments. */
  readonly parameters: readonly SyntaxToken[];
  /** Nested syntax nodes forming the declaration body. */
  readonly body: readonly SourceSyntax[];
  /** Optional initializer expression for value-bearing declarations. */
  readonly value?: ExpressionNode;
};
/** One row in a data directive: expression, string literal, or struct initializer. */
export type DataItemSyntax =
  | {
      readonly kind: "expression";
      readonly expression: ExpressionNode;
      readonly spelling: SyntaxToken;
    }
  | { readonly kind: "string"; readonly spelling: SyntaxToken; readonly value: string }
  | {
      readonly kind: "initializer";
      readonly fields: readonly { readonly name?: SyntaxToken; readonly value: DataItemSyntax }[];
    };
/** Segment in a macro or template body mixing literal text and symbolic references. */
export type TemplateSegmentSyntax =
  | { readonly kind: "text"; readonly token: SyntaxToken }
  | {
      readonly kind: "reference";
      readonly reference: "argument" | "define" | "variadic";
      readonly token: SyntaxToken;
      readonly index?: ExpressionNode;
    };

/** Inline data borrows its parent's occurrence instead of duplicating provenance and parsed text. */
export type NumericDataFragment = {
  /** Discriminator marking inline numeric data embedded in another command. */
  readonly kind: "numericDataFragment";
  /** Normalized directive mnemonic hosting the inline data tokens. */
  readonly command: string;
  /** Index of the first data token in the containing command; avoids duplicating its token array. */
  readonly wordOffset: number;
  /** Parsed numeric data statement shared with standalone data directives. */
  readonly statement: NumericDataStatement;
};

/** Source syntax is immutable and stage-independent; binding owns values and side effects. */
export type SourceSyntax =
  | { readonly kind: "label"; readonly statement: LabelStatement }
  | {
      readonly kind: "sequence";
      readonly declaration: LabelStatement;
      readonly following: NormalizedCommand | NumericDataFragment;
    }
  | { readonly kind: "numericData"; readonly statement: NumericDataStatement }
  | DeclarationSyntax
  | {
      readonly kind: "data";
      readonly width: 1 | 2 | 3 | 4;
      readonly items: readonly DataItemSyntax[];
    }
  | {
      readonly kind: "resource";
      readonly operation: "include" | "binary" | "asset";
      readonly path: SyntaxToken;
      readonly arguments: readonly DataItemSyntax[];
    }
  | { readonly kind: "template"; readonly segments: readonly TemplateSegmentSyntax[] }
  | {
      readonly kind: "invocation";
      readonly name: SyntaxToken;
      readonly arguments: readonly SyntaxToken[];
    }
  | ContributionSyntax;

/** A parser receives detached syntax only, never a session or evaluator. */
export type SyntaxParseInput = {
  /** Preparsed core declaration, when present; copied data with no session bindings. */
  readonly declaration?: import("./declaration-node.js").DeclarationNode;
  /** Directive or statement keyword being parsed. */
  readonly keyword: string;
  /** Raw command text after normalization. */
  readonly text: string;
  /** Tokenized words split from the command line. */
  readonly words: readonly string[];
  /** Provenance tying the parse back to a physical source occurrence. */
  readonly source: CommandProvenance;
};
/** Plugin-owned syntax grammar with versioned payloads and validation hooks. */
export interface SyntaxGrammar {
  /** Change whenever accepted syntax or payload schema changes; part of cache/worker identity. */
  readonly version: string;
  /** Parses one command occurrence into a JSON-safe syntax payload. */
  parse(input: SyntaxParseInput): SyntaxValue;
  /** Validate both fresh results and deserialized payloads before binding/execution. */
  validate(payload: SyntaxValue): boolean;
}

/**
 * Copy a bounded plain JSON tree without invoking accessors or preserving prototypes.
 * Reject cyclic/host objects early so worker snapshots cannot silently change their meaning.
 * Allow up to 1,000,000 values and 128 nesting levels (the root is level zero).
 */
export function copySyntaxValue(value: unknown): SyntaxValue {
  return copySyntaxTree(value, false);
}

/** Only roots copied and recursively frozen here may bypass later defensive copies. */
const immutableRoots = new WeakSet<object>();

/** Detach and freeze a bounded JSON tree; never freeze caller-owned parser or transport objects. */
export function immutableSyntaxValue(value: unknown): SyntaxValue {
  const result = copySyntaxTree(value, true);
  if (result !== null && typeof result === "object") {
    immutableRoots.add(result);
  }
  return result;
}

/** Decode and freeze an owned JSON payload without copying its tree again. */
export function immutableSyntaxFromJson(json: string): SyntaxValue {
  const root: unknown = JSON.parse(json);
  let nodes = 0;
  const freeze: (value: unknown, depth: number) => asserts value is SyntaxValue = (
    value,
    depth,
  ) => {
    checkSyntaxLimits(++nodes, depth);
    if (typeof value === "number" && !Number.isFinite(value)) {
      throw new Error("Plugin syntax payload must be plain JSON data.");
    }
    if (value === null || typeof value !== "object") {
      return;
    }
    // JSON.parse owns every container and guarantees dense arrays and ordinary data properties.
    const children = Array.isArray(value) ? value : Object.values(value);
    for (const child of children) {
      freeze(child, depth + 1);
    }
    Object.freeze(value);
  };
  freeze(root, 0);
  if (root !== null && typeof root === "object") {
    immutableRoots.add(root);
  }
  return root;
}

/** Object.freeze alone cannot prove recursive immutability or prior structural validation. */
export function isImmutableSyntaxValue(value: unknown): value is SyntaxValue {
  return value !== null && typeof value === "object" && immutableRoots.has(value);
}

/** Bound total allocation independently from recursive stack depth. */
function checkSyntaxLimits(nodes: number, depth: number): void {
  // A 64 KiB initializer needs over 900,000 values once expressions and spans are included.
  if (nodes > 1_000_000) {
    throw new Error("Plugin syntax payload exceeds structural limits (1,000,000 values).");
  }
  if (depth > 128) {
    throw new Error("Plugin syntax payload exceeds structural limits (128 nesting levels).");
  }
}

/** Share validation and allocation limits between mutable plugin snapshots and immutable built-ins. */
function copySyntaxTree(value: unknown, immutable: boolean): SyntaxValue {
  const ancestors = new Set<object>();
  let nodes = 0;
  const copy = (entry: unknown, depth: number): SyntaxValue => {
    checkSyntaxLimits(++nodes, depth);
    if (entry === null || typeof entry === "string" || typeof entry === "boolean") {
      return entry;
    }
    if (typeof entry === "number" && Number.isFinite(entry)) {
      return entry;
    }
    if (typeof entry !== "object") {
      throw new Error("Plugin syntax payload must be plain JSON data.");
    }
    if (ancestors.has(entry)) {
      throw new Error("Plugin syntax payload must be acyclic.");
    }
    const prototype: unknown = Object.getPrototypeOf(entry);
    if (!Array.isArray(entry) && prototype !== Object.prototype && prototype !== null) {
      throw new Error("Plugin syntax payload must have a plain prototype.");
    }
    if (Object.getOwnPropertySymbols(entry).length) {
      throw new Error("Plugin syntax payload cannot contain symbol properties.");
    }
    ancestors.add(entry);
    try {
      const keys = Object.getOwnPropertyNames(entry);
      if (Array.isArray(entry)) {
        const result: SyntaxValue[] = [];
        for (let index = 0; index < entry.length; index++) {
          const descriptor = Object.getOwnPropertyDescriptor(entry, index);
          if (!descriptor) {
            throw new Error("Plugin syntax arrays must be dense.");
          }
          if (!("value" in descriptor)) {
            throw new Error("Plugin syntax payload cannot contain accessors.");
          }
          result.push(copy(descriptor.value, depth + 1));
        }
        if (keys.length !== entry.length + 1) {
          throw new Error("Plugin syntax arrays cannot have custom properties.");
        }
        return immutable ? Object.freeze(result) : result;
      }
      // Inspect one property at a time instead of allocating a descriptor table,
      // entries and pairs for every AST node. Data properties retain accessor isolation.
      const result: Record<string, SyntaxValue> = {};
      for (const key of keys) {
        const descriptor = Object.getOwnPropertyDescriptor(entry, key);
        if (!descriptor || !("value" in descriptor)) {
          throw new Error("Plugin syntax payload cannot contain accessors.");
        }
        const copied = copy(descriptor.value, depth + 1);
        // Check after copying children, which can traverse plugin proxies. An
        // inherited setter or __proto__ must become an own data property; ordinary
        // AST fields can use the cheaper assignment path without descriptor allocation.
        if (Object.hasOwn(Object.prototype, key)) {
          Object.defineProperty(result, key, {
            value: copied,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        } else {
          result[key] = copied;
        }
      }
      return immutable ? Object.freeze(result) : result;
    } finally {
      ancestors.delete(entry);
    }
  };
  return copy(value, 0);
}
