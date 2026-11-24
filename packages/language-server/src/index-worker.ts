import fs from "node:fs";
import path from "node:path";
import { parentPort } from "node:worker_threads";

import type { WorkspaceIndex } from "@uttori/asm-core/tooling";

import { bundledProjectOptions } from "./bundled-plugins.js";
import type { IndexWorkerRequest, IndexWorkerResponse } from "./index-worker-client.js";
import { ProjectEnvironmentController } from "./project-environment.js";

if (!parentPort) {
  throw new Error("Index worker requires a parent port.");
}

/** Environment retained between requests whose settings identity is unchanged. */
let controller: ProjectEnvironmentController | undefined;
/** JSON identity of the settings that produced {@link controller}. */
let environmentKey: string | undefined;
/**
 * Size and mtime of every disk-backed analysis input after the retained index last published.
 * Changes the editor did not report (unwatched extensions, external tools) still mark them dirty.
 */
let observedInputs = new Map<string, string | undefined>();
/** Newest request not yet started; older unstarted revisions are merged into it and never answered. */
let queued: IndexWorkerRequest | undefined;
let draining = false;

/** Release the retained environment so the next request loads plugins and configuration again. */
async function releaseEnvironment(): Promise<void> {
  const previous = controller;
  controller = undefined;
  environmentKey = undefined;
  observedInputs = new Map();
  await previous?.dispose();
}

/** Cheap change fingerprint for a disk input; undefined when missing or unreadable. */
function statKey(file: string): string | undefined {
  try {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    return stat ? `${stat.size}:${stat.mtimeMs}` : undefined;
  } catch {
    return undefined;
  }
}

/** Record disk-backed inputs of every retained root so later requests can detect unreported edits. */
function observeInputs(index: WorkspaceIndex): Map<string, string | undefined> {
  const files = new Set<string>();
  for (const [root, analysis] of index.rootAnalyses) {
    files.add(root);
    for (const edge of analysis.includeEdges) {
      files.add(edge.fromFile);
      files.add(edge.toFile);
    }
    for (const asset of Object.keys(analysis.assetDependencies)) {
      files.add(asset);
    }
  }
  const observed = new Map<string, string | undefined>();
  for (const file of files) {
    if (!index.overlay.has(file)) {
      observed.set(file, statKey(file));
    }
  }
  return observed;
}

/**
 * Bring a retained index up to the request's editor and disk state, marking every changed input
 * dirty. Disk changes under an open buffer are ignored because the buffer text is analyzed. The
 * overlay map is rebuilt in request order because open-document roots follow it.
 */
function applyRequest(index: WorkspaceIndex, request: IndexWorkerRequest): void {
  const open = new Set(request.overlays.map(([file]) => path.resolve(file)));
  for (const [file, key] of observedInputs) {
    if (!open.has(file) && statKey(file) !== key) {
      index.invalidateFile(file);
    }
  }
  for (const file of request.changedFiles) {
    if (!open.has(path.resolve(file))) {
      index.invalidateFile(file);
    }
  }
  const previous = new Map(index.overlay);
  index.overlay.clear();
  for (const [file, text] of request.overlays) {
    const resolved = path.resolve(file);
    index.overlay.set(resolved, text);
    if (previous.get(resolved) !== text) {
      index.dirtyFiles.add(resolved);
    }
  }
  for (const file of previous.keys()) {
    if (!index.overlay.has(file)) {
      index.dirtyFiles.add(file);
    }
  }
}

/**
 * Analyze one revision. Matching settings reuse the retained environment and reindex only roots
 * depending on changed inputs; otherwise the environment is replaced. Failures release retained
 * state so the next request starts from a clean environment.
 */
async function indexRequest(request: IndexWorkerRequest): Promise<void> {
  const key = JSON.stringify(request.settings);
  try {
    let index: WorkspaceIndex;
    if (!controller || request.reload || key !== environmentKey) {
      await releaseEnvironment();
      controller = new ProjectEnvironmentController(bundledProjectOptions);
      index = (await controller.replace(request.settings, new Map(request.overlays))).index;
      environmentKey = key;
    } else {
      index = controller.current.index;
      applyRequest(index, request);
      index.reindex();
    }
    // postMessage clones synchronously, so the uncloned view cannot observe later edits.
    const response: IndexWorkerResponse = {
      id: request.id,
      snapshot: index.snapshot({ clone: false }),
    };
    parentPort!.postMessage(response);
    if (request.retain) {
      observedInputs = observeInputs(index);
    }
  } catch (error) {
    const response: IndexWorkerResponse = {
      id: request.id,
      error: error instanceof Error ? error.message : String(error),
    };
    parentPort!.postMessage(response);
    await releaseEnvironment();
  } finally {
    if (!request.retain) {
      await releaseEnvironment();
    }
  }
}

/** Process queued revisions one at a time; a request already running is never interrupted. */
async function drain(): Promise<void> {
  draining = true;
  try {
    // Yield once so revisions already waiting on the port collapse into the newest.
    await new Promise<void>((resolve) => setImmediate(resolve));
    while (queued) {
      const request = queued;
      queued = undefined;
      await indexRequest(request);
    }
  } finally {
    draining = false;
  }
}

parentPort.on("message", (request: IndexWorkerRequest) => {
  queued = queued
    ? {
        ...request,
        changedFiles: [...queued.changedFiles, ...request.changedFiles],
        reload: queued.reload || request.reload,
      }
    : request;
  if (!draining) {
    void drain();
  }
});
