import { recordExpressionParse } from "../internal-instrumentation.js";
import { createSourceSpan, createTextSpan } from "../source-location.js";
import { parseDefineTemplate } from "./define-template.js";
import { isSourceTextArgument } from "./expression-call-contracts.js";
import { binaryPrecedence } from "./expression-operators.js";
import { getRawExpressionOutcome, setRawExpressionOutcome, } from "./expression-parse-state.js";
/**
 * Ensures the root expression node keeps at least a coarse span.
 * @param node The parsed expression node.
 * @param text The source text that produced the node.
 * @returns The same node with a root span.
 */
function attachRootSpan(node, text, source) {
    node.span ??= source
        ? createTextSpan(source.text, source.offset, source.offset + text.length, source.line, source.lineStarts)
        : createSourceSpan(0, text.length);
    return node;
}
/**
 * Parses portable expression syntax without resolving values or activating diagnostics.
 * @param input The expression source text.
 * @returns The parsed expression node.
 */
export function parseExpressionNode(input, source) {
    return parseExpressionAtSite(input, "public", source);
}
/** Internal adapter retains the public node-only API while labeling the real parser caller. */
export function parseExpressionAtSite(input, site, source) {
    return parseExpressionResult(input, site, source).node;
}
/**
 * Parse with bounded coverage evidence. Each entry counts once, including recursive
 * immediate/range slices and compatibility probes; cache misses are a separate metric. Malformed
 * and unknown syntax retain diagnostic nodes; valid unbound fragments retain their template sites.
 */
export function parseExpressionResult(input, site = "public", source) {
    const result = parseExpressionInput(input, site, source);
    recordExpressionParse(site, result.outcome);
    return result;
}
/** Known parser failures carry stable reasons rather than source-bearing error messages. */
class ExpressionSyntaxError extends Error {
    outcome;
    diagnostic;
    constructor(outcome, diagnostic) {
        super(outcome.reason);
        this.outcome = outcome;
        this.diagnostic = diagnostic;
    }
}
/** Store diagnostics as syntax; parsing does not run the former scanner to discover an error. */
function errorParseResult(text, outcome, source, diagnostic) {
    // A define may supply delimiters or an operator. Preserve its lexical template until
    // binding; malformed define syntax itself remains a portable diagnostic.
    if (text.includes("!")) {
        const defines = parseDefineTemplate(text);
        if (defines.parts.some((part) => part.kind === "define") &&
            !defines.parts.some((part) => part.kind === "error")) {
            return {
                node: attachRootSpan({ type: "template", form: "source", text, defines }, text, source),
                outcome: { kind: "native" },
            };
        }
    }
    const node = attachRootSpan({
        type: "error",
        value: text,
        outcome,
        ...(diagnostic ?? { message: `Invalid number: ${text}` }),
    }, text, source);
    setRawExpressionOutcome(node, outcome);
    return { node, outcome };
}
/** Literal interpretation is shared by parsed and externally constructed syntax. */
export function parseLiteralValue(value) {
    if (/^\$[\dA-Fa-f]+$/.test(value)) {
        return Number.parseInt(value.slice(1), 16);
    }
    if (/^0x[\da-f]+$/i.test(value)) {
        return Number.parseInt(value.slice(2), 16);
    }
    if (/^%[01]+$/.test(value)) {
        return Number.parseInt(value.slice(1), 2);
    }
    // oxlint-disable-next-line security/detect-unsafe-regex -- Anchored numeric spelling has one optional decimal separator.
    if (/^-?\d+(?:\.\d+)?$/.test(value)) {
        return Number(value);
    }
    throw new Error(`Unsupported literal expression: ${value}`);
}
/** Parser implementation; instrumentation is owned by its entry wrapper. */
function parseExpressionInput(input, site, source) {
    const trimmed = input.trim();
    if (source) {
        source = { ...source, offset: source.offset + input.length - input.trimStart().length };
    }
    if (!trimmed) {
        return errorParseResult(trimmed, { kind: "invalid", reason: "empty" }, source, {
            code: "MATH_INVALID_INPUT",
            message: "Invalid input: empty expression.",
        });
    }
    // Immediate addressing belongs to the operand grammar. Preserve the inner source offset.
    if (trimmed.startsWith("#") && trimmed.length > 1) {
        return parseExpressionResult(trimmed.slice(1), site, source && { ...source, offset: source.offset + 1 });
    }
    const rangeIndex = findTopLevelRange(trimmed);
    if (rangeIndex !== -1) {
        const start = parseExpressionResult(trimmed.slice(0, rangeIndex), site, source);
        const end = parseExpressionResult(trimmed.slice(rangeIndex + 2), site, source && { ...source, offset: source.offset + rangeIndex + 2 });
        // A range containing a diagnostic reports the first invalid side.
        const outcome = start.outcome.kind === "native" ? end.outcome : start.outcome;
        return {
            node: attachRootSpan({ type: "range", start: start.node, end: end.node }, trimmed, source),
            outcome,
        };
    }
    try {
        const parser = new ExpressionParser(tokenizeExpression(trimmed, source, site), trimmed);
        const expression = parser.parseExpression();
        if (!parser.isAtEnd()) {
            const offset = parser.peek()?.offset ?? trimmed.length;
            const rest = trimmed.slice(offset);
            const diagnostic = rest.startsWith(",")
                ? { code: "MATH_INVALID_INPUT", message: `Invalid input: ${rest}` }
                : { code: "MATH_MISMATCHED_PARENTHESES", message: "Mismatched parentheses." };
            return errorParseResult(trimmed, { kind: "invalid", reason: "trailing-tokens" }, source, diagnostic);
        }
        return { node: attachRootSpan(expression, trimmed, source), outcome: { kind: "native" } };
    }
    catch (error) {
        const failure = error instanceof ExpressionSyntaxError
            ? error.outcome
            : { kind: "unsupported", reason: "unclassified" };
        const diagnostic = error instanceof ExpressionSyntaxError && error.diagnostic
            ? error.diagnostic
            : { message: `Invalid number: ${trimmed}` };
        return errorParseResult(trimmed, failure, source, diagnostic);
    }
}
/**
 * Renders an expression node back into a source-like string.
 * Parsed trees retain their explicit rounding boundaries. Constructed trees that
 * require new groups to express precedence must mark those rounding boundaries
 * themselves; keep transformed trees as nodes when evaluating rounded arithmetic.
 * @param node The expression node to render.
 * @returns The rendered expression text.
 */
export function renderExpressionNode(node) {
    const text = renderExpressionBody(node);
    return node.parenthesized ? `(${text})` : text;
}
/**
 * Render only the grouping required by the tree. Redundant groups are not added:
 * an explicit group also introduces a rounding boundary in native arithmetic.
 */
function renderExpressionChild(node, precedence, right = false) {
    const text = renderExpressionNode(node);
    if (node.parenthesized) {
        return text;
    }
    if (node.type === "range") {
        return `(${text})`;
    }
    if (node.type === "binary") {
        const childPrecedence = binaryPrecedence[node.operator];
        // Equal-precedence operators associate left, including exponentiation.
        if (childPrecedence < precedence || (right && childPrecedence === precedence)) {
            return `(${text})`;
        }
    }
    return text;
}
/** Render the node body; the public renderer owns its explicit outer group. */
function renderExpressionBody(node) {
    if (isReferenceExpressionNode(node)) {
        return renderReferenceExpressionNode(node);
    }
    switch (node.type) {
        case "literal":
            return node.value;
        case "string":
            return `${node.quote}${node.value}${node.quote}`;
        case "raw":
        case "error":
            return node.value;
        case "sourceText":
        case "template":
            return node.text;
        case "call":
            return `${node.callee.name}(${node.arguments.map(renderExpressionNode).join(", ")})`;
        case "unary":
            return `${node.operator}${renderExpressionChild(node.argument, binaryPrecedence["**"] + 1)}`;
        case "binary": {
            const precedence = binaryPrecedence[node.operator];
            return `${renderExpressionChild(node.left, precedence)} ${node.operator} ${renderExpressionChild(node.right, precedence, true)}`;
        }
        case "range":
            return `${renderExpressionNode(node.start)}..${renderExpressionNode(node.end)}`;
        default:
            return "";
    }
}
/**
 * Copy replacement syntax into an occurrence without mutating either input. Only
 * the root inherits the physical occurrence span: replacement-relative child
 * offsets do not identify characters in the invoking source. Explicit groups
 * on either root remain rounding boundaries.
 */
export function inheritExpressionOccurrence(replacement, occurrence) {
    const result = detachExpressionSpans(replacement);
    if (occurrence.span) {
        result.span = { ...occurrence.span };
    }
    if (occurrence.parenthesized) {
        result.parenthesized = true;
    }
    return result;
}
function detachExpressionSpans(node) {
    const { span: _span, ...copy } = node;
    switch (copy.type) {
        case "binary":
            return {
                ...copy,
                left: detachExpressionSpans(copy.left),
                right: detachExpressionSpans(copy.right),
            };
        case "unary":
            return { ...copy, argument: detachExpressionSpans(copy.argument) };
        case "range":
            return {
                ...copy,
                start: detachExpressionSpans(copy.start),
                end: detachExpressionSpans(copy.end),
            };
        case "call":
            return {
                ...copy,
                callee: detachExpressionSpans(copy.callee),
                arguments: copy.arguments.map(detachExpressionSpans),
            };
        case "member":
            return {
                ...copy,
                object: detachExpressionSpans(copy.object),
                property: detachExpressionSpans(copy.property),
            };
        case "index":
            return {
                ...copy,
                object: detachExpressionSpans(copy.object),
                index: detachExpressionSpans(copy.index),
            };
        case "raw":
        case "error":
            setRawExpressionOutcome(copy, getRawExpressionOutcome(node));
            return copy;
        case "template":
            return { ...copy, ...(copy.index && { index: detachExpressionSpans(copy.index) }) };
        case "relativeReference":
        case "sourceText":
        case "identifier":
        case "defineReference":
        case "literal":
        case "string":
            return copy;
    }
    return copy;
}
/**
 * Checks whether an expression belongs to the reference-expression subtree.
 * @param node The expression node to inspect.
 * @returns `true` when the node is a reference expression.
 */
export function isReferenceExpressionNode(node) {
    switch (node.type) {
        case "identifier":
        case "defineReference":
        case "relativeReference":
            return true;
        case "member":
        case "index":
            return isReferenceExpressionNode(node.object);
        case "binary":
        case "call":
        case "literal":
        case "range":
        case "raw":
        case "string":
        case "unary":
        case "error":
        case "sourceText":
        case "template":
            break;
    }
    return false;
}
/**
 * Renders a canonical lookup key. Root/object grouping is intentionally omitted
 * for symbol lookup; numeric index expressions keep their grouping. Use
 * renderExpressionNode when rendering a reference as a numeric expression.
 * @param node The reference node to render.
 * @param [options] Optional rendering overrides.
 * @returns The rendered reference text.
 */
export function renderReferenceExpressionNode(node, options = {}) {
    switch (node.type) {
        case "relativeReference":
            return node.text;
        case "identifier":
            return node.name;
        case "defineReference":
            return node.braced ? `!{${node.content ?? ""}}` : `!${node.name ?? ""}`;
        case "member":
            return `${renderReferenceExpressionNode(node.object, options)}.${node.property.name}`;
        case "index": {
            const index = options.renderIndex
                ? options.renderIndex(node.index)
                : renderExpressionNode(node.index);
            return `${renderReferenceExpressionNode(node.object, options)}[${index}]`;
        }
        default:
            return "";
    }
}
/**
 * Parses a leading reference-expression prefix from a larger source string.
 * @param input The source text to scan.
 * @returns The parsed node and consumed length.
 */
export function parseLeadingReferenceExpression(input) {
    const prefixLength = scanReferenceExpressionPrefix(input);
    if (prefixLength === 0) {
        return undefined;
    }
    // Legacy trimming of trailing dots.
    let source = input.slice(0, prefixLength).trimEnd();
    if (source.endsWith(".")) {
        source = source.slice(0, -1).trimEnd();
    }
    const node = parseExpressionAtSite(source, "reference");
    if (!isReferenceExpressionNode(node)) {
        return undefined;
    }
    return {
        node,
        length: prefixLength,
    };
}
/**
 * Finds a top-level `..` range operator while respecting nested calls and quotes.
 * @param input The expression source text.
 * @returns The index of the operator or `-1`.
 */
function findTopLevelRange(input) {
    let depth = 0;
    let bracketDepth = 0;
    let quote = "";
    for (let i = 0; i < input.length - 1; i++) {
        const char = input[i];
        if ((char === '"' || char === "'") && input[i - 1] !== "\\") {
            quote = quote === char ? "" : quote || char;
            continue;
        }
        if (quote) {
            continue;
        }
        if (char === "(") {
            depth++;
            continue;
        }
        if (char === ")") {
            depth--;
            continue;
        }
        if (char === "[") {
            bracketDepth++;
            continue;
        }
        if (char === "]") {
            bracketDepth--;
            continue;
        }
        // Check the delimiter characters directly to avoid a substring for each ordinary character.
        if (char === "." && input[i + 1] === "." && depth === 0 && bracketDepth === 0) {
            // Leading `..ch8` is a nested sublabel, not a `start..end` range.
            if (i === 0) {
                continue;
            }
            return i;
        }
    }
    return -1;
}
/**
 * Scans the source text for a leading reference-expression prefix.
 * @param input The source text to inspect.
 * @returns The number of consumed characters.
 */
function scanReferenceExpressionPrefix(input) {
    let index = 0;
    index = skipWhitespace(input, index);
    if (index >= input.length) {
        return 0;
    }
    const root = scanReferenceRoot(input, index);
    if (root === index) {
        return 0;
    }
    index = root;
    while (index < input.length) {
        const lookahead = skipWhitespace(input, index);
        if (input[lookahead] === ".") {
            let memberStart = lookahead + 1;
            memberStart = skipWhitespace(input, memberStart);
            const propertyEnd = readIdentifier(input, memberStart).nextIndex;
            if (propertyEnd === memberStart) {
                return memberStart;
            }
            index = propertyEnd;
            continue;
        }
        if (input[lookahead] === "[") {
            const bracketEnd = findMatchingBracket(input, lookahead);
            if (bracketEnd === -1) {
                return 0;
            }
            index = bracketEnd + 1;
            continue;
        }
        break;
    }
    return index;
}
/**
 * Scans the first segment of a reference expression.
 * @param input The source text to inspect.
 * @param start The starting offset.
 * @returns The offset immediately after the root segment.
 */
function scanReferenceRoot(input, start) {
    if (input[start] === "!") {
        try {
            return readDefineReference(input, start).nextIndex;
        }
        catch {
            return start;
        }
    }
    return readIdentifier(input, start).nextIndex;
}
/**
 * Finds the closing bracket for a bracketed source fragment.
 * @param input The source text to inspect.
 * @param start The opening bracket offset.
 * @returns The closing bracket offset or `-1`.
 */
function findMatchingBracket(input, start) {
    let bracketDepth = 0;
    let parenDepth = 0;
    let quote = "";
    for (let index = start; index < input.length; index++) {
        const char = input[index];
        if ((char === '"' || char === "'") && input[index - 1] !== "\\") {
            quote = quote === char ? "" : quote || char;
            continue;
        }
        if (quote) {
            continue;
        }
        if (char === "[") {
            bracketDepth++;
            continue;
        }
        if (char === "]") {
            bracketDepth--;
            if (bracketDepth === 0 && parenDepth === 0) {
                return index;
            }
            continue;
        }
        if (char === "(") {
            parenDepth++;
            continue;
        }
        if (char === ")") {
            parenDepth--;
        }
    }
    return -1;
}
/**
 * Skips leading whitespace.
 * @param input The source text.
 * @param index The current offset.
 * @returns The next non-whitespace offset.
 */
function skipWhitespace(input, index) {
    let current = index;
    while (current < input.length && isWhitespaceAt(input, current)) {
        current++;
    }
    return current;
}
/** Narrows operator text to a prefix operator. */
function isUnaryOperator(value) {
    return (value === "<:" ||
        value === "<" ||
        value === ">" ||
        value === "^" ||
        value === "~" ||
        value === "-" ||
        value === "+");
}
/** Narrows a character to a supported string delimiter. */
function isQuote(value) {
    return value === '"' || value === "'";
}
const binaryOperators = [
    "**",
    "<<",
    ">>",
    "<=",
    ">=",
    "==",
    "=",
    "!=",
    "&&",
    "||",
    "*",
    "/",
    "%",
    "+",
    "-",
    "&",
    "|",
    "^",
    "<",
    ">",
];
/** Binary operators grouped by first character, preserving {@link binaryOperators} priority order. */
const binaryOperatorsByFirstChar = new Map();
for (const operator of binaryOperators) {
    const group = binaryOperatorsByFirstChar.get(operator[0]);
    if (group) {
        group.push(operator);
    }
    else {
        binaryOperatorsByFirstChar.set(operator[0], [operator]);
    }
}
/** Sticky lexer patterns; callers set `lastIndex` immediately before each synchronous `exec`. */
const relativePattern = /([:?]?)(\++|-+)/y;
const relativeFollowPattern = /\s*$|\s*[&)*,/<=>\]^|]/y;
const placeholderPattern = /<(?:([A-Z_a-z]\w*)|(?:\.{3}|…)\[([^\]]+)])>/y;
const binaryLiteralPattern = /%[01]+/y;
const hexLiteralPattern = /\$[\dA-Fa-f]+/y;
// oxlint-disable-next-line security/detect-unsafe-regex -- The sticky match is anchored at the lexer cursor.
const decimalLiteralPattern = /0x[\da-f]+|-?\d+(?:\.\d+)?/iy;
const whitespacePattern = /\s/;
/**
 * Runs a sticky pattern at one input offset.
 * @param pattern Sticky (`y`) regular expression.
 * @param input Source text.
 * @param index Offset the match must start at.
 * @returns The match, or null when the pattern does not match at `index`.
 */
function matchAt(pattern, input, index) {
    pattern.lastIndex = index;
    return pattern.exec(input);
}
/** Equivalent to `/\s/.test(input[index])`, with an ASCII fast path. */
function isWhitespaceAt(input, index) {
    const code = input.charCodeAt(index);
    if (code < 0x80) {
        return code === 0x20 || (code >= 0x09 && code <= 0x0d);
    }
    return whitespacePattern.test(input[index]);
}
/** Equivalent to `/\d/` for one UTF-16 code unit. */
function isDigitCode(code) {
    return code >= 0x30 && code <= 0x39;
}
/** Equivalent to `/[A-Z_a-z]/` for one UTF-16 code unit. */
function isIdentifierStartCode(code) {
    return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f;
}
/** Equivalent to `/\w/` for one UTF-16 code unit. */
function isWordCode(code) {
    return isIdentifierStartCode(code) || isDigitCode(code);
}
/**
 * Tokenizes an expression string into a list of tokens.
 * @param input The expression source text.
 * @returns The list of tokens.
 */
function tokenizeExpression(input, source, site = "public") {
    const tokens = [];
    let index = 0;
    // Only editor callers request token spans; ordinary evaluation avoids the
    // allocation and retains the compact expression trees used by assembler passes.
    const provenance = (end) => source
        ? {
            offset: index,
            span: createTextSpan(source.text, source.offset + index, source.offset + end, source.line, source.lineStarts),
        }
        : { offset: index };
    const astProvenance = (end) => {
        const { offset: _offset, ...location } = provenance(end);
        return location;
    };
    while (index < input.length) {
        const char = input[index];
        if (isWhitespaceAt(input, index)) {
            index++;
            continue;
        }
        const previousToken = tokens.at(-1);
        const startsOperand = !previousToken ||
            previousToken.type === "operator" ||
            previousToken.type === "lparen" ||
            previousToken.type === "lbracket" ||
            previousToken.type === "comma";
        const relative = char === ":" || char === "?" || char === "+" || char === "-"
            ? matchAt(relativePattern, input, index)
            : null;
        if (relative &&
            (relative[1] ||
                (startsOperand &&
                    matchAt(relativeFollowPattern, input, index + relative[0].length) !== null))) {
            let stream = "relative";
            if (relative[1] === ":") {
                stream = "unnamed";
            }
            if (relative[1] === "?") {
                stream = "macro";
            }
            const text = relative[0];
            tokens.push({
                type: "expression",
                node: {
                    type: "relativeReference",
                    text,
                    stream,
                    direction: relative[2][0] === "+" ? 1 : -1,
                    count: relative[2].length,
                    ...astProvenance(index + text.length),
                },
                offset: index,
            });
            index += text.length;
            continue;
        }
        const placeholder = startsOperand && char === "<" ? matchAt(placeholderPattern, input, index) : null;
        if (placeholder) {
            const text = placeholder[0];
            const node = {
                type: "template",
                form: placeholder[1] ? "parameter" : "variadic",
                text,
                ...astProvenance(index + text.length),
            };
            if (placeholder[1]) {
                node.name = placeholder[1];
            }
            else {
                node.index = parseExpressionAtSite(placeholder[2], site);
            }
            tokens.push({ type: "expression", node, offset: index });
            index += text.length;
            continue;
        }
        if (char === "(") {
            tokens.push({ type: "lparen", offset: index });
            index++;
            continue;
        }
        if (char === ")") {
            tokens.push({ type: "rparen", offset: index });
            index++;
            continue;
        }
        if (char === ",") {
            tokens.push({ type: "comma", offset: index });
            index++;
            continue;
        }
        if (char === ".") {
            tokens.push({ type: "dot", ...provenance(index + 1) });
            index++;
            continue;
        }
        if (char === "[") {
            tokens.push({ type: "lbracket", offset: index });
            index++;
            continue;
        }
        if (char === "]") {
            tokens.push({ type: "rbracket", offset: index });
            index++;
            continue;
        }
        if (char === '"' || char === "'") {
            const { value, nextIndex, quote } = readQuotedString(input, index);
            tokens.push({ type: "string", value, quote, ...provenance(nextIndex) });
            index = nextIndex;
            continue;
        }
        // A binary prefix is legal only where an operand starts; after an operand '%' remains modulo.
        const previous = tokens.at(-1);
        const operandExpected = !previous ||
            previous.type === "operator" ||
            previous.type === "lparen" ||
            previous.type === "lbracket" ||
            previous.type === "comma";
        const nextChar = input[index + 1];
        if (operandExpected && char === "%" && nextChar !== "0" && nextChar !== "1") {
            throw new ExpressionSyntaxError({ kind: "invalid", reason: "literal" }, { message: "Invalid number: NaN" });
        }
        if (char === "%" && operandExpected) {
            const literal = matchAt(binaryLiteralPattern, input, index)[0];
            tokens.push({ type: "literal", value: literal, ...provenance(index + literal.length) });
            index += literal.length;
            continue;
        }
        // Define names retain '!'; numeric/group prefixes use the native bitwise-not operator.
        if (char === "!" &&
            nextChar !== "=" &&
            nextChar !== "{" &&
            !isIdentifierStartCode(input.charCodeAt(index + 1))) {
            tokens.push({ type: "operator", value: "~", offset: index });
            index++;
            continue;
        }
        if (char === "~") {
            tokens.push({ type: "operator", value: "~", offset: index });
            index++;
            continue;
        }
        const operator = char === "<" && nextChar === ":"
            ? "<:"
            : binaryOperatorsByFirstChar
                .get(char)
                ?.find((candidate) => candidate.length === 1 || nextChar === candidate[1]);
        if (operator) {
            tokens.push({ type: "operator", value: operator, offset: index });
            index += operator.length;
            continue;
        }
        if (char === "!") {
            const { token, nextIndex } = readDefineReference(input, index);
            tokens.push({ ...token, ...provenance(nextIndex) });
            index = nextIndex;
            continue;
        }
        // Dotted local names may start with digits (for example .812A). Read the whole
        // identifier after a dot; decimal literals consume their fraction within the numeric token.
        if (char === "@" ||
            char === "?" ||
            isIdentifierStartCode(input.charCodeAt(index)) ||
            (previousToken?.type === "dot" && isDigitCode(input.charCodeAt(index)))) {
            const { value, nextIndex } = readIdentifier(input, index);
            if (nextIndex === index + 1 && (char === "?" || char === "@")) {
                throw new ExpressionSyntaxError({ kind: "unsupported", reason: "token" });
            }
            const open = skipWhitespace(input, nextIndex);
            if (input[open] === "(" && previousToken?.type !== "dot") {
                const call = readCallSyntax(input, value, open, site, source);
                tokens.push({
                    type: "expression",
                    node: {
                        type: "call",
                        callee: { type: "identifier", name: value, ...astProvenance(nextIndex) },
                        arguments: call.arguments,
                        ...astProvenance(call.end),
                    },
                    offset: index,
                });
                index = call.end;
                continue;
            }
            tokens.push({ type: "identifier", value, ...provenance(nextIndex) });
            index = nextIndex;
            continue;
        }
        if (char === "$") {
            const match = matchAt(hexLiteralPattern, input, index);
            if (!match) {
                throw new ExpressionSyntaxError({ kind: "invalid", reason: "literal" }, { message: "Invalid number: NaN" });
            }
            tokens.push({ type: "literal", value: match[0], ...provenance(index + match[0].length) });
            index += match[0].length;
            continue;
        }
        if (char === "%") {
            const match = matchAt(binaryLiteralPattern, input, index);
            if (!match) {
                throw new ExpressionSyntaxError({ kind: "invalid", reason: "literal" }, { message: "Invalid number: NaN" });
            }
            tokens.push({ type: "literal", value: match[0], ...provenance(index + match[0].length) });
            index += match[0].length;
            continue;
        }
        if (isDigitCode(input.charCodeAt(index))) {
            if (char === "0" &&
                (nextChar === "x" || nextChar === "X") &&
                !/[\dA-Fa-f]/.test(input[index + 2] ?? "")) {
                throw new ExpressionSyntaxError({ kind: "invalid", reason: "literal" }, { message: "Invalid number: NaN" });
            }
            const match = matchAt(decimalLiteralPattern, input, index);
            if (!match) {
                throw new ExpressionSyntaxError({ kind: "invalid", reason: "literal" }, { message: "Invalid number: NaN" });
            }
            tokens.push({ type: "literal", value: match[0], ...provenance(index + match[0].length) });
            index += match[0].length;
            continue;
        }
        throw new ExpressionSyntaxError({ kind: "unsupported", reason: "token" });
    }
    return tokens;
}
/** Find call argument extents without interpreting source-text slots or evaluating earlier arguments. */
function readCallSyntax(input, name, open, site, source) {
    const args = [];
    let start = open + 1;
    let depth = 0;
    let quote = "";
    const append = (end) => {
        const raw = input.slice(start, end);
        const text = raw.trim();
        // The public dialect accepts omitted/trailing comma slots; they do not bind parameters.
        if (!text) {
            if (start > open + 1 && isSourceTextArgument(name, args.length)) {
                throw new ExpressionSyntaxError({ kind: "invalid", reason: "operand" }, { message: `Missing function argument for '${name}'.` });
            }
            return;
        }
        if (/^function\b/.test(text)) {
            throw new ExpressionSyntaxError({ kind: "invalid", reason: "operand" }, { message: `Missing function argument for '${name}'.` });
        }
        const offset = start + raw.length - raw.trimStart().length;
        const occurrence = source && { ...source, offset: source.offset + offset };
        if (isSourceTextArgument(name, args.length)) {
            let value = text;
            if (text.startsWith('"') || text.startsWith("'")) {
                const quoted = readQuotedString(text, 0);
                const trailing = text.slice(quoted.nextIndex).trimStart();
                if (trailing && /^["'A-Z_a-z]/.test(trailing)) {
                    throw new ExpressionSyntaxError({ kind: "invalid", reason: "delimiter" }, {
                        message: `Expected ',' or ')' in function call arguments: ${input.slice(offset + quoted.nextIndex).trimStart()}`,
                    });
                }
            }
            if ((text.startsWith('"') && text.endsWith('"')) ||
                (text.startsWith("'") && text.endsWith("'"))) {
                value = text.slice(1, -1);
            }
            args.push(attachRootSpan({ type: "sourceText", text, value }, text, occurrence));
        }
        else {
            args.push(parseExpressionAtSite(text, site, occurrence));
        }
    };
    for (let index = start; index < input.length; index++) {
        const char = input[index];
        if (quote) {
            if (char === quote && input[index - 1] !== "\\") {
                quote = "";
            }
            continue;
        }
        if (char === '"' || char === "'") {
            quote = char;
            continue;
        }
        if (char === "(" || char === "[") {
            depth++;
        }
        else if (char === "]") {
            depth--;
        }
        else if (char === ")") {
            if (depth === 0) {
                append(index);
                return { arguments: args, end: index + 1 };
            }
            depth--;
        }
        else if (char === "," && depth === 0) {
            append(index);
            start = index + 1;
        }
    }
    let message = "Mismatched parentheses.";
    if (depth === 0 && input.slice(start).trim()) {
        message = "Expected ',' or ')' in function call arguments: ";
    }
    if (quote) {
        message = "Unterminated string literal in function call.";
    }
    throw new ExpressionSyntaxError({ kind: "invalid", reason: "delimiter" }, { message });
}
/**
 * Reads a quoted string literal from the source text.
 * @param input The source text.
 * @param start The starting offset.
 * @returns The quoted string value and next index.
 */
function readQuotedString(input, start) {
    const quote = input[start];
    if (!isQuote(quote)) {
        throw new ExpressionSyntaxError({ kind: "invalid", reason: "string" });
    }
    let value = "";
    let index = start + 1;
    while (index < input.length) {
        const char = input[index];
        if (char === quote && input[index - 1] !== "\\") {
            return { value, nextIndex: index + 1, quote };
        }
        value += char;
        index++;
    }
    throw new ExpressionSyntaxError({ kind: "invalid", reason: "string" });
}
/**
 * Reads an identifier from the source text.
 * @param input The source text.
 * @param start The starting offset.
 * @returns The identifier value and next index.
 */
function readIdentifier(input, start) {
    let index = start;
    // Macro-local sublabels keep their leading dots in the symbol key, just like ordinary .local names.
    if (input[index] === "?" && input[index + 1] === ".") {
        index++;
        while (input[index] === ".") {
            index++;
        }
    }
    // Scope markers are part of the identifier spelling.
    if (input[index] === "@" || input[index] === "?") {
        index++;
    }
    while (index < input.length && isWordCode(input.charCodeAt(index))) {
        index++;
    }
    return { value: input.slice(start, index), nextIndex: index };
}
/**
 * Reads a define reference from the source text.
 * Handles braced define references.
 * @param input The source text.
 * @param start The starting offset.
 * @returns The define reference token and next index.
 */
function readDefineReference(input, start) {
    if (input[start + 1] === "{") {
        let index = start + 2;
        let braces = 1;
        let content = "";
        while (index < input.length) {
            const char = input[index];
            if (char === "{") {
                braces++;
            }
            else if (char === "}") {
                braces--;
                if (braces === 0) {
                    return {
                        token: { type: "defineReference", content, braced: true },
                        nextIndex: index + 1,
                    };
                }
            }
            content += char;
            index++;
        }
        throw new ExpressionSyntaxError({ kind: "invalid", reason: "define" });
    }
    const { value, nextIndex } = readIdentifier(input, start + 1);
    if (!value) {
        throw new ExpressionSyntaxError({ kind: "invalid", reason: "define" });
    }
    return {
        token: { type: "defineReference", name: value, braced: false },
        nextIndex,
    };
}
/** Precedence-climbing parser over a pre-lexed token stream; throws `ExpressionSyntaxError` on malformed input. */
class ExpressionParser {
    tokens;
    sourceText;
    /** Position of the next unconsumed token. */
    index = 0;
    constructor(tokens, sourceText) {
        this.tokens = tokens;
        this.sourceText = sourceText;
    }
    /**
     * Parses a binary expression whose operators bind at least as tightly as `minPrecedence`.
     * @param minPrecedence Lowest operator precedence this call may consume.
     * @returns The parsed expression.
     */
    parseExpression(minPrecedence = 0) {
        let left = this.parsePrefix();
        while (true) {
            const token = this.peek();
            if (!token || token.type !== "operator" || !isBinaryOperator(token.value)) {
                break;
            }
            const precedence = binaryPrecedence[token.value];
            if (precedence < minPrecedence) {
                break;
            }
            this.consume();
            const nextMinPrecedence = precedence + 1;
            const next = this.peek();
            if (this.isAtEnd() || (next?.type === "identifier" && next.value === "function")) {
                throw new ExpressionSyntaxError({ kind: "invalid", reason: "operand" }, { message: `Missing right operand for operator '${token.value}'.` });
            }
            const right = this.parseExpression(nextMinPrecedence);
            left = {
                type: "binary",
                operator: token.value,
                left,
                right,
            };
        }
        return left;
    }
    /** Reports whether every token has been consumed. */
    isAtEnd() {
        return this.index >= this.tokens.length;
    }
    /** Parses right-nested prefix operators followed by a primary with postfix accessors. */
    parsePrefix() {
        const token = this.peek();
        if (!token) {
            throw new ExpressionSyntaxError({ kind: "invalid", reason: "operand" });
        }
        if (token.type === "operator" && isUnaryOperator(token.value)) {
            this.consume();
            return {
                type: "unary",
                operator: token.value,
                argument: this.parsePrefix(),
            };
        }
        return this.parsePostfix(this.parsePrimary());
    }
    /** Parses one operand: dotted local name, literal, string, define reference, identifier or parenthesized group. */
    parsePrimary() {
        if (this.peek()?.type === "dot") {
            const firstSpan = this.peek()?.span;
            let name = "";
            while (this.match({ type: "dot" })) {
                name += ".";
            }
            const token = this.consume();
            if (token?.type === "identifier") {
                return {
                    type: "identifier",
                    name: name + token.value,
                    ...(firstSpan && {
                        span: createSourceSpan(firstSpan.start, token.span.end, firstSpan.line),
                    }),
                };
            }
            if (token?.type === "literal" && /^\d+$/.test(token.value)) {
                return {
                    type: "identifier",
                    name: name + token.value,
                    ...(firstSpan && {
                        span: createSourceSpan(firstSpan.start, token.span.end, firstSpan.line),
                    }),
                };
            }
            throw new ExpressionSyntaxError({ kind: "invalid", reason: "member" });
        }
        const token = this.consume();
        if (!token) {
            throw new ExpressionSyntaxError({ kind: "invalid", reason: "operand" });
        }
        switch (token.type) {
            case "expression":
                return token.node;
            case "literal": {
                const numericValue = parseLiteralValue(token.value);
                // Keep optional fields absent when unavailable and avoid allocating spread operands.
                const literal = { type: "literal", value: token.value };
                if (Number.isFinite(numericValue)) {
                    literal.numericValue = numericValue;
                }
                if (token.span) {
                    literal.span = token.span;
                }
                return literal;
            }
            case "string":
                return {
                    type: "string",
                    value: token.value,
                    quote: token.quote,
                    ...(token.span && { span: token.span }),
                };
            case "defineReference":
                return token.braced
                    ? {
                        type: "defineReference",
                        content: token.content,
                        braced: true,
                        ...(token.span && { span: token.span }),
                    }
                    : {
                        type: "defineReference",
                        name: token.name,
                        braced: false,
                        ...(token.span && { span: token.span }),
                    };
            case "identifier":
                return { type: "identifier", name: token.value, ...(token.span && { span: token.span }) };
            case "lparen": {
                const next = this.peek();
                if (next?.type === "identifier" && next.value === "function") {
                    throw new ExpressionSyntaxError({ kind: "invalid", reason: "operand" }, { message: "Empty parenthesized expression." });
                }
                const expression = this.parseExpression();
                this.expect("rparen");
                return { ...expression, parenthesized: true };
            }
            case "comma":
            case "dot":
            case "lbracket":
            case "operator":
            case "rbracket":
            case "rparen":
                break;
        }
        throw new ExpressionSyntaxError({ kind: "invalid", reason: "operand" }, { message: `Invalid number: ${this.sourceText.slice(token.offset ?? 0)}` });
    }
    /** Applies call, member and index postfixes; calls require identifiers and accessors require references. */
    parsePostfix(expression) {
        let current = expression;
        while (true) {
            if (this.match({ type: "lparen" })) {
                if (current.type !== "identifier") {
                    throw new ExpressionSyntaxError({ kind: "unsupported", reason: "postfix" });
                }
                current = {
                    type: "call",
                    callee: current,
                    arguments: this.parseCallArguments(),
                };
                continue;
            }
            if (this.match({ type: "dot" })) {
                if (!isReferenceExpressionNode(current)) {
                    throw new ExpressionSyntaxError({ kind: "unsupported", reason: "postfix" });
                }
                const property = this.consume();
                if (!property || property.type !== "identifier") {
                    throw new ExpressionSyntaxError({ kind: "invalid", reason: "member" });
                }
                current = {
                    type: "member",
                    object: current,
                    property: {
                        type: "identifier",
                        name: property.value,
                        ...(property.span && { span: property.span }),
                    },
                };
                continue;
            }
            if (this.match({ type: "lbracket" })) {
                if (!isReferenceExpressionNode(current)) {
                    throw new ExpressionSyntaxError({ kind: "unsupported", reason: "postfix" });
                }
                const indexExpression = this.parseExpression();
                this.expect("rbracket");
                current = {
                    type: "index",
                    object: current,
                    index: indexExpression,
                };
                continue;
            }
            return current;
        }
    }
    /** Parses comma-separated arguments after `(` through the closing `)`. */
    parseCallArguments() {
        const args = [];
        if (this.match({ type: "rparen" })) {
            return args;
        }
        do {
            args.push(this.parseExpression());
        } while (this.match({ type: "comma" }));
        this.expect("rparen");
        return args;
    }
    /**
     * Expects a value.
     * @param type The type.
     */
    expect(type) {
        const token = this.consume();
        if (!token || token.type !== type) {
            throw new ExpressionSyntaxError({ kind: "invalid", reason: "delimiter" }, {
                message: type === "rbracket" ? "Mismatched brackets in struct index" : "Mismatched parentheses.",
            });
        }
    }
    /** Consumes the next token only when its type matches, reporting whether it did. */
    match(expected) {
        const token = this.peek();
        if (token && token.type === expected.type) {
            this.index++;
            return true;
        }
        return false;
    }
    /** Returns the next token and advances; undefined past the end. */
    consume() {
        const token = this.tokens[this.index];
        this.index++;
        return token;
    }
    /** Returns the next token without advancing; undefined past the end. */
    peek() {
        return this.tokens[this.index];
    }
}
/**
 * Checks whether an operator is a binary operator.
 * @param value The operator to check.
 * @returns `true` when the operator is a binary operator.
 */
function isBinaryOperator(value) {
    return value in binaryPrecedence;
}
//# sourceMappingURL=expression-node.js.map