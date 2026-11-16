import { sourceGit, type SourceMergePreview } from "@uttori/asm-disassembler/source-project";

/** Immutable revisions and paths for native text/image diffs; reading them never updates the checkout. */
export interface SourceGenerationReview {
  /** Git tree or commit used as the left side of each diff. */
  readonly before: string;
  /** Git tree or commit used as the right side of each diff. */
  readonly after: string;
  /** A preview compares the captured source with the proposed merge, including conflict markers. */
  readonly previewed: boolean;
  /** Per-path Git status rows included in the generation review diff. */
  readonly files: readonly {
    readonly path: string;
    /** Git's A/M/D status; renames are represented as a deletion and an addition. */
    readonly status: string;
    /** Git reported this path as unmerged in the preview. */
    readonly conflict: boolean;
    /** Saved edits enter this commit from HEAD, while generated changes compare with saved source. */
    readonly before?: string;
  }[];
  /** Paths changed by the saved source or captured editor buffers before generation. */
  readonly localChanges: readonly string[];
}

/** Review the proposed merge when available, otherwise review changes between pure generations. */
export async function readSourceGenerationReview(
  root: string,
  candidate: string,
  preview?: SourceMergePreview,
): Promise<SourceGenerationReview> {
  const previewed = preview?.candidate === candidate;
  let before: string;
  let after = candidate;
  let localChanges: string[] = [];
  if (previewed) {
    // Comparing with the captured source avoids presenting already-authored changes as new output.
    before = preview.sourceTree;
    after = preview.resultTree;
    // Include saved changes in the review because Apply will commit the combined tree.
    const changes = await sourceGit(root, [
      "diff",
      "--name-only",
      "-z",
      preview.head,
      preview.sourceTree,
    ]);
    localChanges = changes.stdout.toString("utf8").split("\0").filter(Boolean);
  } else {
    before = (await sourceGit(root, ["rev-parse", `${candidate}^`])).stdout.toString().trim();
  }
  const diff = await sourceGit(root, [
    "diff",
    "--no-renames",
    "--name-status",
    "-z",
    before,
    after,
  ]);
  const parts = diff.stdout.toString("utf8").split("\0");
  const conflicts = new Set(previewed ? preview.conflicts : []);
  const files: SourceGenerationReview["files"][number][] = [];
  // --no-renames gives exactly one status/path pair, even for paths containing whitespace.
  for (let index = 0; index + 1 < parts.length; index += 2) {
    const file = parts[index + 1];
    files.push({ path: file, status: parts[index], conflict: conflicts.has(file) });
  }
  if (previewed && localChanges.length && !preview.conflicts.length) {
    const local = await sourceGit(root, [
      "diff",
      "--no-renames",
      "--name-status",
      "-z",
      preview.head,
      after,
    ]);
    const entries = local.stdout.toString("utf8").split("\0");
    for (let index = 0; index + 1 < entries.length; index += 2) {
      const file = entries[index + 1];
      if (localChanges.includes(file)) {
        const current = files.findIndex((item) => item.path === file);
        const row = { path: file, status: entries[index], conflict: false, before: preview.head };
        if (current < 0) {
          files.push(row);
        } else {
          files[current] = row;
        }
      }
    }
  }
  return { before, after, previewed, files, localChanges };
}

/** Line insertion/deletion counts for Home Incoming rows; binary paths omit counts. */
export async function readGenerationDiffStats(
  root: string,
  before: string,
  after: string,
): Promise<Map<string, { additions?: number; deletions?: number }>> {
  const diff = await sourceGit(root, ["diff", "--numstat", "-z", before, after]);
  const stats = new Map<string, { additions?: number; deletions?: number }>();
  for (const part of diff.stdout.toString("utf8").split("\0")) {
    if (!part) {
      continue;
    }
    const [added, deleted, ...pathParts] = part.split("\t");
    const file = pathParts.join("\t");
    if (!file) {
      continue;
    }
    stats.set(file, {
      additions: added === "-" ? undefined : Number(added),
      deletions: deleted === "-" ? undefined : Number(deleted),
    });
  }
  return stats;
}
