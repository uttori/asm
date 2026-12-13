import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { test } from "../../ava-helper.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/** Returns the indexed element, or undefined when the index is past the end. */
const elementAt = <T>(items: readonly T[], index: number): T | undefined =>
  index >= 0 && index < items.length ? items[index] : undefined;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");

type DebuggerManifest = {
  contributes: {
    debuggers: Array<{
      type: string;
      initialConfigurations: Array<Record<string, unknown>>;
      configurationAttributes: {
        launch: {
          required?: string[];
          properties: {
            backend: { enum: string[] };
            sourceProject: { type: string };
            buildBeforeLaunch: { type: string; default: boolean };
          };
        };
      };
      configurationSnippets: Array<{ body: Record<string, unknown> }>;
    }>;
  };
};

function isDebuggerManifest(value: unknown): value is DebuggerManifest {
  if (!isRecord(value) || !isRecord(value.contributes)) {
    return false;
  }
  if (!Array.isArray(value.contributes.debuggers)) {
    return false;
  }
  return value.contributes.debuggers.every((entry) => {
    if (
      !isRecord(entry) ||
      typeof entry.type !== "string" ||
      !Array.isArray(entry.initialConfigurations)
    ) {
      return false;
    }
    if (!entry.initialConfigurations.every((configuration) => isRecord(configuration))) {
      return false;
    }
    if (
      !isRecord(entry.configurationAttributes) ||
      !isRecord(entry.configurationAttributes.launch)
    ) {
      return false;
    }
    const launch = entry.configurationAttributes.launch;
    if (launch.required !== undefined && !isStringArray(launch.required)) {
      return false;
    }
    if (
      !isRecord(launch.properties) ||
      !isRecord(launch.properties.backend) ||
      !isStringArray(launch.properties.backend.enum) ||
      !isRecord(launch.properties.buildBeforeLaunch) ||
      typeof launch.properties.buildBeforeLaunch.type !== "string" ||
      typeof launch.properties.buildBeforeLaunch.default !== "boolean" ||
      !isRecord(launch.properties.sourceProject) ||
      typeof launch.properties.sourceProject.type !== "string"
    ) {
      return false;
    }
    return (
      Array.isArray(entry.configurationSnippets) &&
      entry.configurationSnippets.every((snippet) => isRecord(snippet) && isRecord(snippet.body))
    );
  });
}

test("VS Code contributes and activates the inline Uttori ASM debugger", (t) => {
  const parsed: unknown = JSON.parse(
    fs.readFileSync(path.join(root, "packages/vscode-extension/package.json"), "utf8"),
  );
  if (!isDebuggerManifest(parsed)) {
    throw new Error("VS Code manifest is missing the Uttori debugger contribution.");
  }
  const manifest = parsed;
  const debuggerContribution = elementAt(manifest.contributes.debuggers, 0);
  t.is(debuggerContribution?.type, "uttori-asm");
  // Native and Git source builds both supply the binary and map at launch time.
  t.is(debuggerContribution?.configurationAttributes.launch.required, undefined);
  t.like(debuggerContribution?.configurationAttributes.launch.properties.buildBeforeLaunch, {
    type: "boolean",
    default: false,
  });
  t.is(
    debuggerContribution?.configurationAttributes.launch.properties.sourceProject.type,
    "boolean",
  );
  t.like(debuggerContribution?.configurationAttributes.launch.properties, {
    emulator: { type: "string" },
    aresFrontend: { enum: ["desktop", "headless"] },
    settingsDirectory: { type: "string" },
    saveDirectory: { type: "string" },
  });
  t.is(debuggerContribution?.initialConfigurations[0]?.request, "launch");
  t.deepEqual(debuggerContribution?.configurationAttributes.launch.properties.backend.enum, [
    "replay",
    "ares",
  ]);
  t.deepEqual(
    debuggerContribution?.configurationSnippets.map(({ body }) => body.backend),
    ["replay", "ares"],
  );
  // The shared live profile must work without a specific build layout or emulator installation path.
  const live = debuggerContribution?.configurationSnippets.find(
    ({ body }) => body.backend === "ares",
  );
  t.deepEqual(live?.body, {
    type: "uttori-asm",
    request: "launch",
    name: "Debug Uttori ASM (ares)",
    backend: "ares",
    buildBeforeLaunch: true,
  });
  // The VSIX must bundle the debugger and sidecar without installing modules into the editor.
  t.false(Object.hasOwn(manifest, "dependencies"));
  const session = fs.readFileSync(
    path.join(root, "packages/vscode-extension/src/debug/session.ts"),
    "utf8",
  );
  t.true(session.includes('from "#debug-adapter"'));
  t.true(session.includes('from "#debug-sidecar-ares/profile"'));

  const extension = fs.readFileSync(
    path.join(root, "packages/vscode-extension/src/extension.ts"),
    "utf8",
  );
  t.regex(extension, /registerDebugging\(context\.extensionPath, buildForLaunch\)/);
});
