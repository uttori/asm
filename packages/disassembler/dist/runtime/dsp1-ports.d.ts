/** Only machine-selected data register accesses in RQM are eligible for command decoding. */
export declare class Dsp1Multiply {
    private bytes;
    private caller?;
    /** Recognize command $00 with two signed Q15 input words and one observed output word. */
    observe(pc: number, value: number, sr: number, flags: number): string | undefined;
}
//# sourceMappingURL=dsp1-ports.d.ts.map