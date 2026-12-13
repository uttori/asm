# ares runtime setup and distribution

## Configure a runtime

Set `asm.ares.path` in VS Code or run **Assembly: Select ares Executable**. Choose a local
executable, including `ares.exe` on Windows, or a macOS `ares.app`. Keep its resources in
the original installation. The editor starts the executable directly for **Run in Emulator**
and **Run and Watch**. Running requires a trusted workspace.

**Debug in Emulator** uses the bundled sidecar and a debugger-enabled ares build.
Set `emulator` in an ares launch configuration to override the default path. The debugger
checks the ROM against its debug map and negotiates native features. Recording identifies
the producer by the executable's SHA-256 digest. Each [capture mode](CAPTURE.md) requires
support from the selected build.

The frontend defaults to desktop. The name `ares-headless` selects the headless flags.
For a renamed binary set `aresFrontend` to `desktop` or `headless`, or pass `--frontend`
to the sidecar. The writable `settings.bml` directory defaults to `~/.uttori-asm/ares`.
Override it with `settingsDirectory` or `--settings-dir`.

Run, Watch and Debug share the same settings file by default. In **Settings → Input** choose
**Super Famicom** for system-wide controls. Per-game bindings override system bindings
and can follow a different title after a ROM edit. Close Settings to save changes.
On macOS, Watch and Debug request a normal desktop quit so ares can save pending changes.

## Saves

Set `saveDirectory` to `${workspaceFolder}/.uttori-local/saves` or pass `--save-dir` to the sidecar
to keep SRAM and states independent of the installation. Git source launches use this
project directory by default. ares stores each system below the save root and keys files by
ROM basename. Keep that name stable. To reuse previous saves, select the existing save
root or copy them into the matching system folder. The launcher does not migrate files.
Older states may depend on the emulator version.

## Build and stage

Build from `fixtures/external/ares`. Configure with `-DARES_BUILD_OPTIONAL_TARGETS=ON`,
then run that checkout's CTest launchers:

```sh
fixtures/external/ares/tests/gdb-polling/run-tests.sh /absolute/path/to/build
fixtures/external/ares/tests/gdb-capture/run-tests.sh /absolute/path/to/build
fixtures/external/ares/tests/gdb-states/run-tests.sh /absolute/path/to/build
```

On a Command Line Tools host, the compiler needs the same explicit libc++ header path as
the desktop CMake build:

```sh
CPLUS_INCLUDE_PATH=/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk/usr/include/c++/v1 \
  fixtures/external/ares/tests/gdb-polling/run-tests.sh /absolute/path/to/build
```

Use the executable directly from the build directory. Rebuild and restart debugging after native changes.

## Distribution and notices

The CLI and editor ship separately from ares. The optional macOS arm64 headless
archive includes the executable, `patches/integration.patch` and the license texts for
ares and its dependencies. Check the patch and notices against the source and linked
libraries used for the build. The commands below use `fixtures/external/ares/build` by
default and accept `--runtime` for another build directory.

```sh
npm run fixture:ares:notices
npm run fixture:ares:package
```

The packager uses a fixed file list, checks the binary architecture, and rejects missing
files, symbolic links and paths outside the build. It excludes user settings, ROMs and
saves. Validate the final executable with the live conformance tests on each target platform.
