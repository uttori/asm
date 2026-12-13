import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";

export const sourceProjectEvidenceFamilies = {
  "uttori-capture-context": 1,
  "som-capture-instruction-jsonl": null,
  "som-event-scene-research": 1,
} as const;

interface EvidenceCheck {
  family: keyof typeof sourceProjectEvidenceFamilies;
  schemaVersion: 1 | null;
  paths: readonly string[];
  status: "validated" | "failed" | "absent";
  validatedPaths?: readonly string[];
  records?: number;
  error?: string;
  reason?: string;
}

const MiB = 1024 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });
const jsonlSchema = "absolute-clock,address,bytes,[a,x,y,s,d,db,pb,pc,p,e]; JSON arrays with LF";
const contextPath = "research/captures/water-seed/context-manifest.json";
const primaryPath = "research/captures/water-seed/primary-evidence.json.gz";
const instructionPath = "research/post-playthrough-batch-06/cleanup-instructions.jsonl.gz";
const cleanupPath = "research/post-playthrough-batch-06/cleanup.json";

function requireValid(condition: unknown, error: string): asserts condition {
  if (!condition) {
    throw new Error(error);
  }
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const array = (value: unknown): value is readonly unknown[] => Array.isArray(value);
const unsigned = (value: unknown, max = Number.MAX_SAFE_INTEGER): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;
const sha = (value: unknown): value is string =>
  typeof value === "string" && /^[\da-f]{64}$/.test(value);
const clock = (value: unknown): value is string =>
  typeof value === "string" &&
  /^(0|[1-9]\d{0,19})$/.test(value) &&
  BigInt(value) <= 0xffffffffffffffffn;

/** Enforce a read budget before opening a selected artifact. Provenance paths inside it are data. */
function readEvidence(root: string, name: string, maxBytes: number): Buffer {
  const file = path.join(root, name);
  const info = fs.lstatSync(file);
  requireValid(
    info.isFile() && fs.realpathSync(file) === file,
    `Expected a regular file at ${name}.`,
  );
  requireValid(info.size <= maxBytes, `${name} exceeds its ${maxBytes}-byte read budget.`);
  return fs.readFileSync(file);
}

/** Validate a tracked copy of the companion manifest without opening its recorded sidecars. */
function validateContext(value: unknown, romSha256: string): number {
  requireValid(
    record(value) &&
      value.format === "uttori-capture-context" &&
      value.version === 1 &&
      value.romContentSha256 === romSha256 &&
      value.architecture === "snes.65816" &&
      value.addressSpace === "snes.cpu" &&
      value.scope === "snes.65816.instructions" &&
      typeof value.archive === "string" &&
      /^[^\0/\\]+\.act2$/.test(value.archive) &&
      record(value.producer) &&
      typeof value.producer.id === "string" &&
      value.producer.id.length > 0 &&
      typeof value.producer.revision === "string" &&
      value.producer.revision.length > 0,
    "Invalid SNES capture context identity or project ROM hash.",
  );
  requireValid(record(value.boundaries), "Invalid capture boundaries.");
  const { start, end, session } = value.boundaries;
  requireValid(
    typeof session === "string" && /^[\da-f]{32}$/.test(session),
    "Invalid capture boundary session.",
  );
  requireValid(record(start) && record(end), "Missing start or end capture boundary.");
  for (const name of ["masterClock", "relativeClock", "instructionOrdinal", "eventThrough"]) {
    const first = start[name];
    const last = end[name];
    requireValid(
      clock(first) && clock(last) && BigInt(first) <= BigInt(last),
      `Invalid capture boundary ${name}.`,
    );
  }
  requireValid(
    unsigned(start.pc, 0xffffff) && unsigned(end.pc, 0xffffff),
    "Invalid capture boundary PC.",
  );
  requireValid(
    record(value.files) && Object.hasOwn(value.files, "boundaries.json"),
    "Missing capture file descriptors.",
  );
  const descriptors = Object.entries(value.files);
  for (const [name, descriptor] of descriptors) {
    requireValid(
      /^[\w-]+\.[\w-]+$/.test(name) &&
        record(descriptor) &&
        unsigned(descriptor.bytes) &&
        sha(descriptor.sha256),
      `Invalid capture file descriptor: files[${JSON.stringify(name)}].`,
    );
  }
  return descriptors.length;
}

const registerMaxima = [0xffff, 0xffff, 0xffff, 0xffff, 0xffff, 0xff, 0xff, 0xffff, 0xff, 1];
const registers = ["a", "x", "y", "s", "d", "db", "pb", "pc", "p", "e"];
const instructionBytes = (value: unknown): boolean =>
  array(value) &&
  value.length >= 1 &&
  value.length <= 4 &&
  value.every((byte) => unsigned(byte, 255));

/** Each row represents one fetched 65816 instruction and ten register values in writer order. */
function validateInstructionStream(root: string): number {
  const summary: unknown = JSON.parse(decoder.decode(readEvidence(root, cleanupPath, MiB)));
  requireValid(
    record(summary) && record(summary.instructionStream),
    `Missing ${cleanupPath}#/instructionStream.`,
  );
  const { schema, rows, sha256 } = summary.instructionStream;
  requireValid(
    schema === jsonlSchema && unsigned(rows) && rows > 0 && sha(sha256),
    `Invalid ${cleanupPath}#/instructionStream descriptor.`,
  );
  const bytes = gunzipSync(readEvidence(root, instructionPath, MiB), { maxOutputLength: MiB });
  const data = decoder.decode(bytes);
  requireValid(
    data.endsWith("\n") && !data.includes("\r"),
    `${instructionPath} requires LF-terminated rows.`,
  );
  const lines = data.slice(0, -1).split("\n");
  let earlierClock = -1n;
  for (const [index, line] of lines.entries()) {
    const location = `${instructionPath}:${index + 1}`;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      throw new Error(`Invalid JSON row at ${location}.`);
    }
    requireValid(array(row) && row.length === 4, `Invalid instruction tuple at ${location}.`);
    const [absoluteClock, address, opcodes, state] = row;
    requireValid(
      clock(absoluteClock) &&
        BigInt(absoluteClock) > earlierClock &&
        unsigned(address, 0xffffff) &&
        instructionBytes(opcodes) &&
        array(state) &&
        state.length === registerMaxima.length &&
        registerMaxima.every((max, slot) => unsigned(state[slot], max)),
      `Invalid instruction fields or clock order at ${location}.`,
    );
    earlierClock = BigInt(absoluteClock);
  }
  requireValid(
    lines.length === rows,
    `${instructionPath} row count disagrees with ${cleanupPath}.`,
  );
  requireValid(
    createHash("sha256").update(bytes).digest("hex") === sha256,
    `${instructionPath} checksum disagrees with ${cleanupPath}.`,
  );
  return lines.length;
}

/** All retained scene streams share this instruction snapshot, including their optional next row. */
function isSnapshot(value: unknown): value is Record<string, unknown> {
  return (
    record(value) &&
    clock(value.sequence) &&
    typeof value.pc === "string" &&
    /^\$[\da-f]{6}$/i.test(value.pc) &&
    typeof value.seconds === "number" &&
    Number.isFinite(value.seconds) &&
    value.seconds >= 0 &&
    instructionBytes(value.bytes) &&
    isRegisterState(value.state)
  );
}

function isRegisterState(value: unknown): boolean {
  return (
    record(value) && registers.every((name, index) => unsigned(value[name], registerMaxima[index]))
  );
}

/** Validate the retained collector's scope, row snapshots and counters without replaying the capture. */
function validatePrimaryEvidence(value: unknown, romSha256: string): number {
  requireValid(
    record(value) &&
      value.format === "som-event-scene-research" &&
      value.version === 1 &&
      value.romSha256 === romSha256 &&
      record(value.header) &&
      value.header.romContentSha256 === romSha256 &&
      record(value.recovery) &&
      value.recovery.complete === true &&
      unsigned(value.eventCount) &&
      value.eventCount > 0 &&
      record(value.codeVerification) &&
      value.codeVerification.mismatches === 0 &&
      record(value.retention) &&
      value.retention.truncated === false &&
      record(value.retention.rows) &&
      unsigned(value.retention.rowLimitPerStream),
    "Invalid complete scene evidence header, project ROM hash or retention descriptor.",
  );
  requireValid(
    isSnapshot(value.first) && isSnapshot(value.last),
    "Invalid retained scene boundaries.",
  );
  const { romObservations, otherObservations } = value.codeVerification;
  requireValid(
    unsigned(romObservations) &&
      unsigned(otherObservations) &&
      romObservations + otherObservations === value.eventCount &&
      clock(value.recovery.chunkThrough) &&
      clock(value.recovery.eventThrough) &&
      BigInt(value.recovery.eventThrough) >= BigInt(value.eventCount),
    "Scene observation counts or capture boundaries disagree.",
  );
  const counted = ["probes", "writes", "reads", "pointerEvidence"];
  let records = 0;
  for (const name of [...counted, "scriptReads", "otherCode"]) {
    const rows = value[name];
    requireValid(array(rows), `Invalid retained scene stream at /${name}.`);
    if (counted.includes(name)) {
      requireValid(
        value.retention.rows[name] === rows.length &&
          rows.length <= value.retention.rowLimitPerStream,
        `Invalid retained count or limit at /retention/rows/${name}.`,
      );
    }
    for (const [index, row] of rows.entries()) {
      requireValid(isSnapshot(row), `Invalid instruction snapshot at /${name}/${index}.`);
      requireValid(
        row.next === undefined || isSnapshot(row.next),
        `Invalid instruction snapshot at /${name}/${index}/next.`,
      );
    }
    records += rows.length;
  }
  return records;
}

/** Dispatch the explicitly registered SoM artifacts once. Other retained evidence is out of scope. */
export function validateSourceProjectEvidence(
  root: string,
  project: { readonly id: string; readonly romSha256: string },
): EvidenceCheck[] {
  if (project.id !== "secret-of-mana") {
    return [];
  }
  const check = (
    family: EvidenceCheck["family"],
    file: string,
    reason: string,
    read: () => number,
    companion?: string,
  ): EvidenceCheck => {
    const base = {
      family,
      schemaVersion: sourceProjectEvidenceFamilies[family],
      paths: companion ? [file, companion] : [file],
    };
    try {
      if (
        !base.paths.some((name) => fs.lstatSync(path.join(root, name), { throwIfNoEntry: false }))
      ) {
        return { ...base, status: "absent" };
      }
      return { ...base, status: "validated", validatedPaths: [file], records: read(), reason };
    } catch (error) {
      return {
        ...base,
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };
  return [
    check(
      "uttori-capture-context",
      contextPath,
      "Checked the manifest copy and declared hashes. Sidecar bytes and archive matching require the capture verifier.",
      () =>
        validateContext(
          JSON.parse(decoder.decode(readEvidence(root, contextPath, MiB))),
          project.romSha256,
        ),
    ),
    check(
      "som-capture-instruction-jsonl",
      instructionPath,
      "Checked decoded row shapes, clock order, count and checksum against the receipt. ROM instruction semantics require the research verifier.",
      () => validateInstructionStream(root),
      cleanupPath,
    ),
    check(
      "som-event-scene-research",
      primaryPath,
      "Checked the complete collector header, common row snapshots and retention counts. Scene-specific payloads and ROM semantics require the research verifier.",
      () => {
        // The compressed archive is bounded separately from its decoded JSON to reject excessive expansion.
        const bytes = gunzipSync(readEvidence(root, primaryPath, MiB), {
          maxOutputLength: 16 * MiB,
        });
        return validatePrimaryEvidence(JSON.parse(decoder.decode(bytes)), project.romSha256);
      },
    ),
  ];
}
