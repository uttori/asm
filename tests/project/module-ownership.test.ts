import fs from "node:fs";
import path from "node:path";

import { privateImports } from "../../scripts/package-consumers.js";
import { test } from "../ava-helper.js";

/** Type-only edges matter too: emitted declarations must not pull a host back into a lower package. */
const allowed: Readonly<Record<string, readonly string[]>> = {
  assets: [],
  capture: [],
  core: [],
  "plugin-loader-node": ["core"],
  disassembler: ["core", "capture"],
  "plugin-snes": ["assets", "core", "disassembler"],
  "plugin-65xx": ["assets", "core", "disassembler", "capture"],
  workflows: ["assets", "core", "disassembler", "plugin-snes", "plugin-65xx", "plugin-loader-node"],
  "game-secret-of-mana": ["assets", "core", "disassembler", "plugin-snes", "workflows"],
  "debug-adapter": ["core", "capture"],
  "debug-sidecar-ares": ["core", "capture", "debug-adapter", "plugin-snes", "plugin-65xx"],
  "language-server": [
    "assets",
    "core",
    "disassembler",
    "plugin-loader-node",
    "plugin-snes",
    "plugin-65xx",
    "game-secret-of-mana",
  ],
  cli: [
    "assets",
    "core",
    "disassembler",
    "plugin-loader-node",
    "plugin-snes",
    "plugin-65xx",
    "workflows",
    "game-secret-of-mana",
  ],
  "vscode-extension": [
    "assets",
    "core",
    "disassembler",
    "debug-adapter",
    "debug-sidecar-ares",
    "plugin-snes",
    "plugin-65xx",
    "capture",
    "workflows",
    "game-secret-of-mana",
  ],
  "plugin-author": ["core"],
};
const root = path.resolve("packages");
const aliases = privateImports(path.dirname(root));

/** Aliases expose only declared entry points, including for type-only references. */
function violation(owner: string, specifier: string): string | undefined {
  if (specifier.startsWith("@uttori/asm-")) {
    return `retired package import: ${specifier}`;
  }
  if (!specifier.startsWith("#")) {
    return undefined;
  }
  const target = specifier.slice(1).split("/")[0];
  if (target !== owner && !allowed[owner].includes(target)) {
    return `upward import: ${owner} -> ${target}`;
  }
  if (!Object.hasOwn(aliases, specifier)) {
    return `private subpath: ${specifier}`;
  }
  return undefined;
}

function sources(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      return sources(file);
    }
    return file.endsWith(".ts") ? [file] : [];
  });
}

test("all production module imports obey ownership and private aliases", (t) => {
  const failures: string[] = [];
  for (const owner of Object.keys(allowed)) {
    for (const file of sources(path.join(root, owner, "src"))) {
      const text = fs.readFileSync(file, "utf8");
      for (const match of text.matchAll(
        /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s*)["']([^"']+)["']/g,
      )) {
        const issue = violation(owner, match[1]);
        if (issue) {
          failures.push(`${path.relative(root, file)}: ${issue}`);
        }
        if (
          match[1].startsWith(".") &&
          !path.resolve(path.dirname(file), match[1]).startsWith(path.join(root, owner) + path.sep)
        ) {
          failures.push(`${file}: relative cross-module import`);
        }
      }
    }
  }
  t.deepEqual(failures, []);
});

test("boundary checks reject upward, private and undeclared imports", (t) => {
  t.regex(violation("disassembler", "#debug-adapter")!, /upward/);
  t.regex(violation("workflows", "#game-secret-of-mana")!, /upward/);
  t.regex(violation("plugin-snes", "#core/src/assembler")!, /private/);
  t.regex(violation("assets", "@uttori/asm-obsolete")!, /retired/);
  t.regex(violation("assets", "#core")!, /upward/);
});

test("permitted module dependency graph is acyclic", (t) => {
  const completed = new Set<string>(),
    active = new Set<string>();
  const visit = (folder: string): void => {
    if (active.has(folder)) {
      throw new Error(`Dependency cycle through ${folder}`);
    }
    if (completed.has(folder)) {
      return;
    }
    active.add(folder);
    for (const target of allowed[folder]) {
      visit(target);
    }
    active.delete(folder);
    completed.add(folder);
  };
  t.notThrows(() => {
    for (const folder of Object.keys(allowed)) {
      visit(folder);
    }
  });
});
