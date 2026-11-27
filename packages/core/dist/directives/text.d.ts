import { type TextEncodingEngine } from "../services/text-encoding-engine.js";
import type { DirectiveRegistry } from "./registry.js";
/** Both layout and emission use the same encoding, independent of legacy character table state. */
export declare function registerTextDirectives(registry: DirectiveRegistry, codecs: TextEncodingEngine, host: {
    readonly canEmitBytes: boolean;
    outputWriter: {
        step(bytes: number): void;
        writeBytes(bytes: number[]): void;
    };
}): void;
//# sourceMappingURL=text.d.ts.map