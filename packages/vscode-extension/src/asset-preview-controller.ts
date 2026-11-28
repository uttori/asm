import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import {
  Hover,
  MarkdownString,
  Uri,
  ViewColumn,
  window,
  workspace,
  type CancellationToken,
  type Disposable,
  type Position,
  type TextDocument,
  type Webview,
  type WebviewPanel,
} from "vscode";
import type { LanguageClient } from "vscode-languageclient/node";

/** Request parameters contain only source identity; the server resolves every asset path. */
interface AssetPreviewRequest {
  readonly uri: string;
  readonly version: number;
  readonly line: number;
}

/** Small media result from the bounded language-server worker. */
interface AssetPreviewResult {
  readonly kind: "image" | "audio" | "binary";
  readonly sourceBytes: number;
  readonly encodedBytes: number;
  readonly format: string;
  readonly output: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly thumbnailPngBase64?: string;
  readonly composedPngBase64?: string;
  readonly storagePngBase64?: string;
  readonly waveformPngBase64?: string;
  readonly sourceWavBase64?: string;
  readonly decodedWavBase64?: string;
}

/** Discriminated language-server response for one asset preview query. */
type AssetPreviewResponse =
  | { readonly ok: true; readonly preview: AssetPreviewResult }
  | { readonly ok: false; readonly message: string };

/** Hover Markdown inlines thumbnails only up to this decoded size. */
const HOVER_INLINE_BYTES = 256 * 1024;
/** Webview media files beyond this total are evicted oldest first, excluding the current panel. */
const MEDIA_CACHE_BYTES = 64 * 1024 * 1024;

/**
 * Decoded byte length of a base64 payload without decoding it.
 * @param base64 Padded base64 text.
 * @returns Decoded byte count.
 */
const base64Bytes = (base64: string): number =>
  Math.floor(((base64.length - (/=*$/.exec(base64)?.[0].length ?? 0)) * 3) / 4);

/**
 * Store a decoded payload under its content hash, publishing it atomically so a webview never
 * reads a partial file. Existing files are touched to mark them recently used.
 * @param directory Cache directory on the extension host filesystem.
 * @param base64 Encoded media payload.
 * @param extension File extension identifying the media type.
 * @returns Cached filename within the directory.
 */
async function cacheMedia(directory: string, base64: string, extension: string): Promise<string> {
  const bytes = Buffer.from(base64, "base64");
  const name = `${createHash("sha256").update(bytes).digest("hex")}.${extension}`;
  const file = path.join(directory, name);
  try {
    const now = new Date();
    await fs.utimes(file, now, now);
    return name;
  } catch {
    // Missing entries are written below.
  }
  await fs.mkdir(directory, { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, bytes);
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
  return name;
}

/**
 * Delete least recently used media until the cache fits its budget.
 * @param directory Cache directory on the extension host filesystem.
 * @param retained Filenames referenced by the open panel.
 */
async function evictMedia(directory: string, retained: ReadonlySet<string>): Promise<void> {
  const entries = await Promise.all(
    (await fs.readdir(directory))
      .filter((name) => !name.endsWith(".tmp"))
      .map(async (name) => {
        const stats = await fs.stat(path.join(directory, name)).catch(() => undefined);
        return stats?.isFile() ? { name, size: stats.size, mtimeMs: stats.mtimeMs } : undefined;
      }),
  );
  const files = entries
    .filter((entry) => entry !== undefined)
    .toSorted((left, right) => left.mtimeMs - right.mtimeMs);
  let total = files.reduce((sum, entry) => sum + entry.size, 0);
  for (const entry of files) {
    if (total <= MEDIA_CACHE_BYTES) {
      break;
    }
    if (retained.has(entry.name)) {
      continue;
    }
    await fs.rm(path.join(directory, entry.name), { force: true });
    total -= entry.size;
  }
}

/**
 * Escape metadata before inserting it into a script-free webview.
 * @param value Untrusted display text.
 * @returns HTML-safe text.
 */
function escapeHtml(value: string): string {
  return value.replace(/["&'<>]/g, (character) => {
    const replacements: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };
    return replacements[character];
  });
}

/** Narrow preview payloads to plain objects before field validation. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Accept only plain catalogue use labels before rendering plugin metadata as HTML.
 * @param value Untrusted preview metadata entry.
 * @returns Whether the entry has displayable atlas and segment labels.
 */
function isPaletteUser(
  value: unknown,
): value is { atlas: string; segments: string[]; role?: string } {
  if (!isRecord(value) || typeof value.atlas !== "string" || !Array.isArray(value.segments)) {
    return false;
  }
  return value.segments.every((segment: unknown) => typeof segment === "string");
}

/** Command URIs carry only the current document identity; reject anything else before opening media. */
function isAssetPreviewRequest(value: unknown): value is AssetPreviewRequest {
  return (
    isRecord(value) &&
    typeof value.uri === "string" &&
    value.uri.startsWith("file:") &&
    typeof value.version === "number" &&
    typeof value.line === "number" &&
    Number.isSafeInteger(value.line) &&
    value.line >= 0
  );
}

/**
 * Keep command arguments local to the current source revision, with no asset URI in Markdown.
 * @param request Current source identity.
 * @returns Restricted VS Code command URI.
 */
function openLink(request: AssetPreviewRequest): string {
  return `command:asm.assetPreview.open?${encodeURIComponent(JSON.stringify([request]))}`;
}

/**
 * Show only validated numeric encoder facts in Markdown; metadata can come from a plugin.
 * @param metadata Encoder output metadata.
 * @returns Compact audio details or an empty string.
 */
function audioDetails(metadata: Readonly<Record<string, unknown>> | undefined): string {
  if (!metadata) {
    return "";
  }
  const details: string[] = [];
  const sampleRate = metadata.sampleRate;
  if (typeof sampleRate === "number" && Number.isSafeInteger(sampleRate) && sampleRate > 0) {
    details.push(`${sampleRate.toLocaleString()} Hz`);
  }
  const sourceSamples = metadata.sourceSamples;
  if (
    typeof sourceSamples === "number" &&
    Number.isSafeInteger(sourceSamples) &&
    sourceSamples >= 0
  ) {
    details.push(`${sourceSamples.toLocaleString()} samples`);
  }
  const peakError = metadata.peakError;
  if (typeof peakError === "number" && Number.isFinite(peakError) && peakError >= 0) {
    details.push(`peak error ${peakError.toFixed(0)}`);
  }
  const rmsError = metadata.rmsError;
  if (typeof rmsError === "number" && Number.isFinite(rmsError) && rmsError >= 0) {
    details.push(`RMS error ${rmsError.toFixed(1)}`);
  }
  return details.join(" · ");
}

/** Preview hovers and explicit media playback share a single request and version check. */
export class AssetPreviewController implements Disposable {
  #panel: WebviewPanel | undefined;

  /** Extension-host directory holding content-addressed webview media. */
  readonly #mediaDirectory: string | undefined;

  /**
   * Serve previews through the owning client, caching webview media under global storage.
   * @param client Language client owning a source document.
   * @param [storage] Extension global storage; webview media falls back to inline data URIs
   * without a local storage directory or when it cannot be written.
   */
  constructor(
    readonly client: (uri: TextDocument["uri"]) => LanguageClient | undefined,
    storage?: Uri,
  ) {
    this.#mediaDirectory =
      storage?.scheme === "file" ? path.join(storage.fsPath, "asset-preview") : undefined;
  }

  /**
   * Return media only while the same text revision remains open.
   * @param document Open assembly source.
   * @param line Zero-based statement line.
   * @param [token] Hover cancellation.
   * @returns Current preview response.
   */
  async request(
    document: TextDocument,
    line: number,
    token?: CancellationToken,
  ): Promise<AssetPreviewResponse | undefined> {
    const active = this.client(document.uri);
    if (
      !active ||
      document.uri.scheme !== "file" ||
      !workspace.isTrusted ||
      !["uttori-snes", "uttori-65xx"].includes(document.languageId)
    ) {
      return undefined;
    }
    const version = document.version;
    const request: AssetPreviewRequest = { uri: document.uri.toString(), version, line };
    try {
      const response = await active.sendRequest<AssetPreviewResponse>(
        "asm/assetPreview",
        request,
        token,
      );
      if (token?.isCancellationRequested || document.version !== version) {
        return undefined;
      }
      return response;
    } catch {
      return undefined;
    }
  }

  /**
   * Append a compact image or waveform preview to an asset-call hover.
   * @param document Open assembly source.
   * @param position Hover cursor.
   * @param token Hover cancellation.
   * @returns Current preview hover.
   */
  async provideHover(
    document: TextDocument,
    position: Position,
    token: CancellationToken,
  ): Promise<Hover | undefined> {
    const line = document.lineAt(position.line).text;
    const start = /\bincludeasset\s*\(/i.exec(line)?.index;
    if (start === undefined || position.character < start) {
      return undefined;
    }
    const response = await this.request(document, position.line, token);
    if (!response) {
      return undefined;
    }
    const markdown = new MarkdownString();
    markdown.isTrusted = { enabledCommands: ["asm.assetPreview.open"] };
    if (!response.ok) {
      markdown.appendText(response.message);
      return new Hover(markdown);
    }
    const preview = response.preview;
    markdown.appendMarkdown(
      `**${preview.format}** · ${preview.sourceBytes.toLocaleString()} source bytes · ` +
        `${preview.encodedBytes.toLocaleString()} ${preview.output} bytes\n\n`,
    );
    if (preview.kind === "audio") {
      const details = audioDetails(preview.metadata);
      if (details) {
        markdown.appendMarkdown(`${details}\n\n`);
      }
    }
    if (typeof preview.metadata?.plotCaption === "string") {
      markdown.appendText(preview.metadata.plotCaption);
      markdown.appendMarkdown("\n\n");
    }
    const thumbnail = preview.thumbnailPngBase64 ?? preview.waveformPngBase64;
    if (thumbnail && base64Bytes(thumbnail) <= HOVER_INLINE_BYTES) {
      markdown.appendMarkdown(`![Asset preview](data:image/png;base64,${thumbnail})\n\n`);
    } else if (thumbnail) {
      markdown.appendMarkdown("_Preview image is too large for a hover._\n\n");
    }
    if (preview.kind === "image" || preview.kind === "audio") {
      const label =
        preview.kind === "image" ? "Open full asset preview" : "Play source PCM and decoded BRR";
      markdown.appendMarkdown(
        `[${label}](${openLink({
          uri: document.uri.toString(),
          version: document.version,
          line: position.line,
        })})`,
      );
    }
    return new Hover(markdown);
  }

  /**
   * Open media only from a fresh trusted command, never from arbitrary command URI payloads.
   * @param argument Parsed command URI argument.
   * @returns Completes after panel content is ready.
   */
  async open(argument: unknown): Promise<void> {
    if (!isAssetPreviewRequest(argument)) {
      return;
    }
    const request = argument;
    const document = workspace.textDocuments.find((item) => item.uri.toString() === request.uri);
    if (
      !document ||
      !["uttori-snes", "uttori-65xx"].includes(document.languageId) ||
      document.version !== request.version ||
      request.line >= document.lineCount
    ) {
      return;
    }
    const response = await this.request(document, request.line);
    if (!response?.ok || document.version !== request.version) {
      return;
    }
    const media = response.preview;
    if (media.kind !== "image" && media.kind !== "audio") {
      return;
    }
    this.#panel?.dispose();
    const panel = window.createWebviewPanel(
      "asm.assetPreview",
      "Asset Preview",
      {
        viewColumn: window.activeTextEditor?.viewColumn ?? ViewColumn.Active,
        preserveFocus: false,
      },
      {
        enableScripts: false,
        retainContextWhenHidden: false,
        ...(this.#mediaDirectory ? { localResourceRoots: [Uri.file(this.#mediaDirectory)] } : {}),
      },
    );
    this.#panel = panel;
    panel.onDidDispose(() => {
      if (this.#panel === panel) {
        this.#panel = undefined;
      }
    });
    let wasVisible = panel.visible;
    panel.onDidChangeViewState((event) => {
      if (event.webviewPanel.visible) {
        wasVisible = true;
      } else if (wasVisible) {
        // Only a panel that was actually shown can be hidden. Its disposal stops audio;
        // an initial visibility event during creation must not close the new player.
        event.webviewPanel.dispose();
      }
    });
    const retained = new Set<string>();
    const source = (base64: string, mediaType: "image/png" | "audio/wav"): Promise<string> =>
      this.#mediaSource(panel.webview, base64, mediaType, retained);
    const description = `${escapeHtml(media.format)} · ${media.encodedBytes} ${escapeHtml(media.output)} bytes`;
    let body = `<h1>${description}</h1>`;
    if (media.kind === "image") {
      if (
        typeof media.metadata?.paletteId === "string" &&
        Array.isArray(media.metadata.paletteUsers)
      ) {
        const users = media.metadata.paletteUsers
          .filter(isPaletteUser)
          .map(
            (user) =>
              `<li>${escapeHtml(user.atlas)}: ${escapeHtml(user.segments.join(", "))}${user.role === "runtime-variant" ? " (runtime variant)" : ""}</li>`,
          )
          .join("");
        body += `<h2>ROM palette $${escapeHtml(media.metadata.paletteId)}</h2><ul>${users}</ul>`;
      }
      if (media.composedPngBase64) {
        // A ROM palette may be a 4-column sprite row or a wider background group.
        // Keep the native grid aspect ratio while enlarging each source pixel equally.
        let paletteStyle = "";
        if (media.format === "som.palette.bgr555") {
          const width = media.metadata?.previewWidth;
          if (
            typeof width === "number" &&
            Number.isSafeInteger(width) &&
            width > 0 &&
            width <= 256
          ) {
            paletteStyle = ` style="image-rendering:pixelated;width:${width * 8}px;height:auto"`;
          }
        }
        const caption = media.metadata?.plotCaption;
        const heading = typeof caption === "string" ? escapeHtml(caption) : "Composed image";
        const alt = typeof caption === "string" ? heading : "Composed asset";
        body += `<h2>${heading}</h2><img alt="${alt}"${paletteStyle} src="${await source(media.composedPngBase64, "image/png")}">`;
      }
      if (media.storagePngBase64) {
        body += `<h2>Native storage order</h2><img alt="Native storage order" src="${await source(media.storagePngBase64, "image/png")}">`;
      }
    } else {
      if (media.format === "som.brr.segment") {
        body +=
          "<p>This ROM bank contains a slice of the BRR stream. Playback uses the complete source because the split may fall inside a BRR block.</p>";
      }
      if (media.waveformPngBase64) {
        body += `<img alt="Source waveform" src="${await source(media.waveformPngBase64, "image/png")}">`;
      }
      if (media.sourceWavBase64) {
        body += `<h2>Source PCM</h2><audio aria-label="Source PCM" controls preload="none" src="${await source(media.sourceWavBase64, "audio/wav")}"></audio>`;
      }
      if (media.decodedWavBase64) {
        body += `<h2>Decoded BRR</h2><audio aria-label="Decoded BRR" controls preload="none" src="${await source(media.decodedWavBase64, "audio/wav")}"></audio>`;
      }
    }
    if (this.#panel !== panel) {
      return;
    }
    if (this.#mediaDirectory && retained.size > 0) {
      void evictMedia(this.#mediaDirectory, retained).catch(() => undefined);
    }
    const mediaSources = retained.size > 0 ? `${panel.webview.cspSource} data:` : "data:";
    // Preserve native pixels and allow scrolling; fitting the viewport hides full-size image detail.
    panel.webview.html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Asset Preview</title><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${mediaSources}; media-src ${mediaSources}; style-src 'unsafe-inline'"><style>body{font:13px sans-serif;padding:16px}img{max-width:none;image-rendering:pixelated}audio{display:block;width:100%}</style></head><body><main>${body}</main></body></html>`;
  }

  /**
   * Reference media through the cache directory, falling back to an inline data URI.
   * @param webview Panel webview resolving local resources.
   * @param base64 Encoded media payload.
   * @param mediaType Payload media type.
   * @param retained Collects cached filenames the panel references.
   * @returns HTML-safe source attribute value.
   */
  async #mediaSource(
    webview: Webview,
    base64: string,
    mediaType: "image/png" | "audio/wav",
    retained: Set<string>,
  ): Promise<string> {
    if (this.#mediaDirectory) {
      try {
        const name = await cacheMedia(
          this.#mediaDirectory,
          base64,
          mediaType === "image/png" ? "png" : "wav",
        );
        retained.add(name);
        return escapeHtml(
          webview.asWebviewUri(Uri.file(path.join(this.#mediaDirectory, name))).toString(),
        );
      } catch {
        // An unwritable cache keeps the self-contained preview.
      }
    }
    return `data:${mediaType};base64,${base64}`;
  }

  /** Dispose the panel to stop any active audio element. */
  dispose(): void {
    this.#panel?.dispose();
    this.#panel = undefined;
  }
}
