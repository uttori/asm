import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { RomImage, type AnalysisProject, type ProjectRegion } from "@uttori/asm-disassembler";

import { test } from "../../../tests/ava-helper.js";
import {
  renderSourceFixture,
  verifyRenderedFixture,
} from "../../../tests/helpers/source-render-fixture.js";
import { analyzeSpc700Uploads } from "../src/disassembler/spc700-uploads.js";

const space = "snes.spc700.aram",
  evidence = ["upload-table"];

/** ARAM $0204 is a distinct RET target; $0205 is intentionally unreachable table data. */
function fixture() {
  const data = [0x2f, 0x02, 0x00, 0x6f, 0x6f, 0xaa];
  const content = new Uint8Array(0x8000).fill(0xff);
  content.set(data, 0x20);
  content.set(data, 0x40);
  const rom = new RomImage(content, { headerSize: 0 });
  const region: ProjectRegion = {
    id: "upload",
    name: "Uploaded driver",
    addressSpace: space,
    context: "spc700-upload",
    start: 0x200,
    end: 0x206,
    mapping: { fileOffset: 0x20 },
    attributes: { sha256: createHash("sha256").update(Uint8Array.from(data)).digest("hex") },
    evidence,
  };
  const project: AnalysisProject = {
    manifest: {
      format: "uttori-asm-analysis",
      schemaVersion: 3,
      target: "snes.sfc",
      rom: rom.identity,
      mapping: { mapper: "lorom", source: "override", candidates: [] },
      addressSpaces: [
        { id: "snes.cpu", name: "CPU", kind: "cpu", addressBits: 24 },
        { id: "rom.file", name: "ROM", kind: "file", addressBits: 24 },
        { id: space, name: "ARAM", kind: "memory", addressBits: 16 },
      ],
    },
    shards: {
      regions: [region],
      evidence: [
        { id: evidence[0], source: "manual", sourceId: "upload-evidence", confidence: "certain" },
      ],
      annotations: [
        {
          id: "entry",
          start: 0x200,
          end: 0x201,
          classification: "opcode",
          points: ["in"],
          addressSpace: space,
          architecture: "snes.spc700",
          mapping: { fileOffset: 0x20 },
          evidence,
        },
        {
          id: "table",
          start: 0x205,
          end: 0x206,
          classification: "data8",
          addressSpace: space,
          architecture: "snes.spc700",
          mapping: { fileOffset: 0x25 },
          evidence,
        },
      ],
      analysis: [],
      comments: [],
      imports: [],
      runtime: [],
      labels: [
        {
          id: "target",
          name: "AudioDone",
          sourceName: "AudioDone",
          addressSpace: space,
          address: 0x204,
          mapping: { fileOffset: 0x24 },
          analysisEntryPoint: false,
          evidence,
        },
      ],
    },
  };
  return { rom, project, region };
}

test("a verified SPC upload retains physical code coverage and assembles logical ARAM branch labels", async (t) => {
  const { rom, project } = fixture(),
    { records, evidence: derived } = analyzeSpc700Uploads(rom, project.shards);
  const nodes = records.filter((row) => row.kind === "cfg-node");
  t.deepEqual(
    nodes.map((row) => [row.address, row.fileOffset, row.bytes]),
    [
      [0x200, 0x20, [0x2f, 0x02]],
      [0x204, 0x24, [0x6f]],
    ],
  );
  t.true(
    nodes.every(
      (node) => node.evidence.includes(evidence[0]) && node.id.startsWith("static:spc700:upload:"),
    ),
  );
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spc-upload-render-"));
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const manifest = renderSourceFixture(
    {
      ...project,
      shards: {
        ...project.shards,
        analysis: records,
        evidence: [...project.shards.evidence, ...derived.values()],
      },
    },
    rom,
    directory,
    { sourceProjectSha256: "0".repeat(64) },
  );
  t.deepEqual(
    manifest.spans.filter((row) => row.role === "code").map((row) => [row.start, row.end]),
    [
      [0x20, 0x22],
      [0x24, 0x25],
    ],
  );
  const source = fs.readFileSync(path.join(directory, "banks/bank-000.asm"), "utf8");
  t.regex(source, /base \$0200\n  BRA AudioDone\nbase off/);
  t.regex(source, /base \$0204\nAudioDone:\n  RET\nbase off/);
  const romFile = path.join(directory, "input.sfc");
  fs.writeFileSync(romFile, rom.bytes());
  const build = await verifyRenderedFixture({
    sourceDirectory: directory,
    romFile,
    emitDebugMap: true,
  });
  t.true(build.comparison.equal);
});

test("overlaid SPC uploads qualify each entry and the entire multi-address target set by upload state", (t) => {
  const { rom, project, region } = fixture();
  const base = {
    ...project.shards,
    regions: [
      { ...region, mapping: { fileOffset: 0x20, state: { overlay: 1 } } },
      { ...region, id: "other", mapping: { fileOffset: 0x40, state: { overlay: 2 } } },
    ],
    analysis: [
      {
        id: "dispatch",
        kind: "target-set" as const,
        name: "Second dispatch",
        addressSpace: space,
        targets: [0x202, 0x204],
        mapping: { state: { overlay: 2 } },
        evidence,
      },
    ],
  };
  const result = analyzeSpc700Uploads(rom, base);
  t.deepEqual(
    result.records.filter((row) => row.kind === "cfg-node").map((row) => row.fileOffset),
    [0x20, 0x24, 0x42, 0x43, 0x44],
  );
  t.is(new Set(result.records.map((r) => r.id)).size, result.records.length);
  t.throws(
    () =>
      analyzeSpc700Uploads(rom, {
        ...base,
        analysis: [{ ...base.analysis[0], mapping: undefined }],
      }),
    { message: /Ambiguous SPC700 upload/ },
  );
  t.throws(
    () =>
      analyzeSpc700Uploads(rom, {
        ...base,
        regions: [{ ...region, attributes: { sha256: "0".repeat(64) } }],
      }),
    { message: /payload SHA-256/ },
  );
  t.deepEqual(analyzeSpc700Uploads(rom, { ...base, regions: [] }).records, []);
});

test("a matching observed SPC site shares static coverage; different runtime PCs remain ambiguous", (t) => {
  const { rom, project } = fixture();
  const { records, evidence: derived } = analyzeSpc700Uploads(rom, project.shards);
  const site = records.find((row) => row.kind === "cfg-node" && row.address === 0x200);
  if (site?.kind !== "cfg-node") throw new Error("Missing SPC fixture entry");
  const observed = {
    ...site,
    id: "runtime:code:spc700:fixture",
    incomingState: { directPage: 0 },
    evidence: ["capture"],
  };
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "spc-upload-observed-"));
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const render = (pc: number) =>
    renderSourceFixture(
      {
        ...project,
        shards: {
          ...project.shards,
          analysis: [...records, { ...observed, address: pc }],
          evidence: [
            ...project.shards.evidence,
            ...derived.values(),
            { id: "capture", source: "runtime", sourceId: "fixture-SPC", confidence: "certain" },
          ],
        },
      },
      rom,
      directory,
      { sourceProjectSha256: "1".repeat(64) },
    );
  const matching = render(0x200).spans.filter((row) => row.start === 0x20 && row.role === "code");
  t.is(matching.length, 1);
  t.deepEqual(new Set(matching[0].nodeIds), new Set([site.id, observed.id]));
  t.false(render(0x210).spans.some((row) => row.start === 0x20 && row.role === "code"));
});

test("the CPU and multiple SPC uploads consume one project work-item budget", (t) => {
  const { rom, project, region } = fixture();
  const other = {
    ...region,
    id: "second",
    start: 0x400,
    end: 0x406,
    mapping: { fileOffset: 0x40 },
  };
  const shards = {
    ...project.shards,
    regions: [region, other],
    annotations: [
      ...project.shards.annotations,
      {
        ...project.shards.annotations[0],
        id: "second-entry",
        start: 0x400,
        end: 0x401,
        mapping: { fileOffset: 0x40 },
      },
    ],
  };
  const limited = analyzeSpc700Uploads(rom, shards, { maxWorkItems: 3 }, 1);
  t.is(limited.processedWorkItems, 2);
  t.deepEqual(
    limited.incompleteReasons.map((row) => [row.kind, row.limit, row.address]),
    [["work-limit", 3, 0x400]],
  );
  const exhausted = analyzeSpc700Uploads(rom, shards, { maxWorkItems: 3 }, 3);
  t.is(exhausted.records.length, 0);
  t.is(exhausted.incompleteReasons.length, 2);
});
