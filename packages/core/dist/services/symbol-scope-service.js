/** Returns the forward or backward anonymous label bucket for a depth, if present. */
function relativeLabelBucket(table, depth) {
    return Object.hasOwn(table, depth) ? table[depth] : undefined;
}
/**
 * Selects the leading `count` accepted addresses in search order, keeping duplicate addresses.
 * The result equals sorting every accepted address (ascending for `direction` 1, descending
 * otherwise) and truncating to `count` entries.
 * @param table Relative-label bucket in definition order.
 * @param accept Candidate filter; must reject non-comparable (NaN) addresses.
 * @param direction Search direction.
 * @param count Number of nearest addresses required.
 * @returns Up to `count` addresses, nearest first.
 */
function nearestAddresses(table, accept, direction, count) {
    const nearest = [];
    for (const entry of table) {
        if (!accept(entry)) {
            continue;
        }
        if (nearest.length >= count) {
            const farthest = nearest.at(-1);
            if (farthest === undefined ||
                (direction === 1 ? entry.addr >= farthest : entry.addr <= farthest)) {
                continue;
            }
        }
        let index = nearest.length;
        while (index > 0 &&
            (direction === 1 ? nearest[index - 1] > entry.addr : nearest[index - 1] < entry.addr)) {
            index--;
        }
        nearest.splice(index, 0, entry.addr);
        if (nearest.length > count) {
            nearest.pop();
        }
    }
    return nearest;
}
/** Resolves, qualifies, and stores labels across namespaces, macros, and file-local rules. */
export class SymbolScopeService {
    host;
    bindingObserver;
    constructor(host) {
        this.host = host;
    }
    /** Canonical qualification is shared with numeric lookup; nested lookups restore their observer. */
    resolveLabelBinding(label) {
        let result;
        const previous = this.bindingObserver;
        this.bindingObserver = (name, entry) => {
            result = { name, entry };
        };
        try {
            this.tryGetLabelValue(label, false);
            return result;
        }
        finally {
            this.bindingObserver = previous;
        }
    }
    resolvedLabelValue(name, entry) {
        this.bindingObserver?.(name, entry);
        return entry.value;
    }
    /** Preserve every canonical alias, including labels synthesized inside macro and namespace scopes. */
    storeLabel(name, entry) {
        if (this.host.moduleIdentity !== undefined) {
            this.host.recordLabelBinding?.(name, entry);
        }
        this.host.labelTable.set(name, entry);
    }
    /**
     * Returns the current ca65-style object file name (last `.asm` on the include stack).
     * @returns The object-file basename, or empty when unknown.
     */
    objectFileKey() {
        const chain = [...this.host.includeStack, this.host.currentFile];
        for (let index = chain.length - 1; index >= 0; index--) {
            const base = fileBasename(chain[index] ?? "");
            if (base.toLowerCase().endsWith(".asm")) {
                return base;
            }
        }
        return fileBasename(this.host.currentFile);
    }
    /**
     * Qualifies a symbol for the active syntax profile's file-local rule.
     * Exported/imported names and cheap/sublabels stay unqualified.
     * @param name The source symbol name.
     * @returns The storage key.
     */
    qualifySymbolName(name) {
        if (!this.host.syntaxProfile.fileLocalSymbols) {
            return name;
        }
        if (this.host.globalSymbols.has(name)) {
            return name;
        }
        if (name.startsWith(".") || name.startsWith("@") || name.includes("::")) {
            return name;
        }
        const unit = this.host.moduleIdentity ?? this.objectFileKey();
        return unit ? `${unit}::${name}` : name;
    }
    /**
     * Adds a namespace inside a file-local qualifier (`unit::Namespace_Label`).
     * @param namespacePrefix The flattened namespace prefix.
     * @param label The already-qualified or plain label.
     * @returns The namespace-qualified storage key.
     */
    qualifyNamespaceAlias(namespacePrefix, label) {
        if (this.host.syntaxProfile.fileLocalSymbols) {
            const separator = label.indexOf("::");
            if (separator !== -1) {
                return `${label.slice(0, separator + 2)}${namespacePrefix}_${label.slice(separator + 2)}`;
            }
        }
        return `${namespacePrefix}_${label}`;
    }
    /**
     * Maps a cheap-local `@name` onto the existing single-dot sublabel form.
     * @param name The label token, without a trailing colon.
     * @returns The rewritten name.
     */
    toCheapDotLabel(name) {
        const prefix = this.host.syntaxProfile.cheapLocalPrefix;
        if (prefix && name.startsWith(prefix) && name.length > prefix.length) {
            return `.${name.slice(prefix.length)}`;
        }
        return name;
    }
    /** Walks underscore segments to find the nearest hierarchy-modifying ancestor label. */
    findNearestHierarchyAncestor(label) {
        for (let i = label.length - 1; i >= 0; i--) {
            if (label[i] !== "_") {
                continue;
            }
            const candidate = label.slice(0, i);
            if (!candidate) {
                continue;
            }
            const entry = this.host.labelTable.get(candidate);
            if (entry?.modifiesHierarchy) {
                return candidate;
            }
        }
        return null;
    }
    /** Builds outer-to-inner label ancestry, stopping at the active global root when applicable. */
    getHierarchyChain(label) {
        const rootLabel = this.host.currentGlobalParentLabel;
        const rootApplies = Boolean(rootLabel) && (label === rootLabel || label.startsWith(`${rootLabel}_`));
        const chain = [label];
        let cursor = label;
        while (true) {
            const explicitParent = this.host.labelParents.get(cursor);
            const parent = explicitParent === undefined ? this.findNearestHierarchyAncestor(cursor) : explicitParent;
            if (!parent) {
                break;
            }
            chain.unshift(parent);
            // Labels such as `arthur_sprites` can coexist with unrelated globals like
            // `arthur`. Once we have climbed back to the active global root, stop so
            // shorter prefix labels do not hijack nested local ancestry.
            if (rootApplies && parent === rootLabel) {
                break;
            }
            cursor = parent;
        }
        return chain;
    }
    /** Lists every strict underscore prefix of a label from longest to shortest. */
    getAncestorPrefixes(label) {
        const prefixes = [];
        for (let i = label.length - 1; i >= 0; i--) {
            if (label[i] !== "_") {
                continue;
            }
            const candidate = label.slice(0, i);
            if (candidate) {
                prefixes.push(candidate);
            }
        }
        return prefixes;
    }
    /** Resolves the parent label for cheap-local references given leading dot count. */
    getScopedParentLabel(dotCount) {
        const current = this.host.currentParentLabel;
        if (dotCount === 1) {
            if (this.host.currentGlobalParentLabel) {
                return this.host.currentGlobalParentLabel;
            }
            if (this.host.currentParentIsGlobal) {
                // Global labels such as `stage1_earthquake_tiles` legitimately contain
                // underscores. Preserve the full global label as the parent for `.child`
                // definitions instead of treating those underscores as hierarchy breaks.
                return current;
            }
            const chain = this.getHierarchyChain(current);
            return chain[0] ?? current;
        }
        if (this.host.currentParentIsGlobal) {
            return current;
        }
        const chain = this.getHierarchyChain(current);
        const targetDepth = dotCount - 1;
        return chain[targetDepth] ?? current;
    }
    /**
     * Checks if a label is in scope.
     * @param identifier The label to check.
     * @returns `true` if the label is in scope, `false` otherwise.
     */
    hasLabelInScope(identifier) {
        const qualified = this.qualifySymbolName(identifier);
        return (this.host.labelTable.has(identifier) ||
            (qualified !== identifier && this.host.labelTable.has(qualified)) ||
            (this.host.currentNamespace
                ? this.host.labelTable.has(`${this.host.currentNamespace}_${identifier}`)
                : false));
    }
    /**
     * Handles a relative label.
     * @param label The label to handle.
     * @returns The address of the label.
     */
    handleRelativeLabel(label) {
        const isPositive = label.includes("+");
        const depth = isPositive ? (label.match(/\+/g) ?? []).length : (label.match(/-/g) ?? []).length;
        return this.declareRelativeLabel({
            direction: isPositive ? 1 : -1,
            depth,
            macroLocal: label.startsWith("?"),
            spelling: label,
        });
    }
    /** Declare a parsed relative-label stream; spelling is retained only for diagnostics. */
    declareRelativeLabel({ direction, depth, macroLocal: isMacroLocal, spelling: label, }) {
        const isPositive = direction === 1;
        const targetAddress = this.host.currentTargetAddress;
        if (this.host.enforceResolvedLabels) {
            if (isPositive) {
                const forwardLabels = relativeLabelBucket(this.host.forwardLabels, depth);
                if (!forwardLabels || forwardLabels.length === 0) {
                    throw new Error(`Error: Undefined forward label '${label}'.`);
                }
            }
            else {
                const backwardLabels = relativeLabelBucket(this.host.backwardLabels, depth);
                if (!backwardLabels || backwardLabels.length === 0) {
                    throw new Error(`Error: Undefined backward label '${label}'.`);
                }
            }
            this.host.recordLabelLocation?.(label.trim(), true);
            return targetAddress;
        }
        if (isPositive) {
            if (!relativeLabelBucket(this.host.forwardLabels, depth)) {
                this.host.forwardLabels[depth] = [];
            }
            if (isMacroLocal && this.host.inMacroExpansion) {
                this.host.forwardLabels[depth].push({
                    addr: targetAddress,
                    ...(this.host.moduleSection ? { section: this.host.moduleSection } : {}),
                    macroInstance: this.host.macroLabelInstance,
                });
            }
            else {
                this.host.forwardLabels[depth].push({
                    addr: targetAddress,
                    ...(this.host.moduleSection ? { section: this.host.moduleSection } : {}),
                });
            }
        }
        else {
            if (!relativeLabelBucket(this.host.backwardLabels, depth)) {
                this.host.backwardLabels[depth] = [];
            }
            if (isMacroLocal && this.host.inMacroExpansion) {
                this.host.backwardLabels[depth].push({
                    addr: targetAddress,
                    ...(this.host.moduleSection ? { section: this.host.moduleSection } : {}),
                    macroInstance: this.host.macroLabelInstance,
                });
            }
            else {
                this.host.backwardLabels[depth].push({
                    addr: targetAddress,
                    ...(this.host.moduleSection ? { section: this.host.moduleSection } : {}),
                });
            }
        }
        return targetAddress;
    }
    /**
     * Records a ca65 unnamed label (`:`). Stored at Asar depth 0 so `+`/`-` streams stay intact.
     * `:+` / `:++` skip N labels in this single stream rather than using Asar's per-depth tables.
     * @returns The address of the unnamed label.
     */
    handleUnnamedLabel() {
        const targetAddress = this.host.currentTargetAddress;
        if (this.host.enforceResolvedLabels) {
            const forwardLabels = relativeLabelBucket(this.host.forwardLabels, 0);
            if (!forwardLabels || forwardLabels.length === 0) {
                throw new Error("Error: Undefined unnamed label ':'.");
            }
            this.host.recordLabelLocation?.(":", true);
            return targetAddress;
        }
        if (!relativeLabelBucket(this.host.forwardLabels, 0)) {
            this.host.forwardLabels[0] = [];
        }
        if (!relativeLabelBucket(this.host.backwardLabels, 0)) {
            this.host.backwardLabels[0] = [];
        }
        const entry = {
            addr: targetAddress,
            unit: this.host.moduleIdentity ?? this.objectFileKey(),
            section: this.host.moduleSection,
        };
        this.host.forwardLabels[0].push(entry);
        this.host.backwardLabels[0].push({
            addr: targetAddress,
            unit: entry.unit,
            section: entry.section,
        });
        return targetAddress;
    }
    /**
     * Resolves a ca65 unnamed-label reference (`:+`, `:++`, `:-`, `:--`).
     * @param label The reference token.
     * @param [currentAddressOverride] PC to search from.
     * @returns The target address.
     */
    findUnnamedLabel(label, currentAddressOverride) {
        const parsed = parseUnnamedLabelReference(label);
        if (!parsed) {
            throw new Error(`Error: Invalid unnamed label '${label}'.`);
        }
        const currentAddress = currentAddressOverride ?? this.host.currentTargetAddress;
        if (!this.host.enforceResolvedLabels) {
            return 0;
        }
        const table = relativeLabelBucket(parsed.direction === 1 ? this.host.forwardLabels : this.host.backwardLabels, 0);
        if (!table || table.length === 0) {
            throw new Error(`Error: No unnamed label '${label}' found ${parsed.direction === 1 ? "after" : "before"} ${currentAddress.toString(16)}.`);
        }
        const unit = this.host.moduleIdentity ?? this.objectFileKey();
        const ordered = nearestAddresses(table, (entry) => (!entry.unit || entry.unit === unit) &&
            (!this.host.moduleIdentity || entry.section === this.host.moduleSection) &&
            (parsed.direction === 1 ? entry.addr > currentAddress : entry.addr < currentAddress), parsed.direction, parsed.count);
        if (ordered.length < parsed.count) {
            throw new Error(`Error: No unnamed label '${label}' found ${parsed.direction === 1 ? "after" : "before"} ${currentAddress.toString(16)}.`);
        }
        return ordered[parsed.count - 1];
    }
    /** Resolve a typed relative stream without recognizing its spelling again. */
    resolveRelativeReference(reference, address = this.host.currentTargetAddress) {
        const { direction, count, stream, text } = reference;
        if (stream === "unnamed") {
            if (!this.host.enforceResolvedLabels) {
                return 0;
            }
            const table = relativeLabelBucket(direction === 1 ? this.host.forwardLabels : this.host.backwardLabels, 0) ?? [];
            const unit = this.host.moduleIdentity ?? this.objectFileKey();
            const values = nearestAddresses(table, (entry) => (!entry.unit || entry.unit === unit) &&
                (!this.host.moduleIdentity || entry.section === this.host.moduleSection) &&
                (direction === 1 ? entry.addr > address : entry.addr < address), direction, count);
            if (values.length < count) {
                throw new Error(`Error: No unnamed label '${text}' found ${direction === 1 ? "after" : "before"} ${address.toString(16)}.`);
            }
            return values[count - 1];
        }
        if ((direction === 1 && !this.host.enforceResolvedLabels) ||
            (direction === -1 && this.host.isDefinitionCollectionStage)) {
            return 0;
        }
        const table = relativeLabelBucket(direction === 1 ? this.host.forwardLabels : this.host.backwardLabels, count) ?? [];
        const local = stream === "macro" && this.host.inMacroExpansion;
        let nearest;
        for (const entry of table) {
            // Numeric offsets from different sections belong to different relative-label streams.
            if (this.host.moduleIdentity && entry.section !== this.host.moduleSection) {
                continue;
            }
            if (local ? entry.macroInstance !== this.host.macroLabelInstance : Boolean(entry.macroInstance)) {
                continue;
            }
            // Ordinary forward references include same-address inline labels; macro and backward streams are strict.
            const valid = direction === -1
                ? entry.addr < address
                : entry.addr >= address && (!local || entry.addr > address);
            if (valid &&
                (nearest === undefined || (direction === 1 ? entry.addr < nearest : entry.addr > nearest))) {
                nearest = entry.addr;
            }
        }
        if (nearest === undefined) {
            throw new Error(`Error: No ${direction === 1 ? "+" : "-"} label '${text}' found ${direction === 1 ? "after" : "before"} ${address.toString(16)}.`);
        }
        return nearest;
    }
    /**
     * Finds the next label.
     * @param label The label to find.
     * @param currentAddressOverride The current address to override.
     * @returns The address of the next label.
     */
    findNextLabel(label, currentAddressOverride) {
        const isPositive = label.includes("+");
        const depth = isPositive ? (label.match(/\+/g) ?? []).length : (label.match(/-/g) ?? []).length;
        const currentAddress = currentAddressOverride ?? this.host.currentTargetAddress;
        const isMacroLocal = label.startsWith("?");
        if (!this.host.enforceResolvedLabels) {
            return 0;
        }
        const forwardLabels = relativeLabelBucket(this.host.forwardLabels, depth);
        if (!forwardLabels || forwardLabels.length === 0) {
            throw new Error(`Error: No + label '${label}' found after ${currentAddress.toString(16)}.`);
        }
        const possibleTargets = forwardLabels
            .filter((entry) => {
            // Section offsets are comparable only within their own relative-label stream.
            if (this.host.moduleIdentity && entry.section !== this.host.moduleSection) {
                return false;
            }
            if (isMacroLocal && this.host.inMacroExpansion) {
                return (entry.addr > currentAddress && entry.macroInstance === this.host.macroLabelInstance);
            }
            // Inline constructs such as `bcs + : +:` define the target label at the
            // branch reference address itself (right after the branch instruction),
            // so treat same-address forward labels as valid next targets.
            return entry.addr >= currentAddress && !entry.macroInstance;
        })
            .map((entry) => entry.addr);
        if (possibleTargets.length === 0) {
            throw new Error(`Error: No + label '${label}' found after ${currentAddress.toString(16)}.`);
        }
        // Generated source can define more local labels than V8 permits as function arguments.
        return possibleTargets.reduce((nearest, address) => Math.min(nearest, address), Infinity);
    }
    /**
     * Finds the previous label.
     * @param label The label to find.
     * @param currentAddressOverride The current address to override.
     * @returns The address of the previous label.
     */
    findPreviousLabel(label, currentAddressOverride) {
        const isPositive = label.includes("+");
        const depth = isPositive ? (label.match(/\+/g) ?? []).length : (label.match(/-/g) ?? []).length;
        const currentAddress = currentAddressOverride ?? this.host.currentTargetAddress;
        const isMacroLocal = label.startsWith("?");
        if (this.host.isDefinitionCollectionStage) {
            return 0;
        }
        const backwardLabels = relativeLabelBucket(this.host.backwardLabels, depth);
        if (!backwardLabels || backwardLabels.length === 0) {
            throw new Error(`Error: No - label '${label}' found before ${currentAddress.toString(16)}.`);
        }
        const possibleTargets = backwardLabels
            .filter((entry) => {
            // Section offsets are comparable only within their own relative-label stream.
            if (this.host.moduleIdentity && entry.section !== this.host.moduleSection) {
                return false;
            }
            if (isMacroLocal && this.host.inMacroExpansion) {
                return (entry.addr < currentAddress && entry.macroInstance === this.host.macroLabelInstance);
            }
            return entry.addr < currentAddress && !entry.macroInstance;
        })
            .map((entry) => entry.addr);
        if (possibleTargets.length === 0) {
            throw new Error(`Error: No - label '${label}' found before ${currentAddress.toString(16)}.`);
        }
        // Fold candidates without changing nearest-label selection or expanding the call stack.
        return possibleTargets.reduce((nearest, address) => Math.max(nearest, address), -Infinity);
    }
    /**
     * Sets a label.
     * @param label The label to set.
     * @param value The value of the label.
     * @param isStatic Whether the label is static.
     * @param isMacroLabel Whether the label is a macro label.
     * @param isGlobal Whether the label is global.
     * @param modifiesHierarchy Whether the label modifies the hierarchy.
     * @param byteSize Realized byte extent, when the declaration names an asset region.
     */
    setLabel(label, value, isStatic = false, isMacroLabel = false, isGlobal = false, modifiesHierarchy = true, byteSize) {
        let fullLabel = label;
        let directScopeLabel = null;
        const extent = byteSize === undefined ? {} : { byteSize };
        if (isMacroLabel && (label.startsWith("?") || label.startsWith("#"))) {
            const prefix = label.charAt(0);
            const labelName = label.substring(1);
            const macroModifiesHierarchy = prefix !== "#";
            if (prefix === "?") {
                if (labelName.startsWith(".")) {
                    let recentMainLabel = "";
                    for (const [key, entry] of this.host.labelTable.entries()) {
                        if (entry.isMacroLabel &&
                            key.startsWith(`:macro_${this.host.macroLabelInstance}_`) &&
                            !key.includes("_SubLabel_")) {
                            const labelPart = key.substring(`:macro_${this.host.macroLabelInstance}_`.length);
                            if (!labelPart.startsWith(".")) {
                                recentMainLabel = labelPart;
                            }
                        }
                    }
                    fullLabel = `:macro_${this.host.macroLabelInstance}_${labelName}`;
                    if (recentMainLabel) {
                        const subLabelWithoutDot = labelName.substring(1);
                        const parentChildLabel = `:macro_${this.host.macroLabelInstance}_${recentMainLabel}_${subLabelWithoutDot}`;
                        const subAddr = value ?? this.host.currentTargetAddress;
                        this.storeLabel(parentChildLabel, {
                            ...extent,
                            value: subAddr,
                            isStatic,
                            isMacroLabel: true,
                            macroInstance: this.host.macroLabelInstance,
                            modifiesHierarchy: macroModifiesHierarchy,
                        });
                    }
                }
                else {
                    fullLabel = `:macro_${this.host.macroLabelInstance}_${labelName}`;
                }
            }
            else {
                fullLabel =
                    this.host.currentNamespace && !isGlobal
                        ? `${this.host.currentNamespace}_${labelName}`
                        : labelName;
            }
        }
        else if (!label.includes(":")) {
            const namespacePrefix = this.host.namespaceNestingEnabled
                ? this.host.namespaceNestingPath.join("_")
                : this.host.currentNamespace;
            if (this.host.currentNamespace && !isGlobal) {
                if (!label.startsWith(`${namespacePrefix}_`)) {
                    fullLabel = `${namespacePrefix}_${label}`;
                    if (this.host.namespaceNestingEnabled &&
                        this.host.namespaceNestingPath.length > 0 &&
                        modifiesHierarchy) {
                        const leafNamespace = this.host.namespaceNestingPath[this.host.namespaceNestingPath.length - 1];
                        const leafLabel = `${leafNamespace}_${label}`;
                        const addr = value ?? this.host.currentTargetAddress;
                        this.storeLabel(leafLabel, {
                            ...extent,
                            value: addr,
                            isStatic,
                            isMacroLabel,
                            macroInstance: isMacroLabel ? this.host.macroLabelInstance : undefined,
                            modifiesHierarchy,
                        });
                        for (let i = this.host.namespaceNestingPath.length - 2; i >= 0; i--) {
                            const partialPath = this.host.namespaceNestingPath.slice(i);
                            const partialLabel = `${partialPath.join("_")}_${label}`;
                            this.storeLabel(partialLabel, {
                                ...extent,
                                value: addr,
                                isStatic,
                                isMacroLabel,
                                macroInstance: isMacroLabel ? this.host.macroLabelInstance : undefined,
                                modifiesHierarchy,
                            });
                        }
                    }
                }
                if (label.includes("_") && !label.startsWith(`${namespacePrefix}_`)) {
                    directScopeLabel = label;
                }
            }
            else {
                fullLabel = label;
            }
        }
        const addr = value ?? this.host.currentTargetAddress;
        if (this.host.isDefinitionCollectionStage) {
            if (modifiesHierarchy && !label.startsWith(".")) {
                this.host.currentParentLabel = fullLabel;
                this.host.currentParentIsGlobal = isGlobal;
            }
            this.storeLabel(fullLabel, {
                ...extent,
                value: addr,
                isStatic,
                isMacroLabel,
                macroInstance: isMacroLabel ? this.host.macroLabelInstance : undefined,
                modifiesHierarchy,
            });
            this.host.recordSymbolDefinition("label", fullLabel, {
                value: addr,
                containerName: this.symbolContainerName(fullLabel, isGlobal),
            });
            if (directScopeLabel) {
                this.storeLabel(directScopeLabel, {
                    ...extent,
                    value: addr,
                    isStatic,
                    isMacroLabel,
                    macroInstance: isMacroLabel ? this.host.macroLabelInstance : undefined,
                    modifiesHierarchy: false,
                });
            }
            return;
        }
        if (this.host.enforceResolvedLabels) {
            const existingEntry = this.host.labelTable.get(fullLabel);
            if (existingEntry) {
                if (existingEntry.isStatic !== isStatic) {
                    throw new Error(`Label '${fullLabel}' is not static and cannot be used in conditionals.`);
                }
                if (!isStatic && existingEntry.value !== addr && !isMacroLabel) {
                    throw new Error(`Label "${fullLabel}" changed from $${existingEntry.value.toString(16)} to $${addr.toString(16)}`);
                }
            }
        }
        if (modifiesHierarchy && !label.startsWith(".")) {
            this.host.currentParentLabel = fullLabel;
            this.host.currentParentIsGlobal = isGlobal;
        }
        this.storeLabel(fullLabel, {
            ...extent,
            value: addr,
            isStatic,
            isMacroLabel,
            macroInstance: isMacroLabel ? this.host.macroLabelInstance : undefined,
            modifiesHierarchy,
        });
        this.host.recordSymbolDefinition("label", fullLabel, {
            value: addr,
            containerName: this.symbolContainerName(fullLabel, isGlobal),
        });
        // Explicit values also bind equates and synthetic asset symbols, which have no label line.
        if (value === undefined) {
            this.host.recordLabelLocation?.(fullLabel);
        }
        if (directScopeLabel) {
            this.storeLabel(directScopeLabel, {
                ...extent,
                value: addr,
                isStatic,
                isMacroLabel,
                macroInstance: isMacroLabel ? this.host.macroLabelInstance : undefined,
                modifiesHierarchy: false,
            });
        }
    }
    /**
     * Resolves a struct member.
     * @param compoundId The compound ID of the struct member.
     * @returns The address of the struct member.
     */
    resolveStructMember(compoundId) {
        const firstId = compoundId.trim().match(/^([A-Z_a-z]\w*)/)?.[1];
        if (!firstId || !this.host.structs.has(firstId)) {
            throw new Error(`Struct not found: ${compoundId}`);
        }
        let rest = compoundId.substring(firstId.length).trim();
        let base = 0;
        let currentStruct = this.host.structs.get(firstId);
        if (!currentStruct) {
            throw new Error(`Struct not found: ${compoundId}`);
        }
        while (rest.length > 0) {
            if (rest.startsWith(".")) {
                rest = rest.substring(1).trim();
                const memberMatch = rest.match(/^([A-Z_a-z]\w*)/);
                if (!memberMatch) {
                    throw new Error(`Invalid struct member: ${compoundId}`);
                }
                const memberName = memberMatch[1];
                rest = rest.substring(memberName.length).trim();
                const memberOffset = currentStruct.labels.get(memberName);
                if (memberOffset !== undefined) {
                    return base + memberOffset;
                }
                const childStruct = this.host.structs.get(memberName);
                if (childStruct && childStruct.parent === currentStruct.name) {
                    currentStruct = childStruct;
                }
                else {
                    throw new Error(`Struct member not found: ${currentStruct.name}.${memberName}`);
                }
            }
            else if (rest.startsWith("[")) {
                const bracketEnd = rest.indexOf("]");
                if (bracketEnd === -1) {
                    throw new Error(`Unclosed [ in struct ref: ${compoundId}`);
                }
                const indexStr = rest.substring(1, bracketEnd).trim();
                const index = Number.parseInt(indexStr, 10);
                if (Number.isNaN(index)) {
                    throw new Error(`Invalid struct index: ${indexStr}`);
                }
                rest = rest.substring(bracketEnd + 1).trim();
                base += index * currentStruct.size;
            }
            else {
                break;
            }
        }
        return base;
    }
    /**
     * Gets the value of a label.
     * @param label The label to get the value of.
     * @param requireStatic Whether the label must be static.
     * @returns The value of the label.
     */
    getLabelValue(label, requireStatic) {
        const value = this.tryGetLabelValue(label, requireStatic);
        if (value !== undefined) {
            return value;
        }
        if (this.host.isDefinitionCollectionStage) {
            return 0;
        }
        throw new Error(`Error: Label '${label}' not found.`);
    }
    /**
     * Tries to get a scoped label value without allocating an Error for a miss.
     * @param label The label to get the value of.
     * @param requireStatic Whether the label must be static.
     * @returns The value, or undefined when not found.
     */
    tryGetLabelValue(label, requireStatic) {
        if (parseUnnamedLabelReference(label)) {
            if (!this.host.enforceResolvedLabels) {
                return undefined;
            }
            return this.findUnnamedLabel(label);
        }
        const cheap = this.toCheapDotLabel(label);
        if (cheap !== label) {
            return this.tryGetLabelValue(cheap, requireStatic);
        }
        if (label.startsWith(".") && this.host.currentParentLabel) {
            let dotCount = 0;
            while (label[dotCount] === ".") {
                dotCount++;
            }
            const localName = label.substring(dotCount);
            const candidates = new Set();
            const nestedLocalParts = localName.split("_").filter(Boolean);
            const hierarchyChain = this.getHierarchyChain(this.host.currentParentLabel);
            let currentLocalName;
            if (hierarchyChain.length >= 2) {
                const parentPrefix = `${hierarchyChain[hierarchyChain.length - 2]}_`;
                if (this.host.currentParentLabel.startsWith(parentPrefix)) {
                    currentLocalName = this.host.currentParentLabel.slice(parentPrefix.length);
                }
            }
            const addCandidate = (candidate) => {
                if (candidate === this.host.currentParentLabel && currentLocalName !== localName) {
                    return;
                }
                candidates.add(candidate);
            };
            const addExactLocalCandidate = (parentPrefix) => {
                addCandidate(`${parentPrefix}_${localName}`);
            };
            const addShortenedLocalCandidates = (parentPrefix) => {
                // Local labels such as `.idx_beginner` are used to reference nested
                // multi-dot labels defined under `.idx` as `..beginner`. Since `_` is
                // both a legal label character and our hierarchy separator, also try
                // progressively shorter local tails against ancestor prefixes.
                for (let i = 1; i < nestedLocalParts.length; i++) {
                    addCandidate(`${parentPrefix}_${nestedLocalParts.slice(i).join("_")}`);
                }
            };
            // Prefer labels nested directly under the current local block. Source
            // trees such as `.underwear` -> `..idle` rely on this producing
            // `parent_underwear_idle` rather than collapsing back to an ancestor.
            addExactLocalCandidate(this.host.currentParentLabel);
            for (const ancestorPrefix of this.getAncestorPrefixes(this.host.currentParentLabel)) {
                addExactLocalCandidate(ancestorPrefix);
            }
            for (let i = hierarchyChain.length - 2; i >= 0; i--) {
                addExactLocalCandidate(hierarchyChain[i]);
            }
            addShortenedLocalCandidates(this.host.currentParentLabel);
            for (const ancestorPrefix of this.getAncestorPrefixes(this.host.currentParentLabel)) {
                addShortenedLocalCandidates(ancestorPrefix);
            }
            for (let i = hierarchyChain.length - 2; i >= 0; i--) {
                addShortenedLocalCandidates(hierarchyChain[i]);
            }
            for (const candidate of candidates) {
                const value = this.tryGetLabelValueDirect(candidate, requireStatic);
                if (value !== undefined) {
                    return value;
                }
            }
        }
        const qualified = this.qualifySymbolName(label);
        if (qualified !== label) {
            const scoped = this.tryGetLabelValueDirect(qualified, requireStatic);
            if (scoped !== undefined) {
                return scoped;
            }
        }
        const isMacroLabelRef = label.startsWith("?");
        if (isMacroLabelRef && this.host.inMacroExpansion) {
            const labelName = label.substring(1);
            if (labelName.includes("_")) {
                const [parentPart, subPart] = labelName.split("_", 2);
                const childLabel = `:macro_${this.host.macroLabelInstance}_.${subPart}`;
                const childEntry = this.host.labelTable.get(childLabel);
                if (childEntry) {
                    if (requireStatic && !childEntry.isStatic) {
                        throw new Error(`Error: Non-static macro label '${label}' used in conditional.`);
                    }
                    return this.resolvedLabelValue(childLabel, childEntry);
                }
                const parentChildLabel = `:macro_${this.host.macroLabelInstance}_${parentPart}_${subPart}`;
                const parentChildEntry = this.host.labelTable.get(parentChildLabel);
                if (parentChildEntry) {
                    if (requireStatic && !parentChildEntry.isStatic) {
                        throw new Error(`Error: Non-static macro label '${label}' used in conditional.`);
                    }
                    return this.resolvedLabelValue(parentChildLabel, parentChildEntry);
                }
            }
            const macroLabel = `:macro_${this.host.macroLabelInstance}_${labelName}`;
            const macroEntry = this.host.labelTable.get(macroLabel);
            if (macroEntry) {
                if (requireStatic && !macroEntry.isStatic) {
                    throw new Error(`Error: Non-static macro label '${label}' used in conditional.`);
                }
                return this.resolvedLabelValue(macroLabel, macroEntry);
            }
            if (labelName.startsWith(".")) {
                const macroLabelNoDot = `:macro_${this.host.macroLabelInstance}_${labelName}`;
                const macroNoDotEntry = this.host.labelTable.get(macroLabelNoDot);
                if (macroNoDotEntry) {
                    if (requireStatic && !macroNoDotEntry.isStatic) {
                        throw new Error(`Error: Non-static macro label '${label}' used in conditional.`);
                    }
                    return this.resolvedLabelValue(macroLabelNoDot, macroNoDotEntry);
                }
            }
        }
        if (label.includes(":") || label.includes("_")) {
            return this.tryGetLabelValueDirect(label, requireStatic);
        }
        if (this.host.namespaceNestingEnabled && this.host.namespaceNestingPath.length > 0) {
            for (let i = this.host.namespaceNestingPath.length; i >= 0; i--) {
                const namespacePath = this.host.namespaceNestingPath.slice(0, i);
                const namespacePrefix = namespacePath.join("_");
                const fullLabel = namespacePrefix ? `${namespacePrefix}_${label}` : label;
                const value = this.tryGetLabelValueDirect(fullLabel, requireStatic);
                if (value !== undefined) {
                    return value;
                }
            }
        }
        if (this.host.currentNamespace) {
            const value = this.tryGetLabelValueDirect(`${this.host.currentNamespace}_${label}`, requireStatic);
            if (value !== undefined) {
                return value;
            }
            // Object namespaces frequently reference shared globals such as
            // `difficulty`. If the namespaced symbol is absent, fall back to the
            // unqualified global label before reporting an error.
        }
        return this.tryGetLabelValueDirect(label, requireStatic);
    }
    /**
     * Gets the value of a label directly.
     * @param label The label to get the value of.
     * @param requireStatic Whether the label must be static.
     * @returns The value of the label.
     */
    getLabelValueDirect(label, requireStatic) {
        const value = this.tryGetLabelValueDirect(label, requireStatic);
        if (value !== undefined) {
            return value;
        }
        if (this.host.isDefinitionCollectionStage) {
            return 0;
        }
        throw new Error(`Error: Label '${label}' not found.`);
    }
    /**
     * Tries a direct label lookup without allocating an Error for ordinary misses.
     * @param label The label to get the value of.
     * @param requireStatic Whether the label must be static.
     * @returns The value, or undefined when not found.
     */
    tryGetLabelValueDirect(label, requireStatic) {
        if (label.includes("_") && !label.includes(":")) {
            const parts = label.split("_");
            if (parts.length === 2) {
                const parentLabel = parts[0];
                const localLabel = `.${parts[1]}`;
                const combinedLabel = `${parentLabel}_${localLabel.replace(/^\./, "")}`;
                const combinedEntry = this.host.labelTable.get(combinedLabel);
                if (combinedEntry) {
                    if (requireStatic && !combinedEntry.isStatic) {
                        throw new Error(`Error: Non-static label '${combinedLabel}' used in conditional.`);
                    }
                    return this.resolvedLabelValue(combinedLabel, combinedEntry);
                }
                const localEntry = this.host.labelTable.get(localLabel);
                if (localEntry) {
                    if (requireStatic && !localEntry.isStatic) {
                        throw new Error(`Error: Non-static label '${localLabel}' used in conditional.`);
                    }
                    return this.resolvedLabelValue(localLabel, localEntry);
                }
            }
        }
        const entry = this.host.labelTable.get(label);
        if (!entry) {
            return undefined;
        }
        if (requireStatic && !entry.isStatic) {
            throw new Error(`Error: Non-static label '${label}' used in conditional.`);
        }
        return this.resolvedLabelValue(label, entry);
    }
    /**
     * Gets the size of a struct, extension, or realized asset region.
     * @param identifier The identifier of the struct or extension.
     * @param [baseOnly] If true, returns only the base size without extensions.
     * @returns The size of the struct or extension.
     * @throws {Error} If the struct or extension doesn't exist.
     */
    getObjectSize(identifier, baseOnly = false) {
        let workingIdentifier = identifier;
        if (workingIdentifier.startsWith('"') && workingIdentifier.endsWith('"')) {
            workingIdentifier = workingIdentifier.substring(1, workingIdentifier.length - 1);
        }
        const directDef = this.host.structs.get(workingIdentifier);
        if (directDef) {
            if (baseOnly) {
                return directDef.size;
            }
            return !directDef.parent ? directDef.size + directDef.extensionSize : directDef.size;
        }
        const regionSize = this.resolveLabelBinding(workingIdentifier)?.entry.byteSize;
        if (regionSize !== undefined) {
            return regionSize;
        }
        if (workingIdentifier.includes(".")) {
            const parts = workingIdentifier.split(".").filter(Boolean);
            let current = parts[0];
            if (!this.host.structs.has(current)) {
                throw new Error(`Struct '${workingIdentifier}' doesn't exist.`);
            }
            for (let i = 1; i < parts.length; i++) {
                const child = parts[i];
                const childDef = this.host.structs.get(child);
                if (!childDef || childDef.parent !== current) {
                    throw new Error(`Struct '${workingIdentifier}' doesn't exist.`);
                }
                current = child;
            }
            workingIdentifier = current;
        }
        if (!this.host.structs.has(workingIdentifier)) {
            throw new Error(`Struct '${workingIdentifier}' doesn't exist.`);
        }
        const def = this.host.structs.get(workingIdentifier);
        if (!def) {
            throw new Error(`Struct '${workingIdentifier}' doesn't exist.`);
        }
        if (baseOnly) {
            return def.size;
        }
        return !def.parent ? def.size + def.extensionSize : def.size;
    }
    /**
     * Returns the outline container for a stored label name.
     * Sublabels nest under their parent. Namespaced labels nest under the namespace.
     * @param fullLabel The stored label name.
     * @param isGlobal Whether the label is global.
     * @returns The container name, if any.
     */
    symbolContainerName(fullLabel, isGlobal) {
        const parent = this.host.labelParents.get(fullLabel);
        if (parent) {
            return parent;
        }
        if (!isGlobal &&
            this.host.currentNamespace &&
            fullLabel.startsWith(`${this.host.currentNamespace}_`)) {
            return this.host.currentNamespace;
        }
        return undefined;
    }
    /**
     * Handles a label definition.
     * @param labelName The name of the label.
     */
    handleLabelDefinition(labelName) {
        labelName = this.toCheapDotLabel(labelName);
        if (!(labelName.startsWith(".") || labelName.startsWith("#."))) {
            labelName = this.qualifySymbolName(labelName);
        }
        if (labelName.startsWith(".") || labelName.startsWith("#.")) {
            if (!this.host.currentParentLabel) {
                throw new Error("Sublabel without parent label");
            }
            const isHashLabel = labelName.startsWith("#");
            const modifiesHierarchy = !isHashLabel;
            let dotCount = 0;
            while (labelName[dotCount] === ".") {
                dotCount++;
            }
            const subLabelName = labelName.substring(dotCount);
            const parentLabel = this.getScopedParentLabel(dotCount);
            const directScopeLabel = `${parentLabel}_${subLabelName}`;
            this.host.labelParents.set(directScopeLabel, parentLabel);
            if (this.host.currentNamespace) {
                const namespacePrefix = this.host.namespaceNestingEnabled
                    ? this.host.namespaceNestingPath.join("_")
                    : this.host.currentNamespace;
                if (!directScopeLabel.startsWith(`${namespacePrefix}_`)) {
                    // Pre-populate labelParents for the namespace-qualified compound label so
                    // symbolContainerName resolves "bars_create" rather than falling back to
                    // the namespace root "bars". Must happen before setLabel is called so the
                    // containerName written into symbolDefinitions is correct from the first write.
                    const namespacedLabel = this.qualifyNamespaceAlias(namespacePrefix, directScopeLabel);
                    const qualifiedParent = this.qualifyNamespaceAlias(namespacePrefix, parentLabel);
                    this.host.labelParents.set(namespacedLabel, qualifiedParent);
                    this.setLabel(directScopeLabel, undefined, false, false, false, modifiesHierarchy);
                    if (modifiesHierarchy) {
                        this.host.currentParentLabel = directScopeLabel;
                        this.host.currentParentIsGlobal = dotCount === 1;
                    }
                    this.setLabel(namespacedLabel, undefined, false, false, false, modifiesHierarchy);
                    return;
                }
            }
            this.setLabel(directScopeLabel, undefined, false, false, false, modifiesHierarchy);
            if (modifiesHierarchy) {
                this.host.currentParentLabel = directScopeLabel;
                // Single-dot labels become the local root for following `..` labels even
                // when their names contain underscores, e.g. `.stage1_boss` -> `..ch8`.
                this.host.currentParentIsGlobal = dotCount === 1;
            }
            if (this.host.currentNamespace) {
                const namespacePrefix = this.host.namespaceNestingEnabled
                    ? this.host.namespaceNestingPath.join("_")
                    : this.host.currentNamespace;
                if (!directScopeLabel.startsWith(`${namespacePrefix}_`)) {
                    const namespacedLabel = this.qualifyNamespaceAlias(namespacePrefix, directScopeLabel);
                    this.setLabel(namespacedLabel, undefined, false, false, false, modifiesHierarchy);
                }
            }
            return;
        }
        const isHashLabel = labelName.startsWith("#");
        const modifiesHierarchy = !isHashLabel;
        if (modifiesHierarchy) {
            this.host.currentParentLabel = labelName;
            this.host.currentParentIsGlobal = true;
            this.host.currentGlobalParentLabel = labelName;
        }
        this.host.labelParents.set(labelName, null);
        this.setLabel(labelName, undefined, false, false, false, modifiesHierarchy);
        if (modifiesHierarchy) {
            this.host.currentParentLabel = labelName;
            this.host.currentParentIsGlobal = true;
            this.host.currentGlobalParentLabel = labelName;
        }
        if (this.host.currentNamespace) {
            const namespacePrefix = this.host.namespaceNestingEnabled
                ? this.host.namespaceNestingPath.join("_")
                : this.host.currentNamespace;
            if (!labelName.startsWith(`${namespacePrefix}_`)) {
                const namespacedLabel = this.qualifyNamespaceAlias(namespacePrefix, labelName);
                this.setLabel(namespacedLabel, undefined, false, false, false, modifiesHierarchy);
            }
        }
    }
}
/**
 * Returns the last path segment of a source file.
 * @param file The file path.
 * @returns The basename.
 */
function fileBasename(file) {
    const normalized = file.replaceAll("\\", "/");
    const slash = normalized.lastIndexOf("/");
    return slash === -1 ? normalized : normalized.slice(slash + 1);
}
/**
 * Parses a ca65 unnamed-label reference (`:+`, `:++`, `:-`).
 * @param token The operand token.
 * @returns The skip count, or undefined.
 */
export function parseUnnamedLabelReference(token) {
    const match = token.trim().match(/^:(\++|-+)$/);
    if (!match) {
        return undefined;
    }
    const signs = match[1];
    return {
        direction: signs[0] === "+" ? 1 : -1,
        count: signs.length,
    };
}
//# sourceMappingURL=symbol-scope-service.js.map