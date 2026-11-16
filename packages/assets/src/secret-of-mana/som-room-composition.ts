import type { IndexedColor } from "../indexed-values.js";
import { ASSET_LIMITS, boundedProduct, boundedSum, rasterArea } from "../limits.js";
import { decodePlanarTiles } from "../snes.js";
import { integer } from "../validation.js";
import type { RoomAsset, RoomPiece, RoomPreview, RoomPreviewDisplay } from "./som-room-assets.js";

/** An active declaration with placement in 16-pixel metatile units, retaining its source-order identity. */
export interface SomRoomActivePiece extends RoomPiece {
  /** Index in the room piece list preserving declaration order. */
  readonly sourceIndex: number;
  /** Layout width in metatile units after story filtering. */
  readonly width: number;
  /** Layout height in metatile units after story filtering. */
  readonly height: number;
}

/** One expanded 8x8 native cell. Physical tile/palette identities are descriptive until a source adapter proves ownership. */
export interface SomRoomCell {
  /** Left edge of the 8×8 cell in composition pixels. */
  readonly x: number;
  /** Top edge of the 8×8 cell in composition pixels. */
  readonly y: number;
  /** Static metatile id from the active layout grid. */
  readonly metatile: number;
  /** Native BG map word for this quadrant. */
  readonly word: number;
  /** VRAM tile index referenced by the map word. */
  readonly tile: number;
  /** Three-bit palette bank from the map word. */
  readonly palette: number;
  /** Horizontal flip taken from the map word. */
  readonly flipX: boolean;
  /** Vertical flip taken from the map word. */
  readonly flipY: boolean;
}

/** Mode-1 background pass in low-to-high draw order; transparent native zero never covers an earlier pass. */
export interface SomRoomPass {
  /** BG layer rendered in this pass. */
  readonly layer: 1 | 2;
  /** Priority bit selecting cells for this pass. */
  readonly priority: 0 | 1;
  /** Draw-ordered 8×8 cells belonging to the pass. */
  readonly cells: readonly SomRoomCell[];
}

/**
 * Owned native-resolution composition shared by previews and file presentations.
 * Includes every physical preview tile, its byte coverage, exact palette words and loader provenance.
 * None of these captured values alone grants permission to modify a source resource.
 */
export interface SomRoomComposition {
  /** Composition width in pixels at native scale. */
  readonly width: number;
  /** Composition height in pixels at native scale. */
  readonly height: number;
  /** Preview tileset key derived from the room header. */
  readonly tileset: string;
  /** Story-active pieces expanded with layout dimensions. */
  readonly activePieces: readonly SomRoomActivePiece[];
  /** Row-major final metatile IDs for BG1/BG2; -1 means no piece, while native ID zero is real data. */
  readonly metatiles: readonly [Int16Array, Int16Array];
  /** Mode-1 draw passes ordered low-to-high priority. */
  readonly passes: readonly SomRoomPass[];
  /** Native initial display settings for the composite, if supplied by the preview source. */
  readonly display?: Readonly<RoomPreviewDisplay>;
  /** Borrowed planar tile bytes from the preview sidecar. */
  readonly graphics: Uint8Array;
  /** Per-byte coverage mask parallel to `graphics`. */
  readonly graphicsKnown: Uint8Array;
  /** Decoded 8×8 index tiles referenced by map words. */
  readonly tiles: readonly Uint8Array[];
  /** CGRAM words captured with the preview tileset. */
  readonly paletteWords: Uint16Array;
  /** Display colors derived from palette words for rendering. */
  readonly palette: readonly IndexedColor[];
  /** Optional capture provenance cloned from the preview sidecar. */
  readonly provenance?: unknown;
  /** Human-readable scope note for preview limitations. */
  readonly limitation: string;
}

const LIMITATION =
  "Background geometry only; omits actors, BG3, camera, mutable clones and color math.";
const DISPLAY_LIMITATION =
  "Initial BG1/BG2 and backdrop at room origin; omits actors, BG3, camera, mutable clones and live display effects.";

/** Preserve the room preview's floor-based 5-bit expansion; native high bits remain in paletteWords. */
export function somRoomPaletteColor(word: number, transparent: boolean): IndexedColor {
  integer(word, "Room palette word", 0, 65535);
  if (transparent) {
    return [0, 0, 0, 0];
  }
  return [
    Math.floor(((word & 31) * 255) / 31),
    Math.floor((((word >>> 5) & 31) * 255) / 31),
    Math.floor((((word >>> 10) & 31) * 255) / 31),
    255,
  ];
}

/** Invert the established floor expansion exactly, preserving bit 15; off-grid RGB8 colors require an explicit user correction. */
export function somRoomPaletteWord(before: number, color: IndexedColor): number {
  integer(before, "Room palette word", 0, 65535);
  // Tuple types disappear for JavaScript callers; opaque RGBA arity is a native encoding invariant.
  // oxlint-disable-next-line typescript/no-unnecessary-condition
  if (color.length !== 4 || color[3] !== 255) {
    throw new Error("Room palette edits require opaque RGB8.");
  }
  let word = before & 0x8000;
  for (let channel = 0; channel < 3; channel++) {
    const value = integer(color[channel], "Room palette channel", 0, 255),
      native = Math.round((value * 31) / 255);
    if (Math.floor((native * 255) / 31) !== value) {
      throw new Error(`RGB channel ${value} is not exactly room BGR555 representable.`);
    }
    word |= native << (channel * 5);
  }
  return word;
}

/** Decode bounded hex without a match array containing one temporary string per byte. */
function physicalGraphics(
  graphics: string,
  mask: string,
): { bytes: Uint8Array; known: Uint8Array } {
  if (
    typeof graphics !== "string" ||
    !graphics.length ||
    graphics.length > 32768 * 2 ||
    graphics.length % 64 ||
    !/^[\da-f]+$/i.test(graphics)
  ) {
    throw new Error("Invalid or oversized planar room graphics.");
  }
  if (typeof mask !== "string" || mask.length !== graphics.length || !/^(?:00|01)+$/.test(mask)) {
    throw new Error("Preview graphics require a matching physical-coverage mask.");
  }
  const bytes = new Uint8Array(graphics.length / 2),
    known = new Uint8Array(bytes.length);
  for (let offset = 0; offset < bytes.length; offset++) {
    bytes[offset] = Number.parseInt(graphics.slice(offset * 2, offset * 2 + 2), 16);
    known[offset] = mask.charCodeAt(offset * 2 + 1) - 48;
  }
  return { bytes, known };
}

/** Resolve inclusive story predicates and native piece overwrite order before expanding metatile quadrants. */
export function composeSomRoom(
  room: RoomAsset,
  preview: RoomPreview,
  story?: Readonly<Record<string, number>>,
): SomRoomComposition {
  if (
    room.format !== "som.room" ||
    room.version !== 1 ||
    preview.format !== "som.room.preview" ||
    preview.version !== 1
  ) {
    throw new Error("Unsupported room composition inputs.");
  }
  if (!Array.isArray(room.header) || room.header.length !== 8) {
    throw new Error("Room header requires eight bytes.");
  }
  room.header.forEach((value) => integer(value, "Room header byte", 0, 255));
  integer(room.pieces.length, "Room piece count", 0, 65536);
  const key = `${room.header[0] & 63}:${room.header[2]}:${room.header[1] & 127}`;
  if (!Object.hasOwn(preview.tilesets, key)) {
    throw new Error(`Preview resources do not contain tileset ${key}.`);
  }
  const assets = preview.tilesets[key],
    states = { ...room.previewStory, ...story },
    pieces: SomRoomActivePiece[] = [];
  const display = preview.display;
  if (display !== undefined) {
    if (display.selector !== (room.header[5] & 63)) {
      throw new Error("Room preview display does not match the selected native configuration.");
    }
    integer(display.mainLayers, "Room main-screen mask", 0, 255);
    integer(display.subLayers, "Room sub-screen mask", 0, 255);
    integer(display.mosaic ?? 0, "Room mosaic", 0, 255);
    integer(display.colorMath, "Room color math", 0, 255);
    integer(display.backdrop, "Room backdrop word", 0, 65535);
  }
  let columns = 0,
    rows = 0,
    placementWork = 0;
  for (const [sourceIndex, piece] of room.pieces.entries()) {
    integer(piece.variable, "Story variable", 0, 255);
    integer(piece.minimum, "Story minimum", 0, 15);
    integer(piece.maximum, "Story maximum", piece.minimum, 15);
    const value = integer(states[piece.variable], `Preview story ${piece.variable}`, 0, 255);
    if (value < piece.minimum || value > piece.maximum) {
      continue;
    }
    integer(piece.x, "Piece x", 0, 127);
    integer(piece.y, "Piece y", 0, 127);
    integer(piece.layer, "Piece layer", 1, 2);
    integer(piece.layout, "Layout id", 1, 1023);
    const layout = Object.hasOwn(preview.layouts, piece.layout)
      ? preview.layouts[piece.layout]
      : undefined;
    if (!layout) {
      throw new Error("Missing or incomplete layout preview.");
    }
    integer(layout.width, "Layout width", 1, 128);
    integer(layout.height, "Layout height", 1, 128);
    const area = layout.width * layout.height;
    if (!Array.isArray(layout.tiles) || layout.tiles.length !== area) {
      throw new Error("Missing or incomplete layout preview.");
    }
    columns = Math.max(columns, piece.x + layout.width);
    rows = Math.max(rows, piece.y + layout.height);
    if (columns > 128 || rows > 128) {
      throw new Error("Room pieces exceed the native 128-tile layer bounds.");
    }
    // Bound repeated overlapping declarations too, rather than only charging for the final visible rectangle.
    placementWork = boundedSum(
      placementWork,
      area * 256,
      ASSET_LIMITS.renderPixels,
      "Room placement work",
    );
    layout.tiles.forEach((tile) => integer(tile, "Static metatile id", 0, 191));
    pieces.push({ ...piece, sourceIndex, width: layout.width, height: layout.height });
  }
  if (!pieces.length) {
    throw new Error("No active room pieces in this preview state.");
  }
  const width = columns * 16,
    height = rows * 16;
  rasterArea(width, height, "Room composition", ASSET_LIMITS.interchangeSide);
  const maps: [Int16Array, Int16Array] = [
    new Int16Array(columns * rows).fill(-1),
    new Int16Array(columns * rows).fill(-1),
  ];
  for (const piece of pieces) {
    const layout = preview.layouts[piece.layout],
      map = maps[piece.layer - 1];
    // Later active pieces replace earlier metatiles on the same native layer; transparent pixels do not undo placement.
    for (let y = 0; y < piece.height; y++) {
      map.set(
        layout.tiles.slice(y * piece.width, (y + 1) * piece.width),
        (piece.y + y) * columns + piece.x,
      );
    }
  }
  const { bytes: graphics, known: graphicsKnown } = physicalGraphics(
    assets.graphics,
    assets.graphicsKnown,
  );
  if (
    !Array.isArray(assets.colors) ||
    assets.colors.length !== 128 ||
    !Array.isArray(assets.layerWords) ||
    assets.layerWords.length !== 2
  ) {
    throw new Error("Incomplete palette/metatile preview.");
  }
  const paletteWords = Uint16Array.from(assets.colors, (word) =>
      integer(word, "Palette word", 0, 65535),
    ),
    palette = Array.from(paletteWords, (word, index) =>
      somRoomPaletteColor(word, index % 16 === 0),
    );
  for (const words of assets.layerWords) {
    if (!Array.isArray(words) || words.length !== 768) {
      throw new Error("Incomplete metatile preview.");
    }
    words.forEach((word) => integer(word, "Metatile word", 0, 65535));
  }
  const tiles = decodePlanarTiles(graphics, 4).map((tile) => Uint8Array.from(tile.flat())),
    passOrder = [
      [2, 0],
      [1, 0],
      [2, 1],
      [1, 1],
    ] as const;
  const passes = passOrder.map(([layer, priority]): SomRoomPass => {
    const cells: SomRoomCell[] = [],
      map = maps[layer - 1],
      words = assets.layerWords[layer - 1];
    for (let position = 0; position < map.length; position++) {
      const metatile = map[position];
      if (metatile < 0) {
        continue;
      }
      for (let quadrant = 0; quadrant < 4; quadrant++) {
        const word = words[metatile * 4 + quadrant];
        if (((word >>> 13) & 1) !== priority) {
          continue;
        }
        const tile = word & 1023,
          offset = tile * 32;
        if (offset + 32 > graphics.length) {
          throw new Error("Preview references uncaptured graphics.");
        }
        if (!graphicsKnown.subarray(offset, offset + 32).every((byte) => byte === 1)) {
          throw new Error("Preview references unknown physical graphics bytes.");
        }
        cells.push({
          x: (position % columns) * 16 + (quadrant % 2) * 8,
          y: Math.floor(position / columns) * 16 + (quadrant >>> 1) * 8,
          metatile,
          word,
          tile,
          palette: (word >>> 10) & 7,
          flipX: !!(word & 0x4000),
          flipY: !!(word & 0x8000),
        });
      }
    }
    return { layer, priority, cells };
  });
  return {
    width,
    height,
    tileset: key,
    activePieces: pieces,
    metatiles: maps,
    passes,
    ...(display === undefined ? {} : { display: { ...display } }),
    graphics,
    graphicsKnown,
    tiles,
    paletteWords,
    palette,
    provenance: structuredClone(preview.provenance),
    limitation: display === undefined ? LIMITATION : DISPLAY_LIMITATION,
  };
}

/** Combine native five-bit components before expanding to RGBA. Clamp negative subtraction before halving. */
function combineRoomColors(main: number, sub: number, subtract: boolean, halve: boolean): number {
  let word = 0;
  for (let shift = 0; shift < 15; shift += 5) {
    const left = (main >>> shift) & 31,
      right = (sub >>> shift) & 31,
      sum = Math.max(0, left + (subtract ? -right : right));
    word |= Math.min(31, halve ? sum >>> 1 : sum) << shift;
  }
  return word;
}

/** Render initial Mode-1 screen lanes at room origin, or one raw layer with transparent holes. */
export function renderSomRoomComposition(
  composition: SomRoomComposition,
  layer?: 1 | 2,
): { readonly rgba: Uint8Array; readonly width: number; readonly height: number } {
  if (layer !== undefined) {
    integer(layer, "Room render layer", 1, 2);
  }
  rasterArea(
    composition.width,
    composition.height,
    "Room render",
    ASSET_LIMITS.interchangeSide,
  );
  let work = 0;
  integer(composition.passes.length, "Room passes", 1, 4);
  integer(composition.tiles.length, "Room tiles", 1, 1024);
  if (composition.palette.length !== 128) {
    throw new Error("Incomplete room render palette.");
  }
  for (const tile of composition.tiles) {
    if (!(tile instanceof Uint8Array) || tile.length !== 64 || tile.some((slot) => slot > 15)) {
      throw new Error("Invalid room render tile.");
    }
  }
  for (const pass of composition.passes) {
    integer(pass.layer, "Room pass layer", 1, 2);
    integer(pass.priority, "Room pass priority", 0, 1);
    if (layer !== undefined && pass.layer !== layer) {
      continue;
    }
    work = boundedSum(
      work,
      pass.cells.length * 64,
      ASSET_LIMITS.renderPixels,
      "Room rendering work",
    );
    for (const cell of pass.cells) {
      integer(cell.x, "Room cell x", 0, composition.width - 8);
      integer(cell.y, "Room cell y", 0, composition.height - 8);
      integer(cell.tile, "Room cell tile", 0, composition.tiles.length - 1);
      integer(cell.palette, "Room cell palette", 0, 7);
    }
  }
  let { width, height } = composition;
  const roomClearLayout = 0x00e9;
  const scenePieces = composition.activePieces.filter((piece) => piece.layout !== roomClearLayout);
  if (scenePieces.length && scenePieces.length < composition.activePieces.length) {
    // The clear layout initializes map memory. Keep the other pieces' framing and any visible texels from an edited clear layout.
    width = 0;
    height = 0;
    for (const piece of scenePieces) {
      width = Math.max(width, (piece.x + piece.width) * 16);
      height = Math.max(height, (piece.y + piece.height) * 16);
    }
    const visible = composition.tiles.map((tile) => tile.some((slot) => slot !== 0));
    for (const pass of composition.passes) {
      for (const cell of pass.cells) {
        if (visible[cell.tile]) {
          width = Math.max(width, cell.x + 8);
          height = Math.max(height, cell.y + 8);
        }
      }
    }
  }
  // Validate aggregate work and referenced bounds before allocating a full-resolution output.
  const rgba = new Uint8Array(
    boundedProduct(width * height, 4, ASSET_LIMITS.decodedBytes, "Room RGBA bytes"),
  );
  const display = layer === undefined ? composition.display : undefined;
  const mosaic = display?.mosaic ?? 0;
  if (layer === undefined && display === undefined) {
    // Sidecars without display evidence retain the established composite background.
    for (let pixel = 0; pixel < rgba.length; pixel += 4) {
      rgba.set([10, 14, 22, 255], pixel);
    }
  }
  // Store each screen's winning palette slot. Slot zero remains the backdrop;
  // the high bit of a main-screen winner identifies BG2 for CGADSUB.
  const main = display && new Uint8Array(width * height),
    sub = display && new Uint8Array(width * height);
  for (const pass of composition.passes) {
    if (layer !== undefined && pass.layer !== layer) {
      continue;
    }
    const layerBit = 1 << (pass.layer - 1);
    const onMain = display === undefined || (display.mainLayers & layerBit) !== 0;
    const onSub = display !== undefined && (display.subLayers & layerBit) !== 0;
    if (!onMain && !onSub) {
      continue;
    }
    const step = 1 + ((mosaic & layerBit) === 0 ? 0 : mosaic >>> 4);
    for (const cell of pass.cells) {
      if (cell.x >= width || cell.y >= height) {
        continue;
      }
      const tile = composition.tiles[cell.tile];
      // Sample only block anchors. This carries the chosen texel and its priority
      // across cell boundaries, even when the neighboring cell has a different priority.
      const firstY = (step - (cell.y % step)) % step;
      const firstX = (step - (cell.x % step)) % step;
      for (let y = firstY; y < 8; y += step) {
        for (let x = firstX; x < 8; x += step) {
          const sourceX = cell.flipX ? 7 - x : x,
            sourceY = cell.flipY ? 7 - y : y,
            slot = tile[sourceY * 8 + sourceX];
          if (slot === 0) {
            continue;
          }
          const pixelX = cell.x + x,
            pixelY = cell.y + y,
            pixel = pixelY * width + pixelX,
            color = cell.palette * 16 + slot;
          if (main && sub) {
            const run = Math.min(step, width - pixelX);
            const rows = Math.min(step, height - pixelY);
            for (let dy = 0; dy < rows; dy++) {
              const start = pixel + dy * width;
              if (onMain) {
                main.fill(color | (pass.layer === 2 ? 0x80 : 0), start, start + run);
              }
              if (onSub) {
                sub.fill(color, start, start + run);
              }
            }
          } else {
            rgba.set(composition.palette[color], pixel * 4);
          }
        }
      }
    }
  }
  if (display && main && sub) {
    const subtract = (display.colorMath & 0x80) !== 0;
    const halve = (display.colorMath & 0x40) !== 0;
    // A subscreen backdrop supplies the initial black fixed color and suppresses halving.
    for (let pixel = 0; pixel < width * height; pixel++) {
      const winner = main[pixel];
      let source = 0x20;
      let word = display.backdrop;
      if (winner !== 0) {
        source = winner & 0x80 ? 2 : 1;
        word = composition.paletteWords[winner & 0x7f];
      }
      const operand = sub[pixel];
      if (operand !== 0 && (display.colorMath & source) !== 0) {
        word = combineRoomColors(word, composition.paletteWords[operand], subtract, halve);
      }
      // The captured PPU expands native channels by replicating the high bits.
      const offset = pixel * 4;
      for (let channel = 0; channel < 3; channel++) {
        const component = (word >>> (channel * 5)) & 31;
        rgba[offset + channel] = (component << 3) | (component >>> 2);
      }
      rgba[offset + 3] = 255;
    }
  }
  return { rgba, width, height };
}
