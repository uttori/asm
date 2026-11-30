import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  RomImage,
  openAnalysisProjectStore,
  publishAnalysisProject,
  sourceExportSha256,
  type AnalysisProject,
  type AnalysisFunctionRecord,
  type IntervalAnnotation,
  type RuntimeInstructionRecord,
} from "@uttori/asm-disassembler";

import { test } from "../../../tests/ava-helper.js";
import {
  renderSourceFixture,
  verifyRenderedFixture,
} from "../../../tests/helpers/source-render-fixture.js";
import { analyzeSnesRuntimeCode } from "../src/disassembler/runtime-code.js";

/** Complete instruction observations. LoROM bank aliases intentionally share physical bytes. */
const capture = (
  id: string,
  address: number,
  bytes: readonly number[],
  p = 0x10,
): RuntimeInstructionRecord => ({
  id,
  kind: "runtime-instruction",
  architecture: "snes.65816",
  addressSpace: "snes.cpu",
  address,
  bytes,
  state: { e: 0, p, d: 0, db: 0 },
  count: 1,
  evidence: ["trace"],
});

/** Imported negative coverage spans the observed reset entry and its unobserved return byte. */
const annotation = (
  classification: IntervalAnnotation["classification"],
  start = 0,
  end = 6,
): IntervalAnnotation => ({
  id: `import:${classification}`,
  addressSpace: "rom.file",
  start,
  end,
  classification,
  architecture: "snes.65816",
  evidence: ["legacy"],
});

/** ROM-backed runtime analysis with an independently retained, older coverage annotation. */
const fixture = (
  bytes: readonly number[] = [0x18, 0x22, 0x10, 0x00, 0xc1, 0x60],
  runtime: readonly RuntimeInstructionRecord[] = [
    capture("clear-carry", 0x008000, [0x18]),
    capture("boot-call", 0x808001, [0x22, 0x10, 0x00, 0xc1]),
  ],
): { rom: RomImage; project: AnalysisProject } => {
  const content = new Uint8Array(0x8000).fill(0xea);
  content.set(bytes);
  const rom = new RomImage(content, { headerSize: 0 });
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
      ],
    },
    shards: {
      analysis: [],
      annotations: [annotation("unreached")],
      runtime,
      evidence: [
        { id: "trace", source: "runtime", sourceId: "fixture", confidence: "certain" },
        { id: "legacy", source: "import", sourceId: "dizraw", confidence: "high" },
      ],
      labels: [],
      comments: [],
      regions: [],
      imports: [],
    },
  };
  return {
    rom,
    project: {
      ...project,
      shards: {
        ...project.shards,
        analysis: analyzeSnesRuntimeCode(project.shards, rom, "lorom"),
      },
    },
  };
};

const options = { sourceProjectSha256: "a".repeat(64) };

test("edited build configuration regenerates without force and verifies the exact ROM", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-config-input-"));
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { rom, project } = fixture();
  const sourceDirectory = path.join(directory, "source");
  const first = renderSourceFixture(project, rom, sourceDirectory, options);
  const file = path.join(sourceDirectory, first.buildConfiguration);
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  config.includePaths.push("./extra-includes");
  const edited = `${JSON.stringify(config)}\n`;
  fs.writeFileSync(file, edited);
  const regenerated = renderSourceFixture(project, rom, sourceDirectory, options);
  t.deepEqual(regenerated.files, first.files);
  t.is(fs.readFileSync(file, "utf8"), edited);
  const romFile = path.join(directory, "original.sfc");
  fs.writeFileSync(romFile, rom.bytes());
  t.true(
    (await verifyRenderedFixture({ sourceDirectory, romFile, emitDebugMap: false })).comparison
      .equal,
  );
});

test("asset includes retain displaced record identities and their logical indexes", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-asset-entry-comments-"));
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { rom, project } = fixture();
  fs.writeFileSync(
    path.join(directory, "struct-map.json"),
    JSON.stringify({
      format: "uttori-asm-snes-struct-map",
      schemaVersion: 1,
      structures: [{ id: "ActorMarker", size: 2, fields: [{ name: "id", offset: 0, size: 2 }] }],
      bindings: [
        {
          name: "RoomActors",
          structure: "ActorMarker",
          address: 0x808020,
          fileOffset: 0x20,
          count: 3,
          firstIndex: 7,
          entryComments: { 7: "Elinee", 8: "Polter Chair", 9: "Reward chest" },
        },
      ],
    }),
  );
  const directive = 'includeAsset("../assets/actors.json", "raw")';
  fs.writeFileSync(
    path.join(directory, "asset-includes.json"),
    JSON.stringify({
      version: 1,
      entries: [{ start: 0x20, end: 0x24, directive }],
    }),
  );
  renderSourceFixture(project, rom, directory, options);
  const bank = fs.readFileSync(path.join(directory, "banks/bank-000.asm"), "utf8");
  t.true(
    bank.includes(`  ; RoomActors[7]: Elinee\n  ; RoomActors[8]: Polter Chair\n  ${directive}`),
  );
  // The following record remains outside the asset and keeps its own directive/comment.
  t.true(bank.includes("; Reward chest\ndataStruct RoomActors[9],"));
  t.is(bank.match(/Polter Chair/g)?.length, 1);
  t.false(bank.includes("RoomActors[9]: Reward chest"));

  const mapFile = path.join(directory, "asset-includes.json");
  const map = {
    version: 1,
    entries: [
      { start: 0x20, end: 0x24, directive, comment: "Castle hall: Elinee and Polter Chair." },
    ],
  };
  fs.writeFileSync(mapFile, JSON.stringify(map));
  renderSourceFixture(project, rom, directory, options);
  const curated = fs.readFileSync(path.join(directory, "banks/bank-000.asm"), "utf8");
  t.true(curated.includes(`  ; ${map.entries[0].comment}\n  ${directive}`));
  t.false(curated.includes("RoomActors[7]:"));
  t.true(curated.includes("; Reward chest\ndataStruct RoomActors[9],"));

  const multilineDirective =
    'includeAsset("../assets/actors.json", "raw", symbols: {\n    RoomActors: "actors"\n  })';
  map.entries[0].directive = multilineDirective;
  fs.writeFileSync(mapFile, JSON.stringify(map));
  renderSourceFixture(project, rom, directory, options);
  t.true(
    fs
      .readFileSync(path.join(directory, "banks/bank-000.asm"), "utf8")
      .includes(multilineDirective),
  );

  // Only whitespace inside the call may span lines; a second source command is rejected.
  map.entries[0].directive = `${multilineDirective}\norg $808000`;
  fs.writeFileSync(mapFile, JSON.stringify(map));
  t.throws(() => renderSourceFixture(project, rom, directory, options), {
    message: "asset-includes.json has an invalid ROM span or includeAsset directive.",
  });

  // Captions cannot inject assembly or change the neighboring record's identity.
  map.entries[0].directive = directive;
  map.entries[0].comment = "Castle hall\norg $808000";
  fs.writeFileSync(mapFile, JSON.stringify(map));
  t.throws(() => renderSourceFixture(project, rom, directory, options), {
    message: "asset-includes.json has an invalid ROM span or includeAsset directive.",
  });

  map.entries[0].comment = "Castle hall: Elinee and Polter Chair.";
  fs.writeFileSync(mapFile, JSON.stringify(map));
  const bindingLabel = {
    id: "room-actors-label",
    addressSpace: "rom.file",
    address: 0x20,
    name: "RoomActors",
    sourceName: "RoomActors",
    analysisEntryPoint: false,
    evidence: ["legacy"],
  };
  const labeledProject: AnalysisProject = {
    ...project,
    shards: { ...project.shards, labels: [bindingLabel] },
  };
  t.notThrows(() => renderSourceFixture(labeledProject, rom, directory, options));
  t.true(
    fs.readFileSync(path.join(directory, "banks/bank-000.asm"), "utf8").includes("RoomActors:"),
  );

  // The shared name is valid only at the binding's own ROM start.
  const misplacedProject: AnalysisProject = {
    ...project,
    shards: { ...project.shards, labels: [{ ...bindingLabel, address: 0x22 }] },
  };
  t.throws(() => renderSourceFixture(misplacedProject, rom, directory, options), {
    message: "Source label 'RoomActors' conflicts with another symbol.",
  });
});

test("project asset includes survive export and split native raw spans at exact bounds", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-asset-includes-"));
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { rom, project } = fixture();
  const annotated: AnalysisProject = {
    ...project,
    shards: {
      ...project.shards,
      comments: [
        {
          id: "asset-description",
          addressSpace: "rom.file",
          address: 0x20,
          text: "Named frame tiles.\nPreserve their palette association.",
          evidence: ["legacy"],
        },
      ],
      labels: [
        {
          id: "asset-label",
          addressSpace: "rom.file",
          address: 0x20,
          name: "FrameTiles",
          sourceName: "FrameTiles",
          analysisEntryPoint: false,
          evidence: ["legacy"],
        },
      ],
    },
  };
  const sourceDirectory = path.join(directory, "source");
  fs.mkdirSync(sourceDirectory);
  const directive = 'includeAsset("../assets/palette.json", "raw")';
  const map = { version: 1, entries: [{ start: 0x20, end: 0x24, directive }] };
  fs.writeFileSync(path.join(sourceDirectory, "asset-includes.json"), JSON.stringify(map));
  const customConfiguration = '{"plugins":[{"module":"custom-asset-plugin"}]}\n';
  fs.writeFileSync(path.join(sourceDirectory, "uttori-asm.config.json"), customConfiguration);

  const first = renderSourceFixture(annotated, rom, sourceDirectory, options);
  t.false(first.files.some((file) => file.path === first.buildConfiguration));
  t.like(
    first.inputs?.find((input) => input.path === first.buildConfiguration),
    {
      kind: "configuration",
      sha256: sourceExportSha256(customConfiguration),
    },
  );
  const bank = fs.readFileSync(path.join(sourceDirectory, "banks/bank-000.asm"), "utf8");
  t.true(bank.includes(directive));
  t.regex(
    bank,
    /FrameTiles:[\S\s]*?; Named frame tiles\.\n  ; Preserve their palette association\.\n  includeAsset/,
  );
  t.true(
    first.spans.some(
      (span) => span.start === 0x20 && span.end === 0x24 && span.file === "banks/bank-000.asm",
    ),
  );
  t.is(
    fs.readFileSync(path.join(sourceDirectory, "uttori-asm.config.json"), "utf8"),
    customConfiguration,
  );
  const reanalyzed = {
    ...annotated,
    shards: {
      ...annotated.shards,
      analysis: analyzeSnesRuntimeCode(annotated.shards, rom, "lorom"),
    },
  };
  const editedConfiguration = `${customConfiguration}\n`;
  fs.writeFileSync(path.join(sourceDirectory, first.buildConfiguration), editedConfiguration);
  const second = renderSourceFixture(reanalyzed, rom, sourceDirectory, options);
  t.deepEqual(second.files, first.files);
  t.is(
    fs.readFileSync(path.join(sourceDirectory, first.buildConfiguration), "utf8"),
    editedConfiguration,
  );
  t.is(fs.readFileSync(path.join(sourceDirectory, "banks/bank-000.asm"), "utf8"), bank);
});

test("combined asset includes retain interior annotations and exact native output", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-asset-interior-comments-"));
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { rom, project } = fixture();
  const annotated: AnalysisProject = {
    ...project,
    shards: {
      ...project.shards,
      comments: [
        {
          id: "first-pose",
          addressSpace: "rom.file",
          address: 0x20,
          text: "First pose uses palette $C827AC.",
          evidence: ["legacy"],
        },
        {
          id: "later-pose",
          addressSpace: "rom.file",
          address: 0x22,
          text: "Later pose tiles.\nNative palette indexes remain unchanged.",
          evidence: ["legacy"],
        },
        {
          id: "following-owner",
          addressSpace: "rom.file",
          address: 0x24,
          text: "Separate following data.",
          evidence: ["legacy"],
        },
      ],
    },
  };
  const directive = 'includeAsset("../assets/poses.bin", "raw")';
  fs.writeFileSync(
    path.join(directory, "asset-includes.json"),
    JSON.stringify({
      version: 1,
      entries: [{ start: 0x20, end: 0x24, directive }],
    }),
  );
  renderSourceFixture(annotated, rom, directory, options);
  fs.writeFileSync(path.join(directory, "assets/poses.bin"), rom.read(0x20, 4)!);
  const bank = fs.readFileSync(path.join(directory, "banks/bank-000.asm"), "utf8");
  t.true(
    bank.includes(
      `  ; At asset offset $000002:\n  ; Later pose tiles.\n  ; Native palette indexes remain unchanged.\n  ${directive}`,
    ),
  );
  t.is(bank.match(/Later pose tiles/g)?.length, 1);
  t.true(bank.indexOf("Separate following data.") > bank.indexOf(directive));
  const romFile = path.join(directory, "original.sfc");
  fs.writeFileSync(romFile, rom.bytes());
  t.true((await verifyRenderedFixture({ sourceDirectory: directory, romFile })).comparison.equal);
});

test("native source fragments keep counted members and validate their physical symbols", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-native-source-"));
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const original = fixture();
  const bytes = original.rom.bytes();
  bytes.set([1, 0xa1, 2, 0xa2, 0xa3], 0x20);
  const rom = new RomImage(bytes, { headerSize: 0 });
  const project = {
    ...original.project,
    manifest: { ...original.project.manifest, rom: rom.identity },
  };
  const native = "assets/native";
  const map = {
    version: 1,
    sourceDefinitions: [`${native}/layout.asm`],
    entries: [
      {
        start: 0x20,
        end: 0x25,
        assembly: `${native}/frames.asm`,
        comment: "Frames share one variable-length layout.",
        symbols: { First: 0, Second: 2 },
      },
    ],
  };
  const write = (file: string, text: string) => fs.writeFileSync(path.join(directory, file), text);
  const recipe = "asset-includes.json";
  write(recipe, JSON.stringify(map));
  fs.mkdirSync(path.join(directory, native), { recursive: true });
  write(
    `${native}/layout.asm`,
    "dataType Frame\n  .count: db = countof(.parts)\n  .parts: db[.count] max 2\nendDataType\n",
  );
  write(
    `${native}/frames.asm`,
    "dataStruct First: Frame, { parts = [$A1] }\ndataStruct Second: Frame, { parts = [$A2, $A3] }\n",
  );
  renderSourceFixture(project, rom, directory, options);
  t.true(
    fs
      .readFileSync(path.join(directory, "main.asm"), "utf8")
      .includes(`incsrc "${native}/layout.asm"`),
  );
  const bank = fs.readFileSync(path.join(directory, "banks/bank-000.asm"), "utf8");
  t.true(bank.includes('incsrc "../assets/native/frames.asm"'));
  t.is(bank.split("; Frames share one variable-length layout.").length, 2);
  t.regex(bank, /assert Second - NativeSourceStart000020 == \$0*2/);
  const romFile = path.join(directory, "original.sfc");
  fs.writeFileSync(romFile, bytes);
  t.true((await verifyRenderedFixture({ sourceDirectory: directory, romFile })).comparison.equal);
  write(
    recipe,
    JSON.stringify({ ...map, entries: [{ ...map.entries[0], assembly: "../frames.asm" }] }),
  );
  t.throws(() => renderSourceFixture(project, rom, directory, options), {
    message: /requires an assembly asset/,
  });
});

test("pinned inline assembly replaces full legacy owners and drops empty offset headings", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-inline-source-"));
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { rom, project } = fixture();
  const assembly = "assets/native/bytes.asm";
  const write = (file: string, value: unknown) =>
    fs.writeFileSync(path.join(directory, file), JSON.stringify(value));
  write("struct-map.json", {
    format: "uttori-asm-snes-struct-map",
    schemaVersion: 1,
    structures: [{ id: "OldLayout", size: 1, fields: [{ name: "value", offset: 0, size: 1 }] }],
    bindings: [
      { name: "FirstByte", structure: "OldLayout", fileOffset: 0x20, address: 0x808020, count: 1 },
    ],
  });
  const entry = { start: 0x20, end: 0x22, assembly, replaceBindings: true };
  const withNotes = {
    ...project,
    shards: {
      ...project.shards,
      comments: [
        {
          id: "citation-only",
          addressSpace: "rom.file",
          address: 0x21,
          text: "research/capture.json",
          evidence: ["legacy"],
        },
      ],
    },
  };
  const inlineAssembly = new Map([
    [assembly, `FirstByte:\n  db ${[...rom.read(0x20, 2)!].join(", ")}\n`],
  ]);
  const render = () =>
    renderSourceFixture(withNotes, rom, directory, { ...options, inlineAssembly });
  write("asset-includes.json", { version: 1, entries: [{ ...entry, symbols: {} }] });
  t.throws(render, { message: /must supply binding 'FirstByte'/ });
  write("asset-includes.json", { version: 1, entries: [{ ...entry, symbols: { FirstByte: 0 } }] });
  render();
  const bank = fs.readFileSync(path.join(directory, "banks/bank-000.asm"), "utf8");
  t.true(bank.includes(inlineAssembly.get(assembly)!));
  t.false(bank.includes(assembly));
  t.false(bank.includes("At asset offset"));
  t.false(fs.readFileSync(path.join(directory, "structs.asm"), "utf8").includes("OldLayout"));
  const romFile = path.join(directory, "original.sfc");
  fs.writeFileSync(romFile, rom.bytes());
  t.true((await verifyRenderedFixture({ sourceDirectory: directory, romFile })).comparison.equal);
});

test("combined asset includes still reject interior labels and observed code", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-asset-interior-conflicts-"));
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { rom, project } = fixture();
  const directive = 'includeAsset("../assets/poses.bin", "raw")';
  const mapFile = path.join(directory, "asset-includes.json");
  fs.writeFileSync(
    mapFile,
    JSON.stringify({ version: 1, entries: [{ start: 0x20, end: 0x24, directive }] }),
  );
  const labelled: AnalysisProject = {
    ...project,
    shards: {
      ...project.shards,
      labels: [
        {
          id: "interior-entry",
          addressSpace: "rom.file",
          address: 0x22,
          name: "SecondPoseTiles",
          sourceName: "SecondPoseTiles",
          evidence: ["legacy"],
        },
      ],
    },
  };
  t.throws(() => renderSourceFixture(labelled, rom, directory, options), {
    message: /conflicts with exported data or metadata/,
  });
  const anchored =
    'includeAsset("../assets/poses.bin", "raw", anchors: { pose: 2 }, symbols: { SecondPoseTiles: "pose" })';
  fs.writeFileSync(
    mapFile,
    JSON.stringify({ version: 1, entries: [{ start: 0x20, end: 0x24, directive: anchored }] }),
  );
  renderSourceFixture(labelled, rom, directory, options);
  const catalog = JSON.parse(fs.readFileSync(path.join(directory, "source-symbols.json"), "utf8"));
  const tiles = catalog.symbols.filter(
    (symbol: { name: string }) => symbol.name === "SecondPoseTiles",
  );
  t.deepEqual(tiles, [
    {
      id: "interior-entry",
      addressSpace: "rom.file",
      address: 0x22,
      name: "SecondPoseTiles",
      evidence: ["legacy"],
    },
  ]);
  fs.writeFileSync(
    mapFile,
    JSON.stringify({ version: 1, entries: [{ start: 0, end: 5, directive }] }),
  );
  t.throws(() => renderSourceFixture(project, rom, directory, options), {
    message: /conflicts with exported data or metadata/,
  });
});

/** Automatic function marker seeded by an imported entry point, not a reviewed source label. */
const inferredEntry = (address: number): AnalysisFunctionRecord => ({
  id: `static:function:${address.toString(16)}`,
  kind: "function",
  addressSpace: "snes.cpu",
  address,
  source: "entry-point",
  evidencePath: ["legacy-entry"],
  evidence: ["legacy"],
});

test("inferred function names do not split typed ROM rows", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-struct-entry-"));
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const call = [0x22, 0x21, 0x80, 0x80];
  const { rom, project } = fixture(call, [capture("call-into-data", 0x808000, call)]);
  fs.writeFileSync(
    path.join(directory, "struct-map.json"),
    JSON.stringify({
      format: "uttori-asm-snes-struct-map",
      schemaVersion: 1,
      structures: [
        {
          id: "ActorMarker",
          size: 4,
          fields: [
            { name: "id", offset: 0, size: 2 },
            { name: "flags", offset: 2, size: 2 },
          ],
        },
      ],
      bindings: [
        {
          name: "RoomActors",
          structure: "ActorMarker",
          address: 0x808020,
          fileOffset: 0x20,
          count: 2,
          firstIndex: 7,
          entryComments: { 7: "Ruins resident" },
        },
      ],
    }),
  );
  renderSourceFixture(
    {
      ...project,
      shards: {
        ...project.shards,
        analysis: [
          ...project.shards.analysis,
          ...[0x21, 0x22, 0x28].map((offset) => inferredEntry(0x808000 + offset)),
        ],
        labels: [
          {
            id: "reviewed-data-byte",
            addressSpace: "snes.cpu",
            address: 0x808025,
            name: "ReviewedDataByte",
            sourceName: "ReviewedDataByte",
            evidence: ["legacy"],
          },
        ],
      },
    },
    rom,
    directory,
    options,
  );
  const bank = fs.readFileSync(path.join(directory, "banks/bank-000.asm"), "utf8");
  t.regex(bank, /; Ruins resident\ndataStruct RoomActors\[7], {/);
  t.regex(bank, /JSL\.l \(RoomActors\[7]\.id \+ \$1\)/);
  t.notRegex(bank, /Fn_80802[12]|dataStruct RoomActors\[8],/);
  t.regex(bank, /ReviewedDataByte:/);
  t.regex(bank, /Fn_808028:/);
  const romFile = path.join(directory, "original.sfc");
  fs.writeFileSync(romFile, rom.bytes());
  t.true(
    (await verifyRenderedFixture({ sourceDirectory: directory, romFile, emitDebugMap: false }))
      .comparison.equal,
  );
});

test("emitted fallback and imported labels resolve direct transfers without changing encoded aliases", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-flow-labels-"));
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const sites: Array<[number, number[]]> = [
    [0, [0xf0, 0x0e]], // Relative branch into a separately retained block.
    [2, [0x20, 0x20, 0x80]],
    [5, [0x4c, 0x21, 0x80]],
    [8, [0x22, 0x22, 0x80, 0x00]], // Slow-bank JSL alias must stay encoded as bank 00.
    [12, [0x5c, 0x23, 0x80, 0x00]],
    [16, [0x82, 0x0d, 0x00]],
    [19, [0x6c, 0x24, 0x80]], // An indirect pointer is not the code target.
    [22, [0x62, 0x08, 0x00]], // PER pushes an address; it is not a control transfer.
    [32, [0x60]],
    [33, [0x60]],
    [34, [0x6b]],
    [35, [0x6b]],
    [36, [0x60]],
  ];
  const bytes = new Uint8Array(40).fill(0xea);
  for (const [offset, instruction] of sites) {
    bytes.set(instruction, offset);
  }
  const { rom, project } = fixture(
    [...bytes],
    sites.map(([offset, instruction]) => capture(`flow-${offset}`, 0x808000 + offset, instruction)),
  );
  const input: AnalysisProject = {
    ...project,
    shards: {
      ...project.shards,
      annotations: [],
      labels: [
        {
          id: "imported",
          addressSpace: "snes.cpu",
          address: 0x008021,
          name: "ImportedEntry",
          evidence: ["legacy"],
        },
      ],
      analysis: [
        ...project.shards.analysis,
        ...[16, 32, 34, 35, 36].map((n) => inferredEntry(0x808000 + n)),
      ],
    },
  };
  const sourceDirectory = path.join(directory, "source");
  const exported = renderSourceFixture(input, rom, sourceDirectory, options);
  const source = fs.readFileSync(path.join(sourceDirectory, "banks/bank-000.asm"), "utf8");
  t.regex(source, /BEQ Fn_808010/);
  t.regex(source, /BRL Fn_808020/);
  t.regex(source, /JSR\.w \(Fn_808020 & \$FFFF\)/);
  t.regex(source, /JMP\.w \(L_ImportedEntry & \$F{4}\)/);
  t.regex(source, /JSL\.l \(\(Fn_808022 & \$FFFF\) \| \$000000\)/);
  t.regex(source, /JML\.l \(\(Fn_808023 & \$FFFF\) \| \$000000\)/);
  t.notRegex(source, /JMP[^\n]*Fn_808024|PER[^\n]*Fn_808020/);
  const romFile = path.join(directory, "rom.sfc");
  fs.writeFileSync(romFile, rom.bytes());
  t.true(
    (await verifyRenderedFixture({ sourceDirectory, romFile, emitDebugMap: false })).comparison
      .equal,
  );
  const analysisDirectory = path.join(directory, "analysis");
  publishAnalysisProject(analysisDirectory, input);
  const store = openAnalysisProjectStore(analysisDirectory);
  try {
    store.prepareAnnotationQueries();
    const streamed = store.transaction(
      () =>
        renderSourceFixture(store.sourceExportView(), rom, sourceDirectory, {
          ...options,
          instructionGroups: store.instructionExportGroups(),
        }),
      false,
    );
    t.deepEqual(streamed, exported);
  } finally {
    store.close();
  }
});

test("a branch to a suppressed operand-interior marker stays numeric", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-suppressed-target-"));
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { rom, project } = fixture(
    [0xd0, 0x01, 0xa9, 0x18, 0x60],
    [
      capture("branch", 0x808000, [0xd0, 0x01], 0x20),
      capture("load", 0x808002, [0xa9, 0x18], 0x20),
    ],
  );
  const input = {
    ...project,
    shards: { ...project.shards, analysis: [...project.shards.analysis, inferredEntry(0x808003)] },
  };
  renderSourceFixture(input, rom, directory, options);
  const source = fs.readFileSync(path.join(directory, "banks/bank-000.asm"), "utf8");
  t.regex(source, /BNE \$808003/);
  t.notRegex(source, /Fn_808003/);
});

test("captured instruction extents supersede inferred operand entry markers in memory and SQL", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-legacy-entry-"));
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { rom, project } = fixture(
    [0x20, 0xc0, 0x1b],
    [capture("observed-jsr", 0x808000, [0x20, 0xc0, 0x1b])],
  );
  const input: AnalysisProject = {
    ...project,
    shards: {
      ...project.shards,
      annotations: [
        ...project.shards.annotations,
        { ...annotation("operand", 1, 2), points: ["in"] },
      ],
      analysis: [
        ...project.shards.analysis,
        inferredEntry(0x808000),
        inferredEntry(0x808001),
        inferredEntry(0x808003),
      ],
    },
  };
  const original = structuredClone(input);
  const sourceDirectory = path.join(directory, "source");
  const exported = renderSourceFixture(input, rom, sourceDirectory, options);
  t.deepEqual(
    exported.spans.filter((span) => span.role === "code").map(({ start, end }) => [start, end]),
    [[0, 3]],
  );
  const source = fs.readFileSync(path.join(sourceDirectory, "banks/bank-000.asm"), "utf8");
  t.regex(source, /JSR\.w \$1BC0/);
  t.notRegex(source, /Fn_808001:/);
  t.regex(source, /Fn_808000:/);
  t.regex(source, /Fn_808003:/);
  t.deepEqual(input, original, "the legacy entry and function provenance remain saved");
  const romFile = path.join(directory, "rom.sfc");
  fs.writeFileSync(romFile, rom.bytes());
  t.true(
    (await verifyRenderedFixture({ sourceDirectory, romFile, emitDebugMap: false })).comparison
      .equal,
  );
  const analysisDirectory = path.join(directory, "analysis");
  publishAnalysisProject(analysisDirectory, input);
  const store = openAnalysisProjectStore(analysisDirectory);
  try {
    store.prepareAnnotationQueries();
    const streamed = store.transaction(
      () =>
        renderSourceFixture(store.sourceExportView(), rom, sourceDirectory, {
          ...options,
          instructionGroups: store.instructionExportGroups(),
        }),
      false,
    );
    t.deepEqual(streamed, exported, "SQL streaming applies the same runtime precedence");
  } finally {
    store.close();
  }
});

test("inferred entry precedence requires a surviving runtime proof and retains explicit annotations", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-entry-proof-"));
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { rom, project } = fixture(
    [0xa9, 0x18, 0x60],
    [capture("observed-load", 0x808000, [0xa9, 0x18], 0x20)],
  );
  const marker = inferredEntry(0x808001);
  const base = {
    ...project.shards,
    annotations: [],
    analysis: [...project.shards.analysis, marker],
  };
  const explicitLabel = {
    id: "reviewed-operand",
    addressSpace: "snes.cpu",
    address: 0x808001,
    name: "OperandByte",
    sourceName: "OperandByte",
    evidence: ["legacy"],
  };
  const overlap = fixture(
    [0xa9, 0x18, 0x60],
    [
      capture("observed-load", 0x808000, [0xa9, 0x18], 0x20),
      capture("overlapping-entry", 0x008001, [0x18]),
    ],
  );
  for (const [name, shards] of Object.entries({
    static: {
      ...base,
      analysis: base.analysis.map((record) =>
        record.kind === "cfg-node" ? { ...record, id: "static:cfg:808000" } : record,
      ),
    },
    missingProvenance: {
      ...base,
      evidence: base.evidence.map((record) => ({ ...record, source: "import" as const })),
    },
    explicitLabel: { ...base, labels: [explicitLabel] },
    explicitComment: {
      ...base,
      comments: [
        {
          id: "operand-note",
          addressSpace: "snes.cpu",
          address: 0x808001,
          text: "Reviewed operand note",
          evidence: ["legacy"],
        },
      ],
    },
    overlap: { ...base, analysis: [...overlap.project.shards.analysis, marker] },
  })) {
    const output = path.join(directory, name);
    const exported = renderSourceFixture({ ...project, shards }, rom, output, options);
    t.false(
      exported.spans.some((span) => span.role === "code"),
      name,
    );
    const source = fs.readFileSync(path.join(output, "banks/bank-000.asm"), "utf8");
    if (name === "explicitLabel") {
      t.regex(source, /OperandByte:/);
    } else {
      t.regex(source, /Fn_808001:/, name);
    }
  }
});

test("certain manual instruction extents survive stale unreached and speculative boundaries", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-reviewed-boundary-"));
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { rom, project } = fixture(
    [0xa9, 0x18, 0x60],
    [capture("load", 0x808000, [0xa9, 0x18], 0x20)],
  );
  const original = project.shards.analysis.find((record) => record.kind === "cfg-node")!;
  const node = { ...original, id: "static:cfg:808000" };
  const manual = {
    id: "manual:boundary",
    source: "manual" as const,
    sourceId: "review",
    confidence: "certain" as const,
  };
  const speculative = fixture([0xa9, 0x18, 0x60], [capture("operand", 0x808001, [0x18])]);
  const wrongNode = {
    ...speculative.project.shards.analysis.find((record) => record.kind === "cfg-node")!,
    id: "static:cfg:808001",
    evidence: [manual.id],
  };
  const input: AnalysisProject = {
    ...project,
    shards: {
      ...project.shards,
      evidence: [...project.shards.evidence, manual],
      annotations: [
        annotation("unreached", 0, 3),
        { ...annotation("opcode", 0, 1), evidence: [manual.id] },
        { ...annotation("operand", 1, 2), evidence: [manual.id] },
        {
          ...annotation("opcode", 1, 2),
          id: "static:65816:opcode:1",
          evidence: [manual.id],
        },
      ],
      analysis: [
        node,
        wrongNode,
        inferredEntry(0x808001),
        {
          id: "static:boundary",
          kind: "conflict",
          addressSpace: "snes.cpu",
          address: 0x808001,
          conflictKind: "instruction-boundary",
          message: "Speculative operand entry",
          evidence: [],
          nodes: [node.id, wrongNode.id],
        },
      ],
    },
  };
  const output = path.join(directory, "reviewed");
  const exported = renderSourceFixture(input, rom, output, options);
  t.true(exported.spans.some((span) => span.start === 0 && span.end === 2 && span.role === "code"));
  const source = fs.readFileSync(path.join(output, "banks/bank-000.asm"), "utf8");
  t.regex(source, /LDA\.b #\$18/);
  t.notRegex(source, /Fn_808001:/);
  const romFile = path.join(directory, "original.sfc");
  fs.writeFileSync(romFile, rom.bytes());
  t.true(
    (await verifyRenderedFixture({ sourceDirectory: output, romFile, emitDebugMap: false }))
      .comparison.equal,
  );

  const overlap = fixture(
    [0xa9, 0x18, 0x60],
    [capture("load", 0x808000, [0xa9, 0x18], 0x20), capture("operand-entry", 0x808001, [0x18])],
  );
  const variants: Record<string, AnalysisProject["shards"]> = {
    imported: {
      ...input.shards,
      evidence: input.shards.evidence.map((record) =>
        record.id === manual.id ? { ...record, source: "import" } : record,
      ),
    },
    tentative: {
      ...input.shards,
      evidence: input.shards.evidence.map((record) =>
        record.id === manual.id ? { ...record, confidence: "high" } : record,
      ),
    },
    stateConflict: {
      ...input.shards,
      analysis: input.shards.analysis.map((record) =>
        record.kind === "conflict" ? { ...record, conflictKind: "state-ambiguity" } : record,
      ),
    },
    capturedConflict: {
      ...input.shards,
      analysis: [...input.shards.analysis, ...overlap.project.shards.analysis],
    },
    explicitLabel: {
      ...input.shards,
      labels: [
        {
          id: "operand",
          name: "OperandByte",
          addressSpace: "snes.cpu",
          address: 0x808001,
          evidence: [],
        },
      ],
    },
  };
  for (const [name, shards] of Object.entries(variants)) {
    const result = renderSourceFixture(
      { ...project, shards },
      rom,
      path.join(directory, name),
      options,
    );
    t.false(
      result.spans.some((span) => span.start === 0 && span.role === "code"),
      name,
    );
  }
});

test("certain manual instruction extent recovers a curated use without a CFG node", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-reviewed-use-"));
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { rom, project } = fixture([0xa9, 0x18, 0x60], []);
  fs.writeFileSync(
    path.join(directory, "struct-map.json"),
    JSON.stringify({
      format: "uttori-asm-snes-struct-map",
      schemaVersion: 1,
      structures: [],
      bindings: [],
      constants: [{ name: "BYTE_LIMIT", value: 0x18, description: "Reviewed byte threshold." }],
      instructionUses: [
        {
          address: 0x808000,
          expectedBytes: [0xa9, 0x18],
          operand: "BYTE_LIMIT",
          reason: "Verified original immediate and processor width.",
        },
      ],
    }),
  );
  const manual = {
    id: "manual:reviewed-use",
    source: "manual" as const,
    sourceId: "review",
    confidence: "certain" as const,
  };
  const prior = fixture([0xa9, 0x18, 0x60], [capture("prior", 0x808000, [0xa9, 0x18], 0x20)]);
  const node = {
    ...prior.project.shards.analysis.find((record) => record.kind === "cfg-node")!,
    id: "static:cfg:808000",
    evidence: ["legacy"],
  };
  const input: AnalysisProject = {
    ...project,
    shards: {
      ...project.shards,
      evidence: [...project.shards.evidence, manual],
      analysis: [
        node,
        {
          id: "static:state-conflict",
          kind: "conflict",
          addressSpace: "snes.cpu",
          address: 0x808000,
          conflictKind: "state-ambiguity",
          message: "Speculative decoder state was withdrawn.",
          evidence: ["legacy"],
          nodes: [node.id],
        },
      ],
      annotations: [
        ...project.shards.annotations,
        {
          ...annotation("opcode", 0, 1),
          id: "manual:opcode",
          state: { e: false, m: true, x: false },
          evidence: [manual.id],
        },
        { ...annotation("operand", 1, 2), id: "manual:operand", evidence: [manual.id] },
      ],
    },
  };
  t.throws(() => renderSourceFixture(project, rom, directory, options), {
    message: /Struct instruction use at \$808000 requires an accepted instruction/,
  });
  const output = renderSourceFixture(input, rom, directory, options);
  t.true(output.spans.some((span) => span.start === 0 && span.end === 2 && span.role === "code"));
  t.regex(
    fs.readFileSync(path.join(directory, "banks/bank-000.asm"), "utf8"),
    /LDA\.b #BYTE_LIMIT/,
  );
  const romFile = path.join(directory, "original.sfc");
  fs.writeFileSync(romFile, rom.bytes());
  t.true((await verifyRenderedFixture({ sourceDirectory: directory, romFile })).comparison.equal);
});

test("captured struct-use width excludes only contradictory static widths", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-captured-use-width-"));
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { rom, project } = fixture(
    [0xa0, 0x40, 0x8f, 0x00, 0x90, 0x7e],
    [capture("observed-ldy", 0x808000, [0xa0, 0x40], 0x10)],
  );
  fs.writeFileSync(
    path.join(directory, "struct-map.json"),
    JSON.stringify({
      format: "uttori-asm-snes-struct-map",
      schemaVersion: 1,
      structures: [],
      bindings: [],
      constants: [{ name: "PIXELS_PER_TILE", value: 0x40, description: "Captured tile width." }],
      instructionUses: [
        {
          address: 0x808000,
          expectedBytes: [0xa0, 0x40],
          operand: "PIXELS_PER_TILE",
          reason: "The captured X8 instruction reads one immediate byte.",
        },
      ],
    }),
  );
  const runtime = project.shards.analysis.find((record) => record.kind === "cfg-node")!;
  const wider = {
    ...runtime,
    id: "static:cfg:808000:x16",
    bytes: [0xa0, 0x40, 0x8f],
    size: 3,
    incomingState: { ...runtime.incomingState, x: { kind: "known" as const, value: 0 } },
  };
  const input: AnalysisProject = {
    ...project,
    shards: {
      ...project.shards,
      annotations: [],
      analysis: [runtime, wider],
    },
  };
  const output = renderSourceFixture(input, rom, directory, options);
  t.true(output.spans.some((span) => span.start === 0 && span.end === 2 && span.role === "code"));
  t.regex(
    fs.readFileSync(path.join(directory, "banks/bank-000.asm"), "utf8"),
    /LDY\.b #PIXELS_PER_TILE/,
  );
  const romFile = path.join(directory, "original.sfc");
  fs.writeFileSync(romFile, rom.bytes());
  t.true((await verifyRenderedFixture({ sourceDirectory: directory, romFile })).comparison.equal);

  const capturedConflict: AnalysisProject = {
    ...input,
    shards: {
      ...input.shards,
      analysis: [runtime, { ...wider, id: "runtime:code:second", evidence: ["trace"] }],
    },
  };
  t.throws(() => renderSourceFixture(capturedConflict, rom, directory, options), {
    message: /Struct instruction use at \$808000 requires an accepted instruction/,
  });
});

test("captured ROM instructions supersede unreached in memory and SQL without promoting static guesses", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-unreached-"));
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { rom, project } = fixture();
  // Simulate static propagation carrying the same trace provenance. Only the executed prefix
  // may override unreached. The statically decoded RTS at offset 5 must stay raw.
  const staticAnalysis = analyzeSnesRuntimeCode(project.shards, rom, "lorom", [
    capture("static-return", 0x808005, [0x60]),
  ])
    .filter((record) => record.kind === "cfg-node")
    .map((record) =>
      Object.assign({}, record, {
        id: "static:cfg:808005",
        entryPoint: "entry:static",
        evidencePath: ["static:cfg:808005"],
      }),
    );
  const input = {
    ...project,
    shards: { ...project.shards, analysis: [...project.shards.analysis, ...staticAnalysis] },
  };
  const original = structuredClone(input);
  const sourceDirectory = path.join(directory, "source");
  const exported = renderSourceFixture(input, rom, sourceDirectory, options);
  t.deepEqual(
    exported.spans.filter((span) => span.role === "code").map(({ start, end }) => [start, end]),
    [
      [0, 1],
      [1, 5],
    ],
  );
  t.is(exported.spans.find((span) => span.start === 5)?.role, "raw");
  const source = fs.readFileSync(path.join(sourceDirectory, "banks/bank-000.asm"), "utf8");
  t.regex(source, /\bCLC\b/);
  t.regex(source, /JSL\.l \$C10010/);
  t.deepEqual(input, original, "export preserves imported classifications and capture provenance");

  const romFile = path.join(directory, "rom.sfc");
  fs.writeFileSync(romFile, rom.bytes());
  t.true(
    (await verifyRenderedFixture({ sourceDirectory, romFile, emitDebugMap: false })).comparison
      .equal,
  );

  const analysisDirectory = path.join(directory, "analysis");
  publishAnalysisProject(analysisDirectory, input);
  const store = openAnalysisProjectStore(analysisDirectory);
  try {
    store.prepareAnnotationQueries();
    const streamed = store.transaction(
      () =>
        renderSourceFixture(store.sourceExportView(), rom, sourceDirectory, {
          ...options,
          instructionGroups: store.instructionExportGroups(),
        }),
      false,
    );
    t.deepEqual(
      streamed,
      exported,
      "SQL projection retains the runtime proof without loading trace history",
    );
  } finally {
    store.close();
  }
});

test("stale unreached interval boundaries cannot split an accepted instruction", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-unreached-boundaries-"));
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { rom, project } = fixture();
  const input = {
    ...project,
    shards: {
      ...project.shards,
      annotations: [
        annotation("unreached", 0, 2),
        { ...annotation("unreached", 2, 6), id: "import:unreached-operands" },
      ],
    },
  };
  const exported = renderSourceFixture(input, rom, directory, options);
  t.deepEqual(
    exported.spans.filter((span) => span.role === "code").map(({ start, end }) => [start, end]),
    [
      [0, 1],
      [1, 5],
    ],
  );
  t.is(exported.spans.find((span) => span.start === 5)?.role, "raw");
});

test("observed code cannot override positive data classifications even inside an operand", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-data-veto-"));
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { rom, project } = fixture();
  const classifications: IntervalAnnotation["classification"][] = [
    "data8",
    "data16",
    "data24",
    "data32",
    "pointer16",
    "pointer24",
    "pointer32",
    "graphics",
    "music",
    "empty",
    "text",
  ];
  for (const classification of classifications) {
    const input = {
      ...project,
      shards: {
        ...project.shards,
        annotations: [...project.shards.annotations, annotation(classification, 2, 3)],
      },
    };
    const result = renderSourceFixture(input, rom, path.join(directory, classification), options);
    t.deepEqual(
      result.spans.filter((span) => span.role === "code").map(({ start, end }) => [start, end]),
      [[0, 1]],
      classification,
    );
  }
});

test("unreached override still requires runtime provenance and ROM-matched captured bytes", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-unreached-proof-"));
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { rom, project } = fixture([0xea], [capture("mismatch", 0x808000, [0x18])]);
  const mismatch = renderSourceFixture(project, rom, path.join(directory, "mismatch"), options);
  t.false(mismatch.spans.some((span) => span.role === "code"));
  const matched = fixture();
  const noProof = {
    ...matched.project,
    shards: {
      ...matched.project.shards,
      evidence: matched.project.shards.evidence.map((record) => ({
        ...record,
        source: "import" as const,
      })),
    },
  };
  const unproven = renderSourceFixture(
    noProof,
    matched.rom,
    path.join(directory, "no-proof"),
    options,
  );
  t.false(unproven.spans.some((span) => span.role === "code"));
});

test("unreached override cannot bypass incompatible captured widths or overlapping instructions", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-unreached-conflict-"));
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const conflicting = fixture(
    [0xa9, 0x18, 0x60],
    [
      capture("short", 0x808000, [0xa9, 0x18], 0x20),
      capture("long", 0x808000, [0xa9, 0x18, 0x60], 0),
    ],
  );
  const conflictResult = renderSourceFixture(
    conflicting.project,
    conflicting.rom,
    path.join(directory, "widths"),
    options,
  );
  t.false(conflictResult.spans.some((span) => span.role === "code"));
  const overlap = fixture(
    [0xa9, 0x18],
    [capture("load", 0x808000, [0xa9, 0x18], 0x20), capture("overlap", 0x008001, [0x18])],
  );
  const overlapResult = renderSourceFixture(
    overlap.project,
    overlap.rom,
    path.join(directory, "overlap"),
    options,
  );
  t.false(overlapResult.spans.some((span) => span.role === "code"));
});

test("asset admission requirements stop source rendering before a raw typed palette can escape", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-required-palette-"));
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { rom, project } = fixture();
  fs.writeFileSync(
    path.join(directory, "struct-map.json"),
    JSON.stringify({
      format: "uttori-asm-snes-struct-map",
      schemaVersion: 1,
      structures: [
        { id: "PaletteWord", size: 2, fields: [{ name: "color", offset: 0, size: 2, type: "dw" }] },
      ],
      bindings: [
        {
          name: "NewBossPalette",
          structure: "PaletteWord",
          address: 0x808020,
          fileOffset: 0x20,
          count: 2,
        },
      ],
    }),
  );
  const map = {
    version: 1,
    entries: [],
    requirements: [{ structure: "PaletteWord", format: "palette.codec" }],
  };
  fs.writeFileSync(path.join(directory, "asset-includes.json"), JSON.stringify(map));
  t.throws(() => renderSourceFixture(project, rom, directory, options), {
    message: /Missing required palette.codec includeAsset for NewBossPalette/,
  });
});
