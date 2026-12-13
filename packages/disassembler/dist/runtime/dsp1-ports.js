/** Only machine-selected data register accesses in RQM are eligible for command decoding. */
export class Dsp1Multiply {
    bytes = [];
    caller;
    /** Recognize command $00 with two signed Q15 input words and one observed output word. */
    observe(pc, value, sr, flags) {
        if (flags & 1) {
            return undefined;
        } // Status polling does not consume the data register.
        const write = Boolean(flags & 2);
        const owned = Boolean(flags & 4);
        if (!owned || !(sr & 0x80) || sr & 4) {
            // DRC marks a new eight-bit command. An unowned byte or premature transfer breaks the chain.
            this.caller = owned && write && (sr & 0x84) === 0x84 && value === 0 ? pc : undefined;
            this.bytes = [];
            return undefined;
        }
        if (this.caller === undefined) {
            return undefined;
        }
        const index = this.bytes.length;
        const expectingArgument = index < 4;
        if (write !== expectingArgument || Boolean(sr & 0x10) !== Boolean(index & 1)) {
            this.caller = undefined;
            return undefined;
        }
        this.bytes.push(value);
        if (this.bytes.length === 6) {
            const result = this.caller.toString(16).padStart(6, "0") + Buffer.from(this.bytes).toString("hex");
            this.caller = undefined;
            return result;
        }
        return undefined;
    }
}
//# sourceMappingURL=dsp1-ports.js.map