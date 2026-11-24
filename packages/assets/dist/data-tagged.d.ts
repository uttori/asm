import { type ScalarArrayOptions } from "./data-scalar.js";
import type { AssetEncoder } from "./registry.js";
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
    readonly when?: Readonly<{
        field: string;
        ranges: readonly TaggedValueRange[];
    }>;
}
/** Terminators occupy bytes but are excluded from the logical array. Counts are in elements. */
export type TaggedField = TaggedFieldBase & (Readonly<{
    kind: "scalar";
}> | Readonly<{
    kind: "fixed";
    count: number;
}> | Readonly<{
    kind: "counted";
    countField: string;
    maxCount: number;
}> | Readonly<{
    kind: "terminated";
    terminator: number;
    maxCount: number;
}>);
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
    readonly views: readonly Readonly<{
        root: TaggedRecordRoot;
        decode: TaggedRecordDecode;
    }>[];
    /**
     *
     */
    readonly records: readonly TaggedPhysicalRecord[];
    /**
     *
     */
    readonly overlaps: readonly TaggedRecordOverlap[];
}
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
/** Decode only the supplied owner. A malformed record cannot consume bytes from the next owner. */
export declare function decodeTaggedRecords(bytes: Uint8Array, layout: TaggedRecordLayout, { start, end }: TaggedByteRange): TaggedRecordDecode;
/** Decode proved roots independently, sharing equal records and exposing conflicting boundaries. */
export declare function decodeTaggedRecordViews(bytes: Uint8Array, layout: TaggedRecordLayout, owner: TaggedByteRange, roots: readonly TaggedRecordRoot[]): TaggedRecordViews;
/** Assemble one complete owner. A shorter or longer result fails even when individual fields fit. */
export declare function encodeTaggedRecords(records: readonly TaggedRecord[], layout: TaggedRecordLayout, byteLength: number, opaqueTail?: Uint8Array): Uint8Array;
/** Assembly carrier for numeric tagged instances sharing a versioned JSON layout. */
export declare const taggedRecordEncoder: AssetEncoder;
export {};
//# sourceMappingURL=data-tagged.d.ts.map