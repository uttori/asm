import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";

import type { CaptureFileMetadata } from "./capture-file.js";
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
  const required = [...replayFiles];
  if (scope === "complete") {
    if (nes) required.push("ram-start.bin", "ram-end.bin");
    else required.push("wram-start.bin");
  }
  for (const name of required) {
    if (!files[name]) {
      throw new Error(`Capture context is missing ${name}.`);
    }
  }
  for (const [name, artifact] of Object.entries(files)) {
    signal?.throwIfAborted();
    if (
      !/^(?:identity\.txt|machine\.json|start-extra\.bin|end-state\.bin|ram-(?:start|end)\.bin|start\.bst|wram-(?:start|end)\.bin|inputs\.bin|milestones\.jsonl|(?:start|end)-clock\.txt|boundaries\.json|graphics\.act2|screen-\d+\.png)$/.test(
        name,
      )
    ) {
      throw new Error("Invalid capture context artifact descriptor.");
    }
    // Replay opens only its state, inputs, endpoint and identity; imported extras can be removed.
    if (scope === "replay" && !required.includes(name)) continue;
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
      (name === "inputs.bin" && stat.size % 18)
    ) {
      throw new Error(`Capture context artifact size/type mismatch: ${name}.`);
    }
    if ((await digestFile(file, signal)) !== artifact.sha256) {
      throw new Error(`Capture context checksum mismatch: ${name}.`);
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
