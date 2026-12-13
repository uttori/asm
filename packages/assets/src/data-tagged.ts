import { decodeScalarArray, encodeScalarArray, type ScalarArrayOptions } from "./data-scalar.js";
import { ASSET_LIMITS } from "./limits.js";
import type { AssetEncoder } from "./registry.js";
import { integer, invariant } from "./validation.js";

/** Inclusive stored values. Omitting `last` selects an exact value. */
export interface TaggedValueRange {
  /** Inclusive lower bound in the selector’s stored scalar domain. */
  readonly first: number;
  /** Inclusive upper bound, defaulting to the lower bound. */
  readonly last?: number;
}

/** Fields bind names to active payload values and byte extents. */
interface TaggedFieldBase {
  readonly name: string;
  /** Width, byte order, and signedness of the scalar or array element. */
  readonly scalar: ScalarArrayOptions;
  /** Selects this field using an earlier unconditional scalar in the same record. */
  readonly when?: Readonly<{ field: string; ranges: readonly TaggedValueRange[] }>;
}

/** Terminators occupy bytes but are excluded from the logical array. Counts are in elements. */
export type TaggedField = TaggedFieldBase &
  (
    | Readonly<{ kind: "scalar" }>
    | Readonly<{ kind: "fixed"; count: number }>
    | Readonly<{ kind: "counted"; countField: string; maxCount: number }>
    | Readonly<{ kind: "terminated"; terminator: number; maxCount: number }>
  );

/** A layout selects one ordered field list per stored tag. It contains no control-flow rules. */
export interface TaggedRecordLayout {
  /** Unsigned discriminator emitted at the start of each record. */
  readonly tag: Omit<ScalarArrayOptions, "signed">;
  /** Variant tag sets must be disjoint across the layout. */
  readonly variants: readonly Readonly<{
    name: string;
    tags: readonly TaggedValueRange[];
    fields: readonly TaggedField[];
  }>[];
}

/** Keep the original tag when multiple tag values select the same record shape. */
export interface TaggedRecord {
  /** Optional stable source name, unique within the owner and independent of record order. */
  readonly id?: string;
  /** Exact stored discriminator in its unsigned domain. */
  readonly tag: number;
  /** Only fields selected by the tag and earlier scalars occur here. */
  readonly fields: Readonly<Record<string, number | readonly number[]>>;
}

/** Half-open byte offsets in the input passed to the decoder. */
export interface TaggedByteRange {
  /** First byte offset, inclusive. */
  readonly start: number;
  /** First offset outside the range. */
  readonly end: number;
}

/** Only complete records have locations. A terminated field's extent includes the terminator. */
export interface DecodedTaggedRecord extends TaggedRecord {
  /** Name of the shape selected by the exact tag. */
  readonly variant: string;
  /** Complete physical range including tag and terminators. */
  readonly range: TaggedByteRange;
  /** Physical discriminator bytes within the record. */
  readonly tagRange: TaggedByteRange;
  /** Named extents of the active fields, including empty arrays. */
  readonly fieldRanges: Readonly<Record<string, TaggedByteRange>>;
}

/** The record at `stop.offset` and the rest of its owner remain opaque after a decode stop. */
export interface TaggedRecordDecode {
  /** Complete records in physical storage order. */
  readonly records: readonly DecodedTaggedRecord[];
  /** Owned byte copy from the first undecoded record through the owner end. */
  readonly opaqueTail: Uint8Array;
  /** Absent when the stream reaches its declared end on a record boundary. */
  readonly stop?: Readonly<{
    offset: number;
    reason: "unknown-tag" | "truncated" | "count-limit" | "missing-terminator";
  }>;
}

/** Independently proved entry into one physical owner, with its own exclusive decode bound. */
export interface TaggedRecordRoot extends TaggedByteRange {
  /** Stable caller-facing identity; multiple roots may point at the same stored record. */
  readonly id: string;
}

/** One physical record may be reached through several roots without being emitted twice. */
export interface TaggedPhysicalRecord {
  /**
   *
   */
  readonly record: DecodedTaggedRecord;
  /**
   *
   */
  readonly rootIds: readonly string[];
}

/** Distinct decoded record boundaries that claim at least one of the same physical bytes. */
export interface TaggedRecordOverlap {
  /**
   *
   */
  readonly first: TaggedByteRange;
  /**
   *
   */
  readonly second: TaggedByteRange;
  /**
   *
   */
  readonly firstRootIds: readonly string[];
  /**
   *
   */
  readonly secondRootIds: readonly string[];
}

/** Read-only root views; the caller must choose one physical source owner for assembly. */
export interface TaggedRecordViews {
  /**
   *
   */
  readonly views: readonly Readonly<{ root: TaggedRecordRoot; decode: TaggedRecordDecode }>[];
  /**
   *
   */
  readonly records: readonly TaggedPhysicalRecord[];
  /**
   *
   */
  readonly overlaps: readonly TaggedRecordOverlap[];
}

/** Shape selected by one stored discriminator. */
type Variant = TaggedRecordLayout["variants"][number];
/** Decoding failures that leave the current owner tail intact. */
type StopReason = NonNullable<TaggedRecordDecode["stop"]>["reason"];
/** Earlier active fields available to the current layout step. */
type FieldValues = Map<string, number | readonly number[]>;

/** Attribution for one nonempty encoded span. Scalar formats also identify bindable operands. */
export interface TaggedRecordFieldSpan {
  /**
   *
   */
  readonly reference: string;
  /** Offset in bytes from the owning encoded asset. */
  readonly offset: number;
  /** Physical size in bytes, including a stored terminator if present. */
  readonly size: number;
  /** Display value for an encoded scalar or array. */
  readonly expression: string;
  /** Omitted for the tag, arrays, and scalars that select the layout. */
  readonly scalar?: ScalarArrayOptions;
}

/** A failed storage read aborts the whole record without losing its tag or already read fields. */
class RecordStop extends Error {
  constructor(readonly reason: StopReason) {
    super(reason);
  }
}

/** Reject arrays because record members are addressed by name. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Validate a borrowed JSON record before accessing its properties. */
function object(value: unknown, label: string): Record<string, unknown> {
  invariant(isRecord(value), `${label} must be an object.`);
  return value;
}

/** Keep unvalidated array members unknown until their own shape is checked. */
function array(value: unknown, label: string): readonly unknown[] {
  invariant(Array.isArray(value), `${label} must be an array.`);
  return value;
}

/** Read a numeric JSON value without string coercion. Range checks belong to its stored format. */
function number(value: unknown, label: string): number {
  invariant(typeof value === "number", `${label} requires a number.`);
  return value;
}

/** Reject incomplete scalar descriptions before calculating ranges or advancing the cursor. */
function scalarFormat(value: unknown, label: string): ScalarArrayOptions {
  const options = object(value, label);
  const width = number(options.width, `${label} width`);
  const { endian, signed } = options;
  invariant(
    width === 1 || width === 2 || width === 3 || width === 4,
    `${label} width must be 1..4 bytes.`,
  );
  invariant(endian === "little" || endian === "big", `${label} requires an explicit byte order.`);
  invariant(
    signed === undefined || typeof signed === "boolean",
    `${label} has invalid signedness.`,
  );
  return { width, endian, signed };
}

/** Check the stored domain without coercing or truncating high bits. */
function validatedInteger(value: unknown, format: ScalarArrayOptions, label: string): number {
  const bits = format.width * 8;
  const max = format.signed ? 2 ** (bits - 1) : 2 ** bits;
  return integer(number(value, label), label, format.signed ? -max : 0, max - 1);
}

/** Compare intervals after validating their ends, without enumerating wide tag ranges. */
function validateRanges(
  input: unknown,
  format: ScalarArrayOptions,
  label: string,
): readonly TaggedValueRange[] {
  const ranges = Array.from(array(input, label), (value) => {
    const range = object(value, label);
    const first = validatedInteger(range.first, format, `${label} range start`);
    const last =
      range.last === undefined ? first : validatedInteger(range.last, format, `${label} range end`);
    return { first, last };
  });
  invariant(ranges.length > 0, `${label} requires at least one range.`);
  assertDisjoint(ranges, label);
  return ranges;
}

/** A sorted interval can only overlap another interval through its immediate predecessor. */
function assertDisjoint(ranges: readonly TaggedValueRange[], label: string): void {
  let previousEnd = -Infinity;
  for (const { first, last = first } of ranges.toSorted((a, b) => a.first - b.first)) {
    invariant(
      first <= last && first > previousEnd,
      `${label} contains an inverted or overlapping range.`,
    );
    previousEnd = last;
  }
}

/** Every size dependency must already have one scalar value when its field is reached. */
function validateLayout(value: unknown): asserts value is TaggedRecordLayout {
  const layout = object(value, "Tagged record layout");
  const tag = scalarFormat(layout.tag, "Tag");
  invariant(tag.signed === undefined, "Tags are unsigned.");
  const variants = array(layout.variants, "Variants");
  invariant(variants.length > 0, "Tagged records require variants.");
  const names = new Set<string>();
  const tags: TaggedValueRange[] = [];
  for (const entry of variants) {
    const variant = object(entry, "Variant");
    invariant(
      typeof variant.name === "string" && variant.name.length && !names.has(variant.name),
      "Duplicate or empty variant name.",
    );
    names.add(variant.name);
    for (const range of validateRanges(variant.tags, tag, variant.name)) {
      tags.push(range);
    }
    const members = new Set<string>();
    const earlierScalars = new Map<string, ScalarArrayOptions>();
    for (const member of array(variant.fields, `${variant.name} fields`)) {
      const field = object(member, `${variant.name} field`);
      invariant(
        typeof field.name === "string" && field.name.length && !members.has(field.name),
        `Duplicate or empty field in '${variant.name}'.`,
      );
      const label = `${variant.name}.${field.name}`;
      members.add(field.name);
      const format = scalarFormat(field.scalar, label);
      if (field.when !== undefined) {
        const when = object(field.when, `${label} condition`);
        const selector = typeof when.field === "string" && earlierScalars.get(when.field);
        invariant(selector, `Condition for '${label}' requires an earlier unconditional scalar.`);
        validateRanges(when.ranges, selector, label);
      }
      switch (field.kind) {
        case "scalar":
          if (field.when === undefined) {
            earlierScalars.set(field.name, format);
          }
          break;
        case "fixed":
          integer(number(field.count, label), `${label} count`, 0, ASSET_LIMITS.decodedBytes);
          break;
        case "counted": {
          const count =
            typeof field.countField === "string" && earlierScalars.get(field.countField);
          invariant(
            count && !count.signed,
            `Count for '${label}' requires an earlier unsigned unconditional scalar.`,
          );
          integer(
            number(field.maxCount, label),
            `${label} maximum count`,
            0,
            ASSET_LIMITS.decodedBytes,
          );
          break;
        }
        case "terminated":
          integer(
            number(field.maxCount, label),
            `${label} maximum count`,
            0,
            ASSET_LIMITS.decodedBytes,
          );
          validatedInteger(field.terminator, format, `${label} terminator`);
          break;
        default:
          throw new Error(`Unknown field shape '${label}'.`);
      }
    }
  }
  assertDisjoint(tags, "Discriminator");
}

/** Check the exact selector while retaining any bits that distinguish tags within a family. */
function includesValue(ranges: readonly TaggedValueRange[], value: number): boolean {
  return ranges.some(({ first, last = first }) => first <= value && value <= last);
}

/** Layout validation guarantees the value exists as an unconditional earlier scalar. */
function isActive(field: TaggedField, values: FieldValues): boolean {
  return (
    !field.when ||
    includesValue(field.when.ranges, number(values.get(field.when.field), field.when.field))
  );
}

/** A gap in the declared tag domain stops decoding rather than selecting a default shape. */
function selectVariant(layout: TaggedRecordLayout, tag: number): Variant | undefined {
  return layout.variants.find((variant) => includesValue(variant.tags, tag));
}

/** Validate every serialized record before handing it to the native encoder. */
function validateRecords(records: unknown): asserts records is readonly TaggedRecord[] {
  const ids = new Set<string>();
  for (const entry of array(records, "Tagged records")) {
    const record = object(entry, "Tagged record");
    if (record.id !== undefined) {
      invariant(
        typeof record.id === "string" && /^[A-Z_a-z]\w*$/.test(record.id) && !ids.has(record.id),
        "Duplicate or invalid tagged record ID.",
      );
      ids.add(record.id);
    }
    number(record.tag, "Tag");
    for (const [name, field] of Object.entries(object(record.fields, "Tagged record fields"))) {
      if (typeof field !== "number") {
        for (const value of array(field, name)) {
          number(value, name);
        }
      }
    }
  }
}

/** Decode only the supplied owner. A malformed record cannot consume bytes from the next owner. */
export function decodeTaggedRecords(
  bytes: Uint8Array,
  layout: TaggedRecordLayout,
  { start, end }: TaggedByteRange,
): TaggedRecordDecode {
  validateLayout(layout);
  integer(start, "Tagged record start", 0, bytes.length);
  integer(end, "Tagged record exclusive end", start, bytes.length);
  integer(end - start, "Tagged record byte length", 0, ASSET_LIMITS.decodedBytes);
  let cursor = start;
  const records: DecodedTaggedRecord[] = [];

  const read = (scalar: ScalarArrayOptions, count = 1): number[] => {
    const next = cursor + scalar.width * count;
    if (next > end) {
      throw new RecordStop("truncated");
    }
    const result = decodeScalarArray(bytes.subarray(cursor, next), scalar);
    cursor = next;
    return result;
  };
  for (let recordStart = start; recordStart < end; recordStart = cursor) {
    try {
      const [tag] = read(layout.tag);
      const tagRange = { start: recordStart, end: cursor };
      const variant = selectVariant(layout, tag);
      if (!variant) {
        throw new RecordStop("unknown-tag");
      }
      const fields: FieldValues = new Map();
      const ranges = new Map<string, TaggedByteRange>();
      for (const field of variant.fields) {
        if (!isActive(field, fields)) {
          continue;
        }
        const fieldStart = cursor;
        let value: number | number[];
        switch (field.kind) {
          case "scalar":
            value = read(field.scalar)[0];
            break;
          case "fixed":
            value = read(field.scalar, field.count);
            break;
          case "counted": {
            const count = number(fields.get(field.countField), field.countField);
            if (count > field.maxCount) {
              throw new RecordStop("count-limit");
            }
            value = read(field.scalar, count);
            break;
          }
          case "terminated": {
            const elements: number[] = [];
            let terminated = false;
            // Probe one element beyond the maximum payload count for the required marker.
            while (cursor + field.scalar.width <= end) {
              const [element] = read(field.scalar);
              if (element === field.terminator) {
                terminated = true;
                break;
              }
              if (elements.length === field.maxCount) {
                throw new RecordStop("missing-terminator");
              }
              elements.push(element);
            }
            if (!terminated) {
              throw new RecordStop("missing-terminator");
            }
            value = elements;
            break;
          }
        }
        fields.set(field.name, value);
        ranges.set(field.name, { start: fieldStart, end: cursor });
      }
      records.push({
        tag,
        variant: variant.name,
        range: { start: recordStart, end: cursor },
        tagRange,
        fields: Object.fromEntries(fields),
        fieldRanges: Object.fromEntries(ranges),
      });
    } catch (error) {
      if (!(error instanceof RecordStop)) {
        throw error;
      }
      // Rewind to the record root. The remaining bytes are storage, so decoding never follows an operand.
      return {
        records,
        opaqueTail: Uint8Array.from(bytes.subarray(recordStart, end)),
        stop: { offset: recordStart, reason: error.reason },
      };
    }
  }
  return { records, opaqueTail: new Uint8Array() };
}

/** Decode proved roots independently, sharing equal records and exposing conflicting boundaries. */
export function decodeTaggedRecordViews(
  bytes: Uint8Array,
  layout: TaggedRecordLayout,
  owner: TaggedByteRange,
  roots: readonly TaggedRecordRoot[],
): TaggedRecordViews {
  integer(owner.start, "Tagged owner start", 0, bytes.length);
  integer(owner.end, "Tagged owner exclusive end", owner.start, bytes.length);
  const ids = new Set<string>();
  const views: { root: TaggedRecordRoot; decode: TaggedRecordDecode }[] = [];
  const physical = new Map<string, { record: DecodedTaggedRecord; rootIds: string[] }>();
  for (const root of roots) {
    invariant(
      typeof root.id === "string" && root.id.length > 0 && !ids.has(root.id),
      "Duplicate or empty tagged root ID.",
    );
    ids.add(root.id);
    integer(root.start, `Tagged root '${root.id}' start`, owner.start, owner.end);
    integer(root.end, `Tagged root '${root.id}' exclusive end`, root.start + 1, owner.end);
    const decode = decodeTaggedRecords(bytes, layout, root);
    views.push({ root, decode });
    for (const record of decode.records) {
      const key = `${record.range.start}:${record.range.end}`;
      const prior = physical.get(key);
      if (prior) {
        prior.rootIds.push(root.id);
      } else {
        physical.set(key, { record, rootIds: [root.id] });
      }
    }
  }
  const records = [...physical.values()].toSorted(
    (left, right) =>
      left.record.range.start - right.record.range.start ||
      left.record.range.end - right.record.range.end,
  );
  const overlaps: TaggedRecordOverlap[] = [];
  let farthest: (typeof records)[number] | undefined;
  for (const current of records) {
    if (farthest && current.record.range.start < farthest.record.range.end) {
      // A later root may legally enter an operand; keep both views and let the caller adjudicate.
      overlaps.push({
        first: farthest.record.range,
        second: current.record.range,
        firstRootIds: farthest.rootIds,
        secondRootIds: current.rootIds,
      });
    }
    if (!farthest || current.record.range.end > farthest.record.range.end) {
      farthest = current;
    }
  }
  return { views, records, overlaps };
}

/** Assemble one complete owner. A shorter or longer result fails even when individual fields fit. */
export function encodeTaggedRecords(
  records: readonly TaggedRecord[],
  layout: TaggedRecordLayout,
  byteLength: number,
  opaqueTail: Uint8Array = new Uint8Array(),
): Uint8Array {
  return encodeTaggedStorage(records, layout, byteLength, opaqueTail);
}

/** Collect span identities during the same pass that establishes their physical extents. */
function encodeTaggedStorage(
  records: readonly TaggedRecord[],
  layout: TaggedRecordLayout,
  byteLength: number,
  opaqueTail: Uint8Array,
  metadata?: {
    fields: TaggedRecordFieldSpan[];
    regions: Pick<TaggedRecordFieldSpan, "reference" | "offset" | "size">[];
  },
  owner?: string,
): Uint8Array {
  validateLayout(layout);
  integer(byteLength, "Tagged record byte length", 0, ASSET_LIMITS.decodedBytes);
  validateRecords(records);
  invariant(
    opaqueTail instanceof Uint8Array && opaqueTail.length <= byteLength,
    "Opaque tail exceeds the owner extent.",
  );
  const bytes = new Uint8Array(byteLength);
  const end = byteLength - opaqueTail.length;
  let cursor = 0;
  const write = (values: readonly number[], scalar: ScalarArrayOptions): void => {
    invariant(
      values.length * scalar.width <= end - cursor,
      "Tagged records exceed the owner extent.",
    );
    // A sparse JavaScript array would otherwise leave zeroes in the scalar encoder's output.
    for (const value of values) {
      invariant(typeof value === "number", "Tagged fields require integer elements.");
    }
    const packed = encodeScalarArray(values, scalar);
    bytes.set(packed, cursor);
    cursor += packed.length;
  };
  for (const [index, record] of records.entries()) {
    const start = cursor;
    const tag = validatedInteger(record.tag, layout.tag, "Tag");
    const variant = selectVariant(layout, tag);
    invariant(variant, `Unknown tag ${tag}.`);
    const active: FieldValues = new Map();
    const local = record.id ?? `[${index}]`;
    const recordName = owner ? `${owner}.${local}` : local;
    if (metadata) {
      metadata.fields.push({
        reference: `${recordName}.tag`,
        offset: cursor,
        size: layout.tag.width,
        expression: String(tag),
      });
    }
    write([tag], layout.tag);
    for (const field of variant.fields) {
      if (!isActive(field, active)) {
        continue;
      }
      const label = `${variant.name}.${field.name}`;
      invariant(Object.hasOwn(record.fields, field.name), `Missing field '${label}'.`);
      const value = record.fields[field.name];
      const offset = cursor;
      if (field.kind === "scalar") {
        invariant(typeof value === "number", `Field '${label}' requires an integer.`);
        write([value], field.scalar);
      } else {
        invariant(Array.isArray(value), `Field '${label}' requires an array.`);
        if (field.kind === "fixed") {
          invariant(
            value.length === field.count,
            `Field '${label}' requires ${field.count} elements.`,
          );
        } else {
          invariant(value.length <= field.maxCount, `Field '${label}' exceeds its count limit.`);
          if (field.kind === "counted") {
            invariant(
              value.length === active.get(field.countField),
              `Field '${label}' does not match its count.`,
            );
          } else {
            invariant(
              !value.includes(field.terminator),
              `Field '${label}' contains its terminator.`,
            );
          }
        }
        write(value, field.scalar);
        if (field.kind === "terminated") {
          write([field.terminator], field.scalar);
        }
      }
      if (metadata && cursor > offset) {
        // Even an inactive branch may depend on this value in another layout. A binding may
        // change payload bytes, so selectors and counts must remain literal in the asset.
        const sizesLayout = variant.fields.some(
          (other) =>
            other.when?.field === field.name ||
            (other.kind === "counted" && other.countField === field.name),
        );
        metadata.fields.push({
          reference: `${recordName}.fields.${field.name}`,
          offset,
          size: cursor - offset,
          expression: typeof value === "number" ? String(value) : `[${value.length} elements]`,
          ...(field.kind === "scalar" && !sizesLayout ? { scalar: field.scalar } : {}),
        });
      }
      // Empty active arrays still have a location. They own no bytes and cannot be bound values.
      if (metadata && record.id && cursor === offset) {
        metadata.regions.push({
          reference: `${recordName}.fields.${field.name}`,
          offset,
          size: 0,
        });
      }
      active.set(field.name, value);
    }
    for (const key of Object.keys(record.fields)) {
      invariant(active.has(key), `Extra or inactive field '${variant.name}.${key}'.`);
    }
    if (metadata && record.id) {
      metadata.regions.push({ reference: recordName, offset: start, size: cursor - start });
    }
  }
  invariant(
    cursor === end,
    `Tagged records and opaque tail must occupy exactly ${byteLength} bytes.`,
  );
  bytes.set(opaqueTail, end);
  return bytes;
}

/** Assembly carrier for numeric tagged instances sharing a versioned JSON layout. */
export const taggedRecordEncoder: AssetEncoder = {
  id: "uttori.data.tagged-records",
  version: "1.0.0",
  inputKinds: ["tagged-records"],
  primaryOutput: "data",
  encode(document, options, resources) {
    invariant(
      Object.keys(options).every((key) => key === "layout" || key === "byteLength"),
      "Unknown tagged record option.",
    );
    const { layout: layoutPath, byteLength } = options;
    invariant(
      typeof layoutPath === "string" && layoutPath.length > 0,
      "Tagged records require a layout path.",
    );
    invariant(typeof byteLength === "number", "Tagged records require a byteLength budget.");
    integer(byteLength, "Tagged record byte length", 0, ASSET_LIMITS.decodedBytes);
    const resource = Object.hasOwn(resources, layoutPath) && resources[layoutPath];
    invariant(
      resource && resource.mediaType === "application/json",
      "Tagged layout must be a JSON resource.",
    );
    const definition: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(resource.bytes),
    );
    const layout = object(definition, "Tagged layout");
    invariant(
      layout.kind === "tagged-record-layout" && layout.version === 1,
      "Expected a version 1 tagged record layout.",
    );
    validateLayout(layout);
    const data = object(document.value, "Tagged record instance");
    invariant(data.version === 1, "Expected a version 1 tagged record instance.");
    const tail = array(data.opaqueTail ?? [], "Opaque tail");
    invariant(tail.length <= byteLength, "Opaque tail exceeds the owner extent.");
    const opaque = Uint8Array.from(tail, (byte) =>
      integer(number(byte, "Opaque tail byte"), "Opaque tail byte", 0, 255),
    );
    validateRecords(data.records);
    const owner = data.id;
    invariant(
      owner === undefined || (typeof owner === "string" && /^[A-Z_a-z]\w*$/.test(owner)),
      "Invalid tagged record owner ID.",
    );
    const metadata = {
      fields: [] as TaggedRecordFieldSpan[],
      regions: [] as Pick<TaggedRecordFieldSpan, "reference" | "offset" | "size">[],
    };
    const bytes = encodeTaggedStorage(data.records, layout, byteLength, opaque, metadata, owner);
    return {
      outputs: {
        data: {
          bytes,
          mediaType: "application/octet-stream",
          metadata: { taggedFields: metadata.fields, taggedRegions: metadata.regions },
        },
      },
      fidelity: { kind: "exact", verification: "declared tag layout and byte length" },
      normalizedOptions: { layout: layoutPath, byteLength },
    };
  },
};
