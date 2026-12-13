import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  Assembler,
  definePlugin,
  PLUGIN_API_VERSION,
  PluginError,
  type AssemblerPlugin,
} from "#core";
import { createBundledPlugins } from "#workflows/bundled-plugins";

import { test } from "../../../tests/ava-helper.js";
import {
  NodePluginLoader,
  loadProjectEnvironment,
  validateProjectConfiguration,
  discoverProjectConfigurationPath,
  readProjectConfiguration,
} from "../src/index.js";

const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));
const fixturePluginPath = path.join(fixtures, "relative-plugin.mjs");

test("package imports resolve from the configuration directory with ESM conditions", async (t) => {
  const project = await fs.mkdtemp(path.join(os.tmpdir(), "uttori-project-package-"));
  const loader = new NodePluginLoader();
  try {
    const configDirectory = path.join(project, "nested");
    const pluginDirectory = path.join(configDirectory, "node_modules", "project-only-plugin");
    await fs.mkdir(pluginDirectory, { recursive: true });
    await fs.writeFile(
      path.join(pluginDirectory, "package.json"),
      JSON.stringify({
        type: "module",
        exports: { import: "./plugin.mjs", require: "./wrong.cjs" },
      }),
    );
    await fs.copyFile(fixturePluginPath, path.join(pluginDirectory, "plugin.mjs"));
    await fs.writeFile(
      path.join(configDirectory, "uttori-asm.config.json"),
      JSON.stringify({ plugins: [{ module: "project-only-plugin" }] }),
    );
    const loaded = await loader.loadProjectEnvironment({
      cwd: project,
      configFile: "nested/uttori-asm.config.json",
    });
    t.is(loaded.configuration.projectRoot, configDirectory);
    t.true(
      loaded.configuration.plugins[0]!.resolvedModule.endsWith("project-only-plugin/plugin.mjs"),
    );
    t.deepEqual([...assemble(loaded, "org 0\nfix")], [0x42]);
  } finally {
    await loader.dispose();
    await fs.rm(project, { recursive: true, force: true });
  }
});

test("disposing an old top-level handle preserves the replacement cache", async (t) => {
  const project = await fs.mkdtemp(path.join(os.tmpdir(), "uttori-loader-ownership-"));
  const options = { cwd: project, pluginModules: [{ module: fixturePluginPath }] };
  let current: Awaited<ReturnType<typeof loadProjectEnvironment>> | undefined;
  try {
    const first = await loadProjectEnvironment(options);
    const changed = {
      ...options,
      overrides: { pluginOptions: { "loader.fixture-plugin": { byte: 0x71 } } },
    };
    current = await loadProjectEnvironment(changed);
    await first.dispose();
    const cached = await loadProjectEnvironment(changed);
    t.is(cached.environment, current.environment);
    t.deepEqual([...assemble(cached, "org 0\nfix")], [0x71]);
    await cached.dispose();
  } finally {
    await current?.dispose();
    await fs.rm(project, { recursive: true, force: true });
  }
});

const assemble = (
  loaded: Awaited<ReturnType<NodePluginLoader["loadProjectEnvironment"]>>,
  source: string,
) => {
  const assembler = new Assembler({
    environment: loaded.environment,
    target: loaded.target,
    architecture: loaded.architecture,
    targetOptions: loaded.targetOptions,
  });
  try {
    assembler.assembleSource(source, "fixture.asm");
    return assembler.getBinaryOutput();
  } finally {
    assembler.dispose();
  }
};

test("configuration validation rejects unknown keys and malformed plugin entries", (t) => {
  const unknown = t.throws(() => validateProjectConfiguration({ pluginz: [] }), {
    instanceOf: PluginError,
  });
  t.is(unknown.code, "PLUGIN_CONFIGURATION_INVALID");
  t.regex(unknown.message, /unknown field.*pluginz/i);

  const malformed = t.throws(
    () => validateProjectConfiguration({ plugins: [{ module: "ok", extra: true }] }),
    { instanceOf: PluginError },
  );
  t.regex(malformed.message, /plugins\[0].*unknown field.*extra/i);
});

test("configuration accepts editor extra fields and discovers uttori-asm.config.json", async (t) => {
  const parsed = validateProjectConfiguration({
    target: "snes",
    entryPoints: ["Chou.asm"],
    includePaths: ["./"],
    buildOutput: "Chou.sfc",
    baseImage: "base.sfc",
  });
  t.deepEqual(parsed.entryPoints, ["Chou.asm"]);
  t.is(parsed.buildOutput, "Chou.sfc");
  t.is(parsed.baseImage, "base.sfc");

  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "uttori-asm-config-discover-"));
  try {
    t.is(discoverProjectConfigurationPath(directory), undefined);
    await fs.writeFile(
      path.join(directory, "uttori-asm.config.json"),
      JSON.stringify({ target: "snes", entryPoints: ["main.asm"] }),
    );
    t.is(
      discoverProjectConfigurationPath(directory),
      path.join(directory, "uttori-asm.config.json"),
    );
    const loaded = await readProjectConfiguration(directory);
    t.is(loaded.path, path.join(directory, "uttori-asm.config.json"));
    t.deepEqual(loaded.configuration.entryPoints, ["main.asm"]);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("relative file plugins resolve from the configuration directory", async (t) => {
  const loader = new NodePluginLoader();
  const project = path.join(fixtures, "relative-project");
  const loaded = await loader.loadProjectEnvironment({ cwd: project });
  t.is(loaded.target, "loader.fixture-target");
  t.is(loaded.architecture, "loader.fixture-architecture");
  t.true(loaded.configuration.plugins[0]!.resolvedModule.startsWith("file:"));
  t.true(loaded.configuration.plugins[0]!.resolvedModule.endsWith("relative-plugin.mjs"));
  t.deepEqual(loaded.includePaths, [path.join(project, "include")]);
  t.deepEqual([...assemble(loaded, "org 0\nfix")], [0x5a]);
  await loaded.dispose();
});

test("absolute file plugins load without scanning node_modules", async (t) => {
  const project = await fs.mkdtemp(path.join(os.tmpdir(), "uttori-asm-loader-absolute-"));
  const loader = new NodePluginLoader();
  try {
    const unrequestedPackage = path.join(project, "node_modules", "unrequested-plugin");
    const sideEffectMarker = path.join(project, "unexpected-plugin-load");
    await fs.mkdir(unrequestedPackage, { recursive: true });
    await fs.writeFile(
      path.join(unrequestedPackage, "package.json"),
      JSON.stringify({
        name: "unrequested-plugin",
        version: "1.0.0",
        type: "module",
        main: "index.mjs",
      }),
    );
    await fs.writeFile(
      path.join(unrequestedPackage, "index.mjs"),
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(sideEffectMarker)}, "loaded");`,
    );
    const loaded = await loader.loadProjectEnvironment({
      cwd: project,
      pluginModules: [{ module: fixturePluginPath, options: { byte: 0x71 } }],
    });
    t.is(loaded.configuration.plugins.length, 1);
    t.is(loaded.configuration.plugins[0]!.source, "override");
    t.deepEqual([...assemble(loaded, "org 0\nfix")], [0x71]);
    const sideEffectLoaded = await fs.access(sideEffectMarker).then(
      () => true,
      () => false,
    );
    t.false(sideEffectLoaded);
    await loaded.dispose();
  } finally {
    await fs.rm(project, { recursive: true, force: true });
  }
});

test("explicit modules append after configuration plugins without reordering", async (t) => {
  const auxiliary = definePlugin({
    manifest: {
      id: "loader.auxiliary-plugin",
      name: "Loader auxiliary plugin",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
    },
    activate: () => undefined,
  });
  const loader = new NodePluginLoader();
  const loaded = await loader.loadProjectEnvironment({
    cwd: path.join(fixtures, "relative-project"),
    pluginModules: [{ module: "bundled:auxiliary" }],
    bundledPlugins: new Map<string, AssemblerPlugin>([["bundled:auxiliary", auxiliary]]),
  });
  t.deepEqual(
    loaded.configuration.plugins.map((plugin) => [plugin.pluginId, plugin.source]),
    [
      ["loader.fixture-plugin", "configuration"],
      ["loader.auxiliary-plugin", "override"],
    ],
  );
  await loaded.dispose();
});

test("configured 65xx uses the bundled target without a project installation", async (t) => {
  const loader = new NodePluginLoader();
  const loaded = await loader.loadProjectEnvironment({
    cwd: path.join(fixtures, "package-project"),
    bundledPlugins: createBundledPlugins(),
  });
  t.is(loaded.configuration.plugins[0]!.pluginId, "uttori.65xx");
  t.is(loaded.configuration.plugins[0]!.resolvedModule, "bundled:65xx");
  t.deepEqual(
    [...assemble(loaded, "org $8000\nlda #$42\nsta $20\nnop")],
    [0xa9, 0x42, 0x85, 0x20, 0xea],
  );
  await loaded.dispose();
});

test("host-provided bundled plugins win over Node resolution", async (t) => {
  const namespace = (await import("./fixtures/relative-plugin.mjs")) as {
    default: AssemblerPlugin;
  };
  const loader = new NodePluginLoader();
  const loaded = await loader.loadProjectEnvironment({
    cwd: path.join(fixtures, "bundled-project"),
    bundledPlugins: new Map([["bundled:fixture", namespace.default]]),
  });
  t.true(loaded.configuration.plugins[0]!.bundled);
  t.is(loaded.configuration.plugins[0]!.resolvedModule, "bundled:bundled:fixture");
  t.deepEqual([...assemble(loaded, "org 0\nfix")], [0x6b]);
  await loaded.dispose();
});

test("only requested built-in factories run and failed imports never fall back to disk", async (t) => {
  const requested: string[] = [];
  const bundledPlugins = new Map([
    [
      "bundled:fixture",
      async () => {
        requested.push("fixture");
        return (await import("./fixtures/relative-plugin.mjs")).default as AssemblerPlugin;
      },
    ],
    [
      "65xx",
      async () => {
        requested.push("65xx");
        throw new Error("factory failed");
      },
    ],
  ]);
  const loaded = await loadProjectEnvironment({
    cwd: path.join(fixtures, "bundled-project"),
    bundledPlugins,
  });
  t.teardown(() => loaded.dispose());
  t.deepEqual(requested, ["fixture"]);
  t.deepEqual([...assemble(loaded, "org 0\nfix")], [0x6b]);

  // A factory failure must keep its own diagnostic, even if no external module exists.
  await t.throwsAsync(
    loadProjectEnvironment({
      cwd: path.join(fixtures, "package-project"),
      bundledPlugins,
    }),
    { message: /built-in plugin could not be loaded/ },
  );
  t.deepEqual(requested, ["fixture", "65xx"]);
});

test("overrides beat project configuration and host defaults", async (t) => {
  const loader = new NodePluginLoader();
  const project = path.join(fixtures, "relative-project");
  const loaded = await loader.loadProjectEnvironment({
    cwd: project,
    defaults: {
      target: "wrong.target",
      architecture: "wrong.architecture",
      includePaths: ["wrong-include"],
    },
    overrides: {
      target: "loader-fixture",
      architecture: "loader-cpu",
      includePaths: ["override-include"],
      pluginOptions: { "loader.fixture-plugin": { byte: 0x7e } },
    },
  });
  t.is(loaded.target, "loader.fixture-target");
  t.is(loaded.architecture, "loader.fixture-architecture");
  t.deepEqual(loaded.includePaths, [path.join(project, "override-include")]);
  t.deepEqual([...assemble(loaded, "org 0\nfix")], [0x7e]);
  await loaded.dispose();
});

test("one environment is cached per normalized snapshot and replacement disposes the previous plugin", async (t) => {
  let activations = 0;
  let disposals = 0;
  const tracked = definePlugin({
    manifest: {
      id: "loader.tracked-plugin",
      name: "Tracked loader plugin",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
    },
    validateOptions: (configured) => ({
      byte:
        typeof configured === "object" && configured !== null && "byte" in configured
          ? Number(configured.byte)
          : 1,
    }),
    activate(context) {
      activations++;
      context.registerArchitecture({
        id: "tracked.architecture",
        displayName: "Tracked architecture",
        unknownInstructionBehavior: "throw",
        operandGrammar: { version: "1", parse: () => ({ operands: [] }) },
        createTypedEncoder: () => ({
          estimate: (frame) => {
            frame.choose("fixture", 1);
            return 1;
          },
          encode: (frame, { emission }) => {
            frame.choose("fixture", 1);
            emission.writeByte(context.options.byte);
            return true;
          },
        }),
        instructions: [],
      });
      context.registerAddressSpace({
        id: "tracked.address-space",
        create: () => ({
          addressWidth: 16,
          defaultOrigin: 0,
          normalizeForWrite: (value) => value,
          advance: (value, amount) => value + amount,
          toOutputOffset: (value) => value,
          fromOutputOffset: (value) => value,
        }),
      });
      context.registerOutputFormat({
        id: "tracked.output",
        create: () => ({
          finalize: () => undefined,
          getOutput: ({ outputBytes }) => Uint8Array.from(outputBytes),
        }),
      });
      context.registerTarget({
        id: "tracked.target",
        displayName: "Tracked target",
        defaultArchitecture: "tracked.architecture",
        architectures: ["tracked.architecture"],
        addressSpace: "tracked.address-space",
        outputFormat: "tracked.output",
        directiveSets: [],
        expressionSets: [],
        lifecycle: [],
        defaultOutputExtension: ".bin",
      });
      return {
        dispose: () => {
          disposals++;
        },
      };
    },
  });
  const project = await fs.mkdtemp(path.join(os.tmpdir(), "uttori-asm-loader-cache-"));
  const loader = new NodePluginLoader();
  try {
    const base = {
      cwd: project,
      defaults: { plugins: [{ module: "bundled:tracked", options: { byte: 1 } }] },
      bundledPlugins: new Map<string, AssemblerPlugin>([["bundled:tracked", tracked]]),
    };
    const first = await loader.loadProjectEnvironment(base);
    const cached = await loader.loadProjectEnvironment(base);
    t.is(cached, first);
    t.is(activations, 1);
    const replacement = await loader.loadProjectEnvironment({
      ...base,
      overrides: { pluginOptions: { "loader.tracked-plugin": { byte: 2 } } },
    });
    t.not(replacement, first);
    t.is(activations, 2);
    t.is(disposals, 1);
    await replacement.dispose();
    t.is(disposals, 2);
  } finally {
    await loader.dispose();
    await fs.rm(project, { recursive: true, force: true });
  }
});

test("load failures name the configuration entry and resolved module", async (t) => {
  const missingLoader = new NodePluginLoader();
  const missing = await t.throwsAsync(
    missingLoader.loadProjectEnvironment({
      cwd: fixtures,
      pluginModules: [{ module: "./missing-plugin.mjs" }],
    }),
    { instanceOf: PluginError },
  );
  t.is(missing.code, "PLUGIN_MODULE_NOT_FOUND");
  t.regex(missing.message, /pluginmodules\[0].*resolved to.*missing-plugin\.mjs/i);

  const invalidLoader = new NodePluginLoader();
  const invalid = await t.throwsAsync(
    invalidLoader.loadProjectEnvironment({
      cwd: fixtures,
      pluginModules: [{ module: "./invalid-export.mjs" }],
    }),
    { instanceOf: PluginError },
  );
  t.is(invalid.code, "PLUGIN_INVALID_EXPORT");
  t.regex(invalid.message, /pluginmodules\[0].*invalid-export\.mjs/i);

  const optionsLoader = new NodePluginLoader();
  const invalidOptions = await t.throwsAsync(
    optionsLoader.loadProjectEnvironment({
      cwd: fixtures,
      bundledPlugins: createBundledPlugins(),
      pluginModules: [{ module: "snes", options: { checksumMode: "broken" } }],
      overrides: { target: "snes.sfc" },
    }),
    { instanceOf: PluginError },
  );
  t.is(invalidOptions.code, "PLUGIN_CONFIGURATION_INVALID");
  t.is(invalidOptions.pluginId, "uttori.snes");
  t.regex(invalidOptions.message, /pluginmodules\[0].*bundled:snes/i);
});

test("duplicate resolved modules are rejected before activation", async (t) => {
  const loader = new NodePluginLoader();
  const error = await t.throwsAsync(
    loader.loadProjectEnvironment({
      cwd: fixtures,
      pluginModules: [{ module: "./relative-plugin.mjs" }, { module: fixturePluginPath }],
    }),
    { instanceOf: PluginError },
  );
  t.is(error.code, "PLUGIN_CONFIGURATION_INVALID");
  t.regex(error.message, /same module.*relative-plugin\.mjs/i);
});

test("the top-level loader API builds a non-SNES fixture without activating SNES", async (t) => {
  const loaded = await loadProjectEnvironment({
    cwd: path.join(fixtures, "relative-project"),
  });
  t.deepEqual(
    loaded.environment.manifests.map((manifest) => manifest.id),
    ["loader.fixture-plugin"],
  );
  t.false(loaded.environment.getTargetSummaries().some((target) => target.id === "snes.sfc"));
  t.deepEqual([...assemble(loaded, "org 0\nfix")], [0x5a]);
  await loaded.dispose();
});

test("activateBundledPlugins unions unused bundled modules after configuration plugins", async (t) => {
  const auxiliary = definePlugin({
    manifest: {
      id: "loader.auxiliary-plugin",
      name: "Loader auxiliary plugin",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
    },
    activate: () => undefined,
  });
  const loader = new NodePluginLoader();
  const loaded = await loader.loadProjectEnvironment({
    cwd: path.join(fixtures, "relative-project"),
    activateBundledPlugins: true,
    bundledPlugins: new Map<string, AssemblerPlugin>([["bundled:auxiliary", auxiliary]]),
  });
  t.deepEqual(
    loaded.configuration.plugins.map((plugin) => [plugin.pluginId, plugin.source]),
    [
      ["loader.fixture-plugin", "configuration"],
      ["loader.auxiliary-plugin", "bundled"],
    ],
  );
  await loaded.dispose();
});
