import type { RoomAsset, RoomPreview } from "./som-room-assets.js";
/** Read exact current bytes at CPU addresses. The host supplies mapper/mirror policy and source attribution. */
export type SomRoomNativeReader = (address: number, size: number) => Uint8Array;
/** Native phase-zero transfers selected by the gameplay background scheduler. */
export declare function readSomRoomScheduledSlots(selector: number, reader: SomRoomNativeReader): {
    descriptor: number;
    source: number;
    bytes: number;
    destination: number;
}[];
/** One complete loader-owned tile. Low native planes are editable; descriptor-selected upper planes are fixed. */
export interface SomRoomNativeTile {
    /** CPU address of the loader transfer source. */
    readonly address: number;
    /** Planar bit depth of the transferred tile data. */
    readonly depth: 2 | 3 | 4;
    /** Descriptor constant selecting fixed upper planes. */
    readonly constant: number;
    /** VRAM destination word for the transfer. */
    readonly destination: number;
    /** Raw native bytes read from the transfer source. */
    readonly native: Uint8Array;
    /** Expanded four-plane index tile for editing and preview. */
    readonly indexes: Uint8Array;
}
/** Room load and scheduled phase-zero transfers retain their owners, including overwritten and unused sources. */
export interface SomRoomNativeState {
    /** Captured preview sidecar paired with native reads. */
    readonly preview: RoomPreview;
    /** Complete loader transfer inventory in dispatch order. */
    readonly inventory: readonly SomRoomNativeTile[];
    /** Physical tile slots indexed by VRAM tile number. */
    readonly physical: readonly (SomRoomNativeTile | undefined)[];
    /** CPU address of the room palette upload. */
    readonly paletteAddress: number;
}
/** Decode the fixed 384-metatile MSB stream. Short deltas wrap the low byte; signed deltas carry through the word. */
export declare function decodeSomRoomMetatiles(bytes: Uint8Array): Uint16Array;
/**
 * Reconstruct the researched initial Mode-1 loader using current normal-build bytes.
 * Show scheduled background slots at their native phase zero. Native format 7, partial tiles
 * and unbounded pointers fail closed. Camera motion, animation timing and actors are outside this view.
 */
export declare function loadSomRoomNative(room: RoomAsset, reader: SomRoomNativeReader): SomRoomNativeState;
//# sourceMappingURL=som-room-native.d.ts.map