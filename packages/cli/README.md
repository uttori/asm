# uttori-asm

Assemble binaries, analyze ROMs, import execution traces and edit Git source projects.
Git source projects support SNES and iNES ROMs. Standalone analysis projects support SNES.

## Install

Use Node.js 26 or newer. Install the CLI in your project and run it through npm.

```sh
npm install --save-dev uttori-asm
npx uttori-asm --help
```

For a system-wide command, run `npm install --global uttori-asm` and use `uttori-asm` directly.
The package provides the executable and JSON schemas. It has no public JavaScript or TypeScript API.

SNES is the default. The CLI loads bundled plugins as needed. Use `snes` or `65xx` in project files.
For Secret of Mana, list `snes` before `secret-of-mana` to register the required target.
Only third-party plugins need a local JavaScript file or a separate install.

## Usage

```sh
npx uttori-asm main.asm output.sfc
npx uttori-asm main.asm output.sfc --debug
npx uttori-asm patch.asm patched.sfc --base-image original.sfc
```

An omitted output path uses the target's extension. `--debug` adds `<output>.debug.json.gz`. Use `--debug-map <path>.json` to write plain JSON. Both encodings carry the same map fingerprint.
A base-image build preserves bytes the patch does not replace. Output paths cannot overwrite inputs.
Use `uttori-asm.config.json` for plugins, target, architecture, and include paths. Command-line options
override configuration; a configuration file replaces the default SNES plugin, so list its plugins.
Plugins run with your permissions. Only load code you trust.
With a local installation, use `./node_modules/uttori-asm/asm-config.schema.json` for project
configuration and `./node_modules/uttori-asm/build.schema.json` for linked build manifests.
Adjust paths relative to each file or omit the optional `$schema` field.

Create a Git source project, then edit assembly, assets, and research as ordinary files:

```sh
npx uttori-asm source init game-source game.sfc --mapper lorom
# Optional creation import: --dizraw research.dizraw
npx uttori-asm source import game-source capture.act2
npx uttori-asm source analyze game-source
npx uttori-asm source prepare game-source
npx uttori-asm source preview game-source <candidate-commit>
git -C game-source add <reviewed-paths>
git -C game-source commit -m "Checkpoint source edits"
npx uttori-asm source apply game-source <candidate-commit>
# Resolve any conflicts in Git/VS Code and stage the resolutions.
npx uttori-asm source finish game-source
npx uttori-asm source build game-source
```

Git must have an author configured. Creation verifies an exact original-ROM build before adopting
an immutable generation commit. Preparation and preview preserve uncommitted edits; applying a
candidate requires a clean committed checkpoint. `source abort` returns an active merge to that
checkpoint. `source finish` validates the resolved build before committing the merge.

Tracked research under `.uttori/research/` retains original identities and preferred names.
SQLite indexes those choices alongside capture evidence. Private ROM/evidence bindings live in
ignored `.uttori-local/`; a clone needs its own local binding and retained evidence before generation.
ACT2 files and their complete `.context` directories are temporary import inputs. Successful
imports persist the required facts, bounded reports and provenance; analysis, generation, graphics
queries and builds do not reopen the originals. Delete the recordings yourself after successful
import. Catalog filenames and hashes describe verified past inputs, not files that must still exist.
Working source may intentionally differ from the ROM; only pure generations require original-ROM
equality. ROMs and emulator binaries are not distributed.

Source projects stream primary and graphics companion archives without a default size ceiling.
Set `limits.captureBytes` in `.uttori/project.json` (bytes) for an explicit per-archive ceiling. Ordinary
`evidence-import` uses `--trace-max-mib` (default 32768). Archives stream incrementally, so the
file budget is independent of heap and analysis work limits. If a companion import fails after
CPU evidence commits, retry the same capture after adjusting the limit; CPU facts are not duplicated.

For an interrupted ACT2 instruction recording, use
`source import game-source recording.act2.partial --recover-partial` explicitly. This imports only
checksummed chunks with durable checkpoints from an unchanged file. Corrupt frames still fail.
The retained report identifies the recovered instruction/checkpoint boundary and warns that the
tail and companion end boundary are unknown. Ordinary imports continue to require a valid terminal.
Recovery preserves the input file and gives the prefix a distinct, retryable evidence identity.

Pristine assets in `.uttori/generation-inputs.json` normally come from the accepted pure generation.
New original assets may instead declare a bounded `romRange` or an `originalBlob` containing an
immutable Git blob ID, never both. Each declaration requires the exact SHA-256 of its bytes.
Commit and verify decoded asset sources before admitting their blob IDs; preparation still rejects
any candidate that does not rebuild the original ROM. Mutable edits remain part of the reviewed
merge, not the next pure baseline.

The executable exits with 0 on success or 1 on failure. Check stderr for diagnostics and stdout for
command results.
See the guide for output channels, defaults, overwrite rules, and interruption behavior.

## Documentation and support

[Asset editing](https://github.com/uttori/asm/blob/master/packages/cli/ASSET_INTERCHANGE.md) ·
[Linked builds](https://github.com/uttori/asm/blob/master/packages/workflows/LINKED-BUILDS.md) ·
[CLI guide](https://github.com/uttori/asm/blob/master/packages/cli/GUIDE.md) ·
[Configuration](https://github.com/uttori/asm/blob/master/packages/plugin-loader-node/CONFIGURATION.md) ·
[Trace import](https://github.com/uttori/asm/blob/master/packages/disassembler/TRACES.md).

[Report an issue](https://github.com/uttori/asm/issues). Licensed under
[MIT](https://github.com/uttori/asm/blob/master/LICENSE).

Generated Git source projects can opt into linked disassembly with `uttori-asm source prepare <project> --linked`. Review and adopt the candidate through the normal Git workflow; see [Disassembly Migration](https://github.com/uttori/asm/blob/master/packages/workflows/DISASSEMBLY-MIGRATION.md). Existing absolute assembly remains the default.
