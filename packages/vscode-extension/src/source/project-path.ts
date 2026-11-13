import { discoverSourceProject } from "@uttori/asm-disassembler/source-project";

/** Find source-project configuration above an include folder, stopping at the owning Git repository. */
export function findSourceRoot(directory: string): Promise<string | undefined> {
  return Promise.resolve(discoverSourceProject(directory)?.root);
}
