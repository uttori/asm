import { readAssetPng } from "@uttori/asm-assets/image";
import type { AssetFormatContribution } from "@uttori/asm-core/plugin";

/** The native decoder reads a fixed 16 x 12 grid, with four luma and two chroma blocks per cell. */
const blockCount = 16 * 12 * 6;
const streamSize = 0x18c8;
const signs = [
  "++++++++",
  "++++----",
  "++----++",
  "++--++--",
  "+--++--+",
  "+--+-++-",
  "+-+--+-+",
  "+-+-+-+-",
].map((row) => Array.from(row, (sign) => (sign === "+" ? 1 : -1)));
const zigzag: number[] = [];
for (let diagonal = 0; diagonal < 15; diagonal++) {
  const cells = [];
  for (let y = Math.max(0, diagonal - 7); y <= Math.min(diagonal, 7); y++) {
    cells.push(y * 8 + diagonal - y);
  }
  zigzag.push(...(diagonal % 2 ? cells : cells.toReversed()));
}

/** Sparse [cell, signed correction] pairs recover detail lost to chroma subsampling and palette lookup. */
interface ForestLayout {
  /** Quantization weights in matrix order from the boot scene. */
  weights: number[];
  /** DC predictor preceding the first luma block. Chroma starts at zero. */
  initialLuma: number;
  /** Left and right relative byte offsets for each native Huffman node. */
  children: number[];
  leaves: number[];
  /** Both bytes fetched by the last native refill, including unused trailing bits. */
  finalWord: number;
  /** One sorted list of matrix-cell/offset pairs per block, in native decode order. */
  corrections: number[][];
}

/** Check an inclusive native integer range before narrowing JSON input. */
function integer(value: unknown, low: number, high: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && low <= value && value <= high;
}

/** Fixed table lengths prevent indexing outside a supplied transform layout. */
function vector(value: unknown, size: number, low: number, high: number): value is number[] {
  return Array.isArray(value) && value.length === size && value.every((n) => integer(n, low, high));
}

/** A block stores sorted pairs of coefficient index and signed residual. Repeated indices would apply a correction twice. */
function validCorrections(row: unknown): boolean {
  if (!Array.isArray(row) || row.length > 128 || row.length % 2) {
    return false;
  }
  let previous = -1;
  for (let i = 0; i < row.length; i += 2) {
    const cell: unknown = row[i];
    if (!integer(cell, previous + 1, 63) || !integer(row[i + 1], -255, 255)) {
      return false;
    }
    previous = cell;
  }
  return true;
}

/** Narrow the external JSON before using native table entries or applying residuals to a block. */
function isForestLayout(data: unknown): data is ForestLayout {
  if (typeof data !== "object" || data === null) {
    return false;
  }
  return (
    "initialLuma" in data &&
    integer(data.initialLuma, 0, 255) &&
    "finalWord" in data &&
    integer(data.finalWord, 0, 65535) &&
    "weights" in data &&
    vector(data.weights, 64, 1, 255) &&
    "leaves" in data &&
    Array.isArray(data.leaves) &&
    integer(data.leaves.length, 2, 255) &&
    vector(data.leaves, data.leaves.length, 0, 255) &&
    "children" in data &&
    vector(data.children, 2 * (data.leaves.length - 1), 0, 255) &&
    "corrections" in data &&
    Array.isArray(data.corrections) &&
    data.corrections.length === blockCount &&
    data.corrections.every(validCorrections)
  );
}

/** Invert the title's two sign-matrix passes and per-frequency weights, rounding once per coefficient. */
function estimateBlock(samples: Float64Array, weights: number[]) {
  const intermediate = new Float64Array(64);
  const block = new Int16Array(64);
  for (let y = 0; y < 8; y++) {
    for (let k = 0; k < 8; k++) {
      for (let x = 0; x < 8; x++) {
        intermediate[y * 8 + k] += signs[x][k] * samples[y * 8 + x];
      }
    }
  }
  for (let k = 0; k < 8; k++) {
    for (let x = 0; x < 8; x++) {
      let sum = 0;
      for (let y = 0; y < 8; y++) {
        sum += signs[y][k] * intermediate[y * 8 + x];
      }
      block[k * 8 + x] = Math.round(sum / (8 * weights[k * 8 + x]));
    }
  }
  return block;
}

/** Predict native coefficients from the displayed PNG. The extraction tool uses the same predictor to retain only its residuals. */
export function predictTitleForest(png: Uint8Array, weights: number[]) {
  if (!vector(weights, 64, 1, 255)) {
    throw new Error("Expected 64 positive title transform weights.");
  }
  const image = readAssetPng(png);
  if (image.colorType !== 3) {
    throw new Error("Title forest requires an indexed PNG with its original CGRAM slots.");
  }
  const { width, height, indexes, palette } = image.toIndexed({ copy: false });
  if (
    width !== 256 ||
    height !== 192 ||
    palette.length < 247 ||
    indexes.some((i) => i < 15 || i > 246)
  ) {
    throw new Error("Title forest requires 256 x 192 pixels using CGRAM indices 15 through 246.");
  }
  const colors = palette.slice(15, 247).map(([r, g, b, a]) => {
    if (a !== 255 || [r, g, b].some((v) => v !== ((v & 248) | (v >> 5)))) {
      throw new Error("Title forest colors must be opaque SNES BGR555 swatches.");
    }
    return [r >> 3, g >> 3, b >> 3];
  });
  const quadrants = [
    [0, 3],
    [1, 2],
  ];
  const blocks = [];
  for (let macro = 0; macro < 192; macro++) {
    // The scene draws macroblock rows bottom-up, with the four luma tiles in TL, BL, BR, TR order.
    const top = (11 - (macro >> 4)) * 16 * width + (macro & 15) * 16;
    const samples = Array.from({ length: 6 }, () => new Float64Array(64));
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 16; x++) {
        const [r, g, b] = colors[indexes[top + y * width + x] - 15];
        // Solve the native RGB mix before clipping, then average chroma over each 2 x 2 cell.
        const luma = (2 * r + 4 * g + b) / 7;
        const quadrant = quadrants[y >> 3][x >> 3];
        samples[quadrant][(y & 7) * 8 + (x & 7)] = 8 * luma;
        const chroma = (y >> 1) * 8 + (x >> 1);
        samples[4][chroma] += b - luma;
        samples[5][chroma] += r - luma;
      }
    }
    blocks.push(...samples.map((plane) => estimateBlock(plane, weights)));
  }
  return { colors, blocks };
}

/** The native entropy tree addresses internal nodes relatively, with its leaves starting at node 255. */
function codebook(children: number[], leaves: number[]) {
  const count = leaves.length - 1;
  if (
    !integer(count, 1, 254) ||
    !vector(children, count * 2, 0, 255) ||
    !vector(leaves, count + 1, 0, 255)
  ) {
    throw new Error("Invalid title forest Huffman tables.");
  }
  const codes = new Map<number, string>();
  const visited = new Set<number>();
  function visit(node: number, path: string) {
    if (visited.has(node)) {
      throw new Error("Repeated title forest Huffman node.");
    }
    visited.add(node);
    if (node >= 255) {
      const symbol = leaves.at(node - 255);
      if (symbol === undefined || codes.has(symbol)) {
        throw new Error("Invalid title forest Huffman leaf.");
      }
      codes.set(symbol, path);
      return;
    }
    if (node >= count) {
      throw new Error("Uninitialized title forest Huffman node.");
    }
    for (let bit = 0; bit < 2; bit++) {
      visit(node + children[2 * node + bit] + 1, path + bit);
    }
  }
  visit(0, "");
  if (codes.size !== leaves.length) {
    throw new Error("Unreachable title forest Huffman leaf.");
  }
  return codes;
}

/** Choose a new tree only when edits exceed the original tree's vocabulary or bit budget. */
function buildTree(symbols: number[]) {
  interface Node {
    count: number;
    symbol?: number;
    children?: Node[];
  }
  const counts = new Map<number, number>();
  for (const s of symbols) {
    counts.set(s, (counts.get(s) ?? 0) + 1);
  }
  const queue: Node[] = Array.from(counts, ([symbol, count]) => ({ symbol, count }));
  if (queue.length === 1) {
    queue.push({ symbol: (queue[0].symbol! + 1) & 255, count: 0 });
  }
  if (queue.length > 255) {
    throw new Error("Title forest exceeds the native Huffman tree capacity.");
  }
  while (queue.length > 1) {
    queue.sort((a, b) => a.count - b.count);
    const pair = queue.splice(0, 2);
    queue.push({ count: pair[0].count + pair[1].count, children: pair });
  }
  // Breadth-first numbering keeps every relative edge within the decoder's unsigned byte.
  const internals = [queue[0]],
    children: number[] = [],
    leaves: number[] = [];
  for (let i = 0; i < internals.length; i++) {
    for (const child of internals[i].children!) {
      let address: number;
      if (child.symbol === undefined) {
        address = internals.length;
        internals.push(child);
      } else {
        address = 255 + leaves.length;
        leaves.push(child.symbol);
      }
      children.push(address - i - 1);
    }
  }
  return { children, leaves };
}

/** Return undefined if this tree cannot represent the edit within the fixed bank allocation. */
function packForest(
  symbols: number[],
  initialLuma: number,
  children: number[],
  leaves: number[],
  finalWord: number,
) {
  const codes = codebook(children, leaves);
  let bits = 0;
  for (const symbol of symbols) {
    const code = codes.get(symbol);
    if (!code) {
      return undefined;
    }
    bits += code.length;
  }
  const header = 2 + children.length + leaves.length;
  if (header + 2 * Math.ceil(bits / 16) > streamSize) {
    return undefined;
  }
  const bytes = new Uint8Array(streamSize);
  bytes.set([initialLuma, leaves.length - 1]);
  bytes.set(children, 2);
  bytes.set(leaves, 2 + children.length);
  // The decoder refills both bytes of the last word. Only the unused low bits survive below.
  bytes.set([finalWord >> 8, finalWord & 255], streamSize - 2);
  let pos = header * 8;
  for (const s of symbols) {
    for (const bit of codes.get(s)!) {
      const mask = 128 >> (pos & 7);
      if (bit === "1") {
        bytes[pos >> 3] |= mask;
      } else {
        bytes[pos >> 3] &= ~mask;
      }
      pos++;
    }
  }
  return bytes;
}

/** Encode the palette and zigzag coefficients as one continuous signed-delta / zero-run stream. */
export const titleForestFormat: AssetFormatContribution = {
  id: "som.boot.title-forest",
  version: "1.0.0",
  targets: ["snes.sfc"],
  resourcePaths: (options) => (typeof options.layout === "string" ? [options.layout] : []),
  convert(source, options, resources) {
    const resource = typeof options.layout === "string" && resources[options.layout];
    if (!resource) {
      throw new Error("Title forest requires its transform layout.");
    }
    const layout: unknown = JSON.parse(new TextDecoder().decode(resource.bytes));
    if (!isForestLayout(layout)) {
      throw new Error("Invalid title forest transform layout.");
    }
    const { colors, blocks } = predictTitleForest(source.bytes, layout.weights);
    const symbols: number[] = [];
    let zeros = 0;
    function flush() {
      while (zeros > 0) {
        const n = Math.min(128, zeros);
        symbols.push(n === 1 ? 0 : 127 + n);
        zeros -= n;
      }
    }
    function emit(n: number) {
      if (n < -64 || n > 63) {
        throw new Error(`Title forest delta ${n} exceeds its signed 7-bit range.`);
      }
      if (n === 0) {
        zeros++;
      } else {
        flush();
        symbols.push(n & 127);
      }
    }
    for (let channel = 0; channel < 3; channel++) {
      let previous = 0;
      for (const color of colors) {
        emit(color[channel] - previous);
        previous = color[channel];
      }
    }
    const dc = [layout.initialLuma, 0, 0];
    for (const [i, block] of blocks.entries()) {
      const pairs = layout.corrections[i];
      for (let j = 0; j < pairs.length; j += 2) {
        block[pairs[j]] += pairs[j + 1];
      }
      // All four luma blocks share a DC predictor. Each chroma plane carries its own.
      const channel = Math.max(0, (i % 6) - 3);
      const current = block[0];
      block[0] -= dc[channel];
      dc[channel] = current;
      for (const cell of zigzag) {
        emit(block[cell]);
      }
    }
    flush();
    let bytes = packForest(
      symbols,
      layout.initialLuma,
      layout.children,
      layout.leaves,
      layout.finalWord,
    );
    if (!bytes) {
      const tree = buildTree(symbols);
      bytes = packForest(symbols, layout.initialLuma, tree.children, tree.leaves, layout.finalWord);
    }
    if (!bytes) {
      throw new Error(
        "Title forest artwork exceeds its 6,344-byte ROM allocation after Huffman compression.",
      );
    }
    return { primaryOutput: "stream", outputs: { stream: { bytes } } };
  },
};
