import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import { gunzipSync } from "node:zlib";

import {
  AddressToLineMapping,
  createDebugMap,
  debugMapRangesForAddress,
  debugMapRangesForSource,
  validateDebugMap,
} from "#core";
import { canonicalJson } from "#core/canonical-json";
import { gzipDebugMap, parseDebugMapBytes, serializeDebugMap } from "#core/debug-map";

import { test } from "../../../tests/ava-helper.js";
import { Assembler } from "../../../tests/test-assembler.js";

const fixture = () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-debug-map-"));
  const source = path.join(directory, "main.asm");
  fs.writeFileSync(source, "org $808000\nlda #$01\nsta $00\n");
  return { directory, source };
};

test("AddressToLineMapping coalesces emitted bytes and resolves both directions", (t) => {
  const { directory, source } = fixture();
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const mapping = new AddressToLineMapping();
  mapping.includeByte(source, 2, "snes.65816", "snes.cpu", 0x808000, 0);
  mapping.includeByte(source, 2, "snes.65816", "snes.cpu", 0x808001, 1);
  mapping.includeByte(source, 3, "snes.65816", "snes.cpu", 0x808002, 2);
  mapping.includeByte(source, 3, "snes.spc700", "spc.aram", 0x200, -1);

  t.is(mapping.ranges.length, 3);
  t.deepEqual(mapping.findSourceRanges("snes.cpu", 0x808001, "snes.65816"), [
    {
      source,
      line: 2,
      architecture: "snes.65816",
      addressSpace: "snes.cpu",
      start: 0x808000,
      end: 0x808002,
      outputStart: 0,
      outputEnd: 2,
    },
  ]);
  t.is(mapping.findAddressRanges(source, 3).length, 2);

  mapping.reset();
  t.deepEqual(mapping.fileList, []);
  t.deepEqual(mapping.ranges, []);
});

test("debug maps are deterministic, fingerprinted, architecture-aware, and mirror-resolvable", (t) => {
  const { directory, source } = fixture();
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const mapping = new AddressToLineMapping();
  mapping.includeByte(source, 2, "snes.65816", "snes.cpu", 0x808000, 0);
  mapping.includeByte(source, 2, "snes.spc700", "spc.aram", 0x200, -1);
  const output = Uint8Array.from([0xa9, 0x01]);
  const map = createDebugMap({ target: "snes.sfc", output, mapping, sourceRoot: directory });

  t.is(map.sources[0]?.path, "main.asm");
  t.is(map.ranges.length, 2);
  t.deepEqual(createDebugMap({ target: "snes.sfc", output, mapping, sourceRoot: directory }), map);
  t.deepEqual(validateDebugMap(map, output), []);
  t.deepEqual(validateDebugMap(map, Uint8Array.from([0xea, 0xea])), [
    "Debug-map output SHA-256 mismatch.",
  ]);
  t.is(debugMapRangesForAddress(map, "snes.cpu", 0x008000, { outputOffset: 0 }).length, 1);
  t.is(debugMapRangesForAddress(map, "spc.aram", 0x200, { architecture: "snes.spc700" }).length, 1);
  t.is(debugMapRangesForSource(map, source, 2, "snes.65816").length, 1);

  const tampered = JSON.parse(canonicalJson(map));
  tampered.target = "other";
  t.deepEqual(validateDebugMap(tampered), ["Debug-map fingerprint mismatch."]);
});

test("debug-map fingerprints preserve v1 canonical bytes across table batches", async (t) => {
  const { fingerprint, ...map } = createDebugMap({
    target: "snes.sfc",
    output: new Uint8Array(),
    mapping: new AddressToLineMapping(),
  });
  const field = {
    sourceId: 0,
    line: 1,
    outputOffset: 0,
    size: 1,
    reference: 'é\n"\u2028\u2029',
    expression: "7",
  };
  const fields = Array.from({ length: 1025 }, (_, outputOffset) => ({ ...field, outputOffset }));
  const payload = { ...map, fields, 10: "ten", 2: "two", omitted: undefined };
  const legacyHash = createHash("sha256").update(canonicalJson(payload)).digest("hex");
  const stored = { ...payload, fingerprint: { ...fingerprint, value: legacyHash } };
  const canonical = canonicalJson(stored);
  const compressed = await buffer(gzipDebugMap(serializeDebugMap(stored)));
  t.is(gunzipSync(compressed).toString("utf8"), canonical);
  t.deepEqual(
    await parseDebugMapBytes(compressed),
    await parseDebugMapBytes(Buffer.from(canonical)),
  );
  await t.throwsAsync(parseDebugMapBytes(compressed, compressed.length));
  await t.throwsAsync(parseDebugMapBytes(compressed.subarray(0, -4)));
  t.deepEqual(validateDebugMap(stored), []);

  // The last batch must count even when the consumer only displays ranges and instructions.
  fields[1024].expression = "8";
  t.deepEqual(validateDebugMap(stored), ["Debug-map fingerprint mismatch."]);
});

test("debug maps attribute an included instruction's bytes to its own source line", (t) => {
  const { directory, source } = fixture();
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const bank = path.join(directory, "bank.asm");
  fs.writeFileSync(bank, "\nlda #$01\n");
  const program = 'lorom\norg $808000\nincsrc "bank.asm"\ndb $7F\n';
  fs.writeFileSync(source, program);
  const assembler = new Assembler();
  t.teardown(() => assembler.dispose());
  assembler.assembleSource(program, source);
  const output = assembler.getBinaryOutput();
  const map = createDebugMap({
    target: "snes.sfc",
    output,
    mapping: assembler.addressToLineMapping,
    sourceRoot: directory,
  });
  const [instruction] = map.instructions!;
  const [range] = debugMapRangesForAddress(map, "snes.cpu", instruction.address);
  t.is(range.sourceId, instruction.sourceId);
  t.is(range.line, 2);
  t.is(map.sources[range.sourceId].path, "bank.asm");
  t.deepEqual([...output], [0xa9, 1, 0x7f]);
  const [data] = debugMapRangesForAddress(map, "snes.cpu", instruction.address + 2);
  t.is(map.sources[data.sourceId].path, "main.asm");
  t.is(data.line, 4);
});

test("debug-map builds resolve symbols without retaining editor navigation records", (t) => {
  const { directory, source } = fixture();
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const program = "lorom\norg $808000\nStart:\nlda #$01\nbra Start\n";
  fs.writeFileSync(source, program);
  const full = new Assembler();
  const build = new Assembler(undefined, { collectSourceMetadata: "debug-map" });
  const maps = [full, build].map((assembler) => {
    t.teardown(() => assembler.dispose());
    assembler.assembleSource(program, source);
    return createDebugMap({
      target: "snes.sfc",
      output: assembler.getBinaryOutput(),
      mapping: assembler.addressToLineMapping,
      sourceRoot: directory,
    });
  });
  t.deepEqual(maps[0], maps[1]);
  t.deepEqual(maps[1].labels, [
    {
      sourceId: 0,
      line: 3,
      name: "Start",
      architecture: "65816",
      addressSpace: "snes.cpu",
      address: 0x808000,
      outputOffset: 0,
      referenceCount: 1,
    },
  ]);
  t.deepEqual(debugMapRangesForSource(maps[1], "main.asm", 3), []);
  t.true(full.symbolDefinitions.length > 0);
  t.true(full.symbolReferences.length > 0);
  t.deepEqual(build.symbolDefinitions, []);
  t.deepEqual(build.symbolReferences, []);
});

test("ranges split when runtime addresses change within contiguous image bytes", (t) => {
  const mapping = new AddressToLineMapping();
  const write = (offset: number, runtime?: number) =>
    mapping.includeByte("main.asm", 1, "spc700", "snes.cpu", 0xc00000 + offset, offset, runtime);
  write(0, 0);
  write(1, 1);
  write(2, 0x200);
  write(3);
  t.deepEqual(
    mapping.ranges.map(({ outputStart, outputEnd, relocation }) => [
      outputStart,
      outputEnd,
      relocation,
    ]),
    [
      [0, 2, { loadAddress: 0xc00000, runAddress: 0 }],
      [2, 3, { loadAddress: 0xc00002, runAddress: 0x200 }],
      [3, 4, undefined],
    ],
  );
});

test("label points follow final scopes and source IDs without inheriting the next write", (t) => {
  const { directory, source } = fixture();
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const included = path.join(directory, "bank.asm");
  fs.writeFileSync(included, "First:\n.loop\nbra .loop\ndl First,First\nSecond:\n.loop\nnop\n");
  const program = [
    "lorom",
    "org $808000",
    "bra First",
    'incsrc "bank.asm"',
    "bra +",
    "+",
    "Unused:",
    "org $818000",
    "base $7E0100",
    "Ram:",
    "db $42",
    "End:",
  ].join("\n");
  fs.writeFileSync(source, program);
  const assembler = new Assembler(undefined, { collectSourceMetadata: "debug-map" });
  t.teardown(() => assembler.dispose());
  assembler.assembleSource(program, source);
  const mapping = assembler.addressToLineMapping;
  const map = createDebugMap({
    target: "snes.sfc",
    output: assembler.getBinaryOutput(),
    mapping,
    sourceRoot: directory,
  });
  t.deepEqual(
    map.labels?.map(({ sourceId, line, name, referenceCount }) => [
      map.sources[sourceId].path,
      line,
      name,
      referenceCount,
    ]),
    [
      ["bank.asm", 1, "First", 3],
      ["bank.asm", 2, "First_loop", 1],
      ["bank.asm", 5, "Second", 0],
      ["bank.asm", 6, "Second_loop", 0],
      ["main.asm", 6, "+", 1],
      ["main.asm", 7, "Unused", 0],
      ["main.asm", 10, "Ram", 0],
      ["main.asm", 12, "End", 0],
    ],
  );
  t.deepEqual(
    map.labels
      ?.slice(-3)
      .map(({ address, outputOffset, relocation }) => [address, outputOffset, relocation]),
    [
      [0x80800d, 13, undefined],
      [0x7e0100, 0x8000, { loadAddress: 0x818000, runAddress: 0x7e0100 }],
      [0x7e0101, 0x8001, { loadAddress: 0x818001, runAddress: 0x7e0101 }],
    ],
  );
  t.deepEqual(
    map.ranges.find((range) => range.start === 0x818000)?.relocation,
    map.labels?.at(-2)?.relocation,
  );
  t.deepEqual(validateDebugMap({ ...map, labels: [] }), ["Debug-map fingerprint mismatch."]);
  mapping.reset();
  t.deepEqual(mapping.labels, []);
});

test("references count bound operands once, including define expansion and register-like labels", (t) => {
  const { directory, source } = fixture();
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const program = [
    "lorom",
    "org $808000",
    "Start:",
    "!target = Start",
    "lda.w !target & $FFFF,x",
    "dl !target,Start",
    "A:",
    "jsl A",
    "asl A",
    "if 0",
    "dl Start",
    "endif",
  ].join("\n");
  fs.writeFileSync(source, program);
  for (const collectSourceMetadata of [true, "debug-map"] as const) {
    const assembler = new Assembler(undefined, { collectSourceMetadata });
    t.teardown(() => assembler.dispose());
    assembler.assembleSource(program, source);
    t.deepEqual(
      assembler.addressToLineMapping.labels.map(({ name, referenceCount }) => [
        name,
        referenceCount,
      ]),
      [
        ["Start", 3],
        ["A", 1],
      ],
    );
  }
});

test("Assembler records only emitted bytes as source ranges", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-debug-build-"));
  const source = path.join(directory, "main.asm");
  const text = "lorom\norg $808000\nlda #$01\nsta $00\n";
  fs.writeFileSync(source, text);
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));

  const assembler = new Assembler(undefined, { collectSourceMetadata: true });
  t.teardown(() => assembler.dispose());
  assembler.setCurrentFile(source);
  assembler.assembleProgram(assembler.buildProgramModel(text, source, 0));

  t.deepEqual(
    assembler.addressToLineMapping.ranges.map((range) => ({
      line: range.line,
      start: range.start,
      end: range.end,
      outputStart: range.outputStart,
      outputEnd: range.outputEnd,
    })),
    [
      { line: 3, start: 0x808000, end: 0x808002, outputStart: 0, outputEnd: 2 },
      { line: 4, start: 0x808002, end: 0x808004, outputStart: 2, outputEnd: 4 },
    ],
  );
});
