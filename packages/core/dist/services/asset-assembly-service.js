import { sourceFragment, fragmentText } from "../ir/source-fragment.js";
import { assetSourceMediaType, resolveAssetResourceSnapshot } from "./asset-resource-snapshot.js";
/** Narrows unknown JSON values to plain records for asset option validation. */
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
/** Asset options cannot read layout state, symbols, files or effectful functions. */
function isConstantExpression(node) {
    if (node.type === "literal") {
        return true;
    }
    if (node.type === "unary") {
        return isConstantExpression(node.argument);
    }
    if (node.type === "binary") {
        return isConstantExpression(node.left) && isConstantExpression(node.right);
    }
    return false;
}
/** Narrows unknown JSON values to arrays for asset metadata validation. */
function isUnknownArray(value) {
    return Array.isArray(value);
}
/** Narrows unknown values to non-empty strings. */
function isNonEmptyString(value) {
    return typeof value === "string" && value.length > 0;
}
/** Narrows unknown values to arrays of non-empty strings. */
function isNonEmptyStringArray(value) {
    return isUnknownArray(value) && value.every(isNonEmptyString);
}
/** Each provider callback receives owned resource bytes; encoding cannot mutate the decoder's verification inputs. */
function copyAssetResources(resources) {
    return Object.fromEntries(Object.entries(resources).map(([name, item]) => [
        name,
        { ...item, bytes: Uint8Array.from(item.bytes) },
    ]));
}
/** One build owns its bytes and conversions across all three passes. */
export class AssetAssemblyService {
    session;
    /** A single asset stage may not allocate or emit more than this many bytes. */
    static MAX_STAGE_BYTES = 16 * 1024 * 1024;
    /** Paths recorded as binary or resource dependencies during asset conversion. */
    dependencies = new Map();
    #files = new Map();
    #snapshotBytes = 0;
    #conversions = new Map();
    #emissions = new Map();
    /** Descriptor of the most recent successful statement, consumed immediately by emission metadata. */
    lastEmission;
    constructor(session) {
        this.session = session;
    }
    /** Drop all snapshots before the next build; disk changes then become visible. */
    beginBuild() {
        this.dependencies.clear();
        this.#files.clear();
        this.#snapshotBytes = 0;
        this.#conversions.clear();
        this.#emissions.clear();
        this.lastEmission = undefined;
    }
    /**
     * Return the exact bytes consumed by this build for dependency fingerprints.
     * @param path Provider identity.
     * @returns Owned snapshot copy, when the path was read.
     */
    snapshot(path) {
        return this.#files.get(path)?.slice();
    }
    /**
     * Resolve a string operand after define expansion.
     * @param node Quoted path or format operand.
     * @returns Expanded text.
     */
    #text(node) {
        return this.session.defineEngine.resolveDefinesInStringLiteral(node.value);
    }
    /**
     * Evaluate a typed literal. Numeric expressions may use defines but no layout symbols.
     * @param node Typed source value.
     * @returns Plain value passed to a format or transform.
     */
    #value(node) {
        if (node.kind === "string") {
            return this.session.defineEngine.resolveDefinesInStringLiteral(node.value);
        }
        if (node.kind === "boolean") {
            return node.value;
        }
        if (node.kind === "array") {
            return node.items.map((item) => this.#value(item));
        }
        if (node.kind === "object") {
            return Object.fromEntries(Object.entries(node.entries).map(([key, item]) => [key, this.#value(item)]));
        }
        let expanded = node.expression;
        if (expanded.type === "template" && expanded.form === "source") {
            let fragment = sourceFragment(expanded.text, [
                {
                    file: this.session.currentFile,
                    line: this.session.currentLine,
                    text: node.text,
                    span: node.span,
                },
            ]);
            // Resource options preserve their bounded, unbraced-define policy before constant validation.
            // In particular, symbol lookup and effectful calls must not run to decide layout independence.
            for (let depth = 0; depth < 32; depth++) {
                const next = this.session.defineEngine.resolveRegularFragment(fragment);
                if (fragmentText(next) === fragmentText(fragment)) {
                    break;
                }
                fragment = next;
                if (depth === 31) {
                    throw new Error("includeAsset numeric define expansion is recursive.");
                }
            }
            expanded = this.session.frontEndService.parseFragmentExpression(fragmentText(fragment));
        }
        if (!isConstantExpression(expanded)) {
            throw new Error(`includeAsset numeric option '${node.text}' must be layout-independent.`);
        }
        const value = this.session.mathCore.math(expanded);
        if (!Number.isFinite(value)) {
            throw new Error(`includeAsset numeric option '${node.text}' is not finite.`);
        }
        return value;
    }
    /** Link-time operands are deliberately excluded from the layout-independent converter options. */
    #options(call) {
        return Object.fromEntries(Object.entries(call.options)
            .filter(([key]) => key !== "bind" && key !== "symbols")
            .map(([key, node]) => [key, this.#value(node)]));
    }
    /** Preserve expression IR so forward references follow the same resolution as source data. */
    #bindings(call) {
        const bindings = new Map();
        const node = Object.hasOwn(call.options, "bind") ? call.options.bind : undefined;
        if (node === undefined) {
            return bindings;
        }
        if (node.kind !== "object") {
            throw new Error("includeAsset bind must map field names to numeric expressions.");
        }
        for (const [key, value] of Object.entries(node.entries)) {
            if (value.kind !== "number") {
                throw new Error(`includeAsset binding '${key}' requires a numeric expression.`);
            }
            bindings.set(key, value);
        }
        return bindings;
    }
    /** Parse the assembler's symbol selectors without passing them to the asset converter. */
    #symbols(call) {
        const symbols = new Map();
        const node = Object.hasOwn(call.options, "symbols") ? call.options.symbols : undefined;
        if (node === undefined) {
            return symbols;
        }
        if (node.kind !== "object") {
            throw new Error("includeAsset symbols must map label names to region selectors.");
        }
        const identifier = /^[A-Z_a-z]\w*$/;
        for (const [name, value] of Object.entries(node.entries)) {
            if (!identifier.test(name)) {
                throw new Error(`Invalid includeAsset symbol '${name}'.`);
            }
            let selector;
            let reference;
            if (value.kind === "string") {
                reference = this.#text(value);
                selector = reference;
            }
            else if (value.kind === "object") {
                const { region, offset, size } = value.entries;
                if (Object.keys(value.entries).length !== 3 ||
                    region?.kind !== "string" ||
                    offset?.kind !== "number" ||
                    size?.kind !== "number") {
                    throw new Error(`Invalid includeAsset symbol '${name}'.`);
                }
                reference = this.#text(region);
                const fallbackOffset = this.#value(offset);
                const fallbackSize = this.#value(size);
                if (typeof fallbackOffset !== "number" ||
                    !Number.isSafeInteger(fallbackOffset) ||
                    fallbackOffset < 0 ||
                    typeof fallbackSize !== "number" ||
                    !Number.isSafeInteger(fallbackSize) ||
                    fallbackSize < 0) {
                    throw new Error(`Invalid includeAsset symbol '${name}'.`);
                }
                selector = { reference, offset: fallbackOffset, size: fallbackSize };
            }
            else {
                throw new Error(`Invalid includeAsset symbol '${name}'.`);
            }
            // Address symbols use stable names. Positional record paths can change after an edit.
            if (reference !== "$" && !reference.split(".").every((segment) => identifier.test(segment))) {
                throw new Error(`includeAsset symbol '${name}' requires a named region or '$'.`);
            }
            symbols.set(name, selector);
        }
        return symbols;
    }
    /** Validate the selected layout before exposing any addresses to the symbol table. */
    #symbolSpans(names, fields, regions, size) {
        const spans = new Map([
            ["$", { reference: "$", offset: 0, size }],
            ...fields.map((field) => [field.reference, field]),
        ]);
        for (const region of regions) {
            const { reference, offset, size: extent } = region;
            if (!reference ||
                spans.has(reference) ||
                !Number.isSafeInteger(offset) ||
                !Number.isSafeInteger(extent) ||
                offset < 0 ||
                extent < 0 ||
                offset + extent > size) {
                throw new Error(`Invalid or duplicate includeAsset region '${reference}'.`);
            }
            spans.set(reference, region);
        }
        return [...names].map(([name, selector]) => {
            const reference = typeof selector === "string" ? selector : selector.reference;
            const span = spans.get(reference);
            if (!span) {
                if (typeof selector === "string") {
                    throw new Error(`includeAsset symbol '${name}' refers to missing region '${reference}'.`);
                }
                if (selector.offset > size || selector.size > size - selector.offset) {
                    throw new Error(`includeAsset symbol '${name}' fallback span exceeds its output.`);
                }
                return { name, reference, offset: selector.offset, size: selector.size };
            }
            return { name, reference, offset: span.offset, size: span.size };
        });
    }
    /** Define labels in every assembly stage, before any binding can reference this output. */
    declareSymbols() {
        const { session } = this;
        for (const { name, offset, size } of this.lastEmission?.symbols ?? []) {
            const address = session.moduleAssembly
                ? session.currentAddress + offset
                : session.pluginAddressSpace.advance(session.currentAddress, offset);
            // Subregion aliases must not become a new parent for the next local label.
            session.symbolScope.setLabel(name, address, false, false, false, false, size);
        }
    }
    /** Validate ordering, extent and uniqueness before any field or byte reaches the output writer. */
    #fields(fields, bindings, size) {
        const seen = new Set();
        let end = 0;
        const declared = [];
        for (const field of fields.toSorted((left, right) => left.offset - right.offset)) {
            const { reference, offset, size: width, scalar } = field;
            if (!reference ||
                seen.has(reference) ||
                !Number.isSafeInteger(offset) ||
                !Number.isSafeInteger(width) ||
                width <= 0 ||
                offset < end ||
                offset + width > size) {
                throw new Error(`Invalid or overlapping includeAsset field '${reference}'.`);
            }
            if (scalar &&
                (scalar.width !== width ||
                    ![1, 2, 3, 4].includes(scalar.width) ||
                    !["little", "big"].includes(scalar.endian))) {
                throw new Error(`Invalid scalar format for includeAsset field '${reference}'.`);
            }
            const binding = bindings.get(reference);
            if (binding && !scalar) {
                throw new Error(`includeAsset field '${reference}' does not accept a binding.`);
            }
            seen.add(reference);
            end = offset + width;
            declared.push({ ...field, binding });
        }
        for (const key of bindings.keys()) {
            if (!seen.has(key)) {
                throw new Error(`includeAsset binding refers to missing field '${key}'.`);
            }
        }
        return declared;
    }
    /** Emit one physical byte owner, recording its fields and applying fixed-width overrides. */
    emit(bytes) {
        const { session } = this;
        const fields = this.lastEmission?.fields;
        // Layout stages need only the cached length and must not resolve a forward operand.
        if (!session.canEmitBytes || !fields?.length) {
            for (const byte of bytes) {
                session.write1(byte);
            }
            return;
        }
        const overrides = fields.flatMap(({ reference, offset, scalar, binding }) => {
            if (!scalar || !binding) {
                return [];
            }
            const signBit = 2 ** (8 * scalar.width - 1);
            const minimum = scalar.signed ? -signBit : 0;
            const maximum = scalar.signed ? signBit - 1 : signBit * 2 - 1;
            const encoding = {
                width: scalar.width,
                endianness: scalar.endian,
                signed: scalar.signed,
                minimum,
                maximum,
            };
            if (session.moduleAssembly) {
                const expression = session.compileLinkExpression(binding.expression);
                if (expression.kind === "constant") {
                    checkAssetBinding(reference, expression.value, minimum, maximum);
                }
                return [{ offset, encoding, expression }];
            }
            const value = session.operandResolver.getnum(binding.expression);
            checkAssetBinding(reference, value, minimum, maximum);
            return [{ offset, encoding, value }];
        });
        for (const { reference, binding, expression, offset, size } of fields) {
            session.recordStructField(reference, binding?.text ?? expression, offset, size);
        }
        let cursor = 0;
        for (const override of overrides) {
            while (cursor < override.offset) {
                session.write1(bytes[cursor++]);
            }
            if ("expression" in override) {
                session.writeRelocation(override.expression, override.encoding);
            }
            else {
                session.outputWriter.writeValue(override.value, override.encoding.width, override.encoding.endianness);
            }
            cursor += override.encoding.width;
        }
        while (cursor < bytes.length) {
            session.write1(bytes[cursor++]);
        }
    }
    /**
     * Resolve a provider path using the current source, macro and include search order.
     * @param path Source-relative path.
     * @returns Stable provider identity.
     */
    #resolve(path) {
        const resolved = this.session.fileProvider.resolvePath(path, this.session.includeSource.resolutionOptions);
        if (!resolved) {
            throw new Error(`includeAsset cannot find '${path}'.`);
        }
        return resolved;
    }
    /**
     * Snapshot each dependency once, even if a provider changes during later passes.
     * @param path Provider identity.
     * @param kind Dependency role.
     * @returns Build-owned bytes.
     */
    #read(path, kind) {
        const cached = this.#files.get(path);
        if (cached) {
            return cached;
        }
        const supplied = this.session.fileProvider.readFile(path);
        this.#snapshotBytes += supplied.length;
        if (this.#snapshotBytes > 256 * 1024 * 1024) {
            throw new Error("Asset dependency snapshot exceeds 256 MiB.");
        }
        const bytes = Uint8Array.from(supplied);
        this.#files.set(path, bytes);
        this.dependencies.set(path, kind);
        return bytes;
    }
    /**
     * Media type is inferred only from a declared, supported input extension.
     * @param path Provider identity.
     * @returns Portable media type.
     */
    #mediaType(path, format) {
        return assetSourceMediaType(path, format);
    }
    /**
     * Canonical serialization makes equivalent option objects share one conversion.
     * @param value JSON-compatible request value.
     * @returns Stable identity fragment.
     */
    #stable(value) {
        if (Array.isArray(value)) {
            return `[${value.map((item) => this.#stable(item)).join(",")}]`;
        }
        if (value && typeof value === "object") {
            return `{${Object.entries(value)
                .toSorted(([a], [b]) => a.localeCompare(b))
                .map(([key, item]) => `${JSON.stringify(key)}:${this.#stable(item)}`)
                .join(",")}}`;
        }
        return JSON.stringify(value);
    }
    /**
     * Apply a transform's closed scalar schema before it can read resources.
     * @param provider Registered transform.
     * @param options Source options.
     * @returns Resource-valued option paths.
     */
    #validateTransformOptions(provider, options) {
        const schema = provider.optionSchema;
        if (!schema) {
            return [];
        }
        for (const key of Object.keys(options)) {
            if (!Object.hasOwn(schema, key)) {
                throw new Error(`Asset transform '${provider.id}' has unknown option '${key}'.`);
            }
        }
        const resources = [];
        for (const [key, field] of Object.entries(schema)) {
            const value = options[key];
            if (value === undefined) {
                if (field.required) {
                    throw new Error(`Asset transform '${provider.id}' requires option '${key}'.`);
                }
                continue;
            }
            let validType = false;
            if (field.type === "integer") {
                validType = Number.isSafeInteger(value);
            }
            else if (field.type === "enum") {
                validType = Array.isArray(field.enum) && field.enum.some((item) => item === value);
            }
            else {
                validType = typeof value === field.type;
            }
            const matchesEnum = !field.enum || field.enum.some((item) => item === value);
            const withinRange = typeof value !== "number" ||
                ((field.minimum === undefined || value >= field.minimum) &&
                    (field.maximum === undefined || value <= field.maximum));
            if (!validType || !matchesEnum || !withinRange) {
                throw new Error(`Asset transform '${provider.id}' has invalid option '${key}'.`);
            }
            if (field.resource) {
                if (typeof value !== "string" || !value) {
                    throw new Error(`Asset transform '${provider.id}' requires a resource path in '${key}'.`);
                }
                resources.push(value);
            }
        }
        return resources;
    }
    /** Resolve a bounded resource closure once per build. Provider callbacks cannot mutate cached bytes. */
    #resources(format, source, options) {
        return resolveAssetResourceSnapshot(format, source, options, {
            resolve: (path, declaringResource) => {
                if (declaringResource) {
                    return this.session.fileProvider.resolvePath(path, { currentFile: declaringResource });
                }
                return this.#resolve(path);
            },
            read: (path) => this.#read(path, "resource"),
            mediaType: (path) => this.#mediaType(path, format),
        });
    }
    /**
     * Resolve input and declared resource paths for tooling without encoding bytes.
     * @param call Typed source directive.
     */
    discoverDependencies(call) {
        const options = this.#options(call);
        this.#bindings(call);
        const symbols = this.#symbols(call);
        const formatName = this.#text(call.format);
        let sourcePath;
        try {
            sourcePath = this.#resolve(this.#text(call.path));
        }
        catch (error) {
            // Retain the declaration even while a missing source prevents precise navigation.
            for (const name of symbols.keys()) {
                this.session.recordSymbolDefinition("label", name);
            }
            throw error;
        }
        for (const [name, selector] of symbols) {
            const region = typeof selector === "string" ? selector : selector.reference;
            this.session.recordSymbolDefinition("label", name, {
                assetTarget: { file: sourcePath, format: formatName, region },
            });
        }
        const format = this.session.environment.getAssetFormat(formatName, this.session.targetId);
        if (!format) {
            throw new Error(`includeAsset format '${formatName}' is unavailable on '${this.session.targetId}'.`);
        }
        this.dependencies.set(sourcePath, "binary");
        const transformSpec = options.compress;
        delete options.output;
        delete options.compress;
        delete options.compressOptions;
        delete options.maxSize;
        // Source sidecars can declare further inputs. Tooling snapshots the same closure as normal builds.
        this.#resources(format, {
            bytes: this.#read(sourcePath, "binary"),
            mediaType: this.#mediaType(sourcePath, format),
        }, options);
        // Compression dictionaries and other schema-declared inputs also invalidate analysis.
        let transforms = [];
        if (typeof transformSpec === "string") {
            const compressOptions = Object.hasOwn(call.options, "compressOptions")
                ? call.options.compressOptions
                : undefined;
            transforms = [
                { id: transformSpec, options: compressOptions ? this.#value(compressOptions) : {} },
            ];
        }
        else if (Array.isArray(transformSpec)) {
            transforms = transformSpec;
        }
        for (const item of transforms) {
            if (!item || typeof item !== "object" || !("id" in item) || typeof item.id !== "string") {
                continue;
            }
            const transform = this.session.environment.getAssetTransform(item.id, this.session.targetId);
            if (!transform) {
                continue;
            }
            const suppliedOptions = "options" in item ? item.options : undefined;
            const transformOptions = isRecord(suppliedOptions) ? suppliedOptions : {};
            const names = [
                ...this.#validateTransformOptions(transform, transformOptions),
                ...(transform.resourcePaths?.(structuredClone(transformOptions)) ?? []),
            ];
            for (const name of new Set(names)) {
                this.dependencies.set(this.#resolve(name), "resource");
            }
        }
    }
    /**
     * Convert and select one complete byte stream before touching output state.
     * @param call Typed source directive.
     * @returns Snapshot-owned bytes shared across assembly passes.
     */
    materialize(call) {
        const options = this.#options(call);
        const bindings = this.#bindings(call);
        const symbols = this.#symbols(call);
        const sourcePath = this.#resolve(this.#text(call.path));
        const formatName = this.#text(call.format);
        const format = this.session.environment.getAssetFormat(formatName, this.session.targetId);
        if (!format) {
            throw new Error(`includeAsset format '${formatName}' is unavailable on '${this.session.targetId}'.`);
        }
        const output = options.output;
        const compress = options.compress;
        const compressOptions = options.compressOptions;
        const maxSize = options.maxSize;
        delete options.output;
        delete options.compress;
        delete options.compressOptions;
        delete options.maxSize;
        if (output !== undefined && typeof output !== "string") {
            throw new Error("includeAsset output must be a string.");
        }
        let boundedSize;
        if (maxSize !== undefined) {
            if (typeof maxSize !== "number" || !Number.isSafeInteger(maxSize) || maxSize < 0) {
                throw new Error("includeAsset maxSize must be a non-negative integer.");
            }
            boundedSize = maxSize;
        }
        const source = {
            bytes: this.#read(sourcePath, "binary"),
            mediaType: this.#mediaType(sourcePath, format),
        };
        const { resources, paths: resourcePaths } = this.#resources(format, source, options);
        // Preserve legacy dependency ordering while source-aware discovery still sees one immutable source snapshot.
        this.dependencies.delete(sourcePath);
        this.dependencies.set(sourcePath, "binary");
        const resourceIdentities = Object.entries(resourcePaths);
        const conversionKey = this.#stable([
            sourcePath,
            format.id,
            format.version,
            options,
            resourceIdentities,
        ]);
        let converted = this.#conversions.get(conversionKey);
        if (!converted) {
            // Converter ownership is external. Pass copies so a misbehaving provider
            // cannot change the build snapshot used by a later asset statement.
            try {
                converted = format.convert({ ...source, bytes: source.bytes.slice() }, structuredClone(options), copyAssetResources(resources));
            }
            catch (error) {
                throw new Error(`Asset '${sourcePath}' format '${format.id}': ${error instanceof Error ? error.message : String(error)}`, { cause: error });
            }
            if (!converted.primaryOutput || !Object.hasOwn(converted.outputs, converted.primaryOutput)) {
                throw new Error(`Asset format '${format.id}' omitted its primary output.`);
            }
            const owned = Object.fromEntries(Object.entries(converted.outputs).map(([name, part]) => {
                if (!(part.bytes instanceof Uint8Array)) {
                    throw new Error(`Asset output '${name}' is not bytes.`);
                }
                return [
                    name,
                    {
                        bytes: Uint8Array.from(part.bytes),
                        fields: structuredClone(part.fields),
                        regions: structuredClone(part.regions),
                    },
                ];
            }));
            converted = { primaryOutput: converted.primaryOutput, outputs: owned };
            this.#conversions.set(conversionKey, converted);
        }
        const selected = output ?? converted.primaryOutput;
        if (!Object.hasOwn(converted.outputs, selected)) {
            throw new Error(`Asset format '${format.id}' has no output '${selected}'.`);
        }
        const part = converted.outputs[selected];
        let transformSpecs = [];
        if (typeof compress === "string") {
            transformSpecs = [{ id: compress, options: compressOptions ?? {} }];
        }
        else if (compress !== undefined) {
            transformSpecs = compress;
        }
        if (!isUnknownArray(transformSpecs)) {
            throw new Error("includeAsset compress must be an ID or array of { id, options }.");
        }
        if (transformSpecs.length && bindings.size) {
            throw new Error("includeAsset bindings require an untransformed output.");
        }
        if (transformSpecs.length && symbols.size) {
            throw new Error("includeAsset symbols require an untransformed output.");
        }
        let fields;
        if (!transformSpecs.length && (part.fields || bindings.size)) {
            fields = this.#fields(part.fields ?? [], bindings, part.bytes.length);
        }
        const symbolSpans = symbols.size
            ? this.#symbolSpans(symbols, fields ?? [], part.regions ?? [], part.bytes.length)
            : undefined;
        if (typeof compress !== "string" && compressOptions !== undefined) {
            throw new Error("includeAsset compressOptions requires a single compress ID.");
        }
        const transforms = [];
        for (const unknownItem of transformSpecs) {
            if (!isRecord(unknownItem) || typeof unknownItem.id !== "string") {
                throw new Error("includeAsset transform entries require an id.");
            }
            const id = unknownItem.id;
            const transform = this.session.environment.getAssetTransform(id, this.session.targetId);
            if (!transform) {
                throw new Error(`includeAsset transform '${id}' is unavailable on '${this.session.targetId}'.`);
            }
            const transformOptions = unknownItem.options ?? {};
            if (!isRecord(transformOptions)) {
                throw new Error(`includeAsset transform '${id}' options must be an object.`);
            }
            const schemaResources = this.#validateTransformOptions(transform, transformOptions);
            transform.validateOptions?.(structuredClone(transformOptions));
            const transformResources = {};
            const transformResourceIdentities = [];
            const transformResourcePaths = {};
            const declared = transform.resourcePaths?.(structuredClone(transformOptions)) ?? [];
            if (!isNonEmptyStringArray(declared)) {
                throw new Error(`Asset transform '${transform.id}' returned invalid resource paths.`);
            }
            const names = [...new Set([...schemaResources, ...declared])];
            for (const name of names) {
                const path = this.#resolve(name);
                transformResourcePaths[name] = path;
                transformResources[name] = {
                    bytes: this.#read(path, "resource"),
                    mediaType: this.#mediaType(path),
                };
                transformResourceIdentities.push(`${name}\u0000${path}`);
            }
            transforms.push({
                provider: transform,
                options: transformOptions,
                resources: transformResources,
                resourceIdentities: transformResourceIdentities,
                resourcePaths: transformResourcePaths,
            });
        }
        const emissionKey = this.#stable([
            conversionKey,
            selected,
            transforms.map(({ provider, options: transformOptions, resourceIdentities: identities }) => [
                provider.id,
                provider.version,
                transformOptions,
                identities,
            ]),
        ]);
        let bytes = this.#emissions.get(emissionKey);
        if (!bytes) {
            bytes = part.bytes.slice();
            for (const { provider, options: transformOptions, resources: transformResources, } of transforms) {
                const previousBytes = bytes;
                if (previousBytes.length > AssetAssemblyService.MAX_STAGE_BYTES) {
                    throw new Error(`Asset '${sourcePath}' exceeds the transform stage byte limit.`);
                }
                try {
                    const supplied = provider.encode(previousBytes.slice(), structuredClone(transformOptions), copyAssetResources(transformResources));
                    if (!(supplied instanceof Uint8Array) ||
                        supplied.length > AssetAssemblyService.MAX_STAGE_BYTES) {
                        throw new Error("produced invalid or oversized bytes");
                    }
                    // Buffer.slice() borrows storage. Own the encoder result before passing a separate copy to decode.
                    const encoded = Uint8Array.from(supplied);
                    // The expected previous length is the decoder's bound, including for BRR.
                    const decoded = provider.decode(encoded.slice(), structuredClone(transformOptions), previousBytes.length, copyAssetResources(transformResources));
                    if (!(decoded instanceof Uint8Array) ||
                        decoded.length !== previousBytes.length ||
                        !decoded.every((value, index) => value === previousBytes[index])) {
                        throw new Error("failed exact decode verification");
                    }
                    bytes = encoded;
                }
                catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    throw new Error(`Asset '${sourcePath}' transform '${provider.id}' with options ${this.#stable(transformOptions)}: ${message}`, { cause: error });
                }
            }
            this.#emissions.set(emissionKey, bytes);
        }
        if (boundedSize !== undefined && bytes.length > boundedSize) {
            throw new Error(`includeAsset output is ${bytes.length} bytes, above maxSize ${boundedSize}.`);
        }
        this.lastEmission = {
            sourcePath,
            format: format.id,
            part: selected,
            size: bytes.length,
            transforms: transforms.map((item) => item.provider.id),
            fields,
            symbols: symbolSpans,
            // Capture evaluated source declarations rather than re-parsing grammar or guessing filename conventions.
            conversion: {
                version: format.version,
                options: structuredClone(options),
                resources: { ...resourcePaths },
                ...(bindings.size
                    ? { bindings: Object.fromEntries([...bindings].map(([key, node]) => [key, node.text])) }
                    : {}),
                ...(symbolSpans
                    ? { symbols: Object.fromEntries(symbolSpans.map(({ name, ...span }) => [name, span])) }
                    : {}),
                ...(boundedSize === undefined ? {} : { maxSize: boundedSize }),
                transforms: transforms.map((item) => ({
                    id: item.provider.id,
                    version: item.provider.version,
                    options: structuredClone(item.options),
                    resources: { ...item.resourcePaths },
                })),
            },
        };
        return bytes;
    }
}
/** Asset operands use the declared scalar domain, with no implicit narrowing or wraparound. */
function checkAssetBinding(reference, value, minimum, maximum) {
    if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
        throw new Error(`includeAsset binding '${reference}' value ${value} is outside ${minimum}..${maximum}.`);
    }
}
//# sourceMappingURL=asset-assembly-service.js.map