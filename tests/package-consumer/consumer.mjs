import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Assembler } from "#core";
import {
  ANALYSIS_PROJECT_FORMAT,
  ANALYSIS_PROJECT_SCHEMA_VERSION,
  RomImage,
  loadAnalysisProject,
  publishAnalysisProject,
} from "#disassembler";
import { create65xxAssemblerEnvironment, RAW_65XX_TARGET_ID } from "#plugin-65xx";
import { loadProjectEnvironment } from "#plugin-loader-node";
import snesPlugin, { createSnesAssemblerEnvironment, SNES_TARGET_ID } from "#plugin-snes";

// Plain Node resolves the compiled private exports here. CLI installations run in a separate tree.
const { imports } = JSON.parse(fs.readFileSync("exports.json", "utf8"));

// These declared contracts contain types only; empty runtime modules are intentional.
// Their declaration exports are still compiled in the internal probe’s public-api.mts.
const typeOnlyImports = new Set([
  "#assets/preview-contracts",
  "#workflows/source-target",
  "#assets/indexed-document",
  "#assets/secret-of-mana/som-types",
]);
for (const specifier of imports) {
  const resolved = fileURLToPath(import.meta.resolve(specifier));
  assert.ok(!resolved.includes("/src/"), `${specifier} resolved to source`);
  assert.equal(path.extname(resolved), specifier === "#cli" ? ".mjs" : ".js");
  const exports = Object.keys(await import(specifier));
  if (typeOnlyImports.has(specifier)) {
    assert.equal(exports.length, 0);
  } else {
    assert.ok(exports.length > 0, `${specifier} has no runtime exports`);
  }
}
const snes = new Assembler({
  environment: await createSnesAssemblerEnvironment(),
  target: SNES_TARGET_ID,
});
try {
  snes.assembleSource("lorom\norg $008000\nsei", "snes.asm");
  assert.equal(snes.getBinaryOutput()[0], 0x78);
} finally {
  snes.dispose();
}
const raw = new Assembler({
  environment: await create65xxAssemblerEnvironment(),
  target: RAW_65XX_TARGET_ID,
  architecture: "65xx.6502",
  targetOptions: { origin: 0x8000 },
});
try {
  raw.assembleSource("org $8000\nlda #$12\nsta $34", "raw.asm");
  assert.deepEqual([...raw.getBinaryOutput()], [0xa9, 0x12, 0x85, 0x34]);
} finally {
  raw.dispose();
}

const loaded = await loadProjectEnvironment({
  cwd: process.cwd(),
  pluginModules: [{ module: "snes" }],
  bundledPlugins: new Map([["snes", snesPlugin]]),
  overrides: { target: SNES_TARGET_ID },
});
try {
  assert.equal(loaded.target, SNES_TARGET_ID);
} finally {
  await loaded.dispose();
}

const rom = new RomImage(Uint8Array.of(0xea, 0x60), { headerSize: 0 });
const project = {
  manifest: {
    format: ANALYSIS_PROJECT_FORMAT,
    schemaVersion: ANALYSIS_PROJECT_SCHEMA_VERSION,
    target: "fixture.target",
    rom: rom.identity,
    mapping: { mapper: "fixture", source: "override", candidates: [] },
    addressSpaces: [{ id: "rom.file", name: "ROM", addressBits: 24, kind: "file" }],
  },
  shards: {
    analysis: [],
    annotations: [],
    evidence: [],
    labels: [],
    comments: [],
    regions: [],
    runtime: [],
    imports: [],
  },
};
publishAnalysisProject("analysis", project);
assert.equal(
  loadAnalysisProject("analysis").manifest.rom.contentSha256,
  rom.identity.contentSha256,
);
assert.ok(fs.existsSync("analysis/analysis.sqlite"));
console.log("Internal assembly, plugin loading, and SQLite round trip passed.");
