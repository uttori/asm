/** Native rows hold clock and instruction ordinal (u64), PC and bus address (u24), value, SR and flags. */
export declare const DSP1_PORT_ROW_BYTES = 25;
/** ST018 rows retain both 32-bit ARM addresses, including the device-side owner PC. */
export declare const ST018_PORT_ROW_BYTES = 27;
/**
 *
 */
export declare const ST018_STOCK_FIRMWARE = "6df209ab5d2524d1839c038be400ae5eb20dafc14a3771a3239cd9e8acd53806";
/** Require the exact native terminal row count, including zero on an idle DSP-1 board. */
export declare function verifyDsp1PortDescriptor(firmware: unknown, scope: unknown, bytes: unknown, rows: unknown): void;
/** Custom ST018 firmware can supply raw mailbox observations. Only the stock image has a known protocol. */
export declare function verifySt018PortDescriptor(firmware: unknown, scope: unknown, bytes: unknown, rows: unknown): void;
/** Device-asset reads share the primary clock/ordinal and carry a one-byte kind plus four u32 fields. */
export declare const DEVICE_ASSET_ROW_BYTES = 33;
/** Legacy contexts omit both fields. New S-CPU contexts seal even an empty device stream. */
export declare function verifyDeviceAssetDescriptor(scope: unknown, bytes: unknown, rows: unknown): void;
//# sourceMappingURL=cartridge-ports.d.ts.map