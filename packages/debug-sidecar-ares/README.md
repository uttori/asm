# ares debug sidecar

Node.js process host and protocol translator for ares, used by the Uttori ASM debugger.
Live debugging needs the debugger-enabled ares fork. The editor runs ordinary games directly in ares.

## Install

The VS Code extension includes the sidecar. For standalone development in this internal
module, use Node.js 26 or newer and run these commands from the repository root.

```sh
npm ci
npm run sidecar:build
npm run sidecar:smoke
```

## Runtime setup

Supply the path to the executable or macOS `.app` and the cartridge. The host rechecks the
cartridge hash before every launch. Debugger connections use numeric loopback addresses.
The debugger host supplies `UTTORI_ASM_DEBUG_SESSION` and starts the sidecar with these arguments.

```sh
node packages/debug-sidecar-ares/out/sidecar.mjs --ares /path/to/ares --rom game.sfc
```

The sidecar serves framed messages on stdin/stdout. Use `--help` for optional settings,
save locations and cartridge hashes. In VS Code, use **Assembly: Select ares Executable**
and **Debug in Emulator**.

The base profile exposes 65816 control. Additional trace and capture features require matching
native capabilities. The sidecar identifies the producer by hashing the selected executable.
Emulator binaries, ROMs and native resources are installed separately.

## Documentation and support

[Native runtime setup](https://github.com/uttori/asm/blob/master/packages/debug-sidecar-ares/RUNTIME.md) ·
[Capture modes and recovery](https://github.com/uttori/asm/blob/master/packages/debug-sidecar-ares/CAPTURE.md) ·
[VS Code setup](https://github.com/uttori/asm/blob/master/packages/vscode-extension/GUIDE.md#live-debugging) ·
[Protocol reference](https://github.com/uttori/asm/blob/master/packages/debug-adapter/PROTOCOL.md).

[Report an issue](https://github.com/uttori/asm/issues). Licensed under
[MIT](https://github.com/uttori/asm/blob/master/LICENSE).
