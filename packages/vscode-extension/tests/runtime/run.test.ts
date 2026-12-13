import childProcess, { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import test from "ava";
import sinon from "sinon";

import { runAres } from "../../src/runtime/run.js";

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

test.serial(
  "Run starts ares directly and Watch validates replacements before stopping its child",
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ares path "));
    t.teardown(() => fs.rmSync(root, { recursive: true, force: true }));
    const program = path.join(root, "game & demo.nes");
    const bytes = Buffer.from([0x4e, 0x45, 0x53, 0x1a, 1, 0]);
    fs.writeFileSync(program, bytes);
    const binding = {
      backend: "ares" as const,
      emulator: process.execPath,
      settingsDirectory: path.join(root, "settings"),
      saveDirectory: path.join(root, "my saves"),
    };
    const current = new ChildProcess();
    const next = new ChildProcess();
    const spawn = sinon.stub(childProcess, "spawn");
    t.teardown(() => spawn.restore());
    spawn.onFirstCall().callsFake(() => {
      queueMicrotask(() => current.emit("spawn"));
      return current;
    });
    const stop = sinon.stub(current, "kill").callsFake(() => {
      queueMicrotask(() => current.emit("exit", 0));
      return true;
    });
    const launched = await runAres(binding, program, digest(bytes));
    t.is(launched, current);
    t.true(
      spawn.calledOnceWithExactly(
        process.execPath,
        [
          "--system",
          "Famicom",
          "--settings-file",
          path.join(binding.settingsDirectory, "settings.bml"),
          "--setting",
          "Paths/Saves=" + path.join(binding.saveDirectory, path.sep),
          program,
        ],
        { cwd: binding.settingsDirectory, stdio: "ignore", shell: false },
      ),
    );
    t.true(fs.statSync(binding.saveDirectory).isDirectory());
    await t.throwsAsync(runAres(binding, program, "0".repeat(64), current), {
      message: /ROM differs/,
    });
    await t.throwsAsync(runAres({ ...binding, emulator: root }, program, undefined, current), {
      message: /Cannot run ares/,
    });
    t.true(stop.notCalled);
    t.true(spawn.calledOnce);

    // The map for an original SNES cartridge describes the payload after the copier header.
    const payload = Buffer.alloc(0x8000, 0xea);
    fs.writeFileSync(program, Buffer.concat([Buffer.alloc(512), payload]));
    let exited = false;
    current.once("exit", () => {
      exited = true;
    });
    spawn.onSecondCall().callsFake(() => {
      t.true(exited);
      queueMicrotask(() => next.emit("spawn"));
      return next;
    });
    t.is(
      await runAres(
        { ...binding, aresFrontend: "headless" },
        program,
        digest(payload),
        current,
        true,
      ),
      next,
    );
    t.true(stop.calledOnce);
    t.true(
      spawn.calledWithExactly(
        process.execPath,
        [
          "--system",
          "Super Famicom",
          "--settings-file",
          path.join(binding.settingsDirectory, "settings.bml"),
          "--fast-boot",
          "--setting",
          "Paths/Saves=" + path.join(binding.saveDirectory, path.sep),
          program,
        ],
        { cwd: binding.settingsDirectory, stdio: "ignore", shell: false },
      ),
    );
  },
);

test.serial(
  "desktop Watch waits for macOS to save inputs before loading a changed ROM",
  async (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ares home "));
    const sandbox = sinon.createSandbox();
    t.teardown(() => {
      sandbox.restore();
      fs.rmSync(home, { recursive: true, force: true });
    });
    sandbox.stub(os, "homedir").returns(home);
    sandbox.stub(os, "platform").returns("darwin");
    const settings = path.join(home, ".uttori-asm", "ares", "settings.bml");
    const program = path.join(home, "game.sfc");
    const binding = { backend: "ares" as const, emulator: process.execPath };
    const first = new ChildProcess();
    const second = new ChildProcess();
    Object.defineProperties(first, {
      pid: { value: 1234 },
      spawnfile: { value: process.execPath },
    });
    const kill = sandbox.stub(first, "kill");
    const spawn = sandbox.stub(childProcess, "spawn");
    spawn.onFirstCall().callsFake(() => {
      queueMicrotask(() => first.emit("spawn"));
      return first;
    });
    const mapping =
      "SuperFamicom\n  Input\n    Controller.Port.1\n      Gamepad\n        A: 0x1/0/63;;\n";
    const quit = sandbox.stub(childProcess, "execFile").callsFake(() => {
      // A normal quit is asynchronous. The replacement must not load a stale settings file.
      setImmediate(() => {
        fs.writeFileSync(settings, mapping);
        first.emit("exit", 0);
      });
      return new ChildProcess();
    });
    spawn.onSecondCall().callsFake(() => {
      t.is(fs.readFileSync(settings, "utf8"), mapping);
      queueMicrotask(() => second.emit("spawn"));
      return second;
    });
    fs.writeFileSync(program, "original");
    const initial = await runAres(binding, program);
    fs.writeFileSync(program, "modified");
    await runAres({ ...binding, aresFrontend: "headless" }, program, undefined, initial);
    t.true(kill.notCalled);
    t.true(quit.calledOnce);
    const [command, args, options] = quit.firstCall.args;
    t.is(command, "/usr/bin/osascript");
    t.deepEqual(args?.slice(-2), ["1234", process.execPath]);
    t.like(options, { shell: false, env: { PATH: "/usr/bin:/bin" } });
    for (const call of spawn.getCalls()) {
      t.true(
        call.calledWith(
          process.execPath,
          sinon.match.array.contains(["--settings-file", settings]),
        ),
      );
    }
  },
);
