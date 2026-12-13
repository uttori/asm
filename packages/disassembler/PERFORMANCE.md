# Disassembler performance checks

Run benchmark commands from the repository root. The default suite creates deterministic
512 KiB, 2 MiB, and 4 MiB LoROM fixtures in memory. No game data is required.

```sh
npm run benchmark:disassembler -- --fast
npm run benchmark:disassembler -- --json /tmp/disassembler-local.json
```

The full suite defaults to one warmup and five measured repetitions. `--fast` selects only the
512 KiB fixture with no warmup and one repetition. Use `--warmups`,
`--repetitions`, `--fixture`, and `--operation` to isolate a comparison. Fixture and operation
lists are comma-separated.

## Measured operations

- Conservative 65816 analysis and native-source export.
- SQLite project publication and validated loading.
- Instruction-annotation projection.
- Transaction preparation and revision-checked commit.
- Instruction-trace validation, aggregation, and evidence merge.
- Backend-event translation through the Debug Adapter Protocol session.

Each repetition runs in a fresh Node process with `--expose-gc`. Fixture preparation happens
outside the timed boundary, followed by one requested garbage collection. Reports retain
baseline/end RSS and heap measurements, signed deltas, and the larger boundary sample.
`boundaryMax*` measures retained memory at those boundaries, not an in-operation peak.

## Comparing against a local baseline

Generate a report on the machine that will run the comparison. Use the same fixtures,
warmup count and repetition count in both runs.

```sh
npm run benchmark:disassembler -- --warmups 0 --repetitions 3 --json baseline.json
```

Review the measurements before deriving a budget. The policy checks the platform,
architecture, Node major version and CPU model.

```sh
node --conditions=uttori-source --import=tsx scripts/derive-disassembler-budgets.ts baseline.json budgets.json
npm run benchmark:disassembler -- --warmups 0 --repetitions 3 --budgets budgets.json --summary-only
```

Wall-time budgets use the greater of baseline p95 plus 50% or p95 plus 20 ms, rounded up to a
millisecond. RSS budgets use the greater of baseline maximum plus 15% or plus 64 MiB, rounded up
to 16 MiB. The policy records the report path and SHA-256. Measured reports record the policy and
source-report hashes. Ad hoc command-line thresholds cannot silently redefine the gate.

Use the same memory-sampling mode across runs. The measurements describe the
selected fixtures and host.

## Optional local ROM probe

`npm run benchmark:disassembler -- --fast --fixture secret-of-mana` uses the locally supplied Secret of Mana ROM and `.dizraw`
fixtures. It validates expected size/hash, creates temporary project/source data under the OS
temporary directory, and removes it after each operation. Reports exclude the private inputs,
their paths, and content hashes. This probe is separate from redistributable release fixtures.

## Full Git source assembly benchmark

Set `SOM_PROJECT` to a clean Secret of Mana Git source project and `SOM_ORIGINAL_ROM`
to your original ROM. From the toolkit checkout, run the benchmark against the bundled CLI.

```sh
node --conditions=uttori-source --import=tsx scripts/benchmark-som-project.ts \
  --project "$SOM_PROJECT" --rom "$SOM_ORIGINAL_ROM" --json som-assembly.json
```

The report records fresh CLI processes for ROM-only and debug assembly. It includes raw wall and CPU
times, OS high-water RSS, exit-boundary memory, output sizes, and aggregate statistics. Each run
compares the ROM with the original, and debug runs also verify that their maps are valid and
byte-identical. The report contains counts and runtime identities. Temporary build files are removed
after the run.

Use `--compare-bundle /path/to/candidate.mjs --operation debug --repetitions 7` to compare two CLI
bundles in alternating order. Set `--repetitions 1` for a smoke check. Use a fresh receipt filename
for each run. These measurements cover CLI assembly with shared filesystem caches. Source-build
publication and editor worker requests have separate timing boundaries.
