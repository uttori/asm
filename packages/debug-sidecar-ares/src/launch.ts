import childProcess, { type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import os from "node:os";
import path from "node:path";

/** Desktop and headless ares accept different startup flags. */
export type AresFrontend = "desktop" | "headless";

/** The macOS picker can return either the bundle or the executable inside it. */
export function aresExecutable(selected: string): string {
  return selected.toLowerCase().endsWith(".app")
    ? path.join(selected, "Contents", "MacOS", "ares")
    : selected;
}

/** Explicit selection supports renamed builds. Ordinary ares executables default to desktop. */
export function aresFrontend(executable: string, override?: string): AresFrontend {
  if (override !== undefined) {
    if (override !== "desktop" && override !== "headless") {
      throw new Error("The ares frontend must be desktop or headless.");
    }
    return override;
  }
  return /^ares-headless(?:[.-]|$)/i.test(path.basename(executable)) ? "headless" : "desktop";
}

/** Keep writable settings outside the installation, including read-only .app bundles. */
export function aresSettingsDirectory(): string {
  return path.join(os.homedir(), ".uttori-asm", "ares");
}

// Cocoa's normal quit path flushes controller bindings and restores the launch-only
// debugger options. A POSIX signal bypasses both. Pass the PID and path as data.
const quitMacApplication = `ObjC.import("AppKit");
function run(args) {
  const pid = Number(args[0]);
  const executable = ObjC.unwrap($(args[1]).stringByResolvingSymlinksInPath);
  const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
  if (!app || app.isNil()) return;
  if (ObjC.unwrap(app.executableURL.URLByResolvingSymlinksInPath.path) !== executable) return;
  app.terminate;
}`;

/**
 * Request shutdown of this child only. The owner waits for the actual exit before
 * another emulator can load the same settings. A rejected quit must not kill another instance.
 */
export function requestAresQuit(child: ChildProcess, frontend: AresFrontend): void {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  if (frontend !== "desktop" || os.platform() !== "darwin" || !child.pid) {
    child.kill("SIGTERM");
    return;
  }
  // Keep the debugger session token out of the helper. If macOS cannot deliver the
  // request, Watch leaves the game running and reports its bounded exit timeout.
  childProcess.execFile(
    "/usr/bin/osascript",
    ["-l", "JavaScript", "-e", quitMacApplication, String(child.pid), child.spawnfile],
    { env: { PATH: "/usr/bin:/bin" }, timeout: 1500, shell: false },
  );
}

/**
 * Streams a file through SHA-256.
 * @param file File path.
 * @returns Lowercase hex digest.
 */
export const aresFileSha256 = async (file: string): Promise<string> => {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(file)) {
    if (!Buffer.isBuffer(chunk)) {
      throw new Error(`Expected binary bytes while hashing ${file}.`);
    }
    digest.update(chunk);
  }
  return digest.digest("hex");
};
