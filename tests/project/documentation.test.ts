import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { checkDocumentation } from "../../scripts/check-documentation.js";
import { gitTest as test } from "../ava-helper.js";

/** Use a private index so ignored files and sibling projects can exist without reaching CI. */
function documentationFixture(cleanup: (remove: () => void) => void) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "uttori-docs-"));
  cleanup(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const root = path.join(scratch, "checkout");
  const write = (name: string, text: string) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  for (const name of [
    "README.md",
    "CONTRIBUTING.md",
    "SECURITY.md",
    "fixtures/external/README.md",
    "packages/tool/README.md",
    ".github/workflows/debug-sidecar-portability.yml",
    ".github/workflows/external-fixtures.yml",
    ".github/workflows/release-candidate.yml",
  ]) {
    write(name, "# Usage\n");
  }
  write(".gitignore", "scratch.md\n");
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["add", "-f", "."], { cwd: root });
  return { root, write };
}

test("public links cannot depend on a sibling checkout or a local-only file", (t) => {
  const { root, write } = documentationFixture(t.teardown);
  write("../other/guide.md", "# Example");
  write("scratch.md", "# Private");
  write("untracked.txt", "Local");
  write(
    "README.md",
    [
      "[guide](../other/guide.md)",
      "[local]: scratch.md",
      "[file](untracked.txt)",
      "[path](file:///tmp/example.md)",
      "[missing](absent.md)",
    ].join("\n"),
  );
  const error = t.throws(() => checkDocumentation(root));
  t.regex(error.message, /outside the checkout '\.\.\/other\/guide\.md'/);
  t.regex(error.message, /untracked path 'scratch\.md'/);
  t.regex(error.message, /untracked path 'untracked\.txt'/);
  t.regex(error.message, /machine-specific file link/);
  t.regex(error.message, /broken local link 'absent\.md'/);
});

test("public guides reject task lists and planning notes even before staging", (t) => {
  const { root, write } = documentationFixture(t.teardown);
  write("packages/tool/PLAN.md", "# Internal");
  write("GUIDE.md", "- [x] Action\n[notes](packages/tool/PLAN.md#internal)");
  const error = t.throws(() => checkDocumentation(root));
  t.regex(error.message, /GUIDE\.md: keep work plans/);
  t.regex(error.message, /PLAN\.md: keep work plans/);
  t.regex(error.message, /public link to internal documentation/);
});

test("tracked files, directories and headings work independently of private notes", (t) => {
  const { root, write } = documentationFixture(t.teardown);
  write("scratch.md", "- [ ] Private\n[private](missing)");
  write("NEW.md", "# Example\n[heading](#example)");
  write(
    "README.md",
    [
      "[tool](packages/tool/)",
      "[usage](https://github.com/uttori/asm/blob/master/packages/tool/README.md#usage)",
      "```md",
      "- [ ] Example [target](missing)",
      "```",
    ].join("\r\n"),
  );
  t.notThrows(() => checkDocumentation(root));
  write("README.md", "[missing](packages/tool/README.md#unknown)");
  t.throws(() => checkDocumentation(root), { message: /broken local heading/ });
});
