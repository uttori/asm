import { createIndexedPng } from "@uttori/asm-assets/image";
import {
  createSomLzTokenPlan,
  compressSomLzWithTokens,
  decompressSomLz,
} from "@uttori/asm-assets/secret-of-mana/som-lz";
import { createSnesAssemblerEnvironment } from "@uttori/asm-plugin-snes";

import { test } from "../../../tests/ava-helper.js";
import { bootAssemblyFormat, createBootEnvironment } from "../src/boot-assembly.js";
import { bootNightTilesFormat } from "../src/boot-night-tiles.js";
import { somPreviewAdapters } from "../src/preview.js";
import { titleForestFormat } from "../src/title-forest.js";

test("boot assembly resolves only snapshotted includes and emits addresses at its WRAM base", async (t) => {
  const format = bootAssemblyFormat(await createSnesAssemblerEnvironment());
  const file = (text: string) => ({
    mediaType: "text/plain",
    bytes: new TextEncoder().encode(text),
  });
  const source = file(
    'norom\norg $000000\nbase $7E8000\nincsrc "../registers.asm"\nStart:\n  LDA.b #Setting\n  dw (Start & $FFFF)',
  );
  const options = { includes: { "../registers.asm": "../shared/registers.asm" } };
  t.deepEqual(format.resourcePaths?.(options), ["../shared/registers.asm"]);
  const result = format.convert(source, options, {
    "../shared/registers.asm": file("Setting = $42"),
  });
  t.deepEqual(Array.from(result.outputs.bytes.bytes), [0xa9, 0x42, 0x00, 0x80]);
  t.throws(() => format.convert(source, {}, {}), { message: /registers.asm/ });
});

test("boot token plans preserve noncanonical streams, allow edits and reject damaged plans", (t) => {
  // The original author split the first two literals and then copied three bytes at distance two.
  const packed = Uint8Array.from([5, 0x73, 0, 5, 0, 0x11, 0, 0x22, 0x80, 1]);
  const { data } = decompressSomLz(packed);
  const plan = createSomLzTokenPlan(packed);
  t.deepEqual(Array.from(plan), [5, 0x73, 0, 5, 0, 0, 0x80, 1]);
  t.deepEqual(compressSomLzWithTokens(data, plan), packed);
  t.throws(() => compressSomLzWithTokens(data.subarray(1), plan), {
    message: /decoded allocation/,
  });
  const edited = data.slice();
  edited[4] = 3;
  t.deepEqual(decompressSomLz(compressSomLzWithTokens(edited, plan)).data, edited);
  t.throws(() => compressSomLzWithTokens(edited, plan.subarray(0, -1)), { message: /Truncated/ });
  t.throws(() => compressSomLzWithTokens(edited, Uint8Array.from([5, 0, 0, 5, 0x80, 8])), {
    message: /back-reference/,
  });
});

test("boot swatches compile through nested asset includes and reject inexact colors", async (t) => {
  const indexes = Uint8Array.from({ length: 128 }, (_, pixel) => (pixel % 16) >>> 3);
  const image = (green: number) => ({
    bytes: createIndexedPng({
      width: 16,
      height: 8,
      indexes,
      palette: [
        [0, 0, 0, 255],
        [255, green, 0, 255],
      ],
    }),
    mediaType: "image/png",
  });
  const source = {
    mediaType: "text/plain",
    bytes: new TextEncoder().encode(
      'norom\norg 0\nbase $7E5000\nincludeAsset("colors.png", "som.boot.palette")',
    ),
  };
  const format = bootAssemblyFormat(await createBootEnvironment());
  const options = { includes: { "colors.png": "../boot/colors.png" } };
  const result = format.convert(source, options, { "../boot/colors.png": image(255) });
  t.deepEqual(Array.from(result.outputs.bytes.bytes), [0, 0, 255, 3]);
  t.throws(() => format.convert(source, options, { "../boot/colors.png": image(1) }), {
    message: /BGR555 scale/,
  });
});

test("ending tiles use two horizontal VRAM pages and retain their unused bottom rows", (t) => {
  const indexes = new Uint8Array(256 * 128);
  indexes[128] = 1;
  indexes[127 * 256 + 255] = 2;
  const png = createIndexedPng({
    width: 256,
    height: 128,
    indexes,
    palette: [
      [0, 0, 0, 0],
      [0, 0, 8, 255],
      [0, 0, 16, 255],
    ],
  });
  const result = bootNightTilesFormat.convert({ mediaType: "image/png", bytes: png }, {}, {});
  const bytes = result.outputs.tiles.bytes;
  t.is(bytes.length, 8192);
  t.is(bytes[4096], 128);
  t.is(bytes[8191], 1);
  t.is(bytes.filter(Boolean).length, 2);
});

test("title forest keeps native refill bits and rebuilds the tree for newly painted colors", (t) => {
  const palette: [number, number, number, number][] = Array.from({ length: 247 }, () => [
    0, 0, 0, 255,
  ]);
  const indexes = new Uint8Array(256 * 192).fill(15);
  const png = () => ({
    mediaType: "image/png",
    bytes: createIndexedPng({ width: 256, height: 192, indexes, palette }),
  });
  const layout = {
    weights: Array(64).fill(8),
    initialLuma: 0,
    children: [254, 255],
    leaves: [255, 183],
    finalWord: 0x0047,
    corrections: Array.from({ length: 1152 }, () => [] as number[]),
  };
  const options = { layout: "layout" };
  const resources = () => ({
    layout: {
      mediaType: "application/json",
      bytes: new TextEncoder().encode(JSON.stringify(layout)),
    },
  });
  const encode = () => titleForestFormat.convert(png(), options, resources()).outputs.stream.bytes;
  const adapter = somPreviewAdapters.find((a) => a.formats.includes(titleForestFormat.id));
  const preview = adapter?.convert({
    source: png(),
    format: titleForestFormat.id,
    options,
    resources: resources(),
  });
  t.is(preview?.encodedBytes, 6344);
  t.deepEqual(preview?.metadata, { width: 256, height: 192 });
  // 74,424 zero coefficients form 581 full runs and one run of 56, across the palette/image boundary.
  const original = encode();
  t.deepEqual(Array.from(original.subarray(0, 6)), [0, 1, 254, 255, 255, 183]);
  t.is(original[6 + (581 >> 3)], 1 << (7 - (581 & 7)));
  t.deepEqual(Array.from(original.slice(-2)), [0, 0x47]);
  palette[16] = [8, 0, 0, 255];
  indexes.fill(16, 0, 16);
  const edited = encode();
  t.is(edited.length, 6344);
  t.true(edited[1] > original[1]);
  layout.children[0] = 0;
  t.throws(encode, { message: /Uninitialized title forest Huffman node/ });
});
