import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { gitTest as test } from "../ava-helper.js";

test("project assembly benchmark isolates builds and publishes a receipt only after verification", (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-som-benchmark-test-"));
  t.teardown(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const repo = fileURLToPath(new URL("../../", import.meta.url));
  const project = path.join(scratch, "project");
  fs.mkdirSync(path.join(project, ".uttori"), { recursive: true });
  fs.writeFileSync(path.join(project, "main.asm"), "lorom\norg $008000\ndb $ea, $60\n");
  fs.writeFileSync(
    path.join(project, "uttori-asm.config.json"),
    JSON.stringify({
      entryPoints: ["main.asm"],
      architecture: "snes.65816",
      target: "snes.sfc",
      plugins: [{ module: "snes", options: { checksumEnabled: false } }],
    }),
  );
  const original = path.join(scratch, "reference.sfc");
  const manifest = path.join(project, ".uttori/project.json");
  const git = (...args: string[]): string =>
    execFileSync(
      "git",
      ["-c", "user.name=Benchmark", "-c", "user.email=benchmark@example.invalid", ...args],
      { cwd: project, encoding: "utf8" },
    );
  const saveReference = (firstByte: number): void => {
    const bytes = Uint8Array.of(firstByte, 0x60);
    fs.writeFileSync(original, bytes);
    fs.writeFileSync(
      manifest,
      JSON.stringify({
        format: "uttori-source-project",
        version: 1,
        id: "assembly-benchmark-test",
        target: "snes.sfc",
        romSha256: createHash("sha256").update(bytes).digest("hex"),
        buildConfig: "uttori-asm.config.json",
        layout: ".uttori/layout.json",
        captures: ".uttori/captures.json",
        sourceRoots: ["main.asm"],
        researchRoots: [".uttori/research"],
      }),
    );
    git("add", ".");
    git("commit", "-qm", "Set benchmark reference");
  };
  git("init", "-q");
  saveReference(0xea);
  const receipt = path.join(scratch, "receipt.json");
  const run = (report: string): void => {
    execFileSync(
      process.execPath,
      [
        "--conditions=uttori-source",
        "--import=tsx",
        "scripts/benchmark-som-project.ts",
        "--project",
        project,
        "--rom",
        original,
        "--json",
        report,
        "--compare-bundle",
        "packages/cli/out/cli.mjs",
        "--repetitions",
        "2",
        "--operation",
        "debug",
      ],
      { cwd: repo, stdio: "pipe" },
    );
  };
  run(receipt);
  const text = fs.readFileSync(receipt, "utf8");
  const report: unknown = JSON.parse(text);
  t.like(report, {
    format: "uttori-som-assembly-benchmark",
    verification: { allRomsMatchOriginal: true, allDebugMapsMatch: true },
    samples: ["A", "B", "B", "A"].map((bundle) => ({ bundle, romBytes: 2 })),
  });
  t.false(text.includes(scratch));
  t.is(git("status", "--porcelain"), "");

  saveReference(0xeb);
  const failed = path.join(scratch, "failed.json");
  t.throws(() => run(failed), { message: /Assembly output differs from the reference ROM/ });
  t.false(fs.existsSync(failed));
});
