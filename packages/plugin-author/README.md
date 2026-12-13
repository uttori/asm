# Plugin author example

Private, runnable example of an Uttori ASM plugin. It registers a one-byte architecture and decoder,
a flat address space, raw output, a directive, session state, and the `example.raw` target.

## Run in this repository

Requires Node.js 26 or newer. From the repository root after `npm ci`:

```sh
npm run cli -- packages/plugin-author/main.asm packages/plugin-author/main.bin \
  --config packages/plugin-author/uttori-asm.config.json
```

The output is one byte, `0x42`. `npm run example:typecheck` checks the example's private imports.

## Use it for your plugin

Follow the [bundle and run guide](GUIDE.md#bundle-the-example) to create a self-contained
JavaScript plugin. The TypeScript configuration here uses private modules and
the repository source loader. The npm CLI exposes no separate plugin SDK.

Validate plugin options before activation, keep mutable state per assembly session, and release
host resources through plugin disposal. A decoder-only architecture can support analysis, but an
assembler target also requires a typed encoder. The example uses plugin API v2: pure operand
grammars, typed instruction frames, and directive parse/validate/bind payloads.

## Documentation and support

[Plugin authoring guide](https://github.com/uttori/asm/blob/master/packages/plugin-author/GUIDE.md) ·
[Core API](https://github.com/uttori/asm/tree/master/packages/core) ·
[Configuration](https://github.com/uttori/asm/blob/master/packages/plugin-loader-node/CONFIGURATION.md).

[Report an issue](https://github.com/uttori/asm/issues). Licensed under
[MIT](https://github.com/uttori/asm/blob/master/LICENSE).
