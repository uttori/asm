import { test } from "../../../tests/ava-helper.js";
import { bootTilemapFormat, createBootTilemap, stringifyBootTilemap } from "../src/boot-tilemap.js";

/** Exercise the JSON boundary used by includeAsset, including the grouped native rows. */
function compile(json: string) {
  const source = { bytes: new TextEncoder().encode(json), mediaType: "application/json" };
  return bootTilemapFormat.convert(source, {}, {}).outputs.tiles.bytes;
}

test("boot maps preserve all native tile IDs and interpret Tiled's eraser per scene", (t) => {
  for (const [kind, count, blank] of [
    ["ending", 17, 16],
    ["title", 128, 96],
  ] as const) {
    const original = Uint8Array.from({ length: 32 * 29 }, (_, n) => n % count);
    const json = stringifyBootTilemap(original, kind);
    t.deepEqual(compile(json), original);
    const map = createBootTilemap(original, kind);
    // Changing and erasing adjacent cells must leave the remaining plane byte-identical.
    map.layers[0].data[17] = count;
    map.layers[0].data[18] = 0;
    const expected = original.slice();
    expected.set([count - 1, blank], 17);
    t.deepEqual(compile(JSON.stringify(map)), expected);
  }
});

test("boot map rejects tile transformations, missing sheets and changes to the native extent", (t) => {
  const cells = new Uint8Array(32 * 29);
  const map = createBootTilemap(cells, "title");
  map.layers[0].data[0] = 0x80000001;
  t.throws(() => compile(JSON.stringify(map)), { message: /transformed.*cell 0/ });
  map.layers[0].data[0] = 129;
  t.throws(() => compile(JSON.stringify(map)), { message: /GID 129/ });
  map.layers[0].data[0] = 1;
  map.tilesets.pop();
  t.throws(() => compile(JSON.stringify(map)), { message: /tilesets/ });
  map.height = 28;
  t.throws(() => compile(JSON.stringify(map)), { message: /32 x 29/ });
  t.throws(() => createBootTilemap(cells.fill(17), "ending"), { message: /loaded tilesets/ });
});
