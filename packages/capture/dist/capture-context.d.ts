import { type CaptureFileMetadata, type CaptureFileHeader } from "./capture-file.js";
/** Authenticate a companion instruction stream against the parent session, clock window and terminal count. */
export declare function verifyCartridgeCompanion(chip: "superfx" | "sa1" | "spc700" | "cx4", directory: string, identity: Pick<CaptureFileMetadata, "romContentSha256" | "producer"> & Partial<Pick<CaptureFileHeader, "clock">>, boundaries: Record<string, unknown>, present: boolean, signal?: AbortSignal): Promise<void>;
/** Compatibility entry point for existing GSU-only capture clients. */
export declare const verifySuperFxCompanion: (directory: string, identity: Pick<CaptureFileMetadata, "producer" | "romContentSha256"> & Partial<Pick<CaptureFileHeader, "clock">>, boundaries: Record<string, unknown>, present: boolean, signal?: AbortSignal | undefined) => Promise<void>;
/** Authenticate every companion artifact while its original import is still present. */
export declare const verifyCaptureContext: (directory: string, identity: Pick<CaptureFileMetadata, "romContentSha256" | "romFileSha256" | "producer">, signal?: AbortSignal) => Promise<void>;
/** Authenticate retained replay inputs without requiring disposable graphics or screenshots. */
export declare const verifyCaptureReplayContext: (directory: string, identity: Pick<CaptureFileMetadata, "romContentSha256" | "romFileSha256" | "producer">, signal?: AbortSignal) => Promise<void>;
//# sourceMappingURL=capture-context.d.ts.map