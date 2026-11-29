import type { AssetInput } from "@uttori/asm-assets";
import { byteAnchorRegions, encodeScalarArray } from "@uttori/asm-assets/data";

/** Native storage limits and plot settings shared by the assembler and the editor. */
interface WaveLayout {
  count: number;
  /** Native bytes per sample. Words are little-endian. */
  width: 1 | 2;
  minimum: number;
  maximum: number;
  caption: string;
  /** These byte tables use only a few adjacent values within their legal editing range. */
  fitSamples?: boolean;
}

/** The include selects a physical layout so a source edit cannot resize the following ROM data. */
const layouts: Readonly<Record<string, WaveLayout>> = {
  motion: {
    count: 257,
    width: 2,
    minimum: 0,
    maximum: 256,
    caption: "Motion quarter-wave · 257 Q8 magnitudes, one quarter turn",
  },
  boss: {
    count: 246,
    width: 1,
    minimum: 0,
    maximum: 255,
    caption: "Boss quarter-wave · 246 byte magnitudes before the runtime peak",
  },
  reveal: {
    count: 73,
    width: 2,
    minimum: -256,
    maximum: 256,
    caption: "Mode 7 reveal · signed Q8 sine every five degrees, 0°-360°",
  },
  ring: {
    count: 256,
    width: 1,
    minimum: 0,
    maximum: 255,
    caption: "Ring projection and boss quarter-wave · 256 stored byte magnitudes",
  },
  sprite: {
    count: 65,
    width: 2,
    minimum: 0,
    maximum: 256,
    caption: "Sprite effects · 65 Q8 factors over one quarter turn",
  },
  "flight-offset": {
    count: 16,
    width: 1,
    minimum: -128,
    maximum: 127,
    fitSamples: true,
    caption: "World flight · signed displacement in pixels by phase",
  },
  "flight-frame": {
    count: 16,
    width: 1,
    minimum: 0,
    maximum: 2,
    caption: "World flight · frame selector by phase",
  },
  "globe-angle": {
    count: 64,
    width: 1,
    minimum: 0,
    maximum: 255,
    caption: "World-map globe · quarter-turn angle index by row",
  },
  "globe-distance": {
    count: 64,
    width: 1,
    minimum: 0,
    maximum: 255,
    caption: "World-map globe · projected distance by column sample",
  },
  "lich-palette": {
    count: 4,
    width: 1,
    minimum: 0,
    maximum: 255,
    fitSamples: true,
    caption: "Dark Lich · palette ID by cycle step",
  },
  "slime-palette": {
    count: 6,
    width: 1,
    minimum: 0,
    maximum: 255,
    fitSamples: true,
    caption: "Slime ambient pulse · palette ID by cycle step",
  },
};

/** Pack the selected table and retain its logical samples for plotting independently of storage padding. */
export function convertSomWave(source: AssetInput, options: Readonly<Record<string, unknown>>) {
  const table = options.table;
  if (typeof table !== "string" || !Object.hasOwn(layouts, table)) {
    throw new Error(`som.wave requires a table layout from ${Object.keys(layouts).join(", ")}.`);
  }
  if (source.mediaType !== "application/json") {
    throw new Error("som.wave requires a JSON sample array.");
  }
  const { count, width, minimum, maximum, caption, fitSamples } = layouts[table];
  const decoded: unknown = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(source.bytes),
  );
  if (!Array.isArray(decoded) || decoded.length !== count) {
    throw new Error(`Wave table ${table} requires exactly ${count} samples.`);
  }
  const samples = decoded.map((value: unknown, i): number => {
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < minimum ||
      value > maximum
    ) {
      throw new Error(`Wave sample ${i} must be an integer in ${minimum}..${maximum}.`);
    }
    return value;
  });
  const bytes = encodeScalarArray(samples, {
    width,
    endian: "little",
    signed: minimum < 0,
  });
  // A flat cycle still needs two distinct axis ticks, including at the encoding limits.
  const plotMinimum = fitSamples ? Math.min(Math.min(...samples), maximum - 1) : minimum;
  const plotMaximum = fitSamples ? Math.max(Math.max(...samples), plotMinimum + 1) : maximum;
  const regions = byteAnchorRegions(options.anchors, bytes.length);
  return {
    primaryOutput: "table",
    outputs: { table: { bytes, regions } },
    samples,
    minimum: plotMinimum,
    maximum: plotMaximum,
    caption,
  };
}
