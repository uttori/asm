import type { DatabaseSync } from "node:sqlite";
/**
 * Open a database owned by the caller. Static built-in imports would initialize SQLite even
 * on the single-file CLI's help path, irrespective of which command handler was loaded.
 */
export declare function openDatabase(file: string): DatabaseSync;
//# sourceMappingURL=sqlite.d.ts.map