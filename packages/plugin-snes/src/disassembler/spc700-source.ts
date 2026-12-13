import { Uint8ArrayDecoderSource } from "#core";
import type { InstructionExportRecord } from "#disassembler/storage";

import { formatSpc700Instruction, Spc700Decoder } from "../architectures/spc700-decoder.js";

const decoder = new Spc700Decoder();

/**
 * Match both static and observed nodes to the physical bytes. PSW.P affects effective addresses,
 * but a mixed/unknown direct page is safe to emit only when both interpretations assemble identically.
 */
export function spc700Source(
  bytes: Uint8Array,
  node: InstructionExportRecord,
  targetLabel: (address: number) => string | undefined,
): string | undefined {
  if (bytes.length !== node.size || bytes[0] !== node.opcode) {
    return undefined;
  }
  const capturedPage = node.incomingState.directPage;
  const observed = !node.id.startsWith("static:spc700:upload:");
  if (observed && capturedPage !== 0 && capturedPage !== 0x100) {
    return undefined;
  }
  const pages = observed ? [Number(capturedPage)] : [0, 0x100];
  const source = new Uint8ArrayDecoderSource(bytes);
  let verified: string | undefined;
  for (const directPage of pages) {
    const decoded = decoder.decode({
      source,
      offset: 0,
      logicalAddress: node.address,
      state: { directPage },
    });
    if (
      decoded.kind !== "instruction" ||
      decoded.instruction.size !== bytes.length ||
      decoded.instruction.specificationId !== node.specificationId
    ) {
      return undefined;
    }
    const instruction = decoded.instruction;
    let line = formatSpc700Instruction(instruction);
    // The normal CALL/JMP/relative target is the last operand. Vector and page calls use a different encoding.
    const target = instruction.references.find(
      (ref) => ref.kind === "branch" || ref.kind === "call" || ref.kind === "jump",
    )?.address;
    if (target !== undefined) {
      const operand = "$" + target.toString(16).toUpperCase().padStart(4, "0");
      const name = targetLabel(target);
      if (name && line.endsWith(operand)) {
        line = line.slice(0, -operand.length) + name;
      }
    }
    if (verified !== undefined && verified !== line) {
      return undefined;
    }
    verified = line;
  }
  return verified;
}
