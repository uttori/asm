# Write an assembler plugin

Requires Node.js 26+. The [example module](https://github.com/uttori/asm/blob/master/packages/plugin-author/README.md) demonstrates
an encoder, decoder, target, directive, and per-session state. Run its documented command before
adapting it.

## Bundle the example

The npm package exposes the CLI. The example uses private module types and helpers.
After `npm ci`, run the following from the repository root to include the runtime helpers in
one ESM file. The CLI loads external JavaScript without a TypeScript loader.

```sh
npx esbuild packages/plugin-author/src/index.ts --bundle --platform=node --format=esm \
  --target=node26 --conditions=uttori-source --outfile=example.mjs
```

Copy `example.mjs` and `packages/plugin-author/main.asm` into a separate project with a
local `uttori-asm` installation. Run the example and check that the output is one byte, `0x42`.

```sh
npx uttori-asm main.asm main.bin --plugin ./example.mjs --target example.raw
```

## Configure and run

To save the selection, put this in `uttori-asm.config.json` next to `example.mjs` and run
`npx uttori-asm main.asm main.bin`.

```json
{
  "$schema": "./node_modules/uttori-asm/asm-config.schema.json",
  "plugins": [{ "module": "./example.mjs", "options": { "byte": 66 } }],
  "target": "example.raw",
  "architecture": "example.byte"
}
```

Give your own plugin and contributions unique IDs. If you package it separately, export
the bundled JavaScript and include the required license notices. Check that it works in
a project outside this checkout.

## Contracts to preserve

- Default-export an `AssemblerPlugin` created with `definePlugin()` from `#core/plugin`.
  Declare a unique manifest ID, version, and `PLUGIN_API_VERSION`.
- Validate options before activation. Name every contribution and alias to avoid collisions.
- Register immutable contributions during activation. Allocate mutable state through session slots.
- Implement a pure versioned `operandGrammar` and `createTypedEncoder`. Select forms with
  `frame.choose`, evaluate expression nodes at the intended cursor, and write only in `encode`.
  Decoder-only architectures still provide a grammar and cannot serve as an assembly target.
- Implement directive `syntax.parse`, `validate`, and `bind`. Parse may read source words; bound
  execution consumes only the portable payload and detached occurrence metadata. Do not reparse
  provenance text. Mutable state belongs in session slots, never in cached syntax.
- Release external resources through the plugin disposal contract. Hosts dispose sessions before
  disposing the manager/environment they own.
- Use declared private aliases when building here. Do not import files from another module's internal source tree.

Before publishing, test malformed options, repeated sessions, decoder bounds, encode/decode vectors,
and disposal. Run `npm pack`, install that archive in a separate project, and repeat the one-byte
example using the installed package name. Document requirements, setup, API, limits, and license.

The example targets plugin API v2. API v1 word encoders/handlers are rejected at activation;
update both the manifest and contributions together. Installed browser, CLI and editor consumers
use the same contracts. See the [core API](../core/API.md#typed-plugin-contract-api-v2) for ownership
and cache compatibility details.
