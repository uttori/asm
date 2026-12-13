import { test } from "../../../../tests/ava-helper.js";
import { parseExpressionAtSite } from "../../src/ir/expression-node.js";
import { preprocessBlockCommands } from "../../src/services/command-text-service.js";
import {
  splitInitializerList,
  parseStructInitializer,
  isOpenStructInitializer,
} from "../../src/services/struct-initializer.js";

test("initializer lists preserve nested expressions, quoted commas, and one trailing comma", (t) => {
  t.deepEqual(splitInitializerList("1, fn(2, 3), [4, 5], { x = 6 }, \"a,b\", 'c,d',"), [
    "1",
    "fn(2, 3)",
    "[4, 5]",
    "{ x = 6 }",
    '"a,b"',
    "'c,d'",
  ]);
  t.deepEqual(splitInitializerList(String.raw`"a\",b", 2`), [String.raw`"a\",b"`, "2"]);
  const expression = String.raw`fn([1, 2], { 色 = pair(3, "a],💡,\"b") })`;
  const quoted = String.raw`'c,(d,\']'`;
  t.deepEqual(splitInitializerList(`\u00a0π, ${expression}, ${quoted},\u3000`), [
    "π",
    expression,
    quoted,
  ]);
  t.deepEqual(splitInitializerList("  "), []);
  for (const text of ["(]", "]", "[1}", "fn({x: [1})]"]) {
    t.throws(() => splitInitializerList(text), { message: "Mismatched initializer delimiters." });
  }
  for (const text of [",1", "1,,2", "1,\u00a0,2"]) {
    t.throws(() => splitInitializerList(text), { message: "Empty initializer item." });
  }
  // A quote immediately after a backslash is treated as escaped by this splitter.
  for (const text of ["[1", "'open", '"open', String.raw`"tail\\", 2`]) {
    t.throws(() => splitInitializerList(text), { message: "Unclosed initializer delimiter." });
  }
});

test("continued records and assets retain physical lines, quote state and split-call buffers", (t) => {
  for (const source of [
    'dataStruct R, {\n  text = "{quoted}", ; comment\n\n  bytes = [1,\n    2],\n}\ndb 7',
    'includeAsset(\n "path;with)quotes.png",\n ; comment\n { format: "native" }\n)\ndb 7',
    'includeAsset(\\\n "path.png",\\\n { format: "native" }\\\n)\ndb 7',
  ]) {
    const parsed = preprocessBlockCommands(source);
    t.is(parsed.commandBuffer, "");
    t.is(parsed.sourcedCommands.length, 2);
    t.is(parsed.sourcedCommands[0].line, 0);
    t.is(parsed.sourcedCommands[1].line, source.split("\n").length - 1);
    const split = source.indexOf("\n");
    const first = preprocessBlockCommands(source.slice(0, split));
    const second = preprocessBlockCommands(source.slice(split + 1), first.commandBuffer);
    t.deepEqual(second.commands, parsed.commands);
  }
});

test("named initializers distinguish scalar expressions and arrays without evaluating them", (t) => {
  t.deepEqual(
    parseStructInitializer(' { name = "a,b", point.x = fn(1, 2), values = [3, 4,], empty = [] } '),
    new Map(
      (
        [
          ["name", '"a,b"'],
          ["point.x", "fn(1, 2)"],
          ["values", ["3", "4"]],
          ["empty", []],
        ] as [string, string | string[]][]
      ).map(([name, value]) => [
        name,
        Array.isArray(value)
          ? value.map((text) => ({ text, expression: parseExpressionAtSite(text, "statement") }))
          : { text: value, expression: parseExpressionAtSite(value, "statement") },
      ]),
    ),
  );
  t.deepEqual(parseStructInitializer("{}"), new Map());
  t.throws(() => parseStructInitializer("x = 1"), { message: /named initializer/ });
  t.throws(() => parseStructInitializer("{ x }"), { message: /Expected 'field = value'/ });
  t.throws(() => parseStructInitializer("{ x = 1, x = 2 }"), {
    message: /Duplicate initializer field/,
  });
  t.throws(() => parseStructInitializer("{ x = [1] + 2 }"), {
    message: /Unclosed array initializer/,
  });
  t.throws(() => parseStructInitializer("{ x = [1, , 2] }"), {
    message: "Empty initializer item.",
  });
});

test("implicit continuation is limited to record statements and ignores braces in strings", (t) => {
  t.true(isOpenStructInitializer("  dataStruct Point, { x = 1,"));
  t.true(isOpenStructInitializer("[points] { x = 1,"));
  t.true(isOpenStructInitializer("DATASTRUCT X, { nested = { x = 1 }"));
  t.false(isOpenStructInitializer("db '{'"));
  t.false(isOpenStructInitializer("dataStruct X, { value = '{' }"));
  t.false(isOpenStructInitializer(String.raw`dataStruct X, { value = "a\"{b" }`));
  t.false(isOpenStructInitializer("dataStruct X, { value = 1 }"));
});
