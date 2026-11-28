import { createIndexedPng, rewriteIndexedPng } from "@uttori/asm-assets/image";

import { test } from "../../../tests/ava-helper.js";
import { convertSomPacked3bpp } from "../src/assembly.js";

test("packed SoM tiles keep duplicate palette slots and interleave three planes per row", (t) => {
  const width = 16;
  const height = 16;
  const indexes = new Uint8Array(width * height);
  // All palette slots have the same display color. Their native bit patterns still differ.
  const palette = Array.from({ length: 9 }, () => [0, 0, 0, 0] as const);
  indexes[0] = 6;
  indexes[1] = 7;
  indexes[width + 8] = 1;
  indexes[8 * width + 7] = 4;
  const png = createIndexedPng({ width, height, indexes, palette });
  const source = { bytes: png, mediaType: "image/png" };
  const expected = new Uint8Array(4 * 24);
  expected.set([0x40, 0xc0, 0xc0]);
  expected[27] = 0x80;
  expected[50] = 1;
  t.deepEqual(convertSomPacked3bpp(source, 4).bytes, expected);

  t.throws(() => convertSomPacked3bpp(source, 3), { message: /has 4 tiles/ });
  indexes[0] = 8;
  const edited = rewriteIndexedPng(png, { indexes });
  t.throws(() => convertSomPacked3bpp({ ...source, bytes: edited }, 4), { message: /3bpp index/ });
});
