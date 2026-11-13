import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { applyEdits, modify, parse } from "jsonc-parser/lib/esm/main.js";
import { assertNoSourceOperation, sourceGit, sourceRepository, } from "./git.js";
/** Defaults are root-scoped for temporary inputs so editable ROM assets stay trackable. */
const ignoreDefaults = [
    "!/source/",
    "!/source/**",
    "!/.uttori/",
    "!/.uttori/**",
    "!/.vscode/",
    "!/.vscode/settings.json",
    "!/.vscode/tasks.json",
    "!/.vscode/launch.json",
    ".DS_Store",
    ".uttori-local/",
    ".uttori-asm/",
    "node_modules/",
    "bower_components/",
    "/*.[sS][fF][cC]",
    "/*.[sS][mM][cC]",
    "/*.[nN][eE][sS]",
    "/*.[rR][aA][mM]",
    "/*.[aA][cC][tT]2",
    "/*.[aA][cC][tT]2.context/",
    "/*.[dD][iI][zZ][rR][aA][wW]",
    "/captures/",
].join("\n") + "\n";
/** Inspect the leaf itself so dangling symlinks still count as occupied paths. */
const stat = (file) => fs.lstatSync(file, { throwIfNoEntry: false });
/** An absent leaf can be published, but symlinks and non-directory ancestors are collisions. */
function fileAt(root, name) {
    let current = root;
    for (const segment of name.split("/").slice(0, -1)) {
        current = path.join(current, segment);
        const info = stat(current);
        if (info && !info.isDirectory()) {
            throw new Error(`Source initialization would overwrite ${current}.`);
        }
    }
    return stat(path.join(root, name));
}
/** Collect the staged payload without traversing its standalone Git repository. */
function listFiles(root, prefix = "") {
    return fs.readdirSync(path.join(root, prefix), { withFileTypes: true }).flatMap((entry) => {
        const name = path.posix.join(prefix, entry.name);
        if (name === ".git") {
            return [];
        }
        return entry.isDirectory() ? listFiles(root, name) : [name];
    });
}
/** JSONC configuration properties and named entries must be object fields. */
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
/** Append default objects by name, keeping the existing JSONC text and any user-supplied values. */
function mergeEditorDefaults(name, existing, defaults) {
    const errors = [];
    const current = parse(existing, errors, { allowTrailingComma: true });
    if (errors.length || !isRecord(current)) {
        throw new Error(`Fix malformed editor configuration before importing: ${name}`);
    }
    const formattingOptions = { insertSpaces: true, tabSize: 2 };
    for (const [key, value] of Object.entries(defaults)) {
        if (!(key in current)) {
            existing = applyEdits(existing, modify(existing, [key], value, { formattingOptions }));
            continue;
        }
        if (!Array.isArray(value)) {
            continue;
        }
        const entries = current[key];
        if (!Array.isArray(entries)) {
            throw new Error(`Expected an array for ${key} in ${name}`);
        }
        for (const entry of value.filter(isRecord)) {
            const field = key === "tasks" ? "label" : "name";
            if (!entries.some((item) => isRecord(item) && item[field] === entry[field])) {
                existing = applyEdits(existing, modify(existing, [key, -1], entry, { formattingOptions }));
            }
        }
    }
    return existing;
}
/** Owns the destination preflight and publishes only files verified in the sibling staging tree. */
export class SourceInitialization {
    #previous = new Map();
    #destination;
    #existed;
    constructor(destination) {
        this.#destination = destination;
        const info = stat(destination);
        if (info && !info.isDirectory()) {
            throw new Error(`Source project destination must be a directory: ${destination}`);
        }
        this.#existed = Boolean(info);
        if (this.#existed && fileAt(destination, ".uttori/project.json")) {
            throw new Error(`Source initialization never replaces an existing project: ${path.join(destination, ".uttori/project.json")}`);
        }
    }
    /** Capture existing editor/ignore files before staging so concurrent edits can be detected. */
    #readExisting(name) {
        const file = path.join(this.#destination, name);
        const info = this.#existed ? fileAt(this.#destination, name) : undefined;
        if (!info) {
            return undefined;
        }
        if (!info.isFile()) {
            throw new Error(`Source initialization would overwrite ${file}.`);
        }
        const bytes = fs.readFileSync(file);
        this.#previous.set(name, bytes);
        return bytes;
    }
    /** Keep ROM companion screenshots private while allowing unrelated images to be authored. */
    ignoreFile(rom) {
        const current = this.#readExisting(".gitignore")?.toString("utf8") ?? "";
        let defaults = ignoreDefaults;
        const stem = path.parse(rom).name;
        if (path.dirname(rom) === this.#destination && !/[\n\r]/.test(stem)) {
            const escaped = stem.replace(/[ *?[\\\]]/g, "\\$&");
            defaults += `/${escaped}.png\n/${escaped}.[0-9][0-9][0-9].png\n`;
        }
        if (current.endsWith(defaults)) {
            return current;
        }
        const separator = !current || current.endsWith("\n") ? "" : "\n";
        // Append after custom negations so private outputs remain ignored.
        return current + separator + defaults;
    }
    /** Capture and preserve existing JSONC, adding only missing setup values. */
    editorFile(name, defaults) {
        const existing = this.#readExisting(name);
        return existing
            ? mergeEditorDefaults(name, existing.toString("utf8"), defaults)
            : JSON.stringify(defaults, undefined, 2) + "\n";
    }
    /** Only supply a README for a destination without one. */
    readme(text) {
        return this.#readExisting("README.md") ? undefined : text;
    }
    /** Honor existing repository hooks in disposable staging before publishing any real files. */
    async commit(staging) {
        const destination = this.#destination;
        let args = [];
        if (this.#existed && stat(path.join(destination, ".git"))) {
            const hooks = await sourceGit(destination, [
                "rev-parse",
                "--path-format=absolute",
                "--git-path",
                "hooks",
            ]);
            args = ["-c", `core.hooksPath=${hooks.stdout.toString().trimEnd()}`];
        }
        try {
            await sourceGit(staging, [
                ...args,
                "commit",
                "-m",
                "Initialize editable source and Git research",
            ]);
        }
        catch (error) {
            throw new Error(`Initialization commit failed: ${String(error)}`, { cause: error });
        }
    }
    #preflight(names) {
        const destination = this.#destination;
        for (const name of names) {
            const info = fileAt(destination, name);
            const previous = this.#previous.get(name);
            if (previous) {
                if (!info?.isFile() || !fs.readFileSync(path.join(destination, name)).equals(previous)) {
                    throw new Error(`Existing file changed during source initialization: ${path.join(destination, name)}`);
                }
            }
            else if (info) {
                throw new Error(`Source initialization would overwrite ${path.join(destination, name)}.`);
            }
        }
    }
    /** A native index lock blocks other Git writers through publication. HEAD advances by compare-and-swap. */
    async #publishInGit(repository, staging, names, signal) {
        const root = repository.root;
        assertNoSourceOperation(repository);
        const branch = (await sourceGit(root, ["symbolic-ref", "HEAD"])).stdout.toString().trimEnd();
        const resolved = await sourceGit(root, ["rev-parse", "--verify", "HEAD"], {
            acceptedCodes: [0, 128],
        });
        const head = resolved.code === 0 ? resolved.stdout.toString().trim() : undefined;
        const incoming = (await sourceGit(staging, ["rev-parse", "HEAD"])).stdout.toString().trim();
        const index = path.join(repository.gitDirectory, "index");
        const lock = `${index}.lock`;
        const fd = fs.openSync(lock, "wx");
        const temporary = path.join(repository.gitDirectory, `uttori-init-${randomUUID()}`);
        const commitIndex = `${temporary}-commit`;
        const publication = { lockHeld: true };
        try {
            const actual = { indexFile: temporary };
            const next = { indexFile: commitIndex };
            if (stat(index)) {
                fs.copyFileSync(index, temporary, fs.constants.COPYFILE_EXCL);
            }
            const staged = (await sourceGit(root, ["ls-files", "-z"], actual)).stdout
                .toString()
                .split("\0")
                .filter(Boolean);
            const atHead = head
                ? (await sourceGit(root, ["ls-tree", "-r", "--name-only", "-z", head])).stdout
                    .toString()
                    .split("\0")
                    .filter(Boolean)
                : [];
            const inventory = new Set([...staged, ...atHead]);
            const tracked = names.filter((name) => inventory.has(name));
            for (const name of tracked) {
                if (!this.#previous.has(name)) {
                    throw new Error(`Source initialization would overwrite tracked file ${path.join(root, name)}.`);
                }
            }
            if (tracked.length) {
                const changes = await sourceGit(root, ["status", "--porcelain=v1", "-z", "--", ...tracked], actual);
                if (changes.stdout.length) {
                    throw new Error(`Save or commit changes to these setup files before importing: ${tracked.join(", ")}`);
                }
            }
            await sourceGit(root, ["fetch", "--no-write-fetch-head", "--no-tags", staging, "HEAD"], {
                signal,
            });
            const entries = (await sourceGit(root, ["ls-tree", "-r", "-z", incoming])).stdout;
            await sourceGit(root, ["update-index", "-z", "--index-info"], { ...actual, input: entries });
            await sourceGit(root, head ? ["read-tree", head] : ["read-tree", "--empty"], next);
            await sourceGit(root, ["update-index", "-z", "--index-info"], { ...next, input: entries });
            const tree = (await sourceGit(root, ["write-tree"], next)).stdout.toString().trim();
            const parents = head ? ["-p", head, "-p", incoming] : ["-p", incoming];
            const commit = (await sourceGit(root, ["commit-tree", tree, ...parents], {
                input: "Initialize editable source and Git research\n",
            })).stdout
                .toString()
                .trim();
            fs.writeFileSync(fd, fs.readFileSync(temporary));
            signal?.throwIfAborted();
            await this.#publishFiles(staging, names, async () => {
                signal?.throwIfAborted();
                if ((await sourceGit(root, ["symbolic-ref", "HEAD"])).stdout.toString().trimEnd() !== branch) {
                    throw new Error("The Git branch changed during source initialization.");
                }
                await sourceGit(root, ["update-ref", branch, commit, head ?? ""]);
                // The prepared index includes unrelated staged entries. Installing it also releases the lock.
                try {
                    fs.renameSync(lock, index);
                    publication.lockHeld = false;
                }
                catch (error) {
                    await sourceGit(root, head ? ["update-ref", branch, head, commit] : ["update-ref", "-d", branch, commit]);
                    throw error;
                }
            });
        }
        finally {
            fs.closeSync(fd);
            if (publication.lockHeld) {
                fs.rmSync(lock, { force: true });
            }
            for (const file of [temporary, commitIndex]) {
                fs.rmSync(file, { force: true });
            }
        }
    }
    /** Roll back only files and directories installed by this publication. */
    async #publishFiles(staging, names, finish) {
        const root = this.#destination;
        this.#preflight(names);
        const installed = [];
        const directories = [];
        const makeParents = (directory) => {
            if (stat(directory)) {
                return;
            }
            makeParents(path.dirname(directory));
            fs.mkdirSync(directory);
            directories.push(directory);
        };
        try {
            for (const name of names) {
                const target = path.join(root, name);
                const prepared = path.join(staging, name);
                makeParents(path.dirname(target));
                const previous = this.#previous.get(name);
                if (previous) {
                    if (fs.readFileSync(prepared).equals(previous)) {
                        continue;
                    }
                    fs.renameSync(prepared, target);
                }
                else {
                    // A hard link is exclusive even if a new file appears after preflight.
                    fs.linkSync(prepared, target);
                }
                installed.push(name);
            }
            await finish();
        }
        catch (error) {
            for (const name of installed.toReversed()) {
                const target = path.join(root, name);
                const previous = this.#previous.get(name);
                if (previous) {
                    fs.writeFileSync(target, previous);
                }
                else {
                    fs.unlinkSync(target);
                }
            }
            for (const directory of directories.toReversed()) {
                if (fs.readdirSync(directory).length === 0) {
                    fs.rmdirSync(directory);
                }
            }
            throw error;
        }
    }
    /** Publish the verified staging tree and preserve the original checkout on a reported failure. */
    async publish(staging, signal) {
        const root = this.#destination;
        signal?.throwIfAborted();
        if (!this.#existed) {
            if (stat(root)) {
                throw new Error(`Project destination appeared during initialization: ${root}`);
            }
            fs.renameSync(staging, root);
            return;
        }
        if (!stat(root)?.isDirectory()) {
            throw new Error(`Project destination changed during initialization: ${root}`);
        }
        const names = listFiles(staging);
        this.#preflight(names);
        if (stat(path.join(root, ".git"))) {
            return this.#publishInGit(await sourceRepository(root), staging, names, signal);
        }
        await this.#publishFiles(staging, names, () => {
            signal?.throwIfAborted();
            if (stat(path.join(root, ".git"))) {
                throw new Error(`A Git repository appeared during initialization: ${root}`);
            }
            fs.renameSync(path.join(staging, ".git"), path.join(root, ".git"));
            return Promise.resolve();
        });
    }
}
//# sourceMappingURL=initialization.js.map