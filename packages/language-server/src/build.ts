/** Shared Build Binary helpers used by the language server and its tests. */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { gzipDebugMap } from "#core/debug-map";

/** Minimal logging sink for build progress and user-actionable failures. */
export type BuildLogger = {
  /**
   * Records build progress, timings, or artifact paths.
   * @param message Human-readable log text.
   */
  info(message: string): void;
  /**
   * Reports a condition that permits the build to continue.
   * @param message Human-readable warning text.
   */
  warn(message: string): void;
  /**
   * Reports a build failure without prescribing how the sink displays it.
   * @param message Human-readable failure text.
   */
  error(message: string): void;
};

/** Source selection and explanation returned before any assembly or filesystem validation. */
export type ResolvedBuildEntry = {
  /** Absolute path selected for assembly; existence is checked by the caller. */
  file: string;
  /** Human-readable selection rationale for the build log. */
  reason: string;
  /** Whether file is one of the configured project roots rather than an unconfigured active file. */
  usedEntryPoint: boolean;
  /** Absolute active-editor path, retained even when a different project root was selected. */
  requestedFile?: string;
};

/** Artifact destinations and byte comparisons after a successful pair commit. */
export interface BuildArtifactPairResult {
  /** Absolute destination of the assembled binary. */
  readonly outputPath: string;
  /** Absolute sidecar path, formed by appending .debug.json.gz to outputPath. */
  readonly debugMapPath: string;
  /** Binary bytes differed from disk or the binary was absent; does not indicate a write count. */
  readonly outputChanged: boolean;
  /** Debug-map bytes differed from disk or the sidecar was absent. */
  readonly debugMapChanged: boolean;
}

/** Use a sibling on the same filesystem, unique across worker threads and processes. */
const stagePath = (file: string): string =>
  path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);

/**
 * Read a completed staging file in bounded chunks.
 * @yields A borrowed slice valid until the next read. Comparison consumes it before advancing.
 */
function* fileChunks(file: string): Generator<Uint8Array> {
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let count: number;
    while ((count = fs.readSync(fd, buffer)) > 0) {
      yield buffer.subarray(0, count);
    }
  } finally {
    fs.closeSync(fd);
  }
}

/** Compare incrementally so an unchanged debug map never needs a second map-sized buffer. */
function sameFileContent(file: string, contents: Iterable<Uint8Array>): boolean {
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
  try {
    const scratch = Buffer.allocUnsafe(64 * 1024);
    for (const bytes of contents) {
      let offset = 0;
      while (offset < bytes.length) {
        const size = Math.min(scratch.length, bytes.length - offset);
        // A filesystem read can be short even before EOF.
        const read = fs.readSync(fd, scratch, 0, size, null);
        if (!read || !scratch.subarray(0, read).equals(bytes.subarray(offset, offset + read))) {
          return false;
        }
        offset += read;
      }
    }
    return fs.readSync(fd, scratch, 0, 1, null) === 0;
  } finally {
    fs.closeSync(fd);
  }
}

/** Publish a complete binary with a single rename, including when restoring the previous pair. */
function replaceBinary(file: string, bytes: Uint8Array): void {
  const staged = stagePath(file);
  const fd = fs.openSync(staged, "wx");
  try {
    try {
      fs.writeFileSync(fd, bytes);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(staged, file);
  } finally {
    fs.rmSync(staged, { force: true });
  }
}

/**
 * Commits the binary and its identity-bearing debug map only after both are fully staged.
 * Each rename is atomic. Readers that race the two renames see either a valid pair or an
 * identity mismatch that the debugger rejects. A failed second rename attempts to restore
 * the prior binary. If both contents match disk, no files are rewritten; otherwise only changed destinations are replaced.
 * @param outputPath Destination binary.
 * @param output Exact binary bytes.
 * @param debugMapJson Canonical debug-map JSON fingerprinting `output`.
 * @returns Paths and content-change state.
 * @throws {Error} Reading, staging, renaming, rollback, or temporary-file cleanup fails.
 */
export async function commitBuildArtifactPair(
  outputPath: string,
  output: Uint8Array,
  debugMapJson: Iterable<string>,
): Promise<BuildArtifactPairResult> {
  const resolvedOutput = path.resolve(outputPath);
  const debugMapPath = `${resolvedOutput}.debug.json.gz`;
  fs.mkdirSync(path.dirname(resolvedOutput), { recursive: true });
  const stagedMap = stagePath(debugMapPath);
  const fd = fs.openSync(stagedMap, "wx");
  try {
    // Compress only once. Compare the completed stream before replacing either destination.
    try {
      for await (const chunk of gzipDebugMap(debugMapJson)) {
        fs.writeFileSync(fd, chunk);
      }
    } finally {
      fs.closeSync(fd);
    }
    const outputChanged = !sameFileContent(resolvedOutput, [output]);
    const debugMapChanged = !sameFileContent(debugMapPath, fileChunks(stagedMap));
    const previous =
      outputChanged && fs.existsSync(resolvedOutput) ? fs.readFileSync(resolvedOutput) : undefined;
    if (outputChanged) {
      replaceBinary(resolvedOutput, output);
    }
    if (debugMapChanged) {
      try {
        fs.renameSync(stagedMap, debugMapPath);
      } catch (error) {
        // Restore a matching pair if the second rename fails after changing the binary.
        if (previous) {
          replaceBinary(resolvedOutput, previous);
        } else if (outputChanged) {
          fs.unlinkSync(resolvedOutput);
        }
        throw error;
      }
    }
    return { outputPath: resolvedOutput, debugMapPath, outputChanged, debugMapChanged };
  } finally {
    fs.rmSync(stagedMap, { force: true });
  }
}

/**
 * Chooses the source file to assemble. Project entry points win over the
 * active editor buffer so building an include does not overwrite the ROM
 * with an empty or partial image.
 * @param requestedFile Active editor path, if any.
 * @param entryPoints Project entry points (absolute or workspace-relative).
 * @param workspaceRoot Workspace folder used to resolve relative entries.
 * @returns The file to assemble and why it was chosen.
 * @throws {Error} Neither an active file nor a configured entry point is available.
 */
export function resolveBuildEntry(
  requestedFile: string | undefined,
  entryPoints: readonly string[],
  workspaceRoot: string,
): ResolvedBuildEntry {
  const resolvedEntries = [
    ...new Set(
      entryPoints.map((entry) =>
        path.isAbsolute(entry) ? path.normalize(entry) : path.resolve(workspaceRoot, entry),
      ),
    ),
  ];
  if (requestedFile) {
    const requested = path.resolve(requestedFile);
    if (resolvedEntries.some((entry) => entry === requested)) {
      return {
        file: requested,
        reason: "active file is a project entry point",
        usedEntryPoint: true,
        requestedFile: requested,
      };
    }
    if (resolvedEntries.length > 0) {
      return {
        file: resolvedEntries[0],
        reason: `active file ${path.basename(requested)} is not a project entry point. Using ${path.basename(resolvedEntries[0])}`,
        usedEntryPoint: true,
        requestedFile: requested,
      };
    }
    return {
      file: requested,
      reason: "no project entry points configured. Using active file",
      usedEntryPoint: false,
      requestedFile: requested,
    };
  }
  if (resolvedEntries.length > 0) {
    return {
      file: resolvedEntries[0],
      reason: `no active editor. Using first project entry point ${path.basename(resolvedEntries[0])}`,
      usedEntryPoint: true,
    };
  }
  throw new Error("Open a source file or set asm.entryPoints before building.");
}

/**
 * Explains a 0-byte assembly result.
 * @param file The file that was assembled.
 * @param usedEntryPoint Whether a project entry point was used.
 * @returns Human-readable failure message.
 */
export function emptyOutputMessage(file: string, usedEntryPoint: boolean): string {
  const base = path.basename(file);
  if (usedEntryPoint) {
    return (
      `Assembly produced 0 bytes for ${base}. Writes to unmapped addresses are skipped. ` +
      "the root file likely never set a mapper/org, or every store landed outside ROM."
    );
  }
  return (
    `Assembly produced 0 bytes for ${base}. Include files assembled alone have no mapper/org, ` +
    "so ROM writes are dropped. Set asm.entryPoints to the project root (for example Chou.asm) " +
    "and run Build Binary again."
  );
}

/**
 * Formats a duration in milliseconds for build logs.
 * @param startedAt Epoch milliseconds when the step began.
 * @returns Compact duration string.
 */
export function formatElapsed(startedAt: number): string {
  return `${Date.now() - startedAt}ms`;
}
