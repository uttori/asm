import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { canonicalJson } from "@uttori/asm-core/canonical-json";

import { acquireFileLease, durableReplace } from "../internal/durable-files.js";
import { SourceOperationError } from "./errors.js";
import {
  acceptedSourceGeneration,
  generationAt,
  sourceContentHash,
  sourceCandidateRef,
  SOURCE_GENERATION_FILE,
  verifySourceGeneration,
  type SourceGeneration,
  type SourceGenerationFile,
} from "./generation.js";
import {
  assertNoSourceOperation,
  assertSourceCheckpoint,
  assertSourceObjectId,
  assertSourcePath,
  acquireSourceOperationLease,
  sourceGit,
  sourceStatus,
  type SourceRepository,
} from "./git.js";
import { registerSourcePinOwner } from "./pins.js";
import { SourceSnapshotIndex } from "./snapshot-index.js";

/** Preview describes saved working files, including unstaged edits, without changing Git's real index. */
export interface SourceMergePreview {
  /** Commit at HEAD when the preview was rendered. */
  readonly head: string;
  /** Git tree of the saved working files plus overlays, written through a private index. */
  readonly sourceTree: string;
  /** Pure generation commit proposed for merging. */
  readonly candidate: string;
  /** Accepted generation commit in HEAD's ancestry and first parent of a new candidate. */
  readonly base: string;
  /** Merged tree; equals `sourceTree` when the candidate is already the accepted generation. */
  readonly resultTree: string;
  /** Repository-relative paths Git reported as conflicted; empty for a clean merge. */
  readonly conflicts: readonly string[];
  /** Git's full diagnostic stream includes nontext conflicts that have no conflict markers. */
  readonly messages: string;
  /** One retained preview per worktree; replacing this ref releases the previous preview snapshot. */
  readonly ref?: string;
}

/** Verification belongs to an exact staged tree and matching binary/debug-map pair. */
export interface SourceBuildVerification {
  /** SHA-256 of the built binary. */
  readonly outputSha256: string;
  /** SHA-256 of the debug map published with that binary. */
  readonly debugMapSha256: string;
  /** SHA-256 identity of the plugin toolchain that produced the pair. */
  readonly toolchainSha256: string;
  /** Human-readable checks performed; must be non-empty to be accepted. */
  readonly checks: readonly string[];
}

/** Worktree-local recovery hints. Native Git state remains authoritative after terminal operations. */
export interface SourceMergeJournal {
  /** Journal format discriminator. */
  readonly format: "uttori-source-merge";
  /** Random identifier for one merge operation. */
  readonly id: string;
  /** Whether the operation adopts an existing export or merges a regeneration. */
  readonly kind: "adopt" | "regenerate";
  /** Checkpoint commit at HEAD before Git started the merge. */
  readonly before: string;
  /** Pure generation commit being merged. */
  readonly candidate: string;
  /** Candidate pin under `refs/uttori/candidates/` that retains `candidate`. */
  readonly candidateRef: string;
  /** Full `refs/heads/` name of the branch the merge started on. */
  readonly branch: string;
  /** Saved checkout tree and original staging for a combined, conflict-free Apply. */
  readonly reviewed?: {
    readonly sourceTree: string;
    readonly indexTree: string;
    readonly resultTree: string;
  };
  /** Legacy catalog saved by native autostash and staged from the exact reviewed working tree. */
  readonly catalog?: { readonly path: string; readonly tree: string };
  /** Staged tree that passed build verification; absent until validation succeeds. */
  readonly validatedTree?: string;
  /** Build verification recorded for `validatedTree`. */
  readonly verification?: SourceBuildVerification;
}

/** A journal never reports a terminal commit as verified unless its exact tree was checked. */
export interface SourceMergeStatus {
  /**
   * Reconciled state: `idle` without a journal or after completion on another branch, `merging`
   * while Git's merge of the candidate is pending, `checkpoint` when HEAD is still the pre-merge
   * commit, `committed`/`verified` once the candidate is in HEAD's ancestry, and `diverged` when
   * Git state no longer matches the journal.
   */
  readonly phase: "idle" | "merging" | "checkpoint" | "committed" | "verified" | "diverged";
  /** Commit at HEAD when the status was read. */
  readonly head: string;
  /** Paths with unmerged index entries, including binary and delete conflicts. */
  readonly conflicts: readonly string[];
  /** True when Apply stopped after recording the original staging and can restore it. */
  readonly restoreStaging?: boolean;
  /** Recovery journal; omitted whenever the phase is `idle`. */
  readonly journal?: SourceMergeJournal;
}

/** Worktree-local path of the merge recovery journal. */
const journalFile = (repository: SourceRepository): string =>
  path.join(repository.stateDirectory, "merge.json");

/**
 * Prepare one replacement proposal while excluding source publication and merge operations.
 * The renderer must verify original-ROM equality before resolving. Rendering failure or cancellation
 * before replacement keeps previous candidates and previews. Replacement commits one Git ref
 * transaction; once published, its proposal remains retained even if the host is interrupted.
 */
export async function prepareSourceGeneration<T extends { readonly generation: SourceGeneration }>(
  repository: SourceRepository,
  render: () => Promise<T>,
  signal?: AbortSignal,
  overlays: readonly SourceGenerationFile[] = [],
): Promise<T & { readonly previewRetained: boolean }> {
  signal?.throwIfAborted();
  const lease = acquireSourceOperationLease(repository);
  try {
    assertNoSourceOperation(repository);
    const status = await sourceMergeStatus(repository);
    if (["merging", "diverged"].includes(status.phase) || status.restoreStaging) {
      throw new Error(
        "Finish or resolve the pending regeneration before preparing its replacement.",
      );
    }
    // Committed generations are already retained by source ancestry. Later authoring commits
    // can invalidate an old build receipt without requiring another temporary candidate pin.
    const prepared = await render();
    signal?.throwIfAborted();
    // Retain and verify the replacement before releasing any older recovery root.
    // A killed renderer can leave an extra pin; the next successful Prepare retires it as well.
    await verifySourceGeneration(repository, prepared.generation.commit);
    const previewRetained = await matchesPreparedPreview(
      repository,
      prepared.generation.commit,
      overlays,
    );
    signal?.throwIfAborted();
    await retireSupersededCandidates(repository, prepared.generation, signal);
    if (!previewRetained) {
      await clearSourcePreview(repository);
    }
    return { ...prepared, previewRetained };
  } finally {
    lease.release();
  }
}

/** A checkpoint can change HEAD without changing the reviewed tree or its accepted parent. */
async function matchesPreparedPreview(
  repository: SourceRepository,
  candidate: string,
  overlays: readonly SourceGenerationFile[],
): Promise<boolean> {
  let preview: unknown;
  try {
    preview = JSON.parse(
      fs.readFileSync(path.join(repository.stateDirectory, "preview.json"), "utf8"),
    );
  } catch {
    return false;
  }
  if (
    typeof preview !== "object" ||
    preview === null ||
    !("candidate" in preview) ||
    preview.candidate !== candidate ||
    !("base" in preview) ||
    !("sourceTree" in preview)
  ) {
    return false;
  }
  const head = (await sourceMergeStatus(repository)).head;
  return (
    preview.base === (await acceptedSourceGeneration(repository, head)) &&
    preview.sourceTree === (await snapshotSourceTree(repository, overlays))
  );
}

/** Caller owns the operation lease; the candidate lease serializes low-level pin admission too. */
async function retireSupersededCandidates(
  repository: SourceRepository,
  generation: SourceGeneration,
  signal?: AbortSignal,
): Promise<void> {
  const ref = sourceCandidateRef(repository, generation.commit);
  if (generation.ref !== ref) {
    throw new Error("Prepared generation belongs to another worktree.");
  }
  const lease = acquireFileLease(path.join(repository.stateDirectory, "candidate.lock"));
  try {
    const prefix = ref.slice(0, -generation.commit.length);
    const listing = (
      await sourceGit(
        repository.root,
        ["for-each-ref", "--format=%(refname) %(objectname) %(symref)", "refs/uttori/candidates/"],
        { signal },
      )
    ).stdout.toString("utf8");
    const entries = listing
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(" "));
    const replacement = entries.find(([name]) => name === ref);
    if (!replacement || replacement[1] !== generation.commit || replacement[2]) {
      throw new Error("Prepared generation pin changed outside the source workflow.");
    }
    const commands = ["option no-deref", `verify ${ref} ${generation.commit}`];
    for (const [name, commit, symbolic] of entries) {
      // Keep sibling owners and externally replaced/symbolic refs. Only exact workflow pins
      // are replaceable, even when Git has packed them and no loose ref file exists.
      if (name === ref || !name.startsWith(prefix) || symbolic || name !== prefix + commit) {
        continue;
      }
      assertSourceObjectId(commit);
      commands.push(`delete ${name} ${commit}`);
    }
    // Git checks every old identity before committing the deletions as one transaction.
    // Concurrent external ref changes must retain all proposals rather than permit partial cleanup.
    await sourceGit(repository.root, ["update-ref", "--stdin"], {
      input: commands.join("\n") + "\n",
      signal,
    });
  } finally {
    lease.release();
  }
}

/** Read only known journal fields; malformed recovery state must not trigger an automatic reset. */
function readJournal(repository: SourceRepository): SourceMergeJournal | undefined {
  const file = journalFile(repository);
  if (!fs.existsSync(file)) {
    return undefined;
  }
  const value: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!isJournalRecord(value)) {
    throw new Error("Invalid regeneration recovery journal. Inspect it before continuing.");
  }
  const before = value.before;
  const candidate = value.candidate;
  const validatedTree = value.validatedTree;
  if (!isMergeJournal(value)) {
    throw new Error("Invalid regeneration recovery journal. Inspect it before continuing.");
  }
  assertSourceObjectId(gitObjectId(before));
  assertSourceObjectId(gitObjectId(candidate));
  if (validatedTree) {
    assertSourceObjectId(gitObjectId(validatedTree));
  }
  if (value.catalog) {
    assertSourcePath(value.catalog.path);
    assertSourceObjectId(value.catalog.tree);
  }
  if (value.reviewed) {
    assertSourceObjectId(value.reviewed.sourceTree);
    assertSourceObjectId(value.reviewed.indexTree);
    assertSourceObjectId(value.reviewed.resultTree);
  }
  return value;
}

/**
 * Check that a parsed journal is a plain object before reading its fields.
 * @param value Parsed JSON value.
 * @returns True for non-null, non-array objects.
 */
function isJournalRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Narrow a journal `kind` field to a known merge operation.
 * @param value Untrusted journal field.
 * @returns True for `adopt` or `regenerate`.
 */
function isMergeKind(value: unknown): value is SourceMergeJournal["kind"] {
  return value === "adopt" || value === "regenerate";
}

/**
 * Validate the journal format, kind, branch and candidate ref; object IDs are checked separately.
 * @param value Parsed journal JSON.
 * @returns True when the structural fields match a workflow-written journal.
 */
function isMergeJournal(value: unknown): value is SourceMergeJournal {
  if (!isJournalRecord(value)) {
    return false;
  }
  const branch = value.branch;
  const candidateRef = value.candidateRef;
  return (
    value.format === "uttori-source-merge" &&
    isMergeKind(value.kind) &&
    typeof branch === "string" &&
    branch.startsWith("refs/heads/") &&
    typeof candidateRef === "string" &&
    /^refs\/uttori\/candidates\/[\w-]+$/.test(candidateRef) &&
    (value.reviewed === undefined ||
      (isJournalRecord(value.reviewed) &&
        typeof value.reviewed.sourceTree === "string" &&
        typeof value.reviewed.indexTree === "string" &&
        typeof value.reviewed.resultTree === "string")) &&
    (value.catalog === undefined ||
      (isJournalRecord(value.catalog) &&
        typeof value.catalog.path === "string" &&
        typeof value.catalog.tree === "string"))
  );
}

/**
 * Require a journal object ID field to be a string before format validation.
 * @param value Untrusted journal field.
 * @returns The string value.
 * @throws Error when the field is not a string.
 */
function gitObjectId(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("Expected a complete Git object ID.");
  }
  return value;
}

/** Compare source trees using a private index, preserving partial staging in the real index. */
export async function snapshotSourceTree(
  repository: SourceRepository,
  overlays: readonly { readonly path: string; readonly bytes: Uint8Array }[] = [],
): Promise<string> {
  const snapshot = new SourceSnapshotIndex(repository);
  try {
    return await snapshot.snapshot(overlays);
  } finally {
    snapshot.dispose();
  }
}

/** Render a merge preview against saved edits. No commit is added to the user's branch. */
export async function previewSourceGeneration(
  repository: SourceRepository,
  candidate: string,
  overlays: readonly { readonly path: string; readonly bytes: Uint8Array }[] = [],
): Promise<SourceMergePreview> {
  assertNoSourceOperation(repository);
  assertSourceObjectId(candidate);
  const head = (await sourceGit(repository.root, ["rev-parse", "HEAD"])).stdout
    .toString("utf8")
    .trim();
  const base = await acceptedSourceGeneration(repository, head);
  const sourceTree = await snapshotSourceTree(repository, overlays);
  if (candidate === base) {
    return {
      head,
      sourceTree,
      candidate,
      base,
      resultTree: sourceTree,
      conflicts: [],
      messages: "",
    };
  }
  const {
    descriptor: incoming,
    parent,
    archive,
  } = await verifySourceGeneration(repository, candidate);
  if (parent !== base) {
    throw new SourceOperationError(
      "stale",
      "Generate the candidate from this source branch's accepted generation.",
    );
  }
  if (archive) {
    // A manually attached archive can be a second common ancestor. Preview must use the
    // accepted generation alone as the base for both its virtual merge and native Apply.
    const mergeBase = await sourceGit(repository.root, ["merge-base", "--all", head, candidate]);
    if (mergeBase.stdout.toString("utf8").trim() !== base) {
      throw new SourceOperationError(
        "stale",
        "Candidate does not merge from the accepted generation alone.",
      );
    }
  }
  const previous = await generationAt(repository, base);
  if (
    incoming.inputs.project !== previous.inputs.project ||
    incoming.inputs.romSha256 !== previous.inputs.romSha256
  ) {
    throw new Error("Incoming generation has a different project or ROM identity.");
  }
  // Git puts these commit IDs in conflict markers. Stable private commits keep an unchanged
  // preview from creating different conflict blobs and trees on every retry.
  const snapshot = (
    await sourceGit(repository.root, ["commit-tree", "--no-gpg-sign", sourceTree, "-p", head], {
      input: "Source preview snapshot\n",
      previewCommit: true,
    })
  ).stdout
    .toString("utf8")
    .trim();
  const merged = await sourceGit(
    repository.root,
    ["merge-tree", "--write-tree", "--name-only", "-z", snapshot, candidate],
    { acceptedCodes: [0, 1] },
  );
  const fields = merged.stdout.toString("utf8").split("\0");
  const resultTree = fields.shift()!;
  assertSourceObjectId(resultTree);
  const end = fields.indexOf("");
  const conflicts = end < 0 ? fields.filter(Boolean) : fields.slice(0, end);
  // A tree ID in a JSON response is not a GC root. Pin the result and both inputs in an isolated
  // review commit; this ref never becomes a source or pure-generation parent.
  const review = (
    await sourceGit(
      repository.root,
      ["commit-tree", "--no-gpg-sign", resultTree, "-p", snapshot, "-p", candidate],
      { input: "Retained source regeneration preview\n", previewCommit: true },
    )
  ).stdout
    .toString("utf8")
    .trim();
  const ref = `refs/uttori/previews/${sourceContentHash(repository.gitDirectory).slice(0, 24)}`;
  await registerSourcePinOwner(repository);
  await sourceGit(repository.root, ["update-ref", "--no-deref", ref, review]);
  return {
    head,
    sourceTree,
    candidate,
    base,
    resultTree,
    conflicts,
    messages: fields.slice(end + 1).join("\0"),
    ref,
  };
}

/** List actual unmerged index entries, including binary and delete conflicts. */
async function unmergedPaths(repository: SourceRepository): Promise<string[]> {
  const result = await sourceGit(repository.root, ["diff", "--name-only", "--diff-filter=U", "-z"]);
  return result.stdout.toString("utf8").split("\0").filter(Boolean);
}

/** Reconcile extension restarts and Git operations performed from another terminal. */
export async function sourceMergeStatus(repository: SourceRepository): Promise<SourceMergeStatus> {
  const head = (await sourceGit(repository.root, ["rev-parse", "HEAD"])).stdout
    .toString("utf8")
    .trim();
  const journal = readJournal(repository);
  const conflicts = await unmergedPaths(repository);
  if (!journal) {
    return { phase: "idle", head, conflicts };
  }
  const branch = (
    await sourceGit(repository.root, ["symbolic-ref", "-q", "HEAD"], { acceptedCodes: [0, 1] })
  ).stdout
    .toString("utf8")
    .trim();
  const mergeHead = path.join(repository.gitDirectory, "MERGE_HEAD");
  if (branch !== journal.branch) {
    // A completed journal belongs to its original branch, not every subsequent checkout in this
    // worktree. Require both a validation receipt and committed ancestry before letting a new
    // branch start regeneration. HEAD supplies the proof when the original branch was renamed.
    if (!fs.existsSync(mergeHead) && journal.validatedTree && journal.verification) {
      for (const revision of [journal.branch, head]) {
        const recordedHead = await sourceGit(
          repository.root,
          ["rev-parse", "--verify", `${revision}^{commit}`],
          {
            acceptedCodes: [0, 128],
          },
        );
        const committedHead = recordedHead.stdout.toString("utf8").trim();
        // A validation written before commit is insufficient when that branch still points at
        // the pre-merge checkpoint, even if the candidate was already in older source history.
        if (recordedHead.code !== 0 || committedHead === journal.before) {
          continue;
        }
        const completed = await sourceGit(
          repository.root,
          ["merge-base", "--is-ancestor", journal.candidate, committedHead],
          { acceptedCodes: [0, 1, 128] },
        );
        if (completed.code === 0) {
          return { phase: "idle", head, conflicts };
        }
      }
    }
    return { phase: "diverged", head, conflicts, journal };
  }
  if (fs.existsSync(mergeHead)) {
    const pending = fs.readFileSync(mergeHead, "utf8").trim();
    const phase = pending === journal.candidate && head === journal.before ? "merging" : "diverged";
    return { phase, head, conflicts, journal };
  }
  if (head === journal.before) {
    return {
      phase: "checkpoint",
      head,
      conflicts,
      journal,
      restoreStaging: Boolean(journal.reviewed),
    };
  }
  const ancestor = await sourceGit(
    repository.root,
    ["merge-base", "--is-ancestor", journal.candidate, head],
    { acceptedCodes: [0, 1] },
  );
  if (ancestor.code !== 0) {
    return { phase: "diverged", head, conflicts, journal };
  }
  const tree = (await sourceGit(repository.root, ["rev-parse", `${head}^{tree}`])).stdout
    .toString("utf8")
    .trim();
  const phase = tree === journal.validatedTree && journal.verification ? "verified" : "committed";
  return { phase, head, conflicts, journal };
}

/** Record the pre-operation checkpoint before invoking Git so a killed process can be reconciled. */
async function beginJournal(
  repository: SourceRepository,
  generation: SourceGeneration,
  kind: SourceMergeJournal["kind"],
  reviewed?: SourceMergeJournal["reviewed"],
): Promise<SourceMergeJournal> {
  assertSourceObjectId(generation.commit);
  if (!/^refs\/uttori\/candidates\/[\w-]+$/.test(generation.ref)) {
    throw new Error("Invalid generation candidate ref.");
  }
  const verified = await verifySourceGeneration(repository, generation.commit);
  if (canonicalJson(verified.descriptor) !== canonicalJson(generation.descriptor)) {
    throw new SourceOperationError("stale", "Candidate descriptor changed since preparation.");
  }
  const status = await sourceMergeStatus(repository);
  if (["merging", "diverged"].includes(status.phase) || status.restoreStaging) {
    throw new Error("Resolve the previous regeneration operation first.");
  }
  const before = reviewed ? status.head : await assertSourceCheckpoint(repository);
  const branch = (await sourceGit(repository.root, ["symbolic-ref", "-q", "HEAD"])).stdout
    .toString("utf8")
    .trim();
  const pinned = (await sourceGit(repository.root, ["rev-parse", generation.ref])).stdout
    .toString("utf8")
    .trim();
  if (pinned !== generation.commit) {
    throw new SourceOperationError("stale", "The incoming generation ref changed.");
  }
  const journal: SourceMergeJournal = {
    format: "uttori-source-merge",
    id: randomUUID(),
    before,
    candidate: generation.commit,
    candidateRef: generation.ref,
    branch,
    kind,
    reviewed,
  };
  durableReplace(journalFile(repository), canonicalJson(journal));
  return journal;
}

/**
 * Adopt a verified existing export exactly once. The caller explicitly requested initialization;
 * the pending merge still needs normal validation and a user-visible commit.
 */
export async function adoptSourceGeneration(
  repository: SourceRepository,
  generation: SourceGeneration,
): Promise<SourceMergeStatus> {
  const lease = acquireFileLease(path.join(repository.stateDirectory, "operation.lock"));
  try {
    if (fs.existsSync(path.join(repository.root, SOURCE_GENERATION_FILE))) {
      throw new Error("This source project already has a generation descriptor.");
    }
    const checkpoint = await assertSourceCheckpoint(repository);
    const baseline = await verifySourceGeneration(repository, generation.commit);
    const listing = (await sourceGit(repository.root, ["ls-tree", "-r", "-z", checkpoint])).stdout
      .toString("utf8")
      .split("\0")
      .filter(Boolean);
    const current = new Map(
      listing.map((line) => [
        line.slice(line.indexOf("\t") + 1),
        line.slice(0, line.indexOf("\t")),
      ]),
    );
    const changed = baseline.files.filter(
      (entry) => current.get(entry.path) !== `${entry.mode} blob ${entry.blob}`,
    );
    if (changed.length) {
      throw new Error(
        `Adoption requires a matching verified baseline; mismatched paths: ${changed.map((entry) => entry.path).join(", ")}`,
      );
    }
    await beginJournal(repository, generation, "adopt");
    await sourceGit(repository.root, [
      "merge",
      "--allow-unrelated-histories",
      "--strategy=ours",
      "--no-ff",
      "--no-commit",
      generation.commit,
    ]);
    durableReplace(
      path.join(repository.root, SOURCE_GENERATION_FILE),
      canonicalJson(generation.descriptor),
    );
    await sourceGit(repository.root, ["add", "--", SOURCE_GENERATION_FILE]);
    return await sourceMergeStatus(repository);
  } finally {
    lease.release();
  }
}

/** Apply the reviewed result. Combined Apply consumes every saved change in that exact preview. */
export async function applySourceGeneration(
  repository: SourceRepository,
  generation: SourceGeneration,
  preview: SourceMergePreview,
  includeSavedChanges = false,
): Promise<SourceMergeStatus> {
  const lease = acquireFileLease(path.join(repository.stateDirectory, "operation.lock"));
  try {
    assertNoSourceOperation(repository);
    const root = repository.root;
    const working = await sourceStatus(repository);
    const combine = includeSavedChanges && working.length > 0;
    const head = combine
      ? (await sourceMergeStatus(repository)).head
      : await assertSourceCheckpoint(repository);
    if (
      generation.commit !== preview.candidate ||
      (await acceptedSourceGeneration(repository, head)) !== preview.base
    ) {
      throw new SourceOperationError(
        "stale",
        "Regeneration preview is stale. Review the current source again.",
      );
    }
    const fresh = await previewSourceGeneration(repository, generation.commit);
    if (
      fresh.head !== head ||
      fresh.sourceTree !== preview.sourceTree ||
      (!fresh.conflicts.length && fresh.resultTree !== preview.resultTree)
    ) {
      throw new SourceOperationError(
        "stale",
        "Regeneration preview is stale. Review the current source again.",
      );
    }
    if (generation.commit === preview.base) {
      return await sourceMergeStatus(repository);
    }
    let reviewed: SourceMergeJournal["reviewed"];
    if (combine) {
      // A staged/unstaged split carries two versions of one file. Require the author to choose
      // a saved version before using a preview that represents a single tree.
      if (
        working
          .toString("utf8")
          .split("\0")
          .some((entry) => /^[ACDMRT]{2} /.test(entry))
      ) {
        throw new Error(
          "Some files are partially staged. Stage their saved contents or unstage them, then Apply again.",
        );
      }
      if (fresh.conflicts.length) {
        throw new SourceOperationError(
          "conflict",
          "The reviewed merge has conflicts with saved edits. Commit those edits as a checkpoint, then Apply to resolve the conflicts.",
        );
      }
      const indexTree = (await sourceGit(root, ["write-tree"])).stdout.toString().trim();
      reviewed = { sourceTree: fresh.sourceTree, indexTree, resultTree: fresh.resultTree };
    }
    const journal = await beginJournal(repository, generation, "regenerate", reviewed);
    if (journal.before !== head) {
      throw new SourceOperationError(
        "stale",
        "HEAD changed before the merge started. Preview it again.",
      );
    }
    if (!reviewed) {
      await sourceGit(
        root,
        ["merge", "--no-ff", "--no-commit", "--no-autostash", generation.commit],
        {
          acceptedCodes: [0, 1],
        },
      );
      return await sourceMergeStatus(repository);
    }

    // Autostash only sees indexed paths. Stage the reviewed worktree first so new files survive Abort.
    // The journal retains the original index tree and the preview ref retains the reviewed files.
    if (
      !working.equals(await sourceStatus(repository)) ||
      (await snapshotSourceTree(repository)) !== reviewed.sourceTree
    ) {
      throw new SourceOperationError(
        "stale",
        "Saved files changed before Apply. Preview them again.",
      );
    }
    await sourceGit(root, ["add", "--all"]);
    const staged = (await sourceGit(root, ["write-tree"])).stdout.toString().trim();
    if (staged !== reviewed.sourceTree) {
      throw new SourceOperationError(
        "stale",
        "Staged files differ from the review. Abort to restore the previous staging.",
      );
    }
    // Git establishes native merge parents and an abort point. The merge-tree result already
    // accounts for the saved source, including edits on the same file as incoming changes.
    const headTree = (await sourceGit(root, ["rev-parse", `${head}^{tree}`])).stdout
      .toString()
      .trim();
    const autostash = staged === headTree ? "--no-autostash" : "--autostash";
    await sourceGit(root, [
      "merge",
      "--no-ff",
      "--no-commit",
      autostash,
      "-s",
      "ours",
      generation.commit,
    ]);
    if (autostash === "--autostash") {
      const saved = (
        await sourceGit(root, ["rev-parse", "--verify", "MERGE_AUTOSTASH^{tree}"])
      ).stdout
        .toString()
        .trim();
      if (saved !== reviewed.sourceTree) {
        throw new SourceOperationError(
          "stale",
          "Saved files changed during Apply. Abort to restore them.",
        );
      }
    }
    if (await sourceStatus(repository).then((status) => status.length > 0)) {
      throw new SourceOperationError(
        "stale",
        "Working files changed during Apply. Inspect the merge and abort before retrying.",
      );
    }
    await sourceGit(root, ["read-tree", "-m", "-u", head, fresh.resultTree]);
    return await sourceMergeStatus(repository);
  } finally {
    lease.release();
  }
}

/**
 * Validate the exact staged/worktree result, then create the ordinary merge commit when needed.
 * Existing terminal commits are verified in place. Git hooks are honored; a hook changing the tree
 * invalidates the receipt rather than receiving a false pass.
 */
export async function finishSourceGeneration(
  repository: SourceRepository,
  options: {
    readonly message: string;
    readonly validate: (tree: string) => Promise<SourceBuildVerification>;
    /** Automatic Apply may finish only the exact result presented during review. */
    readonly expectedTree?: string;
    /** Human-readable phase boundaries, including native work performed between builds. */
    readonly onProgress?: (message: string) => void;
  },
): Promise<SourceMergeStatus> {
  const lease = acquireFileLease(path.join(repository.stateDirectory, "operation.lock"));
  let snapshot: SourceSnapshotIndex | undefined;
  try {
    snapshot = new SourceSnapshotIndex(repository);
    const status = await sourceMergeStatus(repository);
    if (!["merging", "committed"].includes(status.phase) || !status.journal) {
      throw new Error("There is no matching regeneration merge to finish.");
    }
    // A terminal commit is already source history. Verify it without creating another commit, and
    // require a clean checkout so the target cannot accidentally validate subsequent local edits.
    const alreadyCommitted = status.phase === "committed";
    if (alreadyCommitted) {
      await assertSourceCheckpoint(repository);
    }
    if (status.conflicts.length) {
      throw new SourceOperationError(
        "conflict",
        "Resolve and stage every merge conflict before verification.",
      );
    }
    if (!alreadyCommitted && status.journal.catalog) {
      const catalog = status.journal.catalog;
      const reviewed = await sourceGit(
        repository.root,
        ["--literal-pathspecs", "diff", "--cached", "--quiet", catalog.tree, "--", catalog.path],
        { acceptedCodes: [0, 1] },
      );
      if (reviewed.code !== 0) {
        throw new Error(
          `Stage the reviewed capture catalog (${catalog.path}) before finishing, or Abort to restore it.`,
        );
      }
    }
    const staged = (await sourceGit(repository.root, ["write-tree"])).stdout
      .toString("utf8")
      .trim();
    // Only automatic Apply pins the preview tree. Explicit Finish verifies the resolved staged
    // result, and Verify can check a later committed source tree without replaying the old merge.
    const expectedTree = options.expectedTree;
    if (expectedTree && expectedTree !== staged) {
      throw new SourceOperationError(
        "stale",
        "The staged merge differs from the reviewed tree. Review it in Source Control before choosing Finish.",
      );
    }
    options.onProgress?.("Checking staged source against the current working tree.");
    if (staged !== (await snapshot.snapshot())) {
      throw new Error(
        "Stage the intended result before verification; working files differ from the staged tree.",
      );
    }
    options.onProgress?.("Assembling and verifying the staged source.");
    const verification = await options.validate(staged);
    for (const value of [
      verification.outputSha256,
      verification.debugMapSha256,
      verification.toolchainSha256,
    ]) {
      if (!/^[\da-f]{64}$/.test(value)) {
        throw new Error("Build verification requires complete SHA-256 identities.");
      }
    }
    if (!verification.checks.length) {
      throw new Error("Build verification must record the checks performed.");
    }
    options.onProgress?.("Checking source freshness after verification.");
    const after = await sourceMergeStatus(repository);
    const indexTree = (await sourceGit(repository.root, ["write-tree"])).stdout
      .toString("utf8")
      .trim();
    if (
      after.phase !== status.phase ||
      after.head !== status.head ||
      indexTree !== staged ||
      (await snapshot.snapshot()) !== staged
    ) {
      throw new Error(
        "Source changed during validation. Validate the current staged result again.",
      );
    }
    durableReplace(
      journalFile(repository),
      canonicalJson({ ...status.journal, validatedTree: staged, verification }),
    );
    if (!alreadyCommitted) {
      options.onProgress?.("Committing the verified native Git merge.");
      await sourceGit(repository.root, ["commit", "-F", "-"], { input: options.message + "\n" });
    }
    const finished = await sourceMergeStatus(repository);
    if (finished.phase === "verified") {
      // The merge's ancestry now retains the exact generation. Extra candidate/preview pins add no recovery value.
      await releaseCandidatePin(repository, status.journal.candidateRef, status.journal.candidate);
      await clearSourcePreview(repository);
    }
    return finished;
  } finally {
    try {
      snapshot?.dispose();
    } finally {
      lease.release();
    }
  }
}

/** Release only the expected candidate; an absent pin is already retired, but a changed ref is protected. */
async function releaseCandidatePin(
  repository: SourceRepository,
  ref: string,
  candidate: string,
): Promise<void> {
  const removed = await sourceGit(
    repository.root,
    ["update-ref", "--no-deref", "-d", ref, candidate],
    {
      acceptedCodes: [0, 1],
    },
  );
  if (removed.code === 0) {
    return;
  }
  // A prior finish or interrupted cleanup may have released the pin. Confirm absence after the
  // compare-and-delete failure; never retry without the expected value and delete a replaced ref.
  const remaining = await sourceGit(repository.root, ["rev-parse", "--verify", ref], {
    acceptedCodes: [0, 128],
  });
  if (remaining.code !== 128) {
    throw new Error(
      `Candidate pin could not be released: ${removed.stderr.toString("utf8").trim()}`,
    );
  }
}

/** Release this worktree's replaceable preview; never delete source history or working files. */
async function clearSourcePreview(repository: SourceRepository): Promise<void> {
  const ref = `refs/uttori/previews/${sourceContentHash(repository.gitDirectory).slice(0, 24)}`;
  await sourceGit(repository.root, ["update-ref", "--no-deref", "-d", ref]);
  fs.rmSync(path.join(repository.stateDirectory, "preview.json"), { force: true });
}

/** Explicitly discard an unneeded pure candidate. Git's usual object expiry controls eventual reclamation. */
export async function discardSourceGeneration(
  repository: SourceRepository,
  candidate: string,
): Promise<void> {
  assertSourceObjectId(candidate);
  const lease = acquireFileLease(path.join(repository.stateDirectory, "operation.lock"));
  try {
    const status = await sourceMergeStatus(repository);
    if (status.journal?.candidate === candidate && ["merging", "diverged"].includes(status.phase)) {
      throw new Error("Finish or abort the pending regeneration before discarding its candidate.");
    }
    await verifySourceGeneration(repository, candidate);
    // Preview snapshots retain both parents, so release the matching preview pin as well.
    const previewRef = `refs/uttori/previews/${sourceContentHash(repository.gitDirectory).slice(0, 24)}`;
    const preview = await sourceGit(repository.root, ["rev-parse", "--verify", previewRef], {
      acceptedCodes: [0, 128],
    });
    if (preview.code === 0) {
      const parents = (
        await sourceGit(repository.root, [
          "rev-list",
          "--parents",
          "-n",
          "1",
          preview.stdout.toString("utf8").trim(),
        ])
      ).stdout
        .toString("utf8")
        .trim()
        .split(" ");
      if (parents[2] === candidate) {
        await clearSourcePreview(repository);
      }
    }
    // A sibling worktree can have the same candidate pending. Its pin and preview remain owned there.
    await releaseCandidatePin(repository, sourceCandidateRef(repository, candidate), candidate);
  } finally {
    lease.release();
  }
}

/** Abort the workflow merge and restore the original index for a combined Apply. */
export async function abortSourceGeneration(
  repository: SourceRepository,
): Promise<SourceMergeStatus> {
  const lease = acquireFileLease(path.join(repository.stateDirectory, "operation.lock"));
  try {
    const status = await sourceMergeStatus(repository);
    const reviewed = status.journal?.reviewed;
    if (status.phase === "checkpoint" && reviewed) {
      const tree = (await sourceGit(repository.root, ["write-tree"])).stdout.toString().trim();
      if (tree !== reviewed.sourceTree && tree !== reviewed.indexTree) {
        throw new Error(
          "Staging changed after the interrupted Apply. Inspect the index before recovering.",
        );
      }
      const saved = await sourceGit(repository.root, ["rev-parse", "--verify", "MERGE_AUTOSTASH"], {
        acceptedCodes: [0, 128],
      });
      if (saved.code === 0) {
        const stash = saved.stdout.toString().trim();
        if ((await snapshotSourceTree(repository)) !== reviewed.sourceTree) {
          await sourceGit(repository.root, ["stash", "apply", stash]);
        }
        await sourceGit(repository.root, ["update-ref", "-d", "MERGE_AUTOSTASH", stash]);
      }
      await sourceGit(repository.root, ["read-tree", reviewed.indexTree]);
      durableReplace(
        journalFile(repository),
        canonicalJson({ ...status.journal, reviewed: undefined }),
      );
      return await sourceMergeStatus(repository);
    }
    if (status.phase !== "merging") {
      throw new Error("There is no matching regeneration merge to abort.");
    }
    const catalog = status.journal?.catalog;
    const stash =
      catalog &&
      (await sourceGit(repository.root, ["rev-parse", "--verify", "MERGE_AUTOSTASH"], {
        acceptedCodes: [0, 128],
      }));
    await sourceGit(repository.root, ["merge", "--abort"]);
    if (reviewed) {
      if ((await snapshotSourceTree(repository)) !== reviewed.sourceTree) {
        throw new Error(
          "Git did not restore the complete reviewed worktree. Inspect the saved files and autostash before restoring staging.",
        );
      }
      // Autostash restores saved files. The original index distinguishes staged and untracked files.
      await sourceGit(repository.root, ["read-tree", reviewed.indexTree]);
      durableReplace(
        journalFile(repository),
        canonicalJson({ ...status.journal, reviewed: undefined }),
      );
    } else if (catalog && stash?.code === 0) {
      // Native merge abort restores autostashed working bytes but drops their original staging.
      const saved = stash.stdout.toString().trim();
      await sourceGit(repository.root, [
        "--literal-pathspecs",
        "restore",
        `--source=${saved}^2`,
        "--staged",
        "--",
        catalog.path,
      ]);
    }
    return await sourceMergeStatus(repository);
  } finally {
    lease.release();
  }
}
