/**
 * Compile an explicitly admitted command token, including its `${...}` delimiters.
 * Party names select the live twelve-byte name records; wait counts are event updates,
 * not milliseconds. Zero waits for fresh input from the talking actor's controller.
 * Unknown commands and selectors fail rather than becoming literal dialogue glyphs.
 */
export function encodeSomDialogueCommand(text) {
    const names = ["${boy}", "${girl}", "${sprite}"];
    const index = names.indexOf(text);
    if (index >= 0) {
        return { family: "party-name", bytes: Uint8Array.of(0x57, index) };
    }
    if (text === "${wait}") {
        return { family: "wait", bytes: Uint8Array.of(0x28, 0) };
    }
    if (text === "${end}") {
        return { family: "end", bytes: Uint8Array.of(0) };
    }
    const parameter = /^\${(wait|column):(0|[1-9]\d*)}$/.exec(text);
    if (parameter) {
        const value = Number(parameter[2]);
        if (!Number.isSafeInteger(value) || value > 255) {
            throw new Error(`Dialogue ${parameter[1]} must fit one unsigned byte.`);
        }
        // The renderer uses this operand directly as an absolute glyph-buffer index.
        if (parameter[1] === "column") {
            return { family: "column", bytes: Uint8Array.of(0x5c, value) };
        }
        return { family: "wait", bytes: Uint8Array.of(0x28, value) };
    }
    const windows = new Map([
        ["${openDialogue}", 0x50],
        ["${closeDialogue}", 0x51],
        ["${clearDialogue}", 0x52],
    ]);
    const opcode = windows.get(text);
    if (opcode !== undefined) {
        return { family: "text-window", bytes: Uint8Array.of(opcode) };
    }
    throw new Error(`Unsupported dialogue command token ${text}.`);
}
//# sourceMappingURL=som-dialogue-command.js.map