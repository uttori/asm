import path from "node:path";

import test from "ava";

import { AresProcessHost } from "../src/ares-process-host.js";
import * as launch from "../src/launch.js";
import { parseAresSidecarArguments } from "../src/sidecar.js";

test("ares sidecar arguments are strict, path-resolved, and shell-independent", (t) => {
  const parsed = parseAresSidecarArguments([
    "--ares",
    "bin/ares-headless",
    "--rom",
    "game.sfc",
    "--settings-dir",
    "runtime",
    "--save-dir",
    "project saves",
    "--system",
    "Super Famicom",
    "--no-fast-boot",
  ]);
  t.deepEqual(parsed, {
    frontend: "headless",
    executable: path.resolve("bin/ares-headless"),
    rom: path.resolve("game.sfc"),
    settingsDirectory: path.resolve("runtime"),
    saveDirectory: path.resolve("project saves"),
    system: "Super Famicom",
    fastBoot: false,
  });
  t.throws(() => parseAresSidecarArguments(["--unknown"]), { message: /Unknown/ });
  t.throws(() => parseAresSidecarArguments(["--ares", "one", "--ares", "two"]), {
    message: /Duplicate/,
  });
  t.throws(() => parseAresSidecarArguments([]), { message: /--ares/ });
  t.throws(() => parseAresSidecarArguments(["--ares", "--rom"]), {
    message: /requires a value/,
  });
  const defaults = parseAresSidecarArguments([
    "--ares",
    "ares",
    "--rom",
    "rom",
    "--settings-dir",
    "runtime",
  ]);
  t.true(defaults.fastBoot);
  t.false("system" in defaults);
});

test("ares accepts a macOS app or a renamed executable without a portable directory", (t) => {
  const args = ["--ares", "Custom Build.app", "--rom", "fixture.sfc"];
  const desktop = parseAresSidecarArguments(args);
  t.is(desktop.executable, path.resolve("Custom Build.app/Contents/MacOS/ares"));
  t.is(desktop.frontend, "desktop");
  t.is(desktop.settingsDirectory, undefined);
  t.is(parseAresSidecarArguments([...args, "--frontend", "headless"]).frontend, "headless");
  t.throws(() => parseAresSidecarArguments([...args, "--frontend", "invalid"]), {
    message: /frontend/,
  });
});

import { testSidecarLifecycle } from "../../../tests/helpers/sidecar-lifecycle-contract.js";
import * as aresHostModule from "../src/ares-process-host.js";
import * as aresBackendModule from "../src/ares-rsp-backend.js";

testSidecarLifecycle({
  runExport: "runAresSidecar",
  imports: {
    "./launch.js": launch,
    "./ares-process-host.js": aresHostModule,
    "./ares-rsp-backend.js": aresBackendModule,
  },
  host: AresProcessHost.prototype,
  executableOption: "--ares",
  entryPoint: "packages/debug-sidecar-ares/src/sidecar.ts",
});

test("selected build ROM hash is explicit, normalized and validated", (t) => {
  const args = ["--ares", "emulator", "--rom", "modified.sfc", "--settings-dir", "runtime"];
  t.is(
    parseAresSidecarArguments([...args, "--rom-sha256", "A".repeat(64)]).romSha256,
    "a".repeat(64),
  );
  t.throws(() => parseAresSidecarArguments([...args, "--rom-sha256", "not-a-hash"]), {
    message: /64-digit SHA-256/,
  });
  t.is(parseAresSidecarArguments(args).romSha256, undefined);
  t.is(
    parseAresSidecarArguments([
      ...args,
      "--rom-sha256",
      "A".repeat(64),
      "--rom-content-sha256",
      "B".repeat(64),
    ]).romContentSha256,
    "b".repeat(64),
  );
  t.throws(() => parseAresSidecarArguments([...args, "--rom-content-sha256", "B".repeat(64)]), {
    message: /and --rom-sha256/,
  });
});
