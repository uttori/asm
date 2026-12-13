import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { decodeAsepriteDocument, encodeAsepriteDocument } from "#assets/aseprite";
import {
  parseRoomAsset,
  parseRoomPreview,
  renderRoomAsset,
  roomPreviewTilesetsPath,
} from "#assets/secret-of-mana/som-room-assets";
import { loadSomRoomNative } from "#assets/secret-of-mana/som-room-native";
import { inspectSourceProject, somAssetSourceHost } from "#game-secret-of-mana/source-host";
import { somRoomSourceAdapter } from "#game-secret-of-mana/workflows";
import { AssetInterchangeService } from "#workflows/asset-interchange";

import { gitTest as test } from "./ava-helper.js";
import { roomSourceFixture } from "./fixtures/room-source.js";

const hashTilesets = (json: string): string => createHash("sha256").update(json).digest("hex");

/** Native byte/mtime oracle is independent of the room presentation and source planner. */
test("room pixel/palette import attributes exact native bytes, preserves geometry and updates every declared alias", async (t) => {
  const fixture = await roomSourceFixture(t.teardown),
    service = new AssetInterchangeService(
      fixture.directory,
      somRoomSourceAdapter,
      undefined,
      somAssetSourceHost,
    ),
    file = path.join(fixture.directory, ".uttori-local/room.aseprite");
  const manifest = await service.export(fixture.selection, {
    document: file,
    manifest: file + ".json",
  });
  const times = fixture.files.map(
    (entry) => fs.statSync(path.join(fixture.directory, entry.path), { bigint: true }).mtimeNs,
  );
  const noEdit = await service.review(manifest, file);
  t.deepEqual(noEdit.files, []);
  await service.apply(manifest, file, noEdit.id);
  t.deepEqual(
    fixture.files.map(
      (entry) => fs.statSync(path.join(fixture.directory, entry.path), { bigint: true }).mtimeNs,
    ),
    times,
  );
  const document = await decodeAsepriteDocument(fs.readFileSync(file));
  const view = document.tilesets[0].tileData.findIndex((id) => id?.includes("65536,2"));
  t.true(view > 0);
  document.tilesets[0].indexes[view * 64] = 19;
  for (const [offset, display] of [
    [131072, 25],
    [196608, 19],
  ]) {
    const tile = document.tilesets[0].tileData.findIndex((id) => id?.includes(String(offset)));
    document.tilesets[0].indexes[tile * 64] = display;
  }
  const palette = document.palette.map((color): [number, number, number, number] => [...color]);
  palette[17] = [16, 0, 0, 255];
  fs.writeFileSync(file, await encodeAsepriteDocument({ ...document, palette }));
  const review = await service.review(manifest, file);
  t.deepEqual(
    review.files.map((entry) => entry.path),
    ["source/native.bin", "source/preview.json"],
  );
  t.true(review.effects.every((effect) => effect.consumers.includes("source/other.json")));
  await service.apply(manifest, file, review.id);
  const expected = fixture.original.slice();
  expected[0x10000] = 0x80;
  expected[0x10001] = 0x80;
  expected[0xc8000] = 2;
  expected[0x20000] = 0x80;
  expected[0x30000] = 0x80;
  expected[0x30001] = 0x80;
  t.deepEqual((await inspectSourceProject(fixture.directory)).output, expected);
  for (const entry of fixture.files.filter(
    (candidate) =>
      candidate.path !== "source/native.bin" && candidate.path !== "source/preview.json",
  )) {
    t.deepEqual(fs.readFileSync(path.join(fixture.directory, entry.path)), entry.bytes);
  }
  t.is(
    JSON.parse(fs.readFileSync(path.join(fixture.directory, "source/preview.json"), "utf8"))
      .retainedNote,
    "opaque authored note",
  );
  const next = file + ".next",
    nextManifest = await service.export(fixture.selection, {
      document: next,
      manifest: next + ".json",
    });
  t.deepEqual((await service.review(nextManifest, next)).files, []);
});

test("a native palette edit forks only the affected room's shared tileset preview", async (t) => {
  const { directory, selection } = await roomSourceFixture(t.teardown);
  const absolute = (name: string): string => path.join(directory, name);
  const read = (name: string): Buffer => fs.readFileSync(absolute(name));
  const write = (name: string, value: unknown): void => {
    fs.writeFileSync(absolute(name), JSON.stringify(value, null, 2) + "\n");
  };
  const room = parseRoomAsset({ bytes: read(selection.room), mediaType: "application/json" });
  const otherRoom = "source/other.json";
  const other = parseRoomAsset({ bytes: read(otherRoom), mediaType: "application/json" });

  // The rooms start with equivalent colors and share preview data, but the native palette banks
  // have distinct addresses. A changed palette word should have only one native consumer.
  const paletteOffset = 0xc8000;
  const native = read("source/native.bin");
  native[0x10000] = 0x80;
  native[0x80101] = 1; // Enable BG1 so the edited palette word contributes to the composed image.
  native.copy(native, paletteOffset + 210, paletteOffset, paletteOffset + 210);
  fs.writeFileSync(absolute("source/native.bin"), native);
  other.header[1] = 1;
  write(otherRoom, other);
  const buildBefore = (await inspectSourceProject(directory)).output;
  const readRom = (address: number, size: number): Uint8Array => {
    const offset = address - 0xc00000;
    return buildBefore.slice(offset, offset + size);
  };
  const first = loadSomRoomNative(room, readRom).preview;
  const second = loadSomRoomNative(other, readRom).preview;
  const tilesets = { ...first.tilesets, ...second.tilesets };
  const digest = hashTilesets(JSON.stringify(tilesets));
  const shared = `source/tilesets/${digest}.json`;
  const selectedPreview = "source/preview.json";
  const otherPreview = "source/other-preview.json";
  fs.mkdirSync(absolute("source/tilesets"));
  write(shared, { format: "som.room.preview.tilesets", version: 1, tilesets });
  for (const [file, preview] of [
    [selectedPreview, first],
    [otherPreview, second],
  ] as const) {
    const { tilesets: _inline, ...sidecar } = preview;
    write(file, { ...sidecar, version: 2, tilesetsRef: digest, retainedNote: "room-local note" });
  }
  // Normal dependency discovery must resolve the same key when JSON spells one character as an escape.
  fs.writeFileSync(
    absolute(otherPreview),
    read(otherPreview).toString("utf8").replace('"tilesetsRef"', '"tilesets\\u0052ef"'),
  );
  const main = absolute("source/main.asm");
  fs.writeFileSync(
    main,
    fs
      .readFileSync(main, "utf8")
      .replaceAll(
        /^(includeAsset\("other\.json".*preview: )"preview\.json"\)$/gm,
        '$1"other-preview.json")',
      ),
  );
  const readTilesets = (name: string): Buffer => read(`source/${name}`);
  const options = { readTilesets, hashTilesets };
  t.throws(() => parseRoomPreview(read(selectedPreview)), { message: /missing a resolver/ });
  t.throws(
    () =>
      parseRoomPreview(read(selectedPreview), {
        ...options,
        readTilesets: () =>
          Buffer.from(
            JSON.stringify({ format: "som.room.preview.tilesets", version: 1, tilesets: {} }),
          ),
      }),
    { message: /digest mismatch/ },
  );
  const selectedBefore = renderRoomAsset(room, parseRoomPreview(read(selectedPreview), options));
  const otherBefore = renderRoomAsset(other, parseRoomPreview(read(otherPreview), options));
  const sharedBefore = read(shared);
  const otherSidecarBefore = read(otherPreview);

  const service = new AssetInterchangeService(
    directory,
    somRoomSourceAdapter,
    undefined,
    somAssetSourceHost,
  );
  const documentPath = absolute(".uttori-local/shared-room.aseprite");
  const manifest = await service.export(selection, {
    document: documentPath,
    manifest: documentPath + ".json",
  });
  t.deepEqual((await service.review(manifest, documentPath)).files, []);
  const document = await decodeAsepriteDocument(fs.readFileSync(documentPath));
  const palette = document.palette.map((color): [number, number, number, number] => [...color]);
  palette[17] = [16, 0, 0, 255];
  fs.writeFileSync(documentPath, await encodeAsepriteDocument({ ...document, palette }));
  const review = await service.review(manifest, documentPath);
  const creation = review.files.find(({ before }) => before === null);
  if (!creation) {
    throw new Error("Expected the edit to create an immutable tileset.");
  }
  t.regex(creation.path, /^source\/tilesets\/[\da-f]{64}\.json$/);
  t.deepEqual(
    review.files.map((entry) => entry.path),
    ["source/native.bin", selectedPreview, creation.path],
  );
  t.deepEqual(
    review.effects.map(({ consumers, offset }) => [consumers, offset]),
    [[[selection.room], paletteOffset]],
  );
  // A resource that appeared after review belongs to another write and must survive this apply.
  write(creation.path, { otherWriter: true });
  const interveningBytes = read(creation.path);
  await t.throwsAsync(() => service.apply(manifest, documentPath, review.id), {
    message: /Asset source already exists/,
  });
  t.deepEqual(read(creation.path), interveningBytes);
  fs.unlinkSync(absolute(creation.path));
  await service.apply(manifest, documentPath, review.id);

  const expected = buildBefore.slice();
  expected[paletteOffset] = 2;
  t.deepEqual((await inspectSourceProject(directory)).output, expected);
  t.deepEqual(read(shared), sharedBefore);
  t.deepEqual(read(otherPreview), otherSidecarBefore);
  const editedSidecar = read(selectedPreview);
  t.is(`source/${roomPreviewTilesetsPath(editedSidecar)}`, creation.path);
  t.not(creation.path, shared);
  const selectedAfter = parseRoomPreview(editedSidecar, options);
  t.is("retainedNote" in selectedAfter && selectedAfter.retainedNote, "room-local note");
  t.false(Buffer.from(renderRoomAsset(room, selectedAfter).rgba).equals(selectedBefore.rgba));
  t.deepEqual(renderRoomAsset(other, parseRoomPreview(read(otherPreview), options)), otherBefore);
});

test("changed room cells and incomplete consumer closure reject without source writes", async (t) => {
  const fixture = await roomSourceFixture(t.teardown),
    service = new AssetInterchangeService(
      fixture.directory,
      somRoomSourceAdapter,
      undefined,
      somAssetSourceHost,
    ),
    file = path.join(fixture.directory, ".uttori-local/room.aseprite");
  await t.throwsAsync(
    service.export(
      { ...fixture.selection, rooms: [fixture.selection.room] },
      { document: file, manifest: file + ".json" },
    ),
    { message: /consumer/ },
  );
  const manifest = await service.export(fixture.selection, {
    document: file,
    manifest: file + ".json",
  });
  const document = await decodeAsepriteDocument(fs.readFileSync(file)),
    cel = document.frames
      .at(-1)!
      .cels.find((candidate) => candidate.kind === "tilemap" && candidate.cells.some(Boolean))!;
  if (cel.kind !== "tilemap") {
    throw new Error("Expected map cells.");
  }
  cel.cells[0] = 0;
  fs.writeFileSync(file, await encodeAsepriteDocument(document));
  await t.throwsAsync(service.review(manifest, file), { message: /reference|occurrence|cell/ });
  for (const entry of fixture.files) {
    t.deepEqual(fs.readFileSync(path.join(fixture.directory, entry.path)), entry.bytes);
  }
});
