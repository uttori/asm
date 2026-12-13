import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { npmDocumentationFailures } from "../../scripts/check-documentation.js";
import {
  checkedArchive,
  cliFiles,
  cliManifest,
  createConsumerEnvironment,
  guideExample,
  privateImports,
} from "../../scripts/package-consumers.js";
import { gitTest, test } from "../ava-helper.js";

gitTest("package checks can author and commit without a configured Git identity", (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-consumer-git-"));
  t.teardown(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const env = createConsumerEnvironment(cwd);
  // Disable identity inference and user defaults even on a developer's configured machine.
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = path.join(cwd, "empty.gitconfig");
  for (const variable of ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"]) {
    const identity = execFileSync("git", ["-c", "user.useConfigOnly=true", "var", variable], {
      cwd,
      env,
      encoding: "utf8",
    });
    t.regex(identity, /^Uttori ASM Fixture <fixture@uttori\.invalid> /);
  }
});

test("guide examples preserve LF and CRLF code and require exactly one JavaScript block", (t) => {
  for (const newline of ["\n", "\r\n"]) {
    const source = ["const answer = 42;", "console.log(answer);"].join(newline);
    const guide = ["# Guide", "```js", source, "```", ""].join(newline);
    t.is(guideExample(guide, "workflow"), source);
    t.throws(() => guideExample(guide + guide, "workflow"), { message: /one complete workflow/ });
  }
  t.throws(() => guideExample("```js\nunfinished", "trace"), { message: /one complete trace/ });
});

test("only the staged CLI manifest is publishable and declares no dependency graph", (t) => {
  const root = process.cwd();
  t.true(Object.keys(privateImports(root)).length > 0);
  const manifest = cliManifest(root);
  t.is(manifest.name, "uttori-asm");
  t.deepEqual(manifest.bin, { "uttori-asm": "out/cli.mjs" });
  for (const field of [
    "private",
    "scripts",
    "workspaces",
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
    "bundledDependencies",
    "bundleDependencies",
    "imports",
    "exports",
    "types",
    "main",
    "module",
  ]) {
    t.false(Object.hasOwn(manifest, field), field);
  }
  t.deepEqual(manifest.files.toSorted(), [
    "LICENSE",
    "README.md",
    "THIRD_PARTY_NOTICES.md",
    "asm-config.schema.json",
    "build.schema.json",
    "out/cli.mjs",
    "out/cli.mjs.licenses.txt",
  ]);
});

test("reject a second npm package, a workspace declaration or an unbounded root", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-manifests-"));
  t.teardown(() => fs.rmSync(root, { recursive: true, force: true }));
  const moduleRoot = path.join(root, "packages/extra");
  fs.mkdirSync(moduleRoot, { recursive: true });
  const file = path.join(root, "package.json");
  fs.writeFileSync(file, '{"private":true}');
  t.throws(() => privateImports(root), { message: /root pack list/ });
  fs.writeFileSync(file, '{"private":true,"files":[],"workspaces":["packages/*"]}');
  t.throws(() => privateImports(root), { message: /must not define workspaces/ });
  fs.writeFileSync(
    file,
    JSON.stringify({ private: true, files: [], imports: privateImports(process.cwd()) }),
  );
  fs.writeFileSync(path.join(moduleRoot, "package.json"), '{"private":true}');
  t.throws(() => privateImports(root), { message: /Unexpected package manifest/ });
});

test("release guidance distinguishes private installs from bundled plugin IDs", (t) => {
  t.deepEqual(npmDocumentationFailures("npx uttori-asm main.asm --plugin snes"), []);
  t.is(npmDocumentationFailures("npm install --save-dev @uttori/asm-obsolete").length, 1);
  t.is(npmDocumentationFailures("npx --package @uttori/asm-obsolete uttori-asm").length, 1);
  t.is(npmDocumentationFailures("./node_modules/@uttori/asm-obsolete/dist").length, 1);
  t.is(npmDocumentationFailures("uttori-asm --plugin @uttori/asm-obsolete").length, 1);
  t.is(npmDocumentationFailures("uttori-asm --plugin #plugin-snes").length, 1);
  t.is(npmDocumentationFailures("npm run build --workspace cli").length, 1);
  t.is(npmDocumentationFailures("[guide](../workflows/README.md)", true).length, 1);
  t.deepEqual(npmDocumentationFailures("[usage](#usage)", true), []);
});

test("npm inventory must report one exact CLI archive, including notices and no other files", (t) => {
  const files = ["package.json", ...Object.keys(cliFiles)].map((file) => ({ path: file }));
  const archive = { name: "uttori-asm", version: "1.0.0", filename: "uttori-asm-1.0.0.tgz", files };
  for (const inventory of [[archive], { "uttori-asm": archive }]) {
    t.is(checkedArchive(inventory, archive.version), archive.filename);
  }
  for (const inventory of [
    [],
    [archive, archive],
    [{ ...archive, filename: "../bad.tgz" }],
    [{ ...archive, files: files.slice(0, -1) }],
    [{ ...archive, files: [...files, { path: "game.sfc" }] }],
  ]) {
    t.throws(() => checkedArchive(inventory, archive.version));
  }
});
