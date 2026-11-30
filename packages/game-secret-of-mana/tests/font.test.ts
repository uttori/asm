import { createIndexedPng } from "@uttori/asm-assets/image";

import { test } from "../../../tests/ava-helper.js";
import { convertSomFont } from "../src/font.js";
import { somPreviewAdapters } from "../src/preview.js";

test("twelve-pixel font rows share bytes and clipped glyphs retain their original phase", (t) => {
  const indexes = new Uint8Array(24 * 4);
  indexes[11] = 1;
  indexes[24] = 1;
  indexes[12] = 1;
  const palette = [
    [0, 0, 0, 255],
    [255, 255, 255, 255],
  ] as const;
  const source = () => ({
    bytes: createIndexedPng({ width: 24, height: 4, indexes, palette }),
    mediaType: "image/png",
  });
  const options = { glyphWidth: 12, glyphHeight: 2, glyphCount: 3 };
  t.deepEqual([...convertSomFont(source(), options).bytes], [0, 24, 0, 128, 0, 0, 0, 0, 0]);
  const format = "som.font.1bpp";
  const adapter = somPreviewAdapters.find((candidate) => candidate.formats.includes(format));
  const preview = adapter?.convert({ source: source(), resources: {}, format, options });
  t.is(preview?.encodedBytes, 9);
  t.deepEqual(preview?.metadata, { width: 24, height: 4 });
  t.deepEqual(
    [...convertSomFont(source(), { ...options, startByte: 1, byteLength: 3 }).bytes],
    [24, 0, 128],
  );
  t.throws(() => convertSomFont(source(), { ...options, byteLength: 10 }), {
    message: /byteLength/,
  });
  indexes[60] = 1;
  t.throws(() => convertSomFont(source(), options), { message: /cell/ });
});
