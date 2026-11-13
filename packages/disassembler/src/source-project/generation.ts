import fs from "node:fs";
import path from "node:path";

import { canonicalJson } from "@uttori/asm-core/canonical-json";

import { sourceContentHash } from "../internal/source-inputs.js";
export { sourceContentHash } from "../internal/source-inputs.js";
import { acquireFileLease } from "../internal/durable-files.js";
import { readSourceBlobs } from "./blobs.js";
import { assertSourceObjectId, assertSourcePath, sourceGit, type SourceRepository } from "./git.js";
import {
  createSourceInputArchiveManifest,
  readSourceInputArchiveManifest,
  readSourceInputSnapshot,
  SOURCE_INPUT_ARCHIVE_FILE,
  SOURCE_INPUT_SNAPSHOT_FILE,
  validateSourceInputArchiveFiles,
} from "./input-snapshot.js";
import { registerSourcePinOwner } from "./pins.js";
import { createSourceScratch } from "./scratch.js";

/** Generated metadata describes the baseline, never a restriction on editing working files. */
export const SOURCE_GENERATION_FILE = ".uttori/generation.json";

/** Small immutable input identities. Large evidence remains in a separately retained private input store. */
export interface SourceGenerationInputs {
  /** Explicit linked generation intent survives Prepare/Preview/Apply before the new configuration is adopted. */
  readonly assembly?: "linked";
  /** Project slug bound into the generation descriptor. */
  readonly project: string;
  /** Original ROM content hash the generation must rebuild. */
  readonly romSha256: string;
  /** Compact evidence snapshot hash included in the generation inputs. */
  readonly evidenceSha256: string;
  /** Selected Git research snapshot hash included in the generation inputs. */
  readonly researchSha256: string;
  /** Portable archive/evidence inventory; absent only from generations created before catalog adoption. */
  readonly captureCatalogSha256?: string;
  /** Resolved plugin toolchain fingerprint recorded with the generation. */
  readonly toolchainSha256: string;
  /** Hash of target-specific generation options affecting admission checks. */
  readonly optionsSha256: string;
}

/** Exact generated or archived bytes, stored as Git blobs without text conversion. */
export interface SourceGenerationFile {
  /** Repository-relative path in the generated or input tree. */
  readonly path: string;
  /** Exact file bytes written to the generation tree without text normalization. */
  readonly bytes: Uint8Array;
  /** When true, the blob is stored with the executable Git mode bit. */
  readonly executable?: boolean;
}

/** Content identity excludes this descriptor, avoiding a self-referential commit or file hash. */
export interface SourceGenerationDescriptor {
  /** Generation metadata discriminator stored at `.uttori/generation.json`. */
  readonly format: "uttori-source-generation";
  /** Compact input identities hashed into the generation descriptor. */
  readonly inputs: SourceGenerationInputs;
  /** Content hash over every payload file listed in the pure generation commit. */
  readonly payloadSha256: string;
  /** Stable generation id distinct from the Git commit hash. */
  readonly id: string;
}

/** A retained candidate can be merged or discarded without relying on reflog expiry. */
export interface SourceGeneration {
  /** Immutable Git commit object containing the pure generation tree. */
  readonly commit: string;
  /** Root tree object id for the generation commit. */
  readonly tree: string;
  /** Candidate or preview ref retaining the generation in this worktree. */
  readonly ref: string;
  /** Parsed descriptor read from the generation metadata file. */
  readonly descriptor: SourceGenerationDescriptor;
}

/** Git modes and blob identities are sufficient to compare the export with an adoption checkpoint. */
export interface SourceGenerationEntry {
  /** Repository-relative path inside the generation commit. */
  readonly path: string;
  /** Git blob mode recorded for the path. */
  readonly mode: "100644" | "100755";
  /** Git blob object id for the file contents. */
  readonly blob: string;
  /** Content hash verified from the blob bytes. */
  readonly sha256: string;
}

/** Accept only the Git blob modes used for generation payload files. */
function isGenerationFileMode(value: string | undefined): value is "100644" | "100755" {
  return value === "100644" || value === "100755";
}

/** Parse one NUL-framed ls-tree record, with size when Git was asked for it. */
function generationTreeEntry(line: string) {
  const tab = line.indexOf("\t");
  const [mode, type, blob, size] = line.slice(0, tab).split(/\s+/);
  const name = line.slice(tab + 1);
  assertSourcePath(name);
  if (type !== "blob" || !isGenerationFileMode(mode)) {
    throw new Error("Pure generations and input archives contain regular files only.");
  }
  return { path: name, mode, blob, size: Number(size) };
}

/** Read direct parents without walking the pure generation or input history. */
async function generationParents(
  repository: SourceRepository,
  commit: string,
  signal?: AbortSignal,
): Promise<string[] | undefined> {
  const result = await sourceGit(repository.root, ["rev-list", "--parents", "-n", "1", commit], {
    signal,
    acceptedCodes: [0, 128],
  });
  const [object, ...parents] = result.stdout.toString("utf8").trim().split(" ");
  return result.code === 0 && object === commit ? parents : undefined;
}

/** A cheap status hint. Preview verifies the payload and the actual Git merge base. */
export async function hasSourceGenerationParent(
  repository: SourceRepository,
  commit: string,
  parent: string,
): Promise<boolean> {
  assertSourceObjectId(commit);
  const parents = await generationParents(repository, commit);
  if (parents?.[0] !== parent) {
    return false;
  }
  if (parents.length === 1) {
    return true;
  }
  // A second parent is reserved for the archive, never a second generation line.
  return (
    parents.length === 2 &&
    (
      await sourceGit(repository.root, [
        "ls-tree",
        "--name-only",
        commit,
        "--",
        SOURCE_INPUT_ARCHIVE_FILE,
      ])
    ).stdout.length > 0
  );
}

/** Match the bound tree and require a root so the archive cannot introduce unrelated history. */
async function matchesArchiveParent(
  repository: SourceRepository,
  commit: string,
  tree: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const result = await sourceGit(
    repository.root,
    ["show", "-s", "--no-notes", "--no-show-signature", "--format=%T%n%P", commit],
    { signal },
  );
  return result.stdout.toString("utf8").trim() === tree;
}

/**
 * Verify pure payload bytes from Git itself, in bounded batches. Reading a descriptor alone would
 * allow a customized source commit to be used accidentally as the next generation's parent.
 */
export async function verifySourceGeneration(
  repository: SourceRepository,
  commit: string,
): Promise<{
  descriptor: SourceGenerationDescriptor;
  files: SourceGenerationEntry[];
  /** Previous pure generation, absent when this is the initial baseline. */
  parent?: string;
  /** Input-only root commit, absent from generations using the inline format. */
  archive?: string;
}> {
  const descriptor = await generationAt(repository, commit);
  const listing = await sourceGit(repository.root, ["ls-tree", "-r", "-z", commit]);
  const entries = listing.stdout
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .map(generationTreeEntry)
    .filter((entry) => entry.path !== SOURCE_GENERATION_FILE)
    .toSorted((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  const files: SourceGenerationEntry[] = [];
  let archiveManifest: Buffer | undefined;
  for (let start = 0; start < entries.length; start += 32) {
    const batch = entries.slice(start, start + 32);
    const blobs = await readSourceBlobs(
      repository,
      batch.map((entry) => entry.blob),
    );
    for (const { path: name, mode, blob } of batch) {
      const bytes = blobs.get(blob)!;
      if (name === SOURCE_INPUT_ARCHIVE_FILE) {
        archiveManifest = bytes;
      }
      files.push({ path: name, mode, blob, sha256: sourceContentHash(bytes) });
    }
  }
  const hash = sourceContentHash(
    canonicalJson(
      files.map((entry) => ({
        path: entry.path,
        executable: entry.mode === "100755",
        sha256: entry.sha256,
      })),
    ),
  );
  // oxlint-disable-next-line security/detect-possible-timing-attacks
  if (hash !== descriptor.payloadSha256) {
    throw new Error(
      "Pure generation payload differs from its descriptor. Do not use edited source as a generation parent.",
    );
  }
  const parents = await generationParents(repository, commit);
  if (!parents || parents.length > (archiveManifest ? 2 : 1)) {
    throw new Error("Invalid pure generation ancestry.");
  }
  if (!archiveManifest) {
    return { descriptor, files, parent: parents[0] };
  }
  const archive = parents.at(-1);
  const archiveTree = readSourceInputArchiveManifest(archiveManifest);
  if (
    files.some((file) => file.path === SOURCE_INPUT_SNAPSHOT_FILE) ||
    !archive ||
    !(await matchesArchiveParent(repository, archive, archiveTree))
  ) {
    throw new Error("Generation input archive parent does not match its manifest.");
  }
  return { descriptor, files, parent: parents.length === 2 ? parents[0] : undefined, archive };
}

/** Recover historical input bytes from Git without writing them over working files. */
export async function readSourceGenerationInputs(
  repository: SourceRepository,
  commit: string,
): Promise<readonly SourceGenerationFile[]> {
  const { files, archive } = await verifySourceGeneration(repository, commit);
  if (!archive) {
    const snapshot = files.find((file) => file.path === SOURCE_INPUT_SNAPSHOT_FILE);
    if (!snapshot) {
      return [];
    }
    const blobs = await readSourceBlobs(repository, [snapshot.blob]);
    return readSourceInputSnapshot(blobs.get(snapshot.blob)!);
  }
  const listing = await sourceGit(repository.root, ["ls-tree", "-r", "-l", "-z", archive]);
  const entries = listing.stdout
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .map(generationTreeEntry);
  validateSourceInputArchiveFiles(
    entries.map((entry) => ({
      path: entry.path,
      size: entry.size,
      executable: entry.mode === "100755",
    })),
  );
  const blobs = await readSourceBlobs(
    repository,
    entries.map((entry) => entry.blob),
  );
  return entries.map((entry) => ({ path: entry.path, bytes: blobs.get(entry.blob)! }));
}

/** Each worktree owns its pins even when another worktree prepares the identical immutable commit. */
export function sourceCandidateRef(repository: SourceRepository, commit: string): string {
  assertSourceObjectId(commit);
  return `refs/uttori/candidates/${sourceContentHash(repository.gitDirectory).slice(0, 24)}-${commit}`;
}

/** Retain an immutable generation per worktree until preparation supersedes it or a merge accepts it. */
export async function pinSourceCandidate(
  repository: SourceRepository,
  commit: string,
  signal?: AbortSignal,
): Promise<string> {
  const ref = sourceCandidateRef(repository, commit);
  await registerSourcePinOwner(repository);
  fs.mkdirSync(repository.stateDirectory, { recursive: true });
  const lease = acquireFileLease(path.join(repository.stateDirectory, "candidate.lock"));
  try {
    const refs = (
      await sourceGit(
        repository.root,
        ["for-each-ref", "--format=%(refname)", "refs/uttori/candidates/"],
        { signal },
      )
    ).stdout
      .toString("utf8")
      .split("\n");
    if (refs.includes(ref)) {
      const pinned = (await sourceGit(repository.root, ["rev-parse", ref], { signal })).stdout
        .toString()
        .trim();
      if (pinned !== commit) {
        throw new Error("Candidate ref changed outside the source workflow.");
      }
      return ref;
    }
    await sourceGit(
      repository.root,
      ["update-ref", "--no-deref", ref, commit, "0".repeat(commit.length)],
      {
        signal,
      },
    );
    return ref;
  } finally {
    lease.release();
  }
}

/** Narrow parsed JSON to a plain object record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Accept lowercase hex SHA-256 digests. */
function isSha256(value: unknown): value is string {
  return typeof value === "string" && /^[\da-f]{64}$/.test(value);
}

/** Validate the compact generation input identity object. */
function isGenerationInputs(value: unknown): value is SourceGenerationInputs {
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value.project === "string" &&
    /^[\w.-]+$/.test(value.project) &&
    isSha256(value.romSha256) &&
    isSha256(value.evidenceSha256) &&
    isSha256(value.researchSha256) &&
    isSha256(value.toolchainSha256) &&
    isSha256(value.optionsSha256) &&
    (value.assembly === undefined || value.assembly === "linked") &&
    (value.captureCatalogSha256 === undefined || isSha256(value.captureCatalogSha256))
  );
}

/** Validate all externally loaded identity fields before using a descriptor for ancestry selection. */
export function parseSourceGeneration(value: unknown): SourceGenerationDescriptor {
  if (!isRecord(value)) {
    throw new Error("Invalid source generation descriptor.");
  }
  const inputs = value.inputs;
  const project = isRecord(inputs) ? inputs.project : undefined;
  if (
    value.format !== "uttori-source-generation" ||
    !isRecord(inputs) ||
    typeof project !== "string" ||
    !/^[\w.-]+$/.test(project)
  ) {
    throw new Error("Invalid source generation descriptor.");
  }
  const payloadSha256 = value.payloadSha256;
  const id = value.id;
  if (!isGenerationInputs(inputs) || !isSha256(payloadSha256) || !isSha256(id)) {
    throw new Error("Invalid source generation content identity.");
  }
  if (sourceContentHash(canonicalJson({ inputs, payloadSha256 })) !== id) {
    throw new Error("Source generation descriptor identity mismatch.");
  }
  return { format: "uttori-source-generation", inputs, payloadSha256, id };
}

/** Read generation metadata from an immutable commit, never the edited worktree. */
export async function generationAt(
  repository: SourceRepository,
  commit: string,
): Promise<SourceGenerationDescriptor> {
  assertSourceObjectId(commit);
  const result = await sourceGit(repository.root, ["show", `${commit}:${SOURCE_GENERATION_FILE}`]);
  return parseSourceGeneration(JSON.parse(result.stdout.toString("utf8")));
}

/** Store exact files through an isolated index shared by the archive and generated trees. */
async function writeGenerationTree(
  repository: SourceRepository,
  scratchDirectory: string,
  payload: readonly SourceGenerationFile[],
  signal?: AbortSignal,
): Promise<string> {
  const gitOptions = { indexFile: path.join(scratchDirectory, "index"), signal };
  const blobsDirectory = path.join(scratchDirectory, "blobs");
  await sourceGit(repository.root, ["read-tree", "--empty"], gitOptions);
  if (!payload.length) {
    return (await sourceGit(repository.root, ["write-tree"], gitOptions)).stdout
      .toString("utf8")
      .trim();
  }
  // Batch raw blobs through Git to avoid a subprocess per exported asset. Numeric temporary
  // names avoid path quoting ambiguity; --no-filters keeps repository attributes out of G1.
  fs.mkdirSync(blobsDirectory, { recursive: true });
  for (let index = 0; index < payload.length; index++) {
    signal?.throwIfAborted();
    fs.writeFileSync(path.join(blobsDirectory, String(index)), payload[index].bytes);
  }
  const blobs = (
    await sourceGit(
      blobsDirectory,
      [
        `--git-dir=${repository.gitDirectory}`,
        "hash-object",
        "-w",
        "--no-filters",
        "--stdin-paths",
      ],
      {
        ...gitOptions,
        input: payload.map((_, index) => `${index}\n`).join(""),
      },
    )
  ).stdout
    .toString("utf8")
    .trim()
    .split("\n");
  if (blobs.length !== payload.length) {
    throw new Error("Git returned an incomplete generation blob inventory.");
  }
  const entries = payload.map((file, index) => {
    const blob = blobs[index];
    assertSourceObjectId(blob);
    const mode = file.executable ? "100755" : "100644";
    return `${mode} ${blob}\t${file.path}\0`;
  });
  await sourceGit(repository.root, ["update-index", "-z", "--index-info"], {
    ...gitOptions,
    input: entries.join(""),
  });
  return (await sourceGit(repository.root, ["write-tree"], gitOptions)).stdout
    .toString("utf8")
    .trim();
}

/**
 * Write a pure generation using an alternate index. The user's files and staging area are never
 * checked out or changed. The renderer must finish pure-ROM validation before calling this function.
 */
export async function retainSourceGeneration(
  repository: SourceRepository,
  options: {
    readonly files: readonly SourceGenerationFile[];
    readonly inputs: SourceGenerationInputs;
    /** Exact inputs retained outside the generated tree. Omit for payload-only callers. */
    readonly inputFiles?: readonly SourceGenerationFile[];
    readonly parent?: string;
    readonly signal?: AbortSignal;
  },
): Promise<SourceGeneration> {
  if (options.parent) {
    assertSourceObjectId(options.parent);
    const { descriptor: prior } = await verifySourceGeneration(repository, options.parent);
    if (
      prior.inputs.project !== options.inputs.project ||
      prior.inputs.romSha256 !== options.inputs.romSha256
    ) {
      throw new Error("A generation parent must belong to the same project and original ROM.");
    }
  }
  const names = new Set<string>();
  const files = [...options.files].toSorted((a, b) =>
    Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)),
  );
  for (const file of files) {
    assertSourcePath(file.path);
    const normalized = file.path.normalize("NFC").toLowerCase();
    if (
      names.has(normalized) ||
      normalized === SOURCE_GENERATION_FILE ||
      normalized === SOURCE_INPUT_ARCHIVE_FILE
    ) {
      throw new Error(`Duplicate or reserved generation path: ${file.path}`);
    }
    names.add(normalized);
  }
  if (options.inputFiles && names.has(SOURCE_INPUT_SNAPSHOT_FILE)) {
    throw new Error("A Git-backed input archive cannot include an inline input snapshot.");
  }
  fs.mkdirSync(repository.stateDirectory, { recursive: true });
  const scratch = createSourceScratch(repository, "generation");
  const gitOptions = { signal: options.signal };
  try {
    let archiveTree: string | undefined;
    if (options.inputFiles) {
      validateSourceInputArchiveFiles(
        options.inputFiles.map((file) => ({
          path: file.path,
          size: file.bytes.length,
          executable: file.executable,
        })),
      );
      archiveTree = await writeGenerationTree(
        repository,
        scratch.directory,
        options.inputFiles,
        options.signal,
      );
      files.push(createSourceInputArchiveManifest(archiveTree));
      files.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
    }
    const payloadSha256 = sourceContentHash(
      canonicalJson(
        files.map((file) => ({
          path: file.path,
          executable: file.executable ?? false,
          sha256: sourceContentHash(file.bytes),
        })),
      ),
    );
    const descriptor = parseSourceGeneration({
      format: "uttori-source-generation",
      inputs: options.inputs,
      payloadSha256,
      id: sourceContentHash(canonicalJson({ inputs: options.inputs, payloadSha256 })),
    });
    if (options.parent && (await generationAt(repository, options.parent)).id === descriptor.id) {
      const tree = (
        await sourceGit(repository.root, ["rev-parse", `${options.parent}^{tree}`])
      ).stdout
        .toString("utf8")
        .trim();
      const ref = await pinSourceCandidate(repository, options.parent, options.signal);
      return { commit: options.parent, tree, ref, descriptor };
    }
    const tree = await writeGenerationTree(
      repository,
      scratch.directory,
      [...files, { path: SOURCE_GENERATION_FILE, bytes: Buffer.from(canonicalJson(descriptor)) }],
      options.signal,
    );
    const parents = options.parent ? ["-p", options.parent] : [];
    // Repeated preparation can begin from the same accepted parent while the user edits. Reuse
    // matching retained output rather than adding timestamp-only commits for identical inputs.
    const matching = await sourceGit(
      repository.root,
      [
        "log",
        "--all",
        "--format=%H",
        "--fixed-strings",
        `--grep=Uttori-Generation: ${descriptor.id}`,
      ],
      gitOptions,
    );
    for (const existing of matching.stdout.toString("utf8").trim().split("\n").filter(Boolean)) {
      const ancestry = await generationParents(repository, existing, options.signal);
      if (
        !ancestry ||
        ancestry.length !== Number(Boolean(options.parent)) + Number(Boolean(archiveTree))
      ) {
        continue;
      }
      if (options.parent && ancestry[0] !== options.parent) {
        continue;
      }
      const existingTree = (
        await sourceGit(repository.root, ["rev-parse", `${existing}^{tree}`], gitOptions)
      ).stdout
        .toString("utf8")
        .trim();
      if (
        existingTree === tree &&
        (!archiveTree ||
          (await matchesArchiveParent(repository, ancestry.at(-1)!, archiveTree, options.signal)))
      ) {
        const ref = await pinSourceCandidate(repository, existing, options.signal);
        return { commit: existing, tree, ref, descriptor };
      }
    }
    if (archiveTree) {
      // Only the previous generation participates in the output lineage. The independent
      // root keeps the input tree reachable through clones without merging its files.
      const archive = (
        await sourceGit(repository.root, ["commit-tree", archiveTree], {
          ...gitOptions,
          input: "Archive generation inputs\n",
        })
      ).stdout
        .toString("utf8")
        .trim();
      assertSourceObjectId(archive);
      parents.push("-p", archive);
    }
    const commit = (
      await sourceGit(repository.root, ["commit-tree", tree, ...parents], {
        ...gitOptions,
        input: `Generate ${options.inputs.project}\n\nUttori-Generation: ${descriptor.id}\n`,
      })
    ).stdout
      .toString("utf8")
      .trim();
    const ref = await pinSourceCandidate(repository, commit, options.signal);
    return { commit, tree, ref, descriptor };
  } finally {
    scratch.dispose();
  }
}

/** Find the accepted pure parent in ordinary source ancestry; a descriptor alone is not a GC root. */
export async function acceptedSourceGeneration(
  repository: SourceRepository,
  sourceCommit: string,
): Promise<string> {
  const current = await generationAt(repository, sourceCommit);
  const result = await sourceGit(repository.root, [
    "log",
    sourceCommit,
    "--format=%H",
    "--fixed-strings",
    `--grep=Uttori-Generation: ${current.id}`,
  ]);
  for (const candidate of result.stdout.toString("utf8").trim().split("\n").filter(Boolean)) {
    const { descriptor } = await verifySourceGeneration(repository, candidate);
    if (descriptor.id === current.id) {
      return candidate;
    }
  }
  throw new Error(
    "The accepted generation is missing from source ancestry. Restore the full merge history before regenerating.",
  );
}
