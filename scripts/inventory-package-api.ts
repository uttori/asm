import fs from "node:fs";
import path from "node:path";

import { API, SymbolFlags } from "typescript/unstable/sync";

import { privateImports } from "./package-consumers.js";

const root = path.resolve(".");
const aliases = privateImports(root);
function sourceFiles(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (["dist", "out", "node_modules", ".git"].includes(entry.name)) {
      return [];
    }
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      return sourceFiles(file);
    }
    return /\.(?:m?js|m?ts)$/.test(file) ? [file] : [];
  });
}
const uses = new Map<string, Set<string>>();
for (const file of ["packages", "scripts", "tests"].flatMap((folder) =>
  sourceFiles(path.join(root, folder)),
)) {
  const source = fs.readFileSync(file, "utf8");
  for (const clause of source.split(/\bimport\s+/).slice(1)) {
    const match = clause.replace(/^type\s+/, "").match(/^{([^}]+)}\s+from\s+["'](#[^"']+)["']/);
    if (!match) {
      continue;
    }
    for (const field of match[1].split(",")) {
      const name = field
        .trim()
        .replace(/^type\s+/, "")
        .split(/\s+as\s+/)[0];
      const key = match[2] + "#" + name;
      const consumers = uses.get(key) ?? new Set<string>();
      consumers.add(path.relative(root, file));
      uses.set(key, consumers);
    }
  }
}
function category(folder: string, subpath: string): string {
  if (folder === "game-secret-of-mana") {
    return "private game integration";
  }
  if (
    subpath === "./plugin" ||
    subpath === "./target" ||
    (folder.startsWith("plugin-") && folder !== "plugin-loader-node" && subpath === ".")
  ) {
    return "plugin";
  }
  if (
    folder === "assets" ||
    (folder === "core" && ["./canonical-json", "./debug-map"].includes(subpath))
  ) {
    return "portable embedding";
  }
  return "Node host";
}
const api = new API({ cwd: root });
try {
  const config = path.join(root, "tsconfig.modules.json");
  const snapshot = api.updateSnapshot({ openProjects: [config] });
  const project = snapshot.getProject(config);
  if (!project) {
    throw new Error("Missing modules project.");
  }
  const inventory = [];
  for (const [specifier, condition] of Object.entries(aliases)) {
    const [folder, ...rest] = specifier.slice(1).split("/");
    const subpath = rest.length === 0 ? "." : "./" + rest.join("/");
    const file = path.join(root, condition["uttori-source"]);
    const source = project.program.getSourceFile(file);
    if (!source) {
      throw new Error(`Missing API source ${file}.`);
    }
    const module = project.checker.getSymbolAtLocation(source);
    if (!module) {
      throw new Error(`Missing module symbol ${file}.`);
    }
    const symbols = project.checker
      .getExportsOfModule(module)
      .map((symbol) => {
        const target =
          symbol.flags & SymbolFlags.Alias ? project.checker.getAliasedSymbol(symbol) : symbol;
        return {
          name: symbol.name,
          kind: target.flags & SymbolFlags.Value ? "runtime" : "type",
          consumers: [...(uses.get(specifier + "#" + symbol.name) ?? [])].toSorted(),
        };
      })
      .toSorted((a, b) => a.name.localeCompare(b.name));
    let browserSymbols: { name: string; kind: string }[] | undefined;
    if (condition.browser) {
      const browserFile = path.join(
        root,
        condition.browser.replace("/dist/", "/src/").replace(/\.js$/, ".ts"),
      );
      const browserSource = project.program.getSourceFile(browserFile);
      const browserModule = browserSource && project.checker.getSymbolAtLocation(browserSource);
      if (!browserModule) {
        throw new Error(`Missing browser API ${browserFile}`);
      }
      browserSymbols = project.checker
        .getExportsOfModule(browserModule)
        .map((symbol) => {
          const target =
            symbol.flags & SymbolFlags.Alias ? project.checker.getAliasedSymbol(symbol) : symbol;
          return {
            name: symbol.name,
            kind: target.flags & SymbolFlags.Value ? "runtime" : "type",
          };
        })
        .toSorted((a, b) => a.name.localeCompare(b.name));
    }
    inventory.push({
      specifier,
      category: category(folder, subpath),
      conditions: condition,
      symbols,
      ...(browserSymbols
        ? { browser: { category: "portable embedding", symbols: browserSymbols } }
        : {}),
    });
  }
  const file = path.join(root, ".verification", "package-api-inventory.json");
  const text = JSON.stringify({ version: 1, entries: inventory }, null, 2) + "\n";
  if (process.argv.includes("--check")) {
    // Never create a baseline from the snapshot being checked.
    if (!fs.existsSync(file)) {
      throw new Error(
        "Capture the starting API with npm run api:inventory before checking changes.",
      );
    }
    if (fs.readFileSync(file, "utf8") !== text) {
      throw new Error(
        "API inventory changed; review exports and regenerate with npm run api:inventory.",
      );
    }
  } else {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  console.log(
    `${inventory.length} entry points, ${inventory.reduce((count, entry) => count + entry.symbols.length, 0)} symbols inventoried.`,
  );
} finally {
  api.close();
}
