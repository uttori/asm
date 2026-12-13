import type { SourceTargetDescriptor } from "#disassembler/source-project";
import { nesSourceTarget } from "#plugin-65xx/disassembler";
import { snesSourceTarget } from "#plugin-snes/disassembler";
/** Executable defaults; the dispatcher accepts a host-owned descriptor registry. */
export const builtinSourceTargets: readonly SourceTargetDescriptor[] = [
  snesSourceTarget,
  nesSourceTarget,
];
