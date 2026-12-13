import path from "node:path";

import test from "ava";

import { runtimeBindingFromLaunch } from "../../src/runtime/binding.js";

test("a macOS app is resolved in its original installation directory", (t) => {
  const root = path.resolve("project");
  const app = path.resolve("Applications", "Custom ares.app");
  const binary = path.join(app, "Contents", "MacOS", "ares");
  for (const selected of [app, binary]) {
    t.is(runtimeBindingFromLaunch([], root, selected)?.emulator, binary);
  }
});

const launch = {
  type: "uttori-asm",
  request: "launch",
  backend: "ares",
  emulator: "runtime/bin/ares",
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
      emulator: path.resolve("/project/runtime/bin/ares"),
      saveDirectory: path.resolve("/project/.uttori-local/saves"),
      fastBoot: false,
    },
  );
});
test("run commands do not guess between runtimes or unresolved launch inputs", (t) => {
  t.is(
    runtimeBindingFromLaunch([launch, { ...launch, emulator: "/another/emulator" }], "/project"),
    undefined,
  );
  t.is(runtimeBindingFromLaunch([{ ...launch, emulator: "${env:ARES}" }], "/project"), undefined);
  t.is(runtimeBindingFromLaunch([{ ...launch, emulator: "" }], "/project"), undefined);
  t.is(
    runtimeBindingFromLaunch([{ ...launch, saveDirectory: "${env:SAVES}" }], "/project"),
    undefined,
  );
});

test("the user path fills missing executables while keeping explicit save and frontend settings", (t) => {
  const root = path.resolve("workspace");
  const emulator = path.resolve("custom build");
  const profile = {
    ...launch,
    emulator: undefined,
    aresFrontend: "headless",
    settingsDirectory: "settings",
  };
  t.deepEqual(runtimeBindingFromLaunch([profile], root, emulator), {
    backend: "ares",
    emulator,
    fastBoot: false,
    aresFrontend: "headless",
    saveDirectory: path.join(root, ".uttori-local", "saves"),
    settingsDirectory: path.join(root, "settings"),
  });
  t.throws(
    () => runtimeBindingFromLaunch([{ ...profile, saveDirectory: "${env:SAVES}" }], root, emulator),
    { message: /resolve/ },
  );
});
