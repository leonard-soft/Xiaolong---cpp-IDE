import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { CompletionContext, CompletionResult, Completion } from "@codemirror/autocomplete";
import type { EditorView, Tooltip } from "@codemirror/view";
import { StateEffect, StateField, RangeSet } from "@codemirror/state";
import { Decoration, EditorView as EV, showTooltip, gutter, GutterMarker } from "@codemirror/view";
import type { DecorationSet } from "@codemirror/view";
import { icon } from "./icons";
import { extname } from "./workspace";

export type LspDiagnostic = {
  range: { start: { line: number; character: number }; end: { line: number; character: number } };
  severity?: number;
  message: string;
  source?: string;
};

type DiagnosticPayload = { uri: string; diagnostics: LspDiagnostic[] };

export type LspPositionLike = { line: number; character: number };
export type LspRangeLike = { start: LspPositionLike; end: LspPositionLike };

export type LspLocation = { uri: string; range: LspRangeLike };

export type LspDocumentSymbol = {
  name: string;
  kind: number;
  detail?: string;
  range: LspRangeLike;
  selectionRange: LspRangeLike;
  children: LspDocumentSymbol[];
};

export type LspWorkspaceSymbol = {
  name: string;
  kind: number;
  containerName?: string;
  uri: string;
  range: LspRangeLike;
};

export type LspNavigationTarget = { uri: string; line: number; character: number };

export type LspPrepareRename = { range: LspRangeLike; placeholder: string };
export type LspRenameEdit = { uri: string; range: LspRangeLike; new_text: string };

export type LspCodeAction = {
  title: string;
  kind?: string;
  is_preferred: boolean;
  edits: LspRenameEdit[];
  command?: string;
  arguments?: unknown;
};

export type LspInlayHint = {
  line: number;
  character: number;
  label: string;
  kind?: number;
  padding_left: boolean;
  padding_right: boolean;
};

const setDiagnosticsEffect = StateEffect.define<LspDiagnostic[]>();

const diagMark = (sev: number | undefined) => {
  const cls = sev === 1 ? "cm-lsp-error" : sev === 2 ? "cm-lsp-warning" : "cm-lsp-info";
  return Decoration.mark({ class: cls });
};

function severityRank(sev?: number): number {
  if (sev === 1) return 3;
  if (sev === 2) return 2;
  if (sev === 3) return 1;
  return 0;
}

class DiagGutterMarker extends GutterMarker {
  constructor(readonly severity: number | undefined, readonly messages: string[]) { super(); }
  toDOM() {
    const el = document.createElement("span");
    const sev = this.severity;
    el.className = `cm-lsp-gutter ${sev === 1 ? "err" : sev === 2 ? "warn" : "info"}`;
    el.append(icon(sev === 1 ? "circle-x" : sev === 2 ? "triangle-alert" : "info"));
    el.title = this.messages.join("\n");
    return el;
  }
}

export const diagnosticsState = StateField.define<{ decorations: DecorationSet; diagnostics: LspDiagnostic[]; byLine: Map<number, LspDiagnostic[]> }>({
  create() {
    return { decorations: Decoration.none, diagnostics: [], byLine: new Map() };
  },
  update(value, tr) {
    let { decorations, diagnostics, byLine } = value;
    decorations = decorations.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(setDiagnosticsEffect)) {
        diagnostics = e.value;
        const decos: ReturnType<ReturnType<typeof Decoration.mark>["range"]>[] = [];
        byLine = new Map();
        const doc = tr.state.doc;
        for (const d of diagnostics) {
          const fromLine = Math.min(doc.lines, Math.max(1, d.range.start.line + 1));
          const toLine = Math.min(doc.lines, Math.max(1, d.range.end.line + 1));
          const fromLineObj = doc.line(fromLine);
          const toLineObj = doc.line(toLine);
          const from = Math.min(fromLineObj.to, fromLineObj.from + d.range.start.character);
          let to = Math.min(toLineObj.to, toLineObj.from + d.range.end.character);
          if (to <= from) to = Math.min(doc.length, from + 1);
          decos.push(diagMark(d.severity).range(from, to));
          const arr = byLine.get(fromLine) ?? [];
          arr.push(d);
          byLine.set(fromLine, arr);
        }
        decos.sort((a, b) => a.from - b.from || a.to - b.to);
        decorations = Decoration.set(decos, true);
      }
    }
    return { decorations, diagnostics, byLine };
  },
  provide: (f) => EV.decorations.from(f, (v) => v.decorations),
});

export const diagnosticsGutter = gutter({
  class: "cm-lsp-gutter-wrap",
  markers(view) {
    const state = view.state.field(diagnosticsState, false);
    if (!state || state.byLine.size === 0) return RangeSet.empty;
    const markers: { pos: number; marker: GutterMarker }[] = [];
    for (const [lineNum, diags] of state.byLine.entries()) {
      if (lineNum < 1 || lineNum > view.state.doc.lines) continue;
      let best: number | undefined = undefined;
      for (const d of diags) { if (severityRank(d.severity) > severityRank(best)) best = d.severity; }
      const line = view.state.doc.line(lineNum);
      markers.push({ pos: line.from, marker: new DiagGutterMarker(best, diags.map((d) => d.message)) });
    }
    markers.sort((a, b) => a.pos - b.pos);
    return RangeSet.of(markers.map((m) => m.marker.range(m.pos)));
  },
});

export function renderDiagnosticsPanel(diagnostics: LspDiagnostic[]): string {
  if (diagnostics.length === 0) return "Sin diagnósticos";
  const errs = diagnostics.filter((d) => d.severity === 1).length;
  const warns = diagnostics.filter((d) => d.severity === 2).length;
  const parts: string[] = [];
  if (errs) parts.push(`${errs} error${errs === 1 ? "" : "es"}`);
  if (warns) parts.push(`${warns} aviso${warns === 1 ? "" : "s"}`);
  if (parts.length === 0) parts.push(`${diagnostics.length} diag`);
  return parts.join(", ");
}

export type LspSignatureHelp = {
  signatures: Array<{ label: string; active: [number, number] | null }>;
  active: number;
};

function pathToUri(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  if (normalized.startsWith("file://")) return normalized;
  const encoded = normalized.split("/").map((seg) => encodeURIComponent(seg)).join("/");
  return encoded.startsWith("/") ? `file://${encoded}` : `file:///${encoded}`;
}

type LspLanguage = "cpp" | "python" | "javascript" | "html" | "css";

/** Lenguaje del servidor e identificador LSP de cada extensión. */
const LANGUAGES: Record<string, [LspLanguage, string]> = {
  ".c": ["cpp", "c"], ".h": ["cpp", "cpp"], ".cpp": ["cpp", "cpp"], ".cc": ["cpp", "cpp"], ".cxx": ["cpp", "cpp"],
  ".hpp": ["cpp", "cpp"], ".hh": ["cpp", "cpp"], ".hxx": ["cpp", "cpp"],
  ".py": ["python", "python"], ".pyi": ["python", "python"],
  ".js": ["javascript", "javascript"], ".mjs": ["javascript", "javascript"], ".cjs": ["javascript", "javascript"],
  ".jsx": ["javascript", "javascriptreact"], ".ts": ["javascript", "typescript"], ".tsx": ["javascript", "typescriptreact"],
  ".mts": ["javascript", "typescript"], ".cts": ["javascript", "typescript"],
  ".html": ["html", "html"], ".htm": ["html", "html"],
  // Las celdas de un cuaderno se envían como un solo archivo de Python.
  ".ipynb": ["python", "python"],
  ".css": ["css", "css"], ".scss": ["css", "scss"], ".less": ["css", "less"],
};

/** Nombre de cada lenguaje y servidor que descarga el IDE. */
const SERVERS: Record<LspLanguage, [string, string]> = {
  cpp: ["C++", "clangd"], python: ["Python", "Pyright"], javascript: ["JavaScript y TypeScript", "TypeScript"],
  html: ["HTML", "vscode-langservers"], css: ["CSS", "vscode-langservers"],
};

/** Límite de `lsp_completion`: si se alcanza, puede haber más sugerencias. */
const MAX_COMPLETIONS = 200;

export type LspStatus = {
  state: "none" | "starting" | "ready" | "missing" | "error";
  /** Texto corto para la barra de estado. */
  label: string;
  detail: string;
};

export class LspClient {
  private uri: string | null = null;
  private language: LspLanguage | null = null;
  private version = 1;
  private ready = false;
  private root: string | null = null;
  /** Cambia con cada documento: descarta los arranques que ya no interesan. */
  private request = 0;
  private listening: Promise<unknown> | null = null;
  /** Arranque en curso de cada servidor: abrir un documento antes de que termine lo confundiría. */
  private starting = new Map<LspLanguage, Promise<unknown>>();
  private view: EditorView | null = null;
  private changeTimer: number | null = null;
  private lastDiagnostics: LspDiagnostic[] = [];
  /** Cuaderno abierto en el servidor: solo da sugerencias, porque sus posiciones no son las del editor. */
  private notebookUri: string | null = null;
  private path: string | null = null;
  private installing = false;
  onStatus?: (status: LspStatus) => void;
  onDiagnostics?: (summary: string, diagnostics: LspDiagnostic[]) => void;
  /** Navega a un archivo/línea (el host decide si abrir el archivo o cambiar de tab). */
  onNavigate?: (target: LspNavigationTarget) => void | Promise<void>;

  setView(view: EditorView) { this.view = view; }
  getUri(): string | null { return this.uri; }
  isReady(): boolean { return this.ready; }

  /** Carpeta del proyecto; el próximo documento reinicia su servidor si cambió. */
  setRoot(root: string): void {
    if (this.root === root) return;
    this.root = root;
    this.ready = false;
  }

  private async listen(): Promise<void> {
    await listen<DiagnosticPayload>("lsp://diagnostics", ({ payload }) => {
      if (!this.uri || !this.sameUri(payload.uri, this.uri)) return;
      this.showDiagnostics(payload.diagnostics);
    });
    await listen<{ language: LspLanguage; message: string }>("lsp://status", ({ payload }) => {
      if (payload.language !== this.language) return;
      this.ready = false;
      this.onStatus?.({ state: "error", label: "Servidor detenido", detail: `El servidor de lenguaje se detuvo: ${payload.message}` });
    });
  }

  private showDiagnostics(diagnostics: LspDiagnostic[]): void {
    this.lastDiagnostics = diagnostics;
    this.view?.dispatch({ effects: setDiagnosticsEffect.of(diagnostics) });
    this.onDiagnostics?.(renderDiagnosticsPanel(diagnostics), diagnostics);
  }

  /** Muestra al servidor de su lenguaje el archivo de la vista activa; lo arranca si hace falta. */
  async openDocument(path: string): Promise<void> {
    const isNotebook = extname(path) === ".ipynb";
    const uri = pathToUri(isNotebook ? `${path}.py` : path);
    if (this.ready && this.uri && this.sameUri(this.uri, uri)) { await this.pushChange(this.view?.state.doc.toString() ?? ""); return; }
    const [language, languageId] = LANGUAGES[extname(path)] ?? [null, ""];
    const closed = this.closeDocument();
    if (!language) { this.onStatus?.({ state: "none", label: "", detail: "" }); return; }
    const request = this.request;
    this.language = language;
    this.path = path;
    this.onStatus?.({ state: "starting", label: "Preparando ayuda", detail: "Iniciando el servidor de lenguaje" });
    try {
      await Promise.all([closed, (this.listening ??= this.listen())]);
      if (request !== this.request) return;
      const start = Promise.resolve(this.starting.get(language)).catch(() => {})
        .then(() => (request === this.request ? invoke<string | null>("lsp_start", { uri, rootUri: this.root ?? undefined }) : null));
      this.starting.set(language, start);
      const server = await start;
      if (request !== this.request) return;
      if (!server) {
        this.onStatus?.({
          state: "missing",
          label: `Instalar ayuda de ${SERVERS[language][0]}`,
          detail: `Descarga ${SERVERS[language][1]} para completar código y ver errores al escribir. Solo hace falta una vez`,
        });
        return;
      }
      this.version = 1;
      if (isNotebook) this.notebookUri = uri; else this.uri = uri;
      await invoke("lsp_open", { uri, languageId, version: this.version, text: isNotebook ? "" : this.view?.state.doc.toString() ?? "" });
      if (request !== this.request) return;
      this.ready = !isNotebook;
      this.onStatus?.({ state: "ready", label: server, detail: `${server} conectado` });
    } catch (err) {
      if (request === this.request) this.onStatus?.({ state: "error", label: "Ayuda básica", detail: `El servidor de lenguaje falló: ${String(err)}` });
    }
  }

  /** Descarga el servidor que falta para el archivo abierto y lo arranca. */
  async install(): Promise<void> {
    const { path, language } = this;
    if (!path || !language || this.installing) return;
    this.installing = true;
    const [name, server] = SERVERS[language];
    const request = this.request;
    this.onStatus?.({ state: "starting", label: `Descargando ${server}`, detail: `Descargando ${server} para ${name}` });
    let failure = "";
    try {
      await invoke("lsp_install", { uri: pathToUri(path.replace(/\.ipynb$/i, ".py")) });
    } catch (err) {
      failure = String(err);
    }
    this.installing = false;
    // Mientras tanto se pudo abrir otro archivo, quizá del mismo lenguaje.
    const pending = this.path;
    if (failure && request === this.request) this.onStatus?.({ state: "missing", label: `Instalar ayuda de ${name}`, detail: failure });
    else if (pending && !this.ready && !this.notebookUri) await this.openDocument(pending);
  }

  async closeDocument(): Promise<void> {
    const uri = this.uri ?? this.notebookUri;
    this.request += 1;
    this.uri = this.notebookUri = this.path = null;
    this.language = null;
    this.ready = false;
    if (this.changeTimer) { window.clearTimeout(this.changeTimer); this.changeTimer = null; }
    this.showDiagnostics([]);
    if (uri) { try { await invoke("lsp_close", { uri }); } catch { /* el servidor ya terminó */ } }
  }

  scheduleChange(docText: string): void {
    if (!this.ready) return;
    if (this.changeTimer) window.clearTimeout(this.changeTimer);
    this.changeTimer = window.setTimeout(() => { this.changeTimer = null; this.pushChange(docText).catch(() => {}); }, 250);
  }

  private async pushChange(docText: string): Promise<void> {
    if (!this.ready || !this.uri) return;
    this.version += 1;
    try { await invoke("lsp_change", { uri: this.uri, version: this.version, text: docText }); } catch { /* ignore */ }
  }

  async completion(context: CompletionContext): Promise<CompletionResult | null> {
    // HTML y CSS ya traen sus sugerencias en el editor, y son inmediatas.
    if (!this.ready || !this.uri || this.language === "html" || this.language === "css") return null;
    const word = context.matchBefore(/[A-Za-z_][A-Za-z0-9_]*(?:(?:\.|->|::)[A-Za-z_][A-Za-z0-9_]*)*|\.|->|::/);
    if (!word && !context.explicit) return null;
    if (word && word.from === word.to && !context.explicit) return null;

    if (this.changeTimer) { window.clearTimeout(this.changeTimer); this.changeTimer = null; await this.pushChange(context.state.doc.toString()); }

    const pos = context.pos;
    const line = context.state.doc.lineAt(pos);
    const lineNum = line.number - 1;
    const character = pos - line.from;
    const prefix = context.matchBefore(/[A-Za-z_][A-Za-z0-9_]*/);
    try {
      const options = await this.requestCompletions(this.uri, lineNum, character, prefix?.text ?? "");
      if (options.length === 0) return null;
      return { from: prefix ? prefix.from : pos, options, ...(options.length < MAX_COMPLETIONS ? { validFor: /^\w*$/ } : {}) };
    } catch { return null; }
  }

  private async requestCompletions(uri: string, line: number, character: number, prefix: string): Promise<Completion[]> {
    const items = await invoke<Array<{ label: string; kind?: number; detail?: string; insert_text?: string; insert_text_format?: number }>>("lsp_completion", { uri, line, character, prefix });
    return (items ?? []).map((it) => {
      const isSnippet = it.insert_text_format === 2;
      const insert = isSnippet ? it.label : (it.insert_text || it.label);
      return { label: it.label, detail: it.detail, type: mapCompletionKind(it.kind), apply: insert, boost: 50 };
    });
  }

  /** Sugerencias en el cuaderno abierto. `before` es el código de todas las celdas hasta el cursor. */
  async notebookCompletion(before: string, after: string, prefix: string): Promise<Completion[]> {
    const uri = this.notebookUri;
    if (!uri) return [];
    const line = before.split("\n").length - 1;
    const character = before.length - (before.lastIndexOf("\n") + 1);
    this.version += 1;
    try {
      await invoke("lsp_change", { uri, version: this.version, text: before + after });
      return await this.requestCompletions(uri, line, character, prefix);
    } catch { return []; }
  }

  async hoverTooltip(view: EditorView, pos: number): Promise<Tooltip | null> {
    // El servidor solo tiene abierto el documento del editor activo.
    if (view !== this.view || !this.ready || !this.uri) return null;
    const line = view.state.doc.lineAt(pos);
    const lineNum = line.number - 1;
    const character = pos - line.from;
    try {
      const res = await invoke<{ contents: string; range?: any } | null>("lsp_hover", { uri: this.uri, line: lineNum, character });
      if (!res || !res.contents) return null;
      return { pos, above: true, strictSide: false, create() {
        const dom = document.createElement("div"); dom.className = "cm-lsp-hover";
        const pre = document.createElement("pre"); pre.textContent = res.contents; dom.appendChild(pre); return { dom };
      } };
    } catch { return null; }
  }

  private currentPos(pos?: { line: number; character: number }): { line: number; character: number } {
    if (pos) return pos;
    const head = this.view?.state.selection.main.head ?? 0;
    const line = this.view?.state.doc.lineAt(head);
    return { line: (line?.number ?? 1) - 1, character: head - (line?.from ?? 0) };
  }

  /** Ir a definición o declaración. Devuelve true si se navegó. */
  async goTo(kind: "definition" | "declaration", pos?: { line: number; character: number }): Promise<boolean> {
    if (!this.ready || !this.uri) return false;
    const { line, character } = this.currentPos(pos);
    const command = kind === "definition" ? "lsp_definition" : "lsp_declaration";
    try {
      const res = await invoke<LspLocation | null>(command, { uri: this.uri, line, character });
      return res ? await this.navigate(res) : false;
    } catch {
      return false;
    }
  }

  /** Todas las implementaciones del símbolo bajo el cursor. */
  async implementation(pos?: { line: number; character: number }): Promise<LspLocation[]> {
    if (!this.ready || !this.uri) return [];
    const { line, character } = this.currentPos(pos);
    try {
      const res = await invoke<LspLocation[]>("lsp_implementation", { uri: this.uri, line, character });
      return res ?? [];
    } catch {
      return [];
    }
  }

  /** Todas las referencias del símbolo bajo el cursor (incluye la declaración). */
  async references(pos?: { line: number; character: number }): Promise<LspLocation[]> {
    if (!this.ready || !this.uri) return [];
    const { line, character } = this.currentPos(pos);
    try {
      const res = await invoke<LspLocation[]>("lsp_references", { uri: this.uri, line, character });
      return res ?? [];
    } catch {
      return [];
    }
  }

  /** Símbolos (outline) del documento activo, en árbol. */
  async documentSymbols(): Promise<LspDocumentSymbol[]> {
    if (!this.ready || !this.uri) return [];
    try {
      return (await invoke<LspDocumentSymbol[]>("lsp_document_symbols", { uri: this.uri })) ?? [];
    } catch {
      return [];
    }
  }

  /** Envía de inmediato los cambios pendientes antes de una operación que depende del texto actual. */
  async flushChanges(): Promise<void> {
    if (this.changeTimer) {
      window.clearTimeout(this.changeTimer);
      this.changeTimer = null;
      await this.pushChange(this.view?.state.doc.toString() ?? "");
    }
  }

  /** Verifica si el símbolo bajo el cursor se puede renombrar y da el nombre inicial. */
  async prepareRename(pos?: { line: number; character: number }): Promise<LspPrepareRename | null> {
    if (!this.ready || !this.uri) return null;
    const { line, character } = this.currentPos(pos);
    try {
      return await invoke<LspPrepareRename | null>("lsp_prepare_rename", { uri: this.uri, line, character });
    } catch {
      return null;
    }
  }

  /** Devuelve todos los edits del WorkspaceEdit resultante del rename. */
  async renameSymbol(newName: string, pos?: { line: number; character: number }): Promise<LspRenameEdit[]> {
    if (!this.ready || !this.uri) return [];
    const { line, character } = this.currentPos(pos);
    try {
      return (await invoke<LspRenameEdit[]>("lsp_rename_symbol", {
        uri: this.uri,
        line,
        character,
        newName,
      })) ?? [];
    } catch {
      return [];
    }
  }

  async signatureHelp(pos: { line: number; character: number }): Promise<LspSignatureHelp | null> {
    if (!this.ready || !this.uri) return null;
    try {
      return await invoke<LspSignatureHelp | null>("lsp_signature_help", { uri: this.uri, ...pos });
    } catch {
      return null;
    }
  }

  /** Ediciones para formatear el documento activo; lanza si el servidor falla. */
  async format(tabSize: number, insertSpaces: boolean): Promise<LspRenameEdit[]> {
    if (!this.ready || !this.uri) return [];
    return await invoke<LspRenameEdit[]>("lsp_format", { uri: this.uri, tabSize, insertSpaces });
  }

  /** Code actions / quick fixes disponibles en la posición (diagnósticos opcionales). */
  async codeActions(
    pos?: { line: number; character: number },
    diagnostics?: LspDiagnostic[],
  ): Promise<LspCodeAction[]> {
    if (!this.ready || !this.uri) return [];
    const { line, character } = this.currentPos(pos);
    try {
      return (await invoke<LspCodeAction[]>("lsp_code_actions", {
        uri: this.uri,
        line,
        character,
        diagnostics: diagnostics ?? this.lastDiagnostics,
      })) ?? [];
    } catch {
      return [];
    }
  }

  /** Ejecuta un comando devuelto por una code action (p. ej. organize imports). */
  async executeCommand(command: string, args?: unknown): Promise<boolean> {
    if (!this.ready || !this.uri) return false;
    try {
      return await invoke<boolean>("lsp_execute_command", { uri: this.uri, command, arguments: args ?? [] });
    } catch {
      return false;
    }
  }

  /** Inlay hints para el documento activo. */
  async inlayHints(): Promise<LspInlayHint[]> {
    if (!this.ready || !this.uri) return [];
    try {
      return (await invoke<LspInlayHint[]>("lsp_inlay_hints", { uri: this.uri })) ?? [];
    } catch {
      return [];
    }
  }

  /** Búsqueda de símbolos en todo el workspace. */
  async workspaceSymbols(query: string): Promise<LspWorkspaceSymbol[]> {
    if (!this.ready || !this.uri) return [];
    try {
      return (await invoke<LspWorkspaceSymbol[]>("lsp_workspace_symbols", { uri: this.uri, query })) ?? [];
    } catch {
      return [];
    }
  }

  /** Navega a una ubicación LSP (puede estar en otro archivo). */
  async navigate(loc: LspLocation): Promise<boolean> {
    const target: LspNavigationTarget = {
      uri: loc.uri,
      line: loc.range.start.line,
      character: loc.range.start.character,
    };
    if (this.onNavigate) {
      await this.onNavigate(target);
      return true;
    }
    if (!this.uri || !this.sameUri(loc.uri, this.uri)) return false;
    return false;
  }

  private sameUri(a: string, b: string): boolean {
    const norm = (s: string) => { try { return decodeURI(s); } catch { return s; } };
    return norm(a).replace(/\\/g, "/") === norm(b).replace(/\\/g, "/");
  }
}

function mapCompletionKind(kind?: number): string {
  switch (kind) {
    case 2: case 3: case 4: return "function";
    case 5: case 6: case 10: return "property";
    case 7: case 8: return "class";
    case 9: return "interface";
    case 14: return "keyword";
    case 15: return "text";
    case 21: return "constant";
    case 22: return "type";
    default: return "variable";
  }
}

export function lspHoverExtension(client: LspClient) {
  let timer: number | null = null;
  let lastTooltip: Tooltip | null = null;
  const setTooltip = StateEffect.define<Tooltip | null>();
  const tooltipField = StateField.define<Tooltip | null>({
    create() { return null; },
    update(value, tr) { for (const e of tr.effects) if (e.is(setTooltip)) value = e.value; if (tr.docChanged) value = null; return value; },
    provide: (f) => showTooltip.from(f),
  });

  const plugin = EV.domEventHandlers({
    mousemove(event, view) {
      if (timer) window.clearTimeout(timer);
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
      if (pos == null) return;
      timer = window.setTimeout(async () => {
        // show diagnostic message if hovering a diagnostic; else LSP hover
        const diagTip = diagnosticTooltipAt(view, pos);
        if (diagTip) { lastTooltip = diagTip; view.dispatch({ effects: setTooltip.of(diagTip) }); return; }
        const tip = await client.hoverTooltip(view, pos);
        if (tip) { lastTooltip = tip; view.dispatch({ effects: setTooltip.of(tip) }); }
        else if (lastTooltip) { lastTooltip = null; view.dispatch({ effects: setTooltip.of(null) }); }
      }, 250);
    },
    mouseleave(_event, view) { if (timer) window.clearTimeout(timer); if (lastTooltip) { lastTooltip = null; view.dispatch({ effects: setTooltip.of(null) }); } },
  });

  return [tooltipField, plugin];
}

function diagnosticTooltipAt(view: EditorView, pos: number): Tooltip | null {
  const state = view.state.field(diagnosticsState, false);
  if (!state || state.diagnostics.length === 0) return null;
  const line = view.state.doc.lineAt(pos);
  const lineNum = line.number - 1;
  const char = pos - line.from;
  const hits = state.diagnostics.filter((d) => {
    const sl = d.range.start.line; const el = d.range.end.line;
    const sc = d.range.start.character; const ec = d.range.end.character;
    if (lineNum < sl || lineNum > el) return false;
    if (sl === el) return char >= sc && char <= Math.max(ec, sc + 1);
    if (lineNum === sl) return char >= sc;
    if (lineNum === el) return char <= ec;
    return true;
  });
  if (hits.length === 0) return null;
  return {
    pos, above: true, strictSide: false,
    create() {
      const dom = document.createElement("div"); dom.className = "cm-lsp-hover cm-lsp-diag-tooltip";
      for (const d of hits) {
        const row = document.createElement("div"); row.className = `cm-diag-row sev-${d.severity ?? 0}`;
        const badge = document.createElement("span"); badge.className = "cm-diag-badge";
        badge.textContent = d.severity === 1 ? "Error" : d.severity === 2 ? "Aviso" : "Info";
        const msg = document.createElement("span"); msg.textContent = d.message;
        row.append(badge, msg); dom.appendChild(row);
      }
      return { dom };
    }
  };
}

// keep old name exported? not needed
export const diagnosticsField = diagnosticsState;
