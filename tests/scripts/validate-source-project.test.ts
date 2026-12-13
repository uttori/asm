import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

import { AddressToLineMapping } from "../../packages/core/src/addressToLine.js";
import { canonicalJson } from "../../packages/core/src/canonical-json.js";
import { createDebugMap } from "../../packages/core/src/debug-map.js";
import { isRecord } from "../../packages/disassembler/src/model/record-shape.js";
import { createSourceInputSnapshot } from "../../packages/disassembler/src/source-project/input-snapshot.js";
import { gitTest, test } from "../ava-helper.js";

/** Launch the same entry point used for audit reports with an independent project fixture. */
function audit(root: string, ...options: string[]) {
  return spawnSync(
    process.execPath,
    [
      "--conditions=uttori-source",
      "--import=tsx",
      "scripts/validate-source-project.ts",
      "--project",
      root,
      ...options,
    ],
    { cwd: fileURLToPath(new URL("../../", import.meta.url)), encoding: "utf8" },
  );
}

function initialContracts(stdout: string): unknown {
  const report: unknown = JSON.parse(stdout);
  if (isRecord(report) && Array.isArray(report.checks)) {
    return { ...report, checks: report.checks.slice(0, 9) };
  }
  return report;
}

function familyCheck(stdout: string, family: string): unknown {
  const report: unknown = JSON.parse(stdout);
  if (isRecord(report) && Array.isArray(report.checks)) {
    return report.checks.find((check: unknown) => isRecord(check) && check.family === family);
  }
  return undefined;
}

test("source validation reports active, optional and malformed contracts", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-validate-source-"));
  t.teardown(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, ".uttori/research"), { recursive: true });
  fs.mkdirSync(path.join(root, "source"));
  const write = (file: string, value: unknown): void => {
    fs.writeFileSync(path.join(root, file), JSON.stringify(value));
  };
  const manifest = ".uttori/project.json";
  const catalogPath = ".uttori/captures.json";
  const researchPath = ".uttori/research/fixture.json";
  const configPath = "source/config.json";
  const layoutPath = "source/layout.json";
  const generationInputsPath = ".uttori/generation-inputs.json";
  const generationPath = ".uttori/generation.json";
  const archivePath = ".uttori/generation-input-archive.json";
  const snapshotPath = ".uttori/generation-snapshot.json";
  const romSha256 = "a".repeat(64);
  const projectConfiguration = {
    format: "uttori-source-project",
    version: 1,
    id: "fixture",
    target: "snes.sfc",
    romSha256,
    sourceRoots: ["source"],
    researchRoots: [".uttori/research"],
    buildConfig: configPath,
    layout: layoutPath,
    captures: catalogPath,
  };
  write(manifest, projectConfiguration);
  const layout = {
    format: "uttori-snes-layout",
    version: 1,
    romSha256,
    size: 0x8000,
    states: [],
    extents: [],
  };
  write(layoutPath, layout);
  const research = { format: "uttori-research", version: 1, project: "fixture", romSha256 };
  write(researchPath, { ...research, decisions: [] });
  // A structurally valid declaration can name a plugin that is unavailable to this workspace.
  write(configPath, { plugins: [{ module: "./missing-plugin.mjs" }], entryPoints: ["main.asm"] });

  const run = () => audit(root);
  const initial = run();
  t.is(initial.status, 0, initial.stderr);
  const initialReport = initialContracts(initial.stdout);
  t.like(initialReport, {
    registeredFamilies: 35,
    validatedFamilies: 4,
    failedFamilies: 0,
    checks: [
      { family: "uttori-source-project", status: "validated", validatedPaths: [manifest] },
      { family: "uttori-capture-catalog", status: "absent", paths: [catalogPath] },
      {
        family: "uttori-research",
        status: "validated",
        validatedPaths: [researchPath],
        records: 0,
      },
      { family: "uttori-asm-config", schemaVersion: null, validatedPaths: [configPath] },
      {
        family: "uttori-source-layout",
        schemaVersion: 1,
        status: "validated",
        validatedPaths: [layoutPath],
      },
      {
        family: "uttori-generation-inputs",
        schemaVersion: 1,
        status: "absent",
        paths: [generationInputsPath],
      },
      { family: "uttori-source-generation", status: "absent", paths: [generationPath] },
      { family: "uttori-generation-input-archive", status: "absent", paths: [archivePath] },
      { family: "uttori-generation-input-snapshot", status: "absent", paths: [snapshotPath] },
    ],
  });
  t.false(fs.existsSync(path.join(root, catalogPath)));
  t.false(fs.existsSync(path.join(root, generationInputsPath)));

  const catalog = { format: "uttori-capture-catalog", version: 1, romSha256, captures: [] };
  write(catalogPath, catalog);
  // A SHA-only entry inherits pristine bytes from the accepted generation, even if source changed.
  const asset = { path: "source/assets/legacy.bin", sha256: romSha256 };
  const generationInputs = {
    format: "uttori-snes-generation-inputs",
    version: 1,
    sourceRoot: "source",
    recipes: ["config.json"],
    pristineAssets: [asset],
  };
  write(generationInputsPath, generationInputs);
  const writeGeneration = (project: string): void => {
    const inputs = {
      project,
      romSha256,
      evidenceSha256: romSha256,
      researchSha256: romSha256,
      toolchainSha256: romSha256,
      optionsSha256: romSha256,
    };
    const body = { inputs, payloadSha256: romSha256 };
    write(generationPath, {
      format: "uttori-source-generation",
      ...body,
      id: createHash("sha256").update(canonicalJson(body)).digest("hex"),
    });
  };
  writeGeneration("fixture");
  const archive = { format: "uttori-generation-input-archive", version: 1, tree: "c".repeat(40) };
  write(archivePath, archive);
  const valid = run();
  t.is(valid.status, 0, valid.stderr);
  const validReport: unknown = JSON.parse(valid.stdout);
  t.like(validReport, { registeredFamilies: 35, validatedFamilies: 8, failedFamilies: 0 });

  fs.unlinkSync(path.join(root, archivePath));
  const legacy = createSourceInputSnapshot([{ path: configPath, bytes: Buffer.from("{}") }]);
  fs.writeFileSync(path.join(root, snapshotPath), legacy.bytes);
  const historical = run();
  t.is(historical.status, 0, historical.stderr);
  const historicalReport: unknown = JSON.parse(historical.stdout);
  t.like(historicalReport, { registeredFamilies: 35, validatedFamilies: 8, failedFamilies: 0 });

  write(manifest, { ...projectConfiguration, target: "65xx.nes" });
  write(layoutPath, { ...layout, format: "uttori-nes-layout" });
  write(generationInputsPath, {
    ...generationInputs,
    format: "uttori-nes-generation-inputs",
    pristineAssets: [],
  });
  const nes = run();
  t.is(nes.status, 0, nes.stderr);
  const nesReport: unknown = JSON.parse(nes.stdout);
  t.like(nesReport, { registeredFamilies: 35, validatedFamilies: 8, failedFamilies: 0 });

  write(manifest, projectConfiguration);
  write(researchPath, { ...research, decisions: [{ collection: "labels", id: 42, value: null }] });
  write(catalogPath, { ...catalog, romSha256: "b".repeat(64) });
  write(configPath, { entryPoints: [42] });
  write(layoutPath, { ...layout, romSha256: "b".repeat(64) });
  write(generationInputsPath, {
    ...generationInputs,
    pristineAssets: [{ ...asset, originalBlob: "c".repeat(40), romRange: { start: 0, end: 1 } }],
  });
  writeGeneration("other");
  write(archivePath, { ...archive, version: 2 });
  const invalid = run();
  t.is(invalid.status, 1, invalid.stderr);
  const invalidReport = initialContracts(invalid.stdout);
  t.like(invalidReport, {
    registeredFamilies: 35,
    validatedFamilies: 2,
    failedFamilies: 7,
    checks: [
      { family: "uttori-source-project", status: "validated" },
      { family: "uttori-capture-catalog", status: "failed", paths: [catalogPath] },
      { family: "uttori-research", status: "failed" },
      { family: "uttori-asm-config", status: "failed", paths: [configPath] },
      { family: "uttori-source-layout", status: "failed", paths: [layoutPath] },
      { family: "uttori-generation-inputs", status: "failed", paths: [generationInputsPath] },
      { family: "uttori-source-generation", status: "failed", paths: [generationPath] },
      { family: "uttori-generation-input-archive", status: "failed", paths: [archivePath] },
      { family: "uttori-generation-input-snapshot", status: "validated" },
    ],
  });
  t.regex(invalid.stdout, /original-ROM identity/);
  t.regex(invalid.stdout, /fixture\.json.*decisions\[0]/);
  t.regex(invalid.stdout, /entryPoints.*must be an array of strings/);
  t.regex(invalid.stdout, /one immutable original blob or ROM extraction/);
  t.regex(invalid.stdout, /Generation descriptor belongs to another project or ROM/);
});

gitTest("changed source validation checks dependent maps and reports unclassified paths", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-validate-changes-"));
  t.teardown(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (name: string, data: unknown): void => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data));
  };
  const git = (...args: string[]) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  const sha = "a".repeat(64);
  write(".uttori/project.json", {
    format: "uttori-source-project",
    version: 1,
    id: "fixture",
    target: "snes.sfc",
    romSha256: sha,
    sourceRoots: ["source"],
    researchRoots: [".uttori/research"],
    buildConfig: "source/config.json",
    layout: "source/layout.json",
    captures: ".uttori/captures.json",
  });
  fs.mkdirSync(path.join(root, ".uttori/research"));
  write("source/config.json", { entryPoints: ["main.asm"] });
  write("source/layout.json", {
    format: "uttori-snes-layout",
    version: 1,
    romSha256: sha,
    size: 0x8000,
    states: [],
    extents: [],
  });
  const coverage = { format: "uttori-source-code", version: 1, romSha256: sha };
  write("source/source-code.json", { ...coverage, ranges: [{ start: 0, end: 5 }] });
  const native = "source/assets/native/body.asm";
  write(native, "db $ea");
  write("source/asset-includes.json", {
    version: 1,
    entries: [{ start: 0, end: 1, assembly: "assets/native/body.asm", symbols: { NativeBody: 0 } }],
  });
  t.is(git("init", "-q").status, 0);
  t.is(git("add", "--all").status, 0);
  t.is(
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.com",
      "commit",
      "-qm",
      "fixture",
    ).status,
    0,
  );

  const valid = audit(root);
  t.is(valid.status, 0, valid.stderr);
  t.like(familyCheck(valid.stdout, "uttori-snes-asset-includes"), { status: "validated" });

  write("source/source-code.json", { ...coverage, ranges: [{ start: 0, end: 0x8001 }] });
  fs.unlinkSync(path.join(root, native));
  write("source/unknown.json", { version: 1 });
  const changed = audit(root, "--changed-from", "HEAD");
  t.is(changed.status, 1, changed.stderr);
  t.like(JSON.parse(changed.stdout), {
    failedFamilies: 2,
    inventory: {
      candidateFiles: 2,
      classifiedFiles: 1,
      unclassifiedPaths: ["source/unknown.json"],
    },
  });
  t.regex(changed.stdout, /\/ranges\/0.*within the ROM/);
  t.regex(changed.stdout, /Expected a regular project file at source\/assets\/native\/body\.asm/);
  t.like(familyCheck(changed.stdout, "uttori-research"), { status: "skipped" });

  write("source/asset-includes.json", { version: 1, entries: [{ start: 0, end: 0 }] });
  const malformed = audit(root, "--changed-from", "HEAD");
  t.is(malformed.status, 1, malformed.stderr);
  t.regex(malformed.stdout, /\/entries\/0: asset-includes\.json has an invalid ROM span/);
});

test("source validation detects a mismatched ROM pair and a truncated capture stream independently", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-validate-publications-"));
  t.teardown(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (name: string, data: string | Uint8Array): void => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
  };
  const sha = "a".repeat(64);
  write(
    ".uttori/project.json",
    JSON.stringify({
      format: "uttori-source-project",
      version: 1,
      id: "secret-of-mana",
      target: "snes.sfc",
      romSha256: sha,
      sourceRoots: ["source"],
      researchRoots: [".uttori/research"],
      buildConfig: "source/config.json",
      layout: "source/layout.json",
      captures: ".uttori/captures.json",
    }),
  );
  fs.mkdirSync(path.join(root, ".uttori/research"));
  write(
    "source/config.json",
    JSON.stringify({ entryPoints: ["main.asm"], buildOutput: "build/test.sfc" }),
  );
  write(
    "source/layout.json",
    JSON.stringify({
      format: "uttori-snes-layout",
      version: 1,
      romSha256: sha,
      size: 0x8000,
      states: [],
      extents: [],
    }),
  );
  const output = Uint8Array.of(0xea);
  const rom = "source/build/test.sfc";
  write(rom, output);
  const debugMap = createDebugMap({
    target: "snes.sfc",
    output,
    mapping: new AddressToLineMapping(),
    sourceRoot: root,
  });
  write(`${rom}.debug.json`, JSON.stringify(debugMap));
  const cleanup = "research/post-playthrough-batch-06/cleanup";
  const row = `${JSON.stringify(["1", 0xc00000, [0xea], [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]])}\n`;
  write(
    `${cleanup}.json`,
    JSON.stringify({
      instructionStream: {
        schema: "absolute-clock,address,bytes,[a,x,y,s,d,db,pb,pc,p,e]; JSON arrays with LF",
        rows: 1,
        sha256: createHash("sha256").update(row).digest("hex"),
      },
    }),
  );
  const stream = gzipSync(row);
  write(`${cleanup}-instructions.jsonl.gz`, stream);
  const valid = audit(root);
  t.is(valid.status, 0, valid.stderr);
  t.like(familyCheck(valid.stdout, "som-capture-instruction-jsonl"), { status: "validated" });
  t.false(fs.existsSync(path.join(root, ".uttori-local")));

  write(rom, Uint8Array.of(0xff));
  write(`${cleanup}-instructions.jsonl.gz`, stream.subarray(0, stream.length - 4));
  const invalid = audit(root);
  t.is(invalid.status, 1, invalid.stderr);
  t.like(JSON.parse(invalid.stdout), { failedFamilies: 2 });
  t.regex(invalid.stdout, /unexpected end of file/i);
  t.regex(invalid.stdout, /Debug-map output SHA-256 mismatch/);
  t.false(fs.existsSync(path.join(root, ".uttori-local")));

  // A valid fingerprint authenticates the malformed range's bytes but cannot validate its source index.
  const { fingerprint, ...map } = debugMap;
  const malformed = {
    ...map,
    ranges: [
      {
        sourceId: 77,
        line: 1,
        architecture: "snes.65816",
        addressSpace: "snes.cpu",
        start: 0xc00000,
        end: 0xc00001,
        outputStart: 0,
        outputEnd: 1,
      },
    ],
  };
  write(
    `${rom}.debug.json`,
    JSON.stringify({
      ...malformed,
      fingerprint: {
        ...fingerprint,
        value: createHash("sha256").update(canonicalJson(malformed)).digest("hex"),
      },
    }),
  );
  write(rom, output);
  write(`${cleanup}-instructions.jsonl.gz`, stream);
  const malformedMap = audit(root);
  t.is(malformedMap.status, 1, malformedMap.stderr);
  t.like(JSON.parse(malformedMap.stdout), { failedFamilies: 1 });
  t.true(malformedMap.stdout.includes("ranges[0]"));
});
