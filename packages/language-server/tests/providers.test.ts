import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CompletionItemKind, SymbolKind } from "vscode-languageserver";

import { test } from "../../../tests/ava-helper.js";
import { snesWorkspaceIndexOptions } from "../../../tests/test-assembler.js";
import { WorkspaceIndex } from "../../core/src/lsp/workspace-index.js";
import { create65xxAssemblerEnvironment, RAW_65XX_TARGET_ID } from "../../plugin-65xx/src/index.js";
import {
  renderSnesHardwareDefines,
  snesHardwareDefineRecords,
} from "../../plugin-snes/src/disassembler/hardware-registers.js";
import {
  assetCompletionsFor,
  completionsFor,
  definitionFor,
  documentSymbolsFor,
  hoverFor,
  pathToUri,
  prepareRenameFor,
  projectOutlineFor,
  referencesFor,
  renameEditsFor,
  semanticTokensFor,
  semanticTokensLegend,
  signatureHelpFor,
} from "../src/providers.js";
import { diagnosticsFor } from "../src/providers/diagnostics.js";

const file = path.resolve("/virtual/providers.asm");
const source = "org $008000\nTarget:\n  LDA Target\n";

function createIndex(): WorkspaceIndex {
  const index = new WorkspaceIndex(snesWorkspaceIndexOptions());
  index.openDocument(file, source);
  return index;
}

test("diagnostics project core expansion provenance into related source locations", (t) => {
  const index = new WorkspaceIndex(snesWorkspaceIndexOptions());
  const sourceFile = path.resolve("/virtual/expansion.asm");
  index.openDocument(
    sourceFile,
    "lorom\norg $808000\nmacro Bad(value)\n  assert <value>\nendmacro\n    %Bad($000000000000000000)",
  );
  index.reindex();
  const snapshot = index.snapshot();
  const restored = WorkspaceIndex.fromSnapshot(
    snesWorkspaceIndexOptions(),
    snapshot,
    index.overlay,
  );
  const diagnostics = diagnosticsFor(restored, sourceFile);
  const failure = diagnostics.find((diagnostic) => diagnostic.message.includes("Assertion"));
  t.truthy(failure);
  t.is(failure?.range.start.line, 3);
  t.is(failure?.range.start.character, 2);
  t.is(failure?.range.end.character, 16);
  const related = failure?.relatedInformation ?? [];
  t.true(
    related.some(
      (entry) => entry.message.includes("invoked") && entry.location.range.start.line === 5,
    ),
  );
  t.true(
    related.some(
      (entry) => entry.message.includes("defined") && entry.location.range.start.line === 2,
    ),
  );
  t.true(
    related.some(
      (entry) => entry.message.includes("Argument") && entry.location.range.start.character === 9,
    ),
  );
  t.true(related.every((entry) => entry.location.uri === pathToUri(sourceFile)));
});

test("asset editor features track binary inputs without converting during reindex", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "asset-editor-"));
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const sourceFile = path.join(directory, "main.asm");
  const binary = path.join(directory, "data.bin");
  const sourceText = 'org $008000\nData: includeAsset("data.bin", "raw")\nAfter:\n';
  fs.writeFileSync(binary, Uint8Array.of(1, 2, 3));
  fs.writeFileSync(sourceFile, sourceText);
  const index = new WorkspaceIndex(snesWorkspaceIndexOptions({ entryPoints: [sourceFile] }));
  index.reindex();
  t.is(index.rootAnalyses.get(sourceFile)?.assetDependencies[binary], "binary");
  const line = sourceText.split("\n")[1];
  const definition = definitionFor(index, sourceFile, {
    line: 1,
    character: line.indexOf("data.bin") + 2,
  });
  t.is(definition[0]?.targetUri, pathToUri(binary));
  t.regex(
    JSON.stringify(
      hoverFor(index, sourceFile, { line: 1, character: line.indexOf("data.bin") + 2 }, sourceText),
    ),
    /3 source bytes/,
  );
  t.true(
    assetCompletionsFor(index, sourceText, { line: 1, character: line.indexOf("raw") + 1 })?.some(
      (item) => item.label === "snes.tile.4bpp",
    ),
  );
  t.truthy(signatureHelpFor('includeAsset("data.bin", ', index));
  t.true(semanticTokensFor(index, sourceFile).data.length > 0);
  fs.writeFileSync(binary, Uint8Array.of(4, 5));
  index.invalidateFile(binary);
  index.reindex();
  t.is(index.lastReindexAnalyzedRoots, 1);
});

test("tagged record symbols navigate to effective JSON members from a restored index", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "tagged-asset-definition-"));
  t.teardown(() => fs.rmSync(directory, { recursive: true, force: true }));
  const main = path.join(directory, "main.asm");
  const script = path.join(directory, "script.asm");
  const asset = path.join(directory, "event.json");
  const args = [
    'layout: "layout.json"',
    "byteLength: 4",
    'symbols: { Commands: "$", SetStoryCall: "Event.setStory", StoryTag: "Event.setStory.tag", StoryValue: "Event.setStory.fields.value", Missing: "Event.setStory.fields.absent" }',
  ];
  fs.writeFileSync(
    script,
    `includeAsset("event.json", "uttori.data.tagged-records", ${args.join(", ")})\n`,
  );
  const operands = "dl Commands, SetStoryCall, StoryTag, StoryValue, Missing";
  fs.writeFileSync(main, ["org $008000", 'incsrc "script.asm"', operands].join("\n"));
  fs.writeFileSync(path.join(directory, "layout.json"), "{}");
  const jsonLines = [
    "{",
    '  "kind": "tagged-records",',
    '  "version": 1,',
    '  "id": "Event",',
    '  "records": [',
    '    { "id": "other", "tag": 48, "fields": { "value": 7 } },',
    '    { "id": "setStory", "tag": 48, "fields": { "value": 5, "value": 6 } }',
    "  ]",
    "}",
  ];
  fs.writeFileSync(asset, jsonLines.join("\r\n"));
  const options = snesWorkspaceIndexOptions({ entryPoints: [main] });
  const index = new WorkspaceIndex(options);
  index.reindex();
  const restored = WorkspaceIndex.fromSnapshot(options, index.snapshot(), index.overlay);
  const position = (name: string) => ({ line: 2, character: operands.indexOf(name) + 1 });
  const definition = (name: string) => definitionFor(restored, main, position(name));
  for (const [name, line, token] of [
    ["Commands", 3, '"Event"'],
    ["SetStoryCall", 6, '"setStory"'],
    ["StoryTag", 6, '"tag"'],
    ["StoryValue", 6, '"value"'],
  ] as const) {
    const start = jsonLines[line].lastIndexOf(token);
    t.deepEqual(definition(name), [
      {
        uri: pathToUri(asset),
        range: {
          start: { line, character: start },
          end: { line, character: start + token.length },
        },
      },
    ]);
  }
  t.like(definition("Missing")[0], { uri: pathToUri(script) });
  const references = referencesFor(restored, main, position("StoryValue"), true);
  t.deepEqual(
    new Set(references.map(({ uri }) => uri)),
    new Set([pathToUri(main), pathToUri(script)]),
  );

  // A saved edit can reorder records without changing the assembly selector or cached symbol.
  const reordered = jsonLines.toSpliced(5, 2, jsonLines[6] + ",", jsonLines[5].slice(0, -1));
  fs.writeFileSync(asset, reordered.join("\r\n"));
  t.like(definition("StoryValue")[0], { uri: pathToUri(asset), range: { start: { line: 5 } } });
  fs.writeFileSync(asset, "{ incomplete ");
  t.like(definition("StoryValue")[0], { uri: pathToUri(script) });
});

test("language-server providers expose navigation, docs, completion, and tokens", (t) => {
  const index = createIndex();

  const symbols = documentSymbolsFor(index, file);
  t.true(symbols.some((symbol) => symbol.name === "Target"));

  const definitions = definitionFor(index, file, { line: 2, character: 8 });
  t.is(definitions.length, 1);
  t.is(definitions[0].uri, pathToUri(file));
  t.is(definitions[0].range.start.line, 1);

  const references = referencesFor(index, file, { line: 1, character: 2 }, true);
  t.true(references.some((location) => location.range.start.line === 1));
  t.true(references.some((location) => location.range.start.line === 2));

  const hover = hoverFor(index, file, { line: 2, character: 3 }, source);
  t.regex(JSON.stringify(hover), /LDA/);

  const completions = completionsFor(index);
  t.true(completions.some((item) => item.label === "LDA"));
  t.true(
    completions.some((item) => item.label === "org" && item.kind === CompletionItemKind.Keyword),
  );
  t.true(completions.some((item) => item.label === "Target"));

  const signature = signatureHelpFor("  LDA ", index);
  t.true((signature?.signatures.length ?? 0) > 1);
  t.is(signature?.activeParameter, undefined);

  const semanticTokenData = semanticTokensFor(index, file).data;
  const tokenTypeIndex = semanticTokensLegend.tokenTypes.indexOf("label");
  t.true(semanticTokensLegend.tokenModifiers.includes("definition"));
  t.true(semanticTokenData.length > 0);
  t.true(
    Array.from({ length: semanticTokenData.length / 5 }, (_, tokenIndex) =>
      semanticTokenData.slice(tokenIndex * 5, tokenIndex * 5 + 5),
    ).some((token) => token[3] === tokenTypeIndex && token[4] === 1),
  );
});

test("every generated SNES hardware register provides hover documentation", (t) => {
  const definesFile = path.resolve("/virtual/defines.asm");
  const sourceFile = path.resolve("/virtual/register-users.asm");
  const definitions = snesHardwareDefineRecords();
  const registerUses = definitions.map(({ symbol }) => `  dw ${symbol}`).join("\n");
  const index = new WorkspaceIndex(snesWorkspaceIndexOptions());
  index.openDocument(definesFile, renderSnesHardwareDefines());
  index.openDocument(sourceFile, registerUses);

  const lines = registerUses.split("\n");
  for (const [line, definition] of definitions.entries()) {
    const character = (lines[line] ?? "").indexOf(definition.symbol) + 1;
    const hover = hoverFor(index, sourceFile, { line, character }, registerUses);
    const rendered = JSON.stringify(hover);
    t.regex(rendered, new RegExp(`\\*\\*${definition.symbol}\\*\\*`), definition.symbol);
    t.true(rendered.includes(definition.description), definition.symbol);
  }
});

test("rename edits user symbols but rejects instruction mnemonics", (t) => {
  const index = createIndex();

  t.is(prepareRenameFor(index, file, { line: 2, character: 3 }), null);
  t.is(renameEditsFor(index, file, { line: 2, character: 3 }, "STA"), null);

  t.truthy(prepareRenameFor(index, file, { line: 2, character: 8 }));
  const edit = renameEditsFor(index, file, { line: 2, character: 8 }, "Destination");
  const changes = edit?.changes?.[pathToUri(file)] ?? [];
  t.is(changes.length, 2);
  t.true(changes.every((change) => change.newText === "Destination"));
  t.deepEqual(changes.map((change) => change.range.start.line).toSorted(), [1, 2]);
});

test("typed operand occurrences retain repeated ranges through worker snapshots and rename", (t) => {
  const occurrenceFile = path.resolve("/virtual/typed-occurrences.asm");
  const text = "lorom\norg $808000\nTarget = $12\n  lda #(Target + Target)\n  lda (Target,x)\n";
  const index = new WorkspaceIndex(snesWorkspaceIndexOptions());
  index.openDocument(occurrenceFile, text);
  const snapshot = JSON.parse(JSON.stringify(index.snapshot()));
  const restored = WorkspaceIndex.fromSnapshot(
    snesWorkspaceIndexOptions(),
    snapshot,
    index.overlay,
  );
  const references = referencesFor(restored, occurrenceFile, { line: 2, character: 2 }, false);
  t.deepEqual(
    references.map((item) => item.range),
    [
      { start: { line: 3, character: 8 }, end: { line: 3, character: 14 } },
      { start: { line: 3, character: 17 }, end: { line: 3, character: 23 } },
      { start: { line: 4, character: 7 }, end: { line: 4, character: 13 } },
    ],
  );
  const changes =
    renameEditsFor(restored, occurrenceFile, { line: 3, character: 18 }, "Value")?.changes?.[
      pathToUri(occurrenceFile)
    ] ?? [];
  t.is(changes.length, 4);
  const lines = text.split("\n");
  t.true(
    changes.every(
      (change) =>
        lines[change.range.start.line].slice(
          change.range.start.character,
          change.range.end.character,
        ) === "Target",
    ),
  );
  t.false(
    restored
      .getReferences(occurrenceFile)
      .some((reference) => reference.kind === "label" && reference.name === "x"),
  );
});

test("instruction hovers follow processor switches and SPC blocks through worker snapshots", (t) => {
  const lines = [
    "norom",
    "org $8000",
    "arch spc700",
    "  ADC A,#$01",
    "  bbs5 $10,$8000",
    "arch superfx",
    "  iwt r1,#$1234",
    "  with r2",
    "arch cx4",
    "  ld a,r1",
    "arch 65816",
    "  adc.b #$01",
    "spcblock $0200",
    "  mov a,#$01",
    "endspcblock",
    "  sta $2100,x",
    "arch spc700-inline",
    "org $0300",
    "  clrc",
    "  ret",
  ];
  const text = lines.join("\r\n");
  const options = snesWorkspaceIndexOptions();
  const index = new WorkspaceIndex(options);
  index.openDocument(file, text);
  const restored = WorkspaceIndex.fromSnapshot(
    options,
    JSON.parse(JSON.stringify(index.snapshot())),
    index.overlay,
  );
  const hover = (line: number, token: string) =>
    JSON.stringify(hoverFor(restored, file, { line, character: lines[line].indexOf(token) }, text));
  t.regex(hover(3, "ADC"), /SPC700.*ADC A,#const/);
  t.notRegex(hover(3, "ADC"), /Add with carry to the accumulator/);
  t.regex(hover(4, "bbs5"), /Branch if direct-page bit 5 is set/);
  t.regex(hover(4, "$8000"), /Branch target.*signed 8-bit offset/);
  t.regex(hover(6, "iwt"), /Load a register with a word/);
  t.regex(hover(6, "r1"), /16-bit GSU register R1/);
  t.regex(hover(6, "#"), /Immediate 16-bit word/);
  t.regex(hover(7, "with"), /source and destination/);
  t.regex(hover(9, "ld"), /Load a register from another register/);
  t.regex(hover(9, "r1"), /24-bit general-purpose register R1/);
  t.regex(hover(11, ".b"), /Add with carry to the accumulator/);
  t.regex(hover(13, "mov"), /Move data between registers and memory/);
  t.regex(hover(13, "a"), /8-bit accumulator/);
  t.regex(hover(15, "x"), /65C816.*Indexed address/);
  t.regex(hover(18, "clrc"), /SPC700.*Clear carry/);
  t.regex(hover(19, "ret"), /SPC700.*Return from subroutine/);
});

test("Cx4 SKIP flags and register selectors have help without hiding similarly named targets", (t) => {
  const text = "arch cx4\nA = $10\nLD A,R1\nSKIP V,1\nJMP A\nHALT";
  const index = new WorkspaceIndex(snesWorkspaceIndexOptions());
  index.openDocument(file, text);
  const docs = (line: number, character: number) =>
    JSON.stringify(hoverFor(index, file, { line, character }, text));
  t.regex(docs(2, 3), /24-bit accumulator/);
  t.regex(docs(3, 0), /Skip the next instruction/);
  t.regex(docs(3, 5), /Overflow flag/);
  t.regex(docs(4, 4), /Value.*\$10/);
  t.regex(docs(5, 0), /Halt the Cx4/);
  t.deepEqual(
    index
      .getReferences(file)
      .filter((ref) => ref.kind === "label")
      .map((ref) => ref.name),
    ["A"],
  );
});

test("SPC700 operand help distinguishes registers, pointers, bits, I/O, and literal bytes", (t) => {
  const lines = [
    "arch spc700-raw",
    "Target = $12",
    "Start: MOV.b $F3, A",
    "  mov a,  #$F3 ; $f3",
    "  movw ya,$12",
    "  mov a,(Target+x)",
    "  mov a,($12)+y",
    "  mov (x)+,a",
    "  or1 c,/$1234.5",
    "  mov a,$F3+x",
    "  mov.w a,$00f2",
    "  bne Start",
    "  mov a,(",
  ];
  const text = lines.join("\n");
  const index = new WorkspaceIndex(snesWorkspaceIndexOptions());
  index.openDocument(file, text);
  const hover = (line: number, token: string) =>
    hoverFor(index, file, { line, character: lines[line].indexOf(token) }, text);
  const docs = (line: number, token: string) => JSON.stringify(hover(line, token));
  t.regex(docs(2, ".b"), /MOV dp,A/);
  t.regex(docs(2, "$"), /Destination.*PSW.P clear.*DSPDATA.*DSP register data/);
  t.regex(docs(2, "A"), /Source.*8-bit accumulator/);
  t.regex(docs(3, "a"), /Destination.*8-bit accumulator/);
  t.regex(docs(3, "#"), /Source.*Immediate byte/);
  t.regex(docs(3, "F3"), /\$F3.*243.*%11110011/);
  t.notRegex(docs(3, "F3"), /DSPDATA/);
  t.deepEqual(hover(3, "F3")?.range, {
    start: { line: 3, character: 10 },
    end: { line: 3, character: 14 },
  });
  t.is(hover(3, "$f3"), null);
  t.is(hover(3, ","), null);
  t.regex(docs(4, "ya"), /16-bit register pair.*high byte.*low byte/);
  t.regex(docs(5, "Target"), /Target.*Value.*\$12/);
  t.regex(docs(5, "x"), /Add X.*then read/);
  t.regex(docs(6, "y"), /Read.*pointer.*then add Y/);
  t.regex(docs(7, "x"), /Increment X after/);
  t.regex(docs(8, "c"), /carry flag/);
  t.regex(docs(8, ".5"), /Bit 5.*Invert/);
  t.notRegex(docs(9, "F3"), /DSPDATA/);
  t.regex(docs(10, "00f2"), /DSPADDR/);
  t.notRegex(docs(10, "00f2"), /PSW.P clear/);
  t.regex(docs(11, "bne"), /Branch if not equal/);
  t.regex(docs(11, "Start"), /Start.*label/);
  t.is(hover(12, "("), null);
});

test("instruction hovers inherit the architecture of the including file", (t) => {
  const child = path.resolve("/virtual/audio.asm");
  const text = "  mov a,#$11";
  const index = new WorkspaceIndex(snesWorkspaceIndexOptions({ entryPoints: [file] }));
  index.openDocument(file, 'norom\norg $8000\narch spc700\nincsrc "audio.asm"\narch 65816');
  index.openDocument(child, text);
  index.reindex();
  t.regex(
    JSON.stringify(hoverFor(index, child, { line: 0, character: 6 }, text)),
    /SPC700.*accumulator/,
  );
});

test("all SNES processor catalogs have useful mnemonic summaries", (t) => {
  const index = createIndex();
  for (const architecture of index.environment.getTarget(index.target)!.architectures) {
    for (const descriptor of index.toolingCatalog.getInstructions(architecture)) {
      t.truthy(descriptor.summary, `${architecture} ${descriptor.mnemonic}`);
      t.not(descriptor.summary, `${descriptor.mnemonic} instruction.`, architecture);
    }
  }
});

test("65xx hovers use the selected variant and its operand grammar", async (t) => {
  const environment = await create65xxAssemblerEnvironment();
  const index = new WorkspaceIndex({ environment, target: RAW_65XX_TARGET_ID });
  const text = "arch 65c02\nstz $12,x\narch 6502\nlda #$12\nstz $12";
  index.openDocument(file, text);
  const docs = (line: number, character: number) =>
    JSON.stringify(hoverFor(index, file, { line, character }, text));
  t.regex(docs(1, 1), /Store zero in memory/);
  t.regex(docs(1, 8), /65C02.*Indexed address/);
  t.regex(docs(3, 5), /6502.*Immediate value/);
  t.is(docs(4, 1), "null");
});

for (const [architecture, declaration, instruction, register] of [
  ["spc700", "Target = $12", "mov a,(Target+x)", "a"],
  ["superfx", "Target = $1234", "iwt r1,#Target", "r1"],
]) {
  test(`typed ${architecture} references exclude registers and tolerate incomplete edits`, (t) => {
    const occurrenceFile = path.resolve(`/virtual/typed-${architecture}.asm`);
    const index = new WorkspaceIndex(snesWorkspaceIndexOptions());
    const text = `norom\norg $8000\narch ${architecture}\n${declaration}\n${instruction}\n`;
    index.openDocument(occurrenceFile, text);
    const refs = index
      .getReferences(occurrenceFile)
      .filter((reference) => reference.kind === "label");
    t.deepEqual(
      refs.map((reference) => reference.name),
      ["Target"],
    );
    t.false(refs.some((reference) => reference.name === register));
    t.is(
      renameEditsFor(index, occurrenceFile, { line: 3, character: 1 }, "Destination")?.changes?.[
        pathToUri(occurrenceFile)
      ]?.length,
      2,
    );
    index.updateDocument(occurrenceFile, text + "lda (\n");
    index.reindex();
    t.true(completionsFor(index).some((entry) => entry.label === "Target"));
    // Definition collection may defer operand diagnostics until emission; completion must remain usable.
    t.false(index.getReferences(occurrenceFile).some((reference) => reference.name === "("));
    index.updateDocument(occurrenceFile, text);
    index.reindex();
    t.deepEqual(
      index
        .getReferences(occurrenceFile)
        .filter((reference) => reference.kind === "label")
        .map((reference) => reference.name),
      ["Target"],
    );
  });
}

test("document symbols keep original source lines when comments precede labels", (t) => {
  const commented = path.resolve("/virtual/hello-world.asm");
  const index = new WorkspaceIndex(snesWorkspaceIndexOptions());
  index.openDocument(
    commented,
    "; hello-world.asm\n; banner\n\nlorom\n\norg $008000\n\nReset:\n  sei\n",
  );

  const reset = documentSymbolsFor(index, commented).find((symbol) => symbol.name === "Reset");
  t.truthy(reset);
  t.is(reset?.range.start.line, 7);
  t.is(reset?.selectionRange.start.line, 7);
});

test("symbol hover preserves comment lines and blank comment separators", (t) => {
  const hoverFile = path.resolve("/virtual/decompress.asm");
  const hoverSource = [
    "org $8000",
    "; JSL wrapper around DecompressLz / $C14C30",
    "; JSL entry: JSR DecompressLz then RTL; A low=ROM source bank,",
    "; Y=destination offset.",
    ";",
    "; Returns via RTL.",
    "DecompressLz_LongCall: ; trailing detail",
    "rtl",
    "jsl DecompressLz_LongCall",
  ].join("\n");
  const index = new WorkspaceIndex(snesWorkspaceIndexOptions());
  index.openDocument(hoverFile, hoverSource);
  const hover = hoverFor(index, hoverFile, { line: 8, character: 8 }, hoverSource);
  const rendered = JSON.stringify(hover);
  t.true(rendered.includes("$C14C30  \\nJSL entry"));
  t.true(rendered.includes("Y=destination offset.  \\n  \\nReturns via RTL.  \\ntrailing detail"));
});

test("macro document symbols jump to the header, not endmacro", (t) => {
  const macroFile = path.resolve("/virtual/macros.asm");
  const index = new WorkspaceIndex(snesWorkspaceIndexOptions());
  index.openDocument(macroFile, "macro foo()\n nop\nendmacro\n");

  const foo = documentSymbolsFor(index, macroFile).find((symbol) => symbol.name === "foo");
  t.truthy(foo);
  t.is(foo?.range.start.line, 0);
  t.is(foo?.selectionRange.start.line, 0);
});

test("incsrc and incbin paths are clickable after the local analysis pass", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "snes-asm-includes-"));
  const defines = path.join(directory, "snes_defines.asm");
  const objects = path.join(directory, "objects");
  const binary = path.join(objects, "bat.bin");
  const main = path.join(directory, "main.asm");
  fs.mkdirSync(objects);
  fs.writeFileSync(defines, "nop\n");
  fs.writeFileSync(binary, Buffer.from([0x00]));

  try {
    const index = new WorkspaceIndex(snesWorkspaceIndexOptions());
    index.openDocument(main, 'incsrc "snes_defines.asm"\nincbin "objects/bat.bin"\nLocal:\n');

    t.true(index.getSymbols(main).some((entry) => entry.name === "Local"));

    const incsrc = definitionFor(index, main, { line: 0, character: 10 });
    t.is(incsrc.length, 1);
    const incsrcResult = incsrc[0] as { uri?: string; targetUri?: string };
    t.is(incsrcResult.uri ?? incsrcResult.targetUri, pathToUri(defines));

    const incbin = definitionFor(index, main, { line: 1, character: 12 });
    t.is(incbin.length, 1);
    const incbinResult = incbin[0] as { uri?: string; targetUri?: string };
    t.is(incbinResult.uri ?? incbinResult.targetUri, pathToUri(binary));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("define references, rename, and sigil-stripped new names", (t) => {
  const defineFile = path.resolve("/virtual/defines.asm");
  const sourceText = "!version = 0\n  LDA !version\n";
  const index = new WorkspaceIndex(snesWorkspaceIndexOptions());
  index.openDocument(defineFile, sourceText);

  const definition = definitionFor(index, defineFile, { line: 1, character: 8 });
  t.is(definition.length, 1);
  t.is(definition[0].uri, pathToUri(defineFile));
  t.is(definition[0].range.start.line, 0);

  const references = referencesFor(index, defineFile, { line: 1, character: 8 }, true);
  t.true(references.some((location) => location.range.start.line === 0));
  t.true(references.some((location) => location.range.start.line === 1));
  t.true(
    references.some(
      (location) =>
        location.range.start.line === 1 &&
        location.range.start.character === 6 &&
        location.range.end.character === 14,
    ),
    "find-references highlight includes the ! sigil",
  );

  t.truthy(prepareRenameFor(index, defineFile, { line: 0, character: 2 }));
  t.truthy(prepareRenameFor(index, defineFile, { line: 1, character: 8 }));

  const edit = renameEditsFor(index, defineFile, { line: 1, character: 8 }, "!release");
  const changes = edit?.changes?.[pathToUri(defineFile)] ?? [];
  t.is(changes.length, 2);
  t.true(changes.every((change) => change.newText === "release"));
  t.true(
    changes.every((change) => change.range.end.character - change.range.start.character === 7),
    "rename replaces the bare name, preserving !",
  );
});

test("macro definitions can be renamed and found as references", (t) => {
  const macroFile = path.resolve("/virtual/rename-macro.asm");
  const index = new WorkspaceIndex(snesWorkspaceIndexOptions());
  index.openDocument(macroFile, "macro greet()\n  nop\nendmacro\n  %greet()\n");

  const references = referencesFor(index, macroFile, { line: 0, character: 7 }, true);
  t.true(references.some((location) => location.range.start.line === 0));
  t.true(references.some((location) => location.range.start.line === 3));

  t.truthy(prepareRenameFor(index, macroFile, { line: 0, character: 7 }));
  const edit = renameEditsFor(index, macroFile, { line: 3, character: 5 }, "hello");
  const changes = edit?.changes?.[pathToUri(macroFile)] ?? [];
  t.true(changes.length >= 2);
  t.true(changes.every((change) => change.newText === "hello"));
});

test("rename at a field declaration cannot bind to an identically named field in another struct", (t) => {
  const fieldFile = path.resolve("/virtual/field-scope.asm");
  const index = new WorkspaceIndex(snesWorkspaceIndexOptions());
  index.openDocument(
    fieldFile,
    "struct First 0\n.value: dw\nendstruct\nstruct Second 0\n.value: dw\nendstruct\nLDA Second.value\nLDA First.value\n",
  );
  const changes = renameEditsFor(index, fieldFile, { line: 1, character: 3 }, "word")!.changes![
    pathToUri(fieldFile)
  ];
  t.deepEqual(
    changes.map((change) => change.range.start.line).toSorted((a, b) => a - b),
    [1, 7],
  );
});

test("semantic tokens extend stale prefix matches to the full identifier", (t) => {
  const macroFile = path.resolve("/virtual/stale-rename.asm");
  const index = new WorkspaceIndex(snesWorkspaceIndexOptions());
  index.openDocument(macroFile, "macro unk1E()\n  nop\nendmacro\n");
  index.updateDocument(macroFile, "macro unk1E__WE()\n  nop\nendmacro\n");

  const tokens = semanticTokensFor(index, macroFile).data;
  const decoded = Array.from({ length: tokens.length / 5 }, (_, i) =>
    tokens.slice(i * 5, i * 5 + 5),
  );
  t.true(
    decoded.some((token) => token[2] === "unk1E__WE".length),
    "stale symbol name unk1E extends to cover unk1E__WE",
  );
});

test("semantic tokens do not overlap on array-valued struct fields", (t) => {
  const headerFile = path.resolve("/virtual/encoded-header.asm");
  const index = new WorkspaceIndex(snesWorkspaceIndexOptions());
  index.openDocument(headerFile, "struct Header\n  .encoded_stream: db[1462]\nendstruct\n");
  const tokens = decodeSemanticTokens(semanticTokensFor(index, headerFile).data);
  t.true(tokens.length > 0);
  for (let i = 1; i < tokens.length; i++) {
    const previous = tokens[i - 1];
    const current = tokens[i];
    t.true(current.line !== previous.line || current.char >= previous.char + previous.length);
  }
});

test("find-references returns no locations when the index is empty", (t) => {
  const emptyFile = path.resolve("/virtual/empty.asm");
  const index = new WorkspaceIndex(snesWorkspaceIndexOptions());
  t.deepEqual(referencesFor(index, emptyFile, { line: 0, character: 0 }, true), []);
});

test("unquoted hyphenated incsrc paths highlight the full filename", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "snes-asm-unquoted-inc-"));
  const bank = path.join(directory, "bank10-1D.asm");
  const main = path.join(directory, "main.asm");
  fs.writeFileSync(bank, "nop\n");

  try {
    const index = new WorkspaceIndex(snesWorkspaceIndexOptions());
    index.openDocument(main, "incsrc bank10-1D.asm\n");

    const result = definitionFor(index, main, { line: 0, character: 10 });
    t.is(result.length, 1);
    const link = result[0] as {
      targetUri?: string;
      uri?: string;
      originSelectionRange?: {
        start: { line: number; character: number };
        end: { character: number };
      };
    };
    t.is(link.uri ?? link.targetUri, pathToUri(bank));
    t.truthy(link.originSelectionRange);
    t.is(link.originSelectionRange?.start.line, 0);
    t.is(link.originSelectionRange?.start.character, 7);
    t.is(link.originSelectionRange?.end.character, 20);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function decodeSemanticTokens(data: number[]): Array<{
  line: number;
  char: number;
  length: number;
  type: number;
}> {
  const decoded: Array<{ line: number; char: number; length: number; type: number }> = [];
  let line = 0;
  let char = 0;
  for (let index = 0; index + 4 < data.length; index += 5) {
    const deltaLine = data[index] ?? 0;
    const deltaStart = data[index + 1] ?? 0;
    line += deltaLine;
    char = deltaLine === 0 ? char + deltaStart : deltaStart;
    decoded.push({
      line,
      char,
      length: data[index + 2] ?? 0,
      type: data[index + 3] ?? 0,
    });
  }
  return decoded;
}

function childNamed(
  symbols: ReturnType<typeof documentSymbolsFor>,
  name: string,
): ReturnType<typeof documentSymbolsFor>[number] | undefined {
  for (const symbol of symbols) {
    if (symbol.name === name) {
      return symbol;
    }
    const nested = childNamed(symbol.children ?? [], name);
    if (nested) {
      return nested;
    }
  }
  return undefined;
}

function columnOf(line: string, token: string): number {
  return line.indexOf(token);
}

test("struct members nest in the outline and are independently targetable", (t) => {
  const structFile = path.resolve("/virtual/object_defines.asm");
  const sourceText = [
    "lorom",
    "org $008000",
    "struct obj 0 ;65 bytes / obj",
    "    .timer:      skip 1",
    "    ; used as a state index",
    "    ._13:        skip 2 ;physics pointer?",
    "endstruct",
    "cop:",
    "    sta.b obj.timer",
    "    sta.b obj._13",
    "",
  ].join("\n");
  const index = new WorkspaceIndex(snesWorkspaceIndexOptions());
  index.openDocument(structFile, sourceText);

  const outline = documentSymbolsFor(index, structFile);
  const obj = outline.find((symbol) => symbol.name === "obj");
  t.truthy(obj);
  t.is(obj?.kind, SymbolKind.Struct);
  t.true((obj?.children ?? []).some((child) => child.name === "timer"));
  t.true((obj?.children ?? []).some((child) => child.name === "_13"));

  const useLine = sourceText.split("\n")[8];
  const objColumn = columnOf(useLine, "obj");
  const timerColumn = columnOf(useLine, "timer");

  const objDefinition = definitionFor(index, structFile, { line: 8, character: objColumn + 1 });
  t.is(objDefinition.length, 1);
  t.is(objDefinition[0].range.start.line, 2);

  const timerDefinition = definitionFor(index, structFile, {
    line: 8,
    character: timerColumn + 1,
  });
  t.is(timerDefinition.length, 1);
  t.is(timerDefinition[0].range.start.line, 3);

  const objHover = hoverFor(index, structFile, { line: 8, character: objColumn + 1 }, sourceText);
  t.regex(JSON.stringify(objHover), /struct/);
  t.regex(JSON.stringify(objHover), /65 bytes \/ obj/);

  const fieldHover = hoverFor(
    index,
    structFile,
    { line: 9, character: columnOf(sourceText.split("\n")[9], "_13") + 1 },
    sourceText,
  );
  t.regex(JSON.stringify(fieldHover), /physics pointer\?/);
  t.regex(JSON.stringify(fieldHover), /used as a state index/);

  const timerRefs = referencesFor(index, structFile, { line: 8, character: timerColumn + 1 }, true);
  t.true(timerRefs.some((location) => location.range.start.line === 3));
  t.true(timerRefs.some((location) => location.range.start.line === 8));
  t.false(timerRefs.some((location) => location.range.start.line === 2));

  const objRefs = referencesFor(index, structFile, { line: 8, character: objColumn + 1 }, true);
  t.true(objRefs.some((location) => location.range.start.line === 2));
  t.true(objRefs.some((location) => location.range.start.line === 8));

  const edit = renameEditsFor(
    index,
    structFile,
    { line: 8, character: timerColumn + 1 },
    "elapsed",
  );
  const changes = edit?.changes?.[pathToUri(structFile)] ?? [];
  t.true(changes.length >= 2);
  t.true(changes.every((change) => change.newText === "elapsed"));
  t.false(
    changes.some((change) => {
      const line = sourceText.split("\n")[change.range.start.line];
      return line.slice(change.range.start.character, change.range.end.character) === "obj";
    }),
  );

  const structType = semanticTokensLegend.tokenTypes.indexOf("struct");
  const propertyType = semanticTokensLegend.tokenTypes.indexOf("property");
  t.true(structType >= 0);
  t.true(propertyType >= 0);
  const decoded = decodeSemanticTokens(semanticTokensFor(index, structFile).data);
  t.true(
    decoded.some(
      (token) => token.line === 8 && token.type === structType && token.length === "obj".length,
    ),
    "obj.timer root is a struct token",
  );
  t.true(
    decoded.some(
      (token) => token.line === 8 && token.type === propertyType && token.length === "timer".length,
    ),
    "obj.timer field is a property token",
  );
});

test("define-rooted struct members and immediate labels are targetable", (t) => {
  const sourceFile = path.resolve("/virtual/object_aliases.asm");
  const sourceText = [
    "lorom",
    "org $008000",
    "struct obj 0",
    "    .flags2: skip 1",
    "    ._13: skip 2",
    "endstruct",
    "obj_start:",
    "!obj_arthur = obj_start+obj[0]",
    "cop:",
    "    lda.w !obj_arthur.flags2",
    "    lda.b #coord_offsets_arthur : sta.w !obj_arthur._13",
    "    lda.b #coord_offsets_arthur>>8 : sta.w !obj_arthur._13+1",
    "coord_offsets_arthur:",
    "    nop",
    "",
  ].join("\n");
  const index = new WorkspaceIndex(snesWorkspaceIndexOptions());
  index.openDocument(sourceFile, sourceText);
  const lines = sourceText.split("\n");

  const flagsLine = 9;
  const defineColumn = columnOf(lines[flagsLine], "!obj_arthur");
  const flagsColumn = columnOf(lines[flagsLine], "flags2");
  const defineDefinition = definitionFor(index, sourceFile, {
    line: flagsLine,
    character: defineColumn + 2,
  });
  t.is(defineDefinition.length, 1);
  t.is(defineDefinition[0].range.start.line, 7);

  const flagsDefinition = definitionFor(index, sourceFile, {
    line: flagsLine,
    character: flagsColumn + 1,
  });
  t.is(flagsDefinition.length, 1);
  t.is(flagsDefinition[0].range.start.line, 3);

  const defineHover = hoverFor(
    index,
    sourceFile,
    { line: flagsLine, character: defineColumn + 2 },
    sourceText,
  );
  t.regex(JSON.stringify(defineHover), /obj_arthur/);

  const flagsHover = hoverFor(
    index,
    sourceFile,
    { line: flagsLine, character: flagsColumn + 1 },
    sourceText,
  );
  t.regex(JSON.stringify(flagsHover), /flags2/);
  t.regex(JSON.stringify(flagsHover), /In `obj`/);

  const immediateLine = 10;
  const labelColumn = columnOf(lines[immediateLine], "coord_offsets_arthur");
  const memberColumn = columnOf(lines[immediateLine], "_13");
  const labelDefinition = definitionFor(index, sourceFile, {
    line: immediateLine,
    character: labelColumn + 1,
  });
  t.is(labelDefinition.length, 1);
  t.is(labelDefinition[0].range.start.line, 12);

  const labelHover = hoverFor(
    index,
    sourceFile,
    { line: immediateLine, character: labelColumn + 1 },
    sourceText,
  );
  t.regex(JSON.stringify(labelHover), /coord_offsets_arthur/);

  const memberDefinition = definitionFor(index, sourceFile, {
    line: immediateLine,
    character: memberColumn + 1,
  });
  t.is(memberDefinition.length, 1);
  t.is(memberDefinition[0].range.start.line, 4);

  const shiftedLine = 11;
  const shiftedLabelColumn = columnOf(lines[shiftedLine], "coord_offsets_arthur");
  const shiftedHover = hoverFor(
    index,
    sourceFile,
    { line: shiftedLine, character: shiftedLabelColumn + 1 },
    sourceText,
  );
  t.regex(JSON.stringify(shiftedHover), /coord_offsets_arthur/);

  const propertyType = semanticTokensLegend.tokenTypes.indexOf("property");
  const labelType = semanticTokensLegend.tokenTypes.indexOf("label");
  const decoded = decodeSemanticTokens(semanticTokensFor(index, sourceFile).data);
  t.true(
    decoded.some(
      (token) =>
        token.line === flagsLine &&
        token.char === flagsColumn &&
        token.type === propertyType &&
        token.length === "flags2".length,
    ),
    "flags2 is a property token",
  );
  t.true(
    decoded.some(
      (token) =>
        token.line === flagsLine &&
        token.char === defineColumn &&
        token.length === "!obj_arthur".length,
    ),
    "!obj_arthur is highlighted as a define",
  );
  t.true(
    decoded.some(
      (token) =>
        token.line === immediateLine &&
        token.char === labelColumn &&
        token.type === labelType &&
        token.length === "coord_offsets_arthur".length,
    ),
    "#coord_offsets_arthur is a label token",
  );
});

test("namespaces and nested labels appear as an outline tree", (t) => {
  const nsFile = path.resolve("/virtual/namespaces.asm");
  const sourceText = [
    "lorom",
    "org $008000",
    "namespace Audio",
    "Upload:",
    ".loop:",
    "  rtl",
    "namespace off",
    "Parent:",
    ".inner:",
    "  nop",
    "",
  ].join("\n");
  const index = new WorkspaceIndex(snesWorkspaceIndexOptions());
  index.openDocument(nsFile, sourceText);

  const outline = documentSymbolsFor(index, nsFile);
  const audio = outline.find((symbol) => symbol.name === "Audio");
  t.truthy(audio);
  t.is(audio?.kind, SymbolKind.Namespace);
  t.true((audio?.children ?? []).some((child) => child.name === "Upload"));
  const upload = (audio?.children ?? []).find((child) => child.name === "Upload");
  t.true((upload?.children ?? []).some((child) => child.name === "loop"));

  const parent = childNamed(outline, "Parent");
  t.truthy(parent);
  t.true((parent?.children ?? []).some((child) => child.name === "inner"));
});

test("sibling dot labels nest flat under their parent global label", (t) => {
  // Regression: consumeNamedLabelDefinitions captured parentBefore = currentParentLabel
  // AFTER each handleLabelDefinition call, so sibling .B51A got containerName
  // "bars_create_B512" instead of "bars_create", causing cascading nesting in the outline.
  const barsFile = path.resolve("/virtual/bars-outline.asm");
  const sourceText = [
    "lorom",
    "org $008000",
    "namespace bars",
    "{",
    "create:",
    "    nop",
    "    bne .B512",
    "    bra .B51A",
    ".B512:",
    "    nop",
    ".B51A:",
    "    nop",
    ".B52A:",
    "    nop",
    ".B52C:",
    "    nop",
    "}",
    "",
  ].join("\n");
  const index = new WorkspaceIndex(snesWorkspaceIndexOptions());
  index.openDocument(barsFile, sourceText);

  const outline = documentSymbolsFor(index, barsFile);
  const bars = outline.find((symbol) => symbol.name === "bars");
  t.truthy(bars, "bars namespace present");

  const create = (bars?.children ?? []).find((child) => child.name === "create");
  t.truthy(create, "create label is a child of bars");

  const childNames = new Set((create?.children ?? []).map((child) => child.name));
  // All sibling dot labels must be direct children of 'create' — not nested under each other.
  t.true(childNames.has("B512"), "B512 is a direct child of create");
  t.true(childNames.has("B51A"), "B51A is a direct child of create");
  t.true(childNames.has("B52A"), "B52A is a direct child of create");
  t.true(childNames.has("B52C"), "B52C is a direct child of create");

  // No dot label should have another dot label as a child (the cascading nesting bug).
  for (const child of create?.children ?? []) {
    const grandchildren = child.children ?? [];
    t.is(
      grandchildren.length,
      0,
      `${child.name} should have no children, got: ${grandchildren.map((g) => g.name).join(", ")}`,
    );
  }

  // The setLabel recording (which has the address value) should win the dedup.
  const b512 = (create?.children ?? []).find((child) => child.name === "B512");
  t.truthy(b512?.detail?.includes("$"), "B512 outline entry should carry its address value");
});

test("compound hierarchical labels are independently targetable", (t) => {
  const sourceFile = path.resolve("/virtual/compound-labels.asm");
  const sourceText = [
    "lorom",
    "org $008000",
    "_018049:",
    "    lda #$F2",
    "    bra .8053",
    ".804D:",
    "    lda #$F0",
    "    bra .8053",
    ".8053:",
    "    rtl",
    "caller:",
    "    jsl _018049_8053",
    "",
  ].join("\n");
  const index = new WorkspaceIndex(snesWorkspaceIndexOptions());
  index.openDocument(sourceFile, sourceText);
  const lines = sourceText.split("\n");

  const localUseLine = 4;
  const localColumn = columnOf(lines[localUseLine], ".8053");
  const localDefinition = definitionFor(index, sourceFile, {
    line: localUseLine,
    character: localColumn + 2,
  });
  t.is(localDefinition.length, 1);
  t.is(localDefinition[0].range.start.line, 8);

  const localHover = hoverFor(
    index,
    sourceFile,
    { line: localUseLine, character: localColumn + 2 },
    sourceText,
  );
  t.regex(JSON.stringify(localHover), /8053/);

  const compoundLine = 11;
  const parentColumn = columnOf(lines[compoundLine], "_018049");
  const suffixColumn = columnOf(lines[compoundLine], "_8053") + 1;
  const parentDefinition = definitionFor(index, sourceFile, {
    line: compoundLine,
    character: parentColumn + 1,
  });
  t.is(parentDefinition.length, 1);
  t.is(parentDefinition[0].range.start.line, 2);

  const suffixDefinition = definitionFor(index, sourceFile, {
    line: compoundLine,
    character: suffixColumn + 1,
  });
  t.is(suffixDefinition.length, 1);
  t.is(suffixDefinition[0].range.start.line, 8);

  const parentHover = hoverFor(
    index,
    sourceFile,
    { line: compoundLine, character: parentColumn + 1 },
    sourceText,
  );
  t.regex(JSON.stringify(parentHover), /_018049/);
  t.notRegex(JSON.stringify(parentHover), /_018049_8053/);

  const suffixHover = hoverFor(
    index,
    sourceFile,
    { line: compoundLine, character: suffixColumn + 1 },
    sourceText,
  );
  t.regex(JSON.stringify(suffixHover), /8053/);

  const labelType = semanticTokensLegend.tokenTypes.indexOf("label");
  const decoded = decodeSemanticTokens(semanticTokensFor(index, sourceFile).data);
  t.true(
    decoded.some(
      (token) =>
        token.line === compoundLine &&
        token.char === parentColumn &&
        token.type === labelType &&
        token.length === "_018049".length,
    ),
    "parent segment of _018049_8053 is a label token",
  );
  t.true(
    decoded.some(
      (token) =>
        token.line === compoundLine &&
        token.char === suffixColumn &&
        token.type === labelType &&
        token.length === "8053".length,
    ),
    "sublabel segment of _018049_8053 is a label token",
  );
  t.true(
    decoded.some(
      (token) =>
        token.line === localUseLine &&
        token.char === localColumn &&
        token.length === ".8053".length,
    ),
    "bra .8053 is highlighted",
  );
});

test("dotted local compounds like .idx_beginner hover each segment", (t) => {
  const sourceFile = path.resolve("/virtual/difficulty-tables.asm");
  const sourceText = [
    "lorom",
    "org $008000",
    "Tables:",
    ".difficulty_offset:",
    "    dw .idx_beginner, .idx_normal",
    ".idx:",
    "..beginner:",
    "    nop",
    "..normal:",
    "    nop",
    "",
  ].join("\n");
  const index = new WorkspaceIndex(snesWorkspaceIndexOptions());
  index.openDocument(sourceFile, sourceText);
  const lines = sourceText.split("\n");
  const useLine = 4;
  const token = ".idx_beginner";
  const tokenColumn = columnOf(lines[useLine], token);
  const idxColumn = tokenColumn + 1;
  const beginnerColumn = tokenColumn + token.indexOf("beginner");

  const outline = documentSymbolsFor(index, sourceFile);
  const tables = outline.find((symbol) => symbol.name === "Tables");
  const idx = (tables?.children ?? []).find((child) => child.name === "idx");
  t.truthy(idx, "outline shows .idx under Tables");
  t.true(
    (idx?.children ?? []).some((child) => child.name === "beginner"),
    "outline nests ..beginner under .idx",
  );

  const idxHover = hoverFor(index, sourceFile, { line: useLine, character: idxColumn }, sourceText);
  t.truthy(idxHover, "hover on .idx in .idx_beginner");
  t.regex(JSON.stringify(idxHover), /\*\*\.idx\*\*/);
  t.notRegex(JSON.stringify(idxHover), /beginner/i);

  const beginnerHover = hoverFor(
    index,
    sourceFile,
    { line: useLine, character: beginnerColumn },
    sourceText,
  );
  t.truthy(beginnerHover, "hover on beginner in .idx_beginner");
  t.regex(JSON.stringify(beginnerHover), /beginner/i);

  const idxDefinition = definitionFor(index, sourceFile, {
    line: useLine,
    character: idxColumn,
  });
  t.is(idxDefinition.length, 1);
  t.is(idxDefinition[0].range.start.line, 5);

  const beginnerDefinition = definitionFor(index, sourceFile, {
    line: useLine,
    character: beginnerColumn,
  });
  t.is(beginnerDefinition.length, 1);
  t.is(beginnerDefinition[0].range.start.line, 6);

  const labelType = semanticTokensLegend.tokenTypes.indexOf("label");
  const decoded = decodeSemanticTokens(semanticTokensFor(index, sourceFile).data);
  t.true(
    decoded.some(
      (entry) =>
        entry.line === useLine &&
        entry.char === tokenColumn &&
        entry.type === labelType &&
        entry.length === ".idx".length,
    ),
    "parent segment of .idx_beginner is a label token",
  );
  t.true(
    decoded.some(
      (entry) =>
        entry.line === useLine &&
        entry.char === beginnerColumn &&
        entry.type === labelType &&
        entry.length === "beginner".length,
    ),
    "sublabel segment of .idx_beginner is a label token",
  );
  t.false(
    decoded.some(
      (entry) =>
        entry.line === useLine &&
        entry.char === tokenColumn &&
        entry.length === ".idx_beginner".length,
    ),
    "compound .idx_beginner is not a single token",
  );
});

test("asar directive operands have hover docs", (t) => {
  const sourceFile = path.resolve("/virtual/directive-operands.asm");
  const sourceText = [
    "lorom",
    "org $008000",
    "check bankcross full",
    "optimize dp ram",
    "arch spc700-inline",
    "namespace nested on",
    "base off",
    'table "font.tbl",ltr',
    "spcblock $5000 nspc",
    "endspcblock execute Start",
    "struct Enemy extends Actor",
    "endstruct align $10",
    "warnings disable Wmapper_already_set",
    ".smart on",
    "nop",
    "",
  ].join("\n");
  const index = new WorkspaceIndex(snesWorkspaceIndexOptions());
  index.openDocument(sourceFile, sourceText);
  const lines = sourceText.split("\n");
  const hoverWord = (line: number, token: string, pattern: RegExp): void => {
    const column = columnOf(lines[line], token);
    const hover = hoverFor(index, sourceFile, { line, character: column }, sourceText);
    t.regex(JSON.stringify(hover), pattern, `${token} on line ${line}`);
  };

  hoverWord(2, "bankcross", /bankcross/i);
  hoverWord(2, "full", /\*\*full\*\*/);
  hoverWord(3, "dp", /\*\*dp\*\*/);
  hoverWord(3, "ram", /direct-page|dp/i);
  hoverWord(4, "spc700-inline", /spc700-inline/);
  hoverWord(5, "nested", /\*\*nested\*\*/);
  hoverWord(5, "on", /nested/i);
  hoverWord(6, "off", /base off/);
  hoverWord(7, "ltr", /\*\*ltr\*\*/);
  hoverWord(8, "nspc", /\*\*nspc\*\*/);
  hoverWord(9, "execute", /\*\*execute\*\*/);
  hoverWord(10, "extends", /\*\*extends\*\*/);
  hoverWord(11, "align", /\*\*align\*\*/);
  hoverWord(12, "disable", /\*\*disable\*\*/);
  hoverWord(13, "on", /\.smart on/);
});

test("project outline groups the include DAG under entry points and lists orphans", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "snes-asm-project-outline-"));
  const main = path.join(directory, "main.asm");
  const child = path.join(directory, "child.asm");
  const shared = path.join(directory, "shared.asm");
  const other = path.join(directory, "other.asm");
  const orphan = path.join(directory, "orphan.asm");
  fs.writeFileSync(main, 'incsrc "child.asm"\nincsrc "shared.asm"\nMainLabel:\n  nop\n');
  fs.writeFileSync(child, 'incsrc "shared.asm"\nChildLabel:\n  nop\n');
  fs.writeFileSync(shared, "SharedLabel:\n  nop\n");
  fs.writeFileSync(other, "OtherLabel:\n  nop\n");
  fs.writeFileSync(orphan, "OrphanLabel:\n  nop\n");

  try {
    const index = new WorkspaceIndex(
      snesWorkspaceIndexOptions({ entryPoints: [main, other], includePaths: [directory] }),
    );
    index.reindex();
    index.openDocument(orphan, "OrphanLabel:\n  nop\n");

    const outline = projectOutlineFor(index);
    t.deepEqual(
      outline.map((node) => node.kind),
      ["entry", "entry", "orphanGroup"],
    );
    t.is(outline[0]?.label, "Entry: main.asm");
    t.is(outline[1]?.label, "Entry: other.asm");
    t.is(outline[2]?.label, "Orphans");

    const mainFile = outline[0]?.children?.[0];
    t.is(mainFile?.kind, "file");
    t.is(mainFile?.label, "main.asm");
    const included = mainFile?.children ?? [];
    t.true(included.some((node) => node.label === "child.asm" && node.kind === "file"));
    t.true(included.some((node) => node.label === "shared.asm" && node.kind === "include"));

    const childNode = included.find((node) => node.label === "child.asm");
    t.true(
      (childNode?.children ?? []).some(
        (node) => node.label === "shared.asm" && node.kind === "file",
      ),
    );

    t.true((outline[2]?.children ?? []).some((node) => node.label === "orphan.asm"));
    t.false(JSON.stringify(outline).includes("MainLabel"));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("module analysis snapshots retain section identity and cannot hydrate an absolute workspace", (t) => {
  const options = snesWorkspaceIndexOptions({ module: { id: "analysis" } });
  const index = new WorkspaceIndex(options);
  const moduleFile = path.resolve("/virtual/module-providers.asm");
  index.openDocument(
    moduleFile,
    'section "Code"\nStart:\nnop\nsection "Data",data\nData:\ndl Start\n',
  );
  index.reindex();
  t.deepEqual(index.getDiagnostics(moduleFile), []);
  t.deepEqual(index.getSymbols(moduleFile).find(({ name }) => name === "Start")?.relocatable, {
    section: "Code",
    offset: 0,
  });
  const snapshot = index.snapshot();
  const hydrated = WorkspaceIndex.fromSnapshot(options, snapshot, index.overlay);
  t.deepEqual(hydrated.getSymbols(moduleFile), index.getSymbols(moduleFile));
  t.throws(
    () => WorkspaceIndex.fromSnapshot(snesWorkspaceIndexOptions(), snapshot, index.overlay),
    { message: /different environment/ },
  );
  t.throws(
    () =>
      WorkspaceIndex.fromSnapshot(
        snesWorkspaceIndexOptions({ module: { id: "another" } }),
        snapshot,
        index.overlay,
      ),
    { message: /different environment/ },
  );
  const hover = hoverFor(
    hydrated,
    moduleFile,
    { line: 1, character: 1 },
    index.getFileText(moduleFile)!,
  );
  t.regex(JSON.stringify(hover), /unlinked/);
  t.regex(JSON.stringify(documentSymbolsFor(hydrated, moduleFile)), /unlinked/);
  index.configure({ module: undefined });
  t.false(index.getSymbols(moduleFile).some((symbol) => symbol.relocatable !== undefined));
  t.true(index.getStatus().lastReindexAnalyzedRoots > 0);
});
