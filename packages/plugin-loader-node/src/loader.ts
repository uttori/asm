import { realpath } from "node:fs/promises";
import { createRequire, registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { PluginError, PluginManager, type PluginModuleActivationRequest } from "#core/plugin";

import {
  PROJECT_CONFIG_FILENAME,
  readProjectConfiguration,
  type LoadedConfigurationFile,
} from "./configuration.js";
import type {
  LoadedProjectEnvironment,
  LoadProjectEnvironmentOptions,
  NormalizedPluginModuleRequest,
  PluginModuleRequest,
} from "./types.js";

/** Plugin request annotated with its resolution base and attribution before import. */
interface RequestedModule extends PluginModuleRequest {
  /** Absolute directory that relative specifiers and package lookup resolve from. */
  readonly baseDirectory: string;
  /** Origin of the request in precedence order. */
  readonly source: NormalizedPluginModuleRequest["source"];
  /** Human-readable attribution, such as plugins[0]. */
  readonly configEntry: string;
}

/** Imported request with its canonical identity and merged options, ready for activation. */
interface ResolvedModule extends RequestedModule {
  /** Canonical file URL, or bundled:<specifier> for host-bundled plugins. */
  readonly resolvedModule: string;
  /** True when the module came from the host's bundled plugin map. */
  readonly bundled: boolean;
  /** Imported module namespace; bundled plugins are wrapped as { default }. */
  readonly namespace: unknown;
  /** Manifest ID from the default export, or empty when unavailable. */
  readonly pluginId: string;
  /** Frozen shallow merge of configured, module-override and ID-override options. */
  readonly normalizedOptions: Readonly<Record<string, unknown>>;
}

/** Active environment owned by a loader, keyed by its preliminary snapshot for reuse. */
interface CurrentEnvironment {
  /** Stable JSON of the normalized inputs; equal snapshots reuse the environment. */
  readonly snapshot: string;
  /** Manager owning the activated plugins. */
  readonly manager: PluginManager;
  /** Frozen handle returned to callers. */
  readonly loaded: LoadedProjectEnvironment;
  /** Set once the manager has been disposed; disposal is not repeated. */
  disposed: boolean;
}

/** Accepts a plain JSON object; arrays and null are rejected. */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Copy configured plugin options into a mutable record.
 * @param value Configured options; undefined yields an empty record.
 * @param entry Attribution used in the error.
 * @returns A shallow copy of the options.
 */
const toOptionsRecord = (value: unknown, entry: string): Record<string, unknown> => {
  if (value === undefined) {
    return {};
  }
  if (!isRecord(value)) {
    throw new PluginError(`Configuration entry '${entry}.options' must be an object.`, {
      code: "PLUGIN_CONFIGURATION_INVALID",
    });
  }
  return { ...value };
};

/**
 * Read default.manifest.id from an imported namespace without validating the plugin.
 * @param namespace Imported module namespace.
 * @returns The manifest ID, or undefined when the shape does not match.
 */
const pluginIdFromNamespace = (namespace: unknown): string | undefined => {
  if (
    !isRecord(namespace) ||
    !isRecord(namespace.default) ||
    !isRecord(namespace.default.manifest)
  ) {
    return undefined;
  }
  return typeof namespace.default.manifest.id === "string"
    ? namespace.default.manifest.id
    : undefined;
};

/**
 * Recursively sort object keys so equal values serialize identically. Array order is kept.
 * @param value JSON-compatible value.
 * @returns A key-sorted copy of objects and arrays; other values unchanged.
 */
const stableValue = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(stableValue);
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .toSorted()
        .map((key) => [key, stableValue(value[key])]),
    );
  }
  return value;
};

/** Syntactic test for absolute paths, ./, ../, and file: specifiers. Performs no existence check. */
const isPathSpecifier = (specifier: string): boolean =>
  path.isAbsolute(specifier) ||
  specifier.startsWith("./") ||
  specifier.startsWith("../") ||
  specifier.startsWith("file:");

/**
 * Canonicalize a file URL through realpath so symlinked paths share one identity.
 * @param url File URL to canonicalize.
 * @returns The realpath URL, or the input href when the file cannot be resolved.
 */
const normalizeFileUrl = async (url: URL): Promise<string> => {
  try {
    return pathToFileURL(await realpath(fileURLToPath(url))).href;
  } catch {
    return url.href;
  }
};

/**
 * Build a PLUGIN_MODULE_NOT_FOUND error attributed to the configuration entry.
 * @param request Failing request.
 * @param message Failure description appended to the attribution.
 * @param resolvedModule Resolved identity, when resolution succeeded.
 * @param cause Underlying resolution or import failure.
 * @returns The attributed PluginError.
 */
const moduleLoadError = (
  request: RequestedModule,
  message: string,
  resolvedModule?: string,
  cause?: unknown,
): PluginError =>
  new PluginError(
    `Configuration entry '${request.configEntry}' (${request.module})${
      resolvedModule ? ` resolved to '${resolvedModule}'` : ""
    }: ${message}`,
    {
      code: "PLUGIN_MODULE_NOT_FOUND",
      pluginModule: resolvedModule ?? request.module,
      cause,
    },
  );

/**
 * Resolve a trusted plugin from its configuration directory to a canonical file URL.
 * Package resolution retains host export conditions with import semantics in ESM and CJS hosts.
 * Resolution failures reject with a PluginError naming the configuration entry and its cause.
 */
const resolveExternalModule = async (request: RequestedModule): Promise<string> => {
  try {
    if (request.module.startsWith("file:")) {
      return await normalizeFileUrl(new URL(request.module));
    }
    if (
      path.isAbsolute(request.module) ||
      request.module.startsWith("./") ||
      request.module.startsWith("../")
    ) {
      return await normalizeFileUrl(
        pathToFileURL(path.resolve(request.baseDirectory, request.module)),
      );
    }
    const parent = pathToFileURL(path.join(request.baseDirectory, PROJECT_CONFIG_FILENAME));
    // createRequire survives CommonJS bundling, where import.meta.resolve is unavailable.
    // Replace only the require condition: the eventual dynamic import must select import
    // exports while retaining the host's custom conditions and resolver chain.
    const marker = "uttori:resolve-project-plugin";
    const hooks = registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === marker) {
          return nextResolve(request.module, {
            ...context,
            parentURL: parent.href,
            conditions: context.conditions.map((condition) =>
              condition === "require" ? "import" : condition,
            ),
          });
        }
        return nextResolve(specifier, context);
      },
    });
    let resolved: string;
    try {
      resolved = createRequire(parent).resolve(marker);
    } finally {
      // Resolution is synchronous; never leave a process-wide hook across the import await.
      hooks.deregister();
    }
    return await normalizeFileUrl(pathToFileURL(resolved));
  } catch (error) {
    throw moduleLoadError(request, "module could not be resolved", undefined, error);
  }
};

/**
 * Attribute an activation failure to the configuration entry of the plugin that raised it.
 * @param error Failure thrown during activation.
 * @param modules Resolved modules that were being activated.
 * @returns A PluginError; non-PluginError failures become PLUGIN_ACTIVATION_FAILED.
 */
const wrapActivationError = (error: unknown, modules: readonly ResolvedModule[]): PluginError => {
  if (!(error instanceof PluginError)) {
    return new PluginError("Plugin activation failed.", {
      code: "PLUGIN_ACTIVATION_FAILED",
      cause: error,
    });
  }
  const entry = modules.find(
    (item) =>
      item.resolvedModule === error.pluginModule ||
      (error.pluginId !== undefined && item.pluginId === error.pluginId),
  );
  if (!entry) {
    return error;
  }
  return new PluginError(
    `Configuration entry '${entry.configEntry}' resolved to '${entry.resolvedModule}': ${error.message}`,
    {
      code: error.code,
      pluginId: error.pluginId ?? entry.pluginId,
      pluginModule: error.pluginModule ?? entry.resolvedModule,
      contributionId: error.contributionId,
      targetId: error.targetId,
      cause: error.cause ?? error,
    },
  );
};

/**
 * Owns one active plugin environment. Loads execute trusted JavaScript in the host process.
 * Serialize load/dispose calls and finish sessions before replacing their environment.
 */
export class NodePluginLoader {
  #current?: CurrentEnvironment;

  /**
   * Read, resolve, import, and activate plugins, then select a target and architecture.
   * An unchanged normalized configuration reuses the current handle. Changed configuration
   * disposes the old environment before activation. Activation failure leaves no replacement.
   * Module contents, logger identity, and bundled plugin object identity are not cache keys.
   * Node's module cache is retained. Failures reject with PluginError or cleanup AggregateError.
   * @param options Project location, trusted plugins, and host precedence settings.
   * @returns A borrowed handle owned by this loader until disposal or replacement.
   */
  async loadProjectEnvironment(
    options: LoadProjectEnvironmentOptions,
  ): Promise<LoadedProjectEnvironment> {
    const cwd = path.resolve(options.cwd);
    const loadedConfig: LoadedConfigurationFile =
      options.allowProjectConfiguration === false
        ? { directory: cwd, configuration: {} }
        : await readProjectConfiguration(cwd, options.configFile);
    const configPlugins = loadedConfig.configuration.plugins ?? [];
    const defaultPlugins = configPlugins.length === 0 ? (options.defaults?.plugins ?? []) : [];
    const requests: RequestedModule[] = [
      ...configPlugins.map((request, index) =>
        Object.assign({}, request, {
          baseDirectory: loadedConfig.directory,
          source: "configuration" as const,
          configEntry: `plugins[${index}]`,
        }),
      ),
      ...defaultPlugins.map((request, index) =>
        Object.assign({}, request, {
          baseDirectory: cwd,
          source: "host-default" as const,
          configEntry: `hostDefaults.plugins[${index}]`,
        }),
      ),
      ...(options.pluginModules ?? []).map((request, index) =>
        Object.assign({}, request, {
          baseDirectory: cwd,
          source: "override" as const,
          configEntry: `pluginModules[${index}]`,
        }),
      ),
    ];

    if (options.activateBundledPlugins && options.bundledPlugins) {
      const requested = new Set(requests.map((request) => request.module));
      for (const module of options.bundledPlugins.keys()) {
        if (requested.has(module)) {
          continue;
        }
        requested.add(module);
        requests.push({
          module,
          baseDirectory: cwd,
          source: "bundled",
          configEntry: `bundledPlugins[${module}]`,
        });
      }
    }

    const modules: ResolvedModule[] = [];
    for (const request of requests) {
      modules.push(await this.#resolveAndImport(request, options));
    }
    const duplicates = new Map<string, ResolvedModule>();
    for (const item of modules) {
      const previous = duplicates.get(item.resolvedModule);
      if (previous) {
        throw new PluginError(
          `Configuration entries '${previous.configEntry}' and '${item.configEntry}' resolve to the same module '${item.resolvedModule}'.`,
          {
            code: "PLUGIN_CONFIGURATION_INVALID",
            pluginId: item.pluginId || undefined,
            pluginModule: item.resolvedModule,
          },
        );
      }
      duplicates.set(item.resolvedModule, item);
    }
    this.#assertAllPluginOptionOverridesMatched(options, modules);

    const targetInput =
      options.overrides?.target ?? loadedConfig.configuration.target ?? options.defaults?.target;
    const architectureInput =
      options.overrides?.architecture ??
      loadedConfig.configuration.architecture ??
      options.defaults?.architecture;
    const configuredIncludePaths = options.overrides?.includePaths ??
      loadedConfig.configuration.includePaths ??
      options.defaults?.includePaths ?? ["./"];
    let includeBase = cwd;
    if (
      options.overrides?.includePaths === undefined &&
      loadedConfig.configuration.includePaths !== undefined
    ) {
      includeBase = loadedConfig.directory;
    }
    const includePaths = [
      ...new Set(configuredIncludePaths.map((entry) => path.resolve(includeBase, entry))),
    ];

    const preliminarySnapshot = JSON.stringify(
      stableValue({
        configFile: loadedConfig.path,
        modules: modules.map((item) => ({
          module: item.module,
          resolvedModule: item.resolvedModule,
          pluginId: item.pluginId,
          options: item.normalizedOptions,
          source: item.source,
        })),
        targetInput,
        architectureInput,
        includePaths,
      }),
    );
    if (this.#current?.snapshot === preliminarySnapshot && !this.#current.disposed) {
      return this.#current.loaded;
    }
    await this.#disposeCurrent();

    const manager = new PluginManager({ logger: options.logger });
    try {
      const activationRequests: PluginModuleActivationRequest[] = modules.map((item) => ({
        module: item.namespace,
        options: item.normalizedOptions,
        pluginModule: item.resolvedModule,
      }));
      await manager.activateModules(activationRequests);
      const environment = manager.freeze();
      const targets = environment.getTargetSummaries();
      const targetCandidate = targetInput ?? (targets.length === 1 ? targets[0]?.id : undefined);
      if (!targetCandidate) {
        throw new PluginError(
          targets.length === 0
            ? "No target is configured and the active plugins provide no targets."
            : `No target is configured. Choose one of: ${targets.map((target) => target.id).join(", ")}.`,
          { code: "PLUGIN_TARGET_INVALID" },
        );
      }
      const target = environment.resolveTargetId(targetCandidate);
      if (!target) {
        throw new PluginError(`Unknown configured target '${targetCandidate}'.`, {
          code: "PLUGIN_TARGET_INVALID",
          targetId: targetCandidate,
        });
      }
      const targetContribution = environment.getTarget(target)!;
      const architectureCandidate = architectureInput ?? targetContribution.defaultArchitecture;
      const architecture = environment.resolveArchitectureId(target, architectureCandidate);
      if (!architecture) {
        throw new PluginError(
          `Architecture '${architectureCandidate}' is not available for target '${target}'.`,
          {
            code: "PLUGIN_TARGET_INVALID",
            targetId: target,
            contributionId: architectureCandidate,
          },
        );
      }
      const targetOwner = environment.getContributionOwner(target);
      const configuredTargetOptions =
        modules.find((item) => item.pluginId === targetOwner)?.normalizedOptions ?? {};
      const targetOptions = Object.freeze({
        ...(targetContribution.createOptions ? configuredTargetOptions : {}),
      });
      const normalizedPlugins: readonly NormalizedPluginModuleRequest[] = Object.freeze(
        modules.map((item) =>
          Object.freeze({
            module: item.module,
            resolvedModule: item.resolvedModule,
            pluginId: item.pluginId,
            options: item.normalizedOptions,
            source: item.source,
            configEntry: item.configEntry,
            bundled: item.bundled,
          }),
        ),
      );
      const configuration = Object.freeze({
        ...(loadedConfig.path === undefined ? {} : { configFile: loadedConfig.path }),
        projectRoot: loadedConfig.directory,
        plugins: normalizedPlugins,
        target,
        architecture,
        targetOptions,
        includePaths: Object.freeze(includePaths),
      });
      let current: CurrentEnvironment | undefined;
      const loaded: LoadedProjectEnvironment = Object.freeze({
        environment,
        target,
        architecture,
        targetOptions,
        includePaths: configuration.includePaths,
        configuration,
        diagnostics: Object.freeze([]),
        dispose: async () => {
          if (current === undefined) {
            return;
          }
          if (this.#current === current) {
            this.#current = undefined;
          }
          await this.#disposeEntry(current);
        },
      });
      current = {
        snapshot: preliminarySnapshot,
        manager,
        loaded,
        disposed: false,
      };
      this.#current = current;
      return loaded;
    } catch (error) {
      await manager.dispose();
      throw wrapActivationError(error, modules);
    }
  }

  /** Dispose the current environment, if any. This loader may be used again afterward. */
  async dispose(): Promise<void> {
    await this.#disposeCurrent();
  }

  async #resolveAndImport(
    request: RequestedModule,
    options: LoadProjectEnvironmentOptions,
  ): Promise<ResolvedModule> {
    const bundled = options.bundledPlugins?.get(request.module);
    let resolvedModule: string;
    let namespace: unknown;
    if (bundled) {
      resolvedModule = `bundled:${request.module}`;
      // Resolve only requested targets. A broken built-in must never fall back to a project package.
      try {
        namespace = { default: typeof bundled === "function" ? await bundled() : bundled };
      } catch (error) {
        throw moduleLoadError(
          request,
          "built-in plugin could not be loaded",
          resolvedModule,
          error,
        );
      }
    } else {
      resolvedModule = await resolveExternalModule(request);
      try {
        namespace = await import(resolvedModule);
      } catch (error) {
        throw moduleLoadError(request, "module could not be imported", resolvedModule, error);
      }
    }
    const pluginId = pluginIdFromNamespace(namespace) ?? "";
    const configuredOptions = toOptionsRecord(request.options, request.configEntry);
    const moduleOverride = options.overrides?.pluginOptions?.[request.module] ?? {};
    const idOverride = pluginId ? (options.overrides?.pluginOptions?.[pluginId] ?? {}) : {};
    return {
      ...request,
      resolvedModule,
      bundled: bundled !== undefined,
      namespace,
      pluginId,
      normalizedOptions: Object.freeze({ ...configuredOptions, ...moduleOverride, ...idOverride }),
    };
  }

  #assertAllPluginOptionOverridesMatched(
    options: LoadProjectEnvironmentOptions,
    modules: readonly ResolvedModule[],
  ): void {
    for (const key of Object.keys(options.overrides?.pluginOptions ?? {})) {
      if (!modules.some((item) => item.module === key || item.pluginId === key)) {
        throw new PluginError(`Plugin option override '${key}' does not match a loaded plugin.`, {
          code: "PLUGIN_CONFIGURATION_INVALID",
          pluginId: key,
        });
      }
    }
  }

  async #disposeCurrent(): Promise<void> {
    const current = this.#current;
    this.#current = undefined;
    if (current) {
      await this.#disposeEntry(current);
    }
  }

  async #disposeEntry(current: CurrentEnvironment): Promise<void> {
    if (current.disposed) {
      return;
    }
    current.disposed = true;
    await current.manager.dispose();
  }
}

const defaultLoaders = new Map<string, NodePluginLoader>();
const defaultEnvironments = new Map<string, LoadedProjectEnvironment>();

/**
 * Convenience loader shared by absolute cwd. Calls for that cwd share ownership, not references:
 * disposing any current handle disposes its environment for all callers. Reconfiguration replaces it.
 * Use separate NodePluginLoader instances for independent lifetimes. Serialize calls for each cwd.
 * @param options Project location, trusted plugins, and host precedence settings.
 * @returns A handle to the environment shared by this absolute cwd.
 */
export const loadProjectEnvironment = async (
  options: LoadProjectEnvironmentOptions,
): Promise<LoadedProjectEnvironment> => {
  const key = path.resolve(options.cwd);
  let loader = defaultLoaders.get(key);
  if (!loader) {
    loader = new NodePluginLoader();
    defaultLoaders.set(key, loader);
  }
  const loaded = await loader.loadProjectEnvironment(options);
  defaultEnvironments.set(key, loaded);
  const dispose = loaded.dispose.bind(loaded);
  return Object.freeze({
    ...loaded,
    dispose: async () => {
      try {
        await dispose();
      } finally {
        // An older handle must not evict a replacement environment owned by this loader.
        if (defaultLoaders.get(key) === loader && defaultEnvironments.get(key) === loaded) {
          defaultLoaders.delete(key);
          defaultEnvironments.delete(key);
        }
      }
    },
  });
};

/** Syntactic test for absolute paths, ./, ../, and file: specifiers. Performs no existence check. */
export const isPluginPathSpecifier = isPathSpecifier;
