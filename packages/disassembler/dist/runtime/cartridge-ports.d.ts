import { type CaptureInstructionV2, type CaptureInstructionDetail } from "#capture";
/** Open the optional native stream alongside its owning S-CPU ACT2. Rows stay in bounded buffers. */
export declare function openCartridgePorts(file: string, maxBytes: number, isComplete?: () => Promise<boolean>): Promise<{
    /** Join sparse accesses to their exact ACT2 dispatch without retaining earlier chunks. */
    project(instructions: readonly CaptureInstructionV2[]): CaptureInstructionDetail[];
    /** Verify the consumed rows before the importer may publish any staged facts. */
    finish(): void;
    close(): void;
} | undefined>;
//# sourceMappingURL=cartridge-ports.d.ts.map