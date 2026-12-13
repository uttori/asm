import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";

/** An artifact whose chunks are consumed once, while staging its temporary file. */
export interface OutputFile {
  /** Destination checked against other outputs and protected inputs before staging. */
  readonly file: string;
  /** Binary bytes, a text string, or a stream of text or encoded bytes. */
  readonly contents: Uint8Array | Iterable<string> | AsyncIterable<Uint8Array>;
}

/**
 * Check for aliases before writing. A debug map must not overwrite its binary or source.
 * @param left Existing or resolved destination path.
 * @param right Existing or resolved destination path.
 * @returns Whether paths name the same file, including symlinks and existing hard links.
 */
const sameFile = (left: string, right: string): boolean => {
  if (left === right) {
    return true;
  }
  if (!fs.existsSync(left) || !fs.existsSync(right)) {
    return false;
  }
  const a = fs.statSync(left);
  const b = fs.statSync(right);
  return a.ino !== 0 && a.dev === b.dev && a.ino === b.ino;
};

/**
 * Stage all artifacts before replacing destinations, then rename each file atomically. Parent
 * directories are created. Preparation failures leave existing artifacts intact. Publication is
 * atomic per file, not across multiple files or sudden termination between renames. Temporary
 * siblings are removed on ordinary failures. Forced process termination can leave them behind.
 * @param outputs Artifacts in publication order.
 * @param protectedFiles Existing inputs that must not become output destinations.
 */
export const publishOutputFiles = async (
  outputs: readonly OutputFile[],
  protectedFiles: readonly string[],
): Promise<void> => {
  const protectedPaths = protectedFiles
    .filter((file) => fs.existsSync(file))
    .map((file) => fs.realpathSync(file));
  const destinations: string[] = [];
  const staged: Array<{ file: string; temporary: string }> = [];
  try {
    for (const output of outputs) {
      fs.mkdirSync(path.dirname(output.file), { recursive: true });
      let file = path.join(fs.realpathSync(path.dirname(output.file)), path.basename(output.file));
      if (fs.existsSync(file)) {
        file = fs.realpathSync(file);
      }
      if (protectedPaths.some((input) => sameFile(input, file))) {
        throw new Error(`Output '${output.file}' would overwrite an input file.`);
      }
      if (destinations.some((destination) => sameFile(destination, file))) {
        throw new Error(`Output destinations must be distinct: '${output.file}'.`);
      }
      if (fs.existsSync(file) && !fs.statSync(file).isFile()) {
        throw new Error(`Output '${output.file}' is not a regular file.`);
      }
      destinations.push(file);
    }
    // Writing every temporary file first catches map/path/disk errors before changing the binary.
    for (const [index, output] of outputs.entries()) {
      const file = destinations[index];
      const temporary = path.join(
        path.dirname(file),
        `.${path.basename(file)}.uttori-${randomUUID()}.tmp`,
      );
      const mode = fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : undefined;
      const descriptor = fs.openSync(temporary, "wx", mode);
      // Track ownership only after exclusive creation succeeds. Never clean up another writer's file.
      staged.push({ file, temporary });
      try {
        if (typeof output.contents === "string" || output.contents instanceof Uint8Array) {
          fs.writeFileSync(descriptor, output.contents);
        } else {
          for await (const chunk of output.contents) {
            fs.writeFileSync(descriptor, chunk);
          }
        }
      } finally {
        fs.closeSync(descriptor);
      }
    }
    for (const { file, temporary } of staged) {
      fs.renameSync(temporary, file);
    }
  } finally {
    for (const { temporary } of staged) {
      try {
        fs.rmSync(temporary, { force: true });
      } catch {
        // A cleanup failure must not hide the original write/rename error.
      }
    }
  }
};
