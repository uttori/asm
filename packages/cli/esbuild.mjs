import { chmodSync } from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build as esbuild } from "esbuild";

import { withBundleNotices, pruneRuntimeOutputs } from "../../scripts/bundle-notices.mjs";

const build = withBundleNotices(esbuild);

const here = path.dirname(fileURLToPath(import.meta.url));
const outfile = path.join(here, "out/cli.mjs");

const result = await build({
  entryPoints: [path.join(here, "src/index.ts")],
  outfile,
  bundle: true,
  conditions: ["uttori-source"],
  platform: "node",
  format: "esm",
  target: "node26",
  define: { UTTORI_SOURCE_BUNDLED: "true" },
  banner: { js: "#!/usr/bin/env node" },
  logLevel: "info",
});

if (!result.metafile) {
  throw new Error("Missing CLI dependency inventory");
}

// Only explicitly requested user plugins may resolve at runtime. A workspace symlink
// can otherwise make an accidental external dependency invisible to local CLI tests.
for (const output of Object.values(result.metafile.outputs)) {
  for (const dependency of output.imports) {
    if (dependency.external && !isBuiltin(dependency.path)) {
      throw new Error(`Unbundled CLI dependency: ${dependency.path}`);
    }
  }
}

chmodSync(outfile, 0o755);

pruneRuntimeOutputs(path.join(here, "out"));
