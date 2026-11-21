import type { AssemblySymbolDefinition } from "@uttori/asm-core";
import type { WorkspaceIndex } from "@uttori/asm-core/tooling";
import { parseTree, type Node, type ParseError } from "jsonc-parser/lib/esm/main.js";
import { Location, Range } from "vscode-languageserver";
import { TextDocument } from "vscode-languageserver-textdocument";

import { pathToUri } from "./spans.js";

/** Select the effective property value, matching the encoder's JSON.parse behavior. */
function member(node: Node | undefined, name: string): Node | undefined {
  if (node?.type !== "object") {
    return undefined;
  }
  return node.children?.findLast(({ children }) => children?.[0]?.value === name)?.children?.[1];
}

/** Locate the authored record name or field key associated with an assembly region selector. */
function taggedSourceNode(root: Node, selector: string): Node | undefined {
  if (member(root, "kind")?.value !== "tagged-records" || member(root, "version")?.value !== 1) {
    return undefined;
  }
  const owner = member(root, "id");
  if (selector === "$") {
    return owner ?? root;
  }

  const parts = selector.split(".");
  if (owner) {
    // An explicit owner ID qualifies every named region in the assembled asset.
    if (parts.shift() !== owner.value) {
      return undefined;
    }
  }
  const [id, key, field] = parts;
  const records = member(root, "records");
  if (!id || records?.type !== "array") {
    return undefined;
  }
  const matching = records.children?.filter((record) => member(record, "id")?.value === id);
  // Ambiguous authoring drafts should keep the assembly declaration as their destination.
  if (matching?.length !== 1) {
    return undefined;
  }
  const [record] = matching;
  if (parts.length === 1) {
    return member(record, "id");
  }
  if (parts.length === 2 && key === "tag") {
    return member(record, "tag")?.parent?.children?.[0];
  }
  if (parts.length === 3 && key === "fields") {
    return member(member(record, "fields"), field)?.parent?.children?.[0];
  }
  return undefined;
}

/** Resolve a tagged region against current JSON text without running asset conversion or assembly. */
export function assetDefinitionLocation(
  index: WorkspaceIndex,
  target: AssemblySymbolDefinition["assetTarget"],
): Location | undefined {
  if (target?.format !== "uttori.data.tagged-records") {
    return undefined;
  }
  const text = index.getFileText(target.file);
  if (text === undefined) {
    return undefined;
  }
  const errors: ParseError[] = [];
  const tree = parseTree(text, errors, { disallowComments: true });
  if (!tree || errors.length > 0) {
    return undefined;
  }
  const node = taggedSourceNode(tree, target.region);
  if (!node) {
    return undefined;
  }
  const uri = pathToUri(target.file);
  const document = TextDocument.create(uri, "json", 0, text);
  const range = Range.create(
    document.positionAt(node.offset),
    document.positionAt(node.offset + node.length),
  );
  return Location.create(uri, range);
}
