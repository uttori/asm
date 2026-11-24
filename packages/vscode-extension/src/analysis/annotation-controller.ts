/** Configurable, snapshot-backed source information using native editor decorations and hovers. */
import * as path from "node:path";

import {
  commands,
  ConfigurationTarget,
  DecorationRangeBehavior,
  Hover,
  MarkdownString,
  Range,
  StatusBarAlignment,
  ThemeColor,
  window,
  workspace,
  type CancellationToken,
  type Disposable,
  type Position,
  type TextDocument,
  type TextEditor,
  type TextEditorDecorationType,
  type StatusBarItem,
  type Uri,
} from "vscode";

import {
  readEditorInformationConfiguration,
  INFORMATION_PRESETS,
  type EditorInformationConfiguration,
} from "../editor-info/configuration.js";
import {
  type EditorProjectManifest,
  EditorInformationProvider,
  type EditorInformationService,
  type EditorInformationHost,
} from "../editor-info/provider.js";

/** Accept only built-in editor information preset names from settings. */
function isInformationPreset(value: string): value is keyof typeof INFORMATION_PRESETS {
  return value === "compact" || value === "authoring" || value === "disassembly";
}

/** Narrow host payloads to plain objects before manifest validation. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate one analysis manifest snapshot from the host. */
function isEditorProjectManifest(value: unknown): value is EditorProjectManifest {
  return (
    isRecord(value) &&
    typeof value.target === "string" &&
    isRecord(value.rom) &&
    typeof value.rom.contentSha256 === "string" &&
    typeof value.rom.contentSize === "number" &&
    Array.isArray(value.addressSpaces) &&
    value.addressSpaces.every(
      (space) => isRecord(space) && typeof space.id === "string" && typeof space.kind === "string",
    )
  );
}
import {
  INFORMATION_FIELDS,
  renderInformation,
  INFORMATION_SECTIONS,
  renderInformationSection,
  templateRequirements,
} from "../editor-info/format.js";
import { informationOverlayGap } from "../editor-info/layout.js";
import { EditorInformationWorker } from "../editor-info/worker-client.js";
import { discoverAnalysisDebugMapFiles } from "./debug-maps.js";
import { findAnalysisProjectDirectories } from "./project-discovery.js";
import { analysisWorker } from "./worker-client.js";

/** Host cancellation and dirty state can change during an awaited information query. */
function cancellationRequested(token: CancellationToken): boolean {
  return token.isCancellationRequested;
}

/** Whether the editor buffer differs from its last saved revision. */
function documentDirty(document: TextDocument): boolean {
  return document.isDirty;
}

/** Existing toolbar command ID remains stable for saved keybindings. */
export const TOGGLE_ANALYSIS_ANNOTATIONS_COMMAND = "asm.analysis.toggleAnnotations";

/** Languages whose buffers can be build sources before any map has been loaded. */
const ASSEMBLY_LANGUAGES = new Set(["uttori-snes", "uttori-65xx"]);
/** Manifest reads in flight at once while discovering analysis projects. */
const MANIFEST_CONCURRENCY = 4;
/** Builds publish a map and output together; one invalidation covers the whole burst. */
const WATCHER_INVALIDATE_DELAY_MS = 100;
/** Scrolling fires per frame; only the settled viewport is queried. */
const VIEWPORT_REFRESH_DELAY_MS = 150;
/** Explicit and editor-switch refreshes stay responsive. */
const REFRESH_DELAY_MS = 75;

/**
 * Use each resource's folder scope, falling back to personal settings outside a workspace.
 * @param uri Active resource, when available.
 * @returns Scope for explicit user actions.
 */
const configurationTarget = (uri: Uri | undefined): ConfigurationTarget =>
  uri && workspace.getWorkspaceFolder(uri)
    ? ConfigurationTarget.WorkspaceFolder
    : ConfigurationTarget.Global;

/** Independent per-editor generations prevent late viewport work from repainting another editor. */
export class AnalysisAnnotationController implements Disposable {
  /** Snapshot-backed information service feeding decorations and hovers. */
  readonly provider: EditorInformationService;
  readonly #decoration: TextEditorDecorationType;
  readonly #disposables: { dispose(): unknown }[] = [];
  readonly #timers = new Map<TextEditor, ReturnType<typeof setTimeout>>();
  readonly #generations = new WeakMap<TextEditor, number>();
  readonly #reportedIssues = new Set<string>();
  readonly #status: StatusBarItem;
  /** Per-editor explanations prevent a background split's result from replacing active status. */
  readonly #explanations = new WeakMap<TextEditor, string>();
  /** Last viewport queried per editor; scroll events that settle on it do no provider work. */
  readonly #viewports = new WeakMap<TextEditor, string>();
  /** Unsaved files as of the last invalidation; facts depend on this set, not buffer contents. */
  #knownDirty: ReadonlySet<string> = new Set();
  #invalidateTimer?: ReturnType<typeof setTimeout>;
  #inlineContext?: boolean;
  #disposed = false;

  /** Disposal can win the race against an in-flight diagnostics query. */
  #isDisposed(): boolean {
    return this.#disposed;
  }

  constructor(provider?: EditorInformationService, workerFile?: string) {
    const host: EditorInformationHost = {
      discoverMaps: discoverAnalysisDebugMapFiles,
      projects: async () => {
        const directories = await findAnalysisProjectDirectories();
        // Indexed by discovery order so concurrent replies cannot reorder project precedence.
        const manifests: (EditorProjectManifest | undefined)[] = [];
        let next = 0;
        const load = async (): Promise<void> => {
          while (next < directories.length) {
            const index = next++;
            try {
              const manifest = await analysisWorker().request(directories[index], "manifest");
              if (isEditorProjectManifest(manifest)) {
                manifests[index] = manifest;
              }
            } catch {
              /* One unavailable analysis project must not hide valid build information. */
            }
          }
        };
        await Promise.all(
          Array.from({ length: Math.min(MANIFEST_CONCURRENCY, directories.length) }, load),
        );
        return directories.flatMap((directory, index) => {
          const manifest = manifests[index];
          return manifest ? [{ directory, manifest }] : [];
        });
      },
      request: (directory, operation, options) =>
        analysisWorker().request(directory, operation, options),
    };
    this.provider =
      provider ??
      (workerFile
        ? new EditorInformationWorker(workerFile, host)
        : new EditorInformationProvider(host));
    this.#decoration = window.createTextEditorDecorationType({
      rangeBehavior: DecorationRangeBehavior.ClosedClosed,
    });
    this.#status = window.createStatusBarItem(StatusBarAlignment.Right, 40);
    this.#status.name = "Inline Source Information";
    this.#status.command = "asm.editorInfo.showStatus";
    this.#disposables.push(
      this.#status,
      commands.registerCommand("asm.editorInfo.showStatus", () => this.showStatus()),
      commands.registerCommand("asm.editorInfo.choosePreset", () => this.choosePreset()),
      commands.registerCommand("asm.editorInfo.configureInline", () => this.configureInline()),
      commands.registerCommand("asm.editorInfo.inspectLine", () => this.inspectLine()),
    );
    const watcher = workspace.createFileSystemWatcher("**/*");
    const changed = (uri: Uri): void => {
      if (this.#disposed || !this.provider.tracks(uri.fsPath)) {
        return;
      }
      clearTimeout(this.#invalidateTimer);
      this.#invalidateTimer = setTimeout(() => this.invalidate(), WATCHER_INVALIDATE_DELAY_MS);
    };
    this.#disposables.push(
      watcher,
      watcher.onDidChange(changed),
      watcher.onDidCreate(changed),
      watcher.onDidDelete(changed),
    );
  }

  #configuration(uri: Uri): EditorInformationConfiguration {
    const result = readEditorInformationConfiguration(workspace.getConfiguration("asm", uri));
    for (const issue of result.issues) {
      if (!this.#reportedIssues.has(issue)) {
        this.#reportedIssues.add(issue);
        void window.showWarningMessage(issue);
      }
    }
    return result;
  }

  #dirtyFiles(): ReadonlySet<string> {
    return new Set(
      workspace.textDocuments
        .filter((document) => document.isDirty && document.uri.scheme === "file")
        .map((document) => path.resolve(document.uri.fsPath)),
    );
  }

  /**
   * Publish status only for the active assembly editor; retain reasons for explicit inspection.
   * @param editor Editor owning this generation's result.
   * @param label Brief state shown in the status bar.
   * @param explanation Full diagnostic retained for the status report.
   */
  #setStatus(editor: TextEditor, label: string, explanation: string): void {
    this.#explanations.set(editor, explanation);
    if (editor !== window.activeTextEditor || this.#disposed) {
      return;
    }
    this.#status.text = `$(info) Inline: ${label}`;
    this.#status.tooltip = `${explanation.slice(0, 1600)}\n\nClick for source information diagnostics.`;
    this.#status.show();
  }

  /** Show the latest display outcome plus exact map/dependency rejection evidence on demand. */
  async showStatus(): Promise<void> {
    const editor = window.activeTextEditor;
    if (!editor) {
      return;
    }
    const config = this.#configuration(editor.document.uri);
    let reasons: readonly string[];
    try {
      reasons = await this.provider.diagnostics(editor.document.uri.fsPath, this.#dirtyFiles());
    } catch (error) {
      reasons = [error instanceof Error ? error.message : String(error)];
    }
    const document = await workspace.openTextDocument({
      language: "plaintext",
      content: [
        `Inline source information: ${editor.document.uri.fsPath}`,
        `Enabled: ${config.inlineEnabled}; placement: ${config.placement}; column: ${config.column}`,
        `Language: ${editor.document.languageId}; unsaved: ${editor.document.isDirty}`,
        this.#explanations.get(editor) ?? "No display result yet.",
        "",
        ...reasons,
        ...(!reasons.length ? ["Build map and saved source dependencies match."] : []),
      ].join("\n"),
    });
    await window.showTextDocument(document, { preview: true, viewColumn: editor.viewColumn });
  }

  /** Invalidate data only when inputs change; display-only refreshes reuse the same cached facts. */
  invalidate(): void {
    clearTimeout(this.#invalidateTimer);
    this.#invalidateTimer = undefined;
    this.#knownDirty = this.#dirtyFiles();
    this.provider.invalidate();
    for (const editor of window.visibleTextEditors) {
      this.#generations.set(editor, (this.#generations.get(editor) ?? 0) + 1);
      editor.setDecorations(this.#decoration, []);
    }
    this.refresh();
  }

  /** A changed target or include configuration cannot reuse the previous interpretation of source. */
  configurationChanged(): void {
    this.provider.configurationChanged();
    this.invalidate();
  }

  /**
   * Remember a successful build even if automatic discovery has reached its map-file limit.
   * @param debugMapPath Newly published map filename.
   * @param sourceRoot Owning workspace/include resolution root.
   */
  buildCompleted(debugMapPath: string, sourceRoot: string): void {
    this.provider.buildCompleted(debugMapPath, sourceRoot);
    this.refresh();
  }

  /**
   * Coalesce scrolling; both disabled surfaces produce no provider work.
   * @param editor Optional editor; omission refreshes all visible editors.
   */
  refresh(editor?: TextEditor): void {
    this.#refresh(editor ? [editor] : window.visibleTextEditors, REFRESH_DELAY_MS);
  }

  /**
   * Scroll-driven refresh: waits for the viewport to settle and skips a viewport identical to the
   * one already queried under the current generation.
   * @param editor Editor whose visible ranges changed.
   */
  viewportChanged(editor: TextEditor): void {
    if (this.#viewports.get(editor) === this.#viewportKey(editor)) {
      return;
    }
    this.#refresh([editor], VIEWPORT_REFRESH_DELAY_MS);
  }

  #viewportKey(editor: TextEditor): string {
    return `${this.#generations.get(editor) ?? 0}:${editor.document.version}:${editor.visibleRanges
      .map((range) => `${range.start.line}-${range.end.line}`)
      .join(",")}`;
  }

  #refresh(editors: readonly TextEditor[], delay: number): void {
    if (this.#disposed) {
      return;
    }
    if (
      !window.activeTextEditor ||
      !ASSEMBLY_LANGUAGES.has(window.activeTextEditor.document.languageId)
    ) {
      this.#status.hide();
    }
    for (const current of editors) {
      const generation = (this.#generations.get(current) ?? 0) + 1;
      this.#generations.set(current, generation);
      this.#viewports.set(current, this.#viewportKey(current));
      clearTimeout(this.#timers.get(current));
      this.#timers.delete(current);
      const config = this.#configuration(current.document.uri);
      if (current === window.activeTextEditor && this.#inlineContext !== config.inlineEnabled) {
        this.#inlineContext = config.inlineEnabled;
        void commands.executeCommand(
          "setContext",
          "asm.editorInfo.inlineEnabled",
          config.inlineEnabled,
        );
      }
      if (
        !config.inlineEnabled ||
        !config.parts.length ||
        current.document.isDirty ||
        current.document.uri.scheme !== "file" ||
        !ASSEMBLY_LANGUAGES.has(current.document.languageId)
      ) {
        current.setDecorations(this.#decoration, []);
        if (ASSEMBLY_LANGUAGES.has(current.document.languageId)) {
          let reason = "Inline source information requires a saved local file.";
          let label = "Unavailable";
          if (!config.inlineEnabled) {
            label = "Off";
            reason =
              "Inline information is disabled. Use the eye button to enable it; hover is independent.";
          } else if (!config.parts.length) {
            label = "No fields";
            reason =
              "No inline fields are selected. Use Assembly: Configure Inline Fields or choose a preset.";
          } else if (current.document.isDirty) {
            label = "Unsaved";
            reason =
              "This file has unsaved changes. Save it and run Build Binary to refresh source information.";
          }
          this.#setStatus(current, label, reason);
        }
        continue;
      }
      this.#setStatus(
        current,
        "Loading",
        "Validating build maps and loading information for visible source lines.",
      );
      this.#timers.set(
        current,
        setTimeout(() => {
          this.#timers.delete(current);
          void this.#decorate(current, generation, config).catch((error: unknown) => {
            if (this.#generations.get(current) === generation) {
              current.setDecorations(this.#decoration, []);
              this.#setStatus(
                current,
                "Error",
                `Source information failed: ${error instanceof Error ? error.message : String(error)}`,
              );
            }
          });
        }, delay),
      );
    }
  }

  /** Toggle only inline information, preserving independently configured hover behavior. */
  async toggle(): Promise<void> {
    const resource = window.activeTextEditor?.document.uri;
    const config = workspace.getConfiguration("asm", resource);
    const enabled = readEditorInformationConfiguration(config).inlineEnabled;
    if (enabled) {
      for (const editor of window.visibleTextEditors) {
        this.#generations.set(editor, (this.#generations.get(editor) ?? 0) + 1);
        editor.setDecorations(this.#decoration, []);
      }
    }
    const target = configurationTarget(resource);
    await config.update("editorInfo.inline.enabled", !enabled, target);
    // A deliberate toggle replaces the legacy value at this scope. Inherited values remain
    // untouched so other workspace folders keep their own visibility preferences.
    const legacy = config.inspect<boolean>("analysis.showAnnotations");
    if (
      (target === ConfigurationTarget.Global && legacy?.globalValue !== undefined) ||
      (target === ConfigurationTarget.WorkspaceFolder &&
        (legacy?.workspaceFolderValue !== undefined || legacy?.workspaceValue !== undefined))
    ) {
      await config.update("analysis.showAnnotations", undefined, target);
    }
    this.refresh();
  }

  /**
   * Includes can change another open file's layout; clear all affected work immediately when a
   * build dependency or assembly buffer enters or leaves the unsaved state. Facts come only from
   * saved bytes plus the unsaved-file set, so further edits to an already unsaved buffer change
   * nothing and do no work.
   * @param document Changed document, including unsaved buffers.
   */
  documentChanged(document: TextDocument): void {
    if (
      this.#knownDirty.has(path.resolve(document.uri.fsPath)) !== document.isDirty &&
      this.#affectsInformation(document)
    ) {
      this.invalidate();
    }
  }

  /**
   * Saving publishes new dependency bytes and clears the unsaved state of that document.
   * @param document Saved document.
   */
  documentSaved(document: TextDocument): void {
    if (this.#affectsInformation(document)) {
      this.invalidate();
    }
  }

  /** Untracked non-assembly local files cannot change any loaded or discoverable build map. */
  #affectsInformation(document: TextDocument): boolean {
    return (
      document.uri.scheme === "file" &&
      (ASSEMBLY_LANGUAGES.has(document.languageId) ||
        this.provider.tracks(document.uri.fsPath))
    );
  }

  async #decorate(
    editor: TextEditor,
    generation: number,
    config: EditorInformationConfiguration,
  ): Promise<void> {
    const version = editor.document.version;
    const facts = await this.provider.lines(
      editor.document.uri.fsPath,
      editor.visibleRanges.map((range) => ({
        start: range.start.line + 1,
        end: range.end.line + 1,
      })),
      templateRequirements(config.parts),
      this.#dirtyFiles(),
    );
    if (
      this.#disposed ||
      this.#generations.get(editor) !== generation ||
      editor.document.version !== version ||
      editor.document.isDirty
    ) {
      return;
    }
    const rows = [...facts].filter(([line]) => line >= 1 && line <= editor.document.lineCount);
    const tabSize = typeof editor.options.tabSize === "number" ? editor.options.tabSize : 4;
    // Instance options preserve folder-specific colors while sharing one native decoration type.
    const color = config.color.startsWith("#") ? config.color : new ThemeColor(config.color);
    const decorations = rows.flatMap(([line, infos]) => {
      const text = renderInformation(infos, config.parts, config.separator, config.maximum);
      if (!text) {
        return [];
      }
      const source = editor.document.lineAt(line - 1).text;
      const gap =
        config.placement === "aligned" ? informationOverlayGap(source, tabSize, config.column) : 3;
      return [
        {
          range: new Range(line - 1, source.length, line - 1, source.length),
          renderOptions: { after: { margin: `0 0 0 ${gap}ch`, contentText: text, color } },
        },
      ];
    });
    // The suffix owns no hover payload; the client hover middleware formats only the requested line.
    editor.setDecorations(this.#decoration, decorations);
    if (decorations.length) {
      this.#setStatus(
        editor,
        `${decorations.length} lines`,
        `${decorations.length} visible source lines have inline information. Long lines keep their own suffixes after the source; they do not move other lines' annotations.`,
      );
    } else {
      const reasons = await this.provider.diagnostics(
        editor.document.uri.fsPath,
        this.#dirtyFiles(),
      );
      // Diagnostics can involve asynchronous discovery too; disabled or newer editors win.
      if (this.#generations.get(editor) !== generation || this.#isDisposed()) {
        return;
      }
      let reason =
        "No mapped source lines in this viewport. Scroll to an instruction or emitted data.";
      let label = "No mapped lines";
      if (reasons.length) {
        label = "Unavailable";
        reason = reasons.join("\n");
      } else if (rows.length) {
        label = "No field values";
        reason =
          "The selected inline fields have no values on these lines. Choose the compact or authoring preset; runtime fields require matching analysis evidence.";
      }
      this.#setStatus(editor, label, reason);
    }
  }

  /**
   * Append compact analysis independently of the language server's instruction documentation.
   * @param document Source snapshot requested by VS Code.
   * @param position Hovered zero-based source position.
   * @param token Host cancellation; stale replies are discarded.
   * @returns Compact additional hover, or nothing when unavailable.
   */
  async provideHover(
    document: TextDocument,
    position: Position,
    token: CancellationToken,
  ): Promise<Hover | undefined> {
    const config = this.#configuration(document.uri);
    if (
      !config.hoverEnabled ||
      !config.rows.length ||
      document.isDirty ||
      token.isCancellationRequested
    ) {
      return undefined;
    }
    const version = document.version;
    try {
      const facts = await this.provider.lines(
        document.uri.fsPath,
        [{ start: position.line + 1, end: position.line + 1 }],
        templateRequirements(config.rows),
        this.#dirtyFiles(),
      );
      const currentConfiguration = this.#configuration(document.uri);
      if (
        this.#disposed ||
        cancellationRequested(token) ||
        version !== document.version ||
        documentDirty(document) ||
        !currentConfiguration.hoverEnabled ||
        JSON.stringify(currentConfiguration.rows) !== JSON.stringify(config.rows)
      ) {
        return undefined;
      }
      const infos = facts.get(position.line + 1) ?? [];
      const text = renderInformation(infos, config.rows, "\n", 1600);
      if (!text) {
        return undefined;
      }
      const markdown = new MarkdownString();
      markdown.appendMarkdown("**Uttori analysis**\n\n");
      markdown.appendText(text);
      return new Hover(markdown, document.lineAt(position.line).range);
    } catch {
      return undefined;
    }
  }

  /** Preset selection intentionally resets field overrides; other display preferences remain. */
  async choosePreset(): Promise<void> {
    const selected = await window.showQuickPick(
      Object.keys(INFORMATION_PRESETS).map((label) => ({
        label,
        description: "Use these inline and hover fields",
      })),
      { title: "Choose Editor Information Preset" },
    );
    if (!selected) {
      return;
    }
    const uri = window.activeTextEditor?.document.uri;
    const config = workspace.getConfiguration("asm", uri);
    const target = configurationTarget(uri);
    await config.update("editorInfo.preset", selected.label, target);
    if (!isInformationPreset(selected.label)) {
      return;
    }
    const preset = INFORMATION_PRESETS[selected.label];
    // Explicit lists override inherited custom templates as well as local ones.
    await config.update("editorInfo.inline.parts", [...preset.parts], target);
    await config.update("editorInfo.hover.rows", [...preset.rows], target);
    this.refresh();
  }

  /** Quick Pick covers common fields; settings templates remain available for custom labels/order. */
  async configureInline(): Promise<void> {
    const uri = window.activeTextEditor?.document.uri;
    if (!uri) {
      return;
    }
    const config = this.#configuration(uri);
    const fields = new Set(
      config.parts.flatMap((template) =>
        template.flatMap((part) => ("field" in part ? [part.field] : [])),
      ),
    );
    const selected = await window.showQuickPick(
      Object.entries(INFORMATION_FIELDS).map(([field, description]) => ({
        label: field,
        description,
        picked: fields.has(field),
      })),
      { title: "Configure Inline Fields", canPickMany: true },
    );
    if (!selected) {
      return;
    }
    await workspace.getConfiguration("asm", uri).update(
      "editorInfo.inline.parts",
      selected.map(({ label }) => "${" + label + "}"),
      configurationTarget(uri),
    );
    this.refresh();
  }

  /** Explicit inspection loads rich evidence only for detail sections, then presents bounded pages. */
  async inspectLine(): Promise<void> {
    const editor = window.activeTextEditor;
    if (!editor) {
      return;
    }
    if (editor.document.isDirty) {
      void window.showInformationMessage("Build saved source to inspect current line information.");
      return;
    }
    const line = editor.selection.active.line + 1;
    const choice = await window.showQuickPick(
      INFORMATION_SECTIONS.map((section) => ({ label: section, section })),
      { title: "Inspect Line Information" },
    );
    if (!choice) {
      return;
    }
    const section = choice.section;
    // Cancelling the picker does no I/O; summary inspection does not load evidence/state previews.
    const facts = await this.provider.lines(
      editor.document.uri.fsPath,
      [{ start: line, end: line }],
      { counts: true, bytes: section === "Summary", state: section !== "Summary" },
      this.#dirtyFiles(),
    );
    const infos = facts.get(line) ?? [];
    if (!infos.length) {
      await this.showStatus();
      return;
    }
    const content = infos
      .map((info) => renderInformationSection(info, section))
      .join("\n")
      .split("\n");
    let start = 0;
    if (content.length > 120) {
      const pages = Array.from({ length: Math.ceil(content.length / 120) }, (_, index) => ({
        label: `Page ${index + 1}`,
        start: index * 120,
      }));
      const selected = await window.showQuickPick(pages, { title: `${section} — choose a page` });
      if (!selected) {
        return;
      }
      start = selected.start;
    }
    const limited = infos.some((info) => info.limited)
      ? "Some detail records are omitted from this preview; stored evidence and execution totals are unchanged.\n"
      : "";
    const document = await workspace.openTextDocument({
      language: "plaintext",
      content: `${editor.document.uri.fsPath}:${line} — ${section}\n${limited}\n${content.slice(start, start + 120).join("\n")}`,
    });
    await window.showTextDocument(document, { preview: true, viewColumn: editor.viewColumn });
  }

  /** Cancel timers, invalidate information caches, and dispose editor subscriptions. */
  dispose(): void {
    this.#disposed = true;
    clearTimeout(this.#invalidateTimer);
    for (const timer of this.#timers.values()) {
      clearTimeout(timer);
    }
    this.#timers.clear();
    this.provider.invalidate();
    this.provider.dispose?.();
    for (const disposable of this.#disposables) {
      disposable.dispose();
    }
    this.#decoration.dispose();
  }
}
