import { test } from "../../../tests/ava-helper.js";
import { encodeSomDialogueCommand } from "../src/secret-of-mana/som-dialogue-command.js";
import {
  convertSomDialogueScript,
  decodeSomDialogue,
  encodeSomDialogue,
  expandSomDialogue,
  exportSomDialogueScript,
  packSomDialogueScript,
  previewSomDialogue,
  readSomDialogueDictionary,
  readSomDialogueScriptLayout,
  type SomDialogueScriptLayout,
} from "../src/secret-of-mana/som-dialogue.js";

/** Distinct synthetic pairs expose both code ranges and their shared dictionary indices. */
function fixture() {
  const bytes = new Uint8Array(122);
  for (let i = 0; i < 61; i++) {
    bytes[i * 2] = 0x81 + (i % 26);
    bytes[i * 2 + 1] = 0x80;
  }
  bytes.set([0x81, 0x81], 0);
  return { bytes, dictionary: readSomDialogueDictionary(bytes) };
}

function textInput(text: string) {
  return { mediaType: "text/plain", bytes: new TextEncoder().encode(text) };
}

test("legacy Japanese spans preserve shifts, shifted zeroes and fixed field boundaries", (t) => {
  const { bytes } = fixture();
  const layout: SomDialogueScriptLayout = {
    format: "som-dialogue-script",
    version: 1,
    dictionaryHex: Buffer.from(bytes).toString("hex"),
    segments: [
      { kind: "text", encoding: "legacy-japanese", nativeHex: "b86d00e482", lineColumns: 4 },
      { kind: "raw", nativeHex: "00" },
      { kind: "text", nativeHex: "81" },
    ],
  };
  const source = String.raw`\xB8\x6D\x00\xE4\x82{raw:0}a`;
  t.is(exportSomDialogueScript(layout), source);
  const exact = packSomDialogueScript(textInput(source).bytes, layout);
  t.deepEqual(exact.bytes, Uint8Array.of(0xb8, 0x6d, 0, 0xe4, 0x82, 0, 0x81));
  t.true(exact.nativePreserved);
  const edited = packSomDialogueScript(textInput(source.replace("B8", "B9")).bytes, layout);
  t.is(edited.bytes[0], 0xb9);
  t.false(edited.nativePreserved);
  t.is(edited.segments[1].offset, 5);

  for (const [edit, message] of [
    [String.raw`\xB8\x6F\x00\xE4\x82`, /truncated/i],
    [String.raw`\xB8\x00\x82`, /controls/i],
    [String.raw`\xB8\x82`, /exact 5-byte/],
    [String.raw`\xB8 \x82`, /byte escapes/],
    [String.raw`\xB8\x82\x82\x82\x82`, /glyph columns/],
  ] as const) {
    t.throws(() => packSomDialogueScript(textInput(edit + "{raw:0}a").bytes, layout), { message });
  }
});

test("mixed dialogue and credits retain separate fonts, controls and fixed byte budgets", (t) => {
  const { bytes } = fixture();
  const layout: SomDialogueScriptLayout = {
    format: "som-dialogue-script",
    version: 1,
    dictionaryHex: Buffer.from(bytes).toString("hex"),
    segments: [
      { kind: "raw", nativeHex: "50" },
      { kind: "text", nativeHex: "81" },
      { kind: "raw", nativeHex: "517d" },
      { kind: "text", encoding: "credits", nativeHex: "4120422e7f5a" },
      { kind: "raw", nativeHex: "7e00" },
    ],
  };
  const original = Uint8Array.of(
    0x50,
    0x81,
    0x51,
    0x7d,
    0x41,
    0x20,
    0x42,
    0x2e,
    0x7f,
    0x5a,
    0x7e,
    0,
  );
  const source = exportSomDialogueScript(layout);
  t.is(source, "{raw:0}a{raw:1}A B.\nZ{raw:2}\n");
  t.deepEqual(packSomDialogueScript(textInput(source).bytes, layout).bytes, original);
  const edited = packSomDialogueScript(textInput(source.replace("A B.", "C D.")).bytes, layout);
  t.deepEqual(edited.bytes.slice(0, 4), original.slice(0, 4));
  t.deepEqual(edited.bytes.slice(8), original.slice(8));
  t.is(Buffer.from(edited.bytes.slice(4, 8)).toString("ascii"), "C D.");
  t.throws(() => packSomDialogueScript(textInput(source.replace("A B.", "A")).bytes, layout), {
    message: /exact/,
  });
  for (const invalid of ["a", "1", "{", "~", "|", "\\x41"]) {
    t.throws(() => packSomDialogueScript(textInput(source.replace("A B.", invalid)).bytes, layout));
  }
  for (const nativeHex of ["7c", "7d", "7e", "80", "31", "61"]) {
    t.throws(() =>
      readSomDialogueScriptLayout({
        ...layout,
        segments: [{ kind: "text", encoding: "credits", nativeHex }],
      }),
    );
  }
  t.throws(() =>
    readSomDialogueScriptLayout({
      ...layout,
      segments: [{ kind: "raw", encoding: "credits", nativeHex: "41" }],
    }),
  );
  t.throws(() =>
    readSomDialogueScriptLayout({
      ...layout,
      segments: [{ kind: "text", encoding: "credits", literal: true, nativeHex: "41" }],
    }),
  );
  t.throws(
    () =>
      readSomDialogueScriptLayout({
        ...layout,
        segments: [
          {
            kind: "text",
            encoding: "credits",
            initialColumn: 31,
            lineColumns: 32,
            nativeHex: "4142",
          },
        ],
      }),
    { message: /tile row/ },
  );
});

test("SoM DTE expands every valid code and retains overlapping original aliases", (t) => {
  const { dictionary } = fixture();
  for (let code = 0x60; code <= 0xff; code++) {
    if (code > 0x7e && code < 0xd3) {
      continue;
    }
    const index = code <= 0x7e ? code - 0x60 : code - 0xc3;
    t.deepEqual([...expandSomDialogue(Uint8Array.of(code), dictionary)], [...dictionary[index]]);
  }
  for (const original of [
    Uint8Array.of(0x70),
    Uint8Array.of(0xd3),
    Uint8Array.from(dictionary[16]),
  ]) {
    const text = decodeSomDialogue(original, dictionary);
    const encoded = encodeSomDialogue(text, dictionary, { original });
    t.deepEqual(encoded, original);
    t.not(encoded, original);
  }
  t.throws(() => readSomDialogueDictionary(new Uint8Array(120)), { message: /61 pairs/ });
  const distinct = fixture().bytes;
  distinct.set([0x80, 0xa3], 29 * 2);
  t.deepEqual(encodeSomDialogue(" I", readSomDialogueDictionary(distinct)), Uint8Array.of(0xe0));
});

test("variable script packing records moved commands while fixed includes retain their byte budgets", (t) => {
  const { bytes } = fixture();
  const layout: SomDialogueScriptLayout = {
    format: "som-dialogue-script",
    version: 1,
    dictionaryHex: Buffer.from(bytes).toString("hex"),
    segments: [
      { kind: "raw", nativeHex: "50", commands: [{ offset: 0, token: "${openDialogue}" }] },
      { kind: "text", nativeHex: "81" },
      { kind: "raw", nativeHex: "280000", commands: [{ offset: 0, token: "${wait}" }] },
    ],
  };
  const source = new TextEncoder().encode("${openDialogue}bbbb${wait:6}{raw:1:0}\n");
  t.throws(() => packSomDialogueScript(source, layout), { message: /cannot fit/ });
  const packed = packSomDialogueScript(source, layout, "variable");
  t.deepEqual(packed.bytes, Uint8Array.of(0x50, 0x82, 0x82, 0x82, 0x82, 0x28, 6, 0));
  t.deepEqual(
    packed.segments.map((s) => [s.originalOffset, s.offset, s.length, s.preserved]),
    [
      [0, 0, 1, true],
      [1, 1, 4, false],
      [2, 5, 3, false],
    ],
  );
  t.false(packed.fixedFieldOffsets);
  t.false(packed.nativePreserved);
  const resources = {
    layout: {
      mediaType: "application/json",
      bytes: new TextEncoder().encode(JSON.stringify(layout)),
    },
  };
  t.throws(
    () =>
      convertSomDialogueScript(
        { mediaType: "text/plain", bytes: source },
        { layout: "layout", sizing: "variable" },
        resources,
      ),
    { message: /cannot fit/ },
  );
});

test("variable packing preserves unchanged native aliases and enforces command ownership", (t) => {
  const { bytes } = fixture();
  const layout: SomDialogueScriptLayout = {
    format: "som-dialogue-script",
    version: 1,
    dictionaryHex: Buffer.from(bytes).toString("hex"),
    segments: [
      { kind: "text", nativeHex: "d3" },
      {
        kind: "raw",
        nativeHex: "5700",
        commands: [{ offset: 0, token: "${boy}", editable: false }],
      },
    ],
  };
  const source = new TextEncoder().encode(exportSomDialogueScript(layout));
  const packed = packSomDialogueScript(source, layout, "variable");
  t.deepEqual(packed.bytes, Uint8Array.of(0xd3, 0x57, 0));
  t.true(packed.nativePreserved);
  t.true(packed.segments.every((segment) => segment.preserved));
  t.throws(
    () => packSomDialogueScript(new TextEncoder().encode("aq ${girl}\n"), layout, "variable"),
    { message: /read-only/ },
  );
  t.throws(
    () => packSomDialogueScript(new TextEncoder().encode("aq ${wait}\n"), layout, "variable"),
    { message: /family or width/ },
  );
});

test("variable packing retains empty text boundaries and rejects a packed bank overflow", (t) => {
  const { bytes } = fixture();
  const dictionaryHex = Buffer.from(bytes).toString("hex");
  const layout: SomDialogueScriptLayout = {
    format: "som-dialogue-script",
    version: 1,
    dictionaryHex,
    segments: [
      { kind: "raw", nativeHex: "50" },
      { kind: "text", nativeHex: "81" },
      { kind: "raw", nativeHex: "00" },
    ],
  };
  const empty = packSomDialogueScript(
    new TextEncoder().encode("{raw:0}{raw:1}\n"),
    layout,
    "variable",
  );
  t.deepEqual(empty.bytes, Uint8Array.of(0x50, 0));
  t.deepEqual(
    empty.segments.map((s) => [s.offset, s.length]),
    [
      [0, 1],
      [1, 0],
      [1, 1],
    ],
  );
  const segments: SomDialogueScriptLayout["segments"][number][] = [];
  let source = "";
  for (let index = 0; index < 17; index++) {
    segments.push({ kind: "raw", nativeHex: "50" }, { kind: "text", nativeHex: "81" });
    source += `{raw:${index}}` + "b".repeat(4096);
  }
  t.throws(
    () =>
      packSomDialogueScript(new TextEncoder().encode(source), { ...layout, segments }, "variable"),
    { message: /exceeds one ROM bank/ },
  );
});

test("SoM packing protects the second glyph when a DTE pair would straddle native capacity", (t) => {
  const { dictionary } = fixture();
  const unsafe = Uint8Array.of(0x60, 0x60);
  const preview = previewSomDialogue(unsafe, dictionary, { lineColumns: 3 });
  t.deepEqual(
    preview.lines.map((line) => line.text),
    ["aaa"],
  );
  t.deepEqual(preview.dropped, [{ byteOffset: 1, glyph: 0x81 }]);
  const safe = encodeSomDialogue("aaaa", dictionary, { lineColumns: 3 });
  t.deepEqual(safe, Uint8Array.of(0x60, 0x81, 0x81));
  t.deepEqual(
    previewSomDialogue(safe, dictionary, { lineColumns: 3 }).lines.map((line) => line.text),
    ["aaa", "a"],
  );
  t.deepEqual(previewSomDialogue(safe, dictionary, { lineColumns: 3 }).dropped, []);
  t.throws(() => encodeSomDialogue("aaaa", dictionary, { byteLength: 2, lineColumns: 3 }), {
    message: /cannot fit/,
  });
  // No-edit export keeps native identities even when a newly supplied geometry
  // exposes a historical pair boundary. The preview reports that separate issue.
  t.deepEqual(encodeSomDialogue("aaaa", dictionary, { original: unsafe, lineColumns: 3 }), unsafe);
});

test("SoM geometry follows native line breaks and an already printed prefix", (t) => {
  const { dictionary } = fixture();
  const bytes = encodeSomDialogue("aa\naa", dictionary, { lineColumns: 28, initialColumn: 27 });
  t.deepEqual(bytes, Uint8Array.of(0x81, 0x81, 0x7f, 0x60));
  const preview = previewSomDialogue(bytes, dictionary, { lineColumns: 28, initialColumn: 27 });
  t.deepEqual(
    preview.lines.map((line) => [line.text, line.initialColumn, line.ending]),
    [
      ["a", 27, "capacity"],
      ["a", 0, "line-break"],
      ["aa", 0, "end"],
    ],
  );
  t.is(preview.pixelWidth, 224);
  t.is(preview.glyphHeight, 12);
  for (const options of [
    { lineColumns: 0 },
    { lineColumns: 33 },
    { lineColumns: 1.5 },
    { lineColumns: 28, initialColumn: 28 },
    { initialColumn: 1 },
  ]) {
    t.throws(() => encodeSomDialogue("aa", dictionary, options));
  }
});

test("SoM script geometry is validated and protects fixed command offsets during edits", (t) => {
  const { bytes } = fixture();
  const layout: SomDialogueScriptLayout = {
    format: "som-dialogue-script",
    version: 1,
    dictionaryHex: Buffer.from(bytes).toString("hex"),
    segments: [
      { kind: "raw", nativeHex: "50" },
      { kind: "text", nativeHex: "818181", lineColumns: 28, initialColumn: 27 },
      { kind: "raw", nativeHex: "51" },
    ],
  };
  t.throws(
    () =>
      readSomDialogueScriptLayout({
        ...layout,
        segments: [{ kind: "raw", nativeHex: "50", lineColumns: 28 }],
      }),
    { message: /cannot carry text geometry/ },
  );
  t.throws(
    () =>
      readSomDialogueScriptLayout({
        ...layout,
        segments: [{ kind: "text", nativeHex: "81", lineColumns: 33 }],
      }),
    { message: /line capacity/ },
  );
  const source = {
    mediaType: "text/plain",
    bytes: new TextEncoder().encode("{raw:0}aaaa{raw:1}\n"),
  };
  const resources = {
    layout: {
      mediaType: "application/json",
      bytes: new TextEncoder().encode(JSON.stringify(layout)),
    },
  };
  const edited = convertSomDialogueScript(source, { layout: "layout" }, resources).outputs.script
    .bytes;
  t.deepEqual(edited, Uint8Array.of(0x50, 0x81, 0x60, 0x81, 0x51));
  t.deepEqual(
    previewSomDialogue(edited.slice(1, -1), fixture().dictionary, {
      lineColumns: 28,
      initialColumn: 27,
    }).dropped,
    [],
  );
});

test("SoM text exact-fit packing can leave pairs literal without moving the next field", (t) => {
  const { dictionary } = fixture();
  t.deepEqual(encodeSomDialogue("aaaa", dictionary), Uint8Array.of(0x60, 0x60));
  t.deepEqual(
    encodeSomDialogue("aaaa", dictionary, { byteLength: 3 }),
    Uint8Array.of(0x60, 0x81, 0x81),
  );
  t.deepEqual(
    encodeSomDialogue("aaaa", dictionary, { byteLength: 4 }),
    Uint8Array.of(0x81, 0x81, 0x81, 0x81),
  );
  for (const byteLength of [1, 5]) {
    t.throws(() => encodeSomDialogue("aaaa", dictionary, { byteLength }), {
      message: /cannot fit/,
    });
  }
  t.deepEqual(encodeSomDialogue("", dictionary), new Uint8Array());
  t.throws(() => encodeSomDialogue("a".repeat(4097), dictionary), { message: /4096-glyph/ });
  t.throws(() => encodeSomDialogue("a", dictionary, { byteLength: 4097 }), {
    message: /byte budget/,
  });
});

test("literal text protects indexed glyph cells from a compressed overlength edit", (t) => {
  const { bytes, dictionary } = fixture();
  const layout: SomDialogueScriptLayout = {
    format: "som-dialogue-script",
    version: 1,
    dictionaryHex: Buffer.from(bytes).toString("hex"),
    segments: [
      { kind: "text", nativeHex: "818181", literal: true },
      { kind: "raw", nativeHex: "00" },
    ],
  };
  const encode = (source: string) =>
    packSomDialogueScript(new TextEncoder().encode(source), layout);
  t.deepEqual(encode(exportSomDialogueScript(layout)).bytes, Uint8Array.of(0x81, 0x81, 0x81, 0));
  t.deepEqual(encode("baa{raw:0}\n").bytes, Uint8Array.of(0x82, 0x81, 0x81, 0));
  // The regular stream packer can squeeze four glyphs into three bytes. An indexed
  // table must reject that edit even though its terminator would remain in place.
  t.is(encodeSomDialogue("aaaa", dictionary, { byteLength: 3 }).length, 3);
  for (const source of ["aaaa{raw:0}\n", "aa{raw:0}\n"]) {
    t.throws(() => encode(source), { message: /exact 3-byte glyph cells/ });
  }
  for (const segment of [
    { kind: "text", nativeHex: "60", literal: true },
    { kind: "raw", nativeHex: "00", literal: true },
    { kind: "text", nativeHex: "81", literal: "yes" },
  ]) {
    t.throws(() => readSomDialogueScriptLayout({ ...layout, segments: [segment] }));
  }
  t.throws(
    () => encodeSomDialogue("aa", dictionary, { original: Uint8Array.of(0x60), literal: true }),
    { message: /uncompressed native glyphs/ },
  );
  t.throws(
    () => packSomDialogueScript(new TextEncoder().encode("aaaa{raw:0}\n"), layout, "variable"),
    { message: /exact 3-byte glyph cells/ },
  );
  t.deepEqual(
    encodeSomDialogue("\\xCB\\xCC", dictionary, { literal: true, byteLength: 2 }),
    Uint8Array.of(0xcb, 0xcc),
  );
});

test("SoM ASCII preserves line breaks and unresolved glyphs without accepting event commands", (t) => {
  const { dictionary } = fixture();
  const bytes = Uint8Array.of(0x9b, 0x81, 0xb5, 0xbf, 0x7f, 0xc3, 0xcc);
  t.is(decodeSomDialogue(bytes, dictionary), "Aa0.\n\\xC3\\xCC");
  t.deepEqual(encodeSomDialogue("Aa0.\n\\xC3\\xCC", dictionary), bytes);
  for (const byte of [0, 0x53, 0x5f]) {
    t.throws(() => decodeSomDialogue(Uint8Array.of(byte), dictionary), {
      message: /outside a text span/,
    });
  }
  for (const text of ["é", '"', "\\x53", "\\xD3", "\\n"]) {
    t.throws(() => encodeSomDialogue(text, dictionary));
  }
});

test("ASCII script editing preserves raw command blocks and exact byte identities", (t) => {
  const { bytes } = fixture();
  const layout: SomDialogueScriptLayout = {
    format: "som-dialogue-script",
    version: 1,
    dictionaryHex: Buffer.from(bytes).toString("hex"),
    segments: [
      { kind: "raw", nativeHex: "50" },
      { kind: "text", nativeHex: "81d3" },
      { kind: "raw", nativeHex: "280000" },
    ],
  };
  const resources = {
    layout: {
      mediaType: "application/json",
      bytes: new TextEncoder().encode(JSON.stringify(layout)),
    },
  };
  const exported = exportSomDialogueScript(layout);
  t.deepEqual(
    convertSomDialogueScript(textInput(exported), { layout: "layout" }, resources).outputs.script
      .bytes,
    Uint8Array.of(0x50, 0x81, 0xd3, 0x28, 0, 0),
  );
  t.is(
    convertSomDialogueScript(
      textInput(exported.replaceAll("\n", "\r\n")),
      { layout: "layout" },
      resources,
    ).outputs.script.metadata?.nativePreserved,
    true,
  );
  const edited = convertSomDialogueScript(
    textInput("{raw:0}aaa{raw:1}\n"),
    { layout: "layout" },
    resources,
  );
  t.deepEqual(edited.outputs.script.bytes, Uint8Array.of(0x50, 0x60, 0x81, 0x28, 0, 0));
  t.is(edited.outputs.script.metadata?.nativePreserved, false);
  for (const text of [
    "{raw:1}aaa{raw:0}\n",
    "{raw:0}a{raw:1}\n",
    "{raw:0}aaa{raw:1}\n\n",
    "{raw:0}é{raw:1}\n",
  ]) {
    t.throws(() => convertSomDialogueScript(textInput(text), { layout: "layout" }, resources));
  }
  t.throws(() =>
    readSomDialogueScriptLayout({ ...layout, segments: [{ kind: "text", nativeHex: "5f" }] }),
  );
  t.throws(() =>
    readSomDialogueScriptLayout({ ...layout, segments: [{ kind: "raw", nativeHex: "f" }] }),
  );
  t.throws(() =>
    readSomDialogueScriptLayout({
      ...layout,
      segments: [
        { kind: "raw", nativeHex: "00" },
        { kind: "raw", nativeHex: "00" },
      ],
    }),
  );
  t.throws(
    () =>
      readSomDialogueScriptLayout({
        ...layout,
        segments: [{ kind: "text", nativeHex: "60".repeat(4096) }],
      }),
    { message: /4096-glyph/ },
  );
});

test("dialogue sidecars reject malformed nested JSON before native validation", (t) => {
  const layout: SomDialogueScriptLayout = {
    format: "som-dialogue-script",
    version: 1,
    dictionaryHex: Buffer.from(fixture().bytes).toString("hex"),
    segments: [{ kind: "raw", nativeHex: "5700" }],
  };
  const malformed: unknown[] = [null, [], false, "raw", {}, { kind: "raw", nativeHex: 5700 }];
  for (const property of ["literal", "lineColumns", "initialColumn", "commands"]) {
    malformed.push({ kind: "text", nativeHex: "81", [property]: "invalid" });
  }
  for (const slot of [
    null,
    [],
    0,
    {},
    { offset: "0", token: "${boy}" },
    { offset: 0, token: 0 },
    { offset: 0, token: "${boy}", editable: 0 },
  ]) {
    malformed.push({ kind: "raw", nativeHex: "5700", commands: [slot] });
  }
  for (const segment of malformed) {
    t.throws(() => readSomDialogueScriptLayout({ ...layout, segments: [segment] }), {
      message: /Invalid SoM dialogue-script layout/,
    });
  }
  // Correct field types still require integer offsets and agreement with the original bytes.
  for (const offset of [-1, 0.5, NaN, Infinity, 2]) {
    t.throws(() =>
      readSomDialogueScriptLayout({
        ...layout,
        segments: [{ kind: "raw", nativeHex: "5700", commands: [{ offset, token: "${boy}" }] }],
      }),
    );
  }
});

test("dialogue native hex accepts complete byte pairs and rejects whitespace and oversized inputs", (t) => {
  const layout: SomDialogueScriptLayout = {
    format: "som-dialogue-script",
    version: 1,
    dictionaryHex: Buffer.from(fixture().bytes).toString("hex").toUpperCase(),
    segments: [{ kind: "text", nativeHex: "aBcD" }],
  };
  t.is(readSomDialogueScriptLayout(layout), layout);
  for (const nativeHex of ["0", "0g", "00\n", " 00", "00 00", "00".repeat(4097)]) {
    t.throws(
      () =>
        readSomDialogueScriptLayout({
          ...layout,
          segments: [{ kind: "raw", nativeHex }],
        }),
      { message: /Invalid or oversized native dialogue hex/ },
    );
  }
});

test("named dialogue commands distinguish runtime party names from input and timed waits", (t) => {
  t.deepEqual(encodeSomDialogueCommand("${boy}").bytes, Uint8Array.of(0x57, 0));
  t.deepEqual(encodeSomDialogueCommand("${girl}").bytes, Uint8Array.of(0x57, 1));
  t.deepEqual(encodeSomDialogueCommand("${sprite}").bytes, Uint8Array.of(0x57, 2));
  t.deepEqual(encodeSomDialogueCommand("${wait}").bytes, Uint8Array.of(0x28, 0));
  t.deepEqual(encodeSomDialogueCommand("${wait:255}").bytes, Uint8Array.of(0x28, 255));
  for (const token of [
    "${wait:-1}",
    "${wait:256}",
    "${wait:3.5}",
    "${wait:01}",
    "${enemy}",
    "boy",
  ]) {
    t.throws(() => encodeSomDialogueCommand(token));
  }
});

test("menu headings carry an absolute glyph column and the end of the copied string", (t) => {
  const layout: SomDialogueScriptLayout = {
    format: "som-dialogue-script",
    version: 1,
    dictionaryHex: Buffer.from(fixture().bytes).toString("hex"),
    segments: [
      { kind: "text", nativeHex: "8181" },
      {
        kind: "raw",
        nativeHex: "5c1200",
        commands: [
          { offset: 0, token: "${column:18}" },
          { offset: 2, token: "${end}" },
        ],
      },
    ],
  };
  const source = exportSomDialogueScript(layout);
  t.is(source, "aa${column:18}${end}\n");
  const pack = (text: string) => packSomDialogueScript(textInput(text).bytes, layout).bytes;
  t.deepEqual(pack(source.replace("18", "255")), Uint8Array.of(0x81, 0x81, 0x5c, 0xff, 0));
  t.throws(() => pack(source.replace("18", "256")));
  t.throws(() => pack(source.replace("column", "wait")));
  t.throws(() => pack(source.replace("end", "openDialogue")));
});

test("reviewed name and wait slots are editable while opaque commands and field offsets stay exact", (t) => {
  const { bytes } = fixture();
  const layout: SomDialogueScriptLayout = {
    format: "som-dialogue-script",
    version: 1,
    dictionaryHex: Buffer.from(bytes).toString("hex"),
    segments: [
      {
        kind: "raw",
        nativeHex: "06505700",
        commands: [
          { offset: 1, token: "${openDialogue}" },
          { offset: 2, token: "${boy}" },
        ],
      },
      { kind: "text", nativeHex: "81d3" },
      { kind: "raw", nativeHex: "280000", commands: [{ offset: 0, token: "${wait}" }] },
    ],
  };
  const resources = {
    layout: {
      mediaType: "application/json",
      bytes: new TextEncoder().encode(JSON.stringify(layout)),
    },
  };
  const convert = (text: string) =>
    convertSomDialogueScript(
      { mediaType: "text/plain", bytes: new TextEncoder().encode(text) },
      { layout: "layout" },
      resources,
    ).outputs.script;
  const exported = exportSomDialogueScript(layout);
  t.is(exported, "{raw:0:0}${openDialogue}${boy}aq ${wait}{raw:1:0}\n");
  const original = Uint8Array.of(6, 0x50, 0x57, 0, 0x81, 0xd3, 0x28, 0, 0);
  t.deepEqual(convert(exported).bytes, original);
  t.is(convert(exported).metadata?.nativePreserved, true);
  const edited = convert(exported.replace("${boy}", "${girl}").replace("${wait}", "${wait:6}"));
  t.deepEqual(edited.bytes, Uint8Array.of(6, 0x50, 0x57, 1, 0x81, 0xd3, 0x28, 6, 0));
  t.is(edited.metadata?.nativePreserved, false);
  t.deepEqual(convert("{raw:0}aq {raw:1}\n").bytes, original);
  for (const value of [
    exported.replace("${boy}", "${wait:2}"),
    exported.replace("${wait}", "${boy}"),
    exported.replace("{raw:1:0}", ""),
    exported.replace("aq ", "a${boy}q "),
  ]) {
    t.throws(() => convert(value));
  }
});

test("fixed text exposes reviewed storage anchors through original and edited packing", (t) => {
  const { bytes } = fixture();
  const layout: SomDialogueScriptLayout = {
    format: "som-dialogue-script",
    version: 1,
    dictionaryHex: Buffer.from(bytes).toString("hex"),
    segments: [
      { kind: "text", nativeHex: "8181", literal: true },
      { kind: "raw", nativeHex: "00" },
    ],
    anchors: { secondGlyph: 1, terminator: 2 },
  };
  const convert = (text: string) =>
    convertSomDialogueScript(
      { mediaType: "text/plain", bytes: new TextEncoder().encode(text) },
      { layout: "layout" },
      {
        layout: {
          mediaType: "application/json",
          bytes: new TextEncoder().encode(JSON.stringify(layout)),
        },
      },
    ).outputs.script;
  const regions = [
    { reference: "secondGlyph", offset: 1, size: 1 },
    { reference: "terminator", offset: 2, size: 1 },
  ];
  t.deepEqual(convert("aa{raw:0}\n").regions, regions);
  const edited = convert("ab{raw:0}\n");
  t.deepEqual(edited.regions, regions);
  t.deepEqual(edited.bytes, Uint8Array.of(0x81, 0x82, 0));
  for (const anchors of [
    { overrun: 3 },
    { fractional: 1.5 },
    { "bad name": 1 },
    { negative: -1 },
  ]) {
    t.throws(() => readSomDialogueScriptLayout({ ...layout, anchors }), { message: /anchor/ });
  }
});

test("command slots cannot reinterpret text, mismatch native bytes or bypass a read-only policy", (t) => {
  const { bytes } = fixture();
  const layout: SomDialogueScriptLayout = {
    format: "som-dialogue-script",
    version: 1,
    dictionaryHex: Buffer.from(bytes).toString("hex"),
    segments: [
      {
        kind: "raw",
        nativeHex: "5700",
        commands: [{ offset: 0, token: "${boy}", editable: false }],
      },
    ],
  };
  const resources = {
    layout: {
      mediaType: "application/json",
      bytes: new TextEncoder().encode(JSON.stringify(layout)),
    },
  };
  t.throws(
    () =>
      convertSomDialogueScript(
        { mediaType: "text/plain", bytes: new TextEncoder().encode("${girl}\n") },
        { layout: "layout" },
        resources,
      ),
    { message: /read-only/ },
  );
  for (const segment of [
    { kind: "text", nativeHex: "8181", commands: [{ offset: 0, token: "${boy}" }] },
    { kind: "raw", nativeHex: "5700", commands: [{ offset: 0, token: "${girl}" }] },
    {
      kind: "raw",
      nativeHex: "570050",
      commands: [
        { offset: 0, token: "${boy}" },
        { offset: 1, token: "${openDialogue}" },
      ],
    },
    { kind: "raw", nativeHex: "5700", commands: [{ offset: 0, token: "${boy}", editable: "yes" }] },
  ]) {
    t.throws(() => readSomDialogueScriptLayout({ ...layout, segments: [segment] }));
  }
});
