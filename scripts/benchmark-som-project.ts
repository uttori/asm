import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { gunzipSync } from "node:zlib";

import { validateDebugMap } from "../packages/core/src/debug-map.js";
import { parseSourceProject } from "../packages/disassembler/src/source-project/project.js";
import { benchmarkStatistics } from "./benchmark-report.js";

const usageText = `Usage: node --conditions=uttori-source --import=tsx scripts/benchmark-som-project.ts
  --project <clean Git source checkout> --rom <original ROM> --json <new receipt>
  [--bundle <CLI>] [--compare-bundle <CLI>] [--operation <rom|debug>] [--repetitions <positive integer>]
`;
const { values } = parseArgs({
  options: {
    project: { type: "string" },
    rom: { type: "string" },
    json: { type: "string" },
    bundle: { type: "string", default: "packages/cli/out/cli.mjs" },
    "compare-bundle": { type: "string" },
    operation: { type: "string" },
    repetitions: { type: "string", default: "3" },
    help: { type: "boolean" },
  },
});
if (values.help) {
  process.stdout.write(usageText);
  process.exit(0);
}
assert.ok(values.project && values.rom && values.json, usageText);
const repetitions = Number(values.repetitions);
assert.ok(
  Number.isSafeInteger(repetitions) && repetitions > 0,
  "--repetitions must be a positive integer.",
);
assert.ok(
  values.operation === undefined || values.operation === "rom" || values.operation === "debug",
  "--operation must be rom or debug.",
);

const root = fs.realpathSync(values.project);
const receipt = path.join(fs.realpathSync(path.dirname(values.json)), path.basename(values.json));
const receiptRelative = path.relative(root, receipt);
assert.ok(
  receiptRelative.startsWith(`..${path.sep}`) || path.isAbsolute(receiptRelative),
  "Write the receipt outside the measured checkout.",
);
assert.ok(!fs.existsSync(receipt), "Choose a new receipt file.");
const git = (...args: string[]): string =>
  execFileSync("git", ["-c", "core.fsmonitor=false", ...args], {
    cwd: root,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    encoding: "utf8",
  }).trimEnd();
assert.equal(fs.realpathSync(git("rev-parse", "--show-toplevel")), root);
const head = git("rev-parse", "HEAD");
const assertProjectCurrent = (): void => {
  assert.equal(git("rev-parse", "HEAD"), head, "Project revision changed during the benchmark.");
  assert.equal(
    git("status", "--porcelain=v1", "--untracked-files=all"),
    "",
    "Benchmark requires a clean source checkout.",
  );
};
assertProjectCurrent();

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Accept the emitter's envelope before checking the map fingerprint and its ROM binding. */
function isMapEnvelope(value: unknown): value is Parameters<typeof validateDebugMap>[0] {
  return (
    isRecord(value) &&
    typeof value.format === "string" &&
    typeof value.schemaVersion === "number" &&
    isRecord(value.fingerprint) &&
    typeof value.fingerprint.algorithm === "string" &&
    typeof value.fingerprint.value === "string" &&
    isRecord(value.output) &&
    typeof value.output.size === "number" &&
    typeof value.output.sha256 === "string" &&
    Array.isArray(value.sources) &&
    Array.isArray(value.ranges) &&
    [value.instructions, value.fields, value.assets].every(
      (rows) => rows === undefined || Array.isArray(rows),
    )
  );
}

const project = parseSourceProject(
  JSON.parse(fs.readFileSync(path.join(root, ".uttori/project.json"), "utf8")),
);
const original = fs.readFileSync(fs.realpathSync(values.rom));
assert.equal(
  sha256(original),
  project.romSha256,
  "The reference ROM differs from the project binding.",
);
const config = path.join(root, project.buildConfig);
const buildConfig: unknown = JSON.parse(fs.readFileSync(config, "utf8"));
assert.ok(typeof buildConfig === "object" && buildConfig !== null && "entryPoints" in buildConfig);
const { entryPoints } = buildConfig;
assert.ok(
  Array.isArray(entryPoints) && entryPoints.length === 1 && typeof entryPoints[0] === "string",
  "This assembly benchmark requires exactly one configured entry point.",
);
const bundles = [values.bundle];
if (values["compare-bundle"]) {
  bundles.push(values["compare-bundle"]);
}
const bundleInputs = bundles.map((file) => {
  const executable = fs.realpathSync(file);
  return { executable, sha256: sha256(fs.readFileSync(executable)) };
});

// Use the child's OS high-water RSS. Exit-hook heap figures are boundary observations.
const telemetry = `import { writeFileSync } from "node:fs";
  process.on("exit", () => writeFileSync(3, JSON.stringify({
    versions: { node: process.versions.node, v8: process.versions.v8, electron: process.versions.electron },
    usage: process.resourceUsage(),
    endMemory: process.memoryUsage()
  })));`;
const preload = `data:text/javascript,${encodeURIComponent(telemetry)}`;
const samples = [];
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-som-benchmark-"));
try {
  const output = path.join(scratch, "benchmark.sfc");
  const legacyMap = `${output}.debug.json`;
  let debugHash: string | undefined;
  let debugRows;
  const operations = values.operation ? [values.operation] : ["rom", "debug"];
  for (let repetition = 0; repetition < repetitions; repetition++) {
    // Reverse the complete order on alternate repetitions to balance cache and thermal drift.
    const cases = operations.flatMap((operation) =>
      bundleInputs.map((bundle, index) => ({ operation, bundle, label: index === 0 ? "A" : "B" })),
    );
    if (repetition % 2 !== 0) {
      cases.reverse();
    }
    for (const { operation, bundle, label } of cases) {
      const args = ["--import", preload, bundle.executable, "assemble", "--config", config];
      if (operation === "debug") {
        args.push("--debug");
      }
      args.push("--", entryPoints[0], output);
      const started = performance.now();
      const child = spawnSync(process.execPath, args, {
        cwd: path.dirname(config),
        env: { ...process.env, NODE_OPTIONS: "", NODE_DISABLE_COMPILE_CACHE: "1" },
        stdio: ["ignore", "pipe", "pipe", "pipe"],
        encoding: "utf8",
      });
      const wallMs = performance.now() - started;
      if (child.error || child.status !== 0) {
        throw new Error(`Assembly failed (${child.signal ?? child.status})\n${child.stderr}`, {
          cause: child.error,
        });
      }
      const telemetryJson = child.output[3];
      assert.ok(telemetryJson, "Assembler exited without resource telemetry.");
      const metrics: unknown = JSON.parse(telemetryJson);
      assert.ok(isRecord(metrics) && isRecord(metrics.usage) && isRecord(metrics.endMemory));
      const { maxRSS, userCPUTime, systemCPUTime } = metrics.usage;
      const { heapUsed, external, arrayBuffers } = metrics.endMemory;
      assert.ok(
        typeof maxRSS === "number" &&
          maxRSS > 0 &&
          typeof userCPUTime === "number" &&
          typeof systemCPUTime === "number" &&
          typeof heapUsed === "number" &&
          typeof external === "number" &&
          typeof arrayBuffers === "number",
        "Invalid child resource telemetry.",
      );
      const { versions } = metrics;
      assert.ok(
        isRecord(versions) && typeof versions.node === "string" && typeof versions.v8 === "string",
      );
      const built = fs.readFileSync(output);
      assert.ok(original.equals(built), "Assembly output differs from the reference ROM.");
      fs.unlinkSync(output);
      let debugBytes = 0;
      if (operation === "debug") {
        const compressed = fs.existsSync(legacyMap + ".gz");
        const mapFile = compressed ? legacyMap + ".gz" : legacyMap;
        const stored = fs.readFileSync(mapFile);
        const bytes = compressed ? gunzipSync(stored) : stored;
        const digest = sha256(bytes);
        if (debugHash === undefined) {
          // Verify the map once. Every other sample must reproduce these exact serialized bytes.
          const map: unknown = JSON.parse(bytes.toString("utf8"));
          assert.ok(isMapEnvelope(map), "Invalid generated debug map envelope.");
          assert.deepEqual(validateDebugMap(map, built), [], "Invalid generated debug map.");
          debugRows = {
            sources: map.sources.length,
            ranges: map.ranges.length,
            instructions: map.instructions?.length ?? 0,
            fields: map.fields?.length ?? 0,
            assets: map.assets?.length ?? 0,
          };
          debugHash = digest;
        }
        assert.equal(digest, debugHash, "Debug maps differ across samples.");
        debugBytes = stored.byteLength;
        fs.unlinkSync(mapFile);
      }
      const sample = {
        bundle: label,
        operation,
        repetition: repetition + 1,
        versions: {
          node: versions.node,
          v8: versions.v8,
          electron: typeof versions.electron === "string" ? versions.electron : undefined,
        },
        wallMs,
        userCpuMs: userCPUTime / 1000,
        systemCpuMs: systemCPUTime / 1000,
        peakRssBytes: maxRSS * 1024,
        endHeapUsedBytes: heapUsed,
        endExternalBytes: external,
        endArrayBufferBytes: arrayBuffers,
        romBytes: built.byteLength,
        debugBytes,
      };
      samples.push(sample);
      console.log(
        `${label} ${operation} ${sample.repetition}/${repetitions}  ${Math.round(wallMs)} ms  ${Math.round(sample.peakRssBytes / 2 ** 20)} MiB peak RSS`,
      );
    }
  }
  assertProjectCurrent();
  for (const bundle of bundleInputs) {
    assert.equal(
      sha256(fs.readFileSync(bundle.executable)),
      bundle.sha256,
      "A benchmark bundle changed.",
    );
  }
  const groups = Map.groupBy(samples, (sample) => `${sample.bundle}/${sample.operation}`);
  const summary = Object.fromEntries(
    [...groups].map(([key, group]) => [
      key,
      {
        wallMs: benchmarkStatistics(group.map((sample) => sample.wallMs)),
        cpuMs: benchmarkStatistics(group.map((sample) => sample.userCpuMs + sample.systemCpuMs)),
        peakRssBytes: benchmarkStatistics(group.map((sample) => sample.peakRssBytes)),
      },
    ]),
  );
  // Retain counts and timing, with no private paths, ROM/map hashes, or game content.
  fs.writeFileSync(
    receipt,
    JSON.stringify(
      {
        format: "uttori-som-assembly-benchmark",
        version: 1,
        host: {
          platform: os.platform(),
          release: os.release(),
          arch: os.arch(),
          cpu: os.cpus()[0]?.model,
          ramBytes: os.totalmem(),
        },
        projectHead: head,
        bundleSha256: bundleInputs.map((bundle) => bundle.sha256),
        cache: "Fresh process per run. Filesystem cache not controlled.",
        verification: {
          allRomsMatchOriginal: true,
          allDebugMapsMatch: debugHash === undefined ? null : true,
        },
        debugRows,
        samples,
        summary,
      },
      null,
      2,
    ) + "\n",
    { flag: "wx" },
  );
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
