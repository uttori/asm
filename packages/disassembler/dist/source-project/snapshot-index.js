import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertSourceObjectId, assertSourcePath, sourceGit } from "./git.js";
import { createSourceScratch } from "./scratch.js";
/**
 * Hash current raw blob bytes with native crypto, independently of Git's stat cache.
 * Only an exact existing object match may avoid Git's slower content ingestion.
 */
function matchesRawBlob(root, entry, buffer, fileMode) {
    const file = path.join(root, entry.file);
    try {
        const stat = fs.lstatSync(file);
        const hash = createHash("sha1");
        if (entry.mode === "120000") {
            if (!stat.isSymbolicLink()) {
                return false;
            }
            const target = fs.readlinkSync(file, { encoding: "buffer" });
            hash.update(`blob ${target.length}\0`);
            hash.update(target);
        }
        else {
            if (!stat.isFile() ||
                (fileMode && Boolean(stat.mode & 0o100) !== (entry.mode === "100755"))) {
                return false;
            }
            const handle = fs.openSync(file, "r");
            try {
                const opened = fs.fstatSync(handle);
                hash.update(`blob ${opened.size}\0`);
                let count;
                while ((count = fs.readSync(handle, buffer, 0, buffer.length, null)) > 0) {
                    hash.update(buffer.subarray(0, count));
                }
            }
            finally {
                fs.closeSync(handle);
            }
        }
        return hash.digest("hex") === entry.object;
    }
    catch (error) {
        // Missing files and changed directory/symlink topology belong to Git's ordinary add/delete path.
        if (error instanceof Error &&
            "code" in error &&
            ["ENOENT", "ENOTDIR", "EISDIR"].includes(String(error.code))) {
            return false;
        }
        throw error;
    }
}
/** Record every ancestor directory of an index path, which a pathspec would match by prefix. */
function addParentDirectories(directories, file) {
    for (let slash = file.indexOf("/"); slash !== -1; slash = file.indexOf("/", slash + 1)) {
        directories.add(file.slice(0, slash));
    }
}
/**
 * One operation owns this scratch index and immutable HEAD inventory; dispose it in finally.
 * Current bytes are hashed on every snapshot, including same-size edits with restored timestamps.
 */
export class SourceSnapshotIndex {
    repository;
    #scratch;
    #indexFile;
    #head;
    #entries = [];
    #utf8Inventory = true;
    constructor(repository) {
        this.repository = repository;
        fs.mkdirSync(repository.stateDirectory, { recursive: true });
        this.#scratch = createSourceScratch(repository, "preview");
        this.#indexFile = path.join(this.#scratch.directory, "index");
    }
    /** Build a complete current tree without consulting or updating the user's staging index. */
    async snapshot(overlays = []) {
        const root = this.repository.root;
        const indexFile = this.#indexFile;
        const head = (await sourceGit(root, ["rev-parse", "HEAD"])).stdout.toString("utf8").trim();
        // Reuse immutable tree entries, never cached stat data or assume-unchanged flags.
        // A fresh private index also drops previously untracked files that became ignored.
        fs.rmSync(indexFile, { force: true });
        await sourceGit(root, ["read-tree", head], { indexFile });
        if (head !== this.#head) {
            const listed = (await sourceGit(root, ["ls-files", "--stage", "-z"], { indexFile })).stdout;
            this.#utf8Inventory = Buffer.from(listed.toString("utf8"), "utf8").equals(listed);
            this.#entries = listed
                .toString("utf8")
                .split("\0")
                .filter(Boolean)
                .map((record) => {
                const match = /^(\d+) ([\da-f]+) 0\t([\S\s]+)$/.exec(record);
                if (!match) {
                    throw new Error("Invalid private snapshot index entry.");
                }
                return { mode: match[1], object: match[2], file: match[3] };
            });
            this.#head = head;
        }
        const others = (await sourceGit(root, ["ls-files", "--others", "--exclude-standard", "-z"], { indexFile })).stdout;
        const files = [
            ...this.#entries.map((entry) => entry.file),
            ...others.toString("utf8").split("\0").filter(Boolean),
        ];
        const input = files.length ? `${files.join("\0")}\0` : "";
        const attributes = await sourceGit(root, ["check-attr", "--all", "-z", "--stdin"], {
            input,
            indexFile,
        });
        // Git accepts several boolean spellings, including numeric values. Let Git
        // normalize them instead of letting an approximate parser change mode or sparse semantics.
        const [autocrlf, fileMode, symlinks, sparse] = await Promise.all(["core.autocrlf", "core.filemode", "core.symlinks", "core.sparsecheckout"].map((key) => sourceGit(root, key === "core.autocrlf" ? ["config", "--get", key] : ["config", "--bool", "--get", key], { acceptedCodes: [0, 1] })));
        const rawNewlines = autocrlf.code === 1 || /^(?:false|no|off|0)$/i.test(autocrlf.stdout.toString("utf8").trim());
        const honorFileMode = fileMode.stdout.toString("utf8").trim() !== "false";
        // Replacing a directory with a symlink requires Git's recursive topology
        // handling, rather than pathspecs for children beyond that new link.
        const directories = new Set(this.#entries.map((entry) => path.dirname(entry.file)));
        let ordinaryDirectories = true;
        for (const directory of directories) {
            let current = directory;
            while (current !== ".") {
                try {
                    if (!fs.lstatSync(path.join(root, current)).isDirectory()) {
                        ordinaryDirectories = false;
                        break;
                    }
                }
                catch {
                    ordinaryDirectories = false;
                    break;
                }
                current = path.dirname(current);
            }
        }
        const raw = ordinaryDirectories &&
            this.#utf8Inventory &&
            Buffer.from(others.toString("utf8"), "utf8").equals(others) &&
            attributes.stdout.length === 0 &&
            sparse.stdout.toString("utf8").trim() !== "true" &&
            rawNewlines &&
            symlinks.stdout.toString("utf8").trim() !== "false" &&
            this.#entries.every((entry) => ["100644", "100755", "120000"].includes(entry.mode) && entry.object.length === 40);
        if (raw) {
            // Native crypto checks every byte instead of trusting timestamps. Git still owns
            // new/changed objects, deletes, executable modes, path quoting and tree construction.
            const buffer = Buffer.allocUnsafe(4 * 1024 * 1024);
            const modified = this.#entries.filter((entry) => !matchesRawBlob(root, entry, buffer, honorFileMode));
            const changed = modified.map((entry) => entry.file);
            changed.push(...others.toString("utf8").split("\0").filter(Boolean));
            if (changed.length) {
                await sourceGit(root, ["--literal-pathspecs", "add", "--all", "--pathspec-from-file=-", "--pathspec-file-nul"], {
                    indexFile,
                    input: `${changed.join("\0")}\0`,
                });
            }
        }
        else {
            // Attributes, normalization, submodules and alternate object formats need Git's
            // full semantics. Never treat a raw byte hash as proof for a filtered blob.
            await sourceGit(root, ["add", "--all", "--", "."], { indexFile });
        }
        const paths = new Set();
        let total = 0;
        // Exact, non-glob replacements of indexed files or new paths share one blob write and one
        // update-index invocation. Pathspec wildcards and directory prefixes need Git's own ls-files
        // matching, so those overlays run sequentially after flushing every earlier replacement.
        const indexed = new Map();
        const indexedDirectories = new Set();
        let exactInventory = false;
        if (overlays.length) {
            const listed = (await sourceGit(root, ["ls-files", "--stage", "-z"], { indexFile })).stdout;
            exactInventory = Buffer.from(listed.toString("utf8"), "utf8").equals(listed);
            for (const record of listed.toString("utf8").split("\0").filter(Boolean)) {
                const match = /^(\d+) [\da-f]+ \d\t([\S\s]+)$/.exec(record);
                if (!match) {
                    throw new Error("Invalid private snapshot index entry.");
                }
                indexed.set(match[2], match[1]);
                addParentDirectories(indexedDirectories, match[2]);
            }
        }
        const pending = [];
        const flush = async () => {
            if (!pending.length) {
                return;
            }
            const blobsDirectory = path.join(this.#scratch.directory, "overlay-blobs");
            fs.rmSync(blobsDirectory, { recursive: true, force: true });
            fs.mkdirSync(blobsDirectory, { recursive: true });
            try {
                for (const [index, overlay] of pending.entries()) {
                    fs.writeFileSync(path.join(blobsDirectory, String(index)), overlay.bytes);
                }
                const blobs = (await sourceGit(blobsDirectory, [
                    `--git-dir=${this.repository.gitDirectory}`,
                    "hash-object",
                    "-w",
                    "--no-filters",
                    "--stdin-paths",
                ], { input: pending.map((_, index) => `${index}\n`).join("") })).stdout
                    .toString("utf8")
                    .trim()
                    .split("\n");
                if (blobs.length !== pending.length) {
                    throw new Error("Git returned an incomplete preview blob inventory.");
                }
                // Repeated --cacheinfo options apply in order exactly like separate invocations,
                // including directory/file conflict rejection. Chunk them below argv limits.
                let args = [];
                let argBytes = 0;
                for (const [index, overlay] of pending.entries()) {
                    assertSourceObjectId(blobs[index]);
                    const info = `${overlay.mode},${blobs[index]},${overlay.path}`;
                    args.push("--cacheinfo", info);
                    argBytes += Buffer.byteLength(info) + 16;
                    if (argBytes >= 128 * 1024) {
                        await sourceGit(root, ["update-index", "--add", ...args], { indexFile });
                        args = [];
                        argBytes = 0;
                    }
                }
                if (args.length) {
                    await sourceGit(root, ["update-index", "--add", ...args], { indexFile });
                }
            }
            finally {
                fs.rmSync(blobsDirectory, { recursive: true, force: true });
            }
            pending.length = 0;
        };
        for (const overlay of overlays) {
            assertSourcePath(overlay.path);
            const identity = overlay.path.normalize("NFC").toLowerCase();
            total += overlay.bytes.length;
            if (paths.has(identity) || total > 256 * 1024 * 1024 || paths.size >= 32768) {
                throw new Error("Preview buffers contain duplicate paths or exceed the snapshot budget.");
            }
            paths.add(identity);
            // Git may precompose argv paths, so only NFC paths are compared directly with the inventory.
            if (exactInventory &&
                overlay.path.normalize("NFC") === overlay.path &&
                !/[*?[]/.test(overlay.path) &&
                !indexedDirectories.has(overlay.path)) {
                const mode = indexed.get(overlay.path);
                if (mode !== undefined && mode !== "100644" && mode !== "100755") {
                    throw new Error(`Preview cannot replace a symlink or submodule buffer: ${overlay.path}`);
                }
                pending.push({ path: overlay.path, mode: mode ?? "100644", bytes: overlay.bytes });
                addParentDirectories(indexedDirectories, overlay.path);
                continue;
            }
            await flush();
            const blob = (await sourceGit(root, ["hash-object", "-w", "--no-filters", "--stdin"], {
                input: overlay.bytes,
            })).stdout
                .toString("utf8")
                .trim();
            const entry = (await sourceGit(root, ["ls-files", "--stage", "-z", "--", overlay.path], { indexFile })).stdout.toString("utf8");
            if (entry && !entry.startsWith("100644 ") && !entry.startsWith("100755 ")) {
                throw new Error(`Preview cannot replace a symlink or submodule buffer: ${overlay.path}`);
            }
            const mode = entry.startsWith("100755 ") ? "100755" : "100644";
            await sourceGit(root, ["update-index", "--add", "--cacheinfo", mode, blob, overlay.path], {
                indexFile,
            });
            addParentDirectories(indexedDirectories, overlay.path);
        }
        await flush();
        const tree = (await sourceGit(root, ["write-tree"], { indexFile })).stdout
            .toString("utf8")
            .trim();
        assertSourceObjectId(tree);
        return tree;
    }
    /** Release the private scratch index and any temporary Git state. */
    dispose() {
        this.#scratch.dispose();
    }
}
//# sourceMappingURL=snapshot-index.js.map