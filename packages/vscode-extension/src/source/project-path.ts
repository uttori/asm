import path from "node:path";

import { discoverSourceProject } from "#disassembler/source-project";

/** Find source-project configuration above an include folder, stopping at the owning Git repository. */
export function findSourceRoot(directory: string): Promise<string | undefined> {
  return Promise.resolve(discoverSourceProject(directory)?.root);
}

/** Detect a workspace nested under a selected source project that now belongs to another project. */
export function hasNestedProjectBoundary(root: string, directory: string): boolean {
  const relative = path.relative(root, directory);
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return false;
  }
  // A nested repository can be initialized after VS Code has saved the parent's selection.
  return discoverSourceProject(directory)?.root !== root;
}
