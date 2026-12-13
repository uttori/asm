/** Check actor, register direction and pre-access latch state before accepting native ST018 rows. */
export function validateSt018Row(pc, address, value, status, flags) {
    if (status & ~0x8d) {
        return false;
    }
    if (flags === 8) {
        return !(pc & 3) && address === 0x40000010 && Boolean(status & 8);
    }
    if (flags === 10) {
        return !(pc & 3) && address === 0x40000000;
    }
    // Only banks $00–3F/$80–BF select the host window. A0 and A3–A7 mirror each register.
    if (flags & ~6 ||
        pc > 0xffffff ||
        (!(flags & 4) && pc !== 0) ||
        address > 0xffffff ||
        (address & 0x40ff00) !== 0x3800) {
        return false;
    }
    const port = address & 6;
    if (port === 6) {
        return false;
    }
    if (flags & 2) {
        return true;
    }
    if (port === 4) {
        return value === status;
    }
    if (port === 0 && status & 1) {
        return true;
    }
    return value === 0;
}
/** Stock command $F6 returns four bytes. Require proof of each latch handoff in this capture. */
export class St018Checksum {
    caller;
    dispatched = false;
    published;
    reply = [];
    /** Return the caller PC followed by the four observed bytes in transfer order on the final read. */
    observe(pc, address, value, status, flags) {
        const port = address & 6;
        const write = Boolean(flags & 2);
        if (!(flags & 8)) {
            if (write && port === 2) {
                // A new command cannot inherit a pending input or an unread response.
                this.caller = flags === 6 && value === 0xf6 && (status & 0x89) === 0x80 ? pc : undefined;
                this.dispatched = false;
                this.published = undefined;
                this.reply = [];
                return undefined;
            }
            if (write && port === 4 && value & 1) {
                this.caller = undefined;
            }
            // Status polls, signal acknowledgements and empty output reads transfer no response byte.
            if (write || port !== 0 || !(status & 1)) {
                return undefined;
            }
        }
        if (this.caller === undefined) {
            return undefined;
        }
        // The stock dispatch loop takes commands at $1C0. Its reply helper stores a byte at $788.
        if (flags === 8 && pc === 0x1c0 && !this.dispatched && value === 0xf6) {
            this.dispatched = true;
            return undefined;
        }
        if (flags === 10 &&
            pc === 0x788 &&
            this.dispatched &&
            !(status & 1) &&
            this.published === undefined) {
            this.published = value;
            return undefined;
        }
        if (flags === 4 && value === this.published) {
            this.reply.push(value);
            this.published = undefined;
            if (this.reply.length < 4) {
                return undefined;
            }
            const result = this.caller.toString(16).padStart(6, "0") + Buffer.from(this.reply).toString("hex");
            this.caller = undefined;
            return result;
        }
        // An overwrite, another ARM handler or a DMA consumer breaks ownership of this exchange.
        this.caller = undefined;
        return undefined;
    }
}
//# sourceMappingURL=st018-ports.js.map