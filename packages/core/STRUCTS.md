# Typed structs and named ROM data

Typed fields let one struct definition describe both member addresses and how to encode
record values. `dataStruct` emits one complete named record. `dataStructs` emits a sequence
of explicitly indexed records. These are Uttori extensions. Existing Asar `struct`,
`skip`, `extends`, `endstruct align`, member expressions, `sizeof()` and `objectsize()`
remain available and keep their existing address/stride behavior.

## Start with a complete example

```asm
hirom

; Definitions reserve offsets only. They do not emit bytes or move the ROM cursor.
struct MapOffsets $CD0004
  .offset: dw
endstruct count 1023 firstindex 1

org $CD0006
MapOffsetData:
  dataStructs MapOffsets
    [1] = { offset = $0804 }
    [2] = { offset = $080B }
    [3] = { offset = $085C }
    [4] = { offset = $0864 }
  endDataStructs
```

The example emits eight bytes: `04 08 0B 08 5C 08 64 08`. `[1]` is a logical map ID,
not the zero-based position of a row in the source. Its address is `$CD0004 + 1 * 2`,
or `$CD0006`. Each initializer checks its expected address before writing. Do not change
the biased struct base to the physical first entry. That would move every indexed reference.

The example initializes a subset of the declared 1023 records. Bounds describe which IDs
are valid. They do not require a block to initialize the entire binding. A block may start
at any valid index, but subsequent rows must increase by exactly one.

## Declare fields

| Declaration inside a struct | Meaning                         | Initializer value       |
| --------------------------- | ------------------------------- | ----------------------- |
| `.flags: db`                | One unsigned 8-bit integer      | `$80`                   |
| `.hp: dw`                   | One unsigned 16-bit integer     | `$1234`                 |
| `.address: dl`              | One unsigned 24-bit integer     | `$C08000`               |
| `.mask: dd`                 | One unsigned 32-bit integer     | `$FFFFFFFF`             |
| `.palette: dw[3]`           | Three 16-bit integers           | `[$001F, $03E0, $7C00]` |
| `.unknown: db[2]`           | Two explicit bytes              | `[$AB, $CD]`            |
| `.legacy: skip 2`           | Existing opaque two-byte member | `[$AB, $CD]`            |

All scalar encodings are little-endian. Arrays are contiguous and use their element width.
`db[1]` is still an array and requires `[value]`, not a scalar. Field names retain their
case-sensitive struct spelling. Directive and type keywords are case-insensitive.

Array lengths must be positive integers known when the definition is processed. A typed
field and an initialized record are limited to 65536 bytes. Initializers accept unsigned
integers only: for all-one bits, use `$FF`, `$FFFF`, etc., rather than `-1`. Values are not
silently truncated. Ordinary Asar `db`/`dw` directives retain their existing behavior.

Do not put default values after field types: `.hp: dw $1234` is invalid. Declare the width
in the struct and supply the value at the emission site. `skip 2` does not imply `dw`:
it remains an opaque byte array for initialization. Plain labels may alias field addresses,
but aliases are not additional storage and must not appear as initializer keys.

## Emit a named record

```asm
struct Stats $D04210
  .hp: dw
  .mp: db
  .unknown: db[2]
endstruct

org $D04210
dataStruct Stats, {
  unknown = [$AB, $CD],
  mp = 8,
  hp = 50,
}
```

This emits `32 00 08 AB CD`. Values can appear in any order. The assembler writes fields
in layout order. A trailing comma is allowed. Multiline brace literals do not need `\`
continuations. Semicolon comments work normally. Braces only gain automatic continuation
in `dataStruct` statements and indexed table rows. The legacy continuation rules remain.

Values are normal assembler expressions, including defines, function calls and forward
label references. Array elements may also contain expressions and function calls with commas.
The target struct must already be defined. Record indexes and layout sizes must be resolvable
during layout. The emitter supports addressed records: even a zero-base struct is interpreted
as an address, not as a request to instantiate a new object at the current cursor.

`dataStruct Stats[2], { ... }` writes the third record at `Stats[2]`. It does not insert an
`org`, seek, patch another address, or allocate RAM. An incorrect current address is an error.

Every storage field must be provided exactly once. Unknown names, duplicate names, missing
fields, scalar/array mismatches, wrong array lengths and out-of-range values are errors.
The whole record is validated before any of its bytes are written. There are no implicit
zero defaults and no partial-record initializer semantics.

## Tables, bounds and alignment

Declare a fixed layout once and bind it separately for each address or index range:

```asm
struct ColorCell $0
  .color: dw
endstruct

struct RoomPalette $D2F000 using ColorCell
endstruct count 8 firstindex 0
```

The binding has its own base and index range and uses the layout's fields and finalized stride.
It emits no bytes. Use the binding's name for indexed member references and `dataStructs` rows.
`using` requires a previously declared fixed struct and does not modify the source layout.

```asm
endstruct [align N] [count N] [firstindex N]
```

`align` retains Asar's size/stride rounding. `count` adds optional bounds for named
initializers. `firstindex` defaults to zero and requires `count`. It does not adjust the
struct base. Bounds do not restrict existing address expressions, so existing assembler
operands can still use biased bases or compute an address beyond the initialized range.

`dataStructs Name` / `endDataStructs` is a non-empty data-only block. Each row is
`[index] = { field = value, ... }`. Duplicate, decreasing or skipped indexes fail. Labels,
`org`, includes, conditionals, macros and nested tables cannot appear _inside_ the block.
Put a complete block inside a macro or conditional instead. To label a record boundary,
close the block, put the label at the current position, then start the next block.

To place a new table of a fixed layout at the current cursor, use
`dataStructs Name: Layout [count N [firstindex I]]`. The first row uses index
`I` (default zero). The assembler computes the logical base from the cursor and
the layout stride, so `Name[I].field` addresses that first physical row.
Omit `count` for an unbounded table. Later blocks may reopen `dataStructs Name`
at any valid row, with the same address and bounds checks as addressed tables.

```asm
dataStructs RoomPointers: BankPointer count 2 firstindex $20
  [$20] = { offset = (FirstRoom & $FFFF) }
  [$21] = { offset = (SecondRoom & $FFFF) }
endDataStructs
```

Alignment bytes must also be explicit:

```asm
struct Aligned $808000
  .value: db
endstruct align 4

org $808000
dataStruct Aligned, { value = 1, __padding = [$AB, $CD, $EF] }
```

`__padding` is the reserved initializer name for trailing alignment bytes, only when
alignment actually adds bytes. It is not an additional address symbol. For ordinary unknown
regions, use named `db[N]` fields. The emitter rejects overlapping or incomplete storage
layouts rather than inventing bytes.

Named initialization supports flat records and scalar arrays. It does not initialize
Asar extension/overlay layouts, nested record values, bitfields, strings, or signed types.
Asar extensions remain usable for address calculations and ordinary raw data emission.
Named initialization reports an explicit error for a layout with a parent or extensions.

## Reuse a layout at multiple addresses

`dataType` declares fields without an address. Place a named instance at the current
logical address with `dataStruct Name: Type, { ... }`. Each instance and its scalar
fields can be referenced as ordinary labels, including `FrameA.parts[0].tile_attributes`.

The same placement syntax accepts a previously declared fixed `struct`. It reuses the
field offsets, widths and stride and gives the instance its own address at the cursor.
The source layout keeps its base and index bounds. Fixed records use the same initializer
checks and explicit alignment padding as addressed records. If a `dataType` and a fixed
`struct` share a name, the `dataType` takes precedence.

```asm
struct AudioLengthHeader $0
  .payload_bytes: dw
endstruct

dataStruct SampleHeader: AudioLengthHeader, { payload_bytes = SampleEnd - Sample }
```

```asm
dataType OamPart
  .x: s8
  .y: s8
  .tile_attributes: dw
endDataType

dataType NormalFrame
  .part_count: db = countof(.parts)
  .form: db = $00
  .parts: OamPart[.part_count] max 127
endDataType

dataStruct FrameA: NormalFrame, {
  parts = [{ x = -8, y = -8, tile_attributes = $1F84 }]
}
dataStruct FrameB: NormalFrame, {
  parts = [
    { x = -16, y = -16, tile_attributes = $1FAC },
    { x = 0, y = -16, tile_attributes = $1FAE }
  ]
}
```

- Fields use little-endian `db`, `dw`, `dl`, `dd`, signed `s8`, `s16`, `s24`, `s32`,
  or a previously declared `dataType`. Signed values are range-checked and written in two’s complement.
- `[N]` requires exactly N elements. A counted array references an earlier unsigned scalar
  field and requires a decimal `max`. Its initializer supplies the elements, including
  an empty array for count zero.
- `.tile_words: dw[]` takes its length from the initializer and adds no count bytes.
  An optional decimal bound such as `dw[] max 60` limits the number of elements.
  Empty arrays are valid. Each realized record still fits within 65,536 bytes.
- `countof(.parts)` derives the stored count from its array. With an explicit count,
  the value must match the initializer length. A scalar assigned in the layout is fixed
  for every instance. Omit fixed and derived fields from instance initializers.
- `.collision_bytes: db[] max 6 optional` emits the field only if the initializer
  supplies it. Omitted fields occupy zero bytes and create no member labels.
  Scalars, arrays and nested layouts can all be optional. An omitted counted array
  contributes zero to its stored count.
- `.center: Point if .half_extents` stores the field only when the earlier
  unsigned scalar is nonzero. Supply the optional member exactly when required. The
  assembler sizes the record from the initializer and checks the marker at assembly time.
- `dataType Frame validate som.body-frame` selects a registered plugin validator.
  During emission it receives the resolved record bytes and the offset and size
  of each supplied direct field. Validation also runs for nested and anonymous
  instances. A validated record requires assembly-time values for all its bytes.
- Placement advances by the realized byte length. `dataStructs` continues to address
  indexed records of fixed stride. Legacy `struct` and `dataStruct Record[index]`
  keep their existing address and reflection rules.

## SNES source export

For typed `struct-map.json` fields and generated ROM bindings, see the
[SNES exporter](https://github.com/uttori/asm/blob/master/packages/plugin-snes/MANUAL.md#snes-exporter-and-struct-mapjson).

## Anonymous records and encoded text

`emit Type, { ... }` places a `dataType` instance at the current address. Omit the
initializer when every field has a fixed value. Use a named `dataStruct` for
addressable member labels.

`text Encoding, "literal"` emits from an explicit, source-declared codebook.
The same encoder produces a byte-array value for a `db` array field
via `encode(Encoding, "literal")`. A derived count measures encoded bytes,
including framing.

```asm
textEncoding MenuGlyphs
textMap MenuGlyphs, "ABCDEFGHIJKLMNOPQRSTUVWXYZ", $41
textMap MenuGlyphs, " ", $20

dataType MenuEntry
  .length: db = countof(.caption)
  .caption: db[.length] max 40
endDataType

emit MenuEntry, { caption = encode(MenuGlyphs, "NEW GAME") }
text MenuGlyphs, "CONTINUE"
```

- `textEncoding Name[, [prefix], [suffix]]` declares a codebook. Framing bytes are
  included in every result.
- `textMap Name, "characters", first` assigns consecutive glyph IDs to Unicode
  characters. Unmapped glyphs are errors.
- `textPage Name, first, last, base[, prefix, runLimit]` converts glyph IDs to
  byte operands. A shifted run begins with `prefix + runLength - 1`. Pages must
  have disjoint glyph ranges. A codebook without pages writes glyph IDs directly.
- `textAlias Name, Spelling, "phrase", [bytes]` declares an exact alternate
  encoding. Add `packing: [Spelling]` to either `text` or `encode(...)` to
  select it. Name the zero-based glyph offset as `Spelling(offset)` when the
  phrase occurs more than once. The assembler checks the selected text and
  rejects overlapping spellings.
