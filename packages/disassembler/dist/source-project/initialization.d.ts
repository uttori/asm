/** Owns the destination preflight and publishes only files verified in the sibling staging tree. */
export declare class SourceInitialization {
    #private;
    constructor(destination: string);
    /** Keep ROM companion screenshots private while allowing unrelated images to be authored. */
    ignoreFile(rom: string): string;
    /** Capture and preserve existing JSONC, adding only missing setup values. */
    editorFile(name: string, defaults: Record<string, unknown>): string;
    /** Only supply a README for a destination without one. */
    readme(text: string): string | undefined;
    /** Honor existing repository hooks in disposable staging before publishing any real files. */
    commit(staging: string): Promise<void>;
    /** Publish the verified staging tree and preserve the original checkout on a reported failure. */
    publish(staging: string, signal?: AbortSignal): Promise<void>;
}
//# sourceMappingURL=initialization.d.ts.map