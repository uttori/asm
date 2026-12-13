import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { loadAnalysisProjectSnapshot } from "#disassembler";
import { sourceGit } from "#disassembler/source-project";

const consumer = process.cwd();
const runGitTests = !process.argv.includes("--skip-git");
// The test driver can inspect fixtures with private libraries. Its children have only the staged CLI.
const executable = path.join(consumer, "node_modules/uttori-asm/out/cli.mjs");
const scratch = fs.mkdtempSync(path.join(consumer, "cli paths with spaces "));

/** Launch the shipped executable with literal argv, never shell interpolation. */
const invoke = (args: string[], expected = 0): ReturnType<typeof spawnSync> => {
  const result = spawnSync(process.execPath, [executable, ...args], {
    cwd: scratch,
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 1024 * 1024,
  });
  assert.equal(
    result.status,
    expected,
    `${result.error ?? ""}\n${result.stdout}\n${result.stderr}`,
  );
  if (expected === 1) {
    assert.ok(String(result.stderr).trim(), "Failures need stderr diagnostics.");
  }
  return result;
};

/** Three reset instructions. Unused vectors are zero to avoid accidental unbounded fixture paths. */
const fixtureRom = (headerSize: number): Uint8Array => {
  const content = new Uint8Array(0x8000).fill(0xdb);
  content.set([0xea, 0xea, 0xdb]);
  content.fill(0x20, 0x7fc0, 0x7fd5);
  content.set(new TextEncoder().encode("CLI FIXTURE"), 0x7fc0);
  content[0x7fd5] = 0x20;
  content[0x7fd7] = 5;
  content.set([0xcb, 0xed, 0x34, 0x12], 0x7fdc);
  content.fill(0, 0x7fe0);
  content.set([0, 0x80], 0x7ffc);
  const image = new Uint8Array(content.length + headerSize).fill(0x5a);
  image.set(content, headerSize);
  return image;
};

/** Interrupt only after the loader enters a waiting plugin, before any artifact can be published. */
const interruptAssembly = async (source: string, output: string, plugin: string): Promise<void> => {
  const child = spawn(process.execPath, [executable, source, output, "--plugin", plugin], {
    cwd: scratch,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let ready = false;
  let stdout = "";
  let stderr = "";
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`CLI did not reach its interruptible fixture: ${stderr}`));
    }, 15_000);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      if (!ready && stdout.includes("CLI_TEST_READY")) {
        ready = true;
        child.kill("SIGINT");
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error instanceof Error ? error : new Error(String(error)));
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      try {
        assert.equal(ready, true, stderr);
        assert.notEqual(code, 0);
        // Windows implements kill through termination rather than POSIX signal delivery.
        if (process.platform !== "win32") {
          assert.equal(signal, "SIGINT");
        }
        resolve();
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  });
};

try {
  assert.equal(String(invoke(["--help"]).stderr), "");
  for (const args of [
    [],
    ["--unknown"],
    ["assemble", "missing.asm"],
    ["assemble", "missing.asm", "--debug=false"],
    ["analyze", "missing", "extra", "--rom", "missing.sfc"],
    ["export", "missing", "--debug"],
    ["assemble", "main.asm", "--target"],
    ["analyze", "missing", "--entry=0x1000000"],
    ["analyze", "missing", "--max-work-items=0"],
  ]) {
    assert.equal(String(invoke(args, 1).stdout), "");
  }
  for (const command of ["analyze"]) {
    assert.match(String(invoke([command, "missing"], 1).stderr), /--rom is required/);
  }

  // Saved built-in module names must work without packages in the project or its ancestors.
  const raw = path.join(scratch, "raw.asm");
  fs.writeFileSync(raw, "org $8000\nlda #$12\nsta $34\n");
  const plugin = "65xx";
  const options = {
    plugins: [{ module: plugin, options: { origin: 32768 } }],
    target: "65xx.raw",
    architecture: "65xx.6502",
  };
  fs.writeFileSync(path.join(scratch, "raw.json"), JSON.stringify(options));
  invoke([raw, "raw.bin", "--config", "raw.json"]);
  invoke([
    "assemble",
    raw,
    "flags.bin",
    "--plugin",
    plugin,
    "--target",
    options.target,
    "--architecture",
    options.architecture,
    "--plugin-option",
    plugin + ":origin=32768",
  ]);
  for (const file of ["raw.bin", "flags.bin"]) {
    assert.equal(fs.readFileSync(path.join(scratch, file)).toString("hex"), "a9128534");
  }
  assert.match(
    String(invoke([raw, "--plugin", "missing-plugin"], 1).stderr),
    /PLUGIN_MODULE_NOT_FOUND/,
  );
  fs.writeFileSync(path.join(scratch, "example.asm"), "org 0\nmark\nbyte\n");
  invoke(["example.asm", "example.bin", "--plugin", "../example.mjs", "--target", "example.raw"]);
  assert.deepEqual([...fs.readFileSync(path.join(scratch, "example.bin"))], [0x42]);

  // A third-party package belongs to the project. It must resolve from the configuration
  // directory even when the CLI and the working directory are both elsewhere.
  const projectPlugins = path.join(scratch, "configured", "node_modules", "example-plugin");
  fs.mkdirSync(projectPlugins, { recursive: true });
  fs.copyFileSync(path.join(consumer, "example.mjs"), path.join(projectPlugins, "entry.mjs"));
  fs.writeFileSync(
    path.join(projectPlugins, "package.json"),
    JSON.stringify({
      name: "example-plugin",
      exports: { import: "./entry.mjs" },
    }),
  );
  fs.writeFileSync(
    path.join(scratch, "configured", "plugins.json"),
    JSON.stringify({
      plugins: [{ module: "example-plugin", options: { byte: 67 } }],
      target: "example.raw",
    }),
  );
  invoke(["example.asm", "configured.bin", "--config", "configured/plugins.json"]);
  assert.deepEqual([...fs.readFileSync(path.join(scratch, "configured.bin"))], [0x43]);

  if (runGitTests) {
    // Compare the native source host and the bare assembler on the same generated iNES project.
    const nes = Buffer.alloc(16 + 16384 + 8192);
    nes.set([0x4e, 0x45, 0x53, 0x1a, 1, 1]);
    nes.set([0xa9, 1, 0x8d, 0, 0x20, 0x60], 16);
    for (const vector of [0x3ffa, 0x3ffc, 0x3ffe]) {
      nes.writeUInt16LE(0x8000, 16 + vector);
    }
    fs.writeFileSync(path.join(scratch, "fixture.nes"), nes);
    invoke(["source", "init", "nes-project", "fixture.nes"]);
    const nesBuild = JSON.parse(String(invoke(["source", "build", "nes-project"]).stdout));
    assert.deepEqual(fs.readFileSync(nesBuild.outputFile), nes);
    invoke([
      "nes-project/source/main.asm",
      "direct.nes",
      "--config",
      "nes-project/source/uttori-asm.config.json",
    ]);
    assert.deepEqual(fs.readFileSync(path.join(scratch, "direct.nes")), nes);
  }

  const source = path.join(scratch, "main file.asm");
  const sourceText = "norom\norg $000000\ndb $42\n";
  fs.writeFileSync(source, sourceText);
  invoke([source]);
  assert.deepEqual([...fs.readFileSync(path.join(scratch, "main file.sfc"))], [0x42]);
  const output = path.join(scratch, "new build", "image.sfc");
  const map = path.join(scratch, "new maps", "image.json");
  const npm = process.env.npm_execpath;
  assert.ok(npm, "This consumer runs through npm run pack:check.");
  const npmResult = spawnSync(
    process.execPath,
    [npm, "exec", "--offline", "--", "uttori-asm", source, output, "--debug-map", map],
    {
      cwd: consumer,
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  assert.equal(npmResult.status, 0, `${npmResult.stderr}\n${npmResult.stdout}`);
  assert.deepEqual([...fs.readFileSync(output)], [0x42]);
  assert.ok(fs.readFileSync(map, "utf8").includes("main file.asm"));
  invoke([source, output]); // Successful explicit replacement is the assembly contract.
  fs.writeFileSync(output, "previous output");
  invoke([source, output, "--debug-map", source], 1);
  invoke([source, output, "--debug-map", path.dirname(output)], 1);
  invoke([source, output, "--debug-map", output], 1);
  invoke([source, source], 1);
  assert.equal(fs.readFileSync(output, "utf8"), "previous output");
  assert.equal(fs.readFileSync(source, "utf8"), sourceText);
  fs.writeFileSync(source, "this_is_not_an_instruction\n");
  invoke([source, output], 1);
  assert.equal(fs.readFileSync(output, "utf8"), "previous output");
  fs.writeFileSync(source, sourceText);
  invoke([source, output, "--config", "missing-config.json"], 1);
  const config = path.join(scratch, "bad-config.json");
  fs.writeFileSync(config, "{");
  invoke([source, output, "--config", config], 1);
  assert.equal(fs.readFileSync(output, "utf8"), "previous output");

  const base = path.join(scratch, "base image.sfc");
  fs.writeFileSync(base, Buffer.from([1, 2, 3]));
  invoke([source, output, "--base-image", base]);
  assert.deepEqual([...fs.readFileSync(output)], [0x42, 2, 3]);
  assert.deepEqual([...fs.readFileSync(base)], [1, 2, 3]);
  fs.writeFileSync(path.join(scratch, "--literal.asm"), sourceText);
  invoke(["assemble", "--", "--literal.asm", "literal.sfc"]);

  for (const headerSize of [0, 512]) {
    const rom = path.join(scratch, `game ${headerSize}.sfc`);
    const project = path.join(scratch, `game ${headerSize}.analysis`);
    const exported = path.join(scratch, `game ${headerSize}.source`);
    fs.writeFileSync(rom, fixtureRom(headerSize));
    invoke(["disassemble", rom, "--mapper=lorom", `--header-size=${headerSize}`]);
    const created = loadAnalysisProjectSnapshot(project);
    invoke(["disassemble", rom, project, "--mapper=lorom"], 1);
    assert.deepEqual(loadAnalysisProjectSnapshot(project), created);
    invoke(["project-validate", project, "--rom", rom]);
    const bounded = invoke(["analyze", project, "--rom", rom, "--max-work-items=1"]);
    assert.match(String(bounded.stdout), /Incomplete:/);
    invoke([
      "analyze",
      project,
      "--rom",
      rom,
      "--entry=$008000",
      "--max-work-items=100",
      "--max-call-depth=8",
    ]);
    const trace = path.join(scratch, "trace.json");
    fs.writeFileSync(
      trace,
      JSON.stringify({
        format: "uttori-asm-instruction-trace",
        schemaVersion: 1,
        architecture: "snes.65816",
        addressSpace: "snes.cpu",
        romContentSha256: created.manifest.rom.contentSha256,
        producer: { id: "cli-test", revision: "fixture" },
        chunks: [
          { sequenceStart: 1, addresses: [0x808000, 0x808001], droppedEvents: 0, active: false },
        ],
      }),
    );
    invoke(["evidence-import", project, "--rom", rom, "--instruction-trace", trace]);
    // The remaining checks for this ROM initialize a repository and merge source edits.
    if (!runGitTests) {
      continue;
    }
    const analyzed = loadAnalysisProjectSnapshot(project);
    invoke(["source", "init", exported, rom, "--mapper", "lorom"]);
    const build = JSON.parse(String(invoke(["source", "build", exported]).stdout));
    assert.deepEqual(fs.readFileSync(build.outputFile), fs.readFileSync(rom).subarray(headerSize));
    const entry = path.join(exported, "source/main.asm");
    fs.appendFileSync(entry, "; keep my local edit\n");
    const editedEntry = fs.readFileSync(entry);
    // Regeneration is deterministic: unchanged inputs reproduce the accepted generation, and
    // applying it again leaves both HEAD and the uncommitted edit untouched.
    const reproduced = JSON.parse(String(invoke(["source", "prepare", exported]).stdout));
    assert.equal(reproduced.unchanged, true);
    const initialHead = (await sourceGit(exported, ["rev-parse", "HEAD"])).stdout.toString();
    invoke(["source", "apply", exported, reproduced.generation.commit]);
    assert.equal((await sourceGit(exported, ["rev-parse", "HEAD"])).stdout.toString(), initialHead);
    assert.deepEqual(fs.readFileSync(entry), editedEntry);
    // A committed research label changes the generation; Apply integrates the previewed edit.
    const projectId = JSON.parse(
      fs.readFileSync(path.join(exported, ".uttori/project.json"), "utf8"),
    ).id;
    const labelId = "fixture.label.ResetEntry";
    fs.mkdirSync(path.join(exported, ".uttori/research"), { recursive: true });
    fs.writeFileSync(
      path.join(exported, ".uttori/research/labels.json"),
      JSON.stringify({
        format: "uttori-research",
        version: 1,
        project: projectId,
        romSha256: createHash("sha256")
          .update(fs.readFileSync(rom).subarray(headerSize))
          .digest("hex"),
        decisions: [
          {
            collection: "labels",
            id: labelId,
            value: {
              id: labelId,
              name: "ResetEntry",
              sourceName: "ResetEntry",
              addressSpace: "snes.cpu",
              address: 0x8000,
              analysisEntryPoint: false,
              evidence: [],
            },
          },
        ],
      }),
    );
    await sourceGit(exported, ["add", ".uttori/research/labels.json"]);
    await sourceGit(exported, ["commit", "-m", "Name the reset entry"]);
    const prepared = JSON.parse(String(invoke(["source", "prepare", exported]).stdout));
    assert.equal(prepared.unchanged, false);
    invoke(["source", "apply", exported, prepared.generation.commit], 1);
    invoke(["source", "preview", exported, prepared.generation.commit]);
    // The CLI finishes a conflict-free merge as part of Apply.
    invoke(["source", "apply", exported, prepared.generation.commit]);
    const applied = JSON.parse(String(invoke(["source", "status", exported]).stdout));
    assert.equal(applied.phase, "verified");
    // A real merge can check out the preserved edit with CRLF when core.autocrlf is enabled.
    assert.match(fs.readFileSync(entry, "utf8"), /; keep my local edit\r?\n$/);
    assert.equal((await sourceGit(exported, ["status", "--porcelain"])).stdout.toString(), "");
    assert.match(
      fs.readFileSync(path.join(exported, "source/banks/bank-000.asm"), "utf8"),
      /^ResetEntry:/m,
    );
    const rebuilt = JSON.parse(String(invoke(["source", "build", exported]).stdout));
    assert.deepEqual(
      fs.readFileSync(rebuilt.outputFile),
      fs.readFileSync(rom).subarray(headerSize),
    );
    const privateRom = path.join(exported, ".uttori-local/original.sfc");
    const original = fs.readFileSync(privateRom);
    const wrong = Buffer.from(original);
    wrong[headerSize] ^= 1;
    fs.writeFileSync(privateRom, wrong);
    assert.match(
      String(invoke(["source", "prepare", exported], 1).stderr),
      /rom.*(identity|mismatch)|identity.*rom/i,
    );
    fs.writeFileSync(privateRom, original);
    assert.deepEqual(loadAnalysisProjectSnapshot(project), analyzed);
  }

  const corrupt = path.join(scratch, "corrupt project");
  fs.mkdirSync(corrupt);
  fs.writeFileSync(path.join(corrupt, "analysis.json"), "{");
  invoke(["project-validate", corrupt], 1);
  assert.deepEqual(fs.readdirSync(corrupt), ["analysis.json"]);
  const occupied = path.join(scratch, "occupied project");
  fs.mkdirSync(occupied);
  fs.writeFileSync(path.join(occupied, "user.txt"), "keep");
  invoke(["disassemble", path.join(scratch, "game 0.sfc"), occupied, "--mapper=lorom"], 1);
  assert.deepEqual(fs.readdirSync(occupied), ["user.txt"]);

  // Both session and plugin disposal fail. runCli must still attempt plugin cleanup and return 1.
  const cleanupSource = path.join(scratch, "cleanup.asm");
  fs.writeFileSync(cleanupSource, "org 0\ntypedmark 1\n");
  const failingPlugin = path.join(scratch, "cleanup-plugin.mjs");
  fs.writeFileSync(
    failingPlugin,
    `
    import base from ${JSON.stringify(pathToFileURL(path.join(consumer, "contract-plugin.mjs")).href)};
    export default { ...base, async activate(context) {
      const owned = await base.activate({ ...context, registerLifecycle(contribution) {
        context.registerLifecycle({ ...contribution, create(host) {
          return { ...contribution.create(host), onSessionDispose() {
            console.error("SESSION_CLEANUP_ATTEMPTED"); throw new Error("session cleanup failed");
          } };
        }});
      }});
      return { async dispose() { await owned?.dispose(); console.error("PLUGIN_CLEANUP_ATTEMPTED"); throw new Error("plugin cleanup failed"); } };
    }};
  `,
  );
  const cleanup = invoke(
    [cleanupSource, output, "--plugin", failingPlugin, "--target", "consumer.target"],
    1,
  );
  assert.match(String(cleanup.stderr), /SESSION_CLEANUP_ATTEMPTED/);
  assert.match(String(cleanup.stderr), /PLUGIN_CLEANUP_ATTEMPTED/);
  assert.match(String(cleanup.stdout), /Success: Output written/);
  assert.deepEqual([...fs.readFileSync(output)], [1]);

  const waitingPlugin = path.join(scratch, "waiting-plugin.mjs");
  fs.writeFileSync(
    waitingPlugin,
    `
    console.log("CLI_TEST_READY");
    setInterval(() => {}, 1000);
    await new Promise(() => {});
    export default {};
  `,
  );
  fs.writeFileSync(output, "before interruption");
  await interruptAssembly(source, output, waitingPlugin);
  assert.equal(fs.readFileSync(output, "utf8"), "before interruption");
  assert.equal(fs.readFileSync(source, "utf8"), sourceText);
  console.log(
    "Installed CLI: core workflows, npm exec, spaced paths, overwrite guards, stale inputs, errors, cleanup, and interruption passed",
  );
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
