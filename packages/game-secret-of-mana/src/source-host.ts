import { savedAssetSourceHost, type AssetSourceHost } from "#workflows/asset-interchange";
import {
  createSourceWorkflowHost,
  executeSourceOperation as execute,
  inspectSourceProject as inspect,
  type SourceOperation,
} from "#workflows/source";

/** Bundled hosts provide the private plugin without relying on a project-local installation. */
export const somSourceHost = createSourceWorkflowHost([
  ["secret-of-mana", async () => (await import("./assembly.js")).default],
]);
/** Run a source operation against the bundled SoM plugin host. */
export const executeSourceOperation = (operation: SourceOperation) =>
  execute(operation, somSourceHost);
/** Asset host that inspects SoM Git source projects through the bundled plugin. */
export const somAssetSourceHost: AssetSourceHost = {
  ...savedAssetSourceHost,
  inspect: (directory, overlays, signal) => inspect(directory, overlays, signal, somSourceHost),
};

/** Inspect a project with the same plugin registrations used by its source and asset operations. */
export const inspectSourceProject: AssetSourceHost["inspect"] = (directory, overlays, signal) =>
  somAssetSourceHost.inspect(directory, overlays, signal);
