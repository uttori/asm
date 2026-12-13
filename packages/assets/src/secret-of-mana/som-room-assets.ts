import type { AssetInput } from "../registry.js";
/** Editable room records with fixed ROM ownership and a native-data background preview. */
import { invariant as assert, equal, fail } from "../validation.js";
import { composeSomRoom, renderSomRoomComposition } from "./som-room-composition.js";

/** Inclusive story-variable predicate shared by entities and layout pieces. */
interface RoomCondition {
  variable: number;
  minimum: number;
  maximum: number;
}

/** One object record in the room objects section. */
interface RoomEntity extends RoomCondition {
  flags: number;
  event: number;
  x: number;
  y: number;
  orientationAndLayer: number;
  entity: number;
  interaction: number;
}

/** Native conditional placement in 16-pixel metatile units; a layer transition retains its explicit marker. */
export interface RoomPiece extends RoomCondition {
  /** Optional FE/FF layer transition marker preceding this piece. */
  marker?: number;
  /** Active BG layer after applying any preceding marker. */
  layer: number;
  /** One-based layout id referenced by preview sidecars. */
  layout: number;
  /** Horizontal metatile origin in 16-pixel units. */
  x: number;
  /** Vertical metatile origin in 16-pixel units. */
  y: number;
}

/** Bytes left by a clipped placement or padding between copied records in ROM storage. */
interface RoomPlacementFragment {
  bytes: number[];
  description: string;
}

/** One room owns three discontiguous sections; shared layouts, graphics and palettes remain references. */
export interface RoomAsset {
  /** Room record discriminator. */
  format: string;
  /** Room schema revision. */
  version: number;
  /** Nine-bit index into each of the three 512-word room directories. */
  id: number;
  /** Eight-byte header selecting preview tileset and loader context. */
  header: number[];
  /** Object records repacked into the objects ROM span. */
  entities: RoomEntity[];
  /** Conditional layout pieces repacked into the assembly span. */
  pieces: RoomPiece[];
  /** Ordered records of a stored list that cannot be interpreted as a complete playable map. */
  assemblyStorage?: (RoomPiece | RoomPlacementFragment)[];
  /** Packed trigger words for the triggers span. */
  triggers: number[];
  /** Separately allocated copy, with its own fixed extent and independently editable words. */
  storedTriggers?: number[];
  /** Fixed ROM ownership for each repackable section. */
  sections?: Record<string, { address: number; bytes: number; ownerRoom?: number }>;
  /** Default story-variable values used when previewing. */
  previewStory?: Record<string, number>;
  /** Optional human label; not encoded into ROM. */
  name?: string;
}

/** Metatile grid captured for one layout id in a preview sidecar. */
interface RoomPreviewLayout {
  tiles: number[];
  width: number;
  height: number;
}

/** Planar graphics and palette words for one preview tileset key. */
interface RoomPreviewTileset {
  graphics: string;
  graphicsKnown: string;
  colors: number[];
  layerWords: number[][];
}

/** Initial Mode-1 display inputs from the room's native nine-byte configuration record. */
export interface RoomPreviewDisplay {
  /** Low six bits of room header byte five. */
  selector: number;
  /** Initial MOSAIC register. The upper nibble is block size minus one. */
  mosaic?: number;
  /** TM mask selecting BG1/BG2 for the main screen. */
  mainLayers: number;
  /** TS mask selecting BG1/BG2 for the color-math operand. */
  subLayers: number;
  /** CGADSUB source mask and half/subtract flags, with CGWSEL set to use the subscreen. */
  colorMath: number;
  /** Initial CGRAM entry zero in native BGR555. */
  backdrop: number;
}

/** Captured tilesets and layouts used only by the room preview. */
export interface RoomPreview {
  /** Preview sidecar discriminator. */
  format: string;
  /** Preview schema revision. */
  version: number;
  /** Tileset records keyed by header-derived preview id. */
  tilesets: Record<string, RoomPreviewTileset>;
  /** Layout metatile grids keyed by layout id. */
  layouts: Record<string, RoomPreviewLayout>;
  /** Optional native display inputs. Older sidecars retain their original composite policy. */
  display?: RoomPreviewDisplay;
  /** Descriptive capture/initial-loader evidence; source write authority is resolved separately. */
  provenance?: unknown;
}

/** Narrow JSON values to plain objects during room parsing. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Accept any object as a room entity pending field validation elsewhere. */
function isRoomEntity(value: unknown): value is RoomEntity {
  return isRecord(value);
}

/** Accept any object as a room piece pending field validation elsewhere. */
function isRoomPiece(value: unknown): value is RoomPiece {
  return isRecord(value);
}

/** Structural guard for a parsed room preview sidecar envelope. */
function isRoomPreview(value: unknown): value is RoomPreview {
  return (
    isRecord(value) &&
    value.format === "som.room.preview" &&
    value.version === 1 &&
    isRecord(value.tilesets) &&
    isRecord(value.layouts) &&
    (value.display === undefined || isRecord(value.display))
  );
}

/** Structural guard for room entities, pieces and triggers arrays. */
function isRoomAsset(value: unknown): value is RoomAsset {
  return (
    isRecord(value) &&
    Array.isArray(value.entities) &&
    value.entities.every(isRoomEntity) &&
    Array.isArray(value.pieces) &&
    value.pieces.every(isRoomPiece) &&
    Array.isArray(value.triggers) &&
    value.triggers.every((item): item is number => typeof item === "number")
  );
}

/**
 * Reject truncation rather than silently masking a user's edited field.
 * @param value Field to check.
 * @param maximum Inclusive upper bound.
 * @param name Field name used in the error.
 * @returns The validated integer.
 */
function integer(value: unknown, maximum: number, name: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > maximum) {
    fail(`${name} must be 0..${maximum}.`);
  }
  return value;
}

/** Resolve a physical allocation in the USA ROM. The reader returns a little-endian word at a CPU address. */
export function somRoomSectionExtent(
  id: number,
  section: string,
  readWord: (address: number) => number,
) {
  integer(id, 0x1ff, "room id");
  // This independent copy ends where the second trigger allocation starts and has no directory slot.
  if (section === "storedTriggers" && id === 0x15a) {
    return { address: 0xc889ee, bytes: 18 };
  }
  const directory = { triggers: 0xc84000, assembly: 0xc85000, objects: 0xc87000 }[section];
  assert(directory !== undefined, "Unknown native room allocation.");
  const slot = directory + id * 2;
  const address = 0xc80000 + readWord(slot);
  if (id === 0x1ff) {
    // The word after slot $1FF is unrelated storage. All sixteen terminal entries share these starts.
    const terminal = {
      triggers: [0xc88fa8, 88],
      assembly: [0xc888f7, 247],
      objects: [0xc8e068, 8],
    }[section]!;
    equal(address, terminal[0], "Unrecognized terminal room allocation.");
    return { address, bytes: terminal[1] };
  }
  let end = 0xc80000 + readWord(slot + 2);
  // Two adjacent directory words straddle a separate table. Only the storage before that table belongs to the room.
  if (section === "assembly" && address < 0xc87000) {
    end = Math.min(end, 0xc87000);
  }
  if (section === "triggers" && address < 0xc85000) {
    end = Math.min(end, 0xc85000);
  }
  assert(end >= address, "Room section pointers decrease within a bank.");
  return { address, bytes: end - address };
}

/**
 * One room owns three discontiguous sections; shared layouts, graphics and palettes remain references.
 * @param source JSON room records.
 * @returns Validated room.
 */
export function parseRoomAsset(source: AssetInput): RoomAsset {
  equal(source.mediaType, "application/json", "Room source must be JSON.");
  const parsed: unknown = JSON.parse(new TextDecoder().decode(source.bytes));
  if (!isRecord(parsed)) {
    fail("Room source must be a JSON object.");
  }
  equal(parsed.format, "som.room");
  equal(parsed.version, 1);
  integer(parsed.id, 0x1ff, "room id");
  assert(
    Array.isArray(parsed.header) && parsed.header.length === 8,
    "Room header requires eight bytes.",
  );
  for (const byte of parsed.header) {
    integer(byte, 255, "header byte");
  }
  for (const key of ["entities", "pieces", "triggers"] as const) {
    assert(Array.isArray(parsed[key]), `Missing room ${key}.`);
  }
  if (!isRoomAsset(parsed)) {
    fail("Room entities, pieces, and triggers must match the room record.");
  }
  if (parsed.assemblyStorage !== undefined) {
    assert(
      Array.isArray(parsed.assemblyStorage) &&
        parsed.assemblyStorage.length > 0 &&
        parsed.assemblyStorage.every(isRecord) &&
        !parsed.pieces.length,
      "Stored placement fragments and a playable placement list cannot own the same bytes.",
    );
  }
  if (parsed.storedTriggers !== undefined || parsed.sections?.storedTriggers !== undefined) {
    assert(
      Array.isArray(parsed.storedTriggers) && parsed.sections?.storedTriggers,
      "A stored trigger copy requires both its words and its fixed extent.",
    );
  }
  return parsed;
}

/** Decode the common preview envelope before discovering or resolving a dependency. */
function readRoomPreviewEnvelope(bytes: Uint8Array): Record<string, unknown> {
  const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
  if (!isRecord(parsed)) {
    fail("Room preview resource must be a JSON object.");
  }
  equal(parsed.format, "som.room.preview");
  return parsed;
}

/** Only native initial-state previews may share tilesets. Captured evidence stays self-contained. */
function referencedTilesetsDigest(preview: Record<string, unknown>): string | undefined {
  if (preview.version === 1) {
    return undefined;
  }
  equal(preview.version, 2, "Unsupported room preview version.");
  if (
    !isRecord(preview.provenance) ||
    preview.provenance.kind !== "native-room-loader-initial-state" ||
    Object.hasOwn(preview, "tilesets")
  ) {
    fail("Shared tilesets require a native initial-state room preview without inline tilesets.");
  }
  const digest = preview.tilesetsRef;
  if (typeof digest !== "string" || !/^[\da-f]{64}$/.test(digest)) {
    fail("Room preview tilesetsRef must be a lowercase SHA-256 digest.");
  }
  return digest;
}

/** Locate a content-addressed tileset adjacent to the room preview sidecar. */
const tilesetsPath = (digest: string): string => `tilesets/${digest}.json`;

/** Split a resolved native preview into its v2 sidecar and immutable sibling resource. */
export function shareRoomPreview(
  preview: RoomPreview,
  hashTilesets: RoomPreviewTilesetResolver["hashTilesets"],
) {
  if (!isRoomPreview(preview)) {
    fail("Expected a resolved room preview before sharing its tilesets.");
  }
  const { tilesets, ...envelope } = preview;
  const tilesetsRef = hashTilesets(JSON.stringify(tilesets));
  const sidecar = { ...envelope, version: 2 as const, tilesetsRef };
  referencedTilesetsDigest(sidecar);
  return {
    preview: sidecar,
    resource: {
      path: tilesetsPath(tilesetsRef),
      value: { format: "som.room.preview.tilesets" as const, version: 1 as const, tilesets },
    },
  };
}

/** Return the shared file path relative to a v2 preview, or undefined for an inline v1 preview. */
export function roomPreviewTilesetsPath(bytes: Uint8Array): string | undefined {
  const digest = referencedTilesetsDigest(readRoomPreviewEnvelope(bytes));
  return digest === undefined ? undefined : tilesetsPath(digest);
}

/** Host operations required to resolve v2 previews without a Node dependency in this parser. */
interface RoomPreviewTilesetResolver {
  /** Read the declared path relative to the preview sidecar in the same asset snapshot. */
  readonly readTilesets: (path: string) => Uint8Array | undefined;
  /** Hash the UTF-8 encoding of the compact tilesets JSON and return lowercase hex. */
  readonly hashTilesets: (json: string) => string;
}

/** Parse an inline or shared preview into an owned v1 envelope for the renderer. */
export function parseRoomPreview(
  bytes: Uint8Array,
  resolver?: RoomPreviewTilesetResolver,
): RoomPreview {
  const parsed = readRoomPreviewEnvelope(bytes);
  const digest = referencedTilesetsDigest(parsed);
  if (digest !== undefined) {
    const path = tilesetsPath(digest);
    if (
      typeof resolver?.readTilesets !== "function" ||
      typeof resolver.hashTilesets !== "function"
    ) {
      fail(`Room preview is missing a resolver for '${path}'.`);
    }
    const sharedBytes = resolver.readTilesets(path);
    if (!sharedBytes) {
      fail(`Room preview is missing shared tilesets '${path}'.`);
    }
    const shared: unknown = JSON.parse(new TextDecoder().decode(sharedBytes));
    if (
      !isRecord(shared) ||
      shared.format !== "som.room.preview.tilesets" ||
      shared.version !== 1 ||
      !isRecord(shared.tilesets)
    ) {
      fail(`Invalid shared room tilesets '${path}'.`);
    }
    if (resolver.hashTilesets(JSON.stringify(shared.tilesets)) !== digest) {
      fail(`Shared room tilesets digest mismatch for '${path}'.`);
    }
    // Decoding the resource for this request gives each room its own mutable tileset records.
    parsed.version = 1;
    parsed.tilesets = shared.tilesets;
    delete parsed.tilesetsRef;
  }
  if (!isRoomPreview(parsed)) {
    fail("Room preview resource must include tileset and layout records.");
  }
  return parsed;
}

/**
 * Encode whole-byte story predicates with packed inclusive nibbles, without changing their semantics.
 * @param record Story variable and inclusive nibble range.
 * @returns Variable byte and packed minimum/maximum.
 */
function condition(record: RoomCondition) {
  const variable = integer(record.variable, 255, "story variable");
  const minimum = integer(record.minimum, 15, "story minimum"),
    maximum = integer(record.maximum, 15, "story maximum");
  assert(minimum <= maximum, "Story range is reversed.");
  return [variable, (minimum << 4) | maximum];
}

/**
 * Repack one fixed section. Changing record counts or adding layer markers requires relocation,
 * so length changes fail instead of silently overwriting an adjacent room's records.
 * @param room Editable room records.
 * @param section `objects`, `assembly`, or `triggers`.
 * @returns Native bytes for that fixed span.
 */
export function encodeRoomSection(room: RoomAsset, section: string) {
  assert(
    ["objects", "assembly", "triggers"].includes(section) ||
      (section === "storedTriggers" && room.storedTriggers !== undefined),
    "Unknown or absent room section.",
  );
  const bytes = [];
  if (section === "objects") {
    // Equal adjacent pointers still select a shared display header, but this ID owns no object bytes.
    const objects = room.sections?.objects;
    if (objects?.bytes === 0) {
      const owner = integer(objects.ownerRoom, 0x1ff, "shared object owner");
      assert(owner !== room.id && !room.entities.length, "A shared header cannot own entities.");
    } else {
      bytes.push(...room.header);
    }
    for (const entity of room.entities) {
      const flags = integer(entity.flags, 255, "entity flags");
      equal(flags & 0x3f, 0, "Only packed entity flags 40/80 are defined.");
      const event = integer(entity.event, 4095, "entity event");
      bytes.push(
        ...condition(entity),
        integer(entity.x, 127, "entity x") | ((flags & 0x40) << 1),
        integer(entity.y, 127, "entity y") | (flags & 0x80),
        integer(entity.orientationAndLayer, 255, "orientation/layer byte"),
        integer(entity.entity, 255, "entity id"),
        event & 255,
        (integer(entity.interaction, 15, "interaction flags") << 4) | (event >>> 8),
      );
    }
  } else if (section === "assembly") {
    let layer = 1;
    for (const piece of room.assemblyStorage ?? room.pieces) {
      if ("bytes" in piece) {
        assert(
          Array.isArray(piece.bytes) &&
            piece.bytes.length > 0 &&
            typeof piece.description === "string" &&
            piece.description.trim().length > 0,
          "A stored placement fragment requires bytes and a description.",
        );
        for (const byte of piece.bytes) {
          bytes.push(integer(byte, 255, "placement fragment byte"));
        }
        continue;
      }
      if (piece.marker !== undefined) {
        assert(piece.marker === 0xfe || piece.marker === 0xff, "Layer marker must be FE or FF.");
        bytes.push(piece.marker);
        layer = piece.marker - 0xfd;
      }
      // An incomplete donor slice may begin after its layer marker. A playable list always starts on layer one.
      if (piece.marker !== undefined || !room.assemblyStorage) {
        equal(piece.layer, layer, "A layer change requires an explicit marker.");
      } else {
        assert(piece.layer === 1 || piece.layer === 2, "Unknown stored placement layer.");
      }
      const predicate = condition(piece);
      assert(predicate[0] < 0xfe, "FE/FF are layer markers, not piece story indexes.");
      const layout = integer(piece.layout, 1023, "layout id");
      assert(layout > 0, "Native layout IDs are one-based.");
      bytes.push(
        ...predicate,
        layout & 255,
        (integer(piece.x, 127, "piece x") << 1) | ((layout >>> 8) & 1),
        (integer(piece.y, 127, "piece y") << 1) | ((layout >>> 9) & 1),
      );
    }
  } else {
    const words = section === "storedTriggers" ? room.storedTriggers! : room.triggers;
    for (const trigger of words) {
      integer(trigger, 65535, "packed trigger word");
      bytes.push(trigger & 255, trigger >>> 8);
    }
  }
  const owner = room.sections?.[section];
  assert(
    owner && Number.isInteger(owner.address) && Number.isInteger(owner.bytes),
    "Missing fixed section ownership.",
  );
  equal(
    bytes.length,
    owner.bytes,
    "Room edit changes its fixed ROM extent; relocation is required.",
  );
  return Uint8Array.from(bytes);
}

/**
 * Validate every section, so an invalid edit cannot hide behind a different include.
 * @param source Serialized editable room records.
 * @param options Selects one of the three fixed ROM spans.
 * @returns Validated native bytes for all spans.
 */
export function convertRoomAsset(source: AssetInput, options: Readonly<Record<string, unknown>>) {
  const room = parseRoomAsset(source);
  const outputs: Record<string, { bytes: Uint8Array }> = {};
  for (const section of ["objects", "assembly", "triggers"]) {
    outputs[section] = { bytes: encodeRoomSection(room, section) };
  }
  if (room.storedTriggers !== undefined) {
    outputs.storedTriggers = { bytes: encodeRoomSection(room, "storedTriggers") };
  }
  const selected = options.section;
  assert(
    typeof selected === "string" && Object.hasOwn(outputs, selected),
    "Select a room section.",
  );
  return { primaryOutput: selected, outputs };
}

/**
 * Validate the selected captured tileset and compose current conditional placements at native scale.
 * @param room Editable room records.
 * @param preview Captured tilesets and layouts.
 * @param [layer] Background layer 1, 2, or both when omitted.
 * @param [story] Story-variable overrides.
 * @returns Native-scale preview.
 */
export function renderRoomAsset(
  room: RoomAsset,
  preview: RoomPreview,
  { layer, story }: { layer?: unknown; story?: Readonly<Record<string, number>> } = {},
) {
  if (layer !== undefined && layer !== 1 && layer !== 2) {
    throw new Error("Preview layer must be 1 or 2.");
  }
  const composition = composeSomRoom(room, preview, story);
  return {
    ...renderSomRoomComposition(composition, layer),
    tileset: composition.tileset,
    activePieces: composition.activePieces.map((piece) => piece.layout),
    limitation: composition.limitation,
  };
}
