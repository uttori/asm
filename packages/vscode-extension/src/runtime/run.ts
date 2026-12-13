import childProcess, { type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { access, mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

import {
  aresExecutable,
  aresFrontend,
  aresSettingsDirectory,
  requestAresQuit,
} from "#debug-sidecar-ares/launch";

import type { EmulatorRuntimeBinding } from "./binding.js";

// A new launch can switch frontends. Stop the old process using its own launch mode.
const desktopRuns = new WeakSet<ChildProcess>();

/** Check the actual executable, including the binary inside a macOS app. */
export async function checkedEmulator(selected: string): Promise<string> {
  const executable = aresExecutable(selected);
  try {
    if (!(await stat(executable)).isFile()) {
      throw new Error("Expected a file.");
    }
    await access(executable, constants.X_OK);
  } catch (error) {
    throw new Error(
      `Cannot run ares at '${executable}'. Check asm.ares.path or the launch configuration.`,
      { cause: error },
    );
  }
  return executable;
}

/** Wait for the previous watched process to release its saves before starting another. */
export async function stopWatchedAres(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  // Normal launches are unreferenced. Keep the event loop alive through the exit event.
  child.ref();
  const timeout = AbortSignal.timeout(5000);
  const exited = once(child, "exit", { signal: timeout });
  try {
    requestAresQuit(child, desktopRuns.has(child) ? "desktop" : "headless");
    await exited;
  } catch (error) {
    throw new Error("The watched ares process did not stop. Close it before restarting.", {
      cause: error,
    });
  } finally {
    child.unref();
  }
}

/**
 * Run a cartridge directly without a debug adapter or a GDB listener. Only a watched
 * process can be replaced, and only after the new program and executable are ready.
 */
export async function runAres(
  binding: EmulatorRuntimeBinding,
  program: string,
  expectedSha256?: string,
  previous?: ChildProcess,
  sourceOriginal = false,
): Promise<ChildProcess> {
  const executable = await checkedEmulator(binding.emulator);
  const rom = await readFile(program);
  const nes = rom.length >= 4 && rom.readUInt32BE(0) === 0x4e45531a;
  // Original SNES builds may carry a copier header outside the mapped payload.
  const payload = sourceOriginal && !nes && rom.length % 0x8000 === 512 ? rom.subarray(512) : rom;
  if (expectedSha256 && createHash("sha256").update(payload).digest("hex") !== expectedSha256) {
    throw new Error("ROM differs from the selected build.");
  }
  const settings = binding.settingsDirectory ?? aresSettingsDirectory();
  await mkdir(settings, { recursive: true });
  const system = nes ? "Famicom" : (binding.aresSystem ?? "Super Famicom");
  const args = ["--system", system, "--settings-file", path.join(settings, "settings.bml")];
  const headless = aresFrontend(executable, binding.aresFrontend) === "headless";
  if (headless) {
    if (binding.fastBoot !== false) {
      args.push("--fast-boot");
    }
  } else if (binding.fastBoot !== undefined) {
    args.push("--setting", `Boot/Fast=${binding.fastBoot}`);
  }
  // Use the same save root as Debug, including the headless default. ares appends
  // the system name directly to this option, so the trailing separator matters.
  let saves = binding.saveDirectory;
  if (!saves && headless) {
    saves = path.join(settings, "saves");
  }
  if (saves) {
    await mkdir(saves, { recursive: true });
    args.push("--setting", `Paths/Saves=${path.join(saves, path.sep)}`);
  }
  if (previous) {
    await stopWatchedAres(previous);
  }
  const child = childProcess.spawn(executable, [...args, program], {
    cwd: settings,
    stdio: "ignore",
    shell: false,
  });
  await once(child, "spawn");
  if (!headless) {
    desktopRuns.add(child);
  }
  child.unref();
  return child;
}
