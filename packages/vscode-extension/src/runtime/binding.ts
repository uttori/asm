import * as fs from "node:fs";
import * as path from "node:path";

import type { EmulatorRuntimeBinding } from "../debug/session.js";

/** Report missing local runtime paths before launching a sidecar that cannot start. */
export function missingRuntimePath(binding: EmulatorRuntimeBinding): string | undefined {
  return [binding.runtimeManifest, binding.emulator, binding.runtimeDirectory].find(
    (file) => !fs.existsSync(file),
  );
}

/** Narrow launch configuration JSON to plain objects before reading fields. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reuses an unambiguous explicit live launch for the Run/Debug build commands.
 * Saved picker bindings still take precedence. Runtime verification occurs at launch.
 * @param configurations Workspace launch configurations.
 * @param root Owning workspace folder.
 * @returns One complete runtime, or no implicit selection.
 */
export const runtimeBindingFromLaunch = (
  configurations: readonly unknown[],
  root: string,
): EmulatorRuntimeBinding | undefined => {
  const bindings = new Map<string, EmulatorRuntimeBinding>();
  for (const configuration of configurations) {
    if (!isRecord(configuration)) {
      continue;
    }
    const config = configuration;
    if (config.type !== "uttori-asm" || config.request !== "launch" || config.backend !== "ares") {
      continue;
    }
    const resolve = (value: unknown): string | undefined => {
      if (typeof value !== "string" || !value.trim()) {
        return undefined;
      }
      const expanded = value.replaceAll("${workspaceFolder}", root);
      return expanded.includes("${") ? undefined : path.resolve(root, expanded);
    };
    const runtimeManifest = resolve(config.runtimeManifest);
    const emulator = resolve(config.emulator);
    const runtimeDirectory = resolve(config.runtimeDirectory);
    const saveDirectory = resolve(config.saveDirectory);
    if (!runtimeManifest || !emulator || !runtimeDirectory) {
      continue;
    }
    // An unresolved save pin must not silently fall back to runtime-local saves.
    if (config.saveDirectory !== undefined && !saveDirectory) {
      continue;
    }
    const binding: EmulatorRuntimeBinding = {
      backend: "ares",
      runtimeManifest,
      emulator,
      runtimeDirectory,
      ...(saveDirectory ? { saveDirectory } : {}),
      ...(typeof config.aresSystem === "string" ? { aresSystem: config.aresSystem } : {}),
      ...(typeof config.fastBoot === "boolean" ? { fastBoot: config.fastBoot } : {}),
    };
    bindings.set(JSON.stringify(binding), binding);
  }
  return bindings.size === 1 ? [...bindings.values()][0] : undefined;
};
