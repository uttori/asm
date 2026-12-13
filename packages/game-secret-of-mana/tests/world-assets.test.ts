import { createIndexedPng } from "#assets/image";

import { test } from "../../../tests/ava-helper.js";
import { convertPackedWorldTiles, convertWorldRows } from "../src/world-assets.js";

const palette = Array.from({ length: 64 }, (_, id) => [id, id, id, 255] as const);

test("packed flight tiles separate palette selectors from low-first pixel pairs", (t) => {
  const indexes = Uint8Array.from({ length: 128 }, (_, i) => (i % 16 < 8 ? 0x10 : 0x30) + (i % 8));
  const source = () => ({
    bytes: createIndexedPng({ indexes, width: 16, height: 8, palette }),
    mediaType: "image/png",
  });
  const options = { tiles: 2, paletteGroups: "per-tile" };
  const { outputs } = convertPackedWorldTiles(source(), options);
  t.deepEqual([...outputs.selectors.bytes], [0x31]);
  t.deepEqual(outputs.tiles.bytes.slice(32, 36), Uint8Array.of(0x10, 0x32, 0x54, 0x76));
  t.throws(() => convertPackedWorldTiles(source(), { tiles: 2 }), { message: /0-15/ });
  t.throws(() => convertPackedWorldTiles(source(), { tiles: 2, paletteGroups: "wrong" }), {
    message: /paletteGroups/,
  });
  const uninitialized = createIndexedPng({
    width: 8,
    height: 8,
    indexes: new Uint8Array(64).fill(0xf0),
    palette: Array.from({ length: 256 }, () => [0, 0, 0, 255] as const),
  });
  t.throws(
    () =>
      convertPackedWorldTiles(
        { bytes: uninitialized, mediaType: "image/png" },
        { ...options, tiles: 1 },
      ),
    { message: /group 15/ },
  );
  indexes[2] = 0x23;
  t.throws(() => convertPackedWorldTiles(source(), options), { message: /palette group/ });
});

test("world row starts, bank-crossing runs and shared rows round-trip from one grid", (t) => {
  const indexes = new Uint8Array(512 * 512);
  const source = () => ({
    bytes: createIndexedPng({ indexes, width: 512, height: 512, palette }),
    mediaType: "image/png",
  });
  const layout = { bankBytes: [17, 16], sharedRows: [{ first: 2, last: 511, owner: 1 }] };
  const resources = {
    "world.json": {
      bytes: new TextEncoder().encode(JSON.stringify(layout)),
      mediaType: "application/json",
    },
  };
  const encode = () => convertWorldRows(source(), { layout: "world.json" }, resources).outputs;
  const outputs = encode();
  t.deepEqual(outputs.offsets.bytes.slice(0, 6), Uint8Array.of(0xef, 0xff, 0xff, 0xff, 0xff, 0xff));
  t.is(outputs.bankBits.bytes[0], 0);
  t.is(outputs.firstBank.bytes[16], 0xff);
  t.is(outputs.secondBank.bytes[0], 0);
  indexes[0] = 1;
  const changed = encode();
  t.is(changed.bankBits.bytes[0], 0xfe);
  t.deepEqual(changed.offsets.bytes.slice(2, 6), Uint8Array.of(0, 0, 0, 0));
  const chained = {
    ...layout,
    sharedRows: [
      { first: 2, last: 511, owner: 1 },
      { first: 1, last: 1, owner: 0 },
    ],
  };
  t.throws(
    () =>
      convertWorldRows(
        source(),
        { layout: "world.json" },
        {
          "world.json": {
            mediaType: "application/json",
            bytes: new TextEncoder().encode(JSON.stringify(chained)),
          },
        },
      ),
    { message: /another alias/ },
  );
  indexes[1024] = 1;
  t.throws(encode, { message: /shared owner/ });
});
