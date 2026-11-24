import { performance } from "node:perf_hooks";

import { analyzeStaticControlFlow } from "../packages/disassembler/src/analysis/static-analysis.ts";

const count = 200_000;
/** @type {Array<{workItems: number, heapUsed: number, rss: number, external: number, arrayBuffers: number, elapsedMs: number}>} */
const samples = [];
const start = performance.now();
let nextSample = 50_000;

const collect = global.gc;
if (typeof collect !== "function") {
  throw new Error("Run this profile with --expose-gc for retained-heap samples.");
}

/** @param {number} workItems Number of work items completed when GC ran. */
const sample = (workItems) => {
  collect();
  const { heapUsed, rss, external, arrayBuffers } = process.memoryUsage();
  samples.push({
    workItems,
    heapUsed,
    rss,
    external,
    arrayBuffers,
    elapsedMs: Math.round(performance.now() - start),
  });
};

/** @type {import("../packages/disassembler/src/analysis/static-analysis.ts").StaticAnalysisAdapter<number>} */
const adapter = {
  backingSize: count,
  decode(address) {
    return {
      kind: "instruction",
      instruction: {
        specificationId: "fixture.nop",
        address,
        fileOffset: address,
        size: 1,
        opcode: 0xea,
        mnemonic: "nop",
        mode: "implied",
        effects: [],
        targets: [],
        // CPU fallthrough wraps within a bank, so each bank has its own seed.
        flow: {
          kind: "fallthrough",
          fallthrough: address < count - 1 && (address & 0xffff) !== 0xffff,
        },
      },
    };
  },
  transfer: (_instruction, state) => state,
  join: (left) => left,
  stateKey: String,
};

const result = analyzeStaticControlFlow(
  adapter,
  Array.from({ length: Math.ceil(count / 0x10000) }, (_, bank) => ({
    id: `entry-${bank}`,
    address: bank * 0x10000,
    kind: "manual",
    state: 0,
    evidence: [],
  })),
  {
    onProgress({ processedWorkItems }) {
      if (processedWorkItems >= nextSample) {
        sample(processedWorkItems);
        nextSample += 50_000;
      }
    },
  },
);
sample(count);
console.log(
  JSON.stringify({
    count,
    nodes: result.nodes.length,
    edges: result.edges.length,
    reachedBytes: result.coverage.reachedBytes,
    samples,
  }),
);
