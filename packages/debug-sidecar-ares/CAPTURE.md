# ares capture modes and recovery

Capture requires an ares build that supports the requested capture mode and a compatible sidecar and editor.
Select it through the [runtime setup](RUNTIME.md). Capabilities are negotiated before recording.
Unsupported scopes or sinks fail instead of silently dropping requested evidence. Native candidates
are separate from stock ares. These features are not stock ares APIs.

## Default research bundle

Recording defaults to `lossless-instructions` with `asm.debug.captureContext: true`.
Both streaming and native-file sinks create `<capture>.act2.context/` beside the archive:

- `wram-start.bin` and `wram-end.bin`: all 131,072 bytes at `$7E0000-$7FFFFF`, copied
  directly from physical WRAM while paused. `boundaries.json` ties them to the ACT2
  session, completed event count, instruction ordinal, PC, and absolute/relative master clocks.
- `start.bst`: a synchronized ares state immediately before recording. Synchronization
  happens before either trace is armed; the starting snapshot follows it at the same CPU
  boundary. The existing ares state format is unchanged. Capture clock epochs are separate.
- `identity.txt`, `machine.json`, and `manifest.json`: exact ROM and emulator build identity,
  region/PPU implementation, artifact sizes, and SHA-256 hashes. The complete manifest is
  published only after the archive and companion files are synced. A directory without that
  manifest is incomplete; keep it for diagnosis but do not treat it as a replayable bundle.
- `inputs.bin`: every pair of controller serial bits actually consumed by CPU or auto-joypad
  reads, with its master clock, instruction ordinal, and controller port. This records console
  inputs rather than host key timing. Gamepad and Rumble Gamepad are supported; other
  peripherals fail setup explicitly.
- `screen-*.png` and `milestones.jsonl`: start/end milestones and a screenshot every 300
  emulated frames (up to 24 automatic milestones). Each image is the last presented viewport;
  its presentation clock/ordinal and the milestone's CPU position are separate. Before the
  first presented frame, the image is explicitly unavailable; zero image markers mean the
  earlier frame predates context recording.
- `graphics.act2`: an independent `snes.cpu-bus-ppu` archive covering the entire capture,
  sharing its start and stop CPU boundaries. It records CPU/DMA/HDMA accesses,
  transfer boundaries and physical PPU effects. For an explicitly selected bus scope, the
  primary archive supplies that scope instead; no second graphics archive is created.
  The writer retains an 8 MiB capture allocation and applies backpressure as it streams to
  disk; archive size grows with the scene. `graphics.windowFrames: null` and the native
  `boundaries.graphicsWindowFrames: null` acknowledge that there is no frame cutoff.

- A SNES instruction context records `spc700.act2` for the S-SMP. Each event carries its 16-bit execution address, consumed bytes, registers and IPL overlay state. Each fetched byte has an origin and a session-local ARAM write generation. Importing the primary ACT2 also indexes this companion. Prepare and Preview can emit `arch spc700` with the observed ARAM base at a verified cartridge offset.
- ROM attribution covers observed cartridge loads followed by an absolute store to an APU port and an observed SPC700 port read and store, including the stock IPL loader. Code present before capture, custom staging through RAM, and overwritten bytes with unknown ancestry remain versioned ARAM evidence. The IPL has its own origin.

- On a Super FX cartridge the instruction context also records `superfx.act2`. Each event carries the GSU pipeline address, consumed bytes, incoming SFR and register selectors, and the physical origin of each fetch. The companion shares the parent master-clock window. Its session, final event count and file hash are verified on import. A cartridge with an idle GSU produces an empty complete stream.
- On a Hitachi Cx4 cartridge, the instruction context records `cx4.act2`. The 23-bit program address counts words. Each dispatch identifies the selected cache page, its byte-addressed fill base, the little-endian word, P and flags, and the physical ROM origin and fill generation of each byte. Import distinguishes refills at the same word PC. Source generation emits `arch cx4` when both bytes came from the same observed fill, are consecutive in ROM, and match the cartridge. Cache contents already present at capture start and fills from writable memory retain execution coverage with unknown ROM origin.
- For DSP-1 and DSP-1B firmware, an S-CPU instruction context includes `dsp1-ports.bin`. Its 25-byte little-endian rows hold the master clock and instruction ordinal (8 bytes each), caller PC and effective bus address (3 bytes each), transferred byte, pre-access SR high byte, and flags (bit 0 selects SR, bit 1 indicates a write, bit 2 indicates an owning CPU instruction). The machine descriptor identifies the loaded firmware by SHA-256 and the native terminal counts the rows. Import preserves ordered port bytes within each owning instruction. For multiply command `$00` it joins the two Q15 operands and the observed result across instructions. Prepare and Preview annotate the verified cartridge caller. A partial window or interrupted exchange yields no complete multiply claim.
- ST018 S-CPU instruction captures include `st018-ports.bin`. Each 27-byte little-endian row contains the SNES master clock and primary instruction ordinal (u64 each), PC and effective address (u32 each), transferred byte, pre-access bridge status, and flags. Bit 1 marks a write, bit 2 marks an owning S-CPU instruction, and bit 3 identifies an ARM transfer. An ARM row records the execute-stage PC and canonical latch address. Unowned host transfers have PC zero. The machine descriptor hashes the actual concatenated ARM program and data ROMs. The native terminal supplies the row count, including zero for an idle board.
- Import retains ordered S-CPU bytes, latch status, caller and firmware identity. For stock firmware it recognizes command `$F6` when ARM dispatch at `$1C0` takes the byte and four writes at `$788` each reach a ready, CPU-owned output read. It attaches the full checksum to the final read. Empty reads, reset, overwritten latches, another consumer, and incomplete windows cannot establish a completed response. Other firmware and commands retain the observed game-side port evidence.
- On an SA-1 cartridge, the instruction context records `sa1.act2` on `snes.sa1.bus`. Both CPUs record one resolved origin per fetched byte and their 65816 state before dispatch. The SA-1 companion also identifies the first instruction after reset, NMI and IRQ. The bank latches describe the dispatch boundary. The origins describe the individual memory reads, including reads across a mapping change.

Use **Assembly: Add Capture Milestone** (`asm.trace.mark`) to pause and label a scene such
as payment, refund, or recruitment. Continue resumes from that same position.
**Assembly: Replay Capture Inputs** (`asm.trace.replay`) checks every artifact hash and
requires the matching ROM and region/PPU, then restores the pre-action state. Producer build
revisions remain recording provenance; a different current build may attempt state loading. Continue
replays the recorded console inputs and pauses at the saved endpoint. The native replay
status detects input-clock/port divergence, unconsumed inputs, and a different final WRAM image.
**Assembly: Restore Capture Pre-action State** (`asm.trace.restore`) restores the same starting
state with live controls, allowing a new capture of refusal, insufficient money, or another branch.
These commands select the companion directory. Do not separate it from its original ACT2 file.

Context requires the maintained context-capable local runtime. Unsupported runtimes fail setup;
there is no silent downgrade. `asm.debug.captureContext: false` explicitly selects bare ACT2 for
benchmarks or another producer. Historical captures remain ordinary ACT2; no migration is needed.
WRAM differences alone do not identify a writer. Full graphics coverage requires the current
native runtime; finalization rejects a producer that does not acknowledge the complete window.
Instruction captures with context now include graphics throughout later conversations and room
changes. Select `lossless-bus-ppu` when only bus/graphics evidence is needed.

## Select a scope

Set `asm.debug.traceMode` in VS Code:

| Mode                     | Recorded evidence                                                                                                                       |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| `live`                   | Bounded legacy instruction observations, with explicit loss/truncation counters. `asm.debug.traceDetail` selects PC-only or full detail |
| `lossless-instructions`  | Executed 65816 instructions, fetched bytes, and decoding/register state                                                                 |
| `lossless-bus`           | Actual CPU/DMA/HDMA bus accesses, including accesses without an instruction owner                                                       |
| `lossless-bus-transfers` | Bus accesses plus DMA/HDMA boundaries and channel snapshots                                                                             |
| `lossless-bus-ppu`       | Bus/transfer evidence plus actual physical PPU writes, blocked writes, and latch-only outcomes                                          |

Lossless capture uses producer backpressure: a slow consumer slows emulation before events can be
overwritten. Lossless does not promise realtime playback. An instruction archive is not a complete
bus history, and bus archives do not establish executed instruction bytes or update disassembly.
On a Super FX cartridge, import the primary ACT2 with its context beside it and run **Analyze** and **Prepare and Preview**. Verified cartridge instructions appear inside `arch superfx` blocks. A GSU instruction fetched from RAM or a cache byte of unknown origin remains runtime evidence. When an ALT-dependent mnemonic would assemble an extra prefix, its consumed bytes carry the decoded mnemonic as a comment. A bare CPU recording has no GSU companion.

For SA-1, import the primary recording with its context, then run **Analyze** and **Prepare and Preview**. Generated source uses standard 65816 mnemonics and marks spans with `; Executed by SA-1` or `; Executed by S-CPU and SA-1`. Mutable I-RAM, BW-RAM, packed pixels, unknown fetches and instructions spanning discontiguous ROM locations remain in the runtime evidence. Existing CPU-only recordings on these boards lack the physical fetches needed to attribute execution to a particular bank.

## Record and import

Start while paused with **Assembly: Start Capture**, choose a new destination,
then continue or step. Use **Assembly: Stop Capture** to drain and finalize it.
An independent debugger pause remains in effect while the capture drains.

ACT2 recording writes a `.partial` archive with durable checkpoints. A complete archive is
published only after sequence/count checks and a synced terminal frame. Instruction recording can
also export JSON for the CLI's `evidence-import --instruction-trace` workflow. Use
**Assembly: Import Capture into Source Project** (`asm.source.importCapture`) for instruction
or bus captures, or choose **Stop Capture and Import Evidence** during the active recording.

New NES and SNES archives compress each chunk independently with Zstandard level 3,
including instruction streams and graphics companions. Every event byte, ID, clock and
checkpoint is retained. Incompressible chunks remain raw. Existing raw archives require no
migration; current readers accept raw, compressed and mixed chunks. Older readers cannot open
new compressed archives, so update the native runtime and editor/CLI together.

Compression runs in the native file worker after copying raw producer chunks. The writer
acknowledges them only after disk sync succeeds. Each chunk has a bounded decoded size and
an independent frame, so recovery needs no earlier compression history. Corruption or a torn
chunk stops recovery at the last validated checkpoint. Compression reduces storage but adds CPU
work; backpressure still preserves evidence when recording cannot keep up with emulation.

ACT2 version 2 keeps its 64-byte envelope. All integers below are little endian:

| Field offset | Storage contract                                                        |
| ------------ | ----------------------------------------------------------------------- |
| 6, `u16`     | `0` = raw payload; `1` = one Zstandard frame; other values rejected     |
| 48, `u32`    | Stored payload length, excluding the envelope                           |
| 52, `u32`    | Decoded payload length, excluding the envelope                          |
| 56, `u32`    | CRC32C of the entire stored chunk with these four bytes treated as zero |

Both stored and decoded payloads are limited to 262,080 bytes. Compressed payloads must be
nonempty, dictionary-free, single-segment frames with an explicit matching content size;
concatenated, skippable and trailing frames are rejected before decompression. The session
header declares `compression: "zstd"` and permits raw fallback; `"none"` permits raw chunks
only. Session identity, event records, ordering, ACK2 and END2 are unchanged. RSP transport
and producer queues remain raw; only archive storage changes. Native development requests
may append `:none` or `:zstd` before optional `:profile` to compare the two storage modes.

Original ACT2 captures and complete context directories are temporary import inputs. Project
storage persists facts, counts, bounded reports and provenance independently of them. Remove
the originals yourself after successful import; later project operations do not require them.
Ordered history and capture replay are not part of the imported projection. Replay or restore
requires an explicitly selected temporary input while it is available. `asm.trace.maxImportSizeMiB` defaults to 2048.
Raise it deliberately for larger files. `asm.trace.indexMode` supports full instruction indexing only.
See the [CLI evidence reference](https://github.com/uttori/asm/blob/master/packages/cli/GUIDE.md#offline-runtime-evidence).
Import validates ROM identity and the entire stream before publication. A failed, cancelled,
oversized, or stale-revision import cannot publish partial evidence. If import succeeds but source
generation preparation fails, inspect **Uttori Analysis** and retry **Analyze Source Project Evidence**
and **Prepare Regeneration** using the saved evidence. Preview and merge source separately.

## Explicit transfer boundaries

One boundary pair describes a DMA channel run or one HDMA payload burst, not an entire table or
frame. Reports distinguish complete, interrupted, and partial windows. A capture may start after
a transfer begins or stop before it ends. Raw bus totals count accesses, not transfers. Boundary
snapshots do not identify the CPU instructions that configured a channel.

Bus-only graphics reconstruction reports register-derived VRAM/CGRAM/OAM destination candidates.
Unknown setup and latch state remain unknown. Actual internal writes, suppression, and latch-only
outcomes require the separately negotiated PPU scope. Reports retain bounded detail and aggregate
totals. Ordered transfer history is outside the imported projection.

## Native file sink

The default sink streams through the debugger. A capable local runtime can instead write ACT2
directly, avoiding event transport through RSP/DAP:

```json
{
  "asm.debug.traceMode": "lossless-bus-ppu",
  "asm.debug.captureSink": "native-file"
}
```

The sidecar binds the capture to the selected ROM and the SHA-256 digest of the ares executable.
Native paths are not sent to arbitrary remote servers. The sink supports instruction, bus,
transfer, and PPU scopes without changing their evidence. It preserves existing destinations,
partial files, and symlinks. Stop drains and syncs the writer before no-clobber publication.

On failure, retain the partial artifact. Recovery validates CRCs, sequences, and checkpoints in
order and exposes only a valid prefix. It cannot resume the original session or manufacture
completion. Restart debugging to recover ordinary control, or use the failed-session `file-release`
protocol operation once the writer stops. Reset, unload, and disconnect invalidate active capture.
Directory and hardware power-loss guarantees beyond the platform sync operation are not promised.

## Live bus analysis

Live analysis is opt-in for native-file bus, transfer, and PPU scopes:

```json
{
  "asm.debug.traceMode": "lossless-bus-ppu",
  "asm.debug.captureSink": "native-file",
  "asm.debug.liveBusAnalysis": true,
  "asm.debug.liveBusMaxLagMiB": 256
}
```

Select a matching analysis project when recording starts. The status bar reports provisional
counts and unread durable bytes. **Assembly: Stop Live Bus Analysis** cancels analysis while
recording continues. Only one live worker runs at a time. Finish or cancel its catch-up before
starting another live analysis.

The worker reads only synced data, validates the archive, and publishes facts transactionally
after completion. Cancellation, lag overflow, corruption, replacement, worker failure, or a stale
project revision discards provisional analysis. The worker also observes import-size, distinct-fact,
and configured heap limits. Native recording remains available for later offline import.
Dense captures can outpace analysis indefinitely, so the backlog limit stops analysis instead of
allowing unbounded growth. Native allocation and filesystem buffers are outside the JavaScript heap.

## Decompressor and S-DSP assets

Record an S-CPU instruction capture with its default context. During `uttori-asm source import <project> <capture.act2>`, the importer checks the native event count, time window, ROM identity and stream digest. The capture's import note points to `.uttori-local/evidence/device-assets/<companion-sha256>.json`. Each report includes the source, archive, companion and native stream hashes. Paths inside the report resolve relative to that JSON file.

- **S-DD1 and SPC7110.** Each observed decoder start has a logical source, headerless ROM input ranges, output count, prefix and SHA-256. S-DD1 adds its channel, requested byte count and four mapping registers. SPC7110 adds its latched table bytes and offsets when observed, mode, seek in rows and initial stride. The first host read identifies a CPU caller when observed. Paired DMA destinations count writes per channel and B-bus address. Input ranges include lookahead and may contain repeated reads. Each range identifies the exact compressed bytes by digest. Retained extracts live under `compressed/`. The project's original raw source assets still supply these bytes to the assembler.
- **S-DSP.** Each key-on identifies a voice, source number and consumed ARAM directory pointer. Each completed BRR block consists of the observed header and four pairs of payload bytes. A complete contiguous decode from the witnessed start through the first END header produces a content-addressed `brr/<sha256>.brr`. The report records consumed end/loop pointers separately. Truncated or changing samples keep partial observations. A voice already playing at capture start becomes attributable at its next witnessed key-on. A ROM origin for a sample requires independent upload provenance.
- **Retention.** Counts span the entire window. A report keeps the first 64 decoder starts and 64 key-ons, up to 256 input ranges per retained transfer, a 32-byte output prefix, and the first 256 complete blocks and end-pointer reads per retained voice playback. Complete BRR extraction can span one 64 KiB ARAM image even when the block list is clipped. Distinct compressed files have a combined 4 MiB budget per report. Further retained ranges still have their offsets and hashes. `unretainedOutputBytes` counts output read before a witnessed start or after the transfer-example limit. The archive and raw context can be removed after import.

The optional native companion `device-assets.bin` uses 33-byte little-endian rows in capture order. Each starts with the primary master clock and instruction ordinal (u64 each), then an event kind (u8) and four u32 fields. The sealed `deviceAssetRows` count distinguishes an empty stream from an incomplete one. Earlier contexts omit both fields.

## Native tests

For the SA-1 live test, set `UTTORI_ARES_SA1_ORACLE_CAPTURE` to the primary ACT2
recording from `packages/plugin-snes/tests/fixtures/sa1-capture.asm`. The cartridge
exercises bank switching at the same PC, code copied into I-RAM, both accumulator
widths and all three vectors.

Native capture producers live in `fixtures/external/ares`. Run `gdb-capture`, `gdb-polling`,
`gdb-states`, and `gdb-famicom` CTest from that checkout after configuring with
`-DARES_BUILD_OPTIONAL_TARGETS=ON`. Local measurements do not establish realtime behavior for
every game, storage device, PPU implementation, or platform.

## Famicom PPU scope

`nes.cpu-bus-ppu` negotiates its own 128-byte NES record dictionary and reuses the
same durable transport. It records CPU, OAM DMA, DMC DMA and dummy bus reads,
actual PPU memory effects, render fetches, A12/mapper IRQ events and scroll/latch transitions. The
`nes.ppu-snapshot` named memory space exposes a halted NPP1 graphics view through
passive storage reads. NES context uses physical 2 KiB RAM images, a synchronized
state plus a capture-only supplement, controller polling samples, screenshots and
a canonical CPU/APU/PPU/mapper/controller endpoint. Instruction captures include a
full-window graphics companion. Replay requires full iNES and payload hashes plus
the matching machine profile. State loading and endpoint checks determine compatibility with
the current build. SNES context and serial-input schemas are unchanged. See [NES PPU evidence](./NES.md)
for the wire layout, supported boards, reader APIs and limits.
