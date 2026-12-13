import path from "node:path";

import { aresExecutable, aresFrontend, type AresFrontend } from "#debug-sidecar-ares/launch";

/** A local executable and optional launch overrides shared by Run and Debug. */
export interface EmulatorRuntimeBinding {
  /** Selects live execution when constructing a VS Code launch. */
  readonly backend: "ares";
  /** Absolute path to the selected executable. */
  readonly emulator: string;
  /** Overrides filename detection for renamed builds. */
  readonly aresFrontend?: AresFrontend;
  /** Writable directory for settings.bml. Defaults to ~/.uttori-asm/ares. */
  readonly settingsDirectory?: string;
  /** Root under which ares creates a folder per system for saves and states. */
  readonly saveDirectory?: string;
  /** System for a headerless cartridge. Defaults to Super Famicom. */
  readonly aresSystem?: string;
  /** When omitted, desktop Run respects the user’s boot preference. */
  readonly fastBoot?: boolean;
}

/** Toolbar commands run outside VS Code's launch variable substitution. */
function localPath(value: unknown, root: string): string | undefined {
  if (typeof value !== "string" || !value.trim()) {
    return undefined;
  }
  const expanded = value.replaceAll("${workspaceFolder}", root);
  return expanded.includes("${") ? undefined : path.resolve(root, expanded);
}

/**
 * Use one unambiguous ares launch configuration for toolbar commands. Multiple profiles
 * can select different games or emulators, so fall back to the user's path in that case.
 */
export function runtimeBindingFromLaunch(
  configurations: readonly unknown[],
  root: string,
  configuredPath?: string,
): EmulatorRuntimeBinding | undefined {
  const fallback = localPath(configuredPath, root);
  const bindings = new Map<string, EmulatorRuntimeBinding>();
  for (const candidate of configurations) {
    if (!candidate || typeof candidate !== "object") {
      continue;
    }
    const config: Record<string, unknown> = { ...candidate };
    if (config.type !== "uttori-asm" || config.request !== "launch" || config.backend !== "ares") {
      continue;
    }
    const emulator = localPath(config.emulator ?? configuredPath, root);
    const saveDirectory = localPath(config.saveDirectory, root);
    const settingsDirectory = localPath(config.settingsDirectory, root);
    // Never redirect an explicit save or settings location when a variable cannot be resolved.
    if (
      !emulator ||
      (config.saveDirectory !== undefined && !saveDirectory) ||
      (config.settingsDirectory !== undefined && !settingsDirectory)
    ) {
      if (fallback) {
        throw new Error(
          "Could not resolve an ares launch path. Use an absolute path or ${workspaceFolder} for toolbar commands.",
        );
      }
      return undefined;
    }
    const binding: EmulatorRuntimeBinding = {
      backend: "ares",
      emulator: aresExecutable(emulator),
      ...(typeof config.aresFrontend === "string"
        ? { aresFrontend: aresFrontend(emulator, config.aresFrontend) }
        : {}),
      ...(saveDirectory ? { saveDirectory } : {}),
      ...(settingsDirectory ? { settingsDirectory } : {}),
      ...(typeof config.aresSystem === "string" ? { aresSystem: config.aresSystem } : {}),
      ...(typeof config.fastBoot === "boolean" ? { fastBoot: config.fastBoot } : {}),
    };
    bindings.set(JSON.stringify(binding), binding);
  }
  if (bindings.size === 1) {
    return bindings.values().next().value;
  }
  return fallback ? { backend: "ares", emulator: aresExecutable(fallback) } : undefined;
}
