import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { ASSET_LIMITS } from "../packages/assets/src/limits.js";
import { convertSomDialogueScript } from "../packages/assets/src/secret-of-mana/som-dialogue.js";
import {
  inspectFrameAtlas,
  readFrameLayout,
} from "../packages/assets/src/secret-of-mana/som-frame-atlas.js";
import {
  encodeRoomSection,
  parseRoomAsset,
  parseRoomPreview,
} from "../packages/assets/src/secret-of-mana/som-room-assets.js";
import { composeSomRoom } from "../packages/assets/src/secret-of-mana/som-room-composition.js";
import { parseSpritePaletteCatalog } from "../packages/assets/src/secret-of-mana/som-sprite-palettes.js";
import { parseAssetCall, type ParsedAssetCall } from "../packages/core/src/ir/asset-call.js";
import { convertSomWave } from "../packages/game-secret-of-mana/src/wave.js";
import { convertWorldRows } from "../packages/game-secret-of-mana/src/world-assets.js";
import { snesAssetFormats } from "../packages/plugin-snes/src/assets/assembly-formats.js";
import { parseSnesAssetIncludeMap } from "../packages/plugin-snes/src/disassembler/source-export.js";

/** Standard editable SoM JSON families and accepted versions, ordered for the preflight report. */
export const SOM_EDITABLE_ASSET_CONTRACTS = [
  ["som.room", [1]],
  ["som.room.preview", [1, 2]],
  ["som.room.preview.tilesets", [1]],
  ["som.palette.bgr555", [1]],
  ["som.sprite.frames.layout", [1]],
  ["som-dialogue-script", [1]],
  ["som.wave", []],
  ["som.world.rows", []],
  ["snes.palette.bgr555", []],
] as const;

type Family = (typeof SOM_EDITABLE_ASSET_CONTRACTS)[number][0];

/** One registered asset format, with independent validation outcomes for each file. */
interface AssetFamilyCheck {
  family: Family;
  schemaVersion: number | null;
  acceptedVersions: readonly number[];
  paths: string[];
  validatedPaths: string[];
  failures: { path: string; error: string }[];
}

/** Match standard game authoring paths even when a malformed document has lost its format tag. */
function assetFamily(relative: string): Family | undefined {
  if (/^rooms\/room-[\da-f]{4}\.json$/i.test(relative)) {
    return "som.room";
  }
  if (/^rooms\/room-[\da-f]{4}\.preview\.json$/i.test(relative)) {
    return "som.room.preview";
  }
  if (relative.startsWith("rooms/tilesets/")) {
    return "som.room.preview.tilesets";
  }
  if (relative === "palettes/stored-menu-gray-ramp.json") {
    return "snes.palette.bgr555";
  }
  if (relative.startsWith("palettes/")) {
    return "som.palette.bgr555";
  }
  if (relative.startsWith("waves/")) {
    return "som.wave";
  }
  if (relative === "images/world/flight-world-rows.layout.json") {
    return "som.world.rows";
  }
  if (relative.startsWith("images/") && relative.endsWith("-frames.layout.json")) {
    return "som.sprite.frames.layout";
  }
  if (relative.startsWith("text/") && relative.endsWith(".layout.json")) {
    return "som-dialogue-script";
  }
  return undefined;
}

/**
 * Inventory live JSON inputs, including uncommitted files.
 * @yields Project-relative POSIX paths, including recognized JSON symlinks for per-file rejection.
 */
function* editablePaths(root: string, directory: string, optional = false): Generator<string> {
  const absolute = path.join(root, directory);
  const stat = fs.lstatSync(absolute, { throwIfNoEntry: false });
  if (!stat && optional) {
    return;
  }
  if (!stat?.isDirectory() || fs.realpathSync(absolute) !== absolute) {
    throw new Error(`Expected a regular editable asset directory at ${directory}.`);
  }
  for (const entry of fs.readdirSync(absolute, { withFileTypes: true })) {
    const relative = path.posix.join(directory, entry.name);
    if (entry.isDirectory()) {
      yield* editablePaths(root, relative);
    } else if (entry.name.endsWith(".json")) {
      yield relative;
    } else if (entry.isSymbolicLink()) {
      // A linked directory could conceal an entire family from the inventory.
      throw new Error(`Expected an in-project editable asset path at ${relative}.`);
    }
  }
}

/** Enforce the codec's byte budget before reading declared assets or companions. */
function readAsset(root: string, relative: string): Buffer {
  const file = path.join(root, relative);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || fs.realpathSync(file) !== file) {
    throw new Error(`Expected a regular editable asset file at ${relative}.`);
  }
  const maxBytes = relative.endsWith(".png") ? ASSET_LIMITS.pngBytes : ASSET_LIMITS.metadataBytes;
  if (stat.size > maxBytes) {
    throw new Error(`Editable asset ${relative} exceeds its ${maxBytes}-byte budget.`);
  }
  return fs.readFileSync(file);
}

const hashTilesets = (json: string) => createHash("sha256").update(json).digest("hex");
const jsonAsset = (bytes: Uint8Array) => ({ bytes, mediaType: "application/json" });

type DeclaredFamily = "som.wave" | "som.world.rows" | "snes.palette.bgr555";

/** Read a literal codec selector without evaluating assembler expressions or inherited keys. */
function declaredStringOption(call: ParsedAssetCall, name: string): string | undefined {
  const option = Object.hasOwn(call.options, name) ? call.options[name] : undefined;
  return option?.kind === "string" ? option.value : undefined;
}

/** Recover the referenced asset from the same source-directory-relative bank path used at export. */
function declaredAssetPath(sourceRoot: string, reference: string): string {
  const result = path.posix.join(sourceRoot, "banks", reference);
  const assetRoot = path.posix.join(sourceRoot, "assets");
  if (
    path.posix.isAbsolute(reference) ||
    reference.includes("\\") ||
    !result.startsWith(`${assetRoot}/`)
  ) {
    throw new Error(`Asset declaration must resolve within ${assetRoot}: ${reference}.`);
  }
  return result;
}

/** Associate native source arrays, palettes, and world layouts with their exact declared codecs. */
function declaredAssets(root: string, sourceRoot: string) {
  const manifest = path.posix.join(sourceRoot, "asset-includes.json");
  const assets = new Map<string, { family: DeclaredFamily; calls: ParsedAssetCall[] }>();
  if (!fs.lstatSync(path.join(root, manifest), { throwIfNoEntry: false })) {
    return assets;
  }
  for (const { directive } of parseSnesAssetIncludeMap(readAsset(root, manifest)).entries) {
    const call = parseAssetCall(directive);
    const family = call?.format.value;
    if (
      !call ||
      (family !== "som.wave" && family !== "som.world.rows" && family !== "snes.palette.bgr555")
    ) {
      continue;
    }
    let reference = call.path.value;
    if (family === "som.world.rows") {
      const layout = declaredStringOption(call, "layout");
      if (layout === undefined) {
        throw new Error(`${manifest}: world rows require a named JSON layout.`);
      }
      reference = layout;
    }
    const file = declaredAssetPath(sourceRoot, reference);
    if (!file.endsWith(".json")) {
      // A native SNES palette can also come from an image. This inventory covers JSON only.
      if (family === "snes.palette.bgr555") {
        continue;
      }
      throw new Error(`${manifest}: ${family} requires a JSON asset at ${file}.`);
    }
    const existing = assets.get(file);
    if (existing) {
      if (existing.family !== family) {
        throw new Error(`${manifest}: ${file} declares more than one native JSON format.`);
      }
      existing.calls.push(call);
    } else {
      assets.set(file, { family, calls: [call] });
    }
  }
  return assets;
}

/** Check unreferenced immutable tilesets as well as those used by a live room. */
function validateTilesets(file: string, bytes: Uint8Array): void {
  const name = path.posix.basename(file, ".json");
  const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (
    typeof value !== "object" ||
    value === null ||
    !("format" in value) ||
    value.format !== "som.room.preview.tilesets" ||
    !("version" in value) ||
    value.version !== 1 ||
    !("tilesets" in value) ||
    typeof value.tilesets !== "object" ||
    value.tilesets === null ||
    Array.isArray(value.tilesets)
  ) {
    throw new Error("Expected a v1 shared room tileset object.");
  }
  if (hashTilesets(JSON.stringify(value.tilesets)) !== name) {
    throw new Error("Shared room tilesets digest does not match the file name.");
  }
}

/** Verify current SoM JSON assets through game codecs and report unsupported files separately. */
export function validateEditableSourceAssets(root: string, sourceRoots: readonly string[]) {
  const checks = new Map<Family, AssetFamilyCheck>();
  for (const [family, acceptedVersions] of SOM_EDITABLE_ASSET_CONTRACTS) {
    checks.set(family, {
      family,
      schemaVersion: acceptedVersions.at(-1) ?? null,
      acceptedVersions,
      paths: [],
      validatedPaths: [],
      failures: [],
    });
  }
  const unknownPaths: string[] = [];
  const catalogs = new Map<string, ReturnType<typeof parseSpritePaletteCatalog>>();
  const seen = new Set<string>();
  const read = (file: string) => readAsset(root, file);
  function paletteCatalog(file: string) {
    const found = catalogs.get(file);
    if (found) {
      return found;
    }
    const catalog = parseSpritePaletteCatalog(read(file));
    if (Array.isArray(catalog.palettes)) {
      throw new Error("Palette records must be an address map.");
    }
    catalogs.set(file, catalog);
    return catalog;
  }

  for (const sourceRoot of sourceRoots) {
    const directory = path.posix.join(sourceRoot, "assets");
    let declared: ReturnType<typeof declaredAssets> | undefined;
    let declarationError: string | undefined;
    try {
      declared = declaredAssets(root, sourceRoot);
    } catch (cause) {
      // Existing independent codecs can still validate their own files when the include map fails.
      declarationError = cause instanceof Error ? cause.message : String(cause);
    }
    const candidates = new Set([
      ...editablePaths(root, directory, true),
      ...(declared?.keys() ?? []),
    ]);
    for (const file of [...candidates].toSorted()) {
      if (seen.has(file)) {
        continue;
      }
      seen.add(file);
      const declaration = declared?.get(file);
      const family = declaration?.family ?? assetFamily(path.posix.relative(directory, file));
      if (!family) {
        unknownPaths.push(file);
        continue;
      }
      const check = checks.get(family)!;
      check.paths.push(file);
      try {
        switch (family) {
          case "som.room": {
            const room = parseRoomAsset(jsonAsset(read(file)));
            const id = Number.parseInt(path.posix.basename(file).slice(5, 9), 16);
            if (room.id !== id) {
              throw new Error(`Expected room ID ${id} from the source file name.`);
            }
            for (const section of ["objects", "assembly", "triggers"]) {
              encodeRoomSection(room, section);
            }
            if (room.storedTriggers !== undefined) {
              encodeRoomSection(room, "storedTriggers");
            }
            break;
          }
          case "som.room.preview": {
            const roomFile = file.replace(/\.preview\.json$/, ".json");
            const room = parseRoomAsset(jsonAsset(read(roomFile)));
            const preview = parseRoomPreview(read(file), {
              readTilesets: (name) => read(path.posix.join(path.posix.dirname(file), name)),
              hashTilesets,
            });
            // Composition validates the selected story/layout/tileset without allocating an RGBA image.
            composeSomRoom(room, preview);
            break;
          }
          case "som.room.preview.tilesets":
            validateTilesets(file, read(file));
            break;
          case "som.palette.bgr555":
            paletteCatalog(file);
            break;
          case "som.sprite.frames.layout": {
            const layout = readFrameLayout({ layout: file }, { [file]: jsonAsset(read(file)) });
            const png = file.replace(/\.layout\.json$/, ".png");
            const catalog = paletteCatalog(
              path.posix.join(directory, "palettes/rom-palettes.json"),
            );
            inspectFrameAtlas({ bytes: read(png), mediaType: "image/png" }, layout, catalog, {
              whole: true,
            });
            break;
          }
          case "som-dialogue-script": {
            const text = file.replace(/\.layout\.json$/, ".txt");
            convertSomDialogueScript(
              { bytes: read(text), mediaType: "text/plain" },
              { layout: file },
              {
                [file]: jsonAsset(read(file)),
              },
            );
            break;
          }
          case "som.wave": {
            if (!declaration) {
              throw new Error(
                `Wave needs a table declaration in asset-includes.json. ${declarationError ?? ""}`.trim(),
              );
            }
            const source = jsonAsset(read(file));
            for (const call of declaration.calls) {
              // Only the table selects the sample schema. Assembly validates symbol and anchor metadata.
              convertSomWave(source, { table: declaredStringOption(call, "table") });
            }
            break;
          }
          case "som.world.rows": {
            if (!declaration) {
              throw new Error(
                `World rows need a source declaration in asset-includes.json. ${declarationError ?? ""}`.trim(),
              );
            }
            const layout = jsonAsset(read(file));
            // The converter validates all four outputs together. Avoid repacking the same PNG per include.
            const sources = new Set(
              declaration.calls.map((call) => declaredAssetPath(sourceRoot, call.path.value)),
            );
            for (const png of sources) {
              convertWorldRows(
                { bytes: read(png), mediaType: "image/png" },
                { layout: file },
                { [file]: layout },
              );
            }
            break;
          }
          case "snes.palette.bgr555": {
            const format = snesAssetFormats.find((candidate) => candidate.id === family);
            if (!format) {
              throw new Error("The native SNES palette codec is unavailable.");
            }
            format.convert(jsonAsset(read(file)), {}, {});
            break;
          }
        }
        check.validatedPaths.push(file);
      } catch (cause) {
        check.failures.push({
          path: file,
          error: cause instanceof Error ? cause.message : String(cause),
        });
      }
    }
  }
  return { checks: [...checks.values()], unknownPaths };
}
