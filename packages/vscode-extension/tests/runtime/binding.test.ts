import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";

import test from "ava";

import { runtimeBindingFromLaunch, runtimeExecutable } from "../../src/runtime/binding.js";

test("a runtime app link must resolve to the selected macOS executable", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-app-link-"));
  t.teardown(() => fs.rmSync(root, { recursive: true, force: true }));
  const runtimeDirectory = path.join(root, "runtime");
  const app = path.join(root, "Applications", "ares.app");
  const binary = path.join("Contents", "MacOS", "ares");
  const installed = path.join(app, binary);
  const linkedApp = path.join(runtimeDirectory, "desktop-ui", "ares.app");
  const binding = { backend: "ares" as const, runtimeManifest: "manifest.json", runtimeDirectory };
  fs.mkdirSync(path.dirname(installed), { recursive: true });
  fs.writeFileSync(installed, "");
  fs.mkdirSync(path.dirname(linkedApp), { recursive: true });
  t.is(runtimeExecutable({ ...binding, emulator: app }), installed);
  fs.symlinkSync(app, linkedApp, "junction");
  for (const emulator of [installed, app]) {
    t.is(runtimeExecutable({ ...binding, emulator }), path.join(linkedApp, binary));
  }
  const other = path.join(root, "Other.app", binary);
  fs.mkdirSync(path.dirname(other), { recursive: true });
  fs.writeFileSync(other, "");
  t.is(runtimeExecutable({ ...binding, emulator: other }), other);
});

const launch = {
  type: "uttori-asm",
  request: "launch",
  backend: "ares",
  runtimeManifest: "${workspaceFolder}/runtime/manifest.json",
  emulator: "runtime/bin/ares",
  runtimeDirectory: "runtime",
  saveDirectory: "${workspaceFolder}/.uttori-local/saves",
  fastBoot: false,
};
test("run commands reuse one explicit workspace live runtime", (t) => {
  t.deepEqual(
    runtimeBindingFromLaunch(
      [null, {}, { backend: "replay" }, launch, { ...launch, name: "Second launch" }],
      "/project",
    ),
    {
      backend: "ares",
      runtimeManifest: "/project/runtime/manifest.json",
      emulator: "/project/runtime/bin/ares",
      runtimeDirectory: "/project/runtime",
      saveDirectory: "/project/.uttori-local/saves",
      fastBoot: false,
    },
  );
});
test("run commands do not guess between runtimes or unresolved launch inputs", (t) => {
  t.is(
    runtimeBindingFromLaunch([launch, { ...launch, emulator: "/another/emulator" }], "/project"),
    undefined,
  );
  t.is(
    runtimeBindingFromLaunch([{ ...launch, runtimeManifest: "${env:MANIFEST}" }], "/project"),
    undefined,
  );
  t.is(runtimeBindingFromLaunch([{ ...launch, emulator: "" }], "/project"), undefined);
  t.is(
    runtimeBindingFromLaunch([{ ...launch, saveDirectory: "${env:SAVES}" }], "/project"),
    undefined,
  );
});
