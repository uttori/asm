import type { DatabaseSync } from "node:sqlite";

/**
 * Open a database owned by the caller. Static built-in imports would initialize SQLite even
 * on the single-file CLI's help path, irrespective of which command handler was loaded.
 */
export function openDatabase(file: string): DatabaseSync {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  return new DatabaseSync(file);
}
