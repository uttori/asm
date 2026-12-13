# Node plugin loader

Loads `uttori-asm.config.json` and activates installed or local assembler plugins in Node.js.

## Install

This is an internal module. Run `npm ci` and `npm run make-types` at the repository
root with Node.js 26 or newer to use the examples below. For command-line use, install
[`uttori-asm`](../cli/README.md#install).

## Usage

```js
import { loadProjectEnvironment } from "#plugin-loader-node";
import { createBundledPlugins } from "#workflows/bundled-plugins";

const loaded = await loadProjectEnvironment({
  cwd: process.cwd(),
  pluginModules: [{ module: "snes" }],
  bundledPlugins: createBundledPlugins(),
  overrides: { target: "snes.sfc" },
});
try {
  console.log(loaded.target, loaded.architecture);
  // Pass environment, target, architecture, and targetOptions to Assembler.
  // Then call assembler.setIncludePaths([...loaded.includePaths]).
} finally {
  await loaded.dispose();
}
```

Discovery checks the supplied `cwd`. It does not search parent directories. `configFile` selects
an explicit file. Module and include paths in configuration resolve from that file's directory;
host-supplied modules, defaults and include overrides resolve from `cwd`. Overrides take precedence
over configuration, then host defaults; override `includePaths` replace the configured list. Default
plugins apply only when configuration lists none. Explicit plugin modules append in order, and two
entries resolving to the same module reject loading. `bundledPlugins` maps exact specifiers to
in-process plugins before Node resolution. The loader has no built-in target default: it selects a
sole registered target, and otherwise requires one.

Plugins execute trusted JavaScript with the host's permissions. Validate workspace trust before
loading them. Invalid configuration, plugin options, or registration conflicts reject loading.
Dispose a successful environment after its sessions finish.

A local CLI installation provides `./node_modules/uttori-asm/asm-config.schema.json`.

## Documentation and support

[Configuration reference](https://github.com/uttori/asm/blob/master/packages/plugin-loader-node/CONFIGURATION.md) ·
[API contracts](https://github.com/uttori/asm/blob/master/packages/core/API.md) ·
[Plugin example](https://github.com/uttori/asm/tree/master/packages/plugin-author).

[Report an issue](https://github.com/uttori/asm/issues). Licensed under
[MIT](https://github.com/uttori/asm/blob/master/LICENSE).
