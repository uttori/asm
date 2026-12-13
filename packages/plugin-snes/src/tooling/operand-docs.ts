import type { ParsedInstructionOperands, ParsedOperand } from "#core";

import { spc700ConditionalBranches } from "../architectures/spc700-spec.js";
import { identifySpc700HardwareRegister } from "../disassembler/spc700-hardware-registers.js";

/** The status register accepts both P and PSW in source. Its P flag selects the direct page. */
const spcRegisters: Readonly<Record<string, string>> = {
  a: "A is the 8-bit accumulator.",
  x: "X is an 8-bit index register.",
  y: "Y is an 8-bit index register and the high byte of YA.",
  ya: "YA is the 16-bit register pair with Y as the high byte and A as the low byte.",
  sp: "SP is the 8-bit stack pointer within page $01.",
  p: "P is the processor status word (PSW).",
  psw: "PSW holds the processor status flags, including the direct-page selector P.",
  c: "C is the carry flag in the processor status word.",
};

/** Explain the source form without assuming register contents or the runtime direct page. */
export function describeSpc700Operand(
  mnemonic: string,
  syntax: ParsedInstructionOperands,
  index: number,
): string | undefined {
  const operand = syntax.operands[index];
  let detail: string | undefined;
  if (operand.kind === "register") {
    detail = spcRegisters[operand.name];
  } else if (operand.kind === "immediate") {
    detail = "Immediate byte encoded in the instruction.";
  } else if (operand.kind === "memory") {
    detail = spcAddress(mnemonic, syntax, index, operand);
  }
  if (detail && (mnemonic === "MOV" || mnemonic === "MOVW" || mnemonic === "MOV1")) {
    const role = index === 0 ? "Destination" : "Source";
    return `**${role}** · ${detail}`;
  }
  return detail;
}

/** The shared grammar also classifies branch targets, vector numbers and bit selectors as memory. */
function spcAddress(
  mnemonic: string,
  syntax: ParsedInstructionOperands,
  index: number,
  operand: Extract<ParsedOperand, { kind: "memory" }>,
): string | undefined {
  if (mnemonic === "TCALL") {
    return "Vector number 0–15. The subroutine address is read from $FFDE minus twice this number.";
  }
  if (mnemonic === "PCALL") {
    return "Low byte of the subroutine address in page $FF.";
  }
  // CBNE, DBNZ and bit branches test the first operand and branch to the last.
  if (
    index === syntax.operands.length - 1 &&
    (mnemonic === "BRA" || spc700ConditionalBranches.has(mnemonic) || /^BB[CS]/.test(mnemonic))
  ) {
    return "Branch target encoded as a signed 8-bit offset from the next instruction.";
  }
  if (mnemonic === "JMP" || mnemonic === "CALL") {
    return operand.index
      ? "Add X to the absolute address, then read the 16-bit jump target there."
      : "Absolute 16-bit code address.";
  }
  if ("kind" in operand.address) {
    const register = operand.address.name.toUpperCase();
    const increment = operand.postIncrement ? ` Increment ${register} after the access.` : "";
    return `Direct-page address held in ${register}.${increment}`;
  }
  if (operand.bit) {
    const selector = operand.bit.selector.expression;
    const bit = selector.type === "literal" ? `Bit ${selector.value}` : "Selected bit";
    const invert = operand.bit.inverted ? " Invert the bit before using it." : "";
    return `${bit} of the addressed byte.${invert}`;
  }
  if (operand.index) {
    if (operand.index.position === "inside") {
      return "Add X to the direct-page offset, then read the 16-bit pointer there.";
    }
    if (operand.delimiter !== "none") {
      return "Read a 16-bit pointer from the direct page, then add Y to the address.";
    }
    return `Add the index register ${operand.index.register.toUpperCase()} to the base address.`;
  }

  // Only a literal, unindexed address can identify an I/O register without evaluating the program.
  const { expression, width } = operand.address;
  if (expression.type !== "literal" || expression.numericValue === undefined) {
    return undefined;
  }
  const hardware = identifySpc700HardwareRegister(expression.numericValue);
  // Word operations and memory-to-memory forms encode a direct-page offset even for padded literals.
  const directOnly =
    mnemonic.endsWith("W") ||
    /^(?:BB[CS]|SET|CLR|DBNZ|CBNE)/.test(mnemonic) ||
    (syntax.operands.length === 2 && syntax.operands.every((part) => part.kind !== "register"));
  const addressBytes = syntax.width ?? width.literalBytes;
  const absolute =
    mnemonic === "TSET" ||
    mnemonic === "TCLR" ||
    (!directOnly &&
      (addressBytes === 2 || (addressBytes === undefined && expression.numericValue > 0xff)));
  if (absolute) {
    return hardware
      ? `\`${hardware.symbol}\` · ${hardware.description}.`
      : "Absolute 16-bit memory address.";
  }
  if (hardware) {
    return `Direct-page offset. With PSW.P clear this selects \`${hardware.symbol}\` · ${hardware.description}.`;
  }
  return "Direct-page offset. PSW.P selects the page starting at $0000 or $0100.";
}

/** Distinguish the accumulator and stack forms from ordinary indexed addresses. */
export function describe65816Operand(
  _mnemonic: string,
  syntax: ParsedInstructionOperands,
  index: number,
): string | undefined {
  const operand = syntax.operands[index];
  if (operand.kind === "register" && operand.name === "a") {
    return "Accumulator A. The M flag selects 8-bit or 16-bit operation.";
  }
  if (operand.kind === "memory" && operand.innerIndex === "s") {
    return "Read a pointer relative to the stack pointer S, then add Y.";
  }
  if (operand.kind === "memory" && operand.index?.register === "s") {
    return "Stack-relative address. Add the offset to the stack pointer S.";
  }
  return undefined;
}

/** GSU register numbers can select a data register or a RAM pointer. */
export function describeSuperFxOperand(
  mnemonic: string,
  syntax: ParsedInstructionOperands,
  index: number,
): string | undefined {
  const operand = syntax.operands[index];
  if (operand.kind === "register") {
    return `16-bit GSU register ${operand.name.toUpperCase()}.`;
  }
  if (operand.kind === "memory" && operand.delimiter !== "none") {
    return "Address in the selected RAM bank.";
  }
  if (operand.kind === "immediate") {
    if (mnemonic === "IBT") {
      return "Immediate signed byte extended to 16 bits.";
    }
    if (mnemonic === "IWT") {
      return "Immediate 16-bit word.";
    }
  }
  return undefined;
}

/** Describe fixed Cx4 selectors without interpreting a jump target as a register. */
export function describeCx4Operand(
  mnemonic: string,
  syntax: ParsedInstructionOperands,
  index: number,
): string | undefined {
  const operand = syntax.operands[index];
  if (mnemonic === "SKIP" && index === 1) {
    return "Required flag value, 0 for clear or 1 for set.";
  }
  if (operand.kind !== "register") {
    return undefined;
  }
  const name = operand.name.toUpperCase();
  if (/^R(?:\d|1[0-5])$/.test(name)) {
    return `24-bit general-purpose register ${name}.`;
  }
  switch (name) {
    case "A":
      return "24-bit accumulator A.";
    case "MAR":
      return "Memory address register.";
    case "MDR":
      return "Memory data register.";
    case "P":
      return "Page register for far jumps and calls.";
    case "PL":
      return "Low byte of the page register.";
    case "PH":
      return "High seven bits of the page register.";
    case "C":
      return "Carry flag.";
    case "V":
      return "Overflow flag.";
    case "Z":
      return "Zero flag.";
    case "N":
      return "Negative flag.";
    default:
      return undefined;
  }
}
