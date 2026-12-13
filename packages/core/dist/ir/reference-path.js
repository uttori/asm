/** Decompose syntax without rendering or reparsing; defines must bind before this boundary. */
export function referencePath(node) {
    const segments = [];
    let current = node;
    while (current.type === "member" || current.type === "index") {
        if (current.type === "member") {
            segments.push({ kind: "member", name: current.property.name });
        }
        else {
            segments.push({ kind: "index", expression: current.index });
        }
        current = current.object;
    }
    if (current.type !== "identifier") {
        return undefined;
    }
    // oxlint-disable-next-line unicorn/no-array-reverse -- The traversal owns this array until return, so reusing its storage is safe.
    return { root: current.name, segments: segments.reverse() };
}
//# sourceMappingURL=reference-path.js.map