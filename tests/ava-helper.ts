/**
 * AVA's callable test is its default export. Re-export it so NodeNext callers share one typed binding.
 * @see https://github.com/avajs/ava/issues/3349
 */
import test, { type TestFn } from "ava";

import { runGitTests } from "./helpers/git.js";

/** AVA reports Git-dependent cases as skipped in CI, including serial and parameterized tests. */
export const gitTest = test.runIf(runGitTests);

export { test };
export type { TestFn };
