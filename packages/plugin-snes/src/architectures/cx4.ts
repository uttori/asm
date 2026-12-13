import {
  RelocatableInstruction,
  linkBinary,
  linkConstant,
  parseInstructionOperands,
  type ArchitectureDecodeContext,
  type ArchitectureDecodeResult,
  type DecodedInstruction,
  type InstructionDescriptor,
  type InstructionResolutionFrame,
  type OperandScalar,
  type ParsedInstructionOperands,
  type TypedArchitectureEncoder,
  type TypedEncoderContext,
} from "#core";

import { operandParts, operandScalarSyntax } from "./operand-plans.js";

/** Encoding of the variable low bits after the opcode form has been selected. */
type Field = "none" | "register" | "gpr" | "immediate" | "target" | "bit";
/** Each canonical HG51B word has at most one low numeric field after selecting its shift, bank and condition. */
interface Form {
  base: number;
  /** Bits ignored by the hardware, including alternate machine spellings. */
  ignored: number;
  mask: number;
  field: Field;
  mnemonic: string;
  operands: string;
  /** Fixed operand tokens and the index of the single variable operand (-1 for implied forms). */
  parts: string[];
  slot: number;
}

const forms: Form[] = [];
/** Uppercase assembly literal with a minimum digit count. */
const hex = (value: number, width: number) =>
  "$" + value.toString(16).toUpperCase().padStart(width, "0");

/** The percent slot contains the entire encoded low field. Fixed text selects the remaining bits. */
function form(
  base: number,
  mnemonic: string,
  operands = "",
  field: Field = "none",
  mask = 0,
  variable = 0x3ff,
) {
  const parts = operands ? operands.split(",") : [];
  forms.push({
    base,
    mnemonic,
    operands,
    field,
    mask,
    ignored: variable & ~mask,
    parts,
    slot: parts.findIndex((part) => part.includes("%")),
  });
}

// The HG51BS169 opcode table groups operations by the upper six bits. Subgroups consume
// additional bits for an immediate, ALU shift, jump distance or register selector.
form(0x0000, "NOP");
form(0x1c00, "WAIT");
form(0x3c00, "RTS");
form(0x4000, "INC", "MAR");
form(0x5900, "SXB", "A", "none", 0, 0xff);
form(0x5a00, "SXW", "A", "none", 0, 0xff);
form(0xf800, "CLEAR");
form(0xfc00, "HALT");
for (const [op, start] of [
  ["JMP", 0x0800],
  ["JSR", 0x2800],
] as const) {
  for (const [condition, prefix] of ["", "EQ,", "GE,", "MI,", "VS,"].entries()) {
    const base = start + condition * 0x400;
    form(base, op, prefix + "%", "target", 0xff, 0x1ff);
    form(base + 0x200, op, prefix + "FAR,%", "target", 0xff, 0x1ff);
  }
}
for (const [i, flag] of ["V", "C", "Z", "N"].entries()) {
  form(0x2400 + 0x100 * i, "SKIP", flag + ",%", "bit", 1, 0xff);
}
for (const [op, start] of [
  ["CMPR", 0x4800],
  ["CMP", 0x5000],
  ["ADD", 0x8000],
  ["SUBR", 0x8800],
  ["SUB", 0x9000],
  ["XNOR", 0xa000],
  ["XOR", 0xa800],
  ["AND", 0xb000],
  ["OR", 0xb800],
] as const) {
  for (const [i, shift] of [0, 1, 8, 16].entries()) {
    const prefix = shift ? "A<<" + shift + "," : "A,";
    form(start + 0x100 * i, op, prefix + "%", "register", 0x7f, 0xff);
    form(start + 0x400 + 0x100 * i, op, prefix + "#%", "immediate", 0xff, 0xff);
  }
}
for (const [i, reg] of ["A", "MDR", "MAR", "P"].entries()) {
  const field = reg === "P" ? "gpr" : "register";
  form(0x6000 + 0x100 * i, "LD", reg + ",%", field, reg === "P" ? 15 : 127, 0xff);
  form(0x6400 + 0x100 * i, "LD", reg + ",#%", "immediate", 0xff, 0xff);
}
for (const [op, base] of [
  ["RDRAM", 0x6800],
  ["WRRAM", 0xe800],
] as const) {
  for (const i of [0, 1, 2]) {
    form(base + 0x100 * i, op, i + ",A", "none", 0, 0xff);
    form(base + 0x400 + 0x100 * i, op, i + ",#%", "immediate", 0xff, 0xff);
  }
}
form(0x7000, "RDROM", "A");
form(0x7400, "RDROM", "#%", "immediate", 0x3ff);
form(0x7c00, "LD", "PL,#%", "immediate", 0xff, 0xff);
form(0x7d00, "LD", "PH,#%", "immediate", 0x7f, 0xff);
form(0x9800, "MUL", "%", "register", 0x7f);
form(0x9c00, "MUL", "#%", "immediate", 0xff);
for (const [i, op] of ["SHR", "ASR", "ROR", "SHL"].entries()) {
  form(0xc000 + 0x800 * i, op, "A,%", "register", 0x7f);
  form(0xc400 + 0x800 * i, op, "A,#%", "immediate", 31);
}
form(0xe000, "ST", "%,A", "register", 0x7f, 0xff);
form(0xe100, "ST", "%,MDR", "register", 0x7f, 0xff);
form(0xf000, "SWAP", "A,%", "gpr", 15);

const byMnemonic = Map.groupBy(forms, (entry) => entry.mnemonic);
// Store a compact high-byte lookup. No operand bits participate in opcode selection.
const highBytes = Array.from({ length: 256 }, (_, high) =>
  forms.find((entry) => ((high << 8) & ~(entry.mask | entry.ignored)) === entry.base),
);

/** Cx4 operations shared by register, immediate and shifted forms. */
const summaries: Readonly<Record<string, string>> = {
  ADD: "Add the operand to the accumulator.",
  AND: "Bitwise AND the accumulator with the operand.",
  ASR: "Shift the accumulator right, preserving its sign.",
  CLEAR: "Clear the accumulator, page register, RAM buffer and data pointer.",
  CMP: "Set flags for the accumulator minus the operand.",
  CMPR: "Set flags for the operand minus the accumulator.",
  HALT: "Halt the Cx4 processor.",
  INC: "Increment the memory address register.",
  JMP: "Jump to a word address if the optional condition holds.",
  JSR: "Call a subroutine if the optional condition holds.",
  LD: "Load a register from another register or an immediate value.",
  MUL: "Multiply the accumulator by the operand.",
  NOP: "No operation.",
  OR: "Bitwise OR the accumulator with the operand.",
  RDRAM: "Read a data RAM byte into the selected byte of the RAM buffer.",
  RDROM: "Read a word from the data ROM.",
  ROR: "Rotate the accumulator right.",
  RTS: "Return from a subroutine.",
  SHL: "Shift the accumulator left.",
  SHR: "Shift the accumulator right, filling high bits with zero.",
  SKIP: "Skip the next instruction when the flag matches the supplied bit.",
  ST: "Store the accumulator or memory data register in the selected register.",
  SUB: "Subtract the operand from the accumulator.",
  SUBR: "Subtract the accumulator from the operand.",
  SWAP: "Exchange the accumulator with a general-purpose register.",
  SXB: "Sign-extend the low byte of the accumulator.",
  SXW: "Sign-extend the low word of the accumulator.",
  WAIT: "Wait for the pending bus transfer to finish.",
  WRRAM: "Write the selected byte of the RAM buffer to data RAM.",
  XNOR: "Invert the exclusive OR of the accumulator and the operand.",
  XOR: "Exclusive-OR the accumulator with the operand.",
};

/** Supported Cx4 mnemonic and operand forms for editor completion and signature help. */
export const cx4Catalog: InstructionDescriptor[] = [...byMnemonic].map(([mnemonic, entries]) => ({
  mnemonic,
  summary: summaries[mnemonic],
  modes: entries.map((entry) => ({
    mode: hex(entry.base, 4),
    syntax: entry.operands.replace("%", entry.field),
    size: 2,
  })),
}));

/** Portable result of matching the Cx4 operand grammar. A null form reports an invalid spelling. */
interface Cx4Syntax extends ParsedInstructionOperands {
  /** A form plus either a static register encoding or a parsed immediate/word-PC expression. */
  cx4: {
    kind: "cx4-word";
    base: number;
    mask: number;
    value: number;
    scalar?: OperandScalar;
  } | null;
}

/** Parse register selectors and numeric expressions once, before instruction sizing and emission. */
export function parseCx4Operands(mnemonic: string, text: string): Cx4Syntax {
  const common = parseInstructionOperands(mnemonic, text, {
    registers: [],
    indexRegisters: [],
    commaIndex: false,
  });
  const parts = operandParts(text);
  // operandParts preserves quoted/nested commas and omits empty fields. Reject stray separators.
  let end = 0;
  for (const [index, part] of parts.entries()) {
    if (text.slice(end, part.start).trim() !== (index ? "," : "")) {
      return { ...common, cx4: null };
    }
    end = part.start + part.text.length;
  }
  if (text.slice(end).trim()) {
    return { ...common, cx4: null };
  }
  const fixed = parts.map((part) => part.text.toUpperCase().replace(/\s*<<\s*/g, "<<"));
  for (const entry of byMnemonic.get(mnemonic.toUpperCase()) ?? []) {
    if (
      parts.length !== entry.parts.length ||
      entry.parts.some((token, i) => i !== entry.slot && token !== fixed[i])
    ) {
      continue;
    }
    let value = 0;
    let scalar: OperandScalar | undefined;
    if (entry.slot >= 0) {
      const part = parts[entry.slot];
      if (entry.field === "register" || entry.field === "gpr") {
        // GPR-only opcodes encode the register in four bits. A general register operand uses $60-$6F.
        const reg = /^r(\d{1,2})$/i.exec(part.text);
        if (reg) {
          value = Number(reg[1]);
          if (value > 15) {
            continue;
          }
          if (entry.field === "register") {
            value += 0x60;
          }
        } else {
          const selector = /^reg\(\$([\da-f]{1,2})\)$/i.exec(part.text);
          if (!selector || entry.field === "gpr") {
            continue;
          }
          value = parseInt(selector[1], 16);
          if (value > entry.mask) {
            continue;
          }
        }
      } else {
        const immediate = entry.field === "immediate";
        if (part.text.startsWith("#") !== immediate) {
          continue;
        }
        const body = immediate ? part.text.slice(1).trim() : part.text;
        if (!body) {
          continue;
        }
        scalar = operandScalarSyntax(body, part.start + part.text.indexOf(body));
      }
    }
    return {
      ...common,
      // Only the variable scalar slot can refer to a symbol. Classify register and flag names
      // after matching the form so a jump to a label named A still resolves to that label.
      operands: common.operands.map((operand, index) => {
        if (operand.kind !== "memory" || (index === entry.slot && scalar)) {
          return operand;
        }
        const token = fixed[index];
        if (!/^(?:A|M[AD]R|P[HL]?|R\d{1,2}|[CNVZ])$/.test(token)) {
          return operand;
        }
        return { kind: "register", name: token.toLowerCase(), span: operand.span };
      }),
      cx4: {
        kind: "cx4-word",
        base: entry.base,
        mask: entry.mask,
        value,
        ...(scalar ? { scalar } : {}),
      },
    };
  }
  return { ...common, cx4: null };
}

/** A portable syntax copy can cross the plugin boundary before the resolution frame uses it. */
function hasCx4Syntax(operands: ParsedInstructionOperands): operands is Cx4Syntax {
  return (
    "cx4" in operands &&
    typeof operands.cx4 === "object" &&
    operands.cx4 !== null &&
    "kind" in operands.cx4 &&
    operands.cx4.kind === "cx4-word"
  );
}

/** Fixed-size little-endian words; relocatable operands retain their independent range check. */
export class TypedCx4 implements TypedArchitectureEncoder {
  /** Word fields retain their link expression until section placement. */
  readonly supportsRelocatable = true;
  /** Every supported form occupies exactly two output bytes. */
  estimate(frame: InstructionResolutionFrame) {
    return this.run(frame);
  }
  /** Emit the word chosen by the same form selector used in layout. */
  encode(frame: InstructionResolutionFrame, context: TypedEncoderContext) {
    return this.run(frame, context) !== 0;
  }
  private run(frame: InstructionResolutionFrame, context?: TypedEncoderContext): number {
    const { operands } = frame.instruction;
    if (!hasCx4Syntax(operands) || !operands.cx4) {
      throw frame.error("Unknown Cx4 instruction or operand form.");
    }
    const syntax = operands.cx4;
    const { base, mask, scalar } = syntax;
    if (frame.isRelocatable && scalar) {
      const field = frame.compileLink(scalar);
      return new RelocatableInstruction(frame, context)
        .field(linkBinary("|", linkConstant(base), field), {
          width: 2,
          kind: "absolute",
          checks: [{ expression: field, minimum: 0, maximum: mask }],
        })
        .finish("cx4-word");
    }
    frame.choose("cx4-word", 2);
    if (context) {
      const value = scalar ? frame.evaluate(scalar, "operand").value : syntax.value;
      if (!Number.isInteger(value) || value < 0 || value > mask) {
        throw frame.error("Cx4 operand outside its encoded field.");
      }
      context.emission.write2(base | value);
    }
    return 2;
  }
}

/** Dispatch PC and branch targets use words, while offsets and instruction sizes use bytes. */
export function decodeCx4Word(word: number, pc: number, p?: number, offset = 0) {
  if (!Number.isInteger(word) || word < 0 || word > 0xffff) {
    throw new RangeError("Cx4 opcode must be a 16-bit word.");
  }
  if (!Number.isInteger(pc) || pc < 0 || pc > 0x7fffff) {
    throw new RangeError("Cx4 word PC must fit in 23 bits.");
  }
  const entry = highBytes[word >>> 8];
  const value = word & (entry?.mask ?? 0);
  const mnemonic = entry?.mnemonic ?? "DW";
  let rendered = hex(value, 2);
  if (entry?.field === "bit") {
    rendered = String(value);
  }
  if (entry?.field === "gpr") {
    rendered = "R" + value;
  }
  if (entry?.field === "register") {
    rendered = value >= 0x60 && value <= 0x6f ? "R" + (value - 0x60) : "REG(" + rendered + ")";
  }
  const operands = entry?.operands.replace("%", rendered) ?? "";
  const spelling = (mnemonic + " " + operands).trimEnd();
  // Reserved words and ignored-bit aliases must preserve all sixteen bits on assembly.
  let source = spelling;
  if (!entry) {
    source = "dw " + hex(word, 4) + " ; reserved Cx4 word";
  } else if (word & entry.ignored) {
    source = "dw " + hex(word, 4) + " ; " + spelling;
  }

  let flow: DecodedInstruction["flow"] = { kind: "fallthrough", fallthrough: true };
  const references: DecodedInstruction["references"][number][] = [];
  const decodedOperands: DecodedInstruction["operands"][number][] = [];
  if (entry?.field === "register" || entry?.field === "gpr") {
    decodedOperands.push({ kind: "register", register: rendered, value });
  } else if (entry?.field === "target") {
    decodedOperands.push({ kind: "address", value });
  } else if (entry?.field === "bit") {
    decodedOperands.push({ kind: "bit", value });
  } else if (entry?.field === "immediate") {
    decodedOperands.push({ kind: "immediate", value });
  }
  if (entry?.field === "target") {
    const far = Boolean(word & 0x200);
    const conditional = /^(EQ|GE|MI|VS),/.test(operands);
    const call = mnemonic === "JSR";
    flow = { kind: "jump", fallthrough: false };
    if (call) {
      flow = { kind: "call", fallthrough: true };
    } else if (conditional) {
      flow = { kind: "conditionalBranch", fallthrough: true };
    }
    // At word $ff advance() may switch banks or halt before the opcode performs its transfer.
    let bank = p;
    if (!far) {
      bank = (pc & 255) === 255 ? undefined : pc >>> 8;
    }
    let reference: "call" | "jump" | "branch" = "jump";
    if (call) {
      reference = "call";
    } else if (conditional) {
      reference = "branch";
    }
    references.push({
      kind: reference,
      operandIndex: 0,
      ...(bank === undefined ? { indirect: true } : { address: (bank << 8) | value }),
    });
  } else if (mnemonic === "SKIP") {
    flow = { kind: "conditionalBranch", fallthrough: true };
    const targetAddress = (pc & 255) < 254 ? pc + 2 : undefined;
    decodedOperands.push({ kind: "address", targetAddress });
    references.push({
      kind: "branch",
      operandIndex: 1,
      ...(targetAddress === undefined ? { indirect: true } : { address: targetAddress }),
    });
  } else if (mnemonic === "RTS") {
    flow = { kind: "return", fallthrough: false, indirect: true };
  } else if (mnemonic === "WAIT") {
    flow = { kind: "wait", fallthrough: true };
  } else if (mnemonic === "HALT") {
    flow = { kind: "stop", fallthrough: false };
  }
  const instruction: DecodedInstruction = {
    architecture: "snes.cx4",
    specificationId: entry ? "snes.cx4." + entry.base.toString(16) : "snes.cx4.reserved",
    opcode: word & 255,
    mnemonic,
    mode: entry?.operands || "implied",
    offset,
    logicalAddress: pc,
    bytes: Uint8Array.of(word & 255, word >>> 8),
    size: 2,
    operands: decodedOperands,
    references,
    flow,
    effects: [],
  };
  return { instruction, source };
}

/** Decoder for the Cx4 word-addressed program space. The byte source holds little-endian cache words. */
export class Cx4Decoder {
  /** Report truncated words at the byte boundary without reading past the source. */
  decode(context: ArchitectureDecodeContext<{ p?: number }>): ArchitectureDecodeResult {
    if (
      !Number.isInteger(context.offset) ||
      context.offset < 0 ||
      context.offset >= context.source.length
    ) {
      return {
        kind: "error",
        code: "outOfBounds",
        offset: context.offset,
        message: "Cx4 instruction starts outside the byte source.",
      };
    }
    const lo = context.source.readByte(context.offset),
      hi = context.source.readByte(context.offset + 1);
    if (lo === undefined || hi === undefined) {
      return {
        kind: "error",
        code: "truncated",
        message: "Incomplete Cx4 cache word.",
        offset: context.offset,
        requiredBytes: 2,
        availableBytes: lo === undefined ? 0 : 1,
      };
    }
    return {
      kind: "instruction",
      instruction: decodeCx4Word(
        lo | (hi << 8),
        context.logicalAddress,
        context.state?.p,
        context.offset,
      ).instruction,
    };
  }
}
