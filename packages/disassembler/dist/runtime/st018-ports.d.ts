/** Check actor, register direction and pre-access latch state before accepting native ST018 rows. */
export declare function validateSt018Row(pc: number, address: number, value: number, status: number, flags: number): boolean;
/** Stock command $F6 returns four bytes. Require proof of each latch handoff in this capture. */
export declare class St018Checksum {
    private caller?;
    private dispatched;
    private published?;
    private reply;
    /** Return the caller PC followed by the four observed bytes in transfer order on the final read. */
    observe(pc: number, address: number, value: number, status: number, flags: number): string | undefined;
}
//# sourceMappingURL=st018-ports.d.ts.map