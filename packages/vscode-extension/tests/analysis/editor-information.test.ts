import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";

import type { WorkspaceConfiguration } from "vscode";

import { canonicalJson } from "#core/canonical-json";
import { createDebugMap, validateDebugMap } from "#core/debug-map";

function isLineInformation(value: object): value is LineInformation {
  return (
    "identity" in value &&
    typeof value.identity === "string" &&
    "label" in value &&
    typeof value.label === "string" &&
    "ranges" in value &&
    Array.isArray(value.ranges) &&
    "locations" in value &&
    Array.isArray(value.locations) &&
    "instructions" in value &&
    Array.isArray(value.instructions)
  );
}

function isWorkspaceConfiguration(value: object): value is WorkspaceConfiguration {
  return (
    "get" in value &&
    typeof value.get === "function" &&
    "inspect" in value &&
    typeof value.inspect === "function"
  );
}

import { test } from "../../../../tests/ava-helper.js";
import { Assembler } from "../../../../tests/test-assembler.js";
import {
  INFORMATION_PRESETS,
  readEditorInformationConfiguration,
} from "../../src/editor-info/configuration.js";
import {
  compileTemplate,
  informationField,
  renderInformation,
  renderTemplate,
  templateRequirements,
  type LineInformation,
} from "../../src/editor-info/format.js";
import {
  EditorInformationProvider,
  type EditorInformationHost,
} from "../../src/editor-info/provider.js";
import { EditorInformationWorker } from "../../src/editor-info/worker-client.js";

const fixture = (
  t: { teardown(callback: () => void): void },
  source = "lorom\norg $808000\nRAM_EASTER_EGG_COUNTER = $7E002B\nLDA.w RAM_EASTER_EGG_COUNTER & $FFFF,x\nRTS\n",
) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-information-"));
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "main.asm");
  fs.writeFileSync(file, source);
  const assembler = new Assembler();
  assembler.assembleSource(source, file);
  const output = assembler.getBinaryOutput();
  const map = createDebugMap({
    target: "snes.sfc",
    output,
    mapping: assembler.addressToLineMapping,
    sourceRoot: directory,
  });
  const plain = new Assembler(undefined, { collectSourceMetadata: false });
  plain.assembleSource(source, file);
  const plainOutput = plain.getBinaryOutput();
  assembler.dispose();
  plain.dispose();
  const outputFile = path.join(directory, "main.sfc");
  const mapFile = outputFile + ".debug.json";
  fs.writeFileSync(outputFile, output);
  fs.writeFileSync(mapFile, JSON.stringify(map));
  return { directory, file, output, map, mapFile, plainOutput };
};

test("bundled worker displays label addresses and reference counts independently of byte ownership", async (t) => {
  const { directory, file, mapFile, output, plainOutput } = fixture(
    t,
    "lorom\norg $808000\nStart:\nAlias:\nbra Start\nTail: nop\ndl Tail,Start\nEnd:\n",
  );
  t.deepEqual(output, plainOutput);
  const worker = new EditorInformationWorker(
    path.resolve("packages/vscode-extension/out/editor-information-worker.cjs"),
    {
      discoverMaps: async () => [{ file: mapFile, sourceRoots: [directory] }],
      projects: async () => [],
      request: async () => {
        throw new Error("Label references need no analysis project.");
      },
    },
  );
  t.teardown(() => worker.dispose());
  for (const preset of Object.values(INFORMATION_PRESETS)) {
    const parts = preset.parts.map(compileTemplate);
    const requirements = templateRequirements(parts);
    const rows = await worker.lines(file, [{ start: 3, end: 6 }], requirements, new Set());
    const render = (line: number) => renderInformation(rows.get(line)!, parts, " · ", 120);
    t.is(render(3), "$0000 / $808000 · refs 2");
    t.is(render(4), "$0000 / $808000 · refs 0");
    t.deepEqual(rows.get(3)![0].ranges, []);
    t.is(rows.get(4)![0].bytes, undefined);
    t.is(informationField("label_reference_count", rows.get(5)![0]), undefined);
    t.is(
      render(6),
      requirements.bytes ? "$0002 / $808002 · refs 1 · EA" : "$0002 / $808002 · refs 1",
    );
    t.false(rows.has(8));
    const last = await worker.lines(file, [{ start: 8, end: 8 }], requirements, new Set());
    t.is(renderInformation(last.get(8)!, parts, " · ", 120), "$0009 / $808009 · refs 0");
  }
});

test("relocated SPC700 lines show the file offset, cartridge address and runtime address once", async (t) => {
  const { directory, file, mapFile, output, plainOutput } = fixture(
    t,
    [
      "hirom",
      "org $C3074A",
      "arch spc700",
      "base $0200",
      "Init:",
      "CLRP",
      "Next: DI",
      "dw Init",
      "End:",
      "base off",
      "arch 65816",
      "Table: db $42",
    ].join("\n"),
  );
  t.deepEqual(output, plainOutput);
  const worker = new EditorInformationWorker(
    path.resolve("packages/vscode-extension/out/editor-information-worker.cjs"),
    {
      discoverMaps: async () => [{ file: mapFile, sourceRoots: [directory] }],
      projects: async () => [],
      request: async () => {
        throw new Error("Relocations come from the build map.");
      },
    },
  );
  t.teardown(() => worker.dispose());
  const parts = INFORMATION_PRESETS.compact.parts.map(compileTemplate);
  const rows = await worker.lines(
    file,
    [{ start: 5, end: 12 }],
    templateRequirements(parts),
    new Set(),
  );
  const render = (line: number) => renderInformation(rows.get(line)!, parts, " · ", 120);
  t.is(render(5), "$3074A / $C3074A → $0200 · refs 1");
  t.is(render(6), "$3074A / $C3074A → $0200");
  t.is(render(7), "$3074B / $C3074B → $0201 · refs 0");
  t.is(render(8), "$3074C / $C3074C → $0202");
  t.is(render(9), "$3074E / $C3074E → $0204 · refs 0");
  t.is(render(12), "$3074E / $C3074E · refs 0");
  const label = rows.get(5)![0];
  t.is(informationField("output_offset_cpu", label), "$0200");
  t.is(informationField("output_offset_file", label), "$3074A");
  t.is(
    renderTemplate(compileTemplate(INFORMATION_PRESETS.compact.rows[0]), label),
    "Output Offsets: $3074A / $C3074A → $0200",
  );
  // A map made before the relocation field existed can only prove the original two coordinates.
  const legacy = { ...label.labels![0] };
  delete legacy.relocation;
  t.is(informationField("output_offsets", { ...label, labels: [legacy] }), "$3074A / $0200");

  const instruction = rows.get(6)![0];
  const observed = {
    ...instruction,
    locations: instruction.locations.map((location) =>
      Object.assign({}, location, { executionCount: location.file ? 0 : 19 }),
    ),
  };
  t.is(informationField("output_offsets", observed), "$3074A / $C3074A → $0200");
  t.is(informationField("execution_counts", observed), "0 / 19");
});

test("real source information worker returns only requested lines and invalidates changed inputs", async (t) => {
  const { directory, file, mapFile } = fixture(t);
  // Exercise the file budget using valid trailing whitespace without growing the fixture's indexes.
  const padding = Buffer.alloc(1024 * 1024, " ");
  const mapHandle = fs.openSync(mapFile, "a");
  try {
    for (let i = 0; i < 64; i++) {
      fs.writeSync(mapHandle, padding);
    }
  } finally {
    fs.closeSync(mapHandle);
  }
  let discoveredMaps = [{ file: mapFile, sourceRoots: [directory] }];
  const worker = new EditorInformationWorker(
    path.resolve("packages/vscode-extension/out/editor-information-worker.cjs"),
    {
      discoverMaps: async () => discoveredMaps,
      projects: async () => [],
      request: async () => {
        throw new Error("This source-only build needs no evidence queries.");
      },
    },
  );
  t.teardown(() => worker.dispose());
  const requirements = templateRequirements(
    INFORMATION_PRESETS.authoring.parts.map(compileTemplate),
  );
  const rows = await worker.lines(file, [{ start: 4, end: 4 }], requirements, new Set());
  t.is(rows.size, 1);
  t.is(informationField("output_bytes", rows.get(4)![0]), "BD 2B 00");
  t.true(worker.tracks(file));
  t.is((await worker.lines(file, [{ start: 4, end: 4 }], requirements, new Set([file]))).size, 0);
  fs.appendFileSync(file, "; changed outside the editor\n");
  worker.invalidate();
  t.is((await worker.lines(file, [{ start: 4, end: 4 }], requirements, new Set())).size, 0);
  t.true(
    (await worker.diagnostics(file, new Set())).some((reason) => reason.includes("Source differs")),
  );
  // An oversized file must be rejected before reading or parsing its contents.
  fs.truncateSync(mapFile, 256 * 1024 * 1024 + 1);
  worker.invalidate();
  t.true((await worker.diagnostics(file, new Set())).some((reason) => reason.includes("256 MiB")));
  const replacement = fixture(t);
  discoveredMaps = [{ file: replacement.mapFile, sourceRoots: [replacement.directory] }];
  worker.invalidate();
  t.is(
    (await worker.lines(replacement.file, [{ start: 4, end: 4 }], requirements, new Set())).size,
    1,
  );
  t.true(worker.tracks(replacement.file));
  t.false(worker.tracks(file), "Historical map dependencies leave the watched path set");
  worker.dispose();
  await t.throwsAsync(worker.lines(file, [{ start: 4, end: 4 }], requirements, new Set()), {
    message: /disposed/,
  });
});

test("build snapshots supply bytes and the actual masked encoder value without a disassembly project", async (t) => {
  const { directory, file, mapFile, map, output, plainOutput } = fixture(t);
  t.deepEqual(output, plainOutput, "collecting metadata cannot change output bytes");
  t.deepEqual(validateDebugMap(map, output), []);
  const compressed = mapFile + ".gz";
  fs.writeFileSync(compressed, gzipSync(fs.readFileSync(mapFile)));
  let discovered = 0;
  let requests = 0;
  const provider = new EditorInformationProvider({
    discoverMaps: async () => {
      discovered++;
      return [{ file: compressed, sourceRoots: [directory] }];
    },
    projects: async () => [],
    request: async () => {
      requests++;
      throw new Error("No database required");
    },
  });
  const requirements = templateRequirements(
    INFORMATION_PRESETS.authoring.parts.map(compileTemplate),
  );
  const first = await provider.lines(file, [{ start: 4, end: 5 }], requirements, new Set());
  t.is(first.size, 2);
  const info = first.get(4)![0];
  t.is(informationField("operand_value", info), "$002B");
  t.is(informationField("output_bytes", info), "BD 2B 00");
  t.is(informationField("output_size", info), "3");
  t.is(informationField("execution_observations", info), undefined);
  t.is(informationField("operand_value", first.get(5)![0]), undefined);
  await provider.lines(file, [{ start: 5, end: 5 }], requirements, new Set());
  t.is(discovered, 1);
  t.is(requests, 0);
  const replaced = Uint8Array.from(output);
  replaced[0] ^= 0xff;
  fs.writeFileSync(mapFile.replace(/\.debug\.json$/, ""), replaced);
  t.is(
    (await provider.lines(file, [{ start: 4, end: 4 }], requirements, new Set())).size,
    0,
    "bytes are read on demand and never from a replaced output",
  );
  t.true(
    (await provider.diagnostics(file, new Set())).some((reason) => /Output differs/.test(reason)),
  );
  t.is(discovered, 2);
  fs.writeFileSync(mapFile.replace(/\.debug\.json$/, ""), output);
  provider.invalidate();
  t.is(
    informationField(
      "output_bytes",
      (await provider.lines(file, [{ start: 4, end: 4 }], requirements, new Set())).get(4)![0],
    ),
    "BD 2B 00",
  );
  t.is((await provider.lines(file, [{ start: 4, end: 4 }], requirements, new Set([file]))).size, 0);
  fs.appendFileSync(file, "; edit\n");
  provider.invalidate();
  t.is((await provider.lines(file, [{ start: 4, end: 4 }], requirements, new Set())).size, 0);
});

test("count queries are selected lazily, reused across display changes, and qualified zero counts survive", async (t) => {
  const { directory, file, mapFile, map } = fixture(t);
  const calls: string[] = [];
  const host: EditorInformationHost = {
    discoverMaps: async () => [{ file: mapFile, sourceRoots: [directory] }],
    projects: async () => [
      {
        directory,
        manifest: {
          target: map.target,
          rom: { contentSha256: map.output.sha256, contentSize: map.output.size },
          addressSpaces: [{ id: "rom.file", kind: "file" }],
        },
      },
    ],
    request: async (_directory, operation, { ranges }) => {
      calls.push(operation);
      return ranges.map((range, rangeIndex) => ({
        rangeIndex,
        limited: false,
        locations: [
          {
            addressSpace: "rom.file",
            address: range.outputStart,
            executionCount: 0,
            outputOffsets: [range.outputStart],
          },
          {
            addressSpace: range.addressSpace,
            address: range.start,
            executionCount: 19,
            outputOffsets: [range.outputStart],
          },
        ],
      }));
    },
  };
  const provider = new EditorInformationProvider(host);
  await provider.lines(
    file,
    [{ start: 5, end: 5 }],
    { counts: false, bytes: false, state: false },
    new Set(),
  );
  t.deepEqual(calls, []);
  const infos = await provider.lines(
    file,
    [{ start: 5, end: 5 }],
    { counts: true, bytes: false, state: false },
    new Set(),
  );
  t.is(informationField("execution_counts", infos.get(5)![0]), "0 / 19");
  await provider.lines(
    file,
    [{ start: 5, end: 5 }],
    { counts: true, bytes: true, state: false },
    new Set(),
  );
  t.deepEqual(calls, ["annotationSummary"]);
});

test("template grammar hides unavailable fragments, escapes literals, bounds complete output and rejects color syntax", (t) => {
  const info: LineInformation = {
    identity: "build",
    label: "build",
    ranges: [],
    instructions: [],
    locations: [],
  };
  t.is(renderTemplate(compileTemplate("operand=${operand_value}"), info), undefined);
  t.is(renderTemplate(compileTemplate("$${output_bytes}"), info), "${output_bytes}");
  t.throws(() => compileTemplate("${output_bytes:#ff00ff}"), { message: /Unknown/ });
  t.throws(() => compileTemplate("${missing}"), { message: /Unknown/ });
  t.throws(() => compileTemplate("${operand_value"), { message: /Unclosed/ });
  t.is(renderInformation([info], [compileTemplate("a".repeat(100))], " / ", 24).length, 24);
  const alternatives = {
    ...info,
    instructions: [
      { operands: [{ expression: "x", value: 0 }] },
      { operands: [{ expression: "x", value: 0 }] },
    ],
  };
  if (!isLineInformation(alternatives)) {
    throw new Error("expected line information");
  }
  t.is(informationField("operand_value", alternatives), undefined);
});

test("preset defaults preserve explicit empty arrays and legacy off; malformed settings report once to the host", (t) => {
  const values: Record<string, unknown> = {
    "editorInfo.preset": "authoring",
    "analysis.showAnnotations": false,
  };
  const config = {
    get: (key: string, fallback: unknown) => values[key] ?? fallback,
    inspect: (key: string) => ({ workspaceFolderValue: values[key] }),
  };
  if (!isWorkspaceConfiguration(config)) {
    throw new Error("expected workspace configuration");
  }
  t.false(readEditorInformationConfiguration(config).inlineEnabled);
  t.is(readEditorInformationConfiguration(config).placement, "aligned");
  t.true(templateRequirements(readEditorInformationConfiguration(config).parts).bytes);
  values["editorInfo.inline.parts"] = [];
  t.deepEqual(readEditorInformationConfiguration(config).parts, []);
  values["editorInfo.inline.parts"] = ["${unknown}"];
  const resolved = readEditorInformationConfiguration(config);
  t.is(resolved.issues.length, 1);
  t.true(templateRequirements(resolved.parts).bytes);
  values["editorInfo.inline.parts"] = [];
  values["editorInfo.inline.color"] = "#FFA65C";
  t.is(readEditorInformationConfiguration(config).color, "#FFA65C");
  values["editorInfo.inline.color"] = "invalid color";
  const invalidColor = readEditorInformationConfiguration(config);
  t.is(invalidColor.color, "editorCodeLens.foreground");
  t.regex(invalidColor.issues[0], /asm\.editorInfo\.inline\.color/);
});

test("configuration changes hide old artifacts until a successful build republishes them", async (t) => {
  const { directory, file, mapFile } = fixture(t);
  const other = fixture(t);
  const provider = new EditorInformationProvider({
    discoverMaps: async () => [
      { file: mapFile, sourceRoots: [directory] },
      { file: other.mapFile, sourceRoots: [other.directory] },
    ],
    projects: async () => [],
    request: async () => {
      throw new Error("Unexpected database request");
    },
  });
  const requirements = { counts: false, bytes: false, state: false };
  t.is((await provider.lines(file, [{ start: 4, end: 4 }], requirements, new Set())).size, 1);
  provider.configurationChanged();
  t.is((await provider.lines(file, [{ start: 4, end: 4 }], requirements, new Set())).size, 0);
  provider.buildCompleted(mapFile, directory);
  t.is((await provider.lines(file, [{ start: 4, end: 4 }], requirements, new Set())).size, 1);
  t.is(
    (await provider.lines(other.file, [{ start: 4, end: 4 }], requirements, new Set())).size,
    0,
    "building one entry point cannot restore another entry point's stale settings",
  );
  provider.buildCompleted(other.mapFile, other.directory);
  t.is((await provider.lines(other.file, [{ start: 4, end: 4 }], requirements, new Set())).size, 1);
});

test("identical source and map fingerprints in different roots retain their own file identity", async (t) => {
  const a = fixture(t);
  const b = fixture(t);
  const provider = new EditorInformationProvider({
    discoverMaps: async () =>
      [a, b].map((entry) => ({ file: entry.mapFile, sourceRoots: [a.directory, b.directory] })),
    projects: async () => [],
    request: async () => {
      throw new Error("Unexpected database request");
    },
  });
  const requirements = { counts: false, bytes: false, state: false };
  const first = await provider.lines(a.file, [{ start: 4, end: 4 }], requirements, new Set());
  const second = await provider.lines(b.file, [{ start: 4, end: 4 }], requirements, new Set());
  t.is(first.get(4)?.length, 1);
  t.is(second.get(4)?.length, 1);
  t.not(first.get(4)![0].identity, second.get(4)![0].identity);
});

test("diagnostics identify a changed dependency for every editor in its build and clear after recovery", async (t) => {
  const { directory, file, mapFile, map } = fixture(t);
  const dependency = path.join(directory, "other.asm");
  fs.writeFileSync(dependency, "; one\n");
  const bytes = fs.readFileSync(dependency);
  const { fingerprint: _fingerprint, ...payload } = map;
  const updated = {
    ...payload,
    sources: [
      ...map.sources,
      {
        id: 100,
        path: "other.asm",
        size: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      },
    ],
  };
  fs.writeFileSync(
    mapFile,
    JSON.stringify({
      ...updated,
      fingerprint: {
        algorithm: "sha256",
        value: createHash("sha256").update(canonicalJson(updated)).digest("hex"),
      },
    }),
  );
  const provider = new EditorInformationProvider({
    discoverMaps: async () => [{ file: mapFile, sourceRoots: [directory] }],
    projects: async () => [],
    request: async () => {
      throw new Error("Unexpected request");
    },
  });
  t.deepEqual(await provider.diagnostics(file, new Set()), []);
  t.regex(
    (await provider.diagnostics(file, new Set([dependency]))).join("\n"),
    /Unsaved dependency:.*other\.asm/,
  );
  fs.writeFileSync(dependency, "; two\n");
  provider.invalidate();
  t.is(
    (
      await provider.lines(
        file,
        [{ start: 4, end: 5 }],
        { counts: false, bytes: false, state: false },
        new Set(),
      )
    ).size,
    0,
  );
  const changed = (await provider.diagnostics(file, new Set())).join("\n");
  t.regex(changed, /Source differs from build:.*other\.asm.*SHA-256/);
  t.regex(changed, /Build Binary/);
  fs.writeFileSync(dependency, bytes);
  provider.invalidate();
  t.deepEqual(await provider.diagnostics(file, new Set()), []);
  fs.unlinkSync(dependency);
  provider.invalidate();
  t.regex(
    (await provider.diagnostics(file, new Set())).join("\n"),
    /Source missing or unreadable: other\.asm/,
  );
  provider.configurationChanged();
  t.regex((await provider.diagnostics(file, new Set())).join("\n"), /Build settings changed/);
});

test("diagnostics explain invalid maps, missing maps and mismatched binary output", async (t) => {
  const { directory, file, mapFile, map } = fixture(t);
  const provider = new EditorInformationProvider({
    discoverMaps: async () => [{ file: mapFile, sourceRoots: [directory] }],
    projects: async () => [],
    request: async () => {
      throw new Error("Unexpected request");
    },
  });
  fs.writeFileSync(mapFile, "{");
  t.regex((await provider.diagnostics(file, new Set())).join("\n"), /Cannot load build map/);
  fs.writeFileSync(mapFile, JSON.stringify({ ...map, target: "" }));
  provider.invalidate();
  t.regex((await provider.diagnostics(file, new Set())).join("\n"), /Invalid debug map/);
  fs.writeFileSync(mapFile, JSON.stringify(map));
  fs.writeFileSync(mapFile.replace(/\.debug\.json$/, ""), "stale");
  provider.invalidate();
  t.regex(
    (await provider.diagnostics(file, new Set())).join("\n"),
    /Output differs from build map/,
  );
  fs.unlinkSync(mapFile.replace(/\.debug\.json$/, ""));
  provider.invalidate();
  t.regex((await provider.diagnostics(file, new Set())).join("\n"), /Build output is missing/);
  const missing = new EditorInformationProvider({ ...provider.host, discoverMaps: async () => [] });
  t.regex((await missing.diagnostics(file, new Set())).join("\n"), /No current build map/);
});
