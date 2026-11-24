import { createHash } from "node:crypto";

import { canonicalJson } from "@uttori/asm-core/canonical-json";

import { EvidencePool } from "../model/evidence-pool.js";
import { matchesResearchMapping, type ResearchMapping } from "../model/research-mapping.js";
/**
 * Target-neutral control-flow kinds emitted by a static-analysis adapter.
 * `stop` / `wait` do not fall through. `return` pops the call context when present.
 */
export type StaticControlFlowKind =
  | "call"
  | "conditionalBranch"
  | "fallthrough"
  | "interrupt"
  | "jump"
  | "return"
  | "stop"
  | "wait";

/** Control-edge kinds that can carry a resolved or indirect target address. */
export type StaticControlTargetKind = "branch" | "call" | "interrupt" | "jump";

/** One outgoing control-flow target from a decoded instruction. */
export interface StaticControlTarget {
  /** Control-flow category used when scheduling successors. */
  readonly kind: StaticControlTargetKind;
  /** Absolute CPU address when known statically. */
  readonly address?: number;
  /** True when the destination requires manual resolution or runtime state. */
  readonly indirect?: boolean;
  /** Optional note retained on edges and unresolved-flow records. */
  readonly explanation?: string;
}

/** Memory operand of an instruction, with enough detail to explain ROM vs MMIO vs unresolved. */
export interface StaticEffectiveAddress {
  /** Zero-based operand index within the decoded instruction. */
  readonly operandIndex: number;
  /** Final address when it is statically known and not indexed/indirect. */
  readonly address?: number;
  /** Encoded base when an index or indirection prevents a final address. */
  readonly baseAddress?: number;
  /** Hardware or project symbol, when identified. */
  readonly symbol?: string;
  /** True for MMIO and other locations that must not be treated as ROM. */
  readonly volatile: boolean;
  /** Headerless file offset when `address` maps into the loaded ROM. */
  readonly romOffset?: number;
  /** Human-readable summary of how the effective address was obtained. */
  readonly explanation: string;
}

/**
 * Serializable target-neutral state effect copied from a decoded instruction.
 * Plugins interpret `target` / `source` names (`p`, `dbr`, `a`, …).
 */
export type StaticStateEffect =
  | { readonly kind: "clearBits"; readonly target: string; readonly mask: number }
  | { readonly kind: "setBits"; readonly target: string; readonly mask: number }
  | { readonly kind: "copy"; readonly from: string; readonly to: string }
  | { readonly kind: "exchange"; readonly left: string; readonly right: string }
  | { readonly kind: "push"; readonly source: string }
  | { readonly kind: "pull"; readonly target: string }
  | { readonly kind: "unknown"; readonly target: string }
  | {
      readonly kind: "custom";
      readonly name: string;
      readonly details?: Readonly<Record<string, unknown>>;
    };

/** Normalized instruction information consumed by the generic worklist engine. */
export interface StaticInstruction {
  /** Architecture specification id that decoded this instruction. */
  readonly specificationId: string;
  /** CPU-space address of the opcode. */
  readonly address: number;
  /** Headerless ROM file offset of the opcode. */
  readonly fileOffset: number;
  /** Instruction length in bytes at this address. */
  readonly size: number;
  /** Primary opcode byte value. */
  readonly opcode: number;
  /** Decoded mnemonic string for presentation. */
  readonly mnemonic: string;
  /** Addressing mode name from the specification. */
  readonly mode: string;
  /** Abstract-state effects applied after decode. */
  readonly effects: readonly StaticStateEffect[];
  /** State, target, or classification evidence consumed while decoding this node. */
  readonly evidence?: readonly string[];
  /** Decoded control-flow behavior governing fallthrough and successor scheduling. */
  readonly flow: {
    /** Primary control-flow kind emitted by the adapter for this opcode. */
    readonly kind: StaticControlFlowKind;
    /** When true, the next sequential instruction is also enqueued. */
    readonly fallthrough: boolean;
    /** True when control flow depends on indirect addressing or runtime state. */
    readonly indirect?: boolean;
  };
  /** Outgoing control-flow targets scheduled from this instruction. */
  readonly targets: readonly StaticControlTarget[];
  /** Operand effective-address explanations when supplied by the adapter. */
  readonly effectiveAddresses?: readonly StaticEffectiveAddress[];
}

/**
 * Adapter decode outcome. `ambiguous` needs more CPU state. `blocked` hit a
 * data-classified interval. `error` is an unmapped or invalid fetch.
 */
export type StaticDecodeResult =
  | { readonly kind: "instruction"; readonly instruction: StaticInstruction }
  | {
      readonly kind: "ambiguous";
      readonly reason: string;
      readonly requiredState: readonly string[];
    }
  | { readonly kind: "blocked"; readonly reason: string; readonly evidence: readonly string[] }
  | { readonly kind: "error"; readonly reason: string };

/** Justified worklist entry with its initial abstract state. */
export interface StaticAnalysisSeed<State> {
  /** Stable seed identifier used as the initial entryPoint label. */
  readonly id: string;
  /** CPU-space address where analysis begins for this seed. */
  readonly address: number;
  /** Provenance channel describing how this seed was introduced. */
  readonly kind:
    | "configured"
    | "imported-label"
    | "manual"
    | "observation"
    | "target-set"
    | "vector";
  /** Initial abstract CPU state before the first decode at the seed address. */
  readonly state: State;
  /** Evidence identifiers justifying exploration from this seed. */
  readonly evidence: readonly string[];
  /** Optional human-readable note retained for diagnostics. */
  readonly detail?: string;
}

/** Manual resolution of an indirect site. At most one selector may match an instruction. */
export interface StaticTargetOverride {
  /** Optional bank or file selector limiting when this override applies. */
  readonly mapping?: ResearchMapping;
  /** Stable override identifier referenced by generated edges. */
  readonly id: string;
  /** Instruction address where indirect targets are replaced. */
  readonly address: number;
  /** Allowed destination addresses for the indirect site. */
  readonly targets: readonly number[];
  /** Evidence identifiers justifying this override. */
  readonly evidence: readonly string[];
}

/** Default work-item budget when `analyzeStaticControlFlow` omits `maxWorkItems`. */
export const DEFAULT_STATIC_ANALYSIS_MAX_WORK_ITEMS = 1_000_000;

/** Default call-context depth when `analyzeStaticControlFlow` omits `maxCallDepth`. */
export const DEFAULT_STATIC_ANALYSIS_MAX_CALL_DEPTH = 16;

/**
 * Deterministic worklist caps.
 * Omitted limits use {@link DEFAULT_STATIC_ANALYSIS_MAX_WORK_ITEMS} and
 * {@link DEFAULT_STATIC_ANALYSIS_MAX_CALL_DEPTH}.
 */
export interface StaticAnalysisLimits {
  /** Default false. Use SHA-256 call-context identities for compact native graphs; full call-site lists remain on nodes. */
  readonly compactContextIds?: boolean;
  /** Positive safe integer work budget. Reaching it returns an incomplete result with a reason. */
  readonly maxWorkItems?: number;
  /** Nonnegative call-context depth. Zero discards call history, and deeper calls report a bound. */
  readonly maxCallDepth?: number;
  /**
   * Cumulative explored work and remaining queue, reported at bounded intervals and completion.
   * The queue can grow during discovery; it is not a fixed total. Throwing aborts analysis.
   */
  readonly onProgress?: (progress: {
    readonly processedWorkItems: number;
    readonly queuedWorkItems: number;
    readonly instructions: number;
  }) => void;
}

/** Architecture-specific decode and abstract-state operations. */
export interface StaticAnalysisAdapter<State> {
  /** Size of the represented backing byte image used for coverage `totalBytes`. */
  readonly backingSize: number;
  /**
   * Fetch and classify the instruction at `address` under `state`.
   * Must not throw. Return `error` / `blocked` / `ambiguous` instead.
   */
  decode(address: number, state: State): StaticDecodeResult;
  /** Apply `instruction.effects` to produce the outgoing abstract state. */
  transfer(instruction: StaticInstruction, state: State): State;
  /** Lattice join at a CFG merge. Must converge under repeated joins and preserve both input states. */
  join(left: State, right: State): State;
  /** Stable identity for a state. Used to skip re-processing unchanged joins. */
  stateKey(state: State): string;
  /** Stable bank/mapping identity. Different contexts must never join solely because their bus PCs match. */
  executionContextKey?(address: number, state: State): string;
  /** Flat mapper registers used by generic research selectors; unknown values stay null/absent. */
  mappingState?(state: State): Readonly<Record<string, unknown>>;
  /** Applies address-derived state such as a program bank before decode. */
  enterAddress?(state: State, address: number): State;
}

/** Accepted CFG instruction, keyed by address plus call context. */
export interface StaticAnalysisNode<State> {
  /** Stable CFG node identifier including call context when present. */
  readonly id: string;
  /** CPU-space address of the accepted opcode. */
  readonly address: number;
  /** Headerless ROM file offset of the opcode. */
  readonly fileOffset: number;
  /** Instruction length in bytes at this address. */
  readonly size: number;
  /** Primary opcode byte value. */
  readonly opcode: number;
  /** Architecture specification id that decoded this instruction. */
  readonly specificationId: string;
  /** Decoded mnemonic string for presentation. */
  readonly mnemonic: string;
  /** Addressing mode name from the specification. */
  readonly mode: string;
  /** Call-site addresses from the seed to this node, innermost last. */
  readonly context: readonly number[];
  /** Abstract CPU state joined immediately before decode. */
  readonly incomingState: State;
  /** Abstract CPU state after applying instruction effects. */
  readonly outgoingState: State;
  /** Operand effective-address explanations attached to this node. */
  readonly effectiveAddresses: readonly StaticEffectiveAddress[];
  /** Seed id labeling the entry point that reached this instruction. */
  readonly entryPoint: string;
  /** Evidence identifiers consumed while accepting this node. */
  readonly evidence: readonly string[];
  /** Node ids from the seed to this instruction, inclusive; materialized only when read. */
  readonly evidencePath: readonly string[];
}

/** Serialized control-flow edge kinds emitted by the generic worklist engine. */
export type StaticAnalysisEdgeKind =
  | "branch"
  | "call"
  | "fallthrough"
  | "interrupt"
  | "jump"
  | "return"
  | "unresolved";

/** Directed CFG edge. `to` is omitted for unresolved targets. */
export interface StaticAnalysisEdge {
  /** Stable edge identifier derived from endpoints and kind. */
  readonly id: string;
  /** Source CFG node id. */
  readonly from: string;
  /** Source instruction address for diagnostics without loading the node. */
  readonly fromAddress: number;
  /** Destination CFG node id when the target was accepted. */
  readonly to?: string;
  /** Destination instruction address when known statically. */
  readonly toAddress?: number;
  /** Serialized control-flow kind for this edge. */
  readonly kind: StaticAnalysisEdgeKind;
  /** True when the edge depends on indirect addressing or manual overrides. */
  readonly indirect: boolean;
  /** Target-override id when this edge was supplied by the user. */
  readonly override?: string;
  /** Evidence identifiers justifying this edge. */
  readonly evidence: readonly string[];
  /** Optional human-readable note explaining an indirect or overridden edge. */
  readonly explanation?: string;
}

/** Function-entry candidate from a seed, a discovered call, or an interrupt. */
export interface StaticFunctionCandidate {
  /** Stable function candidate identifier including mapping suffix when present. */
  readonly id: string;
  /** Entry instruction address for the function candidate. */
  readonly address: number;
  /** Origin channel distinguishing seeds, calls, and interrupt vectors. */
  readonly source: "call" | "entry" | "interrupt";
  /** Evidence identifiers supporting this function candidate. */
  readonly evidence: readonly string[];
  /** Discovery call site, absent for seed functions. Avoids expanding ancestry for publication. */
  readonly evidencePredecessor?: string;
  /** Lazy discovery path materialized only when read. */
  readonly evidencePath: readonly string[];
}

/** Site where decode, mapping, or instruction bytes could not be accepted. */
export interface StaticAnalysisConflict {
  /** Stable conflict identifier. */
  readonly id: string;
  /** Conflict category used for filtering and presentation. */
  readonly kind:
    | "blocked"
    | "decode"
    | "instruction-boundary"
    | "invalid-mapping"
    | "state-ambiguity";
  /** Primary conflict address. */
  readonly address: number;
  /** Human-readable conflict description. */
  readonly message: string;
  /** CFG node ids involved in the conflict. */
  readonly nodes: readonly string[];
  /** Evidence identifiers attached to the conflict report. */
  readonly evidence: readonly string[];
}

/** Control-flow target that could not be resolved statically. */
export interface StaticUnresolvedFlow {
  /** Stable unresolved-flow identifier. */
  readonly id: string;
  /** Instruction address where flow could not be resolved. */
  readonly address: number;
  /** Serialized control-flow kind at the unresolved site. */
  readonly kind: StaticAnalysisEdgeKind;
  /** True when the site depends on indirect addressing or runtime state. */
  readonly indirect: boolean;
  /** Explanation of why static resolution failed. */
  readonly reason: string;
  /** Evidence identifiers collected at the unresolved site. */
  readonly evidence: readonly string[];
}

/** Coverage of accepted instruction bytes against `adapter.backingSize`. */
export interface StaticCoverageSummary {
  /** Count of accepted CFG instruction nodes. */
  readonly instructionCount: number;
  /** Count of discovered function-entry candidates. */
  readonly functionCount: number;
  /** Distinct ROM byte offsets covered by accepted instructions. */
  readonly reachedBytes: number;
  /** Backing image size reported by the adapter. */
  readonly totalBytes: number;
  /** `reachedBytes / totalBytes * 100`, or `0` when `totalBytes` is 0. */
  readonly reachedPercent: number;
}

/** Bounds that reduced call-history precision or stopped exploration before the worklist emptied. */
export interface StaticAnalysisIncompleteReason {
  /** A call-context bound truncates history and continues; a work bound stops traversal. */
  readonly kind: "call-context-limit" | "work-limit";
  /** Instruction address associated with the limiting event. */
  readonly address: number;
  /** Configured cap value that was exceeded. */
  readonly limit: number;
  /** Human-readable explanation retained in the incomplete result. */
  readonly message: string;
}

/** Worklist output: accepted CFG plus conflicts, unresolved flow, and coverage. */
export interface StaticAnalysisResult<State> {
  /** `incomplete` when a work or call-depth cap fired. */
  readonly status: "complete" | "incomplete";
  /** Accepted CFG nodes sorted by address and id. */
  readonly nodes: readonly StaticAnalysisNode<State>[];
  /** Directed edges between accepted and unresolved sites. */
  readonly edges: readonly StaticAnalysisEdge[];
  /** Function-entry candidates discovered during traversal. */
  readonly functions: readonly StaticFunctionCandidate[];
  /** Decode, mapping, and boundary conflicts encountered during traversal. */
  readonly conflicts: readonly StaticAnalysisConflict[];
  /** Indirect or unknown control-flow sites that could not be scheduled. */
  readonly unresolved: readonly StaticUnresolvedFlow[];
  /** Byte coverage summary against the adapter backing image. */
  readonly coverage: StaticCoverageSummary;
  /** Structured reasons when status is incomplete. */
  readonly incompleteReasons: readonly StaticAnalysisIncompleteReason[];
  /** Work items processed when the pass stopped. */
  readonly processedWorkItems: number;
}

/** One call-site frame on the simulated call stack. */
interface CallFrame {
  readonly callSite: number;
  /** The caller mapping distinguishes identical call stacks from different physical banks. */
  readonly executionContext?: string;
  readonly returnAddress: number;
}

/** Immutable shared path prefix. Extending a discovery trail retains one link, not an array copy. */
interface EvidencePath {
  readonly id: string;
  readonly parent?: EvidencePath;
  readonly length: number;
}

/** Expand iteratively so long paths do not overflow the stack; callers own the returned array. */
const materializeEvidencePath = (path: EvidencePath | undefined): readonly string[] => {
  const values: string[] = [];
  values.length = path?.length ?? 0;
  for (let current = path; current; current = current.parent) {
    values[current.length - 1] = current.id;
  }
  return values;
};

/** Weak ownership lets completed/abandoned results release their shared ancestry with their nodes. */
const evidencePaths = new WeakMap<object, EvidencePath>();

/** Shared accessor avoids allocating and retaining a distinct getter closure for every instruction. */
function readEvidencePath(this: object): readonly string[] {
  return materializeEvidencePath(evidencePaths.get(this));
}

/** Attach enumerable, lazily expanded ancestry without capturing the traversal's work-item scope. */
const withEvidencePath = <T extends object>(
  record: T,
  path: EvidencePath,
): T & { readonly evidencePath: readonly string[] } => {
  evidencePaths.set(record, path);
  Object.defineProperty(record, "evidencePath", { enumerable: true, get: readEvidencePath });
  // Object.defineProperty installs this exact accessor, but its declaration returns only T.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return record as T & { readonly evidencePath: readonly string[] };
};

/** Pending worklist item carrying decode state and discovery metadata. */
interface WorkItem<State> {
  readonly address: number;
  readonly state: State;
  readonly context: readonly CallFrame[];
  readonly entryPoint: string;
  readonly evidence: readonly string[];
  readonly path?: EvidencePath;
  readonly edgeKind?: StaticAnalysisEdgeKind;
  readonly predecessor?: string;
  readonly indirect?: boolean;
  readonly override?: string;
  readonly explanation?: string;
}

/** Formats a CPU address as a fixed-width lowercase hex string. */
const hexAddress = (address: number): string => address.toString(16).padStart(6, "0");
/**
 * `localeCompare` ordering. Identical strings short-circuit because collation always reports them
 * equal. V8's argument-free `localeCompare` fast path outperforms a cached `Intl.Collator`.
 */
const compareText = (left: string, right: string): number =>
  left === right ? 0 : left.localeCompare(right);
/** Immutable call stacks are shared by many instructions and heap comparisons. Cache their views. */
const callContexts = new WeakMap<
  readonly CallFrame[],
  { readonly key: string; readonly sites: readonly number[] }
>();
const emptyCallContext = { key: "", sites: [] as readonly number[] };
/** Builds a cached string key and call-site list for a call stack. */
const describeCallContext = (context: readonly CallFrame[]) => {
  if (context.length === 0) {
    return emptyCallContext;
  }
  let value = callContexts.get(context);
  if (!value) {
    value = {
      key: context
        .map(
          (frame) =>
            `${hexAddress(frame.callSite)}>${hexAddress(frame.returnAddress)}${frame.executionContext ?? ""}`,
        )
        .join("/"),
      sites: context.map((frame) => frame.callSite),
    };
    callContexts.set(context, value);
  }
  return value;
};
/** Returns the cached string identity for a call stack. */
const contextKey = (context: readonly CallFrame[]): string => describeCallContext(context).key;
const compactContextKeys = new WeakMap<readonly CallFrame[], string>();
/** Hashes the complete mapping-qualified call context for compact node ids. */
const compactContextKey = (context: readonly CallFrame[]): string => {
  let key = compactContextKeys.get(context);
  if (key === undefined) {
    key = createHash("sha256").update(contextKey(context)).digest("hex");
    compactContextKeys.set(context, key);
  }
  return key;
};
/** Builds the legacy CFG node id from address and full call context. */
const nodeIdFor = (address: number, context: readonly CallFrame[]): string =>
  `cfg:${hexAddress(address)}${context.length === 0 ? "" : `:${contextKey(context)}`}`;

/**
 * Semantic priority shared by the work heap and historical deterministic traversal.
 * Do not add insertion order here: the heap supplies it only as a final stability tie-breaker, so
 * addresses, call contexts, entry points, and predecessors retain their documented precedence.
 * @param left Left queued work item.
 * @param right Right queued work item.
 * @returns Negative, zero, or positive semantic priority comparison.
 */
const sortWork = <State>(left: WorkItem<State>, right: WorkItem<State>): number =>
  left.address - right.address ||
  (left.context === right.context
    ? 0
    : compareText(contextKey(left.context), contextKey(right.context))) ||
  compareText(left.entryPoint, right.entryPoint) ||
  compareText(left.predecessor ?? "", right.predecessor ?? "");

/** Heap entry pairing a work item with its stable insertion sequence. */
type QueuedWork<State> = {
  readonly item: WorkItem<State>;
  /** Monotonic insertion order used only when every semantic sort field ties. */
  readonly sequence: number;
};

/**
 * Stable binary min-heap for deterministic static-analysis work scheduling.
 *
 * The analyzer previously appended every item and sorted the complete queue after every enqueue.
 * That made large control-flow traversals approach quadratic work. This heap keeps insertion and
 * removal at O(log n), while `sequence` preserves the stable-order behavior of the former array
 * sort whenever `sortWork()` considers two items equal. Do not remove that tie-breaker or replace
 * this with an unordered queue: traversal order affects limit diagnostics and serialized evidence.
 */
class StaticWorkQueue<State> {
  readonly #values: QueuedWork<State>[] = [];
  #nextSequence = 0;

  constructor(items: readonly WorkItem<State>[]) {
    for (const item of items) {
      this.push(item);
    }
  }

  /** Number of work items currently queued for exploration. */
  get length(): number {
    return this.#values.length;
  }

  /** Highest-priority work item without removing it from the queue. */
  peek(): WorkItem<State> | undefined {
    return this.#values[0]?.item;
  }

  /** Release an unexplored frontier after a deterministic work limit has been reported. */
  clear(): void {
    this.#values.length = 0;
  }

  /** Inserts one work item while preserving deterministic heap ordering. */
  push(item: WorkItem<State>): void {
    const queued = { item, sequence: this.#nextSequence++ };
    this.#values.push(queued);
    // Performance invariant: sift up only the appended item. Sorting #values here reintroduces
    // the full-queue O(n log n) cost that dominated large ROM analysis.
    let index = this.#values.length - 1;
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (this.#compare(this.#values[parent], queued) <= 0) {
        break;
      }
      this.#values[index] = this.#values[parent];
      index = parent;
    }
    this.#values[index] = queued;
  }

  /** Removes and returns the highest-priority work item. */
  shift(): WorkItem<State> | undefined {
    const firstSlot = this.#values.length > 0 ? this.#values[0] : undefined;
    const last = this.#values.pop();
    if (!firstSlot || !last) {
      return undefined;
    }
    if (this.#values.length > 0) {
      // Restore the heap by sifting the former tail down. Assigning parents/children in place also
      // avoids allocating a replacement queue on every processed CFG edge.
      let index = 0;
      while (true) {
        const left = index * 2 + 1;
        if (left >= this.#values.length) {
          break;
        }
        const right = left + 1;
        const child =
          right < this.#values.length && this.#compare(this.#values[right], this.#values[left]) < 0
            ? right
            : left;
        if (this.#compare(last, this.#values[child]) <= 0) {
          break;
        }
        this.#values[index] = this.#values[child];
        index = child;
      }
      this.#values[index] = last;
    }
    return firstSlot.item;
  }

  #compare(left: QueuedWork<State>, right: QueuedWork<State>): number {
    return sortWork(left.item, right.item) || left.sequence - right.sequence;
  }
}

/** Builds a stable edge id from endpoints, kind, and optional override. */
const edgeIdFor = (
  from: string,
  kind: StaticAnalysisEdgeKind,
  toAddress: number | undefined,
  override: string | undefined,
): string =>
  `edge:${from}:${kind}:${toAddress === undefined ? "unresolved" : hexAddress(toAddress)}${override ? `:${override}` : ""}`;

/** Maps non-instruction decode outcomes to published conflict categories. */
const conflictKindFor = (
  decoded: Exclude<StaticDecodeResult, { readonly kind: "instruction" }>,
): StaticAnalysisConflict["kind"] => {
  if (decoded.kind === "ambiguous") {
    return "state-ambiguity";
  }
  if (decoded.kind === "blocked") {
    return "blocked";
  }
  return decoded.reason.includes("map") ? "invalid-mapping" : "decode";
};

/** Maps instruction flow kinds to override target kinds for manual resolutions. */
const overriddenTargetKind = (flow: StaticControlFlowKind): StaticControlTargetKind => {
  if (flow === "call") {
    return "call";
  }
  if (flow === "interrupt") {
    return "interrupt";
  }
  if (flow === "conditionalBranch") {
    return "branch";
  }
  return "jump";
};

/** Dense ROM-byte ownership with a sparse path for shared or out-of-range claims. */
class ByteOwnershipIndex {
  // Cap eager allocation; unusual adapters keep their remaining addresses in the sparse map.
  readonly #primary: Uint32Array;
  readonly #ids = [""];
  readonly #shared = new Map<number, Set<string>>();
  readonly #sparse = new Map<number, string | Set<string>>();

  constructor(backingSize: number) {
    const denseSize =
      Number.isSafeInteger(backingSize) && backingSize > 0 ? Math.min(backingSize, 1 << 24) : 0;
    this.#primary = new Uint32Array(denseSize);
  }

  /** One slot is shared by every byte claimed by the same decoded node. */
  register(id: string): number {
    this.#ids.push(id);
    return this.#ids.length - 1;
  }

  /** Return every owner of a byte, including compatible CPU mirrors. */
  get(offset: number): string | Set<string> | undefined {
    if (!this.#dense(offset)) {
      return this.#sparse.get(offset);
    }
    const shared = this.#shared.get(offset);
    if (shared) {
      return shared;
    }
    const slot = this.#primary[offset];
    return slot === 0 ? undefined : this.#ids[slot];
  }

  /** Claim a byte with a previously registered node slot. */
  add(offset: number, id: string, slot: number): void {
    if (!this.#dense(offset)) {
      const previous = this.#sparse.get(offset);
      if (previous === undefined) {
        this.#sparse.set(offset, id);
      } else if (typeof previous === "string") {
        if (previous !== id) {
          this.#sparse.set(offset, new Set([previous, id]));
        }
      } else {
        previous.add(id);
      }
      return;
    }
    const shared = this.#shared.get(offset);
    if (shared) {
      shared.add(id);
      return;
    }
    const previous = this.#primary[offset];
    if (previous === 0) {
      this.#primary[offset] = slot;
    } else if (this.#ids[previous] !== id) {
      this.#shared.set(offset, new Set([this.#ids[previous], id]));
    }
  }

  /** Remove only this node's claim; a mirrored node may still own the byte. */
  delete(offset: number, id: string): void {
    if (!this.#dense(offset)) {
      const previous = this.#sparse.get(offset);
      if (previous === id) {
        this.#sparse.delete(offset);
      } else if (previous instanceof Set) {
        previous.delete(id);
        if (previous.size === 1) {
          this.#sparse.set(offset, previous.values().next().value!);
        } else if (previous.size === 0) {
          this.#sparse.delete(offset);
        }
      }
      return;
    }
    const shared = this.#shared.get(offset);
    if (shared) {
      shared.delete(id);
      if (shared.size <= 1) {
        this.#shared.delete(offset);
        const remaining = shared.values().next().value;
        this.#primary[offset] = remaining === undefined ? 0 : this.register(remaining);
      }
      return;
    }
    const slot = this.#primary[offset];
    if (slot !== 0 && this.#ids[slot] === id) {
      this.#primary[offset] = 0;
    }
  }

  /** Count unique claimed offsets, including the sparse range. */
  reachedBytes(): number {
    let count = this.#sparse.size;
    for (const slot of this.#primary) {
      if (slot !== 0) {
        count++;
      }
    }
    return count;
  }

  #dense(offset: number): boolean {
    return Number.isSafeInteger(offset) && offset >= 0 && offset < this.#primary.length;
  }
}

/**
 * Deterministic conservative worklist traversal. Architecture-specific decoding
 * and state transfer stay behind the adapter boundary. Duplicate target overrides
 * at the same address are rejected. Call context is truncated at `maxCallDepth`.
 * @param adapter Architecture-specific decode and abstract-state operations.
 * @param seeds Justified entry points with their initial states and evidence.
 * @param [options] Work, context, and target-override configuration.
 * @returns Accepted CFG plus conflicts, unresolved flow, coverage, and completion status.
 */
export const analyzeStaticControlFlow = <State>(
  adapter: StaticAnalysisAdapter<State>,
  seeds: readonly StaticAnalysisSeed<State>[],
  options: StaticAnalysisLimits & {
    readonly targetOverrides?: readonly StaticTargetOverride[];
  } = {},
): StaticAnalysisResult<State> => {
  // Successors often consume no new provenance. Share their exact unions instead of retaining
  // another capture-sized array at every node, edge, work item and function candidate.
  const evidencePool = new EvidencePool();
  const sortedUnique = (values: readonly string[]): readonly string[] =>
    evidencePool.sorted(values);
  const maxWorkItems = options.maxWorkItems ?? DEFAULT_STATIC_ANALYSIS_MAX_WORK_ITEMS;
  const maxCallDepth = options.maxCallDepth ?? DEFAULT_STATIC_ANALYSIS_MAX_CALL_DEPTH;
  if (!Number.isSafeInteger(maxWorkItems) || maxWorkItems <= 0) {
    throw new Error("maxWorkItems must be a positive safe integer.");
  }
  if (!Number.isSafeInteger(maxCallDepth) || maxCallDepth < 0) {
    throw new Error("maxCallDepth must be a non-negative safe integer.");
  }

  // The default preserves existing targets; banked adapters partition execution before state joins.
  const executionSuffix = (address: number, state: State): string => {
    const key = adapter.executionContextKey?.(address, state);
    return key === undefined ? "" : `:mapping:${encodeURIComponent(key)}`;
  };
  const overrides = new Map<number, StaticTargetOverride[]>();
  for (const override of [...(options.targetOverrides ?? [])].toSorted(
    (left, right) => left.address - right.address || compareText(left.id, right.id),
  )) {
    const previous = overrides.get(override.address) ?? [];
    if (
      previous.some(
        (item) => canonicalJson(item.mapping ?? null) === canonicalJson(override.mapping ?? null),
      )
    ) {
      throw new Error(`More than one target override exists at $${hexAddress(override.address)}.`);
    }
    overrides.set(override.address, [...previous, override]);
  }

  // Sort seeds once to retain the historical entry-point order. Every later insertion is ordered
  // incrementally by StaticWorkQueue instead of repeatedly sorting the complete pending worklist.
  const queue = new StaticWorkQueue(
    [...seeds]
      .toSorted((left, right) => left.address - right.address || compareText(left.id, right.id))
      .map((seed) => ({
        address: seed.address,
        state: seed.state,
        context: [],
        entryPoint: seed.id,
        evidence: sortedUnique(seed.evidence),
      })),
  );
  const states = new Map<string, State>();
  const nodes = new Map<string, StaticAnalysisNode<State>>();
  const edges = new Map<string, StaticAnalysisEdge>();
  const functions = new Map<string, StaticFunctionCandidate>();
  const conflicts = new Map<string, StaticAnalysisConflict>();
  const unresolved = new Map<string, StaticUnresolvedFlow>();
  const ownership = new ByteOwnershipIndex(adapter.backingSize);
  const incompleteReasons = new Map<string, StaticAnalysisIncompleteReason>();
  let processedWorkItems = 0;

  const addConflict = (conflict: StaticAnalysisConflict): void => {
    conflicts.set(conflict.id, conflict);
  };
  const addIncomplete = (reason: StaticAnalysisIncompleteReason): void => {
    incompleteReasons.set(`${reason.kind}:${reason.address}:${reason.limit}`, reason);
  };
  const enqueue = (item: WorkItem<State>): void => {
    // Keep this wrapper: successors must enter through the stable heap so maxWorkItems observes the
    // same deterministic next item regardless of which adapter emitted them.
    queue.push(item);
  };

  for (const seed of seeds) {
    // A runtime PC proves that an instruction executed, not that it begins a function. Calls,
    // interrupts, and deliberate entry-point metadata remain the sources of function ownership.
    if (seed.kind === "observation") {
      continue;
    }
    const functionId = `function:${hexAddress(seed.address)}${executionSuffix(seed.address, seed.state)}`;
    functions.set(functionId, {
      id: functionId,
      address: seed.address,
      source: seed.kind === "vector" ? "interrupt" : "entry",
      evidence: sortedUnique(seed.evidence),
      evidencePath: [],
    });
  }

  while (queue.length > 0) {
    if (processedWorkItems >= maxWorkItems) {
      const next = queue.peek()!;
      addIncomplete({
        kind: "work-limit",
        address: next.address,
        limit: maxWorkItems,
        message: `Static analysis stopped after ${maxWorkItems} work items.`,
      });
      break;
    }
    const item = queue.shift()!;
    processedWorkItems++;
    // Report before early-continue paths so repeated state joins still show forward progress.
    if (processedWorkItems % 4096 === 0) {
      options.onProgress?.({
        processedWorkItems,
        queuedWorkItems: queue.length,
        instructions: nodes.size,
      });
    }
    const enteredState = adapter.enterAddress?.(item.state, item.address) ?? item.state;
    const suffix = executionSuffix(item.address, enteredState);
    let identity: string;
    if (options.compactContextIds && item.context.length > 0) {
      // The complete stack can be kilobytes long and repeats in every node/edge ID. Its digest
      // preserves deterministic context separation while the node retains the full call-site list.
      identity = `cfg:${hexAddress(item.address)}:context:${compactContextKey(item.context)}`;
    } else {
      identity = nodeIdFor(item.address, item.context);
    }
    const nodeId = identity + suffix;
    const previousState = states.get(nodeId);
    const incomingState = previousState ? adapter.join(previousState, enteredState) : enteredState;
    if (previousState && adapter.stateKey(previousState) === adapter.stateKey(incomingState)) {
      if (item.predecessor && item.edgeKind) {
        const edgeId =
          edgeIdFor(item.predecessor, item.edgeKind, item.address, item.override) + suffix;
        edges.set(edgeId, {
          id: edgeId,
          from: item.predecessor,
          fromAddress: nodes.get(item.predecessor)?.address ?? item.address,
          to: nodeId,
          toAddress: item.address,
          kind: item.edgeKind,
          indirect: item.indirect ?? false,
          ...(item.override ? { override: item.override } : {}),
          evidence: item.evidence,
          ...(item.explanation ? { explanation: item.explanation } : {}),
        });
      }
      continue;
    }
    states.set(nodeId, incomingState);

    const previousNode = nodes.get(nodeId);
    if (previousNode) {
      // The accepted node itself is the reverse index; stale byte claims must disappear on re-decode.
      for (
        let offset = previousNode.fileOffset;
        offset < previousNode.fileOffset + previousNode.size;
        offset++
      ) {
        ownership.delete(offset, nodeId);
      }
    }
    nodes.delete(nodeId);

    const decoded = adapter.decode(item.address, incomingState);
    if (decoded.kind !== "instruction") {
      const conflictKind = conflictKindFor(decoded);
      const evidence = sortedUnique([
        ...item.evidence,
        ...(decoded.kind === "blocked" ? decoded.evidence : []),
      ]);
      const message =
        decoded.kind === "ambiguous"
          ? `${decoded.reason} Required state: ${decoded.requiredState.join(", ")}.`
          : decoded.reason;
      addConflict({
        id: `conflict:${conflictKind}:${hexAddress(item.address)}:${nodeId}`,
        kind: conflictKind,
        address: item.address,
        message,
        nodes: [nodeId],
        evidence,
      });
      if (item.predecessor && item.edgeKind) {
        const edgeId =
          edgeIdFor(item.predecessor, item.edgeKind, item.address, item.override) + suffix;
        edges.set(edgeId, {
          id: edgeId,
          from: item.predecessor,
          fromAddress: nodes.get(item.predecessor)?.address ?? item.address,
          toAddress: item.address,
          kind: item.edgeKind,
          indirect: item.indirect ?? false,
          ...(item.override ? { override: item.override } : {}),
          evidence,
          ...(item.explanation ? { explanation: item.explanation } : {}),
        });
      }
      continue;
    }

    const instruction = decoded.instruction;
    const nodeEvidence = sortedUnique([...item.evidence, ...(instruction.evidence ?? [])]);
    const byteOffsets = Array.from(
      { length: instruction.size },
      (_, index) => instruction.fileOffset + index,
    );
    const overlapping = new Set<string>();
    for (const offset of byteOffsets) {
      const owners = ownership.get(offset);
      for (const owner of typeof owners === "string" ? [owners] : (owners ?? [])) {
        const existing = nodes.get(owner);
        const compatibleBoundary =
          existing?.fileOffset === instruction.fileOffset && existing.size === instruction.size;
        if (owner !== nodeId && !compatibleBoundary) {
          overlapping.add(owner);
        }
      }
    }
    if (overlapping.size > 0) {
      const related = [...overlapping, nodeId].toSorted();
      addConflict({
        id: `conflict:instruction-boundary:${hexAddress(item.address)}:${related.join("+")}`,
        kind: "instruction-boundary",
        address: item.address,
        message: `Instruction at $${hexAddress(item.address)} overlaps an incompatible accepted instruction boundary.`,
        nodes: related,
        evidence: nodeEvidence,
      });
    }
    const ownerSlot = ownership.register(nodeId);
    for (const offset of byteOffsets) {
      ownership.add(offset, nodeId, ownerSlot);
    }

    const outgoingState = adapter.transfer(instruction, incomingState);
    const path: EvidencePath = {
      id: nodeId,
      parent: item.path,
      length: (item.path?.length ?? 0) + 1,
    };
    // Never cache expanded paths on every node: selected paths remain readable without retaining
    // all prefixes, which would turn a linear instruction stream into quadratic memory.
    nodes.set(
      nodeId,
      withEvidencePath(
        {
          id: nodeId,
          address: instruction.address,
          fileOffset: instruction.fileOffset,
          size: instruction.size,
          opcode: instruction.opcode,
          specificationId: instruction.specificationId,
          mnemonic: instruction.mnemonic,
          mode: instruction.mode,
          context: describeCallContext(item.context).sites,
          incomingState,
          outgoingState,
          effectiveAddresses: instruction.effectiveAddresses ?? [],
          entryPoint: item.entryPoint,
          evidence: nodeEvidence,
        },
        path,
      ),
    );

    if (item.predecessor && item.edgeKind) {
      const edgeId =
        edgeIdFor(item.predecessor, item.edgeKind, item.address, item.override) + suffix;
      edges.set(edgeId, {
        id: edgeId,
        from: item.predecessor,
        fromAddress: nodes.get(item.predecessor)?.address ?? item.address,
        to: nodeId,
        toAddress: item.address,
        kind: item.edgeKind,
        indirect: item.indirect ?? false,
        ...(item.override ? { override: item.override } : {}),
        evidence: nodeEvidence,
        ...(item.explanation ? { explanation: item.explanation } : {}),
      });
    }

    const fallthroughAddress =
      (instruction.address & 0xff0000) | ((instruction.address + instruction.size) & 0xffff);
    const matchingOverrides = (overrides.get(instruction.address) ?? []).filter((entry) =>
      matchesResearchMapping(entry.mapping, {
        fileOffset: instruction.fileOffset,
        state: adapter.mappingState?.(incomingState),
      }),
    );
    // Overlapping selectors are an authoring conflict; ordering must never choose a bank silently.
    if (matchingOverrides.length > 1) {
      throw new Error(
        `Multiple target overrides match $${hexAddress(instruction.address)} in this mapping.`,
      );
    }
    const override = matchingOverrides.at(0);
    const controlTargets = override
      ? override.targets.map((address) => ({
          kind: overriddenTargetKind(instruction.flow.kind),
          address,
          indirect: true,
          explanation: `Resolved by target override '${override.id}'.`,
        }))
      : instruction.targets;

    const scheduleTarget = (target: StaticControlTarget, context: readonly CallFrame[]): void => {
      const kind: StaticAnalysisEdgeKind = target.kind;
      if (target.address === undefined) {
        const edgeId = edgeIdFor(nodeId, "unresolved", undefined, override?.id);
        edges.set(edgeId, {
          id: edgeId,
          from: nodeId,
          fromAddress: instruction.address,
          kind: "unresolved",
          indirect: target.indirect ?? false,
          ...(override ? { override: override.id } : {}),
          evidence: sortedUnique([...nodeEvidence, ...(override?.evidence ?? [])]),
          ...(target.explanation ? { explanation: target.explanation } : {}),
        });
        const unresolvedId = `unresolved:${hexAddress(instruction.address)}:${target.kind}${suffix}`;
        unresolved.set(unresolvedId, {
          id: unresolvedId,
          address: instruction.address,
          kind,
          indirect: target.indirect ?? false,
          reason: target.explanation ?? "The control-flow target is unresolved.",
          evidence: nodeEvidence,
        });
        return;
      }
      const targetEvidence = sortedUnique([...nodeEvidence, ...(override?.evidence ?? [])]);
      enqueue({
        address: target.address,
        state: outgoingState,
        context,
        entryPoint: item.entryPoint,
        evidence: targetEvidence,
        path,
        edgeKind: kind,
        predecessor: nodeId,
        indirect: target.indirect,
        override: override?.id,
        explanation: target.explanation,
      });
      if (kind === "call" || kind === "interrupt") {
        const functionId = `function:${hexAddress(target.address)}${executionSuffix(target.address, outgoingState)}`;
        if (!functions.has(functionId)) {
          functions.set(
            functionId,
            withEvidencePath(
              {
                id: functionId,
                address: target.address,
                source: kind === "call" ? "call" : "interrupt",
                evidence: targetEvidence,
                evidencePredecessor: nodeId,
              },
              path,
            ),
          );
        }
      }
    };

    for (const target of controlTargets) {
      if (target.kind === "call") {
        const nextContext = [
          ...item.context,
          {
            callSite: instruction.address,
            returnAddress: fallthroughAddress,
            executionContext: executionSuffix(instruction.address, incomingState),
          },
        ];
        if (nextContext.length > maxCallDepth) {
          // Keep exploring the callee with bounded history. Older return frames are lost,
          // so a drained worklist still reports incomplete caller/return precision.
          addIncomplete({
            kind: "call-context-limit",
            address: instruction.address,
            limit: maxCallDepth,
            message: `Call context at $${hexAddress(instruction.address)} exceeds depth ${maxCallDepth}; exploration continues with older call history discarded.`,
          });
          scheduleTarget(target, maxCallDepth === 0 ? [] : nextContext.slice(-maxCallDepth));
        } else {
          scheduleTarget(target, nextContext);
        }
      } else {
        scheduleTarget(target, item.context);
      }
    }

    if (instruction.flow.kind === "return") {
      const frame = item.context.at(-1);
      if (frame) {
        enqueue({
          address: frame.returnAddress,
          state: outgoingState,
          context: item.context.slice(0, -1),
          entryPoint: item.entryPoint,
          evidence: nodeEvidence,
          path,
          edgeKind: "return",
          predecessor: nodeId,
        });
      }
    } else if (instruction.flow.fallthrough) {
      enqueue({
        address: fallthroughAddress,
        state: outgoingState,
        context: item.context,
        entryPoint: item.entryPoint,
        evidence: nodeEvidence,
        path,
        edgeKind: "fallthrough",
        predecessor: nodeId,
      });
    }
  }

  options.onProgress?.({
    processedWorkItems,
    queuedWorkItems: queue.length,
    instructions: nodes.size,
  });

  const reachedBytes = ownership.reachedBytes();
  const sortedNodes = [...nodes.values()].toSorted(
    (left, right) => left.address - right.address || compareText(left.id, right.id),
  );
  const sortedFunctions = [...functions.values()].toSorted(
    (left, right) => left.address - right.address || compareText(left.id, right.id),
  );
  const result: StaticAnalysisResult<State> = {
    status: incompleteReasons.size === 0 ? "complete" : "incomplete",
    nodes: sortedNodes,
    edges: [...edges.values()].toSorted(
      (left, right) => left.fromAddress - right.fromAddress || compareText(left.id, right.id),
    ),
    functions: sortedFunctions,
    conflicts: [...conflicts.values()].toSorted(
      (left, right) => left.address - right.address || compareText(left.id, right.id),
    ),
    unresolved: [...unresolved.values()].toSorted(
      (left, right) => left.address - right.address || compareText(left.id, right.id),
    ),
    coverage: {
      instructionCount: sortedNodes.length,
      functionCount: sortedFunctions.length,
      reachedBytes,
      totalBytes: adapter.backingSize,
      reachedPercent:
        adapter.backingSize === 0
          ? 0
          : Number(((reachedBytes / adapter.backingSize) * 100).toFixed(6)),
    },
    incompleteReasons: [...incompleteReasons.values()].toSorted(
      (left, right) => left.address - right.address || compareText(left.kind, right.kind),
    ),
    processedWorkItems,
  };
  // No publication consumer needs the join indexes or a capped frontier. Release those large
  // containers before projecting the result into native storage records.
  states.clear();
  nodes.clear();
  edges.clear();
  functions.clear();
  conflicts.clear();
  unresolved.clear();
  queue.clear();
  return result;
};
