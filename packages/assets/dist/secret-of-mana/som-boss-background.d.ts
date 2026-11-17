/** A six-byte rectangle in an FF boss frame; coordinates and dimensions use 8-pixel cells. */
export interface BossBackgroundRectangle {
    /** Left edge in 8-pixel cells within the frame. */
    x: number;
    /** Top edge in 8-pixel cells within the frame. */
    y: number;
    /** Horizontal span in 8-pixel cells. */
    width: number;
    /** Vertical span in 8-pixel cells. */
    height: number;
    /** Near pointer in bank C1; it addresses a raw/masked stream header. */
    source: number;
}
/** The signed pixel origin precedes count-bounded rectangles; collision data is separate. */
export interface BossBackgroundFrame {
    /** Signed pixel origin applied before drawing rectangles. */
    originX: number;
    /** Signed pixel origin applied before drawing rectangles. */
    originY: number;
    /** Background rectangles emitted in native order. */
    rectangles: BossBackgroundRectangle[];
}
/** Decode only the FF pose prefix; `consumed` never absorbs the following collision records. */
export declare function decodeBossBackgroundFrame(source: Uint8Array): {
    frame: BossBackgroundFrame;
    consumed: number;
};
/** Encode an FF pose prefix without allocating or changing its bank-C1 stream pointers. */
export declare function encodeBossBackgroundFrame(frame: BossBackgroundFrame): Uint8Array<ArrayBuffer>;
/**
 * Decode 1..65535 caller-bounded bytes. Ordinary maps use two-byte words;
 * Mode 7 maps use one-byte cells and may stop on an odd count. Zero tag is raw.
 */
export declare function decodeBossTilemap(source: Uint8Array, size: number): {
    data: Uint8Array<ArrayBuffer>;
    consumed: number;
    tag: number;
};
/** Encode byte cells or word cells; callers retain the storage tag, extent and original token choices. */
export declare function encodeBossTilemap(data: Uint8Array, tag?: number): Uint8Array<ArrayBuffer>;
//# sourceMappingURL=som-boss-background.d.ts.map