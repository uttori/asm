import { test } from "../../../../tests/ava-helper.js";
import { Assembler } from "../../../../tests/test-assembler.js";
import { Assembler } from "../../../../tests/test-assembler.js";
import {
  handleFill,
  handleFillPattern,
  handlePad,
  handlePadPattern,
  registerFillPadDirectives,
} from "../../src/directives/fill-pad.js";
import { DirectiveRegistry } from "../../src/directives/registry.js";
import type { FillPadDirectiveContext } from "../../src/directives/types.js";
import { createOperandResolver, runtimeStub, testDouble } from "./test-stubs.js";

type FillPadSessionOverrides = {
  currentTargetAddress?: number;
  toOutputOffset?: (address: number) => number;
  resolvedefines?: (input: string) => string;
};

const createContext = (overrides: FillPadSessionOverrides = {}) => {
  const written: number[] = [];
  const session = {
    fillbyte: Array.from({ length: 12 }, () => 0),
    padbyte: Array.from({ length: 4 }, () => 0),
    padUnit: 1,
    currentTargetAddress: overrides.currentTargetAddress ?? 0x808000,
    outputWriter: {
      toOutputOffset: overrides.toOutputOffset ?? ((address: number) => address - 0x808000),
    },
    resolvedefines: overrides.resolvedefines ?? ((input: string) => input),
    write1: (value: number) => written.push(value),
  };
  return {
    ctx: testDouble<FillPadDirectiveContext>({
      session,
      operandResolver: createOperandResolver(() => session.currentTargetAddress),
      runtime: runtimeStub,
    }),
    session,
    written,
  };
};

test("fillbyte tiles a single byte across the 12-byte fill pattern", (t) => {
  const { ctx, session } = createContext();
  handleFillPattern(ctx, ["fillbyte", "$AA"]);
  t.deepEqual(session.fillbyte, Array(12).fill(0xaa));
});

test("fillword tiles a little-endian word across the 12-byte fill pattern", (t) => {
  const { ctx, session } = createContext();
  handleFillPattern(ctx, ["fillword", "$1234"]);
  t.deepEqual(
    session.fillbyte,
    [0x34, 0x12, 0x34, 0x12, 0x34, 0x12, 0x34, 0x12, 0x34, 0x12, 0x34, 0x12],
  );
});

test("filllong tiles a little-endian long across the 12-byte fill pattern", (t) => {
  const { ctx, session } = createContext();
  handleFillPattern(ctx, ["filllong", "$123456"]);
  t.deepEqual(
    session.fillbyte,
    [0x56, 0x34, 0x12, 0x56, 0x34, 0x12, 0x56, 0x34, 0x12, 0x56, 0x34, 0x12],
  );
});

test("filldword tiles a little-endian dword across the 12-byte fill pattern", (t) => {
  const { ctx, session } = createContext();
  handleFillPattern(ctx, ["filldword", "$12345678"]);
  t.deepEqual(
    session.fillbyte,
    [0x78, 0x56, 0x34, 0x12, 0x78, 0x56, 0x34, 0x12, 0x78, 0x56, 0x34, 0x12],
  );
});

test("fill emits a wrapping multi-byte pattern", (t) => {
  const { ctx, written } = createContext();
  handleFillPattern(ctx, ["fillword", "$1234"]);
  handleFill(ctx, ["fill", "5"]);

  t.deepEqual(written, [0x34, 0x12, 0x34, 0x12, 0x34]);
});

test("fill of zero bytes is a no-op", (t) => {
  const { ctx, written } = createContext();
  handleFillPattern(ctx, ["fillbyte", "$FF"]);
  handleFill(ctx, ["fill", "0"]);
  t.deepEqual(written, []);
});

test("fill pattern and fill resolve defines before evaluating", (t) => {
  const assembler = new Assembler();
  t.teardown(() => assembler.dispose());
  assembler.assembleProgram(
    assembler.buildProgramModel(
      "lorom\norg $808000\n!pat = $AABB\n!count = 3\nfillword !pat\nfill !count",
      "defines.asm",
    ),
  );
  t.deepEqual(Array.from(assembler.getBinaryOutput()), [0xbb, 0xaa, 0xbb]);
});

test("fill pattern rejects unknown keywords and wrong arity", (t) => {
  const { ctx } = createContext();
  t.is(
    t.throws(() => handleFillPattern(ctx, ["fillfoo", "$00"])).message,
    "Unrecognized fill directive.",
  );
  t.is(
    t.throws(() => handleFillPattern(ctx, ["padbyte", "$00"])).message,
    "Unrecognized fill directive.",
  );
  t.is(
    t.throws(() => handleFillPattern(ctx, ["fillword"])).message,
    "FILLWORD directive requires exactly one parameter.",
  );
  t.is(
    t.throws(() => handleFillPattern(ctx, ["fillword", "$00", "$01"])).message,
    "FILLWORD directive requires exactly one parameter.",
  );
});

test("fill rejects missing and extra operands", (t) => {
  const { ctx } = createContext();
  t.is(
    t.throws(() => handleFill(ctx, ["fill"])).message,
    "FILL directive requires exactly one parameter (number of bytes to fill).",
  );
  t.is(
    t.throws(() => handleFill(ctx, ["fill", "1", "2"])).message,
    "FILL directive requires exactly one parameter (number of bytes to fill).",
  );
});

test("pad pattern handlers store the unit and little-endian bytes", (t) => {
  const { ctx, session } = createContext();

  handlePadPattern(ctx, ["padbyte", "$EE"]);
  t.is(session.padUnit, 1);
  t.is(session.padbyte[0], 0xee);

  handlePadPattern(ctx, ["padword", "$BBAA"]);
  t.is(session.padUnit, 2);
  t.deepEqual(session.padbyte.slice(0, 2), [0xaa, 0xbb]);

  handlePadPattern(ctx, ["padlong", "$123456"]);
  t.is(session.padUnit, 3);
  t.deepEqual(session.padbyte.slice(0, 3), [0x56, 0x34, 0x12]);

  handlePadPattern(ctx, ["paddword", "$89ABCDEF"]);
  t.is(session.padUnit, 4);
  t.deepEqual(session.padbyte, [0xef, 0xcd, 0xab, 0x89]);
});

test("pad emits through an explicit target address", (t) => {
  const { ctx, session, written } = createContext();
  handlePadPattern(ctx, ["padword", "$BBAA"]);
  handlePad(ctx, ["pad", "$808004"]);

  t.is(session.padUnit, 2);
  t.deepEqual(written, [0xaa, 0xbb, 0xaa, 0xbb]);
});

test("pad to the current or an earlier mapped address is a no-op", (t) => {
  const { ctx, written } = createContext({
    toOutputOffset: (address) => address,
  });
  handlePadPattern(ctx, ["padbyte", "$42"]);
  handlePad(ctx, ["pad", "$808000"]);
  handlePad(ctx, ["pad", "$800000"]);
  t.deepEqual(written, []);
});

test("pad rejects an unmapped target address", (t) => {
  const { ctx } = createContext({
    toOutputOffset: () => -1,
  });
  t.is(
    t.throws(() => handlePad(ctx, ["pad", "$808010"])).message,
    "Target address 808010 does not map to output.",
  );
});

test("pad without an address fills the rest of the 64K bank", (t) => {
  const { ctx, written } = createContext({ currentTargetAddress: 0x80fffe });
  handlePadPattern(ctx, ["padbyte", "$00"]);
  handlePad(ctx, ["pad"]);
  t.deepEqual(written, [0x00, 0x00]);
});

test("pad without an address writes one byte at the last bank offset", (t) => {
  const { ctx, written } = createContext({ currentTargetAddress: 0x80ffff });
  handlePadPattern(ctx, ["padbyte", "$7F"]);
  handlePad(ctx, ["pad"]);
  t.deepEqual(written, [0x7f]);
});

test("pad without an address wraps a multi-byte pattern through mid-bank", (t) => {
  const { ctx, written } = createContext({ currentTargetAddress: 0x808000 });
  handlePadPattern(ctx, ["padword", "$BBAA"]);
  handlePad(ctx, ["pad"]);
  t.is(written.length, 0x8000);
  t.deepEqual(written.slice(0, 4), [0xaa, 0xbb, 0xaa, 0xbb]);
  t.deepEqual(written.slice(-2), [0xaa, 0xbb]);
});

test("pad without an address writes a full bank from a bank-aligned address", (t) => {
  const { ctx, written } = createContext({ currentTargetAddress: 0x810000 });
  handlePadPattern(ctx, ["padbyte", "$00"]);
  handlePad(ctx, ["pad"]);
  t.is(written.length, 0x10000);
});

test("pad resolves defines on the target address", (t) => {
  const assembler = new Assembler();
  t.teardown(() => assembler.dispose());
  assembler.assembleProgram(
    assembler.buildProgramModel(
      "lorom\norg $808000\n!end = $808002\npadbyte $11\npad !end",
      "defines.asm",
    ),
  );
  t.deepEqual(Array.from(assembler.getBinaryOutput()), [0x11, 0x11]);
});

test("pad pattern rejects unknown keywords and wrong arity", (t) => {
  const { ctx } = createContext();
  t.is(
    t.throws(() => handlePadPattern(ctx, ["padfoo", "$00"])).message,
    "Unrecognized pad directive.",
  );
  t.is(
    t.throws(() => handlePadPattern(ctx, ["fillbyte", "$00"])).message,
    "Unrecognized pad directive.",
  );
  t.is(
    t.throws(() => handlePadPattern(ctx, ["padlong"])).message,
    "PADLONG directive requires exactly one parameter.",
  );
});

test("pad rejects more than one parameter", (t) => {
  const { ctx } = createContext();
  t.is(
    t.throws(() => handlePad(ctx, ["pad", "$808010", "$808020"])).message,
    "PAD directive accepts zero or one parameter.",
  );
});

test("fill and pad directive registration exposes all aliases", (t) => {
  const registry = new DirectiveRegistry();
  const { ctx } = createContext();
  registerFillPadDirectives(registry, ctx);

  for (const directive of [
    "fillwith",
    "fillbyte",
    "fillword",
    "filllong",
    "filldword",
    "fill",
    "padbyte",
    "padword",
    "padlong",
    "paddword",
    "pad",
  ]) {
    t.true(registry.has(directive));
  }
});

test("fillWith honors literal widths, partial repeats, forward values and legacy fill/pad state", (t) => {
  const assembler = new Assembler();
  t.teardown(() => assembler.dispose());
  const program = assembler.buildProgramModel(
    `lorom
org $808000
fillword $BBAA
padbyte $CC
fill 1
Start: fillWith($001234, 5)
fillWith(%000000001, 4)
fillWith(0xDEADBEEF, 2)
fillWith($123456789ABCDEF0010203, 13)
fillWith(18446744073709551616, 10)
fillWith([
  First, $00, $02, $03, $04, $05, $06, $07, $08
], 11)
fillWith(First + $100, 3)
fillWith($FF, 0)
fill 3
pad $808037
End:
dw End - Start
First = $A1`,
    "fill.asm",
  );
  // Source models cross the worker boundary as JSON before assembly.
  assembler.assembleProgram(JSON.parse(JSON.stringify(program)));
  t.deepEqual(
    [...assembler.getBinaryOutput()],
    [
      0xaa, 0x34, 0x12, 0, 0x34, 0x12, 1, 0, 1, 0, 0xef, 0xbe, 3, 2, 1, 0xf0, 0xde, 0xbc, 0x9a,
      0x78, 0x56, 0x34, 0x12, 3, 2, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0xa1, 0, 2, 3, 4, 5, 6, 7, 8,
      0xa1, 0, 0xa1, 1, 0xa1, 0xaa, 0xbb, 0xaa, 0xcc, 0xcc, 0xcc, 0x36, 0,
    ],
  );
});

test("fillWith rejects invalid patterns and lengths before writing a partial directive", (t) => {
  for (const [args, message] of [
    ["([], 0)", /nonempty pattern/],
    ["([$11, $100], 1)", /0\.\.255/],
    ["([$11, -1], 0)", /0\.\.255/],
    ["(-2, 1)", /nonnegative/],
    ["(1, -1)", /byte count/],
    ["(1, 1.5)", /byte count/],
    ["(1, $1000001)", /byte count/],
    ["(1)", /two arguments/],
  ] as const) {
    const assembler = new Assembler();
    t.teardown(() => assembler.dispose());
    t.throws(() => assembler.assembleSource(`org $808000\nfillWith${args}`, "invalid-fill.asm"), {
      message,
    });
    t.is(assembler.getBinaryOutput().length, 0);
  }
});

test("fillWith retains textual pattern widths and resolves forward label differences", (t) => {
  const assembler = new Assembler();
  t.teardown(() => assembler.dispose());
  assembler.assembleSource(
    `org $808000
!wide = $000102030405060708090a0b0c0d
!ordered = [$BB, $22]
Start:
fillWith(!wide, 16)
fillWith(!ordered, 3)
fillWith([$100 - (End - Start)], 1)
End:
fillWith($1234, Count)
Count = 3`,
    "forward-fill.asm",
  );
  t.deepEqual(
    [...assembler.getBinaryOutput()],
    [
      13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0, 13, 12, 0xbb, 0x22, 0xbb, 0xec, 0x34, 0x12,
      0x34,
    ],
  );
});
