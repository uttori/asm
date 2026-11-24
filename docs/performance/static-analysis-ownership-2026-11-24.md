# Static CFG retained ownership profile (2026-11-24)

The 4 GiB Analyze failure occurred during static CFG traversal: the process reported 2,314,434 decoded instruction nodes after 2,904,064 work items, with only 8,341 items queued. V8 was already near its old-space limit at that point. The worklist itself was not the dominant retained allocation.

I profiled a controlled 200,000-node traversal using one-byte fallthrough instructions and a seed at each 64 KiB CPU bank boundary. The harness forces GC at progress samples, then reports the live heap, RSS, and ArrayBuffer memory. Run it with:

```sh
node --expose-gc --max-old-space-size=2048 --conditions=uttori-source --import=tsx scripts/profile-static-ownership.mjs
```

The baseline used the original `Map<number, string | Set<string>>` byte-ownership index and the `Map<string, number[]>` reverse index at tooling commit `20381c34`. The prototype uses a `Uint32Array` of primary owner slots, a string ID table, and sparse maps for shared or out-of-range bytes. It derives re-decode removal ranges from the accepted node already held in the node map.

| Post-GC sample | Baseline live heap | Prototype live heap | Baseline RSS | Prototype RSS |
| --- | ---: | ---: | ---: | ---: |
| 53,248 work items | 41.3 MiB | 35.6 MiB | 127.9 MiB | 123.8 MiB |
| 102,400 work items | 73.8 MiB | 62.3 MiB | 183.4 MiB | 155.6 MiB |
| 151,552 work items | 113.1 MiB | 92.3 MiB | 224.1 MiB | 203.5 MiB |
| 200,000 work items | 138.5 MiB | 115.8 MiB | 259.3 MiB | 236.0 MiB |
| After result construction | 95.8 MiB | 95.8 MiB | 233.9 MiB | 222.6 MiB |

Both runs returned 200,000 nodes, 199,996 edges, and 200,000 reached bytes. At the final traversal sample, the prototype retained 22.6 MiB less JS heap (16.3%). The post-result live heap is essentially unchanged because the ownership index is no longer live. The typed array adds about 0.8 MiB of ArrayBuffer memory in this fixture. Isolated allocations at 200,000 entries were approximately 7 MiB for the forward ownership map and 17.7 MiB for the reverse map; these are directional checks, not additive production measurements.

This tests one ownership index and a synthetic linear CFG. It does not establish that a 4 GiB Secret of Mana Analyze run now succeeds: multi-state joins, evidence, edges, publication, and other retained structures can still dominate. The full game Analyze was deferred because the local disk had only a few GiB free, and that workflow writes a large analysis database. The targeted semantic tests cover incompatible overlaps, compatible mirrors, state-join invalidation, and sparse offsets.

Validation: disassembler and architecture-focused static-analysis tests passed, the rebuilt bundled source worker passed Prepare/Preview, and the final `npm test` run passed 5,419 tests with 11 skipped. Both CLI and VS Code bundles were rebuilt from the prototype.
