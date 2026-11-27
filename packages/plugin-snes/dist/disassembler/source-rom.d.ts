import { RomImage } from "@uttori/asm-disassembler";
import type { SourceRepository, verifySourceGeneration } from "@uttori/asm-disassembler/source-project";
/** A missing or unreadable local ROM is recoverable. Other I/O errors still surface to the caller. */
export declare function readLocalSnesRom(file: string, headerSize?: RomImage["identity"]["headerSize"]): RomImage | undefined;
/** Recover the reference image from immutable source blocks, preserving the accepted copier header. */
export declare function readSnesGenerationRom(repository: SourceRepository, generation: Awaited<ReturnType<typeof verifySourceGeneration>>, sourceRoot: string, signal?: AbortSignal): Promise<RomImage>;
//# sourceMappingURL=source-rom.d.ts.map