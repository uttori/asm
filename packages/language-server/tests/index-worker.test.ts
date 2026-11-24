import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import type { WorkspaceAnalysisSnapshot } from "@uttori/asm-core/tooling";

import { test } from "../../../tests/ava-helper.js";
import { createLinkedBuildFixture } from "../../../tests/fixtures/linked-build.js";
import { bundledProjectOptions } from "../src/bundled-plugins.js";
import { IndexWorkerClient } from "../src/index-worker-client.js";
import { ProjectEnvironmentController } from "../src/project-environment.js";
import { completionsFor } from "../src/providers.js";

test("bundled indexing preserves each native module identity across snapshot publication", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-native-index-worker-"));
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  createLinkedBuildFixture(directory);
  const worker = new IndexWorkerClient(workerFile);
  t.teardown(() => worker.dispose());
  const controller = new ProjectEnvironmentController({
    ...bundledProjectOptions,
    indexer: (settings, overlays) => worker.analyze(settings, overlays),
  });
  t.teardown(() => controller.dispose());
  const state = await controller.replace({
    cwd: directory,
    workspaceTrusted: true,
    linkProject: "build.json",
  });
  t.is(state.index.moduleRoots[path.join(directory, "main.asm")].id, "main");
  t.is(state.index.moduleRoots[path.join(directory, "helper.asm")].id, "helper");
  t.deepEqual(state.index.getDiagnostics(path.join(directory, "main.asm")), []);
});

const workerFile = pathToFileURL(path.resolve("packages/language-server/out/index-worker.mjs"));

test("bundled indexing isolates simultaneous targets and cancels obsolete revisions while readers retain a snapshot", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-index-roots-"));
  const snesRoot = path.join(directory, "snes"),
    nesRoot = path.join(directory, "nes");
  for (const root of [snesRoot, nesRoot]) {
    fs.mkdirSync(root);
  }
  const snesFile = path.join(snesRoot, "main.asm"),
    nesFile = path.join(nesRoot, "main.asm");
  fs.writeFileSync(snesFile, "org $808000\nshared = $1234\nSnesOnly:\nnop\n");
  fs.writeFileSync(nesFile, "org $8000\nshared = $56\nNesOnly:\nnop\n");
  const snesWorker = new IndexWorkerClient(workerFile),
    nesWorker = new IndexWorkerClient(workerFile);
  const controller = new ProjectEnvironmentController({
    ...bundledProjectOptions,
    indexer: (settings, overlays) => snesWorker.analyze(settings, overlays),
  });
  t.teardown(async () => {
    snesWorker.dispose();
    nesWorker.dispose();
    await controller.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const snesSettings = {
    cwd: snesRoot,
    workspaceTrusted: true,
    target: "snes.sfc",
    entryPoints: [snesFile],
  };
  const nesSettings = {
    cwd: nesRoot,
    workspaceTrusted: true,
    target: "65xx.nes",
    plugins: ["@uttori/asm-plugin-65xx"],
    entryPoints: [nesFile],
  };
  const [published, nes] = await Promise.all([
    controller.replace(snesSettings),
    nesWorker.analyze(nesSettings, new Map()),
  ]);
  t.true(published.index.getAllSymbols().some((symbol) => symbol.name === "SnesOnly"));
  t.false(nes.symbols.some((symbol) => symbol.name === "SnesOnly"));
  t.true(nes.symbols.some((symbol) => symbol.name === "NesOnly"));
  const large =
    "org $808000\n" + Array.from({ length: 20000 }, (_, i) => `Label${i}:\nnop`).join("\n");
  const obsolete = snesWorker.analyze(snesSettings, new Map([[snesFile, large]]));
  const obsoleteCheck = t.throwsAsync(obsolete, { message: /superseded/ });
  // The last published snapshot remains usable while a worker owns the next expensive pass.
  t.true(completionsFor(published.index).some((item) => item.label === "SnesOnly"));
  let timerAnswered = false;
  const timer = new Promise<void>((resolve) =>
    setTimeout(() => {
      timerAnswered = true;
      resolve();
    }, 0),
  );
  const latest = snesWorker.analyze(
    snesSettings,
    new Map([[snesFile, "org $808000\nNewest:\nnop\n"]]),
  );
  await timer;
  t.true(timerAnswered);
  const snapshot = await latest;
  await obsoleteCheck;
  t.true(snapshot.symbols.some((symbol) => symbol.name === "Newest"));
  t.false(snapshot.symbols.some((symbol) => symbol.name === "Label19999"));
  const symbols = [...snapshot.symbols];
  const next = controller.publishAnalysis({ ...snapshot, symbols }, new Map());
  symbols.length = 0;
  t.true(next.getAllSymbols().some((symbol) => symbol.name === "Newest"));
  snesWorker.dispose();
  await t.throwsAsync(snesWorker.analyze(snesSettings, new Map()), { message: /disposed/ });
});

/** Runs the TypeScript worker source so retention changes are covered without a bundle rebuild. */
const sourceWorkerFile = pathToFileURL(
  path.resolve("packages/language-server/src/index-worker.ts"),
);
const sourceWorkerArgs = ["--conditions=uttori-source", "--import=tsx"];
const names = (snapshot: WorkspaceAnalysisSnapshot): string[] =>
  snapshot.symbols.map((symbol) => symbol.name);
/** Disk-cache hits are JSON-decoded, so compare JSON-visible content rather than undefined fields. */
const content = (snapshot: WorkspaceAnalysisSnapshot): unknown =>
  JSON.parse(
    JSON.stringify({
      files: snapshot.files,
      symbols: snapshot.symbols,
      references: snapshot.references,
      includeEdges: snapshot.includeEdges,
    }),
  );

test("a retained index worker reanalyzes only dependent roots and matches a fresh environment", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-index-retained-"));
  const first = path.join(directory, "first.asm"),
    second = path.join(directory, "second.asm");
  fs.writeFileSync(first, "org $808000\nFirstLabel:\nnop\n");
  fs.writeFileSync(second, "org $808000\nSecondLabel:\nnop\n");
  const retained = new IndexWorkerClient(sourceWorkerFile, { execArgv: sourceWorkerArgs });
  const fresh = new IndexWorkerClient(sourceWorkerFile, {
    execArgv: sourceWorkerArgs,
    retainEnvironment: false,
  });
  t.teardown(() => {
    retained.dispose();
    fresh.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const settings = {
    cwd: directory,
    workspaceTrusted: true,
    target: "snes.sfc",
    entryPoints: [first, second],
  };
  const initial = await retained.analyze(settings, new Map());
  t.deepEqual(names(initial), ["FirstLabel", "SecondLabel"]);

  const edited = new Map([[first, "org $808000\nEditedLabel:\nnop\n"]]);
  const incremental = await retained.analyze(settings, edited);
  t.deepEqual(names(incremental), ["EditedLabel", "SecondLabel"]);
  t.is(incremental.status.lastReindexRootCount, 2);
  t.is(incremental.status.lastReindexAnalyzedRoots, 1);
  t.deepEqual(content(incremental), content(await fresh.analyze(settings, edited)));

  // Unreported disk edits are detected by the retained input fingerprints.
  fs.writeFileSync(second, "org $808000\nRewrittenOnDisk:\nnop\nnop\n");
  const external = await retained.analyze(settings, edited);
  t.deepEqual(names(external), ["EditedLabel", "RewrittenOnDisk"]);
  t.is(external.status.lastReindexAnalyzedRoots, 1);

  // Closing a buffer reverts that root to disk text.
  const closed = await retained.analyze(settings, new Map());
  t.deepEqual(names(closed), ["FirstLabel", "RewrittenOnDisk"]);
  t.deepEqual(content(closed), content(await fresh.analyze(settings, new Map())));

  // Same-tick revisions coalesce: the older one is superseded and the worker keeps its state.
  const obsolete = retained.analyze(settings, edited);
  const latest = retained.analyze(settings, new Map([[second, "org $808000\nNewest:\nnop\n"]]));
  await t.throwsAsync(obsolete, { message: /superseded/ });
  const newest = await latest;
  t.deepEqual(names(newest), ["FirstLabel", "Newest"]);
  t.is(newest.status.lastReindexAnalyzedRoots, 1);

  // A forced reload rebuilds the environment even though the settings identity is unchanged.
  retained.reloadEnvironment();
  const reloaded = await retained.analyze(settings, new Map());
  t.deepEqual(names(reloaded), ["FirstLabel", "RewrittenOnDisk"]);
  t.is(reloaded.status.lastReindexRootCount, 2);
});
