# SNES assembler guide

Start with the [package guide](README.md) for installation, targets, and examples.

## What the plugin contributes

See the [package reference](README.md).

## SNES asset formats

See the [package reference](../assets/README.md).

For source-level PNG, palette, tilemap, and WAVE inclusion, see [Including assets in SNES assembly](ASSET-INCLUSION.md).

## Install & Assemble

See the [package reference](README.md#install).

## Hello World for the Super Nintendo (SNES) / Super Famicom (SFC)

See the [package reference](README.md).

## How an Assembly Session Works

See the [package reference](../core/API.md).

## Source Formatting & Syntax

See the [package reference](../core/README.md).

## Architectures

See the [package reference](README.md).

## Memory Maps & the Program Counter

See the [package reference](README.md).

## 65816 Source Export

See the [package reference](../cli/GUIDE.md#analysis-projects).

## Labels, Namespaces, & Structs

See the [package reference](../core/STRUCTS.md).

## SNES exporter and struct-map.json

Each layout declares its fields once. Fixed ROM and RAM bindings reuse it with
`struct Name base using Layout` and keep their own addresses, logical indexes,
and comments. A reviewed layout can set `sharedLayout` to the ID of an earlier
layout with identical fields, stride, and field descriptions. This preserves its
existing ID and layout notes while sharing the native declaration.

After a verified generation is accepted, Build and Prepare can recover their reference
image from that generation's immutable source blocks if the original ROM file is unavailable.
Prepare verifies both the recovered content and its cartridge file identity before rendering.

For bounded native source, `asset-includes.json` can name an `assembly` asset under
`assets/native/` with its headerless `start` and `end` offsets and a `symbols` map of
names to offsets within the fragment. List shared definitions in `sourceDefinitions`.
Pin the source files as pristine assets in the generation recipe. The exporter emits
`incsrc` and verifies the native extent and named positions in the candidate build.

See the [package reference](INSTRUCTION_USES.md).

## Defines, Expressions, & Functions

See the [package reference](README.md).

## Macros

See the [package reference](../core/README.md).

## Conditionals & Loops

See the [package reference](../core/README.md).

## Binary Data & Character Tables

See the [package reference](../core/README.md).

## Source & Binary Includes

See the [package reference](README.md).

## Fill, pad, and freespace

See the [package reference](README.md).

## Diagnostics & Checks

See the [package reference](../cli/GUIDE.md).

## Output, Checksums & Patching

See the [package reference](README.md).

## Asar & ca65 Compatibility

See the [package reference](README.md).

## Command Index

See the [package reference](README.md).

## Troubleshooting

See the [package reference](README.md).

## Instruction Catalogs

See the [package reference](README.md).

### Defines

See the [package reference](README.md).

### Core built-in functions

See the [package reference](README.md).

### Character tables

See the [package reference](../core/README.md).
