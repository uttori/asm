import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";

import {
  readCaptureFileHeader,
  recoverCaptureFile,
  type CaptureFileMetadata,
  type CaptureFileHeader,
} from "./capture-file.js";
import { captureU64 } from "./capture-v2.js";
import {
  verifyDeviceAssetDescriptor,
  verifyDsp1PortDescriptor,
  verifySt018PortDescriptor,
} from "./cartridge-ports.js";

/** Authenticate a companion instruction stream against the parent session, clock window and terminal count. */
export async function verifyCartridgeCompanion(
  chip: "superfx" | "sa1" | "spc700" | "cx4",
  directory: string,
  identity: Pick<CaptureFileMetadata, "romContentSha256" | "producer"> &
    Partial<Pick<CaptureFileHeader, "clock">>,
  boundaries: Record<string, unknown>,
  present: boolean,
  signal?: AbortSignal,
): Promise<void> {
  const session = boundaries[chip + "Session"];
  const through = boundaries[chip + "EventThrough"];
  if (!present && session === undefined && through === undefined) {
    return;
  }
  if (!present || typeof session !== "string") {
    throw new Error(`Incomplete ${chip} companion.`);
  }
  const file = path.join(directory, chip + ".act2");
  const header = await readCaptureFileHeader(file, { signal });
  if (
    header.scope !== `snes.${chip}.instructions` ||
    header.session !== session ||
    header.romContentSha256 !== identity.romContentSha256 ||
    header.producer.id !== identity.producer.id ||
    header.producer.revision !== identity.producer.revision ||
    (identity.clock !== undefined &&
      (identity.clock.numerator !== header.clock.numerator ||
        identity.clock.denominator !== header.clock.denominator))
  ) {
    throw new Error("Cartridge processor companion identity mismatch.");
  }
  const start = isRecord(boundaries.start) ? boundaries.start.masterClock : undefined;
  const end = isRecord(boundaries.end) ? boundaries.end.masterClock : undefined;
  const firstClock = captureU64(start),
    lastClock = captureU64(end);
  if (firstClock > lastClock) {
    throw new Error("Invalid cartridge processor capture clock window.");
  }
  const result = await recoverCaptureFile(
    file,
    (chunk) => {
      // The reader already proves monotone clocks within and between chunks.
      if (
        !("instructions" in chunk) ||
        chunk.scope !== `snes.${chip}.instructions` ||
        BigInt(chunk.instructions[0].cycle) < firstClock ||
        BigInt(chunk.instructions.at(-1)!.cycle) > lastClock
      ) {
        throw new Error("Cartridge instruction outside the parent capture window.");
      }
    },
    { signal },
  );
  if (!result.complete || result.eventThrough !== through) {
    throw new Error("Cartridge processor companion terminal count mismatch.");
  }
}
/** Compatibility entry point for existing GSU-only capture clients. */
export const verifySuperFxCompanion = verifyCartridgeCompanion.bind(undefined, "superfx");
/**
 * Narrow companion JSON to a plain object before reading manifest fields.
 * @param value Parsed JSON root.
 * @returns Whether keyed fields can be read safely.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Stream a companion artifact through SHA-256 without loading oversized files whole.
 * @param file Absolute path to the artifact.
 * @param signal Optional cooperative cancellation.
 * @returns Lowercase hex digest of the file bytes.
 */
const digestFile = async (file: string, signal?: AbortSignal): Promise<string> => {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(file, { signal })) {
    if (!Buffer.isBuffer(bytes)) {
      throw new Error(`Expected binary capture context data in ${path.basename(file)}.`);
    }
    hash.update(bytes);
  }
  return hash.digest("hex");
};

/** Validate recording identity and hash only artifacts needed by the selected consumer. */
const verifyContext = async (
  directory: string,
  identity: Pick<CaptureFileMetadata, "romContentSha256" | "romFileSha256" | "producer">,
  scope: "complete" | "replay",
  signal?: AbortSignal,
): Promise<void> => {
  signal?.throwIfAborted();
  const metadataFile = path.join(directory, "manifest.json");
  const metadataStat = await lstat(metadataFile);
  if (!metadataStat.isFile() || metadataStat.isSymbolicLink() || metadataStat.size > 1048576) {
    throw new Error("Invalid capture context manifest.");
  }
  const manifest: unknown = JSON.parse(await readFile(metadataFile, "utf8"));
  if (!isRecord(manifest)) {
    throw new Error("Invalid capture context manifest.");
  }
  const producer = isRecord(manifest.producer) ? manifest.producer : undefined;
  if (
    manifest.format !== "uttori-capture-context" ||
    manifest.version !== 1 ||
    manifest.romContentSha256 !== identity.romContentSha256 ||
    !isRecord(producer) ||
    producer.id !== identity.producer.id ||
    producer.revision !== identity.producer.revision ||
    !isRecord(manifest.files)
  ) {
    throw new Error("Capture context does not match the supplied recording identity.");
  }
  const nes = manifest.architecture === "65xx.2a03";
  if (
    (nes &&
      (!identity.romFileSha256 ||
        identity.romFileSha256 !== manifest.romFileSha256 ||
        manifest.addressSpace !== "nes.cpu")) ||
    (!nes && identity.romFileSha256 !== undefined)
  ) {
    throw new Error("Capture context requires the matching full iNES image.");
  }
  const files = manifest.files;
  if (nes && manifest.scope !== "nes.2a03.instructions" && manifest.scope !== "nes.cpu-bus-ppu") {
    throw new Error("Invalid NES capture context scope.");
  }
  if (
    scope === "complete" &&
    nes &&
    manifest.scope === "nes.2a03.instructions" &&
    !files["graphics.act2"]
  ) {
    throw new Error("NES instruction context is missing its graphics companion.");
  }

  const replayFiles = [
    "start.bst",
    ...(nes ? ["start-extra.bin", "end-state.bin"] : ["wram-end.bin"]),
    "inputs.bin",
    "identity.txt",
    "machine.json",
    "start-clock.txt",
    "end-clock.txt",
    "boundaries.json",
  ];
  // The native board replays external bytes at exact CPU clocks, independently of the serial pad.
  const hasCheckerInputs = manifest.checkerInputs !== undefined;
  if (hasCheckerInputs) {
    if (
      nes ||
      !isRecord(manifest.checkerInputs) ||
      manifest.checkerInputs.file !== "checker-inputs.bin" ||
      manifest.checkerInputs.rowBytes !== 12
    ) {
      throw new Error("Invalid Checker input descriptor.");
    }
    replayFiles.push("checker-inputs.bin");
  }
  const required = [...replayFiles];
  if (scope === "complete") {
    if (nes) {
      required.push("ram-start.bin", "ram-end.bin");
    } else {
      required.push("wram-start.bin");
    }
  }
  for (const name of required) {
    if (!files[name]) {
      throw new Error(`Capture context is missing ${name}.`);
    }
  }
  for (const [name, artifact] of Object.entries(files)) {
    signal?.throwIfAborted();
    if (
      !/^(?:identity\.txt|machine\.json|start-extra\.bin|end-state\.bin|ram-(?:start|end)\.bin|start\.bst|wram-(?:start|end)\.bin|(?:checker-)?inputs\.bin|device-assets\.bin|(?:dsp1|st018)-ports\.bin|milestones\.jsonl|(?:start|end)-clock\.txt|boundaries\.json|graphics\.act2|(?:superfx|sa1|spc700|cx4)\.act2|screen-\d+\.png)$/.test(
        name,
      )
    ) {
      throw new Error("Invalid capture context artifact descriptor.");
    }
    // Replay opens only its state, inputs, endpoint and identity; imported extras can be removed.
    if (scope === "replay" && !required.includes(name)) {
      continue;
    }
    if (
      !isRecord(artifact) ||
      typeof artifact.bytes !== "number" ||
      !Number.isSafeInteger(artifact.bytes) ||
      artifact.bytes < 0 ||
      typeof artifact.sha256 !== "string" ||
      !/^[\da-f]{64}$/.test(artifact.sha256)
    ) {
      throw new Error("Invalid capture context artifact descriptor.");
    }
    const file = path.join(directory, name),
      stat = await lstat(file);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.size !== artifact.bytes ||
      (name === "start.bst" && (stat.size < 538 || stat.size > 32 * 1048576)) ||
      (name.startsWith("wram-") && (nes || stat.size !== 131072)) ||
      (name.startsWith("ram-") && (!nes || stat.size !== 2048)) ||
      (name === "start-extra.bin" && (!nes || stat.size !== 38)) ||
      (name === "end-state.bin" && (!nes || stat.size < 2048 || stat.size > 32 * 1048576)) ||
      (name === "inputs.bin" && stat.size % 18) ||
      (name === "checker-inputs.bin" && stat.size % 12)
    ) {
      throw new Error(`Capture context artifact size/type mismatch: ${name}.`);
    }
    if ((await digestFile(file, signal)) !== artifact.sha256) {
      throw new Error(`Capture context checksum mismatch: ${name}.`);
    }
  }
  // Check the board declaration after verifying the regular machine.json file and its hash.
  const machine: unknown = JSON.parse(await readFile(path.join(directory, "machine.json"), "utf8"));
  const ports = files["dsp1-ports.bin"];
  const boundaries = manifest.boundaries;
  verifyDsp1PortDescriptor(
    isRecord(machine) ? machine.dsp1Firmware : undefined,
    manifest.scope,
    isRecord(ports) ? ports.bytes : undefined,
    isRecord(boundaries) ? boundaries.dsp1PortRows : undefined,
  );
  const st018 = files["st018-ports.bin"];
  verifySt018PortDescriptor(
    isRecord(machine) ? machine.st018Firmware : undefined,
    manifest.scope,
    isRecord(st018) ? st018.bytes : undefined,
    isRecord(boundaries) ? boundaries.st018PortRows : undefined,
  );
  const assetFile = files["device-assets.bin"];
  verifyDeviceAssetDescriptor(
    manifest.scope,
    isRecord(assetFile) ? assetFile.bytes : undefined,
    isRecord(boundaries) ? boundaries.deviceAssetRows : undefined,
  );
  const checker =
    isRecord(machine) && (machine.checkerInputs === "fixture" || machine.checkerInputs === "panel");
  if (checker !== hasCheckerInputs || checker !== Boolean(files["checker-inputs.bin"])) {
    throw new Error("Checker input evidence does not match the captured board.");
  }
  if (scope === "complete") {
    for (const chip of ["superfx", "sa1", "spc700", "cx4"] as const) {
      const present = Boolean(files[chip + ".act2"]);
      if (
        !present &&
        (!isRecord(boundaries) ||
          (boundaries[chip + "Session"] === undefined &&
            boundaries[chip + "EventThrough"] === undefined))
      ) {
        continue;
      }
      if (nes || manifest.scope !== "snes.65816.instructions" || !isRecord(boundaries)) {
        throw new Error("Unexpected cartridge processor companion.");
      }
      await verifyCartridgeCompanion(chip, directory, identity, boundaries, present, signal);
    }
  }
};

/** Authenticate every companion artifact while its original import is still present. */
export const verifyCaptureContext = (
  directory: string,
  identity: Pick<CaptureFileMetadata, "romContentSha256" | "romFileSha256" | "producer">,
  signal?: AbortSignal,
): Promise<void> => verifyContext(directory, identity, "complete", signal);

/** Authenticate retained replay inputs without requiring disposable graphics or screenshots. */
export const verifyCaptureReplayContext = (
  directory: string,
  identity: Pick<CaptureFileMetadata, "romContentSha256" | "romFileSha256" | "producer">,
  signal?: AbortSignal,
): Promise<void> => verifyContext(directory, identity, "replay", signal);
