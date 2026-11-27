import {
  checkedDeclaration,
  parseDeclarationNode,
  structDeclarationGuard,
} from "../ir/declaration-node.js";
import { syntaxRecord, syntaxString } from "../ir/syntax-codec.js";
import { splitInitializerList } from "../services/struct-initializer.js";
import type { DirectiveRegistry } from "./registry.js";
import type { StructDirectiveContext } from "./types.js";

/** Records and layouts use the same checked transport path as target directive overrides. */
export const registerStructBinaryDirectives = (
  registry: DirectiveRegistry,
  { session }: StructDirectiveContext,
): void => {
  registry.registerImmutableTyped(
    "emit",
    ({ text }) => {
      const [type, initializer = "{}", extra] = splitInitializerList(text.replace(/^\S+\s*/, ""));
      if (!type || !/^[A-Z_a-z]\w*$/.test(type) || !initializer.startsWith("{") || extra) {
        throw new Error("Expected emit Type[, { field = value }].");
      }
      return { type, initializer };
    },
    syntaxRecord({ type: syntaxString, initializer: syntaxString }),
    ({ type, initializer }) => session.structEngine.typed.emit(undefined, type, initializer),
  );
  registry.registerImmutableTyped(
    ["struct", "endstruct", "datastruct", "datastructs", "enddatastructs"],
    ({ text, words, declaration }) => {
      const node = checkedDeclaration(declaration ?? parseDeclarationNode(text, words));
      if (!structDeclarationGuard(node)) {
        throw new Error("Expected a struct declaration or record initializer.");
      }
      return node;
    },
    structDeclarationGuard,
    (node) => {
      switch (node.kind) {
        case "struct":
          session.structEngine.executeStruct(node);
          break;
        case "endStruct":
          session.structEngine.executeEndStruct(node);
          break;
        case "typedDataStruct":
          session.structEngine.typed.emit(node.name, node.typeName, node.initializer);
          break;
        case "dataStruct":
          session.structEngine.data.executeRecord(node);
          break;
        case "dataStructs":
          session.structEngine.data.executeBegin(node);
          break;
        case "endDataStructs":
          session.structEngine.data.executeEnd(node.argumentCount);
          break;
      }
    },
  );
};
