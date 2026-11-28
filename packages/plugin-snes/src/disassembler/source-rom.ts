import { RomImage } from "@uttori/asm-disassembler";
import type {
  SourceRepository,
  verifySourceGeneration,
} from "@uttori/asm-disassembler/source-project";

import { readGenerationBlobs } from "./source-generation-blobs.js";

/** A missing or unreadable local ROM is recoverable. Other I/O errors still surface to the caller. */
export function readLocalSnesRom(
  file: string,
  headerSize?: RomImage["identity"]["headerSize"],
): RomImage | undefined {
  try {
    return RomImage.load(file, { headerSize });
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      ["ENOENT", "EACCES", "EPERM"].includes(String(error.code))
    ) {
      return undefined;
    }
    throw error;
  }
}

/** Recover the reference image from immutable source blocks, preserving the accepted copier header. */
export async function readSnesGenerationRom(
  repository: SourceRepository,
  generation: Awaited<ReturnType<typeof verifySourceGeneration>>,
  sourceRoot: string,
  signal?: AbortSignal,
): Promise<RomImage> {
  const assets = `${sourceRoot}/assets/`;
  const raw = `${assets}raw/`;
  const blocks = generation.files.filter(
    (file) => file.path.startsWith(raw) && /^[\da-f]{6}\.bin$/.test(file.path.slice(raw.length)),
  );
  const copier = generation.files.find((file) => file.path === `${assets}copier-header.bin`);
  if (blocks.length === 0) {
    throw new Error("The accepted generation has no immutable SNES source blocks.");
  }
  // The raw block inventory includes every original byte, even where native source emits it instead.
  const files = [...blocks].sort((left, right) => left.path.localeCompare(right.path));
  const blockSize = 0x1000;
  for (const [index, file] of files.entries()) {
    const expectedName = `${raw}${(index * blockSize).toString(16).padStart(6, "0")}.bin`;
    if (file.path !== expectedName) {
      throw new Error(
        `Accepted generation cannot recover the SNES image: missing ${expectedName}.`,
      );
    }
  }
  if (copier) {files.unshift(copier);}
  const blobs = await readGenerationBlobs(
    repository,
    files.map((file) => file.blob),
    signal,
  );
  const bytes = files.map((file, index) => {
    const content = blobs.get(file.blob)!;
    const maximum = file === copier ? 512 : blockSize;
    // Only the last ROM block may be shorter. The copier header always occupies 512 bytes.
    if (
      content.length !== maximum &&
      (index + 1 !== files.length || content.length === 0 || content.length > maximum)
    ) {
      throw new Error(
        `Accepted generation cannot recover the SNES image: invalid extent at ${file.path}.`,
      );
    }
    return content;
  });
  const rom = new RomImage(Buffer.concat(bytes), { headerSize: copier ? 512 : 0 });
  if (rom.identity.contentSha256 !== generation.descriptor.inputs.romSha256) {
    throw new Error("Accepted generation's SNES source blocks do not match its ROM identity.");
  }
  return rom;
}
