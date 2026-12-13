import path from "node:path";

import { canonicalEquals } from "../packages/core/src/canonical-json.js";
import { isRecord, isStringArray } from "../packages/disassembler/src/model/record-shape.js";
import {
  renderSnesRamMapSchema,
  validateSnesRamMap,
} from "../packages/plugin-snes/src/disassembler/ram-map.js";
import { parseSnesAssetIncludeMap } from "../packages/plugin-snes/src/disassembler/source-export.js";
import { validateSnesStructMap } from "../packages/plugin-snes/src/disassembler/struct-map.js";

/** File families selected by their reserved source-directory paths. */
export const sourceProjectMapFamilies = {
  "uttori-source-code": 1,
  "uttori-source-raw": 1,
  "uttori-source-symbols": 1,
  "uttori-asm-snes-ram-map": 1,
  "uttori-asm-snes-ram-map-schema": 1,
  "uttori-asm-snes-struct-map": 1,
  "uttori-snes-asset-includes": 1,
  "secret-of-mana-rom-map": 1,
  "uttori-snes-annotation-report": null,
} as const;

/** Bounds and ownership come from the original ROM and the adopted generation recipe. */
interface MapContext {
  readonly target: string;
  readonly id: string;
  readonly romSha256: string;
  /** Headerless byte length when the source layout passed validation. */
  readonly romSize?: number;
  /** Project-relative native assembly paths represented by archived inline assets. */
  readonly inlinePaths: ReadonlySet<string>;
}

interface MapContract {
  readonly family: keyof typeof sourceProjectMapFamilies;
  /** Source-directory relative reserved filename. */
  readonly name: string;
  readonly read: (bytes: Buffer) => void;
}

/** Parse an array without treating its elements as already verified records. */
function records(input: unknown, location: string): readonly unknown[] {
  if (!Array.isArray(input)) {
    throw new Error(`${location} must be an array.`);
  }
  return input;
}

/** Describe a failing nested JSON object by its position in the document. */
function object(input: unknown, location: string): Record<string, unknown> {
  if (!isRecord(input)) {
    throw new Error(`${location} must be an object.`);
  }
  return input;
}

const integer = (value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;

/** Adapt existing value validators to the bounded file-reader callback. */
const json = (read: (value: unknown) => void) => (bytes: Buffer) =>
  read(JSON.parse(bytes.toString("utf8")));

/** Bind generated map data to the original ROM before using any nested identities or offsets. */
function sourceManifest(value: unknown, format: string, sha: string): Record<string, unknown> {
  const document = object(value, "/");
  if (document.format !== format || document.version !== 1) {
    throw new Error(`Expected ${format} version 1.`);
  }
  if (document.romSha256 !== sha) {
    throw new Error("/romSha256 does not match the project's original ROM.");
  }
  return document;
}

/** Validate the original coverage intervals used to detect withdrawn code. */
function validateCode(value: unknown, context: MapContext): void {
  const { ranges } = sourceManifest(value, "uttori-source-code", context.romSha256);
  let previousEnd = 0;
  for (const [index, input] of records(ranges, "/ranges").entries()) {
    const location = `/ranges/${index}`;
    const range = object(input, location);
    if (
      !integer(range.start, previousEnd) ||
      !integer(range.end, range.start + 1, context.romSize)
    ) {
      throw new Error(
        `${location} must be a non-overlapping, ordered half-open range within the ROM.`,
      );
    }
    previousEnd = range.end;
  }
}

/** Check stable identities used by research rename; distinct symbols may alias one CPU address. */
function validateSymbols(value: unknown, context: MapContext): void {
  const { symbols } = sourceManifest(value, "uttori-source-symbols", context.romSha256);
  const ids = new Set<string>();
  for (const [index, input] of records(symbols, "/symbols").entries()) {
    const location = `/symbols/${index}`;
    const row = object(input, location);
    if (
      typeof row.id !== "string" ||
      !row.id ||
      typeof row.name !== "string" ||
      !row.name ||
      typeof row.addressSpace !== "string" ||
      !row.addressSpace ||
      !integer(row.address) ||
      !isStringArray(row.evidence) ||
      (row.aliases !== undefined && !isStringArray(row.aliases))
    ) {
      throw new Error(`${location} has an invalid name, identity, address or evidence.`);
    }
    if (ids.has(row.id)) {
      throw new Error(`${location}/id duplicates '${row.id}'.`);
    }
    ids.add(row.id);
  }
}

/** The game's table-map decoder reads unsigned little-endian scalars and bit fields. */
function validateRomMap(value: unknown, context: MapContext): void {
  const document = object(value, "/");
  const rom = object(document.rom, "/rom");
  if (
    document.format !== "secret-of-mana-rom-map" ||
    document.schemaVersion !== 1 ||
    rom.sha256 !== context.romSha256 ||
    rom.mapper !== "hirom" ||
    !integer(rom.size, 1, 0x400000) ||
    (context.romSize !== undefined && rom.size !== context.romSize)
  ) {
    throw new Error("Expected Secret of Mana ROM map version 1 for this HiROM original.");
  }
  const ids = new Set<string>();
  for (const [index, input] of records(document.tables, "/tables").entries()) {
    const location = `/tables/${index}`;
    const table = object(input, location);
    const request = object(table.request, `${location}/request`);
    const options = object(request.options, `${location}/request/options`);
    if (
      typeof table.id !== "string" ||
      !table.id ||
      ids.has(table.id) ||
      request.id !== table.id ||
      typeof table.structure !== "string" ||
      !table.structure ||
      request.codecId !== "uttori.asset.struct-array" ||
      request.addressSpace !== "snes.cpu" ||
      options.endian !== "little" ||
      !integer(options.stride, 1, rom.size) ||
      !integer(options.count, 1, rom.size) ||
      !integer(request.sourceOffset, 0, rom.size - 1) ||
      request.address !== 0xc00000 + request.sourceOffset ||
      !integer(request.length, 1, rom.size - request.sourceOffset) ||
      request.length !== options.stride * options.count
    ) {
      throw new Error(
        `${location} has an invalid or duplicate table identity, address or ROM extent.`,
      );
    }
    ids.add(table.id);
    const names = new Set<string>();
    const fields: { start: number; end: number; index: number }[] = [];
    for (const [fieldIndex, inputField] of records(
      options.fields,
      `${location}/request/options/fields`,
    ).entries()) {
      const fieldLocation = `${location}/request/options/fields/${fieldIndex}`;
      const field = object(inputField, fieldLocation);
      if (
        typeof field.name !== "string" ||
        !/^[A-Z_a-z]\w*$/.test(field.name) ||
        ["__proto__", "constructor", "prototype"].includes(field.name) ||
        names.has(field.name)
      ) {
        throw new Error(`${fieldLocation}/name has an invalid or duplicate field name.`);
      }
      names.add(field.name);
      let start: number;
      let bits: number;
      if (field.bitOffset !== undefined) {
        if (
          !integer(field.bitOffset) ||
          !integer(field.bits, 1, 32) ||
          field.offset !== undefined ||
          field.width !== undefined
        ) {
          throw new Error(`${fieldLocation} has an invalid packed field.`);
        }
        start = field.bitOffset;
        bits = field.bits;
      } else {
        if (
          !integer(field.offset, 0, options.stride - 1) ||
          !integer(field.width, 1, 4) ||
          field.bits !== undefined
        ) {
          throw new Error(`${fieldLocation} has an invalid byte field.`);
        }
        start = field.offset * 8;
        bits = field.width * 8;
      }
      if (start + bits > options.stride * 8) {
        throw new Error(`${fieldLocation} extends beyond the record stride.`);
      }
      fields.push({ start, end: start + bits, index: fieldIndex });
    }
    fields.sort((left, right) => left.start - right.start);
    for (let fieldIndex = 1; fieldIndex < fields.length; fieldIndex++) {
      if (fields[fieldIndex - 1].end > fields[fieldIndex].start) {
        throw new Error(
          `${location}/request/options/fields/${fields[fieldIndex].index} overlaps another field.`,
        );
      }
    }
  }
  for (const [index, input] of records(document.landmarks, "/landmarks").entries()) {
    const location = `/landmarks/${index}`;
    const landmark = object(input, location);
    if (
      typeof landmark.id !== "string" ||
      !landmark.id ||
      !integer(landmark.fileOffset, 0, rom.size - 1) ||
      landmark.cpuAddress !== 0xc00000 + landmark.fileOffset
    ) {
      throw new Error(`${location} has an invalid HiROM address.`);
    }
  }
}

/** Return the known paths and their owner validators for a built-in source target. */
export function sourceProjectMapContracts(
  directory: string,
  context: MapContext,
  requireFile: (relative: string) => void,
): readonly MapContract[] {
  if (context.target !== "snes.sfc" && context.target !== "65xx.nes") {
    return [];
  }
  const maps: MapContract[] = [
    {
      family: "uttori-source-code",
      name: "source-code.json",
      read: json((value) => validateCode(value, context)),
    },
    {
      family: "uttori-source-raw",
      name: "source-raw.json",
      read: json((value) => {
        if (sourceManifest(value, "uttori-source-raw", context.romSha256).blockSize !== 0x1000) {
          throw new Error("/blockSize must be 4096 bytes.");
        }
      }),
    },
  ];
  if (context.target === "snes.sfc") {
    maps.push(
      {
        family: "uttori-source-symbols",
        name: "source-symbols.json",
        read: json((value) => validateSymbols(value, context)),
      },
      { family: "uttori-asm-snes-ram-map", name: "ram-map.json", read: json(validateSnesRamMap) },
      {
        family: "uttori-asm-snes-ram-map-schema",
        name: "ram-map.schema.json",
        read: json((value) => {
          if (!canonicalEquals(value, JSON.parse(renderSnesRamMapSchema()))) {
            throw new Error("Generated RAM-map schema differs from the toolchain contract.");
          }
        }),
      },
      {
        family: "uttori-asm-snes-struct-map",
        name: "struct-map.json",
        read: json(validateSnesStructMap),
      },
      {
        family: "uttori-snes-asset-includes",
        name: "asset-includes.json",
        read: (bytes) => {
          const { entries, nativePaths, sourceDefinitions } = parseSnesAssetIncludeMap(bytes);
          for (const name of sourceDefinitions) {
            requireFile(path.posix.join(directory, name));
          }
          for (const entry of entries) {
            if (context.romSize !== undefined && entry.end > context.romSize) {
              throw new Error(
                `Asset include at ROM offset ${entry.start} extends past the original ROM.`,
              );
            }
          }
          // Archived inline assembly lives in the generation payload instead of a checkout file.
          for (const nativePath of nativePaths) {
            const name = path.posix.join(directory, nativePath);
            if (!context.inlinePaths.has(name)) {
              requireFile(name);
            }
          }
        },
      },
      {
        family: "uttori-snes-annotation-report",
        name: "annotation-report.json",
        read: json((value) => {
          for (const [index, row] of records(object(value, "/").issues, "/issues").entries()) {
            if (
              !isRecord(row) ||
              typeof row.id !== "string" ||
              typeof row.reason !== "string" ||
              typeof row.addressSpace !== "string" ||
              !integer(row.address)
            ) {
              throw new Error(`/issues/${index} has an invalid annotation diagnostic.`);
            }
          }
        }),
      },
    );
    if (context.id === "secret-of-mana") {
      for (const name of ["boot-kernel-ram-map.json", "boot-title-ram-map.json"]) {
        maps.push({
          family: "uttori-asm-snes-struct-map",
          name,
          read: json(validateSnesStructMap),
        });
      }
      maps.push({
        family: "secret-of-mana-rom-map",
        name: "rom-map.json",
        read: json((value) => validateRomMap(value, context)),
      });
    }
  }
  return maps;
}
