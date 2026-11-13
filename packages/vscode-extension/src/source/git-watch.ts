/**
 * Git metadata that status, fsmonitor, and repository clients rewrite without changing HEAD,
 * refs, or the working tree. Watching these retriggers status forever.
 */
export function isGitCacheNoise(relative: string): boolean {
  if (relative === ".git") {
    return true;
  }
  if (!relative.startsWith(".git/")) {
    return false;
  }
  return (
    relative.includes("/fsmonitor--daemon/") ||
    relative === ".git/gk" ||
    relative.startsWith(".git/gk/") ||
    relative.startsWith(".git/objects/") ||
    relative.startsWith(".git/refs/uttori/") ||
    relative.startsWith(".git/refs/tags/") ||
    relative.startsWith(".git/refs/remotes/") ||
    relative.startsWith(".git/hooks/") ||
    relative.startsWith(".git/logs/") ||
    relative.startsWith(".git/info/")
  );
}

/** Index stat-cache updates from `git status` / `git diff`, including linked worktrees. */
export function isGitIndexEcho(relative: string): boolean {
  if (!relative.startsWith(".git/")) {
    return false;
  }
  const name = relative.slice(relative.lastIndexOf("/") + 1);
  return name === "index" || name === "index.lock" || name === "index.backup";
}

/** Watch only the active branch and native state that changes review, staging or recovery. */
export function isSourceGitChange(relative: string, branchRef?: string): boolean {
  return (
    (branchRef !== undefined && relative === `.git/${branchRef}`) ||
    isGitIndexEcho(relative) ||
    [
      ".git/HEAD",
      ".git/packed-refs",
      ".git/MERGE_HEAD",
      ".git/CHERRY_PICK_HEAD",
      ".git/REVERT_HEAD",
    ].includes(relative) ||
    relative.startsWith(".git/rebase-merge") ||
    relative.startsWith(".git/rebase-apply")
  );
}
