# ares debug sidecar

Node.js process host and protocol translator for ares, used by the Uttori ASM debugger.
Requires a separately built ares runtime matching its manifest. Stock ares is not a compatible debugger runtime.

## Install

The VS Code extension includes the sidecar. For standalone development in this internal
module, use Node.js 26 or newer and run these commands from the repository root.

```sh
npm ci
npm run sidecar:build
npm run sidecar:smoke
```

## Runtime setup

Provide the runtime manifest, matching emulator executable, ROM, and isolated runtime directory.
The host verifies declared hashes and resources before launch. Its private connection is restricted
to numeric loopback addresses.

The debugger host supplies `UTTORI_ASM_DEBUG_SESSION` and starts:

```sh
node packages/debug-sidecar-ares/out/sidecar.mjs --manifest runtime.json --ares /path/to/emulator \
  --rom game.sfc --runtime-dir /path/to/runtime
```

This command serves framed protocol messages on stdin/stdout. It is not an interactive terminal
session. In VS Code, use **Assembly: Configure Emulator Runtime**, then **Debug in Emulator**.

The base profile exposes 65816 control. Additional trace and capture features require matching native capabilities. SPC700/Super FX emulation alone does not imply debugger support. Capabilities and runtime
identity must match the host profile. Native platform validation is tracked separately from the
portable JavaScript tests.

Exports: the package root for host/backend APIs, `./profile` for capability data, and
`./runtime-manifest` for manifest parsing and process hosting. Emulator binaries, ROMs, native
resources, and their separate licenses are not included.

## Documentation and support

[Native runtime setup](https://github.com/uttori/asm/blob/master/packages/debug-sidecar-ares/RUNTIME.md) ·
[Capture modes and recovery](https://github.com/uttori/asm/blob/master/packages/debug-sidecar-ares/CAPTURE.md) ·
[VS Code setup](https://github.com/uttori/asm/blob/master/packages/vscode-extension/GUIDE.md#live-debugging) ·
[Protocol reference](https://github.com/uttori/asm/blob/master/packages/debug-adapter/PROTOCOL.md).

[Report an issue](https://github.com/uttori/asm/issues). Licensed under
[MIT](https://github.com/uttori/asm/blob/master/LICENSE).
