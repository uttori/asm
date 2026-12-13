import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import test, { type ExecutionContext } from "ava";
import sinon from "sinon";

import { DEBUG_SIDECAR_SESSION_ENV, type DebugSubscription } from "#debug-adapter";

import {
  AresProcessHost,
  type AresProcessExit,
  type AresProcessHandle,
  type AresProcessLaunch,
  type AresProcessRuntime,
} from "../src/ares-process-host.js";
import type { GdbRspTransport } from "../src/gdb-rsp-client.js";

/** Returns the indexed element, or undefined when the index is past the end. */
const elementAt = <T>(items: readonly T[], index: number): T | undefined =>
  index >= 0 && index < items.length ? items[index] : undefined;

const SHA_A = "a".repeat(64);
const SHA_C = "c".repeat(64);

class FakeTransport implements GdbRspTransport {
  readonly dataListeners = new Set<(data: Uint8Array) => void>();
  readonly closeListeners = new Set<(error?: Error) => void>();
  closed = false;

  write(): Promise<void> {
    return Promise.resolve();
  }

  close(): Promise<void> {
    if (this.closed) {
      return Promise.resolve();
    }
    this.closed = true;
    for (const listener of this.closeListeners) {
      listener();
    }
    return Promise.resolve();
  }

  onData(listener: (data: Uint8Array) => void): DebugSubscription {
    this.dataListeners.add(listener);
    return { dispose: () => this.dataListeners.delete(listener) };
  }

  onClose(listener: (error?: Error) => void): DebugSubscription {
    this.closeListeners.add(listener);
    return { dispose: () => this.closeListeners.delete(listener) };
  }
}

class FakeProcess implements AresProcessHandle {
  readonly pid: number;
  readonly shutdownRequests: Array<"desktop" | "headless" | "SIGKILL"> = [];
  readonly #exit: Promise<AresProcessExit>;
  readonly #ignoreQuit: boolean;
  #resolveExit: (exit: AresProcessExit) => void = () => undefined;
  #exited = false;

  constructor(pid: number, ignoreQuit = false) {
    this.pid = pid;
    this.#ignoreQuit = ignoreQuit;
    this.#exit = new Promise((resolve) => {
      this.#resolveExit = resolve;
    });
  }

  get exited(): boolean {
    return this.#exited;
  }

  waitForExit(): Promise<AresProcessExit> {
    return this.#exit;
  }

  requestQuit(frontend: "headless" | "desktop"): void {
    this.shutdownRequests.push(frontend);
    if (!this.#ignoreQuit) {
      this.exit({ code: 0, signal: null });
    }
  }

  forceKill(): void {
    this.shutdownRequests.push("SIGKILL");
    this.exit({ code: null, signal: "SIGKILL" });
  }

  exit(exit: AresProcessExit): void {
    if (this.#exited) {
      return;
    }
    this.#exited = true;
    this.#resolveExit(exit);
  }
}

class FakeRuntime implements AresProcessRuntime {
  readonly launches: AresProcessLaunch[] = [];
  readonly processes: FakeProcess[] = [];
  readonly transports: FakeTransport[] = [];
  readonly hashCalls: string[] = [];
  readonly hashes = new Map<string, string>();
  connectFailures = 0;
  connectCalls = 0;
  ignoreQuit = false;
  exitOnLaunch: AresProcessExit | undefined;
  outputOnLaunch: Uint8Array | undefined;
  nextPort = 43_210;

  sha256(file: string): Promise<string> {
    this.hashCalls.push(file);
    const value = this.hashes.get(file);
    return value ? Promise.resolve(value) : Promise.reject(new Error("missing fake hash"));
  }

  reserveLoopbackPort(): Promise<number> {
    return Promise.resolve(this.nextPort++);
  }

  launch(options: AresProcessLaunch): AresProcessHandle {
    this.launches.push(options);
    const process = new FakeProcess(1_000 + this.processes.length, this.ignoreQuit);
    this.processes.push(process);
    if (this.outputOnLaunch) {
      options.onOutput("stderr", this.outputOnLaunch);
    }
    if (this.exitOnLaunch) {
      // This process is a spawned fixture and the status is the result.
      // oxlint-disable-next-line unicorn/no-process-exit
      process.exit(this.exitOnLaunch);
    }
    return process;
  }

  connect(): Promise<GdbRspTransport> {
    this.connectCalls++;
    if (this.connectCalls <= this.connectFailures) {
      return Promise.reject(new Error("connection refused"));
    }
    const transport = new FakeTransport();
    this.transports.push(transport);
    return Promise.resolve(transport);
  }

  delay(): Promise<void> {
    return Promise.resolve();
  }
}

const setup = async (t: ExecutionContext) => {
  const settingsDirectory = await mkdtemp(path.join(os.tmpdir(), "uttori-ares-host-"));
  t.teardown(() => rm(settingsDirectory, { recursive: true, force: true }));
  const executable = path.join(settingsDirectory, "ares-headless");
  const rom = path.join(settingsDirectory, "test.sfc");
  const runtime = new FakeRuntime();
  runtime.hashes.set(rom, SHA_C);
  return { settingsDirectory, executable, rom, runtime };
};

test("ares process host verifies identity, isolates launch arguments, and reconnects", async (t) => {
  const fixture = await setup(t);
  fixture.runtime.connectFailures = 1;
  const outputs: string[] = [];
  const host = new AresProcessHost({
    ...fixture,
    romSha256: SHA_C,
    runtime: fixture.runtime,
    onOutput: (stream, text) => outputs.push(`${stream}:${text}`),
  });

  const first = await host.createClient({ reset: true });
  t.is(host.pid, 1_000);
  t.is(fixture.runtime.connectCalls, 2);
  t.deepEqual(fixture.runtime.hashCalls, [fixture.rom]);
  const launch = elementAt(fixture.runtime.launches, 0);
  t.is(launch?.cwd, fixture.settingsDirectory);
  t.is(launch?.env[DEBUG_SIDECAR_SESSION_ENV], undefined);
  t.deepEqual(launch?.args, [
    "--system",
    "Super Famicom",
    "--settings-file",
    path.join(fixture.settingsDirectory, "settings.bml"),
    "--setting",
    `Paths/Saves=${path.join(fixture.settingsDirectory, "saves")}`,
    "--gdb-port",
    "43210",
    "--gdb-ipv4",
    "--wait-on-gdb",
    "--quiet",
    "--fast-boot",
    fixture.rom,
  ]);
  launch?.onOutput("stderr", Buffer.from("diagnostic\n"));
  t.is(host.output, "[ares stderr] diagnostic\n");
  t.deepEqual(outputs, ["stderr:diagnostic\n"]);

  await first.close();
  const second = await host.createClient({ reset: false });
  t.is(fixture.runtime.launches.length, 1);
  t.is(host.pid, 1_000);
  await second.close();
  await host.terminate();
  t.deepEqual(fixture.runtime.processes[0]?.shutdownRequests, ["headless"]);
  t.is(host.pid, undefined);
});

test("persistent save roots survive runtime replacement for desktop and headless without overwriting slots", async (t) => {
  const saveDirectory = await mkdtemp(path.join(os.tmpdir(), "uttori-pinned-saves-"));
  t.teardown(() => rm(saveDirectory, { recursive: true, force: true }));
  const sentinel = path.join(saveDirectory, "preserved.bs1");
  const bytes = Buffer.from("existing state evidence");
  await writeFile(sentinel, bytes);
  for (const frontend of ["desktop", "headless"] as const) {
    // Different executable/resource roots must resolve the same explicitly pinned saves.
    for (let update = 0; update < 2; update++) {
      const fixture = await setup(t);
      const host = new AresProcessHost({
        ...fixture,
        saveDirectory,
        frontend,
        romSha256: SHA_C,
      });
      const client = await host.createClient({ reset: true });
      const saveSettings = fixture.runtime.launches[0]!.args.filter((arg) =>
        arg.startsWith("Paths/Saves="),
      );
      t.deepEqual(saveSettings, [`Paths/Saves=${saveDirectory}${path.sep}`]);
      t.deepEqual(await readFile(sentinel), bytes);
      await t.throwsAsync(stat(path.join(fixture.settingsDirectory, "saves")), { code: "ENOENT" });
      t.throws(
        () => new AresProcessHost({ ...fixture, saveDirectory: "relative", romSha256: SHA_C }),
        { message: /absolute path/ },
      );
      await client.close();
      await host.terminate();
    }
  }
});

test.serial(
  "desktop debug restarts reuse the user input profile and request normal quit",
  async (t) => {
    const fixture = await setup(t);
    const home = sinon.stub(os, "homedir").returns(fixture.settingsDirectory);
    t.teardown(() => home.restore());
    const host = new AresProcessHost({
      ...fixture,
      settingsDirectory: undefined,
      frontend: "desktop",
      romSha256: SHA_C,
    });
    const settings = path.join(fixture.settingsDirectory, ".uttori-asm", "ares", "settings.bml");
    const bindings =
      "SuperFamicom\n  Input\n    Controller.Port.1\n      Gamepad\n        Up: 0x1/0/92;;\n";
    const first = await host.createClient({ reset: true });
    await writeFile(settings, bindings);
    await first.close();
    const second = await host.createClient({ reset: true });
    await second.close();
    await host.terminate();
    t.is(fixture.runtime.launches.length, 2);
    for (const { args } of fixture.runtime.launches) {
      t.is(args[args.indexOf("--settings-file") + 1], settings);
    }
    t.deepEqual(
      fixture.runtime.processes.map((p) => p.shutdownRequests),
      [["desktop"], ["desktop"]],
    );
    t.is(await readFile(settings, "utf8"), bindings);
  },
);

test("desktop ares uses GUI settings, awaits entry, and keeps execution running when VS Code has focus", async (t) => {
  const fixture = await setup(t);
  const settingsFile = path.join(fixture.settingsDirectory, "settings.bml");
  const settings = "Paths\n  Saves: /existing/shared-saves/\n";
  await writeFile(settingsFile, settings);
  const host = new AresProcessHost({
    ...fixture,
    frontend: "desktop",
    romSha256: SHA_C,
  });
  const client = await host.createClient({ reset: true });
  const args = fixture.runtime.launches[0]!.args;
  // Runtime upgrades must keep ares's configured SRAM and numbered state slots
  // visible, instead of injecting a fresh per-build save directory.
  t.is(args[args.indexOf("--settings-file") + 1], settingsFile);
  t.false(args.some((argument) => argument.startsWith("Paths/Saves=")));
  t.is(await readFile(settingsFile, "utf8"), settings);
  await t.throwsAsync(stat(path.join(fixture.settingsDirectory, "saves")), { code: "ENOENT" });
  for (const setting of [
    "Boot/AwaitGDBClient=true",
    "Developer/DebugServerEnabled=true",
    "Developer/DebugServerUseIPv4=true",
    "Input/Defocus=Allow",
    "General/RunAhead=false",
    "General/Rewind=false",
  ]) {
    t.true(args.includes(setting));
  }
  for (const flag of ["--quiet", "--gdb-port", "--gdb-ipv4", "--wait-on-gdb", "--fast-boot"]) {
    t.false(args.includes(flag));
  }
  await client.close();
  await host.terminate();
  t.deepEqual(fixture.runtime.processes[0]?.shutdownRequests, ["desktop"]);
});

test("ares process host fails before launch on a ROM hash mismatch", async (t) => {
  const fixture = await setup(t);
  fixture.runtime.hashes.set(fixture.rom, SHA_A);
  const host = new AresProcessHost({
    ...fixture,
    romSha256: SHA_C,
    runtime: fixture.runtime,
  });
  const error = await t.throwsAsync(host.createClient({ reset: true }));
  t.regex(error.message, /ROM SHA-256 mismatch/);
  t.is(fixture.runtime.launches.length, 0);
});

test("ares process host reports an unavailable identity before launch", async (t) => {
  const fixture = await setup(t);
  fixture.runtime.hashes.delete(fixture.rom);
  const host = new AresProcessHost({
    ...fixture,
    romSha256: SHA_C,
    runtime: fixture.runtime,
  });
  const error = await t.throwsAsync(host.createClient({ reset: true }));
  t.regex(error.message, /Unable to verify ares ROM/);
  t.is(fixture.runtime.launches.length, 0);
});

test("ares process host preserves bounded process-exit diagnostics", async (t) => {
  const spawnFailure = await setup(t);
  spawnFailure.runtime.exitOnLaunch = {
    code: null,
    signal: null,
    error: new Error("spawn failed"),
  };
  await t.throwsAsync(
    new AresProcessHost({
      ...spawnFailure,
      romSha256: SHA_C,
      runtime: spawnFailure.runtime,
    }).createClient({ reset: true }),
    { message: /code null before RSP connected: spawn failed/ },
  );

  const fatalSignal = await setup(t);
  fatalSignal.runtime.exitOnLaunch = { code: null, signal: "SIGABRT" };
  fatalSignal.runtime.outputOnLaunch = Buffer.from("fatal diagnostic\n");
  await t.throwsAsync(
    new AresProcessHost({
      ...fatalSignal,
      romSha256: SHA_C,
      runtime: fatalSignal.runtime,
      maxOutputBytes: 12,
    }).createClient({ reset: true }),
    { message: /signal SIGABRT before RSP connected: diagnostic/ },
  );

  const cleanExit = await setup(t);
  cleanExit.runtime.exitOnLaunch = { code: 2, signal: null };
  await t.throwsAsync(
    new AresProcessHost({
      ...cleanExit,
      romSha256: SHA_C,
      runtime: cleanExit.runtime,
    }).createClient({ reset: true }),
    { message: /code 2 before RSP connected\.$/ },
  );
});

test("ares process host bounds shutdown and escalates a hung process", async (t) => {
  const fixture = await setup(t);
  fixture.runtime.ignoreQuit = true;
  const host = new AresProcessHost({
    ...fixture,
    romSha256: SHA_C,
    runtime: fixture.runtime,
    shutdownTimeoutMs: 1,
  });
  const client = await host.createClient({ reset: true });
  await client.close();
  // A real hung child keeps Node alive while the host's unref'ed deadline runs.
  // Model that process handle here so AVA does not declare the pending promise inactive.
  const processHandle = setTimeout(() => undefined, 100);
  try {
    await host.terminate();
  } finally {
    clearTimeout(processHandle);
  }
  t.deepEqual(fixture.runtime.processes[0]?.shutdownRequests, ["headless", "SIGKILL"]);
});

test("ares process host cleans up a fresh process when RSP readiness fails", async (t) => {
  const fixture = await setup(t);
  fixture.runtime.connectFailures = Number.MAX_SAFE_INTEGER;
  const host = new AresProcessHost({
    ...fixture,
    romSha256: SHA_C,
    runtime: fixture.runtime,
    startupTimeoutMs: 1,
  });
  const error = await t.throwsAsync(host.createClient({ reset: true }));
  t.regex(error.message, /was not ready within 1 ms/);
  t.deepEqual(fixture.runtime.processes[0]?.shutdownRequests, ["headless"]);
  t.is(host.pid, undefined);
});

test("ares process host rejects unavailable reconnect", async (t) => {
  const fixture = await setup(t);
  const options = {
    ...fixture,
    romSha256: SHA_C,
    runtime: fixture.runtime,
  };
  const host = new AresProcessHost(options);
  await t.throwsAsync(host.createClient({ reset: false }), { message: /no preserved process/ });
  await host.terminate();

  t.is(fixture.runtime.launches.length, 0);
});

test("ares process host requires absolute launch paths", (t) => {
  t.throws(
    () =>
      new AresProcessHost({
        executable: "ares-headless",
        rom: "/tmp/test.sfc",
        settingsDirectory: "/tmp/runtime",
        romSha256: SHA_C,
      }),
    { message: /executable must be an absolute path/ },
  );
  t.notThrows(
    () =>
      new AresProcessHost({
        executable: path.resolve("custom/ares"),
        rom: path.resolve("game.sfc"),
        settingsDirectory: path.resolve("user/settings"),
        romSha256: SHA_C,
      }),
  );
});

test("ares process host validates optional launch policy", (t) => {
  const options = {
    executable: "/tmp/runtime/bin/ares-headless",
    rom: "/tmp/test.sfc",
    settingsDirectory: "/tmp/runtime",
    romSha256: SHA_C,
  };
  t.throws(() => new AresProcessHost({ ...options, system: "" }), {
    message: /system name must be non-empty/,
  });
  t.throws(() => new AresProcessHost({ ...options, startupTimeoutMs: 0 }), {
    message: /startup timeout must be a positive safe integer/,
  });
  t.throws(() => new AresProcessHost({ ...options, maxOutputBytes: 1.5 }), {
    message: /output limit must be a positive safe integer/,
  });
});

test("ares process host applies explicit launch overrides", async (t) => {
  const fixture = await setup(t);
  const host = new AresProcessHost({
    ...fixture,
    romSha256: SHA_C,
    runtime: fixture.runtime,
    system: "Super Famicom (override)",
    fastBoot: false,
    env: { UTTORI_ARES_TEST: "enabled" },
  });
  const client = await host.createClient({ reset: true });
  const launch = elementAt(fixture.runtime.launches, 0);
  t.deepEqual(launch?.args.slice(0, 2), ["--system", "Super Famicom (override)"]);
  t.false(launch?.args.includes("--fast-boot"));
  t.is(launch?.env.UTTORI_ARES_TEST, "enabled");
  await client.close();
  await host.terminate();
});
