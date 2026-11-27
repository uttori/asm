import { decodeBrrPcm, encodeBrrPcm } from "@uttori/asm-assets/audio";
import { compressSomLz, decompressSomLz } from "@uttori/asm-assets/secret-of-mana/lz";
import { decodePlanarTiles, encodePlanarTiles, type PlanarDepth } from "@uttori/asm-assets/snes";

import { test } from "../../../tests/ava-helper.js";
import { loadNativeCodecs, nativeCodecs, selectNativeBackend } from "../src/native/index.js";

// Public functions run their TypeScript implementations here; the WASM codecs are compared to them.
selectNativeBackend("js");

/** Deterministic mixed runs and noise, so encoders exercise literals, copies and ties. */
const corpus = (length: number, seed: number, alphabet = 256): Uint8Array => {
  const bytes = new Uint8Array(length);
  let state = seed >>> 0;
  for (let index = 0; index < length; index++) {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    const repeat = (index >>> 6) % 3 === 0;
    bytes[index] = repeat ? bytes[Math.max(0, index - 1 - (state % 9))] : (state >>> 24) % alphabet;
  }
  return bytes;
};

const codecs = loadNativeCodecs();

test("the embedded WASM codecs always load", (t) => {
  t.truthy(codecs);
});

test("forcing js disables native codecs", (t) => {
  t.is(nativeCodecs(), undefined);
});

if (codecs) {
  test("SoM LZ streams equal the TypeScript encoder for every mode", (t) => {
    const inputs = [
      new Uint8Array(0),
      Uint8Array.of(7),
      new Uint8Array(300).fill(0xaa),
      corpus(4096, 1, 16),
      corpus(9000, 2),
      corpus(0x4000, 3, 4),
    ];
    for (const input of inputs) {
      for (const mode of [0, 1, 2, 3, 4, 5]) {
        t.deepEqual(
          codecs.somLzCompress(input, mode, 0x5a),
          compressSomLz(input, { mode, unusedHeaderByte: 0x5a }),
        );
      }
      const auto = codecs.somLzCompress(input, -1, 0);
      t.deepEqual(auto, compressSomLz(input));
      t.deepEqual(decompressSomLz(auto).data, input);
    }
  });

  test("planar tiles equal the TypeScript codec at every depth", (t) => {
    for (const depth of [1, 2, 3, 4, 8] as PlanarDepth[]) {
      const bytes = corpus(depth * 8 * 37, depth);
      const tiles = decodePlanarTiles(bytes, depth);
      t.deepEqual([...codecs.planarDecode(bytes, depth)], tiles.flat(2));
      t.deepEqual(
        codecs.planarEncode(Uint8Array.from(tiles.flat(2)), depth),
        encodePlanarTiles(tiles, depth),
      );
    }
    t.throws(() => codecs.planarEncode(new Uint8Array(64).fill(4), 2));
    t.throws(() => codecs.planarDecode(new Uint8Array(15), 2));
  });

  test("BRR PCM equals the TypeScript codec", (t) => {
    const samples = new Int16Array(16 * 24);
    for (let index = 0; index < samples.length; index++) {
      samples[index] = Math.round(Math.sin(index / 5) * 12000 + Math.cos(index / 1.7) * 9000);
    }
    samples[40] = 32767;
    samples[41] = -32768;
    for (const looped of [false, true]) {
      const encoded = codecs.brrEncode(samples, looped);
      t.deepEqual(encoded, encodeBrrPcm(samples, looped));
      t.deepEqual(codecs.brrDecode(encoded, -1, 0), decodeBrrPcm(encoded));
      if (looped) {
        t.deepEqual(codecs.brrDecode(encoded, 3, 2), decodeBrrPcm(encoded, 9 * 3, 2));
      }
    }
    const headers = corpus(9 * 16, 9);
    for (let block = 0; block < 16; block++) {
      headers[block * 9] = (headers[block * 9] & 0xfc) | Number(block === 15);
    }
    t.deepEqual(codecs.brrDecode(headers, -1, 0), decodeBrrPcm(headers));
  });
}
