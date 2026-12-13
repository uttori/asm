import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runInNewContext } from "node:vm";

import { buildSync } from "esbuild";

import { readAssemblyBuildResult } from "#workflows/build-contracts";

import { createLinkedBuildFixture } from "../tests/fixtures/linked-build.js";
import { runGitTests } from "../tests/helpers/git.js";
import {
  checkedArchive,
  cliFiles,
  cliManifest,
  createConsumerEnvironment,
  guideExample,
  privateImports,
  stageCli,
} from "./package-consumers.js";

const root = process.cwd();
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-package-check-"));
const consumerEnvironment = createConsumerEnvironment(scratch);

/**
 * Runs a bounded child without a shell, retaining diagnostics on failure.
 * @param executable Program to launch.
 * @param args Literal argument vector.
 * @param cwd Working directory.
 * @returns Successful UTF-8 stdout.
 */
const run = (executable: string, args: string[], cwd: string): string => {
  const result = spawnSync(executable, args, {
    cwd,
    env: consumerEnvironment,
    encoding: "utf8",
    timeout: 180_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`${executable} ${args.join(" ")} failed:\n${result.stderr}\n${result.stdout}`, {
      cause: result.error,
    });
  }
  return result.stdout;
};

/**
 * Uses npm's JS entry point so Windows does not need a shell to execute npm.cmd.
 * @param args npm arguments.
 * @param cwd Working directory.
 * @returns npm stdout.
 */
const npm = (args: string[], cwd: string): string => {
  const executable = process.env.npm_execpath;
  assert.ok(executable, "Run this check through npm run pack:check.");
  return run(process.execPath, [executable, ...args], cwd);
};

/** Test an actual install, then return the original archive for publishing without a second pack. */
function installCli(consumer: string): string {
  const stage = path.join(scratch, "stage");
  stageCli(root, stage);
  const metadata = cliManifest(root);
  const inventory: unknown = JSON.parse(
    npm(["pack", "--json", "--offline", "--ignore-scripts", "--pack-destination", scratch], stage),
  );
  const archive = path.join(scratch, checkedArchive(inventory, metadata.version));
  const flags = [
    "install",
    "--offline",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "--package-lock=false",
  ];
  fs.mkdirSync(consumer);
  fs.writeFileSync(path.join(consumer, "package.json"), '{"private":true,"type":"module"}\n');
  // A cache populated by packing or the developer's npm install could conceal registry dependencies.
  consumerEnvironment.npm_config_cache = path.join(scratch, "empty-cache");
  npm([...flags, archive], consumer);
  const modules = path.join(consumer, "node_modules");
  assert.deepEqual(
    fs.readdirSync(modules).filter((name) => !name.startsWith(".")),
    ["uttori-asm"],
  );
  const installed = path.join(modules, "uttori-asm");
  assert.ok(!fs.lstatSync(installed).isSymbolicLink());
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(installed, "package.json"), "utf8")),
    metadata,
  );
  for (const [name, source] of Object.entries(cliFiles)) {
    assert.deepEqual(
      fs.readFileSync(path.join(installed, name)),
      fs.readFileSync(path.join(root, source)),
      `Installed bytes changed: ${name}`,
    );
  }
  const bin = path.join(installed, metadata.bin["uttori-asm"]);
  assert.ok(fs.readFileSync(bin, "utf8").startsWith("#!/usr/bin/env node\n"));
  if (process.platform !== "win32") {
    fs.accessSync(bin, fs.constants.X_OK);
  }
  // A static SQLite import anywhere in the single-file bundle would break even --help.
  assert.match(
    run(process.execPath, ["--no-experimental-sqlite", bin, "--help"], consumer),
    /Usage: uttori-asm/,
  );
  assert.match(
    npm(["exec", "--offline", "--", "uttori-asm", "--help"], consumer),
    /Usage: uttori-asm/,
  );
  // A private prefix exercises npm's global launcher without touching the user's global install.
  const prefix = path.join(scratch, "global");
  npm([...flags, "--global", "--prefix", prefix, archive], scratch);
  if (process.platform === "win32") {
    // Run the actual npm shim. The explicit relative path prevents resolution via PATH.
    assert.match(
      run(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", ".\\uttori-asm.cmd", "--help"], prefix),
      /Usage: uttori-asm/,
    );
  } else {
    assert.match(
      run(path.join(prefix, "bin/uttori-asm"), ["--help"], scratch),
      /Usage: uttori-asm/,
    );
  }
  checkLinkedBuild(bin, path.join(consumer, "linked project"));
  return archive;
}

/** Exercise the installed object and library readers after removing the module sources. */
function checkLinkedBuild(bin: string, directory: string): void {
  const { manifest, original } = createLinkedBuildFixture(directory);
  const invoke = (...args: string[]) => run(process.execPath, [bin, ...args], directory);
  const built = readAssemblyBuildResult(JSON.parse(invoke("build", manifest)));
  assert.ok(built.kind === "linked");
  assert.deepEqual(fs.readFileSync(built.outputFile), Buffer.from(original));
  for (const module of ["main", "helper"]) {
    invoke("assemble-object", `${module}.asm`, "--module", module);
  }
  invoke("library", "helpers.ulib", "helper.uobj");
  for (const file of ["main.asm", "helper.asm", "payload.bin", "helper.uobj"]) {
    fs.unlinkSync(path.join(directory, file));
  }
  fs.writeFileSync(
    manifest,
    JSON.stringify({
      format: "uttori-build",
      version: 1,
      recipe: built.recipeFile,
      objects: ["main.uobj"],
      libraries: ["helpers.ulib"],
      original: "original.sfc",
      outputDirectory: "build",
    }),
  );
  const linked = readAssemblyBuildResult(JSON.parse(invoke("link", manifest)));
  assert.deepEqual(fs.readFileSync(linked.outputFile), Buffer.from(original));
}

/**
 * Test internal declarations and browser entry points in a separate package scope.
 * Its import map and dependencies are deliberately invisible to the installed CLI.
 */
async function checkModuleContracts(
  aliases: Record<string, Record<string, string>>,
  installed: string,
): Promise<void> {
  const consumer = path.join(scratch, "contracts");
  fs.mkdirSync(consumer);
  for (const directory of ["node_modules", "packages"]) {
    fs.symlinkSync(path.join(root, directory), path.join(consumer, directory), "junction");
  }
  fs.writeFileSync(
    path.join(consumer, "package.json"),
    JSON.stringify({ private: true, type: "module", imports: aliases }),
  );
  const imports = Object.keys(aliases);
  fs.cpSync(path.join(root, "packages/plugin-author/src"), path.join(consumer, "src"), {
    recursive: true,
  });
  fs.copyFileSync(
    path.join(root, "packages/plugin-author/main.asm"),
    path.join(consumer, "main.asm"),
  );
  fs.writeFileSync(path.join(consumer, "exports.json"), JSON.stringify({ imports }));
  fs.cpSync(path.join(root, "tests", "package-consumer"), consumer, { recursive: true });
  // Run contributor examples verbatim against the compiled private modules.
  for (const [guide, script, description] of [
    ["PROJECTS.md", "analysis-workflow.mjs", "analysis workflow"],
    ["TRACES.md", "import-trace.mjs", "trace import"],
  ]) {
    const markdown = fs.readFileSync(path.join(root, "packages/disassembler", guide), "utf8");
    fs.writeFileSync(path.join(consumer, script), guideExample(markdown, description));
  }
  for (const fixture of [
    "ca65-v2.19-nmos-differential.json",
    "ca65-e11fb5c-cmos-vendor-differential.json",
    "ca65-e11fb5c-huc6280-m740-differential.json",
  ]) {
    fs.copyFileSync(
      path.join(root, "packages/plugin-65xx/tests/fixtures", fixture),
      path.join(consumer, fixture),
    );
  }
  console.log(run(process.execPath, ["consumer.mjs"], consumer).trim());

  // Type-check private imports against emitted declarations without source conditions.
  fs.writeFileSync(
    path.join(consumer, "public-api.mts"),
    imports
      .map(
        (specifier, index) =>
          `import * as api${index} from ${JSON.stringify(specifier)};\nvoid api${index};`,
      )
      .join("\n"),
  );
  fs.writeFileSync(
    path.join(consumer, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2024",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        outDir: "compiled",
        types: ["node"],
        typeRoots: [path.join(root, "node_modules", "@types")],
      },
      include: [
        "plugin-author.mts",
        "public-api.mts",
        "contract-plugin.mts",
        "contracts.mts",
        "storage.mts",
        "cli.mts",
        "asset-interchange.mts",
        "processors.mts",
        "traces.mts",
      ],
    }),
  );
  run(
    process.execPath,
    [path.join(root, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.json"],
    consumer,
  );
  // Compile private browser entry points and run them without Node globals.
  fs.writeFileSync(
    path.join(consumer, "portable-types.mts"),
    `
import type { ArchitectureEncoder, ArchitectureEncoderContext, ParsedInstructionOperands,
  ParsedOperand, InstructionResolutionFrame, OperandResolutionContext, ArchitectureDecodeContext,
  ArchitectureDecodeResult, ArchitectureDecoder, ArchitectureInstructionSpecification,
  DecodedInstruction, DecodedOperand, DecodedReference, InstructionFlow } from "#core";
import snes from "#plugin-snes";
void snes;
`,
  );
  fs.writeFileSync(
    path.join(consumer, "tsconfig.browser.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "Bundler",
        customConditions: ["browser"],
        strict: true,
        noEmit: true,
        skipLibCheck: false,
        types: ["node"],
        typeRoots: [path.join(root, "node_modules/@types")],
      },
      files: ["portable-types.mts"],
    }),
  );
  run(
    process.execPath,
    [path.join(root, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.browser.json"],
    consumer,
  );
  const portable = buildSync({
    stdin: {
      resolveDir: consumer,
      sourcefile: "portable-consumer.js",
      contents: `
    import {Assembler,MemoryAssemblyFileProvider,PluginManager} from "#core";
    import snes from "#plugin-snes";
    globalThis.portableResult=(async()=>{
      const manager=new PluginManager();await manager.activatePlugins([{plugin:snes}]);
      const assembler=new Assembler({environment:manager.freeze(),target:"snes.sfc",fileProvider:new MemoryAssemblyFileProvider({})});
      try {const program=assembler.buildProgramModel("lorom\\norg $808000\\nMain: db 2 * (3 + 4)\\ncheck bankcross off\\ndb (5+1)\\nfunction twice(x) = x*2\\nmacro Emit(x)\\ndb twice(<x>)\\nendmacro\\n%Emit(4)","main.asm");assembler.assembleProgram(JSON.parse(JSON.stringify(program)));return JSON.stringify([...assembler.getBinaryOutput()]);}
      finally {assembler.dispose();await manager.dispose();}
    })();
  `,
    },
    platform: "browser",
    conditions: ["browser"],
    bundle: true,
    write: false,
    format: "esm",
    logLevel: "silent",
  });
  const context = {
    portableResult: undefined as Promise<string> | undefined,
    TextEncoder,
    TextDecoder,
    structuredClone,
    Uint8Array,
    Uint16Array,
    Uint32Array,
    Int8Array,
    Int16Array,
    Int32Array,
    ArrayBuffer,
    DataView,
  };
  await runInNewContext(`(async () => { ${portable.outputFiles[0].text} })()`, context);
  assert.equal(await context.portableResult, "[14,6,8]");
  console.log("Internal browser conditions assemble without Node globals.");
  console.log(run(process.execPath, ["compiled/contracts.mjs"], consumer).trim());
  // The storage guide builds its database inside a newly committed source project.
  if (runGitTests) {
    console.log(run(process.execPath, ["compiled/storage.mjs"], consumer).trim());
  } else {
    console.log("Skipping local Git checks for the storage guide, source commands and asset interchange.");
  }
  console.log(run(process.execPath, ["compiled/processors.mjs"], consumer).trim());
  console.log(run(process.execPath, ["compiled/traces.mjs"], consumer).trim());
  console.log(run(process.execPath, ["compiled/plugin-author.mjs"], consumer).trim());
  // Check emitted declaration comments used by the local editor fixture.
  for (const [file, contract] of [
    ["core/dist/plugin/contracts.d.ts", "Copy all mutable descendants"],
    ["core/dist/plugin/manager.d.ts", "Each plugin commits independently"],
    ["plugin-loader-node/dist/loader.d.ts", "Serialize load/dispose calls"],
    ["plugin-loader-node/dist/types.d.ts", "Shallow merge:"],
    ["disassembler/dist/storage/sqlite-store.d.ts", "Run a synchronous unit"],
    ["disassembler/dist/model/project-types.d.ts", "Never publish"],
    ["disassembler/dist/project/project-transaction.d.ts", "Each supplied array"],
    ["cli/dist/index.d.ts", "No AbortSignal or signal handlers"],
    ["disassembler/dist/project/runtime-trace-project.d.ts", "A pointer-file error"],
    ["disassembler/dist/runtime/runtime-trace-file.d.ts", "2 GiB"],
    ["debug-adapter/dist/sidecar-client.d.ts", "Starts when queued"],
  ]) {
    assert.ok(
      fs.readFileSync(path.join(root, "packages", file), "utf8").includes(contract),
      `${file}: missing public contract JSDoc`,
    );
  }
  // The installed command must also accept plugins that carry their own dependencies.
  for (const [entry, name] of [
    ["packages/plugin-author/src/index.ts", "example"],
    ["tests/package-consumer/contract-plugin.mts", "contract-plugin"],
  ]) {
    buildSync({
      entryPoints: [entry],
      outfile: path.join(installed, name + ".mjs"),
      conditions: ["uttori-source"],
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node26",
    });
  }
  // The installed CLI also exercises assembly and analysis without a repository.
  const cliArgs = [path.join(consumer, "compiled/cli.mjs")];
  if (!runGitTests) {
    cliArgs.push("--skip-git");
  }
  console.log(run(process.execPath, cliArgs, installed).trim());
  if (runGitTests) {
    const assets = path.join(consumer, "compiled/asset-interchange.mjs");
    console.log(run(process.execPath, [assets], installed).trim());
  }
}

try {
  const aliases = privateImports(root);
  const installed = path.join(scratch, "installed");
  const archive = installCli(installed);
  await checkModuleContracts(aliases, installed);
  // Only expose the exact archive that passed installation and workflow tests.
  const destination = path.join(root, "release", path.basename(archive));
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  // Rename on the destination filesystem so an interrupted copy cannot leave a partial release.
  const pending = fs.mkdtempSync(path.join(path.dirname(destination), ".pack-"));
  try {
    const copy = path.join(pending, path.basename(archive));
    fs.copyFileSync(archive, copy);
    fs.renameSync(copy, destination);
  } finally {
    fs.rmSync(pending, { recursive: true, force: true });
  }
  const integrity = createHash("sha512").update(fs.readFileSync(destination)).digest("base64");
  console.log(`Verified ${path.relative(root, destination)} (sha512-${integrity})`);
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
