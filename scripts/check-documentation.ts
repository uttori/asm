import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

/** Root contributor documents whose local links are release-gated. */
const ROOT_DOCUMENTS = [
  "README.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
  "fixtures/external/README.md",
] as const;

/** Package docs are public. The root docs/ tree is internal research and bookkeeping. */
const DOCUMENT_DIRECTORIES = ["packages"] as const;

const SKIPPED_DIRECTORIES = new Set(["dist", "node_modules", "out", "server", "sidecars"]);

/** GitHub Actions surfaces whose names and labels are part of the contributor experience. */
const WORKFLOWS = [
  ".github/workflows/debug-sidecar-portability.yml",
  ".github/workflows/external-fixtures.yml",
  ".github/workflows/release-candidate.yml",
] as const;

/** Read new guides before staging, but require link destinations to survive a clean checkout. */
function checkoutPaths(root: string) {
  // A source archive has no index. Its extracted contents are the only available files.
  if (!fs.existsSync(path.join(root, ".git"))) {
    return undefined;
  }
  const files = execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-t", "-z"],
    { cwd: root, encoding: "utf8" },
  );
  const tracked = new Set(["."]);
  const pending = new Set<string>();
  for (const record of files.split("\0")) {
    // With -t, Git prefixes untracked files with "? " and omits ignored local notes entirely.
    let entry = record.slice(2);
    if (record.startsWith("? ")) {
      pending.add(entry);
      continue;
    }
    // Git emits forward slashes on every platform. Stop at the first known ancestor.
    while (entry && !tracked.has(entry)) {
      tracked.add(entry);
      entry = path.posix.dirname(entry);
    }
  }
  return { tracked, pending };
}

/** Planning notes are private even when a copy has been added to the repository. */
const workNote = /(?:^|[./_-])(?:todo|plan|worklog|tasks)\.md$/i;

/**
 * Discovers the public Markdown surface without pulling in generated or dependency content.
 * @param root Repository root.
 * @param checkout Git paths, or undefined when inspecting an extracted source archive.
 * @returns Sorted repository-relative document paths.
 */
const markdownDocuments = (root: string, checkout: ReturnType<typeof checkoutPaths>): string[] => {
  const documents: string[] = [...ROOT_DOCUMENTS];
  const isGuide = (file: string) =>
    file.endsWith(".md") && (!checkout || checkout.tracked.has(file) || checkout.pending.has(file));
  // Include new top-level guides automatically so moving content out of internal research
  // cannot leave its links outside the publication gate.
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.isFile() && isGuide(entry.name)) {
      documents.push(entry.name);
    }
  }
  const visit = (relativeDirectory: string): void => {
    const absoluteDirectory = path.resolve(root, relativeDirectory);
    if (!fs.existsSync(absoluteDirectory)) {
      return;
    }
    for (const entry of fs.readdirSync(absoluteDirectory, { withFileTypes: true })) {
      const relative = path.posix.join(relativeDirectory, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) {
          visit(relative);
        }
      } else if (entry.isFile() && isGuide(relative)) {
        documents.push(relative);
      }
    }
  };
  for (const directory of DOCUMENT_DIRECTORIES) {
    visit(directory);
  }
  return [...new Set(documents)].toSorted();
};

/**
 * Extracts the destination token from inline Markdown links in linear time.
 *
 * A broad nested-quantifier regular expression makes a documentation gate an avoidable denial-of-
 * service surface when a generated document contains an extremely long malformed link. This small
 * scanner intentionally handles the repository's inline-link subset without a nested regex.
 * @param markdown Document text.
 * @returns Raw destination tokens.
 */
const markdownTargets = (markdown: string): string[] => {
  const targets: string[] = [];
  let cursor = 0;
  while (cursor < markdown.length) {
    const marker = markdown.indexOf("](", cursor);
    if (marker < 0) {
      break;
    }
    const start = marker + 2;
    if (markdown[start] === "<") {
      const end = markdown.indexOf(">", start + 1);
      if (end >= 0) {
        targets.push(markdown.slice(start, end + 1));
      }
      cursor = end >= 0 ? end + 1 : start + 1;
      continue;
    }
    let end = start;
    while (end < markdown.length && markdown[end] !== ")" && !/\s/.test(markdown[end] ?? "")) {
      end++;
    }
    if (end > start) {
      targets.push(markdown.slice(start, end));
    }
    cursor = Math.max(end, start + 1);
  }
  return targets;
};

/**
 * Extracts destinations declared by Markdown reference-link definitions.
 * @param markdown Document text.
 * @returns Raw destination tokens.
 */
const markdownReferenceTargets = (markdown: string): string[] => {
  const targets: string[] = [];
  for (const line of markdown.split(/\r?\n/)) {
    const match = /^ {0,3}\[[^\]]+]:\s*(<[^>]+>|\S+)/.exec(line);
    if (match?.[1]) {
      targets.push(match[1]);
    }
  }
  return targets;
};

/**
 * Removes fenced examples so link-shaped source text is not validated as documentation.
 * @param markdown Document text.
 * @returns Document text without fenced blocks.
 */
const withoutFencedCode = (markdown: string): string => {
  const lines: string[] = [];
  let fence: "```" | "~~~" | undefined;
  for (const line of markdown.split(/\r?\n/)) {
    const trimmed = line.trimStart();
    if (!fence && (trimmed.startsWith("```") || trimmed.startsWith("~~~"))) {
      fence = trimmed.startsWith("```") ? "```" : "~~~";
      continue;
    }
    if (fence && trimmed.startsWith(fence)) {
      fence = undefined;
      continue;
    }
    if (!fence) {
      lines.push(line);
    }
  }
  return lines.join("\n");
};

/**
 * Tests one ASCII URI-scheme character.
 * @param character Candidate scheme character.
 * @returns Whether it is valid.
 */
const schemeCharacter = (character: string): boolean => {
  const lower = character.toLowerCase();
  return (
    (lower >= "a" && lower <= "z") ||
    (character >= "0" && character <= "9") ||
    character === "+" ||
    character === "." ||
    character === "-"
  );
};

/**
 * Converts a Markdown link target into a local file and optional heading fragment.
 * Published READMEs use absolute GitHub links so npm and Marketplace can render them. Links back
 * into this repository still need validation against the candidate checkout before publication.
 * @param root Checkout containing the public guides.
 * @param document Absolute document path containing the link.
 * @param rawTarget Raw first token inside the Markdown link destination.
 * @returns Local reference, or undefined for an external target.
 */
const localTarget = (
  root: string,
  document: string,
  rawTarget: string,
): { file: string; anchor?: string } | undefined => {
  let target = rawTarget.replace(/^<|>$/g, "");
  const repositoryLink = /^https:\/\/github\.com\/uttori\/asm\/(?:blob|tree)\/(?:master|main)\//;
  if (repositoryLink.test(target)) {
    const relative = target.replace(repositoryLink, "");
    const hash = relative.indexOf("#");
    const pathname = hash < 0 ? relative : relative.slice(0, hash);
    const fragment = hash < 0 ? "" : relative.slice(hash);
    target = path.relative(path.dirname(document), path.resolve(root, pathname)) + fragment;
  }
  const colon = target.indexOf(":");
  let hasScheme = colon > 0 && target[0].toLowerCase() >= "a" && target[0].toLowerCase() <= "z";
  for (let index = 1; hasScheme && index < colon; index++) {
    hasScheme = schemeCharacter(target[index] ?? "");
  }
  if (target.startsWith("/") || hasScheme) {
    return undefined;
  }
  const hash = target.indexOf("#");
  const pathname = decodeURIComponent(hash < 0 ? target : target.slice(0, hash));
  const anchor = hash < 0 ? undefined : decodeURIComponent(target.slice(hash + 1));
  return {
    file: pathname === "" ? document : path.resolve(path.dirname(document), pathname),
    ...(anchor ? { anchor } : {}),
  };
};

/**
 * Approximates GitHub's stable heading ids for the repository's Markdown subset.
 * @param markdown Document text.
 * @returns Linkable heading fragments.
 */
const headingAnchors = (markdown: string): Set<string> => {
  const anchors = new Set<string>();
  const duplicates = new Map<string, number>();
  for (const line of withoutFencedCode(markdown).split("\n")) {
    const match = /^ {0,3}#{1,6}[\t ]+(.+?)[\t ]*#*[\t ]*$/.exec(line);
    if (!match?.[1]) {
      continue;
    }
    const base = match[1]
      .replace(/<[^>]*>/g, "")
      .replace(/\[([^\]]+)]\([^)]*\)/g, "$1")
      .replace(/[*_`~]/g, "")
      .toLowerCase()
      .replace(/[^\s\w-]/g, "")
      .trim()
      .replace(/\s/g, "-");
    const count = duplicates.get(base) ?? 0;
    duplicates.set(base, count + 1);
    anchors.add(count === 0 ? base : `${base}-${count}`);
  }
  return anchors;
};

/** Project configs use bundled plugin names. Private import specifiers only work in the checkout. */
export function npmDocumentationFailures(markdown: string, standaloneReadme = false): string[] {
  const failures: string[] = [];
  for (const line of markdown.split("\n")) {
    if (line.includes("@uttori/asm-")) {
      failures.push("retired assembler package name in documentation");
    }
    if (/\bnpm\s+[^\n&;`|]*\s(?:--workspaces?|-w)(?:\s|=|$|`)/.test(line)) {
      failures.push("npm command requires a removed workspace");
    }
    if (/--plugin(?:-option)?[\s=]+["']?#(?:plugin-|game-)/.test(line)) {
      failures.push("use the bundled plugin name in CLI arguments");
    }
  }
  if (standaloneReadme) {
    // npm renders this document without the checkout's sibling Markdown files.
    const links = withoutFencedCode(markdown);
    for (const target of [...markdownTargets(links), ...markdownReferenceTargets(links)]) {
      if (!/^(?:https:\/\/|#|mailto:)/.test(target)) {
        failures.push(`non-portable CLI README link '${target}'`);
      }
    }
  }
  return failures;
}

/**
 * Verifies public entry points and links, rejecting dependencies on internal research documents.
 * @param root Directory containing the checkout or extracted source archive.
 */
export const checkDocumentation = (root = process.cwd()): void => {
  const failures: string[] = [];
  const checkout = checkoutPaths(root);
  const documents = markdownDocuments(root, checkout);
  // All source modules need guides even though only the editor has a nested manifest.
  // Use the source directory as the marker and ignore generated directories.
  for (const entry of fs.readdirSync(path.join(root, "packages"), { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }
    const directory = path.join(root, "packages", entry.name);
    if (!fs.existsSync(path.join(directory, "src"))) {
      continue;
    }
    const guide = `packages/${entry.name}/README.md`;
    const readme = path.join(root, guide);
    if (!fs.existsSync(readme) || fs.readFileSync(readme, "utf8").trim().length === 0) {
      failures.push(`${guide}: missing required module README`);
    } else if (checkout && !checkout.tracked.has(guide)) {
      failures.push(`${guide}: untracked module README`);
    }
  }
  const anchorsByFile = new Map<string, Set<string>>();
  for (const document of documents) {
    const absoluteDocument = path.resolve(root, document);
    if (!fs.existsSync(absoluteDocument)) {
      failures.push(`${document}: missing required contributor document`);
      continue;
    }
    if (
      checkout &&
      ROOT_DOCUMENTS.some((file) => file === document) &&
      !checkout.tracked.has(document)
    ) {
      failures.push(`${document}: untracked contributor document`);
    }
    const markdown = fs.readFileSync(absoluteDocument, "utf8");
    for (const failure of npmDocumentationFailures(
      markdown,
      document === "packages/cli/README.md",
    )) {
      failures.push(`${document}: ${failure}`);
    }
    const linkSource = withoutFencedCode(markdown);
    if (workNote.test(document) || /^ {0,3}[*+-] +\[[ Xx]] +/m.test(linkSource)) {
      failures.push(
        `${document}: keep work plans and task checklists outside public documentation`,
      );
    }
    for (const rawTarget of [
      ...markdownTargets(linkSource),
      ...markdownReferenceTargets(linkSource),
    ]) {
      if (/^<?(?:file:|[a-z]:[/\\])/i.test(rawTarget)) {
        failures.push(`${document}: machine-specific file link '${rawTarget}'`);
        continue;
      }
      const target = localTarget(root, absoluteDocument, rawTarget);
      if (!target) {
        continue;
      }
      // Check resolved destinations so relative paths and published GitHub URLs follow the
      // same public-documentation boundary, even when the internal file exists.
      const relative = path.relative(root, target.file).split(path.sep).join("/") || ".";
      if (relative === ".." || relative.startsWith("../") || path.isAbsolute(relative)) {
        failures.push(`${document}: link outside the checkout '${rawTarget}'`);
        continue;
      }
      if (/^(?:docs|local only)(?:\/|$)/i.test(relative) || workNote.test(relative)) {
        failures.push(`${document}: public link to internal documentation '${rawTarget}'`);
        continue;
      }
      if (!fs.existsSync(target.file)) {
        failures.push(`${document}: broken local link '${rawTarget}'`);
        continue;
      }
      // A developer's local files must not make a broken release candidate look valid.
      if (checkout && relative !== document && !checkout.tracked.has(relative)) {
        failures.push(`${document}: link to untracked path '${rawTarget}'`);
        continue;
      }
      if (
        target.anchor &&
        fs.statSync(target.file).isFile() &&
        path.extname(target.file).toLowerCase() === ".md"
      ) {
        let anchors = anchorsByFile.get(target.file);
        if (!anchors) {
          anchors = headingAnchors(fs.readFileSync(target.file, "utf8"));
          anchorsByFile.set(target.file, anchors);
        }
        if (!anchors.has(target.anchor.toLowerCase())) {
          failures.push(`${document}: broken local heading '${rawTarget}'`);
        }
      }
    }
  }
  for (const workflow of WORKFLOWS) {
    if (
      !fs.existsSync(path.resolve(root, workflow)) ||
      (checkout && !checkout.tracked.has(workflow))
    ) {
      failures.push(`${workflow}: missing required contributor workflow`);
    }
  }
  if (failures.length > 0) {
    throw new Error(`Documentation validation failed:\n${failures.join("\n")}`);
  }
  console.log(
    `${documents.length} public entry points and ${WORKFLOWS.length} workflows passed documentation checks.`,
  );
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  checkDocumentation();
}
