import { Assembler as ModuleAssembler } from "@uttori/asm-core";
import { encodeObject, linkObjects } from "@uttori/asm-core/linker";
import { RomImage, type RuntimeInstructionRecord } from "@uttori/asm-disassembler";

import { test } from "../../../tests/ava-helper.js";
import { Assembler } from "../../../tests/test-assembler.js";
import { decodeCx4Word } from "../src/architectures/cx4.js";
import { createSnesAssemblerEnvironment } from "../src/assembler.js";
import { analyzeCx4RuntimeCode } from "../src/disassembler/cx4-runtime-code.js";
import { createSnesLinkTarget } from "../src/target/link-target.js";

test("Cx4 native source preserves all opcode groups, low operand fields and ignored bits", (t) => {
  const words = Array.from({ length: 256 }, (_, hi) =>
    [0, 1, 0x11, 0x60, 0xff].map((lo) => (hi << 8) | lo),
  ).flat();
  const source = [
    "norom",
    "org $000000",
    "arch cx4",
    ...words.map((word) => decodeCx4Word(word, 0).source),
  ];
  const assembler = new Assembler(undefined, { collectSourceMetadata: false });
  for (const stage of ["collectDefinitions", "resolveLayout", "emitProgram"] as const) {
    assembler.activateStage(stage);
    for (const [i, line] of source.entries()) {
      assembler.setCurrentLine(i);
      assembler.processCommand(line);
    }
    assembler.finishPass();
  }
  t.deepEqual(
    assembler.getBinaryOutput(),
    Uint8Array.from(words.flatMap((word) => [word & 255, word >>> 8])),
  );
  t.is(decodeCx4Word(0xe060, 0).source, "ST R0,A");
  t.is(decodeCx4Word(0xe061, 0).source, "ST R1,A");
  t.is(decodeCx4Word(0x6411, 0).source, "LD A,#$11");
  t.is(decodeCx4Word(0x8503, 0).source, "ADD A<<1,#$03");
  t.is(decodeCx4Word(0x0400, 0).source, "dw $0400 ; reserved Cx4 word");
  t.is(decodeCx4Word(0xffff, 0).source, "dw $FFFF ; HALT");
  const call = decodeCx4Word(0x3aab, 0x100, 0x123);
  t.is(call.source, "JSR VS,FAR,$AB");
  t.is(call.instruction.references[0].address, 0x123ab);
  t.is(decodeCx4Word(0x0810, 0x1242).instruction.references[0].address, 0x1210);
  t.is(decodeCx4Word(0x0810, 0x12ff).instruction.references[0].address, undefined);
});

test("Cx4 cache hits retain both overlays, and incomplete or unbacked fills stay runtime-only", (t) => {
  const sample: RuntimeInstructionRecord = {
    kind: "runtime-instruction",
    id: "sample",
    architecture: "snes.cx4",
    addressSpace: "snes.cx4.program",
    address: 0,
    bytes: [0x11, 0x64],
    count: 1,
    evidence: ["first"],
    state: {
      cachePage: 0,
      p: 0,
      flags: 0,
      fillBase: 0x8000,
      origin0: 0,
      origin1: 1,
      generation0: 1,
      generation1: 1,
    },
  };
  const state = sample.state;
  const records = analyzeCx4RuntimeCode(
    new RomImage(Uint8Array.of(0x11, 0x64, 0x22, 0x64), { headerSize: 0 }),
    [
      sample,
      {
        ...sample,
        bytes: [0x22, 0x64],
        state: {
          ...state,
          fillBase: 0x8002,
          origin0: 2,
          origin1: 3,
          generation0: 2,
          generation1: 2,
        },
      },
      { ...sample, state: { ...state, generation1: 2 } },
      { ...sample, state: { ...state, origin1: 3 } },
      {
        ...sample,
        state: {
          ...state,
          origin0: 0xffffffff,
          origin1: 0xffffffff,
          generation0: 0,
          generation1: 0,
        },
      },
      { ...sample, bytes: [0x55, 0x64] },
      { ...sample, evidence: ["second"] },
      sample,
    ],
  );
  t.deepEqual(
    records.map((record) => record.fileOffset),
    [0, 2, undefined, undefined, undefined, undefined, 0],
  );
  t.is(new Set(records.map((r) => r.id)).size, 7);
});

test("Cx4 linkable source preserves word fields and rejects an overflowing immediate", async (t) => {
  const environment = await createSnesAssemblerEnvironment();
  const link = (body: string) => {
    const assembler = new ModuleAssembler({
      environment,
      target: "snes.sfc",
      architecture: "snes.cx4",
      module: { id: "cache" },
    });
    try {
      assembler.assembleSource('section "Code"\n' + body + "\n", "cache.asm");
      return linkObjects({
        objects: [encodeObject(assembler.getAssemblyModule())],
        target: createSnesLinkTarget(),
        recipe: {
          target: "snes.sfc",
          targetOptions: { mapper: "lorom" },
          regions: [
            { name: "ROM", start: 0x8000, size: 8, outputOffset: 0, addressSpace: "snes.cpu" },
          ],
          placements: [{ section: "Code", load: "ROM", run: "ROM" }],
        },
      }).output;
    } finally {
      assembler.dispose();
    }
  };
  t.deepEqual(
    [...link("LD A,#$11\nADD A,#$03\nST R0,A\nHALT")],
    [0x11, 0x64, 3, 0x84, 0x60, 0xe0, 0, 0xfc],
  );
  t.throws(() => link("LD A,#$100"));
  t.throws(() => link("ST R16,A"));
});
