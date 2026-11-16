import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";

import { sourceContentHash, sourceGit } from "@uttori/asm-disassembler/source-project";
import type {
  SourceInitializationResult,
  PreparedSourceGeneration,
} from "@uttori/asm-disassembler/source-project";
import type { SnesSourceBuild } from "@uttori/asm-plugin-snes/disassembler";
import * as vscode from "vscode";

/** Run both generated profiles against the local ares desktop build and the freshly initialized checkout. */
export async function runSourceImportSmoke(
  folder: vscode.WorkspaceFolder,
  extension: string,
): Promise<void> {
  const root = folder.uri.fsPath;
  const runtime = process.env.UTTORI_TEST_ARES_BUILD;
  assert.ok(runtime);
  const rom = (await fs.readdir(root)).find((name) => name.endsWith(".sfc"));
  assert.ok(rom);
  const original = path.join(root, rom);
  const originalHash = sourceContentHash(await fs.readFile(original));
  const workerHash = sourceContentHash(
    await fs.readFile(path.join(extension, "out/source-process.mjs")),
  );
  const init = await vscode.commands.executeCommand<SourceInitializationResult>(
    "uttori.tests.sourceInit",
    root,
    original,
  );
  assert.equal(init.verification.outputSha256, originalHash);
  await vscode.commands.executeCommand("asm.source.select", folder.uri);
  const bank = path.join(root, "source/banks/bank-000.asm");
  const bankText = await fs.readFile(bank, "utf8");
  assert.match(bankText, /STY\.w INIDISP/);
  const document = await vscode.workspace.openTextDocument(bank);
  await vscode.window.showTextDocument(document);
  const outlineDeadline = Date.now() + 15_000;
  while (true) {
    const symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
      "vscode.executeDocumentSymbolProvider",
      document.uri,
    );
    if (symbols?.length) {
      break;
    }
    assert.ok(Date.now() < outlineDeadline, "Imported bank outline never became available.");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const built = await vscode.commands.executeCommand<SnesSourceBuild>(
    "asm.source.buildProject",
    folder.uri,
  );
  assert.equal(built.verification.outputSha256, originalHash);
  await vscode.commands.executeCommand("uttori.tests.runtime", folder.uri.toString(), {
    backend: "ares",
    runtimeManifest: path.join(runtime, "ares-runtime-manifest.json"),
    emulator: path.join(runtime, "desktop-ui/ares.app/Contents/MacOS/ares"),
    runtimeDirectory: runtime,
  });
  const events = new Map<string, string[]>();
  const tracker = vscode.debug.registerDebugAdapterTrackerFactory("uttori-asm", {
    createDebugAdapterTracker(session) {
      const messages: string[] = [];
      events.set(session.id, messages);
      return {
        onDidSendMessage(message: {
          event?: string;
          command?: string;
          success?: boolean;
          message?: string;
        }) {
          if (message.event) {
            messages.push(message.event);
          }
          if (message.command === "launch" && message.success === false) {
            messages.push(message.message ?? "Launch failed");
          }
        },
      };
    },
  });
  async function launch(
    name: string,
    expectedProgram: string,
    expectedMap: string,
    expectedHash = originalHash,
  ): Promise<void> {
    const deadline = Date.now() + 20_000;
    assert.equal(await vscode.debug.startDebugging(folder, name), true, name);
    const session = vscode.debug.activeDebugSession;
    assert.ok(session);
    try {
      while (!events.get(session.id)?.includes("stopped")) {
        assert.ok(Date.now() < deadline, `${name}: ${events.get(session.id)?.join(", ")}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(session.configuration.program, expectedProgram);
      assert.equal(session.configuration.debugMap, expectedMap);
      assert.equal(session.configuration.outputSha256, expectedHash);
      console.log(`${name} reached a native ares stop.`);
    } finally {
      await vscode.debug.stopDebugging(session);
    }
  }
  try {
    await launch(
      "Run/Debug Original ROM",
      path.join(root, ".uttori-local/original.sfc"),
      path.join(root, ".uttori-local/original.debug.json"),
    );
    await launch("Run/Debug Rebuilt ROM", built.outputFile, built.debugMapFile);
    // Change one immediate operand without committing the source, then verify both profile bindings.
    const edited = bankText.replace("LDY.b #$8F", "LDY.b #$8E");
    assert.notEqual(edited, bankText);
    await fs.writeFile(bank, edited);
    try {
      const changed = await vscode.commands.executeCommand<SnesSourceBuild>(
        "asm.source.buildProject",
        folder.uri,
      );
      assert.notEqual(changed.verification.outputSha256, originalHash);
      await launch(
        "Run/Debug Rebuilt ROM",
        changed.outputFile,
        changed.debugMapFile,
        changed.verification.outputSha256,
      );
      await launch(
        "Run/Debug Original ROM",
        path.join(root, ".uttori-local/original.sfc"),
        path.join(root, ".uttori-local/original.debug.json"),
      );
    } finally {
      await fs.writeFile(bank, bankText);
    }
  } finally {
    tracker.dispose();
  }
  const prepare =
    await vscode.commands.executeCommand<PreparedSourceGeneration>("asm.source.prepare");
  assert.equal(prepare.generation.commit, init.generation);
  // The ordinary editor action stops after an unchanged Prepare; exercise the worker Preview too.
  const preview = await vscode.commands.executeCommand<{ resultTree: string; sourceTree: string }>(
    "uttori.tests.sourcePreview",
    root,
    init.generation,
  );
  assert.equal(preview.resultTree, preview.sourceTree);
  await vscode.commands.executeCommand("asm.source.regenerate");
  assert.equal(await fs.readFile(bank, "utf8"), bankText);
  assert.equal((await sourceGit(root, ["status", "--porcelain"])).stdout.toString(), "");
  assert.equal(sourceContentHash(await fs.readFile(original)), originalHash);
  const head = (await sourceGit(root, ["rev-parse", "HEAD"])).stdout.toString().trim();
  const capture = path.join(root, ".uttori-local/catalog-review.json");
  await fs.writeFile(
    capture,
    JSON.stringify({
      format: "uttori-asm-instruction-trace",
      schemaVersion: 1,
      architecture: "snes.65816",
      addressSpace: "snes.cpu",
      romContentSha256: originalHash,
      producer: { id: "fixture", revision: "catalog-review" },
      chunks: [{ sequenceStart: 1, addresses: [0x808000], droppedEvents: 0, active: false }],
    }),
  );
  assert.ok(
    await vscode.commands.executeCommand("asm.source.importCapture", vscode.Uri.file(capture)),
  );
  const entry = path.join(root, "source/main.asm");
  await fs.appendFile(entry, "\n; Saved edit in the same regeneration commit.\n");
  await fs.writeFile(path.join(root, "notes.md"), "Untracked notes in the reviewed tree.\n");
  await vscode.commands.executeCommand("asm.source.regenerate");
  const review = await vscode.commands.executeCommand<{
    commands: string[];
    incoming: { previewed: boolean };
  }>("uttori.tests.sourceTree");
  assert.equal(review.incoming.previewed, true);
  assert.ok(review.commands.includes("asm.source.apply"));
  const applied = await vscode.commands.executeCommand<{ phase: string }>("asm.source.apply");
  assert.equal(applied.phase, "verified");
  assert.equal((await sourceGit(root, ["rev-parse", "HEAD^1"])).stdout.toString().trim(), head);
  const changes = (
    await sourceGit(root, ["diff", "--name-only", "HEAD^1", "HEAD"])
  ).stdout.toString();
  assert.match(changes, /^\.uttori\/captures\.json$/m);
  assert.match(changes, /^\.uttori\/generation\.json$/m);
  assert.match(changes, /^source\/main\.asm$/m);
  assert.match(changes, /^notes\.md$/m);
  assert.equal((await sourceGit(root, ["status", "--porcelain"])).stdout.toString(), "");
  console.log(
    JSON.stringify({
      originalHash,
      workerHash,
      generation: init.generation,
      editor: vscode.version,
    }),
  );
}
