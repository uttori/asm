import type { SourceMergeStatus } from "@uttori/asm-disassembler/source-project";

/** Retire obsolete editor selections without hiding an active or unvalidated Git merge. */
export function shouldClearSourceCandidate(status: {
  readonly phase: SourceMergeStatus["phase"];
  readonly candidateAccepted: boolean;
  /** True when the candidate's parent differs from the checkout's accepted generation. */
  readonly candidateStale: boolean;
}): boolean {
  if (!["idle", "verified", "checkpoint"].includes(status.phase)) {
    return false;
  }
  return status.candidateStale || (status.candidateAccepted && status.phase !== "checkpoint");
}

/** Cached service/editor state used to render the next action without performing work in the tree. */
export interface SourceWorkflowState {
  /** Current native Git merge phase when known. */
  readonly phase?: SourceMergeStatus["phase"];
  /** Interrupted Apply owns the temporary staging until Abort restores the saved index. */
  readonly restoreStaging?: boolean;
  /** Working tree differs from the last validated checkout state. */
  readonly dirty?: boolean;
  /** Analysis artifacts are ready for regeneration preview. */
  readonly analysisReady?: boolean;
  /** Human-readable blocker when analysis is not ready. */
  readonly analysisReason?: string;
  /** Catalog metadata is ready for regeneration preview. */
  readonly catalogReady?: boolean;
  /** Human-readable blocker when the catalog is not ready. */
  readonly catalogReason?: string;
  /** Unstaged edits remain outside the staged merge candidate. */
  readonly unstaged?: boolean;
  /** Drafts must be saved before validating Git's staged merge. */
  readonly unsaved?: boolean;
  /** A regeneration candidate exists in the worktree. */
  readonly candidate?: boolean;
  /** The latest candidate was previewed successfully. */
  readonly previewed?: boolean;
  /** Count of merge conflicts blocking integration. */
  readonly conflicts?: number;
  /** Active long-running operation label, when busy. */
  readonly busy?: string;
}

/** A step without a command explains a prerequisite; it cannot accidentally launch out-of-order work. */
export interface SourceWorkflowStep {
  /** Primary step title shown in the workflow tree. */
  readonly label: string;
  /** Supporting detail explaining prerequisites or outcomes. */
  readonly description: string;
  /** VS Code command id launched when the step is activated. */
  readonly command?: string;
  /** Exactly one step is the recommended next action, including a busy/recovery explanation. */
  readonly current?: boolean;
}

/** Published Home / status-bar / command-enablement projection of the legal workflow. */
export type SourceHealthKind =
  | "idle"
  | "needs-catalog"
  | "needs-analysis"
  | "needs-prepare"
  | "needs-preview"
  | "ready-to-apply"
  | "merging"
  | "finish"
  | "diverged"
  | "busy";

/** A recovery command that remains legal for the current source phase. */
export type SourceEscape = {
  /** Palette command that remains legal for this phase. */
  command: "asm.source.abort" | "asm.source.discard" | "asm.source.clean" | "workbench.view.scm";
  /** Button label shown on Home and in the recovery banner. */
  label: string;
};

/** Legal Next command projected from the current workflow step. */
export type SourceNextCommand = {
  /** Palette command id. */
  command: string;
  /** Workflow step title shown as Next. */
  title: string;
};

/** Compact health for Home, the status bar, and palette enablement. */
export type SourceHealth = {
  /** Enablement key published as `uttori.sourcePhase`. */
  kind: SourceHealthKind;
  /** Short status title, usually the current workflow step. */
  label: string;
  /** Plain-language reason agents and humans can act on. */
  reason: string;
  /** Legal Next command when one exists; omitted while busy. */
  next?: SourceNextCommand;
  /** Abort, discard, clean, or SCM exits that remain legal. */
  escapes: SourceEscape[];
};

const HEALTH_BY_COMMAND: Record<string, SourceHealthKind> = {
  "asm.source.catalog": "needs-catalog",
  "asm.source.analyze": "needs-analysis",
  "asm.source.prepare": "needs-prepare",
  "asm.source.preview": "needs-preview",
  "asm.source.apply": "ready-to-apply",
  "asm.source.finish": "finish",
  "workbench.view.scm": "merging",
};

/** Collect recovery commands that already appear in the legal workflow. */
function workflowEscapes(workflow: readonly SourceWorkflowStep[]): SourceEscape[] {
  const commands = new Set(
    workflow.map((step) => step.command).filter((command): command is string => Boolean(command)),
  );
  const escapes: SourceEscape[] = [];
  if (commands.has("asm.source.abort")) {
    escapes.push({ command: "asm.source.abort", label: "Abort merge" });
  }
  if (commands.has("asm.source.discard")) {
    escapes.push({ command: "asm.source.discard", label: "Discard candidate" });
  }
  if (commands.has("asm.source.clean")) {
    escapes.push({ command: "asm.source.clean", label: "Clean leftover files" });
  }
  if (commands.has("workbench.view.scm")) {
    escapes.push({ command: "workbench.view.scm", label: "Open Source Control" });
  }
  return escapes;
}

/**
 * Projects legal workflow steps into a single health record.
 * Busy work hides Next so a second mutation cannot start while one is running.
 */
export function sourceHealth(
  workflow: readonly SourceWorkflowStep[],
  options: { busy?: string; phase?: SourceMergeStatus["phase"] } = {},
): SourceHealth {
  const next = workflow.find((step) => step.current);
  const escapes = workflowEscapes(workflow);
  if (options.busy) {
    return {
      kind: "busy",
      label: "Working",
      reason: options.busy,
      escapes: escapes.filter((escape) => escape.command === "asm.source.abort"),
    };
  }
  if (options.phase === "diverged") {
    return {
      kind: "diverged",
      label: next?.label ?? "Diverged",
      reason: next?.description ?? "HEAD moved during merge. Abort or finish in Source Control.",
      next: next?.command ? { command: next.command, title: next.label } : undefined,
      escapes,
    };
  }
  if (options.phase === "merging") {
    if (next?.command === "asm.source.finish") {
      return {
        kind: "finish",
        label: next.label,
        reason: next.description,
        next: { command: next.command, title: next.label },
        escapes,
      };
    }
    return {
      kind: "merging",
      label: next?.label ?? "Merge in progress",
      reason: next?.description ?? "Resolve conflicts, then finish.",
      next: next?.command ? { command: next.command, title: next.label } : undefined,
      escapes,
    };
  }
  if (!next) {
    return { kind: "idle", label: "Idle", reason: "Select a Git source project.", escapes };
  }
  return {
    kind: HEALTH_BY_COMMAND[next.command ?? ""] ?? "idle",
    label: next.label,
    reason: next.description,
    next: next.command
      ? {
          command: next.command,
          title: next.command === "asm.source.regenerate" ? "Regenerate" : next.label,
        }
      : undefined,
    escapes,
  };
}

/** Native Git remains authoritative. Building edited source is independent of this regeneration sequence. */
export function sourceWorkflow(state: SourceWorkflowState): SourceWorkflowStep[] {
  if (state.busy) {
    return [
      {
        label: `Working · ${state.busy}`,
        description: "Wait for this operation to finish.",
        current: true,
      },
    ];
  }
  if (state.phase === "diverged") {
    return [
      {
        label: "Inspect Regeneration Recovery in Source Control",
        description:
          "Git changed outside the active merge. Inspect the branch and merge state before continuing.",
        command: "workbench.view.scm",
        current: true,
      },
    ];
  }
  if (state.phase === "merging") {
    const conflicts = state.conflicts ?? 0;
    const ready = conflicts === 0 && state.unstaged === false && !state.unsaved;
    return [
      {
        label: "Resolve and Stage Merge Changes",
        description: `${conflicts} unresolved conflicts. Save editors and stage the intended result in Source Control.`,
        command: "workbench.view.scm",
        current: !ready,
      },
      {
        label: "Validate and Finish Regeneration",
        description: "Builds the staged merge, validates it, and creates the merge commit.",
        command: ready ? "asm.source.finish" : undefined,
        current: ready,
      },
      {
        label: "Abort Regeneration",
        description: "Return to the saved checkpoint.",
        command: "asm.source.abort",
      },
    ];
  }
  if (state.phase === "committed") {
    return [
      {
        label: "Validate Committed Regeneration",
        description: "Validate the already committed merge before using it.",
        command: "asm.source.finish",
        current: true,
      },
    ];
  }
  if (state.restoreStaging) {
    return [
      {
        label: "Restore Staging",
        description:
          "Apply stopped before the merge started. Restore your original staging before retrying.",
        command: "asm.source.abort",
        current: true,
      },
    ];
  }
  const steps: SourceWorkflowStep[] = [];
  // Abort or a stopped pre-merge operation leaves a checkpoint journal without MERGE_HEAD.
  // It resumes through the ordinary preview/apply sequence; it is not a diverged Git branch.
  if (!state.candidate) {
    // Retained imports can precede adoption of the Git catalog. Reconcile identities explicitly;
    // refreshing status must never silently edit a tracked file or imply new source was generated.
    if (state.catalogReady === false) {
      return [
        {
          label: "Refresh Capture Catalog",
          description:
            state.catalogReason ?? "Record retained capture identities, then analyze and prepare.",
          command: "asm.source.catalog",
          current: true,
        },
      ];
    }
    steps.push({
      label: state.analysisReady === false ? "Regenerate" : "Ready to Build",
      description:
        state.analysisReason ??
        "Build saved source, or regenerate and review changes to evidence or research.",
      command: "asm.source.regenerate",
      current: true,
    });
    return steps;
  }
  steps.push({
    label: "Review Generation",
    description: "Show file diffs for the proposed merge before applying or committing it.",
    command: "asm.source.preview",
    current: !state.previewed,
  });
  if (!state.previewed) {
    steps.push({
      label: "Apply · review required",
      description: "Review the generated and saved file changes first.",
    });
  } else if (state.unsaved || (state.dirty && (state.conflicts ?? 0) > 0)) {
    steps.push({
      label: state.unsaved
        ? "Save Changes and Review Again"
        : "Commit a Checkpoint to Resolve Conflicts",
      description:
        "Save editor changes before Apply. A conflicting merge with saved edits needs a checkpoint.",
      command: state.unsaved ? undefined : "workbench.view.scm",
      current: true,
    });
  } else {
    steps.push({
      label: "Apply Reviewed Generation",
      description:
        "Apply builds and commits saved source and regenerated files together. Resolve and stage conflicts before choosing Finish.",
      command: "asm.source.apply",
      current: true,
    });
  }
  steps.push({
    label: "Discard Candidate",
    description: "Release this candidate without changing source.",
    command: "asm.source.discard",
  });
  return steps;
}
