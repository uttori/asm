# @uttori/asm-plugin-snes

SNES/SFC assembly and analysis for the 65816, SPC700, and Super FX. Includes cartridge mapping,
SNES directives, thin asset-format registration, evidence importers, and conservative source export.

## Install

Requires Node.js 26 or newer. Exposes ESM JavaScript and TypeScript declarations.

```sh
npm install @uttori/asm-core @uttori/asm-plugin-snes
```

## Usage

```js
import { Assembler } from "@uttori/asm-core";
import { createSnesAssemblerEnvironment, SNES_TARGET_ID } from "@uttori/asm-plugin-snes";

const assembler = new Assembler({
  environment: await createSnesAssemblerEnvironment(),
  target: SNES_TARGET_ID,
});
try {
  assembler.assembleSource("lorom\norg $008000\nsei", "main.asm");
  console.log(assembler.getBinaryOutput()); // Uint8Array [0x78]
} finally {
  assembler.dispose();
}
```

The `@uttori/asm-cli` package uses this plugin by default. To configure it explicitly, put this in
`uttori-asm.config.json`:

```json
{
  "plugins": [{ "module": "@uttori/asm-plugin-snes" }],
  "target": "snes.sfc",
  "architecture": "snes.65816"
}
```

`targetOptions` controls checksums and target behavior. Choose mapper and instruction widths
explicitly when source or evidence is ambiguous. Asar compatibility is partial. Unsupported syntax
and accepted no-op directives are listed in the manual. ROMs and emulator binaries are not included.

## Asset includes in exported source

An exported source project can keep its converted assets through reanalysis and
source export by placing `asset-includes.json` beside `main.asm`. Each entry owns
an exact half-open ROM file-offset span and the bank directive emitted there:

```json
{
  "version": 1,
  "entries": [
    {
      "start": 532224,
      "end": 532254,
      "directive": "includeAsset(\"../assets/palettes/rom-palettes.json\", \"som.palette.bgr555\", palette: \"C81F00\")"
    }
  ]
}
```

The optional `requirements` array makes codec admission mandatory for ROM bindings
of a declared structure. For example:

```json
"requirements": [
  { "structure": "BossPaletteWord", "format": "som.palette.bgr555" },
  { "structure": "RoomTriggerWord", "format": "som.room", "options": { "section": "triggers" } }
]
```

Prepare checks the complete physical range of every matching binding before
emitting source. Missing bytes, a different codec, or a different literal section
option fail with the owner name and missing ROM offset. Adjacent includes and
larger shared owners remain valid. RAM bindings are excluded. This validation runs
in both the CLI and the editor regeneration process; successful ROM equality alone
does not satisfy the codec requirement.

List a reviewed native owner in `typedBindings` on its structure's requirement
with `binding`, `start` and `end`. The name and half-open ROM file interval must
match the struct map. Prepare verifies that typed source covers that entire
interval once. The other bindings continue to use the required codec.

The exporter splits raw spans at these bounds and replaces complete non-code
spans. It rejects overlaps, code, typed-header splits and interior source labels.
The asset source path is relative to the generated bank file. Pure generation snapshots
the map as a tracked recipe and preserves an existing
`uttori-asm.config.json`, including custom asset plugin registrations. The build configuration is
also a tracked input. Recipe edits produce a new generation for native Git merging. Keep each
entry's end offset aligned with the bytes the asset plugin emits; verify the full
ROM after editing an asset or its map entry.

Keep asset descriptions in native analysis `comments` records anchored to the
entry's `start` in `rom.file`, and asset symbols in native `labels` records with
`analysisEntryPoint: false`. The exporter renders these before the asset include
on every regeneration. Comments or labels added only to generated bank assembly
are not generating inputs and will be lost when that source is replaced.

### Tagged records

Use one shared layout JSON for streams whose stored tag selects variable-width fields.
The source label and include own one contiguous range with an exact byte budget.

```asm
EventCommands:
  includeAsset("../assets/events/example.json", "uttori.data.tagged-records", layout: "../assets/events/commands.layout.json", byteLength: 4)
```

The layout JSON has `kind: "tagged-record-layout"`, `version: 1`, a `tag` scalar
format, and `variants`. Each variant has a `name`, a nonempty `tags` array, and ordered
`fields`. A tag range uses inclusive `first` and `last`. Omit `last` for one exact tag.
Each field has a `name`, a `scalar` format, and one of these shapes.

| `kind`       | Additional fields                                                                     |
| ------------ | ------------------------------------------------------------------------------------- |
| `scalar`     | One integer                                                                           |
| `fixed`      | `count` gives the number of elements                                                  |
| `counted`    | `countField` names an earlier unsigned scalar and `maxCount` limits the element count |
| `terminated` | `terminator` gives the stored marker and `maxCount` limits the payload count          |

Scalar formats specify `width` in bytes (1-4) and `endian` as `little` or `big`.
`signed` enables two's complement for fields. Tags are unsigned. An optional field
`when` specifies an earlier scalar by `field` and an array of inclusive `ranges`.
Selectors and counts are unconditional fields of the same variant.

An instance JSON uses `kind: "tagged-records"`, `version: 1`, and a `records` array.
Each record stores its exact numeric `tag` and a `fields` object with the active field
values. Array fields omit the terminator, which the encoder writes at the end.
For example, a layout with a three-byte SetStory and a one-byte End can assemble this instance.

```json
{
  "kind": "tagged-records",
  "version": 1,
  "id": "ExampleEvent",
  "records": [
    { "id": "setStory", "tag": 48, "fields": { "selector": 87, "value": 0 } },
    { "tag": 0, "fields": {} }
  ]
}
```

An optional `id` on the owner and each record gives fields stable debug names such as
`ExampleEvent.setStory.fields.value`. Records without IDs use their zero-based index.
Use an explicit record ID for any field referenced from assembly.

```asm
EventCommands:
  includeAsset("../assets/events/example.json", "uttori.data.tagged-records",
    layout: "../assets/events/commands.layout.json", byteLength: 4,
    bind: { "ExampleEvent.setStory.fields.value": AfterEvent - EventCommands })
AfterEvent:
```

Each binding replaces one numeric baseline value in the output. Its assembly expression
can use forward references. The scalar's width, signedness and byte order bound the result.
Tags, counts, condition selectors, arrays and inactive fields cannot be bound. A binding
requires an untransformed output so its bytes stay at the declared offset. The debug map
records the expression and exact emitted extent.

`symbols` gives ordinary assembler names to the complete asset (`"$"`), a named
record, or an active field. The addresses and `sizeof()` come from the realized
layout, including for a zero-length active array. Record selectors use explicit IDs
so an edit can move the record while keeping its references intact.

```asm
  includeAsset("../assets/events/example.json", "uttori.data.tagged-records",
    layout: "../assets/events/commands.layout.json", byteLength: 4,
    symbols: { Commands: "$", SetStory: "ExampleEvent.setStory",
               StoryValue: "ExampleEvent.setStory.fields.value" })
  dl SetStory, StoryValue
  db sizeof(Commands), sizeof(SetStory)
```

Use distinct symbol names for each inclusion of an asset. Symbol selectors refer to
untransformed output and require an active, named region. Forward references use the
usual assembler and linker rules. The debug map keeps each selected region ID and its
offset and size relative to the containing asset.

Go to Definition opens a tagged symbol's JSON asset at the named record or field.
Find References and Rename use the symbol's declaration in the assembly source.

For regeneration, put the symbol option in the corresponding `asset-includes.json`
directive and keep native labels at their reviewed ROM addresses. A matching
asset symbol carries each label inside the asset, including aliases at the same
offset. Prepare checks that every carried label resolves to its original byte
offset and that the owner has the expected extent.

`decodeTaggedRecords` in `@uttori/asm-assets/data` takes an explicit start and exclusive
end. It returns record and field byte extents. An unknown tag or incomplete record
leaves that record and the rest of the owner opaque. An instance can carry those
bytes in `opaqueTail` so that reassembly preserves the original range. An opaque tail
still needs separate evidence before it can be treated as understood data.

`decodeTaggedRecordViews` accepts several independently proved roots inside one physical
owner. Each root has a stable ID and its own exclusive end. The result keeps each decode
and opaque tail separately, deduplicates records with equal physical extents, and reports
overlapping record boundaries as competing interpretations. These views are read-only:
choose one source owner for emission, keep shared-tail entries as symbols into it, and
resolve overlaps from reader evidence before treating their bytes as understood data.

## Documentation and support

[SNES manual](https://github.com/uttori/asm/blob/master/packages/plugin-snes/MANUAL.md) ·
[Analysis heuristics](https://github.com/uttori/asm/blob/master/packages/plugin-snes/ANALYSIS.md) ·
[Instruction structure references](https://github.com/uttori/asm/blob/master/packages/plugin-snes/INSTRUCTION_USES.md) ·
[Analysis workflow](https://github.com/uttori/asm/blob/master/packages/cli/GUIDE.md#analysis-projects) ·
[Configuration](https://github.com/uttori/asm/blob/master/packages/plugin-loader-node/CONFIGURATION.md).

[Report an issue](https://github.com/uttori/asm/issues). Licensed under
[MIT](https://github.com/uttori/asm/blob/master/LICENSE).

Generated `dataStruct` declarations and `dataStructs` rows occupy one line when the complete record fits within `structInlineWidth` columns, including indentation. Set this field in the `@uttori/asm-plugin-snes` plugin's `options` in `uttori-asm.config.json`. It defaults to 100 and accepts nonnegative integers. Zero keeps every record expanded. Entry captions stay above the record and field descriptions stay with their fields.

Pure-renderer callers can override `structInlineWidth` on `exportSnes65816Source`. The separate `structLineWidth` option controls how expanded arrays wrap (default 100, minimum 40).

Generated assembly comments wrap at whitespace by default, at **100 columns including indentation and `; `**. Set `commentLineWidth` (integer, at least 20) or CLI `--comment-line-width 80` to change the width; set `wrapComments: false` or CLI `--no-wrap-comments` to disable comment wrapping. Oversized inline comments move above their code. Existing paragraph boundaries, quoted semicolons, and complete words/URLs are preserved; indivisible tokens can exceed the preferred width. Formatting changes source layout and debug-map line numbers without changing emitted ROM bytes.

Reviewed scalar constants can be declared in `struct-map.json` alongside layouts:

```json
"constants": [
  { "name": "LZ_COPY_TOKEN_FLAG", "value": 128,
    "description": "Token bit 7 selects a backward reference." }
]
```

Values are exact unsigned 24-bit integers; names share the layout/binding namespace.
`structs.asm` emits each declaration with its description. An `instructionUses` entry
can select the constant through `operand` or combine it with layout expressions.
Substitution remains instruction-specific and byte/value guarded; equal literals at
other instructions are unaffected. `REP`/`SEP` status masks are supported; other
signature opcodes are not. Constants have no size, fields, or storage ownership.

## Typed assembly entry points

The shipped 65816, SPC700, SuperFX and Cx4 encoders consume target-owned operand trees for sizing and emission. Public `Arch65816`, `ArchSPC700` and `ArchSuperFX` word-array entries parse the same grammar and call those typed implementations. Old private word encoders, operand classifiers and string-expansion helpers have been removed. Plugin API v2 requires `operandGrammar` and `createTypedEncoder`; directive contributions require parsed, validated payloads. Numeric and reference values stay in stage-owned resolution frames.

### Hitachi Cx4

`arch cx4` assembles little-endian HG51B instruction words inside the active cartridge mapping. For example, `LD A,#$11`, `ADD A,#$03`, `ST R0,A` and `HALT` encode the eight bytes `11 64 03 84 60 E0 00 FC`. Use `R0` through `R15` for general-purpose registers and `REG($xx)` for a seven-bit register selector. The operand of `JMP` or `JSR` is the eight-bit target word within a program bank. `FAR` selects the bank in P, as in `JSR EQ,FAR,$20`. Capture exports preserve reserved words and alternate encodings with `dw`.
