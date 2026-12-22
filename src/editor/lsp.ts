import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { CompletionContext, CompletionResult, Completion } from "@codemirror/autocomplete";
import type { EditorView, Tooltip } from "@codemirror/view";
import { StateEffect, StateField, RangeSet } from "@codemirror/state";
import { Decoration, EditorView as EV, showTooltip, gutter, GutterMarker } from "@codemirror/view";
import type { DecorationSet } from "@codemirror/view";
import { icon } from "./icons";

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

function langFromPath(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".c")) return "c";
  return "cpp";
}

export class LspClient {
  private uri: string | null = null;
  private version = 1;
  private started = false;
  private ready = false;
  private unlisteners: UnlistenFn[] = [];
  private view: EditorView | null = null;
  private changeTimer: number | null = null;
  private lastDiagnostics: LspDiagnostic[] = [];
  onStatus?: (msg: string) => void;
  onDiagnostics?: (summary: string, diagnostics: LspDiagnostic[]) => void;
  /** Navega a un archivo/línea (el host decide si abrir el archivo o cambiar de tab). */
  onNavigate?: (target: LspNavigationTarget) => void | Promise<void>;

  setView(view: EditorView) { this.view = view; }
  getUri(): string | null { return this.uri; }
  getDiagnostics(): LspDiagnostic[] { return this.lastDiagnostics; }
  isReady(): boolean { return this.started && this.ready; }

  private starting: Promise<void> | null = null;

  /** Las llamadas simultáneas comparten el mismo arranque. */
  async start(rootPath?: string): Promise<void> {
    if (this.started) return;
    this.starting ??= this.connect(rootPath).finally(() => { this.starting = null; });
    await this.starting;
  }

  private async connect(rootPath?: string): Promise<void> {
    try {
      const u1 = await listen<DiagnosticPayload>("lsp://diagnostics", (event) => {
        const payload = event.payload;
        if (!payload) return;
        if (this.uri && payload.uri && !this.sameUri(payload.uri, this.uri)) return;
        this.lastDiagnostics = payload.diagnostics || [];
        if (this.view) this.view.dispatch({ effects: setDiagnosticsEffect.of(this.lastDiagnostics) });
        this.onDiagnostics?.(renderDiagnosticsPanel(this.lastDiagnostics), this.lastDiagnostics);
      });
      const u2 = await listen<{ state: string; message: string }>("lsp://status", (event) => {
        const p = event.payload;
        if (p?.state === "ready") { this.ready = true; this.onStatus?.("clangd listo"); }
        else if (p?.state === "error" || p?.state === "stopped") { this.ready = false; this.onStatus?.(`clangd: ${p.message || p.state}`); }
      });
      const u3 = await listen<{ method: string; message: string }>("lsp://log", () => {});
      this.unlisteners.push(u1, u2, u3);
      const rootUri = rootPath ? pathToUri(rootPath) : undefined;
      await invoke("lsp_start", { rootUri });
      this.started = true;
      this.ready = true;
      this.onStatus?.("clangd conectado (LSP activo)");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.started = false; this.ready = false;
      this.onStatus?.(`LSP no disponible: ${msg}`);
    }
  }

  async openDocument(path: string, text: string): Promise<void> {
    if (!this.started) return;
    const nextUri = pathToUri(path);
    if (this.uri && this.sameUri(this.uri, nextUri)) { await this.pushChange(text, true); return; }
    // Se cambia antes de esperar: los diagnósticos del documento anterior ya no son para esta vista.
    const previous = this.uri;
    this.uri = nextUri;
    if (previous) { try { await invoke("lsp_close", { uri: previous }); } catch { /* ignore */ } }
    if (this.uri !== nextUri) return;
    this.version = 1;
    this.lastDiagnostics = [];
    if (this.view) this.view.dispatch({ effects: setDiagnosticsEffect.of([]) });
    this.onDiagnostics?.("Sin diagnósticos", []);
    try { await invoke("lsp_open", { uri: this.uri, languageId: langFromPath(path), version: this.version, text }); } catch { /* ignore */ }
  }

  async closeDocument(): Promise<void> {
    if (!this.started || !this.uri) return;
    try { await invoke("lsp_close", { uri: this.uri }); } catch { /* ignore */ }
    this.uri = null;
    this.lastDiagnostics = [];
    if (this.view) this.view.dispatch({ effects: setDiagnosticsEffect.of([]) });
    this.onDiagnostics?.("Sin diagnósticos", []);
  }

  scheduleChange(docText: string): void {
    if (!this.started || !this.uri) return;
    if (this.changeTimer) window.clearTimeout(this.changeTimer);
    this.changeTimer = window.setTimeout(() => { this.changeTimer = null; this.pushChange(docText).catch(() => {}); }, 250);
  }

  private async pushChange(docText: string, _force = false): Promise<void> {
    if (!this.started || !this.uri) return;
    this.version += 1;
    try { await invoke("lsp_change", { uri: this.uri, version: this.version, text: docText }); } catch { /* ignore */ }
  }

  async completion(context: CompletionContext): Promise<CompletionResult | null> {
    if (!this.started || !this.ready || !this.uri) return null;
    const word = context.matchBefore(/[A-Za-z_][A-Za-z0-9_]*(?:(?:\.|->|::)[A-Za-z_][A-Za-z0-9_]*)*|\.|->|::/);
    if (!word && !context.explicit) return null;
    if (word && word.from === word.to && !context.explicit) return null;

    if (this.changeTimer) { window.clearTimeout(this.changeTimer); this.changeTimer = null; await this.pushChange(context.state.doc.toString()); }

    const pos = context.pos;
    const line = context.state.doc.lineAt(pos);
    const lineNum = line.number - 1;
    const character = pos - line.from;
    try {
      const items = await invoke<Array<{ label: string; kind?: number; detail?: string; insert_text?: string; insert_text_format?: number }>>("lsp_completion", { uri: this.uri, line: lineNum, character });
      if (!items || items.length === 0) return null;
      const options: Completion[] = items.map((it) => {
        const isSnippet = it.insert_text_format === 2;
        const insert = isSnippet ? it.label : (it.insert_text || it.label);
        return { label: it.label, detail: it.detail, type: mapCompletionKind(it.kind), apply: insert, boost: 50 };
      });
      // find the plain identifier prefix to replace
      const prefix = context.matchBefore(/[A-Za-z_][A-Za-z0-9_]*/);
      const from = prefix ? prefix.from : pos;
      return { from, options, validFor: /[A-Za-z_][A-Za-z0-9_]*/ };
    } catch { return null; }
  }

  async hoverTooltip(view: EditorView, pos: number): Promise<Tooltip | null> {
    // clangd solo tiene abierto el documento del editor activo.
    if (view !== this.view || !this.started || !this.ready || !this.uri) return null;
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
    if (!this.started || !this.ready || !this.uri) return false;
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
    if (!this.started || !this.ready || !this.uri) return [];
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
    if (!this.started || !this.ready || !this.uri) return [];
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
    if (!this.started || !this.ready || !this.uri) return [];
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
    if (!this.started || !this.ready || !this.uri) return null;
    const { line, character } = this.currentPos(pos);
    try {
      return await invoke<LspPrepareRename | null>("lsp_prepare_rename", { uri: this.uri, line, character });
    } catch {
      return null;
    }
  }

  /** Devuelve todos los edits del WorkspaceEdit resultante del rename. */
  async renameSymbol(newName: string, pos?: { line: number; character: number }): Promise<LspRenameEdit[]> {
    if (!this.started || !this.ready || !this.uri) return [];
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
    if (!this.started || !this.ready || !this.uri) return null;
    try {
      return await invoke<LspSignatureHelp | null>("lsp_signature_help", { uri: this.uri, ...pos });
    } catch {
      return null;
    }
  }

  /** Ediciones para formatear el documento activo; lanza si clangd falla. */
  async format(tabSize: number, insertSpaces: boolean): Promise<LspRenameEdit[]> {
    if (!this.started || !this.ready || !this.uri) return [];
    return await invoke<LspRenameEdit[]>("lsp_format", { uri: this.uri, tabSize, insertSpaces });
  }

  /** Code actions / quick fixes disponibles en la posición (diagnósticos opcionales). */
  async codeActions(
    pos?: { line: number; character: number },
    diagnostics?: LspDiagnostic[],
  ): Promise<LspCodeAction[]> {
    if (!this.started || !this.ready || !this.uri) return [];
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
    if (!this.started || !this.ready) return false;
    try {
      return await invoke<boolean>("lsp_execute_command", { command, arguments: args ?? [] });
    } catch {
      return false;
    }
  }

  /** Inlay hints de clangd para el documento activo. */
  async inlayHints(): Promise<LspInlayHint[]> {
    if (!this.started || !this.ready || !this.uri) return [];
    try {
      return (await invoke<LspInlayHint[]>("lsp_inlay_hints", { uri: this.uri })) ?? [];
    } catch {
      return [];
    }
  }

  /** Búsqueda de símbolos en todo el workspace. */
  async workspaceSymbols(query: string): Promise<LspWorkspaceSymbol[]> {
    if (!this.started || !this.ready) return [];
    try {
      return (await invoke<LspWorkspaceSymbol[]>("lsp_workspace_symbols", { query })) ?? [];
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
  dispose(): void { for (const u of this.unlisteners) u(); this.unlisteners = []; }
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
