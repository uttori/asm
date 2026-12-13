import { type AssetSourceHost } from "#workflows/asset-interchange";
import { type SourceOperation } from "#workflows/source";
/** Bundled hosts provide the private plugin without relying on a project-local installation. */
export declare const somSourceHost: import("#workflows/source").SourceWorkflowHost;
/** Run a source operation against the bundled SoM plugin host. */
export declare const executeSourceOperation: (operation: SourceOperation) => Promise<unknown>;
/** Asset host that inspects SoM Git source projects through the bundled plugin. */
export declare const somAssetSourceHost: AssetSourceHost;
/** Inspect a project with the same plugin registrations used by its source and asset operations. */
export declare const inspectSourceProject: AssetSourceHost["inspect"];
//# sourceMappingURL=source-host.d.ts.map