import type { DataStructHost } from "./data-struct-engine.js";
/** Visit scalar expressions at UTF-16 offsets into the literal for editor reference attribution. */
export declare function visitDataTypeExpressions(initializer: string, visitor: (text: string, offset: number) => void): void;
/** Address-free layouts are reused across distinct instances and reinstalled in source order each pass. */
export declare class DataTypeEngine {
    private readonly host;
    private readonly types;
    private readonly emitted;
    private readonly initializers;
    constructor(host: DataStructHost);
    /** Reset declaration and instance ownership at a pass boundary. Parsed values may be reused. */
    reset(): void;
    /** Whether this pass has declared an address-free layout of this name. */
    has(name: string): boolean;
    /** Both layout kinds share the namespace of named records emitted in this pass. */
    claimInstance(name: string): void;
    /** Install a closed layout. A field can use a scalar or a previously declared layout. */
    define(name: string, declarations: readonly string[], validatorId?: string): void;
    /** Size from the initializer's structure during layout and resolve scalar expressions during emission. */
    emit(instanceName: string | undefined, typeName: string, initializer: string): void;
}
//# sourceMappingURL=data-type-engine.d.ts.map