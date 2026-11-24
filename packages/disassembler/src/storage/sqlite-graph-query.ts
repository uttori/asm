import type { DatabaseSync } from "node:sqlite";

import type {
  AnalysisCallGraph,
  AnalysisCallGraphFunction,
  AnalysisCallGraphEdge,
  AnalysisCallGraphUnresolved,
} from "../analysis/analysis-graph.js";
import {
  isFiniteNumber,
  isRecord,
  isStringArray,
  requireAnalysisRecord,
  requireProjectLabel,
} from "../model/record-shape.js";
import { parseSqlitePayload } from "./sqlite-payload.js";

/** Decode a stored analysis payload that must be a CFG node. */
function requireNode(value: unknown) {
  const record = requireAnalysisRecord(parseSqlitePayload(value));
  if (record.kind !== "cfg-node") {
    throw new Error("Invalid stored analysis record.");
  }
  return record;
}

/** Decode a stored analysis payload that must be a CFG edge. */
function requireEdge(value: unknown) {
  const record = requireAnalysisRecord(parseSqlitePayload(value));
  if (record.kind !== "cfg-edge") {
    throw new Error("Invalid stored analysis record.");
  }
  return record;
}

/** Decode a stored analysis payload that must be an unresolved flow record. */
function requireUnresolved(value: unknown) {
  const record = requireAnalysisRecord(parseSqlitePayload(value));
  if (record.kind !== "unresolved") {
    throw new Error("Invalid stored analysis record.");
  }
  return record;
}

/** Decode a stored analysis payload that must be a function record. */
function requireFunctionRecord(value: unknown) {
  const record = requireAnalysisRecord(parseSqlitePayload(value));
  if (record.kind !== "function") {
    throw new Error("Invalid stored analysis record.");
  }
  return record;
}

/** Accept an array of `{ id, name }` label references. */
function isLabelRefList(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) => isRecord(entry) && typeof entry.id === "string" && typeof entry.name === "string",
    )
  );
}

/** Accept an array whose every element is a finite number. */
function isNumberList(value: unknown): boolean {
  return Array.isArray(value) && value.every(isFiniteNumber);
}

/** Structurally validate one cached call graph function. */
function isCallGraphFunction(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.addressSpace === "string" &&
    isFiniteNumber(value.address) &&
    typeof value.source === "string" &&
    isLabelRefList(value.labels) &&
    isStringArray(value.nodeIds) &&
    isNumberList(value.outputOffsets) &&
    isStringArray(value.incomingCallIds) &&
    isStringArray(value.outgoingCallIds) &&
    isStringArray(value.unresolvedIds) &&
    isStringArray(value.evidence)
  );
}

/** Structurally validate one cached call or interrupt edge; `toNodeId` is absent when the target is undecoded. */
function isCallGraphEdge(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    (value.edgeKind === "call" || value.edgeKind === "interrupt") &&
    typeof value.addressSpace === "string" &&
    isFiniteNumber(value.fromAddress) &&
    isFiniteNumber(value.toAddress) &&
    typeof value.fromNodeId === "string" &&
    (value.toNodeId === undefined || typeof value.toNodeId === "string") &&
    isStringArray(value.callerFunctionIds) &&
    isStringArray(value.calleeFunctionIds) &&
    isNumberList(value.fromOutputOffsets) &&
    isNumberList(value.toOutputOffsets) &&
    typeof value.indirect === "boolean" &&
    (value.override === undefined || typeof value.override === "string") &&
    (value.explanation === undefined || typeof value.explanation === "string") &&
    isStringArray(value.evidence)
  );
}

/** Structurally validate one cached unresolved flow entry. */
function isCallGraphUnresolved(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.addressSpace === "string" &&
    isFiniteNumber(value.address) &&
    typeof value.flowKind === "string" &&
    typeof value.indirect === "boolean" &&
    typeof value.reason === "string" &&
    isStringArray(value.nodeIds) &&
    isStringArray(value.ownerFunctionIds) &&
    isNumberList(value.outputOffsets) &&
    isStringArray(value.evidence)
  );
}

/** Structurally validate a cached call graph payload before it is returned without rebuilding. */
export function isCallGraph(value: unknown): value is AnalysisCallGraph {
  return (
    isRecord(value) &&
    Array.isArray(value.functions) &&
    value.functions.every(isCallGraphFunction) &&
    Array.isArray(value.calls) &&
    value.calls.every(isCallGraphEdge) &&
    Array.isArray(value.unresolved) &&
    value.unresolved.every(isCallGraphUnresolved) &&
    isStringArray(value.orphanCallIds) &&
    isStringArray(value.orphanUnresolvedIds)
  );
}

/** Narrow a stored edge kind to the call graph edge kinds. */
function requireCallKind(value: string): "call" | "interrupt" {
  if (value === "call" || value === "interrupt") {
    return value;
  }
  throw new Error("Invalid call graph edge.");
}
/** Deduplicate and sort IDs by locale order for stable output. */
const unique = (ids: readonly string[]): string[] =>
  [...new Set(ids)].toSorted((a, b) => a.localeCompare(b));
/** Deduplicate and sort numbers ascending. */
const numbers = (ids: readonly number[]): number[] => [...new Set(ids)].toSorted((a, b) => a - b);
/** Push an ID onto the owner's list, creating the list on first use. */
const append = (map: Map<string, string[]>, owner: string, id: string): void => {
  let ids = map.get(owner);
  if (!ids) {
    ids = [];
    map.set(owner, ids);
  }
  ids.push(id);
};
/**
 * Index only graph ownership and relevant edges, with bounded payload decoding on rebuild.
 * Context/state payloads never remain in memory. Ownership uses the last function entry in each
 * evidence path. Missing owners remain explicit.
 * @param db Connection in a read transaction. Computation writes only temporary tables.
 * @returns Compact call graph backed by indexed node ownership.
 */
export const prepareGraph = (db: DatabaseSync): AnalysisCallGraph => {
  db.exec(`CREATE TEMP TABLE query_graph_nodes(id TEXT PRIMARY KEY,address_space TEXT,address INTEGER,file_offset INTEGER,owner TEXT) WITHOUT ROWID;
    CREATE INDEX temp.query_graph_owner ON query_graph_nodes(owner);
    CREATE INDEX temp.query_graph_location ON query_graph_nodes(address_space,address);
    CREATE TEMP TABLE query_graph_edges(id TEXT PRIMARY KEY,kind TEXT,address_space TEXT,from_address INTEGER,from_id TEXT,payload TEXT) WITHOUT ROWID;
    CREATE INDEX temp.query_graph_edge_location ON query_graph_edges(kind,address_space,from_address);
    DELETE FROM query_graph_nodes; DELETE FROM query_graph_edges;`);
  const entries = new Set(
    db
      .prepare(
        "SELECT n.id FROM analysis n JOIN analysis f ON f.kind='function' AND n.address_space=f.address_space AND n.address=f.address WHERE n.kind='cfg-node'",
      )
      .all()
      .map((row) => String(row.id)),
  );
  const putNode = db.prepare("INSERT INTO query_graph_nodes VALUES(?,?,?,?,?)");
  const putEdge = db.prepare("INSERT INTO query_graph_edges VALUES(?,?,?,?,?,?)");
  for (const row of db
    .prepare("SELECT kind,payload FROM analysis WHERE kind IN ('cfg-node','cfg-edge')")
    .iterate()) {
    if (row.kind === "cfg-node") {
      const node = requireNode(row.payload);
      const path = node.evidencePath.length ? node.evidencePath : [node.id];
      let owner = node.functionEntry;
      for (let i = path.length - 1; i >= 0; i--) {
        if (owner) {
          break;
        }
        if (entries.has(path[i])) {
          owner = path[i];
          break;
        }
      }
      putNode.run(node.id, node.addressSpace, node.address, node.fileOffset ?? null, owner ?? null);
    } else {
      const edge = requireEdge(row.payload);
      if (
        edge.edgeKind === "unresolved" ||
        (["call", "interrupt"].includes(edge.edgeKind) && edge.toAddress !== undefined)
      ) {
        putEdge.run(
          edge.id,
          edge.edgeKind,
          edge.addressSpace,
          edge.fromAddress,
          edge.from,
          JSON.stringify(edge),
        );
      }
    }
  }
  const ownersQuery =
    db.prepare(`SELECT f.id FROM query_graph_nodes n JOIN query_graph_nodes e ON e.id=n.owner
    JOIN analysis f ON f.kind='function' AND f.address_space=e.address_space AND f.address=e.address WHERE n.id=?`);
  // Many edges share endpoints. Per-call caches avoid repeated probes within this read snapshot;
  // callers receive fresh arrays so no result aliases another.
  const ownerCache = new Map<string, readonly string[]>();
  const owners = (id: string): string[] => {
    let cached = ownerCache.get(id);
    if (!cached) {
      cached = unique(ownersQuery.all(id).map((row) => String(row.id)));
      ownerCache.set(id, cached);
    }
    return [...cached];
  };
  const offsetQuery = db.prepare(
    "SELECT file_offset FROM query_graph_nodes WHERE id=? AND file_offset IS NOT NULL",
  );
  const offsetCache = new Map<string, readonly number[]>();
  const offsets = (ids: readonly string[]): number[] =>
    numbers(
      ids.flatMap((id) => {
        let cached = offsetCache.get(id);
        if (!cached) {
          cached = offsetQuery.all(id).map((row) => Number(row.file_offset));
          offsetCache.set(id, cached);
        }
        return cached;
      }),
    );
  const functionsAtQuery = db.prepare(
    "SELECT id FROM analysis WHERE kind='function' AND address_space=? AND address=?",
  );
  const functionsAtCache = new Map<string, readonly string[]>();
  const functionsAt = (addressSpace: string, address: number): string[] => {
    const key = `${addressSpace}\0${address}`;
    let cached = functionsAtCache.get(key);
    if (!cached) {
      cached = unique(
        functionsAtQuery.all(addressSpace, address).map((functionRow) => String(functionRow.id)),
      );
      functionsAtCache.set(key, cached);
    }
    return [...cached];
  };
  const calls: AnalysisCallGraphEdge[] = [];
  for (const row of db
    .prepare("SELECT payload FROM query_graph_edges WHERE kind IN ('call','interrupt')")
    .iterate()) {
    const edge = requireEdge(row.payload);
    calls.push({
      id: edge.id,
      edgeKind: requireCallKind(edge.edgeKind),
      addressSpace: edge.addressSpace,
      fromAddress: edge.fromAddress,
      toAddress: edge.toAddress!,
      fromNodeId: edge.from,
      ...(edge.to ? { toNodeId: edge.to } : {}),
      callerFunctionIds: owners(edge.from),
      calleeFunctionIds: functionsAt(edge.addressSpace, edge.toAddress!),
      fromOutputOffsets: offsets([edge.from]),
      toOutputOffsets: offsets(edge.to ? [edge.to] : []),
      indirect: edge.indirect,
      ...(edge.override ? { override: edge.override } : {}),
      ...(edge.explanation ? { explanation: edge.explanation } : {}),
      evidence: edge.evidence,
    });
  }
  const unresolved: AnalysisCallGraphUnresolved[] = [];
  const unresolvedNodes = db.prepare(
    "SELECT from_id FROM query_graph_edges WHERE kind='unresolved' AND address_space=? AND from_address=?",
  );
  for (const row of db.prepare("SELECT payload FROM analysis WHERE kind='unresolved'").iterate()) {
    const record = requireUnresolved(row.payload);
    const nodeIds = unique(
      unresolvedNodes
        .all(record.addressSpace, record.address)
        .map((nodeRow) => String(nodeRow.from_id)),
    );
    unresolved.push({
      id: record.id,
      addressSpace: record.addressSpace,
      address: record.address,
      flowKind: record.flowKind,
      indirect: record.indirect,
      reason: record.reason,
      nodeIds,
      ownerFunctionIds: unique(nodeIds.flatMap(owners)),
      outputOffsets: offsets(nodeIds),
      evidence: record.evidence,
    });
  }
  const incoming = new Map<string, string[]>(),
    outgoing = new Map<string, string[]>(),
    unresolvedByOwner = new Map<string, string[]>();
  for (const call of calls) {
    for (const id of call.callerFunctionIds) {
      append(outgoing, id, call.id);
    }
    for (const id of call.calleeFunctionIds) {
      append(incoming, id, call.id);
    }
  }
  for (const record of unresolved) {
    for (const id of record.ownerFunctionIds) {
      append(unresolvedByOwner, id, record.id);
    }
  }
  const owned = db.prepare(
    "SELECT n.id,n.address,n.file_offset FROM query_graph_nodes e JOIN query_graph_nodes n ON n.owner=e.id WHERE e.address_space=? AND e.address=?",
  );
  const labels = db.prepare("SELECT payload FROM labels WHERE address_space=? AND address=?");
  const functions: AnalysisCallGraphFunction[] = [];
  for (const row of db.prepare("SELECT payload FROM analysis WHERE kind='function'").iterate()) {
    const fn = requireFunctionRecord(row.payload);
    const nodes = owned.all(fn.addressSpace, fn.address);
    functions.push({
      id: fn.id,
      addressSpace: fn.addressSpace,
      address: fn.address,
      source: fn.source,
      labels: labels
        .all(fn.addressSpace, fn.address)
        .map((labelRow) => {
          const { id, name } = requireProjectLabel(parseSqlitePayload(labelRow.payload));
          return { id, name };
        })
        .toSorted((a, b) => a.id.localeCompare(b.id)),
      nodeIds: unique(nodes.map((nodeRow) => String(nodeRow.id))),
      outputOffsets: numbers(
        nodes
          .filter((nodeRow) => nodeRow.address === fn.address && nodeRow.file_offset !== null)
          .map((nodeRow) => Number(nodeRow.file_offset)),
      ),
      incomingCallIds: unique(incoming.get(fn.id) ?? []),
      outgoingCallIds: unique(outgoing.get(fn.id) ?? []),
      unresolvedIds: unique(unresolvedByOwner.get(fn.id) ?? []),
      evidence: fn.evidence,
    });
  }
  functions.sort(
    (a, b) =>
      a.addressSpace.localeCompare(b.addressSpace) ||
      a.address - b.address ||
      a.id.localeCompare(b.id),
  );
  calls.sort(
    (a, b) =>
      a.addressSpace.localeCompare(b.addressSpace) ||
      a.fromAddress - b.fromAddress ||
      a.toAddress - b.toAddress ||
      a.id.localeCompare(b.id),
  );
  unresolved.sort(
    (a, b) =>
      a.addressSpace.localeCompare(b.addressSpace) ||
      a.address - b.address ||
      a.id.localeCompare(b.id),
  );
  const graph = {
    functions,
    calls,
    unresolved,
    orphanCallIds: unique(
      calls
        .filter((c) => !c.callerFunctionIds.length || !c.calleeFunctionIds.length)
        .map((c) => c.id),
    ),
    orphanUnresolvedIds: unique(
      unresolved.filter((r) => !r.ownerFunctionIds.length).map((r) => r.id),
    ),
  };
  return graph;
};

/**
 * Publish fully computed SQL ownership under the caller's short writer lock.
 * @param db Connection retaining the temporary graph tables.
 */
export const publishGraph = (db: DatabaseSync): void => {
  db.exec(`CREATE TABLE IF NOT EXISTS main.query_graph_nodes(id TEXT PRIMARY KEY,address_space TEXT,address INTEGER,file_offset INTEGER,owner TEXT) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS main.query_graph_owner ON query_graph_nodes(owner);
    CREATE INDEX IF NOT EXISTS main.query_graph_location ON query_graph_nodes(address_space,address);
    CREATE TABLE IF NOT EXISTS main.query_graph_edges(id TEXT PRIMARY KEY,kind TEXT,address_space TEXT,from_address INTEGER,from_id TEXT,payload TEXT) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS main.query_graph_edge_location ON query_graph_edges(kind,address_space,from_address);
    DELETE FROM main.query_graph_nodes;INSERT INTO main.query_graph_nodes SELECT * FROM temp.query_graph_nodes;
    DELETE FROM main.query_graph_edges;INSERT INTO main.query_graph_edges SELECT * FROM temp.query_graph_edges;`);
};
