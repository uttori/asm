import { parseDirectiveExpression } from "../ir/directive-arguments.js";
import type { LinkExpression } from "../ir/link-expression.js";
import type { DataTypeValidatorContribution } from "../plugin/contracts.js";
import type { RelocationEncoding } from "../relocatable.js";
import type { DataStructHost } from "./data-struct-engine.js";
import { splitInitializerList, type StructInitializerValue } from "./struct-initializer.js";
import { parseEncodedTextExpression, type EncodedText } from "./text-encoding-engine.js";

/** Storage width in bytes of a little-endian scalar. */
type Width = 1 | 2 | 3 | 4;
/** Signedness controls the accepted initializer range for a given storage width. */
type Scalar = { width: Width; signed: boolean };
/** Parsed initializer tree shared across passes. Encoded text expands when its codebook is available. */
type Value = StructInitializerValue | { encodedText: EncodedText } | Map<string, Value> | Value[];
/** An ordered member of an address-free layout, including its source-level presence and count rules. */
type Field = {
  name: string;
  element: Scalar | Layout;
  /** A number fixes the extent. Bounded initializer arrays can also share a stored count. */
  array?: number | { countField?: string; max: number };
  /** True for initializer-only presence, or the earlier unsigned scalar which controls presence. */
  optional?: true | string;
  defaultValue?: StructInitializerValue;
  countOf?: string;
};
/** Previously declared nested layouts make the field tree acyclic. Depth is bounded at declaration time. */
type Layout = {
  fields: Field[];
  depth: number;
  validator?: Readonly<DataTypeValidatorContribution>;
};
/** One realized scalar, with its byte offset from the outer instance and any checks deferred to emission. */
type Leaf = {
  name: string;
  offset: number;
  scalar: Scalar;
  value: StructInitializerValue;
  /** A plugin validates the containing record before emission, so this value cannot be relocated. */
  mustResolve: boolean;
  expectedCount?: number;
  expectedPresence?: boolean;
};

const MAX_BYTES = 65536;
const SCALARS: Readonly<Record<string, Scalar>> = {
  db: { width: 1, signed: false },
  dw: { width: 2, signed: false },
  dl: { width: 3, signed: false },
  dd: { width: 4, signed: false },
  s8: { width: 1, signed: true },
  s16: { width: 2, signed: true },
  s24: { width: 3, signed: true },
  s32: { width: 4, signed: true },
};

/** Preserve the source spelling for attribution alongside its parsed expression. */
const scalarValue = (text: string): StructInitializerValue => ({
  text,
  expression: parseDirectiveExpression(text),
});

/** Visit scalar expressions at UTF-16 offsets into the literal for editor reference attribution. */
export function visitDataTypeExpressions(
  initializer: string,
  visitor: (text: string, offset: number) => void,
): void {
  const literal = initializer.trimStart();
  parseValue(literal, 0, initializer.length - literal.length, visitor);
}

/** Share initializer validation between emission values and physical reference attribution. */
function parseValue(text: string, depth?: number): Value;
function parseValue(
  text: string,
  depth: number,
  start: number,
  visitor: (text: string, offset: number) => void,
): void;
function parseValue(
  text: string,
  depth = 0,
  start = 0,
  visitor?: (text: string, offset: number) => void,
): Value | void {
  if (depth > 64) {
    throw new Error("Initializer nesting exceeds 64 levels.");
  }
  const items = (): { text: string; offset: number }[] => {
    let next = 1;
    return splitInitializerList(text.slice(1, -1)).map((item) => {
      if (!visitor) {
        return { text: item, offset: 0 };
      }
      const index = text.indexOf(item, next);
      next = index + item.length;
      return { text: item, offset: start + index };
    });
  };
  if (text.startsWith("[")) {
    if (!text.endsWith("]")) {
      throw new Error("Unclosed array initializer.");
    }
    const entries = items();
    if (visitor) {
      for (const item of entries) {
        parseValue(item.text, depth + 1, item.offset, visitor);
      }
      return;
    }
    return entries.map((item) => parseValue(item.text, depth + 1));
  }
  if (!text.startsWith("{")) {
    const encodedText = parseEncodedTextExpression(text);
    // Encoded text has its own argument grammar. Reference visitors only parse scalar expressions.
    if (encodedText) {
      return visitor ? undefined : { encodedText };
    }
    if (visitor) {
      visitor(text, start);
      return;
    }
    return scalarValue(text);
  }
  if (!text.endsWith("}")) {
    throw new Error("Unclosed record initializer.");
  }
  // The reference walk only needs names to enforce duplicate-field diagnostics.
  const fields = visitor
    ? { names: new Set<string>(), visitor }
    : { names: new Map<string, Value>(), visitor: undefined };
  for (const item of items()) {
    const match = /^([A-Z_a-z]\w*)\s*=\s*(.+)$/s.exec(item.text);
    if (!match) {
      throw new Error(`Expected 'field = value' in initializer: ${item.text}`);
    }
    const [, name, value] = match;
    if (fields.names.has(name)) {
      throw new Error(`Duplicate initializer field '${name}'.`);
    }
    if (fields.visitor) {
      const valueOffset = item.offset + item.text.length - value.length;
      parseValue(value, depth + 1, valueOffset, fields.visitor);
      fields.names.add(name);
    } else {
      fields.names.set(name, parseValue(value, depth + 1));
    }
  }
  return fields.visitor ? undefined : fields.names;
}

/** Inclusive range for a signed or unsigned scalar of the declared width. */
function byteRange({ width, signed }: Scalar) {
  const upper = 2 ** (width * 8 - Number(signed));
  return { minimum: signed ? -upper : 0, maximum: upper - 1 };
}

/** Address-free layouts are reused across distinct instances and reinstalled in source order each pass. */
export class DataTypeEngine {
  private readonly types = new Map<string, Layout>();
  private readonly emitted = new Set<string>();
  private readonly initializers = new Map<string, Value>();

  constructor(private readonly host: DataStructHost) {}

  /** Reset declaration and instance ownership at a pass boundary. Parsed values may be reused. */
  reset(): void {
    this.types.clear();
    this.emitted.clear();
  }

  /** Whether this pass has declared an address-free layout of this name. */
  has(name: string): boolean {
    return this.types.has(name);
  }

  /** Both layout kinds share the namespace of named records emitted in this pass. */
  claimInstance(name: string): void {
    if (this.emitted.has(name)) {
      throw new Error(`Duplicate dataStruct instance '${name}'.`);
    }
    this.emitted.add(name);
  }

  /** Install a closed layout. A field can use a scalar or a previously declared layout. */
  define(name: string, declarations: readonly string[], validatorId?: string): void {
    if (!/^[A-Z_a-z]\w*$/.test(name) || this.types.has(name) || !declarations.length) {
      throw new Error(`Invalid or duplicate dataType '${name}'.`);
    }
    const validator =
      validatorId === undefined
        ? undefined
        : this.host.environment?.getDataTypeValidator(validatorId);
    if (validatorId !== undefined && !validator) {
      throw new Error(`Unknown dataType validator '${validatorId}' for '${name}'.`);
    }
    const fields: Field[] = [];
    let depth = 1;
    for (const line of declarations) {
      const match = line.match(
        // oxlint-disable-next-line security/detect-unsafe-regex -- Each optional clause starts with a distinct delimiter or keyword on a single declaration line.
        /^\.([_a-z]\w*):\s*(\w+)(?:\[(\d*|\.[_a-z]\w*)])?(?:\s+max\s+(\d+))?(?:\s+(?:(optional)|if\s+\.([_a-z]\w*)))?(?:\s*=\s*(.+))?$/i,
      );
      if (!match) {
        throw new Error(`Invalid dataType field in '${name}': ${line}`);
      }
      const [, fieldName, elementName] = match;
      const length = match.at(3);
      const maximum = match.at(4);
      const optional = match.at(5);
      const presentIf = match.at(6);
      const defaultText = match.at(7);
      const element = Object.hasOwn(SCALARS, elementName.toLowerCase())
        ? SCALARS[elementName.toLowerCase()]
        : this.types.get(elementName);
      if (!element || fields.some((field) => field.name === fieldName)) {
        throw new Error(`Unknown type or duplicate field in '${name}.${fieldName}'.`);
      }
      if ("depth" in element) {
        depth = Math.max(depth, element.depth + 1);
      }
      const field: Field = { name: fieldName, element };
      if (optional || presentIf) {
        if (defaultText !== undefined) {
          throw new Error(
            `Optional field '${name}.${fieldName}' cannot have a derived or fixed value.`,
          );
        }
        field.optional = presentIf ?? true;
      }
      if (presentIf !== undefined) {
        const marker = fields.find((previous) => previous.name === presentIf);
        if (
          !marker ||
          marker.array !== undefined ||
          marker.optional !== undefined ||
          !("width" in marker.element) ||
          marker.element.signed
        ) {
          throw new Error(
            `Expected an earlier unsigned scalar for the optional field '${name}.${fieldName}'.`,
          );
        }
      }
      if (length === "") {
        // A bound limits initializer elements without adding a serialized count.
        const max = maximum === undefined ? MAX_BYTES : Number(maximum);
        if (!Number.isSafeInteger(max) || max > MAX_BYTES) {
          throw new Error(`Invalid initializer array bound for '${name}.${fieldName}'.`);
        }
        field.array = { max };
      } else if (length?.startsWith(".")) {
        const countField = length.slice(1);
        const count = fields.find((previous) => previous.name === countField);
        const max = Number(maximum);
        // A stored count precedes the array and has the same domain as its bound.
        if (
          !count ||
          count.array !== undefined ||
          !("width" in count.element) ||
          count.element.signed ||
          !Number.isSafeInteger(max) ||
          max < 0 ||
          max > Math.min(MAX_BYTES, byteRange(count.element).maximum)
        ) {
          throw new Error(`Invalid counted array '${name}.${fieldName}'.`);
        }
        field.array = { countField, max };
      } else {
        if (maximum !== undefined) {
          throw new Error("max requires a variable-length dataType array.");
        }
        if (length !== undefined) {
          field.array = Number(length);
          if (field.array < 1 || field.array > MAX_BYTES) {
            throw new Error("Invalid fixed array size.");
          }
        }
      }
      if (defaultText !== undefined) {
        if (field.array !== undefined || !("width" in element)) {
          throw new Error("Only scalar dataType fields can have derived or fixed values.");
        }
        const derived = /^countof\(\.([_a-z]\w*)\)$/i.exec(defaultText);
        if (derived) {
          field.countOf = derived[1];
        } else {
          field.defaultValue = scalarValue(defaultText);
        }
      }
      fields.push(field);
    }
    for (const field of fields) {
      if (!field.countOf) {
        continue;
      }
      const array = fields.find((candidate) => candidate.name === field.countOf)?.array;
      if (typeof array !== "object" || array.countField !== field.name) {
        throw new Error(`countof in '${name}.${field.name}' must name its counted array.`);
      }
    }
    if (depth > 32) {
      throw new Error("dataType nesting exceeds 32 levels.");
    }
    this.types.set(name, { fields, depth, validator });
  }

  /** Size from the initializer's structure during layout and resolve scalar expressions during emission. */
  emit(instanceName: string | undefined, typeName: string, initializer: string): void {
    const rootLayout = this.types.get(typeName);
    if (!rootLayout) {
      throw new Error(`Unknown dataType '${typeName}'.`);
    }
    const parsed = this.initializers.get(initializer) ?? parseValue(initializer);
    this.initializers.set(initializer, parsed);
    const leaves: Leaf[] = [];
    // Defer record checks until forward references resolve, before committing any bytes or fixups.
    const checks: {
      path: string;
      start: number;
      end: number;
      fields: Map<string, { offset: number; size: number }>;
      validator: Readonly<DataTypeValidatorContribution>;
    }[] = [];
    let size = 0;
    const push = (
      name: string,
      scalar: Scalar,
      value: Value,
      mustResolve: boolean,
      expectedCount?: number,
      expectedPresence?: boolean,
    ): void => {
      if (value instanceof Map || Array.isArray(value) || "encodedText" in value) {
        throw new Error(`Field '${name}' requires a scalar.`);
      }
      if (size + scalar.width > MAX_BYTES) {
        throw new Error("dataStruct exceeds 65536 bytes.");
      }
      leaves.push({
        name,
        offset: size,
        scalar,
        value,
        mustResolve,
        expectedCount,
        expectedPresence,
      });
      size += scalar.width;
    };
    const visit = (
      layout: Layout,
      record: Value,
      prefix: string,
      validatedParent = false,
    ): void => {
      const mustResolve = validatedParent || layout.validator !== undefined;
      if (!(record instanceof Map)) {
        throw new Error(`Field '${prefix}' requires an object.`);
      }
      const knownFields = new Set(layout.fields.map((field) => field.name));
      for (const key of record.keys()) {
        if (!knownFields.has(key)) {
          throw new Error(`Unknown initializer field '${prefix}.${key}'.`);
        }
      }
      const counts = new Map<string, number>();
      const presence = new Map<string, boolean>();
      // Size from the initializer before symbols are resolved. Enforce the marker during emission.
      for (const { name, optional: presentIf } of layout.fields) {
        if (typeof presentIf !== "string") {
          continue;
        }
        const present = record.has(name);
        if (presence.has(presentIf) && presence.get(presentIf) !== present) {
          throw new Error(
            `Fields conditioned on '${prefix}.${presentIf}' must be supplied together.`,
          );
        }
        presence.set(presentIf, present);
      }
      let values = record;
      for (const { name, array, element } of layout.fields) {
        const input = record.get(name);
        if (!input || input instanceof Map || Array.isArray(input) || !("encodedText" in input)) {
          continue;
        }
        if (array === undefined || !("width" in element) || element.width !== 1 || element.signed) {
          throw new Error(`encode() requires a byte-array field in '${prefix}.${name}'.`);
        }
        const bytes = this.host.textEncoding?.encode(input.encodedText);
        if (!bytes) {
          throw new Error("Text encoding is unavailable in this dataType host.");
        }
        // Keep the cached initializer immutable and derive counts from the encoded bytes.
        if (values === record) {
          values = new Map(record);
        }
        values.set(
          name,
          bytes.map((byte) => ({
            text: String(byte),
            expression: { type: "literal", value: String(byte), numericValue: byte },
          })),
        );
      }
      for (const { name, array, optional } of layout.fields) {
        if (typeof array !== "object") {
          continue;
        }
        const items = values.get(name) ?? (optional ? [] : undefined);
        if (!Array.isArray(items) || items.length > array.max) {
          throw new Error(
            `Field '${prefix}.${name}' requires at most ${array.max} array elements.`,
          );
        }
        if (array.countField === undefined) {
          continue;
        }
        const previous = counts.get(array.countField);
        if (previous !== undefined && previous !== items.length) {
          throw new Error(
            `Arrays sharing '${prefix}.${array.countField}' must have equal lengths.`,
          );
        }
        counts.set(array.countField, items.length);
      }
      const start = size;
      const spans =
        layout.validator && this.host.canEmitBytes
          ? new Map<string, { offset: number; size: number }>()
          : undefined;
      for (const field of layout.fields) {
        const fieldStart = size;
        const path = `${prefix}.${field.name}`;
        let value = values.get(field.name);
        if (field.countOf || field.defaultValue) {
          if (value !== undefined) {
            throw new Error(`Field '${path}' has a derived or fixed value.`);
          }
          value = field.defaultValue ?? scalarValue(String(counts.get(field.name)));
        }
        if (value === undefined && field.optional !== undefined) {
          // A nonempty counted array needs its count in the byte stream even if that scalar is optional.
          if (counts.get(field.name)) {
            throw new Error(`Missing stored count '${path}'.`);
          }
          continue;
        }
        if (value === undefined) {
          throw new Error(`Missing initializer field '${path}'.`);
        }
        if (field.array !== undefined) {
          if (
            !Array.isArray(value) ||
            (typeof field.array === "number" && value.length !== field.array)
          ) {
            throw new Error(`Invalid array initializer for '${path}'.`);
          }
          for (const [index, item] of value.entries()) {
            const itemPath = `${path}[${index}]`;
            if ("width" in field.element) {
              push(itemPath, field.element, item, mustResolve);
            } else {
              visit(field.element, item, itemPath, mustResolve);
            }
          }
        } else if ("width" in field.element) {
          push(
            path,
            field.element,
            value,
            mustResolve,
            counts.get(field.name),
            presence.get(field.name),
          );
        } else {
          visit(field.element, value, path, mustResolve);
        }
        spans?.set(field.name, { offset: fieldStart - start, size: size - fieldStart });
      }
      if (layout.validator && spans) {
        checks.push({ path: prefix, start, end: size, fields: spans, validator: layout.validator });
      }
    };
    visit(rootLayout, parsed, instanceName ?? typeName);
    if (instanceName !== undefined) {
      this.claimInstance(instanceName);
      this.host.recordDataInstance?.(instanceName, 0, size);
      for (const leaf of leaves) {
        this.host.recordDataInstance?.(leaf.name, leaf.offset, leaf.scalar.width);
      }
    }
    if (!this.host.canEmitBytes) {
      this.host.outputWriter.step(size);
      return;
    }

    // Resolve and range-check the entire instance before handing bytes or fixups to the writer.
    const bytes = Array.from({ length: size }, () => 0);
    const fixups: { expression: LinkExpression; encoding: RelocationEncoding }[] = [];
    for (const {
      name,
      offset,
      scalar,
      value,
      mustResolve,
      expectedCount,
      expectedPresence,
    } of leaves) {
      const range = byteRange(scalar);
      const symbolic =
        this.host.moduleIdentity !== undefined &&
        this.host.compileLinkExpression?.(value.expression);
      if (symbolic && symbolic.kind !== "constant") {
        if (expectedCount !== undefined) {
          throw new Error(`Count '${name}' must be known at assembly time.`);
        }
        if (expectedPresence !== undefined) {
          throw new Error(`Presence marker '${name}' must be known at assembly time.`);
        }
        // A validator must never inspect a placeholder for a link-time relocation.
        if (mustResolve) {
          throw new Error(`Validated field '${name}' must be known at assembly time.`);
        }
        fixups.push({ expression: symbolic, encoding: { ...range, ...scalar } });
        continue;
      }
      const number = symbolic ? symbolic.value : this.host.operandResolver.getnum(value.expression);
      if (!Number.isSafeInteger(number) || number < range.minimum || number > range.maximum) {
        throw new Error(`Value '${value.text}' does not fit field '${name}'.`);
      }
      if (expectedCount !== undefined && number !== expectedCount) {
        throw new Error(`Count '${name}' must equal ${expectedCount}.`);
      }
      if (expectedPresence !== undefined && (number !== 0) !== expectedPresence) {
        throw new Error(
          `Optional fields controlled by '${name}' must be supplied exactly when it is nonzero.`,
        );
      }
      for (let byte = 0; byte < scalar.width; byte++) {
        bytes[offset + byte] = Math.floor(number / 2 ** (8 * byte)) & 0xff;
      }
      if (symbolic) {
        fixups.push({ expression: symbolic, encoding: { ...range, ...scalar } });
      }
    }
    for (const { path, start, end, fields, validator } of checks) {
      try {
        validator.validate(Uint8Array.from(bytes.slice(start, end)), fields);
      } catch (cause) {
        throw new Error(
          `Invalid '${path}' (${validator.id}): ${cause instanceof Error ? cause.message : String(cause)}`,
          { cause },
        );
      }
    }
    if (instanceName !== undefined) {
      for (const leaf of leaves) {
        this.host.recordStructField?.(leaf.name, leaf.value.text, leaf.offset, leaf.scalar.width);
      }
    }
    if (this.host.moduleIdentity !== undefined && this.host.writeRelocation) {
      for (const fixup of fixups) {
        this.host.writeRelocation(fixup.expression, fixup.encoding);
      }
    } else {
      this.host.outputWriter.writeBytes(bytes);
    }
  }
}
