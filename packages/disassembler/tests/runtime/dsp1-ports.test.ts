import { readFileSync } from "node:fs";
import path from "node:path";

import test from "ava";

import { verifyDsp1PortDescriptor } from "#capture";

import { createRuntimeCaptureSource } from "../../src/runtime/capture-instruction-source.js";
import { Dsp1Multiply } from "../../src/runtime/dsp1-ports.js";
import { createRuntimeTraceChunkValidator } from "../../src/runtime/runtime-trace.js";

test("DSP-1 only completes a multiply across ordered, ready low/high data transfers", (t) => {
  const command = new Dsp1Multiply();
  const inputs = () => {
    command.observe(0x8105, 0, 0x84, 6);
    command.observe(0x8137, 0x80, 0x80, 5);
    for (const [value, sr] of [
      [0, 0x80],
      [0x40, 0x90],
      [0, 0x80],
      [0xc0, 0x90],
    ]) {
      command.observe(0x810e, value, sr, 6);
    }
  };
  inputs();
  t.is(command.observe(0x812a, 0, 0x80, 4), undefined);
  // An unusual returned word must be retained exactly as the device supplied it.
  t.is(command.observe(0x8130, 0xaa, 0x90, 4), "008105004000c000aa");
  for (const [sr, flags] of [
    [0x90, 4],
    [0, 4],
    [0x80, 0],
    [0x80, 6],
  ]) {
    inputs();
    command.observe(0, 0, sr, flags);
    command.observe(0x812a, 0, 0x80, 4);
    t.is(command.observe(0x8130, 0xe0, 0x90, 4), undefined);
  }
});

test("DSP-1 board, scope and terminal bind an empty or populated stream", (t) => {
  const firmware = "91e87d11e1c30d172556bed2211cce2efa94ba595f58c5d264809ef4d363a97b";
  const scope = "snes.65816.instructions";
  t.notThrows(() => verifyDsp1PortDescriptor(firmware, scope, 0, "0"));
  t.notThrows(() => verifyDsp1PortDescriptor(firmware, scope, 275, "11"));
  t.throws(() => verifyDsp1PortDescriptor(firmware, scope, 274, "11"));
  t.throws(() => verifyDsp1PortDescriptor(undefined, scope, 275, "11"));
  t.throws(() => verifyDsp1PortDescriptor(firmware, "nes.2a03.instructions", 275, "11"));
});

const live = process.env.UTTORI_ARES_DSP1_ORACLE_CAPTURE;
(live ? test : test.skip)(
  "DSP-1 fixture records the mapped caller, argument and result bytes",
  async (t) => {
    const file = live!;
    const expected = [
      [0x8105, 0],
      [0x810e, 0],
      [0x8114, 0x40],
      [0x811d, 0],
      [0x8123, 0xc0],
      [0x812a, 0],
      [0x8130, 0xe0],
    ];
    const observed: number[][] = [];
    const commands = [];
    const source = await createRuntimeCaptureSource(file);
    const validate = createRuntimeTraceChunkValidator();
    await source.read((raw) => {
      const chunk = validate(raw);
      for (const [i, detail] of (chunk.details ?? []).entries()) {
        for (const access of detail.memoryAccesses ?? []) {
          if (access.address === 0x308000) {
            observed.push([chunk.addresses[i], access.value!]);
          }
        }
        if (detail.state.dsp1Multiply) {
          commands.push(detail.state.dsp1Multiply);
        }
      }
    });
    t.deepEqual(observed, expected);
    t.deepEqual(commands, ["008105004000c000e0"]);
    t.is(readFileSync(path.join(file + ".context", "wram-end.bin")).readUInt16LE(0x10), 0xe000);
  },
);
