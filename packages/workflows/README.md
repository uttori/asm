# Shared workflows

Internal module. For command-line use, see [uttori-asm](../cli/README.md).

Node-hosted source project and asset operations shared by CLI and editor workers. Operations preserve authored source, use verified build inputs, and expose explicit Git preparation, preview, application and recovery.

Import source operations from `#workflows/source`, source conversion from `#workflows/asset-source`, and saved-file interchange from `#workflows/asset-interchange`. Progress and cancellation belong to each request; publication checks belong to the supplied host. Lightweight workers can validate requests with `readSourceOperation()` from `#workflows/source-requests`; `#workflows/asset-source-edits` locates and edits `includeAsset` calls.

Use `#workflows/build` for explicit native object assembly, indexed libraries, linking and composed builds. See [linked build commands, manifests and editor configuration](LINKED-BUILDS.md). Lightweight worker contracts are available from `#workflows/build-contracts`.
