import { createHash } from "node:crypto";

import { test } from "../../../tests/ava-helper.js";
import { exportNesSource } from "../src/nes/source-export.js";
import { sourceExportFixture } from "./helpers/source-export-fixture.js";

const hash = (value: string | Uint8Array): string =>
  createHash("sha256").update(value).digest("hex");

// Golden identities cover every emitted file, including the plugin selection, ambiguous contexts and research labels.
for (const [count, expected] of [
  [1024, "7fe49e693b73c7a51f035f314b0dc6fd91d83b6c4fa359b971d967a06bcfd06c"],
  [2048, "2cd8727c14b435a051ea5b68d25fda490abd9d6de498b5b3ce96c0e90870061b"],
  [4096, "32de7d534fbf380532deb50959bea8b6d37029db2fe0c4d4ad7bc6c71e02daf8"],
] as const) {
  test(`indexed NES export preserves labels and conflicting contexts at ${count} candidates`, (t) => {
    const { rom, nodes, labels } = sourceExportFixture(count);
    const result = exportNesSource(rom, nodes, hash(rom.bytes()), { labels });
    t.is(hash(JSON.stringify(result.files.map((file) => [file.path, hash(file.bytes)]))), expected);
    t.is(
      result.codeBytes,
      result.ranges.reduce((sum, range) => sum + range.end - range.start, 0),
    );
  });
}
