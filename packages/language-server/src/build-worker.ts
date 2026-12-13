import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parentPort } from "node:worker_threads";
import { crc32 } from "node:zlib";

import { Assembler } from "#core";
import { createDebugMap, serializeDebugMap, type DebugMap } from "#core/debug-map";
import { loadProjectEnvironment } from "#plugin-loader-node";

import type { BuildResult, BuildWorkerMessage, BuildWorkerRequest } from "./build-worker-client.js";
import {
  commitBuildArtifactPair,
  emptyOutputMessage,
  formatElapsed,
  type BuildLogger,
} from "./build.js";
import { bundledProjectOptions } from "./bundled-plugins.js";
import { OverlayFileProvider } from "./core.js";

/** Recreate only the accepted plugin environment. Building needs no copy of the workspace index. */
async function build(request: BuildWorkerRequest, logger: BuildLogger): Promise<BuildResult> {
  const { configuration } = request;
  const loaded = await loadProjectEnvironment({
    cwd: configuration.projectRoot,
    logger: { ...logger, debug: (message) => logger.info(message) },
    // Resolve external modules by the accepted URL. A config edit cannot activate a new plugin mid-build.
    allowProjectConfiguration: false,
    bundledPlugins: bundledProjectOptions.bundledPlugins,
    pluginModules: configuration.plugins.map((plugin) => ({
      module: plugin.bundled ? plugin.module : plugin.resolvedModule,
      options: plugin.options,
    })),
    overrides: {
      target: configuration.target,
      architecture: configuration.architecture,
      includePaths: configuration.includePaths,
    },
  });
  try {
    const { file, baseImagePath, outputPath, sourceRoot } = request;
    const provider = new OverlayFileProvider(new Map(request.overlays));
    if (baseImagePath && !fs.existsSync(baseImagePath)) {
      throw new Error(`Base image does not exist: ${baseImagePath}`);
    }
    let bytes: Uint8Array;
    let debugMap: DebugMap;
    const assembler = new Assembler({
      environment: loaded.environment,
      target: loaded.target,
      architecture: loaded.architecture,
      targetOptions: loaded.targetOptions,
      ...(baseImagePath ? { baseImage: new Uint8Array(fs.readFileSync(baseImagePath)) } : {}),
      fileProvider: provider,
      collectSourceMetadata: "debug-map",
    });
    try {
      const includePaths = [...new Set([path.dirname(file), ...loaded.includePaths])];
      logger.info(`  assembler includePaths: ${includePaths.join(", ")}`);
      assembler.setIncludePaths(includePaths);
      assembler.setCurrentFile(file);
      const source = provider.readTextFile(file);
      logger.info(
        `  source: ${source.length} chars from ${provider.overlay.has(file) ? "editor buffer" : "disk"}`,
      );
      const programStarted = Date.now();
      const program = assembler.buildProgramModel(source, file, 0);
      logger.info(
        `  program model: ${program.nodes.length} nodes (${formatElapsed(programStarted)})`,
      );
      logger.info(`Assembling ${file} and collecting debug information.`);
      const assembleStarted = Date.now();
      assembler.assembleProgram(program);
      logger.info(`  assembleProgram finished (${formatElapsed(assembleStarted)})`);
      bytes = assembler.getBinaryOutput();
      logger.info(
        `  emitted ${bytes.length} bytes (output buffer ${assembler.outputBytes.length})`,
      );
      if (bytes.length === 0) {
        throw new Error(emptyOutputMessage(file, request.usedEntryPoint));
      }
      logger.info(`Fingerprinting the debug map for ${outputPath}.`);
      // AddressToLineMapping records disk identities by default. Editor builds may use unsaved
      // overlays, so replace those identities with the exact bytes the assembler consumed.
      if (configuration.configFile) {
        provider.readFiles.add(configuration.configFile);
      }
      // Definition-only includes and incbin inputs can change emitted bytes without owning ranges.
      // Include them in the fingerprinted snapshot so editor facts cannot outlive their dependencies.
      for (const dependency of provider.readFiles) {
        assembler.addressToLineMapping.getFileIndex(dependency);
      }
      if (baseImagePath) {
        assembler.addressToLineMapping.getFileIndex(baseImagePath);
      }
      assembler.addressToLineMapping.fileList = assembler.addressToLineMapping.fileList.map(
        (entry) => {
          const sourceBytes = provider.readFile(entry.name);
          return {
            name: entry.name,
            size: sourceBytes.length,
            crc: crc32(sourceBytes),
            sha256: createHash("sha256").update(sourceBytes).digest("hex"),
          };
        },
      );
      debugMap = createDebugMap({
        target: loaded.target,
        output: bytes,
        mapping: assembler.addressToLineMapping,
        sourceRoot,
      });
    } finally {
      // Only the bytes and debug map are needed while comparing or staging the artifact pair.
      assembler.dispose();
    }
    logger.info(`Compressing the debug map and publishing changes to ${outputPath}.`);
    const committed = await commitBuildArtifactPair(outputPath, bytes, serializeDebugMap(debugMap));
    logger.info(
      `  binary ${committed.outputChanged ? "updated" : "unchanged"} → ${committed.outputPath}`,
    );
    logger.info(
      `  debug map ${committed.debugMapChanged ? "updated" : "unchanged"} → ${committed.debugMapPath}`,
    );
    return {
      ok: true,
      outputPath: committed.outputPath,
      bytes: bytes.length,
      outputSize: bytes.length,
      outputSha256: debugMap.output.sha256,
      debugMapPath: committed.debugMapPath,
      debugMapFingerprint: debugMap.fingerprint.value,
      target: debugMap.target,
      architecture: loaded.architecture,
      outputChanged: committed.outputChanged,
      debugMapChanged: committed.debugMapChanged,
    };
  } finally {
    await loaded.dispose();
  }
}

if (!parentPort) {
  throw new Error("Build worker requires a parent port.");
}
const port = parentPort;
/** Replies stay small even when a build produces a large map. */
const send = (message: BuildWorkerMessage): void => port.postMessage(message);
const request = await new Promise<BuildWorkerRequest>((resolve) => port.once("message", resolve));
const result = await build(request, {
  info: (log) => send({ log, level: "info" }),
  warn: (log) => send({ log, level: "warn" }),
  error: (log) => send({ log, level: "error" }),
});
send({ result });
