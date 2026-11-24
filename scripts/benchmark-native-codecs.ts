import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

import { encodeBrrPcm } from "@uttori/asm-assets/audio";
import { compressSomLz } from "@uttori/asm-assets/secret-of-mana/lz";
import { decodePlanarTiles } from "@uttori/asm-assets/snes";

import { loadNativeCodecs, selectNativeBackend } from "../packages/assets/src/native/index.js";
import { benchmarkStatistics } from "./benchmark-report.js";

/**
 * Compares the WASM codecs with the TypeScript reference on identical inputs. Outputs are
 * asserted equal before timing, so a faster codec that changes bytes fails instead of reporting.
 */
selectNativeBackend("js");
const reps = Number(process.argv[process.argv.indexOf("--reps") + 1] || 0) || 10;

const bytes = new Uint8Array(0x10000);
let state = 1;
for (let index = 0; index < bytes.length; index++) {
  state = (Math.imul(state, 1103515245) + 12345) >>> 0;
  bytes[index] = index % 32 < 12 ? (index >>> 5) & 0xff : (state >>> 24) & 0x0f;
}
const lzInput = bytes.subarray(0, 0x4000);
const pcm = new Int16Array(16 * 512);
for (let index = 0; index < pcm.length; index++) {
  pcm[index] = Math.round(Math.sin(index / 7) * 14000 + Math.sin(index / 1.3) * 6000);
}

const time = (run: () => unknown): number => {
  run();
  const samples: number[] = [];
  for (let repetition = 0; repetition < reps; repetition++) {
    const started = performance.now();
    run();
    samples.push(performance.now() - started);
  }
  return benchmarkStatistics(samples).median;
};

const cases = [
  {
    id: "som-lz/compress-16k-auto",
    js: () => compressSomLz(lzInput),
    native: (codecs: NonNullable<ReturnType<typeof loadNativeCodecs>>) =>
      codecs.somLzCompress(lzInput, -1, 0),
  },
  {
    id: "snes/planar-4bpp-decode-64k",
    js: () => Uint8Array.from(decodePlanarTiles(bytes, 4).flat(2)),
    native: (codecs: NonNullable<ReturnType<typeof loadNativeCodecs>>) =>
      codecs.planarDecode(bytes, 4),
  },
  {
    id: "brr/encode-8192-samples",
    js: () => encodeBrrPcm(pcm, false),
    native: (codecs: NonNullable<ReturnType<typeof loadNativeCodecs>>) =>
      codecs.brrEncode(pcm, false),
  },
];

const codecs = loadNativeCodecs();
assert.ok(codecs, "The embedded WASM codecs failed to load.");
for (const entry of cases) {
  assert.deepEqual(entry.native(codecs), entry.js(), `wasm ${entry.id} differs`);
  const js = time(entry.js).toFixed(2).padStart(8);
  const wasm = time(() => entry.native(codecs))
    .toFixed(2)
    .padStart(8);
  console.log(`${entry.id.padEnd(30)} js ${js} ms  wasm ${wasm} ms`);
}
