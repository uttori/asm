import {
  decodeTaggedRecords,
  decodeTaggedRecordViews,
  encodeTaggedRecords,
  type TaggedRecord,
  type TaggedRecordLayout,
} from "#assets/data";

import { test } from "../../../tests/ava-helper.js";

const byte = { width: 1, endian: "little" } as const;
const signedWord = { width: 2, endian: "big", signed: true } as const;

const eventLayout: TaggedRecordLayout = {
  tag: byte,
  variants: [
    { name: "End", tags: [{ first: 0 }], fields: [] },
    {
      name: "SetStory",
      tags: [{ first: 0x30 }],
      fields: [
        { name: "selector", kind: "scalar", scalar: byte },
        { name: "value", kind: "scalar", scalar: byte },
      ],
    },
    {
      name: "ScreenEffect",
      tags: [{ first: 0x2d }],
      fields: [
        { name: "mode", kind: "scalar", scalar: byte },
        {
          name: "extra",
          kind: "fixed",
          scalar: byte,
          count: 2,
          when: {
            field: "mode",
            ranges: [
              { first: 5, last: 6 },
              { first: 0x80, last: 0x8f },
            ],
          },
        },
      ],
    },
  ],
};

const packetLayout: TaggedRecordLayout = {
  tag: { width: 2, endian: "big" },
  variants: [
    {
      name: "Samples",
      tags: [{ first: 0x4000, last: 0x40ff }],
      fields: [
        { name: "length", kind: "scalar", scalar: byte },
        { name: "values", kind: "counted", scalar: signedWord, countField: "length", maxCount: 2 },
        {
          name: "adjustments",
          kind: "terminated",
          scalar: signedWord,
          terminator: -1,
          maxCount: 1,
        },
      ],
    },
  ],
};

test("bounded event commands retain active fields, original offsets and opaque bytes", (t) => {
  const bytes = Uint8Array.of(0xff, 0x2d, 6, 0x10, 0, 0x2d, 7, 0x30, 0x57, 0, 0, 0x95, 0, 0xff);
  const result = decodeTaggedRecords(bytes, eventLayout, { start: 1, end: 13 });
  t.deepEqual(
    result.records.map(({ variant, range, fields }) => ({ variant, range, fields })),
    [
      {
        variant: "ScreenEffect",
        range: { start: 1, end: 5 },
        fields: { mode: 6, extra: [0x10, 0] },
      },
      { variant: "ScreenEffect", range: { start: 5, end: 7 }, fields: { mode: 7 } },
      { variant: "SetStory", range: { start: 7, end: 10 }, fields: { selector: 0x57, value: 0 } },
      { variant: "End", range: { start: 10, end: 11 }, fields: {} },
    ],
  );
  t.deepEqual(result.records[0].tagRange, { start: 1, end: 2 });
  t.deepEqual(result.records[0].fieldRanges.extra, { start: 3, end: 5 });
  t.deepEqual(result.stop, { reason: "unknown-tag", offset: 11 });
  t.deepEqual(result.opaqueTail, Uint8Array.of(0x95, 0));
  t.deepEqual(
    encodeTaggedRecords(result.records, eventLayout, 12, result.opaqueTail),
    bytes.slice(1, 13),
  );
  const truncated = decodeTaggedRecords(bytes, eventLayout, { start: 1, end: 4 });
  t.deepEqual(truncated.records, []);
  t.deepEqual(truncated.stop, { reason: "truncated", offset: 1 });
  t.deepEqual(truncated.opaqueTail, bytes.slice(1, 4));
});

test("packet family retains discriminator bits, signed fields and a physical terminator", (t) => {
  const bytes = Uint8Array.of(0x40, 0x6a, 2, 0xff, 0xfe, 0xff, 0xff, 0x80, 0, 0xff, 0xff);
  const { records, stop } = decodeTaggedRecords(bytes, packetLayout, {
    start: 0,
    end: bytes.length,
  });
  t.is(stop, undefined);
  t.is(records[0].tag, 0x406a);
  t.deepEqual(records[0].fields, { length: 2, values: [-2, -1], adjustments: [-32768] });
  t.deepEqual(records[0].fieldRanges.adjustments, { start: 7, end: 11 });
  t.deepEqual(encodeTaggedRecords(records, packetLayout, bytes.length), bytes);
  t.deepEqual(decodeTaggedRecords(bytes, packetLayout, { start: 0, end: 10 }).stop, {
    reason: "missing-terminator",
    offset: 0,
  });
  bytes[2] = 3;
  t.deepEqual(decodeTaggedRecords(bytes, packetLayout, { start: 0, end: bytes.length }).stop, {
    reason: "count-limit",
    offset: 0,
  });
});

test("tagged records reject overlapping cases, unavailable selectors and invalid authored fields", (t) => {
  const variants = [
    ...eventLayout.variants,
    { name: "Copy", tags: [{ first: 0, last: 2 }], fields: [] },
  ];
  t.throws(() => encodeTaggedRecords([], { ...eventLayout, variants }, 0), {
    message: /overlapping range/,
  });
  const screen = eventLayout.variants[2];
  t.throws(
    () =>
      encodeTaggedRecords(
        [],
        { ...eventLayout, variants: [{ ...screen, fields: screen.fields.toReversed() }] },
        0,
      ),
    { message: /earlier unconditional scalar/ },
  );
  t.throws(() => encodeTaggedRecords([{ tag: 0x2d, fields: { mode: 5 } }], eventLayout, 4), {
    message: /Missing field/,
  });
  t.throws(
    () => encodeTaggedRecords([{ tag: 0x2d, fields: { mode: 7, extra: [] } }], eventLayout, 2),
    { message: /inactive field/ },
  );
  t.throws(
    () => encodeTaggedRecords([{ tag: 0x2d, fields: { mode: 5, extra: [0, 1] } }], eventLayout, 2),
    { message: /owner extent/ },
  );
  t.throws(() => encodeTaggedRecords([{ tag: 0, fields: {} }], eventLayout, 2), {
    message: /exactly 2 bytes/,
  });
  t.throws(
    () =>
      encodeTaggedRecords(
        [{ tag: 0x4001, fields: { length: 2, values: [1], adjustments: [] } }],
        packetLayout,
        7,
      ),
    { message: /match its count/ },
  );
  t.throws(
    () =>
      encodeTaggedRecords(
        [{ tag: 0x4001, fields: { length: 0, values: [], adjustments: [-1] } }],
        packetLayout,
        7,
      ),
    { message: /contains its terminator/ },
  );
});

test("a size-changing edit moves the next record only with a larger owner budget", (t) => {
  const original = Uint8Array.of(0x2d, 7, 0);
  const decoded = decodeTaggedRecords(original, eventLayout, { start: 0, end: original.length });
  t.is(decoded.stop, undefined);
  const edited: TaggedRecord[] = [
    { tag: 0x2d, fields: { mode: 6, extra: [0, 0x2d] } },
    { tag: 0, fields: {} },
  ];
  t.throws(() => encodeTaggedRecords(edited, eventLayout, original.length), {
    message: /owner extent/,
  });
  const grown = encodeTaggedRecords(edited, eventLayout, original.length + 2);
  t.deepEqual(grown, Uint8Array.of(0x2d, 6, 0, 0x2d, 0));
  const replay = decodeTaggedRecords(grown, eventLayout, { start: 0, end: grown.length });
  t.is(replay.stop, undefined);
  t.deepEqual(
    replay.records.map(({ range }) => range),
    [
      { start: 0, end: 4 },
      { start: 4, end: 5 },
    ],
  );
  t.deepEqual(replay.records[0].fieldRanges.extra, { start: 2, end: 4 });
});

test("proved roots share a stored tail and expose an interior interpretation", (t) => {
  const bytes = Uint8Array.of(0x30, 0x57, 0, 0);
  const result = decodeTaggedRecordViews(bytes, eventLayout, { start: 0, end: 4 }, [
    { id: "main", start: 0, end: 4 },
    { id: "tail", start: 3, end: 4 },
    { id: "interior", start: 2, end: 4 },
  ]);
  t.deepEqual(
    result.records.map(({ record, rootIds }) => ({ range: record.range, rootIds })),
    [
      { range: { start: 0, end: 3 }, rootIds: ["main"] },
      { range: { start: 2, end: 3 }, rootIds: ["interior"] },
      { range: { start: 3, end: 4 }, rootIds: ["main", "tail", "interior"] },
    ],
  );
  t.deepEqual(result.overlaps, [
    {
      first: { start: 0, end: 3 },
      second: { start: 2, end: 3 },
      firstRootIds: ["main"],
      secondRootIds: ["interior"],
    },
  ]);
  t.deepEqual(encodeTaggedRecords(result.views[0].decode.records, eventLayout, 4), bytes);
});

test("a later proved root resumes after an opaque tag within the same owner", (t) => {
  const bytes = Uint8Array.of(0x95, 0);
  const result = decodeTaggedRecordViews(bytes, eventLayout, { start: 0, end: 2 }, [
    { id: "unknown", start: 0, end: 2 },
    { id: "end", start: 1, end: 2 },
  ]);
  t.deepEqual(result.views[0].decode.stop, { offset: 0, reason: "unknown-tag" });
  t.deepEqual(result.views[0].decode.opaqueTail, bytes);
  t.deepEqual(
    result.records.map(({ record }) => record.range),
    [{ start: 1, end: 2 }],
  );
  t.deepEqual(result.overlaps, []);
  t.throws(
    () =>
      decodeTaggedRecordViews(bytes, eventLayout, { start: 0, end: 2 }, [
        { id: "end", start: 1, end: 2 },
        { id: "end", start: 1, end: 2 },
      ]),
    { message: /Duplicate or empty tagged root ID/ },
  );
  t.throws(
    () =>
      decodeTaggedRecordViews(bytes, eventLayout, { start: 0, end: 2 }, [
        { id: "outside", start: 1, end: 3 },
      ]),
    { message: /exclusive end/ },
  );
});
