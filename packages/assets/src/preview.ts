import ImagePNG from "@uttori/data-tools/image/data-image-png";
import { RgbaSurface } from "@uttori/data-tools/image/rgba-surface";

import { ASSET_LIMITS } from "./limits.js";
import type { Tile } from "./snes.js";
import { integer } from "./validation.js";

/** Encode original RGBA pixels without resizing, within the same four-megapixel input budget as thumbnails. */
export function rgbaNativePng(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
): Uint8Array {
  integer(width, "Image width", 1, ASSET_LIMITS.interchangeSide);
  integer(height, "Image height", 1, ASSET_LIMITS.interchangeSide);
  if (width * height > ASSET_LIMITS.rasterPixels || rgba.length !== width * height * 4) {
    throw new Error("Image pixels are missing or exceed the four-megapixel limit.");
  }
  // Preserve a Canvas buffer's byte offset and avoid copying an already bounded pixel surface.
  const bytes = new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength);
  const surface = new RgbaSurface(width, height, bytes, {
    copy: false,
    maxPixels: ASSET_LIMITS.rasterPixels,
  });
  return ImagePNG.encodeRGBA(surface, {
    filter: "none",
    level: 6,
    maxPixels: ASSET_LIMITS.rasterPixels,
    maxOutputBytes: ASSET_LIMITS.pngBytes,
  });
}

/**
 * Encode a bounded RGBA preview as a portable PNG, scaling only for presentation.
 * @param rgba Exact row-major RGBA8 pixels, including Canvas buffers.
 * @param width Original pixel width.
 * @param height Original pixel height.
 * @param maxEdge Longest displayed edge in pixels, at most 1024.
 * @returns Complete PNG bytes.
 */
export function rgbaPreviewPng(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  maxEdge = 256,
): Uint8Array {
  integer(width, "Preview width", 1, ASSET_LIMITS.rasterPixels);
  integer(height, "Preview height", 1, ASSET_LIMITS.rasterPixels);
  integer(maxEdge, "Preview edge", 1, ASSET_LIMITS.thumbnailEdge);
  // Tall frame atlases fit the raster budget even when they exceed interchange canvas dimensions.
  if (width * height > ASSET_LIMITS.rasterPixels || rgba.length !== width * height * 4) {
    throw new Error("Preview pixels are missing or exceed the four-megapixel limit.");
  }
  // Aspect fitting uses a shared scale on both axes; independent-axis resizing
  // would choose different pixels when the floored dimensions change the aspect ratio.
  // Canvas exposes clamped bytes. Normalize the view without copying pixels so
  // the surface receives its strict Uint8Array contract, retaining any source offset.
  const bytes = new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength);
  const surface = new RgbaSurface(width, height, bytes, {
    copy: false,
    maxPixels: ASSET_LIMITS.rasterPixels,
  }).fitNearest(maxEdge);
  return ImagePNG.encodeRGBA(surface, {
    filter: "none",
    level: 6,
    maxPixels: 1024 * 1024,
  });
}

/** Plot integer lookup values against their logical indexes on a fixed scale shared across edits. */
export function samplePlotPng(
  samples: readonly number[],
  minimum: number,
  maximum: number,
): Uint8Array {
  integer(samples.length, "Plot sample count", 2, 4096);
  integer(minimum, "Plot minimum", -65535, 65534);
  integer(maximum, "Plot maximum", minimum + 1, 65535);
  // oxlint-disable-next-line unicorn/no-array-fill-with-reference-type -- RgbaSurface copies the color into each pixel.
  const surface = new RgbaSurface(360, 144).fill([21, 29, 40, 255]);
  const axis = [135, 155, 175, 255] as const;
  const ink = [97, 217, 207, 255] as const;
  const y = (value: number) => 117 - Math.round(((value - minimum) * 108) / (maximum - minimum));
  surface.line(40, 9, 40, 117, axis);
  surface.line(40, 117, 348, 117, axis);
  surface.drawText(String(maximum), 2, 7, axis);
  surface.drawText(String(minimum), 2, 113, axis);
  if (minimum < 0 && maximum > 0) {
    surface.line(40, y(0), 348, y(0), axis);
    surface.drawText("0", 2, y(0) - 3, axis);
  }
  surface.drawText("0", 40, 126, axis);
  surface.drawText("SAMPLE INDEX", 149, 126, axis);
  const last = String(samples.length - 1);
  surface.drawText(last, 349 - surface.measureText(last).width, 126, axis);
  let lastX = 40;
  let lastY = y(integer(samples[0], "Sample value", minimum, maximum));
  for (let i = 1; i < samples.length; i++) {
    const x = 40 + Math.round((i * 308) / (samples.length - 1));
    const nextY = y(integer(samples[i], "Sample value", minimum, maximum));
    surface.line(lastX, lastY, x, nextY, ink);
    lastX = x;
    lastY = nextY;
  }
  return rgbaNativePng(surface.rgba, surface.width, surface.height);
}

/**
 * Draw bounded min/max PCM buckets without changing the audio used for playback.
 * @param samples Signed source or decoded PCM16 frames.
 * @returns A 256×64 PNG waveform thumbnail.
 */
export function waveformPreviewPng(samples: Int16Array): Uint8Array {
  const width = 256;
  const height = 64;
  const rgba = new Uint8Array(width * height * 4);
  for (let x = 0; x < width; x++) {
    const start = Math.floor((x * samples.length) / width);
    const end = Math.max(start + 1, Math.ceil(((x + 1) * samples.length) / width));
    let low = 0;
    let high = 0;
    for (let index = start; index < Math.min(end, samples.length); index++) {
      low = Math.min(low, samples[index]);
      high = Math.max(high, samples[index]);
    }
    const top = Math.max(0, Math.floor(31 - (high * 30) / 32768));
    const bottom = Math.min(63, Math.ceil(32 - (low * 30) / 32768));
    for (let y = top; y <= bottom; y++) {
      const pixel = (y * width + x) * 4;
      rgba.set([68, 164, 255, 255], pixel);
    }
  }
  return rgbaPreviewPng(rgba, width, height);
}

/**
 * Render one indexed tile to an owned RGBA buffer for a caller-owned PNG writer.
 * @param tile Display-order indexes for one 8×8 tile.
 * @param palette RGBA8 entries in index order.
 * @returns Owned row-major RGBA8 pixels.
 */
export function tileRgba(
  tile: Tile,
  palette: readonly (readonly [number, number, number, number])[],
): Uint8Array {
  if (tile.length !== 8 || tile.some((row) => row.length !== 8)) {
    throw new RangeError("Preview tile must be 8×8.");
  }
  const rgba = new Uint8Array(8 * 8 * 4);
  tile.forEach((row, y) =>
    row.forEach((index, x) => {
      const color = palette[integer(index, `Palette index ${x},${y}`, 0, palette.length - 1)];
      color.forEach((component, channel) => {
        rgba[(y * 8 + x) * 4 + channel] = integer(component, `RGBA channel ${channel}`, 0, 255);
      });
    }),
  );
  return rgba;
}
