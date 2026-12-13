# Capture formats

Internal module. For command-line use, see [uttori-asm](../cli/README.md).

ACT2 framing, payload validation, bounded archive reading and durable-prefix recovery. Offline consumers depend on this package without loading the debugger or DAP. Recording orchestration belongs to `#debug-adapter`; transport belongs to the emulator sidecar.

Readers preserve scope, sequence, checksum, byte-budget and cancellation checks. The package also verifies capture context directories, decodes NES bus, PPU and timeline payloads, and exports chunks as JSON. Archive identities remain provenance after original import inputs are removed.
