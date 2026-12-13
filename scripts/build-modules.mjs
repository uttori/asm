import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const temporary = fs.mkdtempSync(path.join(root, ".module-build-"));
try {
  // Compile all module sources together so every private import sees the current source types.
  // Stage the result before replacing any dist directory to preserve the previous build on error.
  execFileSync(
    process.execPath,
    [
      path.join(root, "node_modules/typescript/bin/tsc"),
      "--project",
      "tsconfig.modules.json",
      "--outDir",
      temporary,
    ],
    { cwd: root, stdio: "inherit" },
  );

  for (const folder of fs.readdirSync(temporary)) {
    const emitted = path.join(temporary, folder, "src");
    const moduleRoot = path.join(root, "packages", folder);
    if (!fs.statSync(emitted).isDirectory() || !fs.existsSync(path.join(moduleRoot, "src"))) {
      throw new Error(`Unexpected compiler output for ${folder}`);
    }
    const destination = path.join(moduleRoot, "dist");
    // Consumers and editor hover fixtures resolve sibling dist directories. Rebase map
    // sources against the final location so generated paths never include the temporary name.
    for (const file of fs.readdirSync(emitted, { recursive: true, encoding: "utf8" })) {
      if (!file.endsWith(".map")) {
        continue;
      }
      const location = path.join(emitted, file);
      /** @type {unknown} */
      const map = JSON.parse(fs.readFileSync(location, "utf8"));
      if (!map || typeof map !== "object" || !("sources" in map) || !Array.isArray(map.sources)) {
        throw new Error(`Missing source paths in ${location}`);
      }
      map.sources = map.sources.map((source) => {
        if (typeof source !== "string") {
          throw new Error(`Invalid source path in ${location}`);
        }
        return path
          .relative(
            path.dirname(path.join(destination, file)),
            path.resolve(path.dirname(location), source),
          )
          .split(path.sep)
          .join("/");
      });
      fs.writeFileSync(location, JSON.stringify(map));
    }
    fs.rmSync(destination, { recursive: true, force: true });
    fs.renameSync(emitted, destination);
  }
} finally {
  fs.rmSync(temporary, { recursive: true, force: true });
}
