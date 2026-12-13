/** Hover/completion syntax strings keyed by addressing mode. */
const syntax = {
    implied: "",
    accumulator: "A",
    immediate: "#value",
    zeroPage: "zp",
    zeroPageIndexedX: "zp,x",
    zeroPageIndexedY: "zp,y",
    absolute: "addr",
    absoluteIndexedX: "addr,x",
    absoluteIndexedY: "addr,y",
    absoluteLongIndexedX: "long,x",
    indirect: "(addr)",
    zeroPageIndirect: "(zp)",
    zeroPageIndirectLong: "[zp]",
    indexedIndirectX: "(zp,x)",
    indirectIndexedY: "(zp),y",
    absoluteIndexedIndirect: "(addr,x)",
    zeroPageIndirectIndexedZ: "(zp),z",
    stackRelative: "offset,s",
    stackRelativeIndirectIndexedY: "(offset,s),y",
    relative: "target",
    relative16: "target",
    zeroPageRelative: "zp,target",
    accumulatorRelative: "A,target",
    zeroPageImmediate: "zp,#value",
    specialPage: "$FFnn",
    blockTransfer: "source,destination,length",
    immediateZeroPage: "#value,zp",
    immediateZeroPageIndexedX: "#value,zp,x",
    immediateAbsolute: "#value,addr",
    immediateAbsoluteIndexedX: "#value,addr,x",
    basePageIndirectIndexedZ: "[zp],z",
    quadAccumulator: "Q",
};
/** Documented-mnemonic summaries. Unofficial ops fall back in {@link buildInstructionCatalog}. */
const summaries = {
    ADC: "Add memory to the accumulator with carry.",
    AND: "Bitwise AND memory with the accumulator.",
    ASL: "Shift left one bit.",
    BCC: "Branch when carry is clear.",
    BCS: "Branch when carry is set.",
    BEQ: "Branch when equal (zero set).",
    BIT: "Test accumulator bits without storing a result.",
    BMI: "Branch when negative.",
    BNE: "Branch when not equal (zero clear).",
    BPL: "Branch when positive or zero.",
    BRA: "Branch always.",
    BRK: "Trigger a software interrupt.",
    BVC: "Branch when overflow is clear.",
    BVS: "Branch when overflow is set.",
    CLC: "Clear carry.",
    CLD: "Clear decimal mode.",
    CLI: "Clear the interrupt disable flag.",
    CLV: "Clear overflow.",
    CMP: "Compare memory with the accumulator.",
    CPX: "Compare memory with X.",
    CPY: "Compare memory with Y.",
    CPZ: "Compare memory with Z.",
    DEA: "Decrement the accumulator.",
    DEC: "Decrement the operand.",
    DEX: "Decrement X.",
    DEY: "Decrement Y.",
    DEZ: "Decrement Z.",
    EOR: "Exclusive-OR memory with the accumulator.",
    INA: "Increment the accumulator.",
    INC: "Increment the operand.",
    INX: "Increment X.",
    INY: "Increment Y.",
    INZ: "Increment Z.",
    JMP: "Jump to an address.",
    JSR: "Call a subroutine.",
    LDA: "Load the accumulator.",
    LDX: "Load X.",
    LDY: "Load Y.",
    LDZ: "Load Z.",
    LSR: "Shift right one bit, filling the high bit with zero.",
    NOP: "Perform no operation.",
    ORA: "Bitwise OR memory with the accumulator.",
    PHA: "Push the accumulator onto the stack.",
    PHP: "Push processor status onto the stack.",
    PHX: "Push X onto the stack.",
    PHY: "Push Y onto the stack.",
    PLA: "Pull the accumulator from the stack.",
    PLP: "Pull processor status from the stack.",
    PLX: "Pull X from the stack.",
    PLY: "Pull Y from the stack.",
    ROL: "Rotate left through carry.",
    ROR: "Rotate right through carry.",
    RTI: "Return from an interrupt.",
    RTS: "Return from a subroutine.",
    SBC: "Subtract memory and borrow from the accumulator.",
    SEC: "Set carry.",
    SED: "Set decimal mode.",
    SEI: "Set the interrupt disable flag.",
    STA: "Store the accumulator.",
    STP: "Stop the processor.",
    STX: "Store X.",
    STY: "Store Y.",
    TAX: "Copy the accumulator to X.",
    TAY: "Copy the accumulator to Y.",
    TRB: "Test and clear memory bits selected by the accumulator.",
    TSB: "Test and set memory bits selected by the accumulator.",
    TSX: "Copy the stack pointer to X.",
    TXA: "Copy X to the accumulator.",
    TXS: "Copy X to the stack pointer.",
    TYA: "Copy Y to the accumulator.",
    WAI: "Wait for an interrupt.",
};
/** Handle reused opcodes and bit numbers encoded in the mnemonic. */
function summaryFor(mnemonic, entries, hasZ) {
    if (summaries[mnemonic]) {
        return summaries[mnemonic];
    }
    // CPUs with a Z register reuse the CMOS store-zero mnemonic for a register store.
    if (mnemonic === "STZ") {
        return hasZ ? "Store Z." : "Store zero in memory.";
    }
    const bit = mnemonic.at(-1);
    switch (mnemonic.slice(0, -1)) {
        case "BBR":
        case "BBC":
            return `Branch if bit ${bit} is clear.`;
        case "BBS":
            return `Branch if bit ${bit} is set.`;
        case "RMB":
        case "CLB":
            return `Clear bit ${bit}.`;
        case "SMB":
        case "SEB":
            return `Set bit ${bit}.`;
        default:
            return entries.some((entry) => !entry.documented)
                ? "Undocumented NMOS 6502 instruction."
                : `${mnemonic} instruction.`;
    }
}
/**
 * Groups forms by mnemonic for editor tooling (hover, completion, signatures).
 *
 * @param forms Assembly forms for one CPU.
 * @returns Sorted instruction descriptors.
 */
export function buildInstructionCatalog(forms) {
    const grouped = new Map();
    for (const form of forms) {
        const entries = grouped.get(form.mnemonic) ?? [];
        entries.push(form);
        grouped.set(form.mnemonic, entries);
    }
    const hasZ = grouped.has("LDZ");
    return [...grouped.entries()]
        .toSorted(([left], [right]) => left.localeCompare(right))
        .map(([mnemonic, entries]) => ({
        mnemonic,
        summary: summaryFor(mnemonic, entries, hasZ),
        modes: entries.map((form) => ({
            mode: form.mode,
            syntax: syntax[form.mode],
            opcode: form.opcode,
            size: form.encoding.length + form.operands.reduce((size, operand) => size + operand.width, 0),
        })),
    }));
}
//# sourceMappingURL=catalog.js.map