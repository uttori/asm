import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { test } from "../../../../tests/ava-helper.js";
import { PngCodec } from "../../src/assets/png-codec.js";

/**
 * Protocol stub keyed by the first byte: 0 replies with the worker thread id, 1 reports an error,
 * 2 crashes the worker, 3 replies with an invalid decode result, and 4 decodes a 1×1 image.
 */
const WORKER_SOURCE = `
import { parentPort, threadId } from "node:worker_threads";
parentPort.on("message", ({ id, bytes }) => {
  switch (bytes[0]) {
    case 1:
      parentPort.postMessage({ id, error: "bad png" });
      break;
    case 2:
      process.exit(3);
      break;
    case 3:
      parentPort.postMessage({ id, value: { kind: "rgba-image" } });
      break;
    case 4:
      parentPort.postMessage({
        id,
        value: {
          kind: "indexed-image",
          width: 1,
          height: 1,
          indexes: Uint8Array.of(0),
          palette: [[1, 2, 3, 255]],
          sourceBitDepth: 8,
        },
      });
      break;
    default:
      parentPort.postMessage({ id, value: Uint8Array.of(threadId) });
  }
});
`;

const codecFixture = (t: { teardown: (fn: () => void) => void }): PngCodec => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-png-codec-"));
  const workerFile = path.join(directory, "worker.mjs");
  fs.writeFileSync(workerFile, WORKER_SOURCE);
  const codec = new PngCodec(workerFile);
  t.teardown(() => {
    codec.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return codec;
};

test("one worker serves sequential and concurrent conversions", async (t) => {
  const codec = codecFixture(t);
  const [first, second] = await Promise.all([
    codec.encode(Uint8Array.of(0), Uint8Array.of(0)),
    codec.encode(Uint8Array.of(0), Uint8Array.of(0)),
  ]);
  const third = await codec.encode(Uint8Array.of(0), Uint8Array.of(0));
  t.deepEqual(second, first);
  t.deepEqual(third, first);
  const image = await codec.decode(Uint8Array.of(4));
  t.deepEqual(image.palette, [[1, 2, 3, 255]]);
});

test("worker errors, invalid replies and crashes reject only the active request", async (t) => {
  const codec = codecFixture(t);
  const before = await codec.encode(Uint8Array.of(0), Uint8Array.of(0));
  await t.throwsAsync(codec.decode(Uint8Array.of(1)), { message: "bad png" });
  await t.throwsAsync(codec.decode(Uint8Array.of(3)), { message: /invalid result/ });
  const [crashed, after] = await Promise.allSettled([
    codec.decode(Uint8Array.of(2)),
    codec.encode(Uint8Array.of(0), Uint8Array.of(0)),
  ]);
  t.is(crashed.status, "rejected");
  t.is(after.status, "fulfilled");
  t.notDeepEqual(after.status === "fulfilled" ? after.value : undefined, before);
});

test("dispose rejects queued requests and later calls", async (t) => {
  const codec = codecFixture(t);
  const pending = codec.encode(Uint8Array.of(0), Uint8Array.of(0));
  const queued = codec.encode(Uint8Array.of(0), Uint8Array.of(0));
  codec.dispose();
  await t.throwsAsync(pending, { message: /exited before returning/ });
  await t.throwsAsync(queued, { message: /exited before returning/ });
  await t.throwsAsync(codec.decode(Uint8Array.of(0)), { message: "PNG editor closed." });
});
