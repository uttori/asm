import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { performance } from "node:perf_hooks";

import { compressSomLz, decompressSomLz } from "@uttori/asm-assets/secret-of-mana/lz";
import { decodePlanarTiles, encodePlanarTiles } from "@uttori/asm-assets/snes";
import { captureCrc32c, compressCaptureChunk, decodeCaptureChunk } from "@uttori/asm-capture";
import {
  DapMessageParser,
  DebugSidecarMessageParser,
  encodeDapMessage,
  encodeDebugSidecarMessage,
} from "@uttori/asm-debug-adapter";

import { benchmarkStatistics, type BenchmarkStatistics } from "./benchmark-report.js";

/**
 * Pure-compute micro-benchmarks for codec, capture and framing hot paths. Every operation returns
 * a SHA-256 of its observable output so an optimized implementation can be compared for identity.
 */
type Operation = {
  id: string;
  run: () => Uint8Array | string;
};

const sha256 = (value: Uint8Array | string): string =>
  createHash("sha256").update(value).digest("hex");

/** Deterministic, mildly compressible bytes resembling planar graphics. */
const patternBytes = (length: number, seed = 1): Uint8Array => {
  const bytes = new Uint8Array(length);
  let state = seed;
  for (let index = 0; index < length; index++) {
    state = (state * 1103515245 + 12345) >>> 0;
    bytes[index] = index % 32 < 12 ? (index >>> 5) & 0xff : (state >>> 24) & 0x0f;
  }
  return bytes;
};

const session = "0123456789abcdef0123456789abcdef";

/** Builds one valid 65816 instruction chunk with `count` single-byte NOP records. */
const instructionChunk = (count: number): Buffer => {
  const recordBytes = 68;
  const b = Buffer.alloc(64 + recordBytes * count);
  b.write("ACT2");
  b.writeUInt16LE(2, 4);
  Buffer.from(session, "hex").copy(b, 8);
  b.writeBigUInt64LE(1n, 24);
  b.writeBigUInt64LE(1n, 32);
  b.writeUInt32LE(count, 40);
  b.writeUInt32LE(64, 44);
  b.writeUInt32LE(recordBytes * count, 48);
  b.writeUInt32LE(recordBytes * count, 52);
  for (let index = 0; index < count; index++) {
    const offset = 64 + index * recordBytes;
    const event = BigInt(index + 1);
    const pc = 0x0100 + (index & 0x7fff);
    b.writeUInt16LE(1, offset);
    b.writeUInt16LE(1, offset + 2);
    b.writeUInt32LE(recordBytes, offset + 4);
    b.writeBigUInt64LE(event, offset + 8);
    b.writeBigUInt64LE(event * 6n, offset + 24);
    b.writeBigUInt64LE(event, offset + 32);
    b.writeBigUInt64LE(BigInt(0x7e0000 | pc), offset + 40);
    b[offset + 48] = 1;
    b.writeUInt16LE(16, offset + 49);
    b[offset + 51] = 0xea;
    b[offset + 63] = 0x7e;
    b.writeUInt16LE(pc, offset + 64);
    b[offset + 66] = 0x30;
    b[offset + 67] = 1;
  }
  b.writeUInt32LE(captureCrc32c(b, true), 56);
  return b;
};

/** Splits frames into fixed-size transport chunks so parsers see many partial reads. */
const chunked = (frames: readonly Uint8Array[], size: number): Uint8Array[] => {
  const stream = Buffer.concat(frames);
  const parts: Uint8Array[] = [];
  for (let offset = 0; offset < stream.length; offset += size) {
    parts.push(stream.subarray(offset, offset + size));
  }
  return parts;
};

const lzInput = patternBytes(0x4000);
const lzStream = compressSomLz(lzInput, { mode: 0 });
const vram = patternBytes(0x10000, 7);
const rawChunk = instructionChunk(3854);
const compressedChunk = compressCaptureChunk(rawChunk);

const sidecarFrames = Array.from({ length: 512 }, (_, index) =>
  encodeDebugSidecarMessage({
    protocol: "uttori-asm-debug-sidecar",
    version: 1,
    session: "s".repeat(32),
    sequence: index + 1,
    type: "event",
    event: "output",
    body: { category: "console", output: "x".repeat(64 + (index % 512)) },
  }),
);
const sidecarStream = chunked(sidecarFrames, 256);
const dapFrames = Array.from({ length: 512 }, (_, index) =>
  encodeDapMessage({
    seq: index + 1,
    type: "request",
    command: "evaluate",
    arguments: { expression: "y".repeat(64 + (index % 512)) },
  }),
);
const dapStream = chunked(dapFrames, 256);
/** Near-limit frames split into socket-sized reads expose reassembly cost per partial chunk. */
const largeSidecarStream = chunked(
  [
    encodeDebugSidecarMessage({
      protocol: "uttori-asm-debug-sidecar",
      version: 1,
      session: "s".repeat(32),
      sequence: 1,
      type: "event",
      event: "output",
      body: { category: "console", output: "z".repeat(1_000_000) },
    }),
  ],
  4096,
);
const largeDapStream = chunked(
  [
    encodeDapMessage({
      seq: 1,
      type: "request",
      command: "evaluate",
      arguments: { expression: "w".repeat(1_000_000) },
    }),
  ],
  4096,
);

const operations: Operation[] = [
  {
    id: "som-lz/compress-16k-auto",
    run: () => compressSomLz(lzInput),
  },
  {
    id: "som-lz/decompress-16k",
    run: () => decompressSomLz(lzStream).data,
  },
  {
    id: "snes/planar-4bpp-decode-64k",
    run: () => sha256(JSON.stringify(decodePlanarTiles(vram, 4).length)),
  },
  {
    id: "snes/planar-4bpp-roundtrip-64k",
    run: () => encodePlanarTiles(decodePlanarTiles(vram, 4), 4),
  },
  {
    id: "capture/decode-raw-3854",
    run: () => sha256(String(decodeCaptureChunk(rawChunk, session).instructions.length)),
  },
  {
    id: "capture/decode-zstd-3854",
    run: () => sha256(String(decodeCaptureChunk(compressedChunk, session).instructions.length)),
  },
  {
    id: "framing/sidecar-512x256B",
    run: () => {
      const parser = new DebugSidecarMessageParser();
      let count = 0;
      for (const part of sidecarStream) {
        count += parser.push(part).length;
      }
      assert.equal(count, sidecarFrames.length);
      return String(count);
    },
  },
  {
    id: "framing/dap-512x256B",
    run: () => {
      const parser = new DapMessageParser();
      let count = 0;
      for (const part of dapStream) {
        count += parser.push(part).length;
      }
      assert.equal(count, dapFrames.length);
      return String(count);
    },
  },
  {
    id: "framing/sidecar-1MiB-x4KiB",
    run: () => {
      const parser = new DebugSidecarMessageParser();
      let count = 0;
      for (const part of largeSidecarStream) {
        count += parser.push(part).length;
      }
      assert.equal(count, 1);
      return String(count);
    },
  },
  {
    id: "framing/dap-1MiB-x4KiB",
    run: () => {
      const parser = new DapMessageParser();
      let count = 0;
      for (const part of largeDapStream) {
        count += parser.push(part).length;
      }
      assert.equal(count, 1);
      return String(count);
    },
  },
];

type Result = {
  id: string;
  outputSha256: string;
  wallMs: BenchmarkStatistics;
  heapDeltaBytes: number;
};

const args = process.argv.slice(2);
const repetitions =
  Number(args[args.indexOf("--reps") + 1] || 0) || (args.includes("--fast") ? 3 : 10);
const filter = args.includes("--operation") ? args[args.indexOf("--operation") + 1] : undefined;
const jsonPath = args.includes("--json") ? args[args.indexOf("--json") + 1] : undefined;

const results: Result[] = [];
for (const operation of operations) {
  if (filter && !operation.id.includes(filter)) {
    continue;
  }
  const outputSha256 = sha256(operation.run());
  const samples: number[] = [];
  const heapBefore = process.memoryUsage().heapUsed;
  for (let repetition = 0; repetition < repetitions; repetition++) {
    const started = performance.now();
    const output = operation.run();
    samples.push(performance.now() - started);
    assert.equal(sha256(output), outputSha256, `${operation.id} output is not deterministic`);
  }
  const result: Result = {
    id: operation.id,
    outputSha256,
    wallMs: benchmarkStatistics(samples),
    heapDeltaBytes: process.memoryUsage().heapUsed - heapBefore,
  };
  results.push(result);
  console.log(
    `${operation.id.padEnd(34)} median ${result.wallMs.median.toFixed(2).padStart(9)} ms  p95 ${result.wallMs.p95.toFixed(2).padStart(9)} ms  ${outputSha256.slice(0, 12)}`,
  );
}

if (jsonPath) {
  fs.writeFileSync(
    jsonPath,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        environment: {
          node: process.version,
          platform: process.platform,
          arch: process.arch,
          cpuModel: os.cpus()[0]?.model ?? "unknown",
        },
        repetitions,
        results,
      },
      null,
      2,
    )}\n`,
  );
}
