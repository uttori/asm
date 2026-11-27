import {
  incrementInternalCounter,
  recordSyntaxBoundary,
  recordInternalCounterPeak,
} from "../internal-instrumentation.js";
import type {
  CaptureNode,
  ConditionalBranch,
  ConditionalBranchNode,
  ExecutableNode,
  LoopNode,
} from "../ir/assembly-tree.js";
import { setCommandKind, type NormalizedCommand } from "../ir/normalized-command.js";
import type { SourcedCommand } from "./command-text-service.js";
import { OccurrenceSyntaxCache } from "./occurrence-syntax-cache.js";

/** Parsed executable tree for one source file or include block. */
export type ProgramModel = {
  /** Absolute path of the file that owns the model. */
  sourceFile: string;
  /** One-based line where parsing began for incremental models. */
  startLine: number;
  /** Top-level executable nodes in source order. */
  nodes: ExecutableNode[];
  /** Original input, including comments/continuations; syntax never stores bound values. */
  sourceText?: string;
  /** Optional grammar identity string when the host tracks profile revisions. */
  grammarIdentity?: string;
};

/** Include subtree embedding parsed commands from one resolved file. */
export type IncludeProgramNode = {
  /** Discriminator marking an include-shaped program fragment. */
  type: "include";
  /** Resolved absolute path of the included file. */
  file: string;
  /** Executable nodes parsed from the included file body. */
  commands: ExecutableNode[];
};

/** Mutable parser stacks while incrementally extending a program model. */
export type IncrementalProgramParseState = {
  /** Completed or in-progress root nodes awaiting closure checks. */
  roots: ExecutableNode[];
  /** Active loop frames opened but not yet closed. */
  loopStack: LoopNode[];
  /** Active conditional branch frames for if/elseif parsing. */
  ifStack: ConditionalBranchNode[];
  /** Flattened branch stack mirroring nested if structure. */
  branchStack: ConditionalBranch[];
  /** Capture frames own parser routing; values and execution bindings remain outside the AST. */
  captures: { node: CaptureNode; loopDepth: number; branchDepth: number }[];
};

/** Host callbacks supplying preprocessing and loop-node construction during parsing. */
export type ProgramModelBuilderHost = {
  /** Current file path used for sourced command attribution. */
  currentFile: string;
  /** Current one-based line used when synthesizing nodes. */
  currentLine: number;
  /** Per-pass cache of parsed executable trees keyed by source identity. */
  passProgramCache: Map<string, ExecutableNode[]>;
  /** Optional grammar identity for cache keys and trace attribution. */
  grammarIdentity?(): string;
  /** Raw-source hits may skip preprocessing only when no incremental statement is buffered. */
  sourceBufferEmpty?(): boolean;
  /** Split and preprocess a block of raw source into command strings. */
  preprocessBlockCommands(source: string): string[];
  /** Split inline command chains after block preprocessing. */
  splitInlineCommands(commands: string[]): string[];
  /** Preprocess a block while retaining per-line source provenance. */
  preprocessSourcedBlockCommands(source: string): SourcedCommand[];
  /** Split inline chains on sourced command records. */
  splitSourcedInlineCommands(commands: SourcedCommand[]): SourcedCommand[];
  /** Build a normalized loop header command node with optional physical text. */
  createLoopCommandNode(
    command: string,
    sourceFile?: string,
    sourceLine?: number,
    physical?: string,
  ): NormalizedCommand;
  /** Decide whether endif closes the innermost while/for instead of the active if. */
  shouldEndifCloseInnermostWhile(
    loopType?: "for" | "while",
    loopStartLine?: number,
    ifStartLine?: number,
  ): boolean;
};

/** Returns the top stack element without mutating the stack. */
function stackTop<T>(stack: readonly T[]): T | undefined {
  const topIndex = stack.length - 1;
  return topIndex >= 0 ? stack[topIndex] : undefined;
}

/**
 * Builds reusable program models from command streams.
 */
export class ProgramModelBuilder {
  private readonly identities = new OccurrenceSyntaxCache<string>();
  private nextProgramId = 0;

  /** Release the lookup index together with the public program values at snapshot end/disposal. */
  clearCache(): void {
    this.identities.clear();
    this.host.passProgramCache.clear();
    this.nextProgramId = 0;
  }

  constructor(readonly host: ProgramModelBuilderHost) {}

  /**
   * Creates an incremental parser state for line-by-line assembly.
   * @returns The parser state.
   */
  createIncrementalParseState(): IncrementalProgramParseState {
    return {
      roots: [],
      loopStack: [],
      ifStack: [],
      branchStack: [],
      captures: [],
    };
  }

  /**
   * Resets an incremental parser state in place.
   * @param state The parser state.
   */
  resetIncrementalParseState(state: IncrementalProgramParseState): void {
    state.roots.length = 0;
    state.loopStack.length = 0;
    state.ifStack.length = 0;
    state.branchStack.length = 0;
    state.captures.length = 0;
  }

  /**
   * Builds a program model from raw source text.
   * @param source The source block to parse.
   * @param [sourceFile] Optional source file override.
   * @param [startLine] Optional starting line number.
   * @returns The parsed program model.
   */
  buildProgramModel(
    source: string,
    sourceFile = this.host.currentFile,
    startLine = 0,
    sourceKind: "physical" | "generated" = "physical",
  ): ProgramModel {
    const grammar = this.host.grammarIdentity?.() ?? "";
    const reusableSource = this.host.sourceBufferEmpty?.() ?? false;
    const family = `source:${sourceKind}`;
    const cachedId = reusableSource
      ? this.identities.get(grammar, sourceFile, startLine, family, source)
      : undefined;
    const cached = cachedId === undefined ? undefined : this.host.passProgramCache.get(cachedId);
    if (cached) {
      incrementInternalCounter("passProgramCacheHits");
      return {
        sourceFile,
        startLine,
        sourceText: source,
        grammarIdentity: this.host.grammarIdentity?.(),
        nodes: cached,
      };
    }
    const commands = this.host.splitSourcedInlineCommands(
      this.host.preprocessSourcedBlockCommands(source),
    );
    // Start offsets of each "\n"-separated line; line `n` spans to lineStarts[n + 1] - 1.
    const lineStarts = [0];
    for (
      let offset = source.indexOf("\n");
      offset !== -1;
      offset = source.indexOf("\n", offset + 1)
    ) {
      lineStarts.push(offset + 1);
    }
    let nextLine = lineStarts.length;
    for (let index = commands.length - 1; index >= 0; index--) {
      const current = commands[index];
      if (commands[index + 1]?.line > current.line) {
        nextLine = commands[index + 1].line;
      }
      const first = Math.max(0, current.line);
      // Array#slice semantics: a negative end counts back from the last line.
      const end =
        nextLine < 0
          ? Math.max(0, lineStarts.length + nextLine)
          : Math.min(nextLine, lineStarts.length);
      current.physical =
        first < end
          ? source.slice(
              lineStarts[first],
              end < lineStarts.length ? lineStarts[end] - 1 : source.length,
            )
          : "";
    }
    return {
      sourceFile,
      startLine,
      sourceText: source,
      grammarIdentity: this.host.grammarIdentity?.(),
      // An unfinished streaming statement changes the meaning of the next input block. Only
      // complete, buffer-independent source can bypass preprocessing on a later stage.
      nodes:
        reusableSource && this.host.sourceBufferEmpty?.()
          ? this.getOrBuildCachedProgram(source, family, sourceFile, startLine, () =>
              this.parseCommandStreamToNodes(commands, sourceFile, startLine, sourceKind),
            )
          : this.getOrBuildPassProgram(commands, sourceFile, startLine, sourceKind),
    };
  }

  /**
   * Creates a typed include node from a source file body.
   * @param file The include file name.
   * @param source The include source content.
   * @returns The include node.
   */
  createIncludeNode(file: string, source: string): IncludeProgramNode {
    const program = this.buildProgramModel(source, file, 0);
    return { type: "include", file, commands: program.nodes };
  }

  /**
   * Returns cached executable nodes for a command stream.
   * @param commands The command stream.
   * @param [sourceFile] Optional source file override.
   * @param [startLine] Optional starting line number.
   * @returns The cached or parsed nodes.
   */
  getOrBuildPassProgram(
    commands: Array<string | SourcedCommand>,
    sourceFile = this.host.currentFile,
    startLine = this.host.currentLine,
    sourceKind: "physical" | "generated" = "physical",
  ): ExecutableNode[] {
    // Tagged, length-prefixed encoding distinguishes sourced commands, physical spelling and
    // embedded separators. Most complete-source calls use the original source string directly
    // and never build this key.
    let stream = "";
    for (const command of commands) {
      if (typeof command === "string") {
        stream += `s${command.length}:${command}`;
        continue;
      }
      stream += `c${command.line}:${command.text.length}:${command.text}`;
      stream +=
        command.physical === undefined ? "n" : `p${command.physical.length}:${command.physical}`;
    }
    return this.getOrBuildCachedProgram(
      stream,
      `commands:${sourceKind}`,
      sourceFile,
      startLine,
      () => this.parseCommandStreamToNodes(commands, sourceFile, startLine, sourceKind),
    );
  }

  /** Index text separately from short public cache identities; never retain a second joined source copy. */
  private getOrBuildCachedProgram(
    text: string,
    family: string,
    file: string,
    line: number,
    build: () => ExecutableNode[],
  ): ExecutableNode[] {
    const grammar = this.host.grammarIdentity?.() ?? "";
    let id = this.identities.get(grammar, file, line, family, text);
    const cached = id === undefined ? undefined : this.host.passProgramCache.get(id);
    if (cached) {
      incrementInternalCounter("passProgramCacheHits");
      return cached;
    }
    incrementInternalCounter("passProgramCacheMisses");
    recordSyntaxBoundary("source-cache-miss");
    const nodes = build();
    if (id === undefined) {
      id = `program:${this.nextProgramId++}`;
      this.identities.set(grammar, file, line, family, text, id);
    }
    this.host.passProgramCache.set(id, nodes);
    recordInternalCounterPeak("passProgramCachePeakSize", this.host.passProgramCache.size);
    return nodes;
  }

  /**
   * Consumes one raw command into an incremental parse state and returns newly
   * completed top-level executable nodes.
   * @param state The parser state.
   * @param rawCommand The raw command to consume.
   * @param [sourceFile] Optional source file override.
   * @param [sourceLine] Optional source line override.
   * @returns Newly completed top-level nodes.
   */
  consumeIncrementalCommand(
    state: IncrementalProgramParseState,
    rawCommand: string,
    sourceFile = this.host.currentFile,
    sourceLine = this.host.currentLine,
    normalized?: NormalizedCommand,
  ): ExecutableNode[] {
    if (!normalized) {
      recordSyntaxBoundary("generated-fragment-parse");
    }
    this.consumeCommandIntoState(state, rawCommand, sourceFile, sourceLine, normalized);
    return this.drainCompletedRoots(state);
  }

  /**
   * Parses a flat command stream into nested executable nodes.
   * @param commands The command stream.
   * @param [sourceFile] Optional source file override.
   * @param [startLine] Optional starting line number.
   * @returns The executable nodes.
   */
  parseCommandStreamToNodes(
    commands: Array<string | SourcedCommand>,
    sourceFile = this.host.currentFile,
    startLine = this.host.currentLine,
    sourceKind: "physical" | "generated" = "physical",
  ): ExecutableNode[] {
    recordSyntaxBoundary(
      sourceKind === "physical" ? "physical-source-parse" : "generated-fragment-parse",
    );
    const state = this.createIncrementalParseState();
    for (let index = 0; index < commands.length; index++) {
      const command = commands[index];
      const text = typeof command === "string" ? command : command.text;
      const sourceLine = typeof command === "string" ? startLine + index : startLine + command.line;
      const normalized =
        typeof command === "string"
          ? undefined
          : this.host.createLoopCommandNode(text, sourceFile, sourceLine, command.physical);
      this.consumeCommandIntoState(state, text, sourceFile, sourceLine, normalized);
    }

    return state.roots;
  }

  /**
   * Pushes to current.
   * @param state The state.
   * @param node The node.
   */
  pushToCurrent(state: IncrementalProgramParseState, node: ExecutableNode): void {
    const capture = stackTop(state.captures);
    if (
      capture &&
      state.branchStack.length <= capture.branchDepth &&
      state.loopStack.length <= capture.loopDepth
    ) {
      capture.node.commands.push(node);
      return;
    }
    const currentBranch = stackTop(state.branchStack);
    const currentLoop = stackTop(state.loopStack);
    if (currentBranch && currentLoop) {
      if (currentLoop.startLine >= currentBranch.startLine) {
        currentLoop.commands.push(node);
      } else {
        currentBranch.commands.push(node);
      }
      return;
    }
    if (currentBranch) {
      currentBranch.commands.push(node);
      return;
    }
    if (currentLoop) {
      currentLoop.commands.push(node);
      return;
    }
    state.roots.push(node);
  }

  /**
   * Consumes command into state.
   * @param state The state.
   * @param rawCommand The raw command.
   * @param sourceFile The source file.
   * @param sourceLine The source line.
   */
  consumeCommandIntoState(
    state: IncrementalProgramParseState,
    rawCommand: string,
    sourceFile: string,
    sourceLine: number,
    normalized?: NormalizedCommand,
  ): void {
    // Expanded templates may already own parsed syntax and occurrence provenance.
    const command =
      normalized ?? this.host.createLoopCommandNode(rawCommand, sourceFile, sourceLine);
    const keyword = command.keyword.toLowerCase();

    const capture = stackTop(state.captures);
    if (capture) {
      const kind = capture.node.captureKind;
      const closing = keyword === `end${kind.toLowerCase()}`;
      if (closing) {
        capture.node.footer = command;
        capture.node.endLine = command.source.line;
        state.captures.pop();
        return;
      }
      if (
        kind === "macro" ||
        kind === "function" ||
        kind === "dataStructs" ||
        kind === "dataType"
      ) {
        // Macro/control-looking table rows remain syntax until the owning declaration selects them.
        if (kind === "macro") {
          setCommandKind(command, "macroDefinitionOrInvoke");
        }
        if (kind === "function") {
          setCommandKind(command, "functionDefinition");
        }
        if (kind === "dataStructs") {
          setCommandKind(command, "structCommand");
        }
        capture.node.commands.push(command);
        if (kind === "function" && !command.command.trimEnd().endsWith("\\")) {
          capture.node.endLine = command.source.line;
          state.captures.pop();
        }
        return;
      }
    }
    const functionSource = command.parsed.labelSplit?.trailing ?? command.command;
    let captureKind: CaptureNode["captureKind"] | undefined;
    if (keyword === "macro") {
      captureKind = "macro";
    } else if (keyword === "struct") {
      captureKind = "struct";
    } else if (keyword === "datatype") {
      captureKind = "dataType";
    } else if (keyword === "datastructs") {
      captureKind = "dataStructs";
    } else if (functionSource.toLowerCase().startsWith("function")) {
      captureKind = "function";
    }
    if (captureKind) {
      const node: CaptureNode = {
        type: "capture",
        captureKind,
        header: command,
        commands: [],
        startLine: command.source.line,
      };
      this.pushToCurrent(state, node);
      if (captureKind === "function") {
        setCommandKind(command, "functionDefinition");
      }
      if (captureKind === "function" && !functionSource.trimEnd().endsWith("\\")) {
        node.endLine = command.source.line;
      } else {
        state.captures.push({
          node,
          loopDepth: state.loopStack.length,
          branchDepth: state.branchStack.length,
        });
      }
      return;
    }

    if (keyword === "for" || keyword === "while") {
      const loopNode: LoopNode = {
        type: keyword,
        header: command,
        conditionNode:
          keyword === "while"
            ? command.parsed.condition?.expression
            : command.parsed.forLoop?.range,
        variable: command.parsed.forLoop?.variable,
        rangeNode: command.parsed.forLoop?.range,
        startExpression: command.parsed.forLoop?.start,
        endExpression: command.parsed.forLoop?.end,
        commands: [],
        startLine: command.source.line,
      };
      this.pushToCurrent(state, loopNode);
      state.loopStack.push(loopNode);
      return;
    }

    if (keyword === "endfor" || keyword === "endwhile") {
      const loopNode = state.loopStack.pop();
      if (loopNode) {
        loopNode.endLine = command.source.line;
      }
      return;
    }

    if (keyword === "if") {
      const branch: ConditionalBranch = {
        kind: "if",
        header: command,
        conditionNode: command.parsed.condition?.expression,
        commands: [],
        startLine: command.source.line,
      };
      const conditionalNode: ConditionalBranchNode = {
        type: "if",
        header: command,
        branches: [branch],
        startLine: command.source.line,
      };
      this.pushToCurrent(state, conditionalNode);
      state.ifStack.push(conditionalNode);
      state.branchStack.push(branch);
      return;
    }

    if (keyword === "elseif" || keyword === "else") {
      const currentIf = stackTop(state.ifStack);
      if (!currentIf) {
        this.pushToCurrent(state, command);
        return;
      }
      if (state.branchStack.length > 0) {
        const closedBranch = state.branchStack.pop();
        if (closedBranch) {
          closedBranch.endLine = command.source.line;
        }
      }
      const branch: ConditionalBranch = {
        kind: keyword,
        header: command,
        conditionNode: keyword === "elseif" ? command.parsed.condition?.expression : undefined,
        commands: [],
        startLine: command.source.line,
      };
      currentIf.branches.push(branch);
      state.branchStack.push(branch);
      return;
    }

    if (keyword === "endif") {
      const currentIf = stackTop(state.ifStack);
      const currentLoop = stackTop(state.loopStack);
      const whileIsInnermost = this.host.shouldEndifCloseInnermostWhile(
        currentLoop?.type,
        currentLoop?.startLine,
        currentIf?.startLine,
      );

      if (whileIsInnermost) {
        const loopNode = state.loopStack.pop();
        if (loopNode) {
          loopNode.endLine = command.source.line;
        }
        return;
      }

      if (state.branchStack.length > 0) {
        const closedBranch = state.branchStack.pop();
        if (closedBranch) {
          closedBranch.endLine = command.source.line;
        }
      }
      if (currentIf) {
        state.ifStack.pop();
        currentIf.endLine = command.source.line;
      }
      return;
    }

    this.pushToCurrent(state, command);
  }

  /** Reports whether an executable node has enough metadata to leave the incremental buffer. */
  isNodeComplete(node: ExecutableNode): boolean {
    if ("source" in node) {
      return true;
    }
    return node.endLine !== undefined;
  }

  /** Moves fully closed root nodes out of the incremental parse state. */
  drainCompletedRoots(state: IncrementalProgramParseState): ExecutableNode[] {
    let completedCount = 0;
    while (
      completedCount < state.roots.length &&
      this.isNodeComplete(state.roots[completedCount])
    ) {
      completedCount++;
    }
    const ready = state.roots.slice(0, completedCount);
    state.roots = state.roots.slice(completedCount);
    return ready;
  }
}
