import { readFileSync } from "node:fs";

import test from "ava";

import { ST018_STOCK_FIRMWARE, verifySt018PortDescriptor } from "#capture";

import { createRuntimeCaptureSource } from "../../src/runtime/capture-instruction-source.js";
import { createRuntimeTraceChunkValidator } from "../../src/runtime/runtime-trace.js";
import { St018Checksum, validateSt018Row } from "../../src/runtime/st018-ports.js";

type Row = Parameters<St018Checksum["observe"]>;
const command: Row = [0x810a, 0x3802, 0xf6, 0x80, 6];
const dispatch: Row = [0x1c0, 0x40000010, 0xf6, 0x88, 8];
const response = (values: number[]): Row[] =>
  values.flatMap(
    (value) =>
      [
        [0x788, 0x40000000, value, 0x80, 10],
        [0x8116, 0x3800, value, 0x81, 4],
      ] as Row[],
  );

test("ST018 joins four ready bytes only after a witnessed firmware dispatch", (t) => {
  const read = (rows: Row[]) => {
    const decode = new St018Checksum();
    return rows.map((row) => decode.observe(...row)).filter(Boolean);
  };
  const bytes = response([0, 1, 2, 3]);
  const empty: Row = [0x8105, 0x3800, 0, 0x80, 4];
  t.deepEqual(read([command, empty, dispatch, ...bytes]), ["00810a00010203"]);
  for (const rows of [
    [command, ...bytes],
    [dispatch, ...bytes],
    [command, dispatch, ...bytes.slice(0, -1)],
    [command, dispatch, bytes[0], bytes[0], ...bytes.slice(1)],
    [command, dispatch, bytes[0], [0, 0x3800, 0, 0x81, 0] as Row, ...bytes.slice(1)],
    [command, dispatch, [0x8000, 0x3804, 1, 0x80, 6] as Row, ...bytes],
    [command, [0x124, 0x40000010, 0xf6, 0x88, 8] as Row, ...bytes],
    [command, dispatch, bytes[0], [0x8116, 0x3800, 1, 0x81, 4] as Row, ...bytes.slice(2)],
  ]) {
    t.deepEqual(read(rows), []);
  }
});

test("ST018 evidence binds the device identity, row count, actor, port and pre-access state", (t) => {
  const scope = "snes.65816.instructions";
  t.notThrows(() => verifySt018PortDescriptor(ST018_STOCK_FIRMWARE, scope, 81, "3"));
  t.notThrows(() => verifySt018PortDescriptor("a".repeat(64), scope, 0, "0"));
  t.throws(() => verifySt018PortDescriptor(ST018_STOCK_FIRMWARE, scope, 81, "4"));
  t.throws(() => verifySt018PortDescriptor(undefined, scope, 0, "0"));
  t.throws(() => verifySt018PortDescriptor("stock", scope, 0, "0"));
  t.throws(() => verifySt018PortDescriptor(ST018_STOCK_FIRMWARE, "snes.cpu-bus-ppu", 0, "0"));
  for (const row of [
    command,
    dispatch,
    ...response([0]),
    [0x808000, 0xbf38fd, 0x80, 0x80, 4] as Row,
  ]) {
    t.true(validateSt018Row(...row));
  }
  for (const row of [
    [0x8105, 0x3800, 7, 0x80, 4],
    [0, 0x403800, 0, 0, 0],
    [0x8116, 0x3800, 7, 0x81, 0],
    [0x8116, 0x3804, 0, 0x80, 4],
    [0x1c0, 0x40000010, 0xf6, 0x80, 8],
    [0x788, 0x40000000, 0, 0x80, 14],
  ] as Row[]) {
    t.false(validateSt018Row(...row));
  }
});

const live = process.env.UTTORI_ARES_ST018_ORACLE_CAPTURE;
(live ? test : test.skip)(
  "stock ST018 firmware returns the independent data-ROM checksum to the 65816 fixture",
  async (t) => {
    const source = await createRuntimeCaptureSource(live!);
    const validate = createRuntimeTraceChunkValidator();
    const transfers: number[][] = [];
    const commands: unknown[] = [];
    await source.read((raw) => {
      const chunk = validate(raw);
      for (const [i, detail] of (chunk.details ?? []).entries()) {
        for (const access of detail.memoryAccesses ?? []) {
          if (access.address !== 0x3804) {
            transfers.push([chunk.addresses[i], access.address, access.value!]);
          }
        }
        if (detail.state.st018Checksum) {
          commands.push(detail.state.st018Checksum);
        }
      }
    });
    const data = readFileSync(
      "fixtures/external/ares/mia/Firmware/Super Famicom/st018.rom",
    ).subarray(0x20000);
    let sum = 0;
    for (let i = 0; i < data.length; i += 4) {
      sum = (sum + data.readUInt32LE(i)) >>> 0;
    }
    const result = Buffer.alloc(4);
    result.writeUInt32LE(sum);
    t.deepEqual(transfers, [
      [0x8105, 0x3800, 0],
      [0x810a, 0x3802, 0xf6],
      ...[...result].map((byte) => [0x8116, 0x3800, byte]),
    ]);
    t.deepEqual(commands, ["00810a" + result.toString("hex")]);
    t.deepEqual(readFileSync(live + ".context/wram-end.bin").subarray(0x10, 0x14), result);
  },
);
