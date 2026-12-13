/** Declared NES output bounds tied to the original cartridge identity. */
export interface NesSourceLayout {
    /** Selects the NES layout contract. */
    readonly format: "uttori-nes-layout";
    /** Version of the layout envelope. */
    readonly version: 1;
    /** SHA-256 identity of the bound original cartridge. */
    readonly romSha256: string;
    /** Expected cartridge output size in bytes. */
    readonly size: number;
    /** Reserved state declarations, emitted as an empty list by the NES initializer. */
    readonly states: readonly unknown[];
    /** Reserved extent declarations, emitted as an empty list by the NES initializer. */
    readonly extents: readonly unknown[];
}
/** Check the NES layout envelope against the project identity without rewriting JSON fields. */
export declare function assertNesSourceLayout(value: unknown, romSha256: string): asserts value is NesSourceLayout;
//# sourceMappingURL=source-layout-contract.d.ts.map