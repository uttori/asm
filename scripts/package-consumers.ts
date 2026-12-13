import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { fixtureGitIdentity } from "../tests/helpers/git.js";
import { npmDocumentationFailures } from "./check-documentation.js";
import { checkRuntimeBundle, runtimeBundles } from "./runtime-bundles.mjs";

/** Only these inputs may cross from the checkout into the npm staging directory. */
export const cliFiles = {
  "README.md": "packages/cli/README.md",
  LICENSE: "LICENSE",
  "THIRD_PARTY_NOTICES.md": "packages/plugin-65xx/THIRD_PARTY_NOTICES.md",
  "asm-config.schema.json": "packages/plugin-loader-node/asm-config.schema.json",
  "build.schema.json": "packages/workflows/build.schema.json",
  "out/cli.mjs": "packages/cli/out/cli.mjs",
  "out/cli.mjs.licenses.txt": "packages/cli/out/cli.mjs.licenses.txt",
};

/** Child processes install the archive offline and commit only in temporary fixture repositories. */
export function createConsumerEnvironment(scratch: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...fixtureGitIdentity,
    npm_config_cache: path.join(scratch, "cache"),
  };
  // Development loaders and local executables can mask broken imports or a missing npm bin link.
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  env.PATH = process.env.PATH?.split(path.delimiter)
    .filter((directory) => !directory.includes("node_modules"))
    .join(path.delimiter);
  return env;
}

/** Accept LF and CRLF fences while preserving the JavaScript between them verbatim. */
export function guideExample(markdown: string, description: string): string {
  const examples = [...markdown.matchAll(/^```js\r?\n(.*?)\r?\n```$/gms)];
  assert.equal(examples.length, 1, `Expected one complete ${description} example.`);
  return examples[0][1];
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The VSIX needs its own manifest. All assembler modules share the root import map. */
export function privateImports(root: string): Record<string, Record<string, string>> {
  const manifest: unknown = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert.ok(
    record(manifest) && manifest.private === true && !manifest.publishConfig,
    "Root must stay private",
  );
  assert.deepEqual(manifest.files, [], "Keep the root pack list empty");
  assert.ok(!manifest.workspaces, "The root must not define workspaces");
  for (const dependencies of [manifest.dependencies, manifest.devDependencies]) {
    if (record(dependencies)) {
      assert.ok(
        !Object.keys(dependencies).some((name) => name.startsWith("@uttori/asm-")),
        "Internal modules must use private imports",
      );
    }
  }
  const imports = manifest.imports;
  assert.ok(record(imports) && Object.keys(imports).length > 0, "Missing private import map");
  const aliases: Record<string, Record<string, string>> = {};
  for (const [alias, target] of Object.entries(imports)) {
    assert.ok(alias.startsWith("#") && record(target));
    const folder = alias.slice(1).split("/")[0];
    const paths: Record<string, string> = {};
    for (const [condition, file] of Object.entries(target)) {
      assert.ok(
        typeof file === "string" &&
          file.startsWith(`./packages/${folder}/`) &&
          !file.includes(".."),
        alias,
      );
      paths[condition] = file;
    }
    assert.ok(paths["uttori-source"] && paths.default, alias);
    aliases[alias] = paths;
  }
  for (const folder of fs.readdirSync(path.join(root, "packages"))) {
    const file = path.join(root, "packages", folder, "package.json");
    if (!fs.existsSync(file)) {
      continue;
    }
    const editor: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.ok(
      folder === "vscode-extension" &&
        record(editor) &&
        editor.private === true &&
        !editor.publishConfig,
      `Unexpected package manifest: ${file}`,
    );
  }
  return aliases;
}

/** Construct the release identity explicitly so development hooks, internal imports and dependencies cannot leak. */
export function cliManifest(root: string) {
  const metadata: unknown = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert.ok(
    record(metadata) && metadata.name === "uttori-asm" && typeof metadata.version === "string",
  );
  assert.ok(
    typeof metadata.homepage === "string" &&
      typeof metadata.author === "string" &&
      metadata.license === "MIT",
  );
  assert.deepEqual(metadata.engines, { node: ">=26" });
  return {
    name: metadata.name,
    version: metadata.version,
    description:
      "Command-line assembler, ROM analysis and source workflows for SNES and 6502-family targets.",
    keywords: ["assembler", "disassembler", "cli", "snes", "nes", "6502", "65816"],
    license: metadata.license,
    author: metadata.author,
    homepage: metadata.homepage,
    repository: { type: "git", url: `git+${metadata.homepage}.git` },
    bugs: { url: `${metadata.homepage}/issues` },
    engines: metadata.engines,
    type: "module",
    bin: { "uttori-asm": "out/cli.mjs" },
    files: Object.keys(cliFiles),
  };
}

/** Validate the receipt before copying any files. A fresh directory prevents leftovers from a previous release. */
export function stageCli(root: string, stage: string): void {
  const runtime = runtimeBundles.find((bundle) => bundle.output === cliFiles["out/cli.mjs"]);
  assert.ok(runtime);
  checkRuntimeBundle(runtime, root);
  fs.mkdirSync(stage);
  fs.mkdirSync(path.join(stage, "out"));
  for (const [name, source] of Object.entries(cliFiles)) {
    const file = path.join(root, source);
    assert.ok(fs.lstatSync(file).isFile(), `Expected a regular file: ${source}`);
    fs.copyFileSync(file, path.join(stage, name));
  }
  assert.deepEqual(
    npmDocumentationFailures(fs.readFileSync(path.join(stage, "README.md"), "utf8"), true),
    [],
  );
  fs.writeFileSync(
    path.join(stage, "package.json"),
    JSON.stringify(cliManifest(root), null, 2) + "\n",
  );
}

/** Accept npm's legacy array and npm 12's name-keyed inventory. Never select a subset of a multi-package result. */
export function checkedArchive(inventory: unknown, version: string): string {
  const entries = record(inventory) ? Object.values(inventory) : inventory;
  assert.ok(Array.isArray(entries) && entries.length === 1, "Expected one npm archive.");
  const archive: unknown = entries[0];
  assert.ok(record(archive) && archive.name === "uttori-asm" && archive.version === version);
  const filename = archive.filename;
  assert.ok(
    typeof filename === "string" &&
      filename === `uttori-asm-${version}.tgz` &&
      path.basename(filename) === filename,
  );
  assert.ok(Array.isArray(archive.files));
  const files = archive.files.map((entry: unknown) => {
    assert.ok(record(entry) && typeof entry.path === "string");
    return entry.path;
  });
  assert.deepEqual(
    files.toSorted(),
    ["package.json", ...Object.keys(cliFiles)].toSorted(),
    "Unexpected npm archive contents",
  );
  return filename;
}
