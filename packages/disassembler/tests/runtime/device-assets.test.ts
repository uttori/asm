import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import test, { type ExecutionContext } from "ava";

import { recoverCaptureFile, verifyDeviceAssetDescriptor } from "#capture";

import { readDeviceAssets } from "../../src/runtime/device-assets.js";

type Row = [kind: number, a: number, b: number, c: number, d: number];
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** Give every synthetic row a real clock boundary, manifest hash and headerless ROM identity. */
function fixture(t: ExecutionContext, rows: Row[]) {
  const directory = mkdtempSync(path.join(os.tmpdir(), "device-assets-"));
  t.teardown(() => rmSync(directory, { recursive: true, force: true }));
  const rom = Buffer.alloc(32768);
  rom.set([2, 0, 1, 32, 0xab, 0xcd], 8);
  const file = path.join(directory, "rom.sfc");
  writeFileSync(file, rom);
  const stream = Buffer.alloc(rows.length * 33);
  rows.forEach(([kind, ...args], index) => {
    const offset = index * 33;
    stream.writeBigUInt64LE(BigInt(index + 1), offset);
    stream[offset + 16] = kind;
    args.forEach((value, i) => stream.writeUInt32LE(value, offset + 17 + i * 4));
  });
  writeFileSync(path.join(directory, "device-assets.bin"), stream);
  const manifest = {
    scope: "snes.65816.instructions",
    romContentSha256: digest(rom),
    files: { "device-assets.bin": { bytes: stream.length, sha256: digest(stream) } },
    boundaries: {
      start: { masterClock: "0", instructionOrdinal: "0" },
      end: { masterClock: String(rows.length), instructionOrdinal: "0" },
      deviceAssetRows: String(rows.length),
    },
  };
  return { manifest, read: () => readDeviceAssets(directory, manifest, file, stream.length) };
}

test("physical decoder reads, selected table entry and host transfers survive import", async (t) => {
  const { report, assetFiles } = await fixture(t, [
    [6, 1, 0xffffff, 1, 0xffffffff], // window opened in an existing transfer
    [1, 0xffffff, 3, 1, 0x05040100],
    [5, 1, 12, 0xab, 0xffffff],
    [6, 1, 0xffffff, 7, 0xffffffff],
    [7, 1, 0x2119, 7, 3],
    [2, 0, 2, 0, 0],
    [3, 2, 8, 2, 8],
    [3, 2, 9, 0, 9],
    [3, 2, 10, 1, 10],
    [3, 2, 11, 32, 11],
    [4, 0x120, 2, 7, 3],
    [5, 2, 12, 0xab, 0x120],
    [5, 2, 13, 0xcd, 0x121],
    [5, 2, 0xffffffff, 0, 0x400000],
    [6, 2, 0x500000, 42, 0x80abcd],
  ]).read();
  t.is(report.unretainedOutputBytes, 1);
  const [sdd1, spc] = report.transfers;
  t.deepEqual(sdd1.mapper, [0, 1, 4, 5]);
  t.deepEqual(sdd1.destinations, { "3:$2119": 1 });
  t.deepEqual(spc.table, { base: 0, index: 2, offsets: [8, 9, 10, 11], bytes: [2, 0, 1, 32] });
  const range = spc.inputRanges[0];
  t.deepEqual([range.start, range.end], [12, 14]);
  t.is(assetFiles.get(range.file!)?.toString("hex"), "abcd");
  t.is(spc.outputSha256, digest(Buffer.from([42])));
  t.is(spc.unmappedReads, 1);
  t.is(spc.firstRead?.caller, 0x80abcd);
});

const key = (voice: number, start: number): Row => [8, voice, 0xffbc, 47, start];
const pairs = (voice: number, start: number, header: number, byte: number): Row[] =>
  [1, 3, 5, 7].map((offset) => [10, voice, start, offset, header * 65536 + byte * 257]);

test("BRR exports distinguish overwrites, interleaved voices, wraparound and partial reads", async (t) => {
  const first = pairs(0, 0xfffc, 0, 1);
  const unstable = pairs(3, 9, 1, 7);
  unstable[1][4] += 65536;
  const { report, assetFiles } = await fixture(t, [
    ...pairs(7, 0, 1, 2),
    key(0, 0xfffc),
    first[0],
    key(1, 5),
    ...pairs(1, 5, 1, 9),
    ...first.slice(1),
    ...pairs(0, 5, 3, 2),
    [9, 0, 0xffbe, 47, 5],
    key(0, 0xfffc),
    ...pairs(0, 0xfffc, 1, 7),
    key(2, 9),
    ...pairs(2, 9, 1, 1).slice(0, 3),
    key(3, 9),
    ...unstable,
    ...pairs(3, 9, 1, 1),
    key(4, 9),
    ...pairs(4, 18, 1, 1),
  ]).read();
  const [wrapped, interleaved, overwritten, partial, changed, gap] = report.playbacks;
  t.is(wrapped.asset?.bytes, 18);
  t.is(wrapped.endPointers[0].address, 5);
  t.is(assetFiles.get(interleaved.asset!.file)?.toString("hex"), "010909090909090909");
  t.not(wrapped.asset?.sha256, overwritten.asset?.sha256);
  t.deepEqual([partial.asset, changed.asset, gap.asset], [undefined, undefined, undefined]);
  t.is(changed.unstableBlocks, 1);
});

test("device streams reject inconsistent provenance, lengths, clocks, DMA pairing and digests", async (t) => {
  t.notThrows(() => verifyDeviceAssetDescriptor("snes.65816.instructions", undefined, undefined));
  t.throws(() => verifyDeviceAssetDescriptor("snes.65816.instructions", 1, "1"));
  t.throws(() => verifyDeviceAssetDescriptor("snes.spc700.instructions", 0, "0"));
  await t.throwsAsync(fixture(t, [[5, 1, 12, 7, 0]]).read());
  await t.throwsAsync(fixture(t, [[7, 1, 0x2118, 2, 0]]).read());
  const bad = fixture(t, [[1, 0, 0, 1, 0]]);
  bad.manifest.files["device-assets.bin"].sha256 = "0".repeat(64);
  await t.throwsAsync(bad.read(), { message: /hash mismatch/ });
  bad.manifest.boundaries.end.masterClock = "0";
  await t.throwsAsync(bad.read(), { message: /Invalid SNES device asset row/ });
});

// Private retail recordings are optional. The published checksums pin the observed operation.
for (const game of [
  {
    name: "Star Ocean",
    env: "UTTORI_ARES_SDD1_CAPTURE",
    rom: "Star Ocean (Japan).sfc",
    start: 0x5fd0ab,
    end: 0x5fd329,
    count: 2084,
    bus: 0xffd0ab,
    sha256: "bc6829df481cf40f48a6f1490acbfafd28714b17ad90ec5cee26da0889bfb25c",
  },
  {
    name: "Tengai Makyou Zero",
    env: "UTTORI_ARES_SPC7110_CAPTURE",
    rom: "Tengai Makyou Zero (Japan).sfc",
    start: 0x100318,
    end: 0x106c3a,
    count: 65536,
    bus: 0x804800,
    sha256: "32d481d9e248dc219eb862ba26842b674a340b2f5a5c0913fc68ae503d18082a",
  },
]) {
  const capture = process.env[game.env];
  (capture ? test : test.skip)(
    game.name + " decompressor matches the independent bus recording",
    async (t) => {
      const directory = capture + ".context";
      const manifest = JSON.parse(readFileSync(path.join(directory, "manifest.json"), "utf8"));
      const { report, assetFiles } = await readDeviceAssets(
        directory,
        manifest,
        game.rom,
        32 * 1024 * 1024,
      );
      const transfer = report.transfers[0];
      t.is(transfer.outputSha256, game.sha256);
      t.is(transfer.outputBytes, game.count);
      t.deepEqual(
        transfer.inputRanges.map((r) => [r.start, r.end]),
        [[game.start, game.end]],
      );
      t.deepEqual(
        assetFiles.get(transfer.inputRanges[0].file!),
        readFileSync(game.rom).subarray(game.start, game.end),
      );
      const reads = createHash("sha256"),
        writes = createHash("sha256");
      const vram = new Set<number>();
      let count = 0;
      const recovered = await recoverCaptureFile(path.join(directory, "graphics.act2"), (chunk) => {
        if (!("events" in chunk) || chunk.scope !== "snes.cpu-bus-ppu") {
          return;
        }
        for (const event of chunk.events) {
          if (!("direction" in event) || BigInt(event.cycle) < BigInt(transfer.firstRead!.clock)) {
            continue;
          }
          if (event.direction === "read" && event.address === game.bus && count < game.count) {
            if (transfer.chip === "spc7110") {
              t.is(event.pc, 0x8fe99f);
            } else {
              t.is(event.channel, 0);
            }
            reads.update(Buffer.from([event.value]));
            count++;
          } else if (
            transfer.chip === "sdd1" &&
            event.direction === "write" &&
            event.channel === 0 &&
            (event.address === 0x2118 || event.address === 0x2119) &&
            vram.size < game.count
          ) {
            writes.update(Buffer.from([event.value]));
            for (const effect of event.ppu?.bytes ?? []) {
              vram.add(effect.address);
            }
          }
        }
      });
      t.true(recovered.complete);
      t.is(count, game.count);
      t.is(reads.digest("hex"), game.sha256);
      if (transfer.chip === "sdd1") {
        t.is(vram.size, game.count);
        t.is(writes.digest("hex"), game.sha256);
      }
    },
  );
}

const audio = process.env.UTTORI_ARES_BRR_CAPTURE;
(audio ? test : test.skip)(
  "Star Ocean BRR asset and both directory pointers match the captured ARAM image",
  async (t) => {
    const directory = audio + ".context";
    const manifest = JSON.parse(readFileSync(path.join(directory, "manifest.json"), "utf8"));
    const { report, assetFiles } = await readDeviceAssets(
      directory,
      manifest,
      "Star Ocean (Japan).sfc",
      32 * 1024 * 1024,
    );
    const playback = report.playbacks[0];
    t.deepEqual(
      [playback.voice, playback.sourceNumber, playback.directoryEntry, playback.startAddress],
      [4, 47, 0xffbc, 0x9e45],
    );
    const sample = assetFiles.get(playback.asset!.file)!;
    t.is(sample.length, 135 * 9);
    t.is(digest(sample), "e0f0c4fbc894c66f1ee36cb8928608d6abc5019b2025c59efc2b38f553657b44");
    // This pinned start state serializes the complete 64 KiB ARAM array in address order.
    const state = readFileSync(path.join(directory, "start.bst"));
    const aram = state.subarray(248397 - 0x9e45, 248397 - 0x9e45 + 65536);
    t.deepEqual(aram.subarray(0x9e45, 0x9e45 + sample.length), sample);
    t.is(aram.readUInt16LE(0xffbc), playback.startAddress);
    t.is(aram.readUInt16LE(0xffbe), playback.endPointers[0].address);
  },
);
