import {
  syntaxArray,
  syntaxString,
  syntaxRecord,
  syntaxNumber,
  syntaxOptional,
} from "../ir/syntax-codec.js";
import { splitInitializerList } from "../services/struct-initializer.js";
import {
  parseEncodedTextArguments,
  textEncodingBytes,
  textEncodingInteger,
  textEncodingName,
  textLiteral,
  type TextEncodingEngine,
} from "../services/text-encoding-engine.js";
import type { DirectiveRegistry } from "./registry.js";

/** Both layout and emission use the same encoding, independent of legacy character table state. */
export function registerTextDirectives(
  registry: DirectiveRegistry,
  codecs: TextEncodingEngine,
  host: {
    readonly canEmitBytes: boolean;
    outputWriter: { step(bytes: number): void; writeBytes(bytes: number[]): void };
  },
): void {
  const register = (
    keyword: string,
    min: number,
    max: number,
    execute: (args: readonly string[]) => void,
  ) =>
    registry.registerImmutableTyped(
      keyword,
      ({ text }) => {
        const args = splitInitializerList(operands(text));
        if (args.length < min || args.length > max) {
          throw new Error(`Invalid ${keyword} operand count.`);
        }
        return args;
      },
      syntaxArray(syntaxString),
      execute,
    );

  register("textencoding", 1, 3, ([name, prefix = "[]", suffix = "[]"]) =>
    codecs.define(textEncodingName(name), textEncodingBytes(prefix), textEncodingBytes(suffix)),
  );
  register("textmap", 3, 3, ([name, glyphs, first]) =>
    codecs.map(name, textLiteral(glyphs), textEncodingInteger(first)),
  );
  register("textalias", 4, 4, ([name, spelling, text, bytes]) =>
    codecs.alias(name, textEncodingName(spelling), textLiteral(text), textEncodingBytes(bytes)),
  );
  register("textpage", 4, 6, (args) => {
    const [name, first, last, base] = args;
    const prefix = args.at(4);
    const limit = args.at(5);
    if ((prefix === undefined) !== (limit === undefined)) {
      throw new Error("A shifted text page needs both a prefix and a limit.");
    }
    codecs.page(
      name,
      textEncodingInteger(first),
      textEncodingInteger(last),
      textEncodingInteger(base, 255),
      prefix === undefined ? undefined : textEncodingInteger(prefix, 255),
      limit === undefined ? undefined : textEncodingInteger(limit, 256),
    );
  });
  registry.registerImmutableTyped(
    "text",
    ({ text }) => parseEncodedTextArguments(operands(text)),
    syntaxRecord({
      encoding: syntaxString,
      text: syntaxString,
      packing: syntaxArray(syntaxRecord({ name: syntaxString, at: syntaxOptional(syntaxNumber) })),
    }),
    (value) => {
      const bytes = codecs.encode(value);
      if (host.canEmitBytes) {
        host.outputWriter.writeBytes(bytes);
      } else {
        host.outputWriter.step(bytes.length);
      }
    },
  );
}

/** Strip the directive keyword, preserving quoted operands and source punctuation. */
const operands = (command: string): string => command.replace(/^\S+\s*/, "");
