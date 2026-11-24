import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
/** Read a Node errno code when the thrown value exposes one. */
function errorCode(error) {
    if (typeof error === "object" &&
        error !== null &&
        "code" in error &&
        typeof error.code === "string") {
        return error.code;
    }
    return undefined;
}
/** Narrow parsed JSON to a plain object record. */
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
/** Verify an owned regular artifact against its expected bytes without retaining a second copy. */
export function matchesFileSha256(file, expected, sha256, signal) {
    signal?.throwIfAborted();
    const size = typeof expected === "string" ? Buffer.byteLength(expected) : expected.byteLength;
    const metadata = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!metadata?.isFile() || metadata.size !== size) {
        return false;
    }
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
        // Hash the checked file descriptor and cap reads at the expected artifact size.
        const opened = fs.fstatSync(fd);
        if (opened.dev !== metadata.dev || opened.ino !== metadata.ino || opened.size !== size) {
            return false;
        }
        const hash = createHash("sha256");
        const buffer = Buffer.allocUnsafe(Math.min(size, 64 * 1024));
        let remaining = size;
        while (remaining > 0) {
            signal?.throwIfAborted();
            const count = fs.readSync(fd, buffer, 0, Math.min(remaining, buffer.length), null);
            if (count === 0) {
                return false;
            }
            hash.update(buffer.subarray(0, count));
            remaining -= count;
        }
        const final = fs.fstatSync(fd);
        return final.size === size && final.ctimeMs === opened.ctimeMs && hash.digest("hex") === sha256;
    }
    finally {
        fs.closeSync(fd);
    }
}
/**
 * Persist a replacement before exposing it; temporary files always share the destination volume.
 * @param file Destination owned by the caller.
 * @param bytes Complete replacement bytes.
 * @param [mode] Optional permission bits for the replacement; ordinary source callers preserve the existing mode.
 */
export function durableReplace(file, bytes, mode) {
    ensureDurableDirectory(path.dirname(path.resolve(file)));
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
        const fd = fs.openSync(temporary, "wx", mode);
        try {
            fs.writeFileSync(fd, bytes);
            fs.fsyncSync(fd);
        }
        finally {
            fs.closeSync(fd);
        }
        fs.renameSync(temporary, file);
        syncDirectory(path.dirname(file));
    }
    finally {
        fs.rmSync(temporary, { force: true });
    }
}
/**
 * Flush new parent entries too, so the first receipt in a new history directory is durable.
 * @param directory Absolute directory path.
 */
function ensureDurableDirectory(directory) {
    if (fs.existsSync(directory)) {
        return;
    }
    const parent = path.dirname(directory);
    ensureDurableDirectory(parent);
    try {
        fs.mkdirSync(directory);
    }
    catch (error) {
        if (errorCode(error) !== "EEXIST") {
            throw error;
        }
    }
    syncDirectory(parent);
}
/**
 * Flush directory entries after rename/unlink on platforms supporting directory fsync.
 * @param directory Directory whose entries changed.
 */
export function syncDirectory(directory) {
    // Windows does not allow opening directories through this API.
    if (process.platform === "win32") {
        return;
    }
    const fd = fs.openSync(directory, "r");
    try {
        fs.fsyncSync(fd);
    }
    finally {
        fs.closeSync(fd);
    }
}
/**
 * Acquire an exclusive local-process lease, reclaiming only a demonstrably dead owner.
 * A hard link exposes a complete owner record atomically, avoiding empty-lock crash windows.
 * Unknown hosts and live/reused PIDs fail closed. No time-based lock stealing is used.
 * @param file Lock path in a private project directory.
 * @returns Caller must release in finally, including after asynchronous work.
 */
export function acquireFileLease(file) {
    ensureDurableDirectory(path.dirname(path.resolve(file)));
    const owner = JSON.stringify({ pid: process.pid, host: os.hostname(), token: randomUUID() });
    const candidate = `${file}.${randomUUID()}.owner`;
    durableReplace(candidate, owner);
    try {
        try {
            fs.linkSync(candidate, file);
        }
        catch (error) {
            if (errorCode(error) !== "EEXIST") {
                throw error;
            }
            const previous = fs.readFileSync(file, "utf8");
            const parsed = JSON.parse(previous);
            let dead = false;
            if (isRecord(parsed) &&
                parsed.host === os.hostname() &&
                typeof parsed.pid === "number" &&
                Number.isSafeInteger(parsed.pid) &&
                parsed.pid > 0) {
                try {
                    process.kill(parsed.pid, 0);
                }
                catch (cause) {
                    dead = errorCode(cause) === "ESRCH";
                }
            }
            if (!dead) {
                throw new Error(`An operation owns ${file}. Retry after it finishes.`, { cause: error });
            }
            // Serialize reclaimers. A crash during reclamation is itself recoverable through this lease.
            const recovery = acquireFileLease(`${file}.recovery`);
            try {
                if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === previous) {
                    fs.unlinkSync(file);
                }
                fs.linkSync(candidate, file);
            }
            finally {
                recovery.release();
            }
        }
        syncDirectory(path.dirname(file));
    }
    finally {
        fs.rmSync(candidate, { force: true });
    }
    return {
        release() {
            if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === owner) {
                fs.unlinkSync(file);
                syncDirectory(path.dirname(file));
            }
        },
    };
}
//# sourceMappingURL=durable-files.js.map