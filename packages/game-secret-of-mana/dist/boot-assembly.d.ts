import { type AssemblerEnvironment } from "@uttori/asm-core";
import type { AssetFormatContribution } from "@uttori/asm-core/plugin";
/** The nested overlay needs the game data formats but cannot recursively assemble another overlay. */
export declare function createBootEnvironment(): Promise<AssemblerEnvironment>;
/** Assemble a standalone WRAM image. Every incsrc is served from the enclosing asset's snapshot. */
export declare function bootAssemblyFormat(environment: AssemblerEnvironment): AssetFormatContribution;
//# sourceMappingURL=boot-assembly.d.ts.map