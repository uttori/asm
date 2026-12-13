/**
 * Converts core analysis snapshots and current source text into LSP response payloads.
 * File arguments are filesystem paths; protocol positions/ranges use zero-based UTF-16 columns.
 * Providers repair normalized analysis spans against raw editor text without rebuilding the index.
 */
import fs from "node:fs";
import path from "node:path";

import {
  CompletionItem,
  CompletionItemKind,
  Hover,
  MarkupKind,
  Position,
  Range,
  SignatureHelp,
  SignatureInformation,
} from "vscode-languageserver";

import type {
  AssemblySymbolDefinition,
  AssemblySymbolKind,
  AssemblySymbolReference,
  InstructionDescriptor,
  ParsedOperand,
} from "#core";
import type { WorkspaceIndex } from "#core/tooling";

import { assetCallOnLine, assetLineAt } from "../asset-language.js";
import {
  findInstruction,
  findDirectiveInCatalog,
  findDirectiveOperand,
  buildCompletionEntries,
  renderInstructionDocs,
  renderDirectiveDocs,
  renderExpressionFunctionDocs,
  locationRange,
  resolveDefinition,
} from "../core.js";
import {
  assetCallAt,
  assetOption,
  assetSpanContains,
  resolveIncludeTarget,
  cursorWord,
  wordAt,
  cursorReference,
  splitLines,
  cursorSymbol,
  symbolsMatchingWord,
} from "./spans.js";

/**
 * Builds hover documentation for the token at a position.
 * @param index The workspace index.
 * @param file The absolute file path.
 * @param position The cursor position.
 * @param text The full document text.
 * @returns The hover, or null when nothing is documented.
 * @see https://microsoft.github.io/language-server-protocol/specifications/lsp/3.18/specification/#hover-request-leftwards_arrow_with_hook
 */
export function hoverFor(
  index: WorkspaceIndex,
  file: string,
  position: Position,
  text: string,
): Hover | null {
  const assetCall = assetCallAt(text, position);
  if (
    assetCall &&
    position.character >= assetCall.span.start &&
    position.character <= assetCall.span.end
  ) {
    const registered = index.environment.getAssetFormat(assetCall.format.value, index.target);
    const displayPath = assetCall.path.value.replace(/`/g, "\\`");
    const selectedOutput = assetOption(assetCall.options, "output");
    const outputName = selectedOutput?.kind === "string" ? selectedOutput.value : "primary";
    if (assetSpanContains(assetCall.path, position.character)) {
      const resolved = resolveIncludeTarget(index, file, assetCall.path.value);
      if (!resolved) {
        return markdownHover(
          `Asset \`${displayPath}\` is missing. Build Binary will report its diagnostic.`,
        );
      }
      let size: number;
      try {
        size = fs.statSync(resolved).size;
      } catch {
        return markdownHover(
          `Asset \`${displayPath}\` changed or is unreadable. Build Binary will report its diagnostic.`,
        );
      }
      return markdownHover(
        `Asset \`${displayPath}\` · ${size.toLocaleString()} source bytes · format \`${registered?.id ?? assetCall.format.value}\` · output \`${outputName}\`. Encoded size is resolved by Build Binary or an explicit preview.`,
      );
    }
    if (assetSpanContains(assetCall.format, position.character)) {
      if (!registered) {
        return markdownHover(
          `Asset format \`${assetCall.format.value}\` is unavailable for \`${index.target}\`.`,
        );
      }
      return markdownHover(
        `Asset format \`${registered.id}\` (v${registered.version}). Source: \`${displayPath}\`. Output: \`${outputName}\`.`,
      );
    }
  }
  const line = splitLines(text)[position.line] ?? "";
  const occurrence = instructionAt(index, file, position, line);
  const catalog = {
    getInstructionCatalog: (name: string) => index.toolingCatalog.getInstructions(name),
  };
  let descriptor: InstructionDescriptor | undefined;
  if (occurrence) {
    // Prefer exact plugin spellings before removing a source width suffix.
    const architecture = occurrence.architecture ?? index.architecture;
    descriptor = findInstruction(occurrence.name, architecture, catalog);
    if (!descriptor && /\.[bdlw]$/i.test(occurrence.name)) {
      descriptor = findInstruction(occurrence.name.slice(0, -2), architecture, catalog);
    }
    const range = occurrence.location.range;
    if (descriptor && range && position.character < range.end.character) {
      const processor = index.environment.getArchitecture(architecture);
      return markdownHover(renderInstructionDocs(descriptor, processor?.displayName));
    }
  }

  const word = cursorWord(index, file, position) ?? wordAt(text, position);
  const reference = cursorReference(index, file, position, word);
  if (reference) {
    const definitions = resolveDefinition(reference, index.getSymbolsNamed(reference.name));
    if (definitions.length > 0) {
      return markdownHover(renderSymbolDocs(index, definitions[0]));
    }
  }

  if (!occurrence && word && line) {
    const operand = findDirectiveOperand(
      line,
      word,
      index.directiveCatalog,
      index.directivePrefixes,
    );
    if (operand) {
      return markdownHover(renderDirectiveDocs(operand));
    }
  }

  const symbol = cursorSymbol(index, file, position, word);
  if (symbol) {
    return markdownHover(renderSymbolDocs(index, symbol));
  }

  if (word) {
    // Unindexed or partially edited statements can still use the workspace catalog.
    if (!occurrence) {
      const instruction = findInstruction(word, index.architecture, catalog);
      if (instruction) {
        return markdownHover(renderInstructionDocs(instruction));
      }
      const directive = findDirectiveInCatalog(
        word,
        index.directiveCatalog,
        index.directivePrefixes,
      );
      if (directive) {
        return markdownHover(renderDirectiveDocs(directive));
      }
    }
    const expressionFunction = index.toolingCatalog
      .getExpressionFunctions()
      .find(
        (entry) =>
          entry.name.toLowerCase() === word.toLowerCase() ||
          entry.aliases.some((alias) => alias.toLowerCase() === word.toLowerCase()),
      );
    if (expressionFunction) {
      return markdownHover(renderExpressionFunctionDocs(expressionFunction));
    }
  }
  // Resolve real references first. A register should still win over an unrelated global of the same name.
  if (descriptor && occurrence) {
    return instructionOperandHover(index, occurrence, descriptor, line, position);
  }
  const byName = word && symbolsMatchingWord(index, word)[0];
  return byName ? markdownHover(renderSymbolDocs(index, byName)) : null;
}

/** The instruction reference covers only its mnemonic for navigation. Extend it to the last token for hover. */
function instructionAt(
  index: WorkspaceIndex,
  file: string,
  position: Position,
  line: string,
): AssemblySymbolReference | undefined {
  return index.getReferences(file).find(({ kind, location, operandEnd, name }) => {
    if (kind !== "instruction" || location.line !== position.line || !location.range) {
      return false;
    }
    const { start, end } = location.range;
    // The worker snapshot can lag behind an edit. Reject offsets that now point at another mnemonic.
    return (
      position.character >= start.character &&
      position.character < (operandEnd ?? end.character) &&
      line.slice(start.character, end.character) === name
    );
  });
}

/** Parse just the hovered operand list. Keep register and literal help out of the symbol/rename index. */
function instructionOperandHover(
  index: WorkspaceIndex,
  occurrence: AssemblySymbolReference,
  descriptor: InstructionDescriptor,
  line: string,
  position: Position,
): Hover | null {
  const range = occurrence.location.range;
  const end = occurrence.operandEnd;
  if (!range || !occurrence.architecture || end === undefined || end > line.length) {
    return null;
  }
  const offset = range.end.character;
  if (!line[position.character]?.trim()) {
    return null;
  }
  const processor = index.environment.getArchitecture(occurrence.architecture);
  if (!processor) {
    return null;
  }
  const text = line.slice(offset, end);
  const parsed = processor.operandGrammar.parse(occurrence.name, text);
  // Defines can expand to several operands. Use the source structure without expanding or evaluating them.
  const first = parsed.operands.at(0);
  const syntax = first?.kind === "template" ? first.structure : parsed;
  const column = position.character - offset;
  const slot = syntax.operands.findIndex(({ span }) => column >= span.start && column < span.end);
  if (slot < 0) {
    return null;
  }
  const operand = syntax.operands[slot];
  if (operand.kind === "invalid" || operand.kind === "template") {
    return null;
  }
  const detail =
    processor.describeOperand?.(descriptor.mnemonic, syntax, slot) ?? operandDescription(operand);
  const docs = [
    `**${descriptor.mnemonic}** · ${processor.displayName}`,
    detail,
    literalValue(operand),
    descriptor.summary,
  ];
  return {
    ...markdownHover(docs.filter(Boolean).join("\n\n")),
    range: Range.create(
      position.line,
      offset + operand.span.start,
      position.line,
      offset + operand.span.end,
    ),
  };
}

/** Show equivalent spellings for unsigned literal operands without evaluating source expressions. */
function literalValue(operand: ParsedOperand): string | undefined {
  let scalar;
  if (operand.kind === "immediate") {
    scalar = operand.value;
  } else if (operand.kind === "memory" && !("kind" in operand.address) && !operand.bit) {
    scalar = operand.address;
  }
  if (scalar?.expression.type !== "literal") {
    return undefined;
  }
  const value = scalar.expression.numericValue;
  if (value === undefined || !Number.isSafeInteger(value) || value < 0) {
    return undefined;
  }
  // Preserve explicit leading zeros so a word address remains distinct from a direct-page offset.
  const digits = Math.min(scalar.width.literalBytes ?? 1, 4) * 2;
  const hex = value.toString(16).toUpperCase().padStart(digits, "0");
  const binary = hex.length <= 2 ? ` · \`%${value.toString(2).padStart(8, "0")}\`` : "";
  return `\`$${hex}\` · \`${value}\`${binary}`;
}

/** Structural help for processors without more specific operand documentation. */
function operandDescription(operand: ParsedOperand): string | undefined {
  if (operand.kind === "immediate") {
    return "Immediate value supplied by the instruction.";
  }
  if (operand.kind === "register") {
    return `Register \`${operand.name.toUpperCase()}\`.`;
  }
  if (operand.kind === "memory") {
    const register = operand.index?.register.toUpperCase();
    if (operand.delimiter !== "none") {
      if (register) {
        const order = operand.index?.position === "inside" ? "before" : "after";
        return `Indirect addressing. Add \`${register}\` ${order} reading the pointer.`;
      }
      return "Indirect addressing through a pointer.";
    }
    if (register) {
      return `Indexed address. Add \`${register}\` to the base address.`;
    }
  }
  return undefined;
}

/**
 * Builds completion items from active tooling and all indexed workspace symbols.
 * Symbol entries are deduplicated by kind/name; this provider does not filter by cursor scope.
 * @param index The workspace index.
 * @returns The completion items.
 * @see https://microsoft.github.io/language-server-protocol/specifications/lsp/3.18/specification/#completion-request-leftwards_arrow_with_hook
 */
export function completionsFor(index: WorkspaceIndex): CompletionItem[] {
  const items: CompletionItem[] = buildCompletionEntries(
    index.architecture,
    { getInstructionCatalog: (name) => index.toolingCatalog.getInstructions(name) },
    index.directiveCatalog,
    index.toolingCatalog.getExpressionFunctions(),
  ).map((entry) => ({
    label: entry.label,
    kind: entry.kind === "expression" ? CompletionItemKind.Function : CompletionItemKind.Keyword,
    detail: entry.detail,
    documentation: { kind: MarkupKind.Markdown, value: entry.documentation },
  }));

  const seen = new Set<string>();
  for (const symbol of index.getAllSymbols()) {
    const key = `${symbol.kind}\u0000${symbol.name}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    items.push({
      label: symbol.name,
      kind: symbolCompletionKind(symbol.kind),
      detail: symbol.containerName ? `${symbol.kind} in ${symbol.containerName}` : symbol.kind,
    });
  }
  return items;
}

/**
 * Complete format IDs, transform IDs, and schema-backed asset option names in a call.
 * @param index Active project index.
 * @param text Open document text.
 * @param position Cursor position.
 * @returns Asset candidates, or null outside a call.
 */
export function assetCompletionsFor(
  index: WorkspaceIndex,
  text: string,
  position: Position,
): CompletionItem[] | null {
  const line = assetLineAt(text, position.line);
  if (!line || !/\bincludeasset\s*\(/i.test(line)) {
    return null;
  }
  const prefix = line.slice(0, position.character);
  const call = assetCallOnLine(line, position.line);
  const inFormat = call && assetSpanContains(call.format, position.character);
  if (inFormat || /\bincludeasset\s*\(\s*["'][^"']*["']\s*,\s*["'][^"']*$/i.test(prefix)) {
    return index.environment.getAssetFormats(index.target).flatMap((format) =>
      [format.id, ...(format.aliases ?? [])].map((label) => ({
        label,
        kind: CompletionItemKind.EnumMember,
        detail: `Asset format · ${format.id} v${format.version}`,
      })),
    );
  }
  if (/\bcompress\s*:\s*["'][^"']*$/i.test(prefix)) {
    return index.environment.getAssetTransforms(index.target).flatMap((transform) =>
      [transform.id, ...(transform.aliases ?? [])].map((label) => ({
        label,
        kind: CompletionItemKind.EnumMember,
        detail: `Lossless transform · ${transform.id} v${transform.version}`,
      })),
    );
  }
  const format = call && index.environment.getAssetFormat(call.format.value, index.target);
  const common = new Map<string, string>([
    ["output", "Selected named output"],
    ["compress", "Lossless transform ID or chain"],
    ["compressOptions", "Single-transform options"],
    ["maxSize", "Maximum emitted bytes"],
  ]);
  for (const [name, descriptor] of Object.entries(format?.optionSchema ?? {})) {
    common.set(name, descriptor.summary);
  }
  return [...common].map(([label, detail]) => ({
    label,
    kind: CompletionItemKind.Property,
    detail,
    insertText: `${label}: `,
  }));
}

/**
 * Builds signature help for the instruction or directive starting the line.
 * @param lineText The current line text up to the cursor.
 * @param index Active target tooling metadata.
 * @returns The signature help, or null.
 * @see https://microsoft.github.io/language-server-protocol/specifications/lsp/3.18/specification/#signature-help-request-leftwards_arrow_with_hook
 */
export function signatureHelpFor(lineText: string, index: WorkspaceIndex): SignatureHelp | null {
  if (/\bincludeasset\s*\(/i.test(lineText)) {
    return {
      signatures: [
        SignatureInformation.create(
          "includeAsset(path, format [, optionName: value ...])",
          "Emit one selected asset output. Compression runs after output selection; maxSize limits final bytes.",
        ),
      ],
      activeSignature: 0,
    };
  }
  const leading = lineText.trim().split(/\s+/)[0];
  if (!leading) {
    return null;
  }

  const instruction = findInstruction(leading, index.architecture, {
    getInstructionCatalog: (name) => index.toolingCatalog.getInstructions(name),
  });
  if (instruction) {
    const signatures = instruction.modes.map((mode) =>
      SignatureInformation.create(
        `${instruction.mnemonic} ${mode.syntax}`.trim(),
        `${mode.mode}${instruction.summary ? ` - ${instruction.summary}` : ""}`,
      ),
    );
    return { signatures, activeSignature: 0 };
  }

  const directive = findDirectiveInCatalog(
    leading,
    index.directiveCatalog,
    index.directivePrefixes,
  );
  if (directive) {
    return {
      signatures: [SignatureInformation.create(directive.syntax, directive.summary)],
      activeSignature: 0,
    };
  }
  return null;
}

/**
 * Renders Markdown documentation for a symbol definition, including comment
 * annotations captured from the source.
 * @param index The workspace index.
 * @param symbol The symbol definition.
 * @returns The Markdown documentation.
 */
export function renderSymbolDocs(index: WorkspaceIndex, symbol: AssemblySymbolDefinition): string {
  const lines = [`**${symbol.name}** - ${symbol.kind}`];
  if (symbol.containerName) {
    lines.push("", `In \`${symbol.containerName}\``);
  }
  if (symbol.relocatable) {
    lines.push(
      "",
      `Section: \`${symbol.relocatable.section} + $${symbol.relocatable.offset.toString(16).toUpperCase()}\` (unlinked)`,
    );
  } else if (symbol.value !== undefined) {
    const value =
      typeof symbol.value === "number"
        ? `$${symbol.value.toString(16).toUpperCase()}`
        : symbol.value;
    lines.push("", `Value: \`${value}\``);
  }
  const annotation = symbolAnnotation(index, symbol);
  if (annotation) {
    // Markdown soft breaks collapse comment lines; hard breaks preserve their source layout.
    lines.push("", annotation.replace(/\n/g, "  \n"));
  }
  lines.push("", `Defined in \`${path.basename(symbol.location.file)}\``);
  return lines.join("\n");
}

/**
 * Collects leading full-line comments and a trailing same-line comment for a
 * symbol definition, JSDoc-style.
 * @param index The workspace index.
 * @param symbol The symbol definition.
 * @returns The combined annotation, if any.
 */
export function symbolAnnotation(
  index: WorkspaceIndex,
  symbol: AssemblySymbolDefinition,
): string | undefined {
  const text = index.getFileText(symbol.location.file);
  if (!text) {
    return undefined;
  }
  const lines = splitLines(text);
  const line = locationRange(symbol.location)?.start.line ?? symbol.location.line;
  const leading: string[] = [];
  for (let previous = line - 1; previous >= 0; previous--) {
    const sourceLine = lines[previous] ?? "";
    if (sourceLine.trim() === "") {
      break;
    }
    if (!/^\s*;/.test(sourceLine)) {
      break;
    }
    leading.unshift(sourceLine.replace(/^\s*;\s?/, "").trimEnd());
  }
  const trailing = lineCommentText(lines[line] ?? "");
  const parts = [...leading];
  if (trailing) {
    parts.push(trailing);
  }
  const joined = parts.join("\n").trim();
  return joined || undefined;
}

/**
 * Returns the trailing `;` comment on a source line, ignoring `;` inside quotes.
 * @param line The source line.
 * @returns The trimmed comment text.
 */
export function lineCommentText(line: string): string | undefined {
  let quote = "";
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if ((char === '"' || char === "'") && line[index - 1] !== "\\") {
      quote = quote === char ? "" : quote || char;
      continue;
    }
    if (!quote && char === ";") {
      const text = line.slice(index + 1).trim();
      return text || undefined;
    }
  }
  return undefined;
}

/**
 * Wraps Markdown text in an LSP hover.
 * @param value The Markdown content.
 * @returns The hover.
 * @see https://microsoft.github.io/language-server-protocol/specifications/lsp/3.18/specification/#hover-request-leftwards_arrow_with_hook
 * @see https://microsoft.github.io/language-server-protocol/specifications/lsp/3.18/specification/#markupcontent
 */
export function markdownHover(value: string): Hover {
  return { contents: { kind: MarkupKind.Markdown, value } };
}

/**
 * Maps a symbol kind to a completion item kind.
 * @param kind The symbol kind.
 * @returns The completion item kind.
 * @see https://microsoft.github.io/language-server-protocol/specifications/lsp/3.18/specification/#completion-request-leftwards_arrow_with_hook
 */
export function symbolCompletionKind(kind: AssemblySymbolKind): CompletionItemKind {
  switch (kind) {
    case "define":
      return CompletionItemKind.Constant;
    case "macro":
    case "function":
      return CompletionItemKind.Function;
    case "namespace":
      return CompletionItemKind.Module;
    case "struct":
      return CompletionItemKind.Struct;
    case "structMember":
      return CompletionItemKind.Field;
    case "label":
    default:
      return CompletionItemKind.Variable;
  }
}
