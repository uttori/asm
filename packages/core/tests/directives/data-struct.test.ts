import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { test } from "../../../../tests/ava-helper.js";
import { Assembler } from "../../../../tests/test-assembler.js";

/** Exercise cached CLI/include execution as well as the incremental public API. */
function assemble(source: string, incremental = false): Assembler {
  const assembler = new Assembler();
  if (incremental) {
    for (const stage of ["collectDefinitions", "resolveLayout", "emitProgram"] as const) {
      assembler.activateStage(stage);
      assembler.setCurrentFile("records.asm");
      source.split("\n").forEach((line, index) => {
        assembler.setCurrentLine(index);
        assembler.processCommand(line);
      });
      assembler.finishPass();
    }
  } else {
    const program = assembler.buildProgramModel(source, "records.asm");
    for (const stage of ["collectDefinitions", "resolveLayout", "emitProgram"] as const) {
      assembler.runStage(stage, program);
    }
  }
  return assembler;
}

const header = `lorom
org $808000
struct Record $808000
  .value: dw
endstruct`;

for (const incremental of [false, true]) {
  const mode = incremental ? "incremental" : "cached program";
  test(`struct reflection distinguishes record size, count and physical extent (${mode})`, (t) => {
    const assembler = assemble(
      `lorom
org $808000
struct Maps $808004
  .offset: dw
endstruct count 3 firstindex 1
struct Single $9000
  .value: db
endstruct align 4
dw sizeof(Maps), countof(Maps), bytesof(Maps)
dl startof(Maps), endof(Maps)
dw countof(Single), bytesof(Single), startof(Single), endof(Single)
dw (endof(Maps) - startof(Maps)) / countof(Maps)`,
      incremental,
    );
    t.deepEqual(
      [...assembler.getBinaryOutput()],
      [2, 0, 3, 0, 6, 0, 6, 128, 128, 12, 128, 128, 1, 0, 4, 0, 0, 144, 4, 144, 2, 0],
    );
    for (const expression of [
      "countof(Missing)",
      "bytesof(Maps.offset)",
      "startof()",
      "endof(Maps, Maps)",
    ]) {
      t.throws(() => assemble(`${header}\ndw ${expression}`, incremental));
    }
  });
  test(`typed fields are non-emitting and named records use layout order (${mode})`, (t) => {
    const assembler = assemble(
      `lorom
org $808000
struct Record $808000
  .byte: db
  .word: dw
  .pointer: dl
  .wide: dd
  .array: dw[2]
  .opaque: skip 2
endstruct
dataStruct Record, {
  opaque = [$AB, $CD],
  array = [$1234, $5678],
  wide = $FFFFFFFF,
  pointer = $FEDCBA,
  word = $8000,
  byte = $FF
}
After:
assert After == $808010`,
      incremental,
    );
    t.deepEqual(
      [...assembler.getBinaryOutput()],
      [255, 0, 128, 186, 220, 254, 255, 255, 255, 255, 52, 18, 120, 86, 171, 205],
    );
    t.is(assembler.structs.get("Record")?.size, 16);
    t.is(assembler.structEngine.resolveStructLabel("Record[2].pointer"), 0x808023);
  });

  test(`one-based tables retain indexes and little-endian bytes (${mode})`, (t) => {
    const assembler = assemble(
      `lorom
org $808006
struct Maps $808004
  .offset: dw
endstruct count 1023 firstindex 1
DaTaStRuCtS Maps
  [1] = { offset = $0804 }
  [2] = {
    offset = $080B,
  }
  [3] = { offset = $085C }
  [4] = { offset = $0864 }
EnDdAtAsTrUcTs`,
      incremental,
    );
    t.deepEqual(assembler.getBinaryOutput().slice(6), Uint8Array.of(4, 8, 11, 8, 92, 8, 100, 8));
  });

  test(`forward expressions, functions and macros work (${mode})`, (t) => {
    const assembler = assemble(
      `${header}
macro entry(v)
  dataStruct Record, { value = <v> }
endmacro
%entry((Later & $FFFF))
Later:
db $AB`,
      incremental,
    );
    t.deepEqual([...assembler.getBinaryOutput()], [2, 128, 171]);
  });

  test(`tables inside macros and conditionals execute in their own pass (${mode})`, (t) => {
    const assembler = assemble(
      `${header}
macro entries()
dataStructs Record
  [0] = { value = $1234 }
  [1] = { value = $5678 }
endDataStructs
endmacro
if 0
  dataStruct Record, { value = Missing }
else
  %entries()
endif`,
      incremental,
    );
    t.deepEqual([...assembler.getBinaryOutput()], [52, 18, 120, 86]);
  });
}

test("alignment padding requires explicit original bytes", (t) => {
  const assembler = assemble(`lorom
org $808000
struct Record $808000
  .value: db
endstruct align 4
dataStruct Record, { value = 1, __padding = [$AB, $CD, $EF] }`);
  t.deepEqual([...assembler.getBinaryOutput()], [1, 171, 205, 239]);
});

test("a one-element byte array remains distinct from a scalar", (t) => {
  const source = header.replace("dw", "db[1]");
  t.deepEqual([...assemble(`${source}\ndataStruct Record, {value = [7]}`).getBinaryOutput()], [7]);
  t.throws(() => assemble(`${source}\ndataStruct Record, {value = 7}`), {
    message: /requires an array/,
  });
});

const invalidRecords: readonly [string, RegExp][] = [
  ["dataStruct Record, {}", /Missing initializer field/],
  ["dataStruct Record, { value = 1, typo = 2 }", /Unknown initializer field/],
  ["dataStruct Record, { value = 1, value = 2 }", /Duplicate initializer field/],
  ["dataStruct Record, { value = $10000 }", /does not fit/],
  ["dataStruct Record, { value = -1 }", /does not fit/],
  ["dataStruct Record, { value = 1.5 }", /does not fit|Invalid|Unexpected/],
  ["dataStruct Record, { value = [1, 2] }", /requires a scalar/],
  ["dataStruct Record, { value = Missing }", /not found|not defined|Unknown|resolve/],
  ["dataStruct Record, { value = 1,, }", /Empty initializer/],
  ["dataStruct Record, { value = (1] }", /Mismatched initializer/],
  ["dataStruct Record, { value = 1", /Unclosed dataStruct/],
  ["dataStruct Missing, { value = 1 }", /Unknown dataStruct/],
  ["dataStruct Record[-1], { value = 1 }", /Invalid record index/],
  ["dataStruct Record[1], { value = 1 }", /requires pc/],
  ["endDataStructs", /without dataStructs/],
  ["dataStructs Record\nendDataStructs", /at least one record/],
  ["dataStructs Record\n[0] = {value = 1}", /Missing endDataStructs/],
  ["dataStructs Record\n[0] = {value = 1}\n[2] = {value = 2}\nendDataStructs", /Non-contiguous/],
  ["dataStructs Record\n[0] = {value = 1}\n[0] = {value = 2}\nendDataStructs", /Non-contiguous/],
  ["dataStructs Record\norg $808000\nendDataStructs", /accepts only indexed records/],
  ["dataStructs Record\nif 0\nendDataStructs", /accepts only indexed records/],
  ["dataStructs Record\ndataStructs Record\nendDataStructs", /accepts only indexed records/],
  ["dataStructs Missing", /previously defined struct/],
];
for (const [source, message] of invalidRecords) {
  test(`reject malformed record: ${source.replaceAll("\n", " / ")}`, (t) => {
    t.throws(() => assemble(`${header}\n${source}`), { message });
  });
}

test("explicit bounds reject both ends while legacy address arithmetic stays available", (t) => {
  const source = header.replace("endstruct", "endstruct count 2 firstindex 1");
  for (const index of [0, 3]) {
    t.throws(() => assemble(`${source}\ndataStruct Record[${index}], {value = 1}`), {
      message: /out of bounds/,
    });
  }
  const assembler = assemble(`${source}\ndw Record[3].value & $FFFF`);
  t.deepEqual([...assembler.getBinaryOutput()], [6, 128]);
});

test("typed declarations reject bad lengths, defaults and duplicate fields", (t) => {
  for (const declaration of ["dw[0]", "dw[-1]", "dd[65536]", "dw $1234", "dw[]"]) {
    t.throws(() => assemble(header.replace(".value: dw", `.value: ${declaration}`)), {
      message: /Invalid/,
    });
  }
  t.throws(() => assemble(header.replace("endstruct", ".value: db\nendstruct")), {
    message: /Duplicate typed field/,
  });
});

test("explicit raw bytes preserve legacy skip members without inferring a word", (t) => {
  const source = header.replace("dw", "skip 2");
  t.deepEqual(
    [...assemble(`${source}\ndataStruct Record, {value = [$34, $12]}`).getBinaryOutput()],
    [52, 18],
  );
  t.throws(() => assemble(`${source}\ndataStruct Record, {value = $1234}`), {
    message: /requires an array/,
  });
  t.throws(() => assemble(`${source}\ndataStruct Record, {value = [1]}`), {
    message: /requires 2 value/,
  });
});

test("included records retain source ranges, field/value references and trace ownership", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-data-struct-"));
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const entry = path.join(directory, "main.asm");
  const records = path.join(directory, "records.asm");
  fs.writeFileSync(
    entry,
    `${header}\nfunction sum(a,b) = a+b\n!VALUE = 3\nincsrc "records.asm"\nLater:\ndb $CC`,
  );
  fs.writeFileSync(
    records,
    `dataStructs Record
  [0] = { value = sum(!VALUE, 4) }
  [1] = {
    value = Later & $FFFF
  }
endDataStructs`,
  );
  const assembler = new Assembler(undefined, { collectSourceMetadata: true });
  t.teardown(() => assembler.dispose());
  const writes: { line: number; raw: string; value: number }[] = [];
  assembler.setTraceListener((event) => {
    if (event.type === "write" && event.stage === "emitProgram" && event.file === records) {
      writes.push({ line: event.line, raw: event.raw, value: event.value });
    }
  });
  assembler.setCurrentFile(entry);
  assembler.setIncludePaths([directory]);
  assembler.assembleProgram(assembler.buildProgramModel(fs.readFileSync(entry, "utf8"), entry));
  t.deepEqual([...assembler.getBinaryOutput()], [7, 0, 4, 128, 204]);
  t.deepEqual(
    assembler.addressToLineMapping.ranges
      .filter((range) => assembler.addressToLineMapping.fileList[range.fileIdx]?.name === records)
      .map(({ line, start, end }) => ({ line, start, end })),
    [
      { line: 2, start: 0x808000, end: 0x808002 },
      { line: 3, start: 0x808002, end: 0x808004 },
    ],
  );
  t.deepEqual(
    writes.map(({ line }) => line),
    [1, 1, 2, 2],
  );
  t.true(writes[0].raw.startsWith("  [0]"));
  t.true(
    assembler.symbolReferences.some(
      (ref) => ref.name === "value" && ref.containerName === "Record",
    ),
  );
  t.true(
    assembler.symbolReferences.some((ref) => ref.name === "Later" && ref.location.file === records),
  );
  const later = assembler.symbolReferences.find(
    (ref) => ref.name === "Later" && ref.location.file === records,
  )!;
  t.is(later.location.line, 3);
  t.deepEqual(later.location.range, {
    start: { line: 3, character: 12 },
    end: { line: 3, character: 17 },
  });
});

test("struct reference collection preserves initializer ranges and macro origin", (t) => {
  const file = "records.asm";
  const assembler = new Assembler(undefined, { collectSourceMetadata: true });
  t.teardown(() => assembler.dispose());
  assembler.assembleSource(
    `hirom
org $C00000
struct Fixed $7E0000
  .words: dw[2]
endstruct
dataType Part
  .word: dw
endDataType
dataType Packet
  .parts: Part[] max 2
endDataType
!Bias = 1
dataStruct FixedRecord: Fixed, {
  ; Later and !Bias here are comments.
  words = [Later & $FFFF,
    (!Bias + Later) & $FFFF]
}
dataStruct PacketRecord: Packet, {
  parts = [
    { word = Later & $FFFF },
    ; Repeat the expression across two physical lines.
    { word = (!Bias +
      Later) & $FFFF }
  ]
}
macro EmitRecord(target)
  dataStruct MacroRecord: Fixed, { words = [<target> & $FFFF, Later & $FFFF] }
endmacro
%EmitRecord(Later)
Later:
db $FF`,
    file,
  );
  t.deepEqual([...assembler.getBinaryOutput()], [12, 0, 13, 0, 12, 0, 13, 0, 12, 0, 12, 0, 255]);

  const references = assembler.symbolReferences.filter(({ name }) =>
    ["words", "Later", "Bias"].includes(name),
  );
  t.deepEqual(
    references.map(({ name, kind, containerName, location: { line, range } }) => [
      name,
      kind,
      containerName,
      line,
      range?.start.character,
      range?.end.character,
    ]),
    [
      ["words", "label", "FixedRecord", 14, 2, 7],
      ["Later", "label", undefined, 14, 11, 16],
      ["Bias", "define", undefined, 15, 5, 10],
      ["Later", "label", undefined, 15, 13, 18],
      ["Later", "label", undefined, 19, 13, 18],
      ["Bias", "define", undefined, 21, 14, 19],
      ["Later", "label", undefined, 22, 6, 11],
      ["Later", "label", undefined, 28, undefined, undefined],
      ["words", "label", "MacroRecord", 26, 33, 38],
      ["Later", "label", undefined, 26, 42, 47],
      ["Later", "label", undefined, 26, 57, 62],
    ],
  );
  for (const { location } of references) {
    t.is(location.file, file);
    if (location.range) {
      t.is(location.range.start.line, location.line);
      t.is(location.range.end.line, location.line);
    }
  }
  for (const { location } of references.slice(-3)) {
    t.like(location.origin, {
      kind: "macro",
      name: "EmitRecord",
      definition: { file, line: 25 },
      template: { file, line: 26 },
      invocation: { file, line: 28 },
      arguments: [{ parameter: "target", text: "Later", location: { file, line: 28 } }],
    });
  }
});

test("failed records do not partially write earlier fields", (t) => {
  const assembler = new Assembler();
  const source = `${header.replace(".value: dw", ".low: db\n.high: db")}\ndataStruct Record, {low = 1, high = 256}`;
  const program = assembler.buildProgramModel(source, "invalid.asm");
  assembler.runStage("collectDefinitions", program);
  assembler.runStage("resolveLayout", program);
  t.throws(() => assembler.runStage("emitProgram", program), { message: /does not fit/ });
  t.is(assembler.currentTargetBaseAddress, 0x808000);
  t.is(assembler.addressToLineMapping.ranges.length, 0);
});

test("incremental multiline records keep their opening source line", (t) => {
  const assembler = new Assembler(undefined, { collectSourceMetadata: true });
  const source = `${header}\ndataStructs Record\n[0] = {\nvalue = 1\n}\nendDataStructs`;
  for (const stage of ["collectDefinitions", "resolveLayout", "emitProgram"] as const) {
    assembler.activateStage(stage);
    assembler.setCurrentFile("records.asm");
    source.split("\n").forEach((line, index) => {
      assembler.setCurrentLine(index);
      assembler.processCommand(line);
    });
    assembler.finishPass();
  }
  t.deepEqual(
    assembler.addressToLineMapping.ranges.map(({ line }) => line),
    [7],
  );
});

for (const row of [
  "dataStruct Record[!{Row_!Index}], {value = $1234}",
  "  [!{Row_!Index}] = {value = $1234}",
]) {
  test(`braced defines in record indexes preserve physical field locations: ${row}`, (t) => {
    const assembler = new Assembler(undefined, { collectSourceMetadata: true });
    const array = row.trimStart().startsWith("[");
    const lines = [
      ...header.split("\n"),
      "!Index = 0",
      "!Row_0 = 0",
      ...(array ? ["dataStructs Record"] : []),
      row,
      ...(array ? ["endDataStructs"] : []),
    ];
    const program = assembler.buildProgramModel(lines.join("\n"), "records.asm");
    for (const stage of ["collectDefinitions", "resolveLayout", "emitProgram"] as const) {
      assembler.runStage(stage, program);
    }
    t.deepEqual([...assembler.getBinaryOutput()], [0x34, 0x12]);
    const reference = assembler.symbolReferences.find(
      (item) => item.name === "value" && item.containerName === "Record",
    );
    t.truthy(reference);
    t.deepEqual(reference?.location.range, {
      start: { line: lines.indexOf(row), character: row.indexOf("value") },
      end: { line: lines.indexOf(row), character: row.indexOf("value") + 5 },
    });
  });
}

test("typed members coexist with Asar extensions and aligned index arithmetic", (t) => {
  const assembler = assemble(`lorom
org $808000
struct Actor $1000
  .hp: dw
endstruct align 4
struct Extra extends Actor
  .flags: db
endstruct
dw Actor[2].hp, Actor[2].Extra.flags
db sizeof(Actor), sizeof(Extra)`);
  t.deepEqual([...assembler.getBinaryOutput()], [10, 16, 14, 16, 4, 1]);
  t.throws(
    () =>
      assemble(
        `${header}\nstruct Extra extends Record\n.flags: db\nendstruct\ndataStruct Record, {value = 1}`,
      ),
    { message: /extended layouts/ },
  );
});

const sharedLayouts = `
dataType Part
  .x: s8
  .y: s8
  .tile: dw
endDataType
dataType Frame
  .count: db = countof(.parts)
  .form: db = $00
  .parts: Part[.count] max 3
endDataType
`;

for (const incremental of [false, true]) {
  test(`reusable counted layouts bind variable-size instances and signed parts (${incremental})`, (t) => {
    const assembler = assemble(
      `hirom
org $C00000
${sharedLayouts}
dw Second.parts[1].tile & $FFFF
dataStruct First: Frame, { parts = [{ x = -8, y = 0, tile = $1F84 }] }
dataStruct Second: Frame, {
  parts = [
    { x = -128, y = 127, tile = First & $FFFF },
    { x = 0, y = -16, tile = $1FAE }
  ]
}
dataStruct Empty: Frame, { parts = [] }
`,
      incremental,
    );
    t.deepEqual(
      [...assembler.getBinaryOutput()],
      [16, 0, 1, 0, 248, 0, 132, 31, 2, 0, 128, 127, 2, 0, 0, 240, 174, 31, 0, 0],
    );
  });
}

test("reusable layouts reject bad counts, unknown fields and signed overflow", (t) => {
  const source = `hirom
org $C00000
${sharedLayouts}
`;
  t.throws(
    () => assemble(source + "dataStruct Bad: Frame, { parts = [{ x = -129, y = 0, tile = 0 }] }"),
    { message: /does not fit field 'Bad.parts\[0].x'/ },
  );
  t.throws(() => assemble(source + "dataStruct Bad: Frame, { count = 1, parts = [] }"), {
    message: /derived or fixed value/,
  });
  t.throws(() => assemble(source + "dataStruct Bad: Frame, { parts = [{}, {}, {}, {}] }"), {
    message: /at most 3 array elements/,
  });
  t.throws(
    () =>
      assemble(
        source +
          `dataType Explicit
  .count: db
  .parts: Part[.count] max 3
endDataType
dataStruct Bad: Explicit, { count = 1, parts = [] }`,
      ),
    { message: /must equal 0/ },
  );
});

for (const incremental of [false, true]) {
  test(`named fixed layouts preserve member offsets and source bounds (incremental=${incremental})`, (t) => {
    const source = `hirom
org $C00000
struct Header $7E0100
  .length: dw
  .tag: db[1]
endstruct align 4 count 2 firstindex 3
dataStruct First: Header, { length = After - Payload, tag = [$AB], __padding = [$FE] }
Payload:
  db 0
After:
dataStruct Second: Header, { tag = [3], __padding = [0], length = 7 }
dl First, Second.tag, Header[3].tag
db sizeof(Second), countof(Header)`;
    const a = assemble(source, incremental);
    t.deepEqual(
      [...a.getBinaryOutput()],
      [1, 0, 0xab, 0xfe, 0, 7, 0, 3, 0, 0, 0, 0xc0, 7, 0, 0xc0, 14, 1, 0x7e, 4, 2],
    );
    t.throws(() => assemble(source + "\ndataStruct First: Header, {}", incremental), {
      message: /Duplicate dataStruct instance/,
    });
    t.throws(() => assemble(source.replace("tag = [$AB]", "tag = $AB"), incremental), {
      message: /requires an array/,
    });
  });
}

for (const incremental of [false, true]) {
  test(`placed fixed tables retain biased addresses when reopened (incremental=${incremental})`, (t) => {
    const source = `hirom
org $C00000
struct Word $7E8000
  .value: dw
endstruct count 2 firstindex 8
dataStructs Words: Word count 3 firstindex $10
  [$10] = { value = (Last & $FFFF) }
endDataStructs
Middle:
dataStructs Words
  [$11] = { value = 2 }
endDataStructs
Last:
dataStructs Words
  [$12] = { value = 3 }
endDataStructs
dl Words[$10].value, Words[$11].value, Word[8].value
db countof(Words), bytesof(Words)`;
    t.deepEqual(
      [...assemble(source, incremental).getBinaryOutput()],
      [4, 0, 2, 0, 3, 0, 0, 0, 0xc0, 2, 0, 0xc0, 16, 0x80, 0x7e, 3, 6],
    );
    for (const [old, replacement, error] of [
      ["[$12] =", "[$13] =", /out of bounds/],
      ["[$10] =", "[$11] =", /expected 16/],
      ["count 3 firstindex $10", "count 0", /count or firstindex/],
      ["count 3 firstindex $10", "firstindex $10", /Expected dataStructs/],
      ["Words: Word count", "Words: Missing count", /fixed struct layout/],
    ] as const) {
      t.throws(() => assemble(source.replace(old, replacement), incremental), { message: error });
    }
  });
}

test("a dataType keeps its existing named placement when a fixed layout shares its name", (t) => {
  const source = `hirom
org $C00000
struct Both $7E0000
  .word: dw
endstruct
dataType Both
  .byte: db
endDataType
dataStruct Item: Both, { byte = 7 }
dataStructs Table: Both
  [0] = { word = $1234 }
endDataStructs`;
  t.deepEqual([...assemble(source).getBinaryOutput()], [7, 0x34, 0x12]);
});

test("fixed layout bindings preserve non-emitting RAM aliases and their own logical bounds", (t) => {
  const source = `hirom
org $C00000
struct Layout $0
  .flags: db
  .target: dw
endstruct align 4
struct First $7E1000 using Layout
endstruct count 2 firstindex 1
struct Second $7F00F0 using Layout
endstruct count 16 firstindex 0
dl First[1].target, Second[15].target
db sizeof(Layout), sizeof(First), countof(First), countof(Second)
`;
  t.deepEqual([...assemble(source).getBinaryOutput()], [5, 16, 126, 45, 1, 127, 4, 4, 2, 16]);
  t.throws(() => assemble(source.replace("using Layout", "using Missing")), {
    message: /previously declared fixed struct layout/,
  });
  t.throws(() => assemble(source.replace("endstruct count 2", ".extra: db\nendstruct count 2")), {
    message: /cannot declare members/,
  });
});

test("optional nested members use the stored marker and preserve following addresses", (t) => {
  const source = `hirom
org $C00000
dataType Offset
  .x: s8
  .y: s8
endDataType
dataType Slot
  .extent: dw
  .center: Offset if .extent
endDataType
dataType Slots
  .first: Slot
  .second: Slot
endDataType
`;
  const valid = `dataStruct Pair: Slots, { first = { extent = 0 }, second = { extent = $0100, center = { x = -1, y = 3 } } }
dw Pair.second.center.y & $FFFF`;
  t.deepEqual([...assemble(source + valid).getBinaryOutput()], [0, 0, 0, 1, 255, 3, 5, 0]);
  for (const invalid of [
    valid.replace("extent = $0100", "extent = 0"),
    valid.replace(", center = { x = -1, y = 3 }", ""),
  ]) {
    t.throws(() => assemble(source + invalid), { message: /must be supplied exactly when/ });
  }
});

test("native text and encode() size counted and fixed byte arrays without allocating symbols for emit", (t) => {
  const assembler = assemble(String.raw`hirom
org $C00000
textEncoding Display, [$7D], [$7E]
textMap Display, " ab", $20
textMap Display, "\n", $7F
textAlias Display, Pair, "ab", [$D3]
dataType Caption
  .length: db = countof(.body)
  .body: db[.length] max 16
  .tail: db[3]
endDataType
emit Caption, {
  body = encode(Display, "ab\n", packing: [Pair]),
  tail = encode(Display, "a")
}
dataStruct Named: Caption, {
  body = encode(Display, "ab", packing: [Pair]),
  tail = encode(Display, "b")
}
text Display, "\n"
assert Named == $C00008
assert Named.body[0] == $C00009
assert pc() == $C00012
`);
  t.deepEqual(
    [...assembler.getBinaryOutput()],
    [
      4, 0x7d, 0xd3, 0x7f, 0x7e, 0x7d, 0x21, 0x7e, 3, 0x7d, 0xd3, 0x7e, 0x7d, 0x22, 0x7e, 0x7d,
      0x7f, 0x7e,
    ],
  );
});

test("native text maps Japanese shift runs and preserves the retained closing-scene spelling", (t) => {
  const assembler = assemble(`hirom
org $C00000
textEncoding Japanese
textMap Japanese, "‥", 5
textMap Japanese, "『", 8
textMap Japanese, "ち", $1A
textMap Japanese, "ん", $36
textMap Japanese, "ゃ", $39
textMap Japanese, "チ", $9A
textMap Japanese, "ビ", $D1
textPage Japanese, $000, $07F, $80
textPage Japanese, $080, $0FF, $80, $60, 8
text Japanese, "『‥‥チビちゃん‥"
`);
  t.deepEqual(
    [...assembler.getBinaryOutput()],
    [0x88, 0x85, 0x85, 0x61, 0x9a, 0xd1, 0x9a, 0xb9, 0xb6, 0x85],
  );
});

test("native encoding rejects unknown glyphs, bad or overlapping spellings and non-byte fields", (t) => {
  const source = `hirom
org $C00000
textEncoding Display
textMap Display, "abc", $41
textAlias Display, Short, "ab", [$61]
textAlias Display, Long, "ab", [$D3]
dataType Words
  .values: dw[2]
endDataType
`;
  for (const [line, message] of [
    ['text Display, "d"', /Unmapped glyph/],
    ['text Display, "abab", packing: [Short]', /explicit glyph index/],
    ['text Display, "ab", packing: [Short, Long]', /spellings overlap/],
    ['text Display, "ac", packing: [Short(0)]', /does not match/],
    ['emit Words, { values = encode(Display, "ab") }', /requires a byte-array field/],
  ] as const) {
    t.throws(() => assemble(source + line), { message });
  }
  t.deepEqual(
    [...assemble(source + 'text Display, "abab", packing: [Short(0), Long(2)]').getBinaryOutput()],
    [0x61, 0xd3],
  );
});

for (const incremental of [false, true]) {
  test(`initializer-sized arrays and optional fields retain realized offsets (${incremental})`, (t) => {
    const source = `hirom
org $C00000
dataType Part
  .x: s8 optional
  .y: db
endDataType
dataType Packet
  .parts: Part[] max 2
  .marker: db
  .values: dw[] if .marker
  .tag: db[2] optional
  .tail: db
endDataType
dw Second.tail & $FFFF
dataStruct First: Packet, { parts = [], marker = 0, tail = 9 }
dataStruct Second: Packet, {
  parts = [{ x = -1, y = 3 }, { y = 4 }], marker = 1,
  values = [First.tail & $FFFF], tag = [5, 6], tail = 7
}
emit Packet, { parts = [], marker = 1, values = [], tail = 8 }
assert Second.parts[1].y == $C00006
`;
    t.deepEqual(
      [...assemble(source, incremental).getBinaryOutput()],
      [12, 0, 0, 9, 255, 3, 4, 1, 3, 0, 5, 6, 7, 1, 8],
    );
    for (const [before, after, message] of [
      ["parts = []", "parts = 0", /array elements/],
      ["Part[] max 2", "Part[] max 1", /at most 1/],
      ["Part[] max 2", "Part[] max 65537", /Invalid initializer array bound/],
      ["marker = 1, values = []", "marker = 0, values = []", /exactly when/],
      ["tag = [5, 6]", "tag = [5]", /Invalid array initializer/],
      ["marker = 0, tail = 9", "marker = 0", /Missing initializer field/],
      ["dataType Part", "dataType Part validate missing.validator", /Unknown dataType validator/],
    ] as const) {
      t.throws(() => assemble(source.replace(before, after), incremental), { message });
    }
  });
}

test("an omitted optional counted array contributes zero and dynamic text counts encoded bytes", (t) => {
  const source = `hirom
org $C00000
textEncoding Display
textMap Display, "ab", $41
dataType Text
  .count: db = countof(.tags)
  .tags: db[.count] max 2 optional
  .body: db[] max 2
endDataType
emit Text, { body = encode(Display, "ab") }
emit Text, { tags = [3], body = [] }`;
  t.deepEqual([...assemble(source).getBinaryOutput()], [0, 65, 66, 1, 3]);
  t.throws(() => assemble(source.replace("db = countof(.tags)", "db optional")), {
    message: /Missing stored count/,
  });
});
