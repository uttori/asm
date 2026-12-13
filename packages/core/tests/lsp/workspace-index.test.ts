import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { stub } from "sinon";

import { test } from "../../../../tests/ava-helper.js";
import {
  createFixturePlugin,
  registerFixtureContributions,
} from "../../../../tests/plugin/fixture-plugin.js";
import { snesWorkspaceIndexOptions } from "../../../../tests/test-assembler.js";
import { Assembler } from "../../src/assembler.js";
import { WorkspaceIndex } from "../../src/lsp/workspace-index.js";
import { PluginManager } from "../../src/plugin/index.js";

test("workspace index reads open, disk, and missing file text", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "snes-asm-workspace-"));
  const diskFile = path.join(directory, "disk.asm");
  const openFile = path.join(directory, "open.asm");
  fs.writeFileSync(diskFile, "org $8000\nDiskLabel:\n");

  try {
    const index = new WorkspaceIndex(snesWorkspaceIndexOptions());
    index.openDocument(openFile, "org $8000\nOpenLabel:\n");

    t.is(index.getFileText(openFile), "org $8000\nOpenLabel:\n");
    t.is(index.getFileText(diskFile), "org $8000\nDiskLabel:\n");
    t.is(index.getFileText(path.join(directory, "missing.asm")), undefined);
    t.is(index.getText(diskFile), undefined);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("workspace index configures roots, include paths, and architecture", (t) => {
  const root = path.resolve("/virtual/configured.asm");
  const index = new WorkspaceIndex(snesWorkspaceIndexOptions());
  index.openDocument(root, "org $8000\nStart:\n  nop\n");

  index.configure({
    entryPoints: [root, root],
    includePaths: ["/virtual/includes", "/virtual/includes"],
    architecture: "superfx",
  });

  t.deepEqual(index.getAnalyzedFiles(), [root]);
  t.true(index.getSymbols(root).some((entry) => entry.name === "Start"));

  index.configure({});
  t.true(index.getSymbols(root).some((entry) => entry.name === "Start"));
});

test("workspace index exposes empty and populated artifact collections", (t) => {
  const index = new WorkspaceIndex(snesWorkspaceIndexOptions());
  const file = path.resolve("/virtual/artifacts.asm");

  t.deepEqual(index.getDiagnostics(file), []);
  t.deepEqual(index.getSymbols(file), []);
  t.deepEqual(index.getReferences(file), []);
  t.deepEqual(index.getAllSymbols(), []);
  t.deepEqual(index.getAllReferences(), []);
  t.deepEqual(index.getIncludeEdges(), []);
  t.is(index.getFileAnalysis(file), undefined);

  index.openDocument(file, "org $8000\nTarget:\n  lda Target\n");
  t.true(index.getSymbols(file).some((entry) => entry.name === "Target"));
  t.true(index.getAllSymbols().some((entry) => entry.name === "Target"));
  t.true(index.getReferences(file).some((entry) => entry.name === "Target"));
  t.true(index.getAllReferences().some((entry) => entry.name === "Target"));
  t.is(index.getFileAnalysis(file)?.file, file);
});

test("index error totals follow current diagnostics and clear after fixing source", (t) => {
  const file = path.resolve("/virtual/errors.asm");
  const index = new WorkspaceIndex(snesWorkspaceIndexOptions({ entryPoints: [file] }));
  index.openDocument(file, 'org $8000\nincsrc "missing.asm"\n');
  index.reindex();
  t.true(index.getStatus().errorCount > 0);
  index.updateDocument(file, "org $8000\nnop\n");
  index.reindex();
  t.is(index.getStatus().errorCount, 0);
});

test("workspace index batches document updates until reindex", (t) => {
  const file = path.resolve("/virtual/batched.asm");
  const index = new WorkspaceIndex(snesWorkspaceIndexOptions());
  index.openDocument(file, "org $8000\nBefore:\n");

  index.updateDocument(file, "org $8000\nAfter:\n");

  t.is(index.getText(file), "org $8000\nAfter:\n");
  t.true(index.getSymbols(file).some((entry) => entry.name === "Before"));
  t.false(index.getSymbols(file).some((entry) => entry.name === "After"));

  index.reindex();

  t.false(index.getSymbols(file).some((entry) => entry.name === "Before"));
  t.true(index.getSymbols(file).some((entry) => entry.name === "After"));
});

test("workspace index re-analyses only roots affected by an edited include", (t) => {
  const rootA = path.resolve("/virtual/root-a.asm");
  const rootB = path.resolve("/virtual/root-b.asm");
  const shared = path.resolve("/virtual/shared.asm");
  const index = new WorkspaceIndex(snesWorkspaceIndexOptions({ entryPoints: [rootA, rootB] }));
  index.openDocument(shared, "SharedBefore:\n");
  index.openDocument(rootA, 'incsrc "shared.asm"\nRootA:\n');
  index.openDocument(rootB, "RootB:\n");
  index.reindex();

  const analyzeSource = stub(Assembler.prototype, "analyzeSource").callThrough();
  try {
    index.updateDocument(shared, "SharedAfter:\n");
    index.reindex();

    t.true(analyzeSource.calledOnce);
    t.true(index.getSymbols(shared).some((entry) => entry.name === "SharedAfter"));
    t.false(index.getSymbols(shared).some((entry) => entry.name === "SharedBefore"));
    t.true(index.getSymbols(rootB).some((entry) => entry.name === "RootB"));
  } finally {
    analyzeSource.restore();
  }
});

test("workspace index conservatively re-analyses roots for unknown new dependencies", (t) => {
  const rootA = path.resolve("/virtual/unknown-a.asm");
  const rootB = path.resolve("/virtual/unknown-b.asm");
  const index = new WorkspaceIndex(snesWorkspaceIndexOptions({ entryPoints: [rootA, rootB] }));
  index.openDocument(rootA, "RootA:\n");
  index.openDocument(rootB, "RootB:\n");
  index.reindex();

  const analyzeSource = stub(Assembler.prototype, "analyzeSource").callThrough();
  try {
    index.invalidateFile(path.resolve("/virtual/new-include.asm"));
    index.reindex();

    t.is(analyzeSource.callCount, 2);
  } finally {
    analyzeSource.restore();
  }
});

test("workspace index skips unreadable roots and unexpected analysis failures", (t) => {
  const missing = path.resolve("/virtual/missing.asm");
  const broken = path.resolve("/virtual/broken.asm");
  const index = new WorkspaceIndex(snesWorkspaceIndexOptions({ entryPoints: [missing, broken] }));
  index.openDocument(broken, "org $8000\n");

  const analyzeSource = stub(Assembler.prototype, "analyzeSource").throws(new Error("unexpected"));
  try {
    index.reindex();

    t.true(analyzeSource.calledOnce);
    t.deepEqual(index.getAnalyzedFiles(), []);
  } finally {
    analyzeSource.restore();
  }
});

test("workspace index contains session factory failures on open and reindex, then recovers", async (t) => {
  let failNextSession = true;
  const manager = new PluginManager();
  t.teardown(() => manager.dispose());
  await manager.activatePlugins([
    {
      plugin: createFixturePlugin({
        activate(context) {
          registerFixtureContributions(context);
          context.registerSessionState({
            id: "fixture.failing-state",
            create: () => {
              if (failNextSession) {
                failNextSession = false;
                throw new TypeError("session factory failed");
              }
              return {};
            },
            clone: (value) => ({ ...value }),
          });
        },
      }),
    },
  ]);
  const broken = path.resolve("/virtual/factory-failure.asm");
  const healthy = path.resolve("/virtual/healthy.asm");
  const messages: string[] = [];
  const index = new WorkspaceIndex({
    environment: manager.freeze(),
    target: "fixture",
    entryPoints: [broken, healthy],
    logger: { info: (message) => messages.push(message) },
  });

  t.notThrows(() => index.openDocument(broken, "org 0\nRecovered:\nFIX\n"));
  t.is(index.getFileAnalysis(broken), undefined);

  index.updateDocument(healthy, "org 0\nHealthy:\nFIX\n");
  failNextSession = true;
  t.notThrows(() => index.reindex());
  t.is(index.getFileAnalysis(broken), undefined);
  t.true(index.getSymbols(healthy).some((symbol) => symbol.name === "Healthy"));
  t.is(messages.filter((message) => message.includes("fixture.failing-state")).length, 2);

  index.reindex();
  t.true(index.getSymbols(broken).some((symbol) => symbol.name === "Recovered"));
  t.true(index.getSymbols(healthy).some((symbol) => symbol.name === "Healthy"));
});

test("workspace index deduplicates include edges from repeated roots", (t) => {
  const root = path.resolve("/virtual/main.asm");
  const include = path.resolve("/virtual/include.asm");
  const index = new WorkspaceIndex(snesWorkspaceIndexOptions({ entryPoints: [root] }));
  index.openDocument(root, 'incsrc "include.asm"\n');
  const analyzeSource = stub(Assembler.prototype, "analyzeSource").returns({
    diagnostics: [],
    symbols: [],
    references: [],
    includeEdges: [
      { fromFile: root, toFile: include },
      { fromFile: root, toFile: include },
    ],
    program: { sourceFile: root, startLine: 0, nodes: [] },
  });

  try {
    index.reindex();

    t.is(
      index.getIncludeEdges().filter((edge) => edge.fromFile === root && edge.toFile === include)
        .length,
      1,
    );
  } finally {
    analyzeSource.restore();
  }
});

test("openDocument indexes the opened file without waiting on includes", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "snes-asm-local-"));
  const include = path.join(directory, "slow.asm");
  const root = path.join(directory, "main.asm");
  fs.writeFileSync(include, "IncludedLabel:\n  nop\n");

  try {
    const messages: string[] = [];
    const index = new WorkspaceIndex(
      snesWorkspaceIndexOptions({
        logger: { info: (message) => messages.push(message) },
      }),
    );
    index.openDocument(root, 'incsrc "slow.asm"\nLocalLabel:\n  nop\n');

    t.true(index.getSymbols(root).some((entry) => entry.name === "LocalLabel"));
    t.false(index.getSymbols(include).some((entry) => entry.name === "IncludedLabel"));
    t.true(
      index
        .getIncludeEdges()
        .some((edge) => edge.fromFile === root && path.basename(edge.toFile) === "slow.asm"),
    );
    t.true(messages.some((message) => message.includes("followIncludes=false")));

    index.reindex();

    t.true(index.getSymbols(include).some((entry) => entry.name === "IncludedLabel"));
    t.true(messages.some((message) => message.includes("followIncludes=true")));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("covered file opened directly does not produce false diagnostics", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "snes-asm-covered-"));
  const parent = path.join(directory, "root.asm");
  const child = path.join(directory, "child.asm");
  fs.writeFileSync(parent, '!config = 1\nincsrc "child.asm"\n');
  fs.writeFileSync(child, "if !config == 1\n  nop\nendif\n");

  try {
    const index = new WorkspaceIndex(snesWorkspaceIndexOptions());
    index.openDocument(parent, '!config = 1\nincsrc "child.asm"\n');
    index.openDocument(child, "if !config == 1\n  nop\nendif\n");
    index.reindex();

    // child.asm is covered by parent's full-pass analysis. Its standalone
    // analysis (which would produce "Define 'config' not found") must be
    // superseded so no false errors appear.
    const childDiagnostics = index.getDiagnostics(child);
    t.deepEqual(childDiagnostics, []);

    // Symbols defined in child.asm are still visible via parent's analysis.
    t.true(index.getIncludeEdges().some((edge) => edge.toFile === child));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("openDocument does not dirty a file whose buffer matches disk", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "snes-asm-clean-open-"));
  const file = path.join(directory, "main.asm");
  const source = "org $8000\nStart:\n  nop\n";
  fs.writeFileSync(file, source);

  try {
    const index = new WorkspaceIndex(snesWorkspaceIndexOptions({ entryPoints: [file] }));
    index.openDocument(file, source);
    t.false(index.dirtyFiles.has(file));
    t.true(index.isFileDirtyOrUncovered(file));
    index.reindex();
    t.false(index.isFileDirtyOrUncovered(file));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("reindex does not re-analyse roots when nothing is dirty", (t) => {
  const file = path.resolve("/virtual/stable.asm");
  const index = new WorkspaceIndex(snesWorkspaceIndexOptions({ entryPoints: [file] }));
  index.openDocument(file, "org $8000\nStart:\n  nop\n");
  index.reindex();
  t.is(index.getStatus().lastReindexRootCount, 1);
  t.true(
    index.getStatus().lastReindexAnalyzedRoots + index.getStatus().lastReindexCachedRoots >= 1,
  );

  const analyzeSource = stub(Assembler.prototype, "analyzeSource").callThrough();
  try {
    index.reindex();
    t.is(analyzeSource.callCount, 0);
    const status = index.getStatus();
    t.is(status.lastReindexRootCount, 1);
    t.is(status.lastReindexCachedRoots, 1);
    t.is(status.lastReindexAnalyzedRoots, 0);
  } finally {
    analyzeSource.restore();
  }
});

test("covered include is not a reason to reindex after the parent is analysed", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "snes-asm-covered-open-"));
  const parent = path.join(directory, "root.asm");
  const child = path.join(directory, "child.asm");
  const parentSource = '!config = 1\nincsrc "child.asm"\n';
  const childSource = "ChildLabel:\n  nop\n";
  fs.writeFileSync(parent, parentSource);
  fs.writeFileSync(child, childSource);

  try {
    const index = new WorkspaceIndex(snesWorkspaceIndexOptions({ entryPoints: [parent] }));
    index.openDocument(parent, parentSource);
    index.reindex();

    t.false(index.isFileDirtyOrUncovered(child));
    index.openDocument(child, childSource);
    t.false(index.dirtyFiles.has(child));
    t.false(index.isFileDirtyOrUncovered(child));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("disk cache reuses a full-pass analysis when file hashes match", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "snes-asm-cache-"));
  const cacheDir = path.join(directory, "cache");
  const file = path.join(directory, "main.asm");
  const source = "org $8000\nCachedLabel:\n  nop\n";
  fs.writeFileSync(file, source);
  const messages: string[] = [];

  try {
    const first = new WorkspaceIndex(
      snesWorkspaceIndexOptions({
        entryPoints: [file],
        cacheDir,
        logger: { info: (message) => messages.push(message) },
      }),
    );
    first.openDocument(file, source);
    first.reindex();
    t.true(first.getSymbols(file).some((entry) => entry.name === "CachedLabel"));
    t.true(messages.some((message) => message.includes("Analyzing")));

    const second = new WorkspaceIndex(
      snesWorkspaceIndexOptions({
        entryPoints: [file],
        cacheDir,
        logger: { info: (message) => messages.push(message) },
      }),
    );
    second.openDocument(file, source);
    const analyzeSource = stub(Assembler.prototype, "analyzeSource").callThrough();
    try {
      second.reindex();
      t.is(analyzeSource.callCount, 0);
      t.true(second.getSymbols(file).some((entry) => entry.name === "CachedLabel"));
      t.true(messages.some((message) => message.includes("Using cached analysis")));
      const status = second.getStatus();
      t.is(status.lastReindexRootCount, 1);
      t.is(status.lastReindexCachedRoots, 1);
      t.is(status.lastReindexAnalyzedRoots, 0);
    } finally {
      analyzeSource.restore();
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("workspace index hashes reported disk edits even when source size and mtime match", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "snes-asm-dirty-source-"));
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "main.asm");
  const timestamp = new Date(1_700_000_000_000);
  fs.writeFileSync(file, "org $8000\nBeforeLabel:\n  nop\n");
  fs.utimesSync(file, timestamp, timestamp);
  const before = fs.statSync(file);
  const index = new WorkspaceIndex(
    snesWorkspaceIndexOptions({ entryPoints: [file], cacheDir: path.join(directory, "cache") }),
  );
  index.reindex();
  t.true(index.getSymbols(file).some((symbol) => symbol.name === "BeforeLabel"));

  fs.writeFileSync(file, "org $8000\nEditedLabel:\n  nop\n");
  fs.utimesSync(file, timestamp, timestamp);
  const after = fs.statSync(file);
  t.is(after.mtimeMs, before.mtimeMs);
  t.is(after.size, before.size);
  index.invalidateFile(file);
  index.reindex();
  t.is(index.lastReindexAnalyzedRoots, 1);
  t.true(index.getSymbols(file).some((symbol) => symbol.name === "EditedLabel"));
  t.false(index.getSymbols(file).some((symbol) => symbol.name === "BeforeLabel"));
});

const lower = (name: string): string => name.toLowerCase();

test("workspace index name buckets follow symbol order and track symbol list changes", (t) => {
  const first = path.resolve("/virtual/buckets-first.asm");
  const second = path.resolve("/virtual/buckets-second.asm");
  const index = new WorkspaceIndex(snesWorkspaceIndexOptions());
  index.openDocument(first, "org $8000\nShared:\n  nop\n!define = 1\n");
  index.openDocument(second, "org $8000\nShared:\n  nop\nOther:\n");
  index.reindex();

  const expected = index.getAllSymbols().filter((symbol) => symbol.name === "Shared");
  t.is(expected.length, 2);
  t.deepEqual(index.getSymbolsNamed("Shared"), expected);
  t.deepEqual(index.getSymbolsNamed("Missing"), []);
  t.deepEqual(index.getSymbolsByNormalizedName(lower, "other"), [
    index.getAllSymbols().find((symbol) => symbol.name === "Other"),
  ]);

  index.updateDocument(second, "org $8000\nRenamed:\n");
  index.reindex();
  t.is(index.getSymbolsNamed("Shared").length, 1);
  t.is(index.getSymbolsNamed("Renamed").length, 1);
  t.deepEqual(index.getSymbolsByNormalizedName(lower, "other"), []);

  // Direct appends to the public list are also visible.
  const appended = { ...index.getSymbolsNamed("Renamed")[0], name: "Appended" };
  index.allSymbols.push(appended);
  t.deepEqual(index.getSymbolsNamed("Appended"), [appended]);
});

test("workspace index snapshots copy by default and may share or adopt owned records", (t) => {
  const file = path.resolve("/virtual/snapshot-ownership.asm");
  const options = snesWorkspaceIndexOptions();
  const index = new WorkspaceIndex(options);
  index.openDocument(file, "org $8000\nOwned:\n  nop\n");
  index.reindex();

  const copied = index.snapshot();
  t.not(copied.symbols, index.allSymbols);
  t.not(copied.symbols[0], index.allSymbols[0]);
  const shared = index.snapshot({ clone: false });
  t.is(shared.symbols, index.allSymbols);
  t.is(shared.symbols[0], index.allSymbols[0]);

  const defensive = WorkspaceIndex.fromSnapshot(options, copied, index.overlay);
  t.not(defensive.allSymbols[0], copied.symbols[0]);
  const adopted = WorkspaceIndex.fromSnapshot(options, copied, index.overlay, { owned: true });
  t.is(adopted.allSymbols[0], copied.symbols[0]);
  t.deepEqual(adopted.getSymbolsNamed("Owned"), defensive.getSymbolsNamed("Owned"));
});

test("a hydrated workspace invalidates the asset owner even with a pending root", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "snes-asm-hydrated-asset-"));
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const owner = path.join(directory, "owned.asm");
  const other = path.join(directory, "other.asm");
  const pending = path.join(directory, "pending.asm");
  const binary = path.join(directory, "native.bin");
  fs.writeFileSync(owner, 'org $008000\nData: includeAsset("native.bin", "raw")\n');
  fs.writeFileSync(other, "org $008000\nOther:\n  nop\n");
  fs.writeFileSync(binary, Uint8Array.of(1, 2, 3));
  const index = new WorkspaceIndex(snesWorkspaceIndexOptions({ entryPoints: [owner, other] }));
  index.reindex();

  const hydrated = WorkspaceIndex.fromSnapshot(
    snesWorkspaceIndexOptions({ entryPoints: [owner, other, pending] }),
    index.snapshot(),
    index.overlay,
  );
  t.true(hydrated.rootDependsOnFile(owner, binary));
  t.false(hydrated.rootDependsOnFile(other, binary));
  fs.unlinkSync(binary);
  hydrated.invalidateFile(binary);
  hydrated.reindex();
  t.is(hydrated.lastReindexAnalyzedRoots, 1);
  t.is(hydrated.lastReindexCachedRoots, 1);
  t.true(hydrated.getDiagnostics(owner).some(({ message }) => message.includes("native.bin")));
});
