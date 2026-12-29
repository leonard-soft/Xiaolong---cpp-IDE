import { Channel, invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import type { Completion, CompletionContext, CompletionResult, CompletionSource } from "@codemirror/autocomplete";
import { markdown } from "@codemirror/lang-markdown";
import { Compartment, EditorState, Prec, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { icon, type IconName } from "./icons";
import { basicCompletion, languageExtension } from "./languages";
import { renderMarkdown } from "./markdown";

type Json = Record<string, unknown>;
type Output = Json & { output_type: string };
type CellKind = "code" | "markdown" | "raw";

type Cell = {
  kind: CellKind;
  /** Celda tal como estaba en el archivo, para conservar los campos que el editor no usa. */
  raw: Json;
  source: string;
  outputs: Output[];
  count: number | null;
  /** JSON ya generado; se descarta al cambiar la celda. */
  json: string | null;
  el: HTMLElement;
  prompt: HTMLElement;
  editor: HTMLElement;
  rendered: HTMLElement;
  results: HTMLElement;
  view: EditorView | null;
};

type KernelMessage =
  | { type: "ready"; version: string }
  | { type: "output"; output: Output }
  | { type: "input"; prompt: string }
  | { type: "matches"; matches: string[] }
  | { type: "clear"; wait: boolean }
  | { type: "done"; ok: boolean; count: number }
  | { type: "exit" };

export type NotebookHost = {
  path: () => string;
  root: () => string | null;
  /** Ajustes del editor para una celda, con su fuente de autocompletado. */
  extensions: (completion: CompletionSource) => Extension;
  /** Sugerencias del servidor de Python para el código que rodea al cursor. */
  complete: (before: string, after: string, prefix: string) => Promise<Completion[]>;
  onChange: (content: string) => void;
  setStatus: (message: string) => void;
};

const text = (value: unknown): string => (Array.isArray(value) ? value.join("") : typeof value === "string" ? value : "");
const toLines = (value: string): string[] => value.match(/[^\n]*\n|[^\n]+$/g) ?? [];
const isTextMime = (mime: string): boolean => mime.startsWith("text/") || mime === "image/svg+xml";
/** Colores de terminal, que aquí no se muestran. */
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;

/** Texto como lo dejaría una terminal: `\r` vuelve a escribir la línea (barras de progreso). */
function terminalText(value: string): string {
  return value.replace(ANSI, "").replace(/\r\n/g, "\n").replace(/^.*\r(?=.)/gm, "").replace(/\r/g, "");
}

/** Sitios desde los que las bibliotecas de gráficos cargan sus scripts. */
const SCRIPT_HOSTS = ["cdn.plot.ly", "cdn.bokeh.org", "cdn.jsdelivr.net", "cdnjs.cloudflare.com", "unpkg.com", "d3js.org"].map((host) => `https://${host}`).join(" ");
const MAX_FRAME_HEIGHT = 720;
/** Va dentro del resultado: avisa de su altura y de los enlaces pulsados. */
const FRAME_SCRIPT = `
const tell = (message) => parent.postMessage(message, "*");
const measure = () => tell({ height: Math.ceil(document.documentElement.getBoundingClientRect().height) });
new ResizeObserver(measure).observe(document.documentElement);
addEventListener("load", measure);
addEventListener("click", (event) => {
  const link = event.target.closest?.("a[href]");
  if (!link || !/^https?:/i.test(link.getAttribute("href"))) return;
  event.preventDefault();
  tell({ open: link.href });
});`;

/** Las órdenes de cuaderno (`%pip`, `!ls`) no son Python: se comentan sin mover las posiciones. */
const withoutMagics = (source: string): string => source.replace(/^([ \t]*)[%!]/gm, "$1#");

function parseNotebook(content: string): { cells: Json[]; rest: Json } {
  if (!content.trim()) {
    return { cells: [], rest: { metadata: { language_info: { name: "python" } }, nbformat: 4, nbformat_minor: 5 } };
  }
  let data: Json;
  try {
    data = JSON.parse(content) as Json;
  } catch {
    throw new Error("el archivo no es un JSON válido");
  }
  const { cells, ...rest } = data ?? {};
  if (rest.nbformat !== 4 || !Array.isArray(cells)) throw new Error("el formato del cuaderno es antiguo o desconocido");
  return { cells: cells as Json[], rest };
}

function storeOutput(output: Output): Output {
  if (output.output_type === "stream") return { ...output, text: toLines(text(output.text)) };
  if (!output.data) return output;
  const data = Object.entries(output.data as Json).map(([mime, value]) => [mime, isTextMime(mime) ? toLines(text(value)) : value]);
  return { ...output, data: Object.fromEntries(data) as Json };
}

function button(name: IconName, title: string, onClick: () => void, label = ""): HTMLButtonElement {
  const el = document.createElement("button");
  el.type = "button";
  el.className = label ? "btn btn-small" : "icon-btn";
  el.title = title;
  if (!label) el.setAttribute("aria-label", title);
  el.append(icon(name), label);
  el.addEventListener("click", onClick);
  return el;
}

function div(className: string): HTMLElement {
  const el = document.createElement("div");
  el.className = className;
  return el;
}

/** Un cuaderno de Jupyter abierto, con su propio proceso de Python. */
export class NotebookView {
  readonly el = div("notebook");
  private cellsEl = div("notebook-cells");
  private statusEl = document.createElement("span");
  private interruptBtn = button("square", "Interrumpir la celda en curso", () => void this.interrupt(), "Interrumpir");
  private restoreBtn = button("undo-2", "Recuperar la última celda eliminada", () => this.restoreCell(), "Recuperar celda");
  private cells: Cell[] = [];
  private rest: Json = {};
  private selected: Cell | null = null;
  private deleted: Array<{ cell: Cell; index: number }> = [];
  private settings = new Compartment();
  private changeTimer: number | null = null;
  /** Los editores se crean al acercarse a la vista: un cuaderno puede tener cientos de celdas. */
  private nearby = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const cell = entry.isIntersecting && this.cells.find((c) => c.el === entry.target);
      if (!cell) continue;
      this.nearby.unobserve(cell.el);
      if (cell.kind !== "markdown") this.mountEditor(cell);
    }
  }, { root: this.el, rootMargin: "600px 0px" });

  private kernel: { id: number | null; started: Promise<number> } | null = null;
  private queue: Cell[] = [];
  private running: Cell | null = null;
  /** Última celda ejecutada: recibe lo que escriban los hilos que siguen vivos. */
  private lastRun: Cell | null = null;
  private pendingMatches: Array<(matches: string[]) => void> = [];
  private clearNext = false;
  private onFrameMessage = ({ source, data }: MessageEvent<{ height?: unknown; open?: unknown } | null>): void => {
    const frame = [...this.el.querySelectorAll("iframe")].find((el) => el.contentWindow === source);
    if (!frame || !data) return;
    if (typeof data.height === "number") frame.style.height = `${Math.min(MAX_FRAME_HEIGHT, data.height)}px`;
    if (typeof data.open === "string" && /^https?:/i.test(data.open)) void openUrl(data.open);
  };

  /** Lanza un error si el contenido no es un cuaderno que se pueda mostrar. */
  static async create(content: string, host: NotebookHost): Promise<NotebookView> {
    return new NotebookView(content, host, await languageExtension("celda.py"));
  }

  private constructor(content: string, private host: NotebookHost, private python: Extension) {
    this.el.tabIndex = -1;
    this.el.setAttribute("aria-label", "Cuaderno");
    const toolbar = div("notebook-toolbar");
    this.statusEl.className = "notebook-status";
    this.statusEl.setAttribute("role", "status");
    this.interruptBtn.dataset.icon = "square";
    this.restoreBtn.classList.add("hidden");
    toolbar.append(
      button("play", "Ejecutar todas las celdas (F5)", () => this.runAll(), "Ejecutar todo"),
      this.interruptBtn,
      button("rotate-cw", "Reiniciar Python y borrar sus variables", () => void this.restart(), "Reiniciar"),
      button("plus", "Añadir una celda de código debajo", () => this.addCell("code"), "Código"),
      button("plus", "Añadir una celda de texto debajo", () => this.addCell("markdown"), "Texto"),
      this.restoreBtn,
      this.statusEl,
    );
    this.el.append(toolbar, this.cellsEl);
    window.addEventListener("message", this.onFrameMessage);
    this.setContent(content);
    this.showStatus();
  }

  /** Reemplaza las celdas; Python sigue en marcha con sus variables. */
  setContent(content: string): void {
    const { cells, rest } = parseNotebook(content);
    this.rest = rest;
    this.queue = [];
    this.deleted = [];
    this.restoreBtn.classList.add("hidden");
    for (const cell of this.cells) cell.view?.destroy();
    this.cells = (cells.length > 0 ? cells : [this.emptyCell("code")]).map((raw) => this.createCell(raw));
    this.selected = null;
    this.cellsEl.replaceChildren(...this.cells.map((cell) => cell.el));
  }

  applySettings(): void {
    for (const cell of this.cells) {
      cell.view?.dispatch({ effects: this.settings.reconfigure(this.host.extensions(this.completionFor(cell))) });
      // Las tablas HTML llevan los colores del tema copiados.
      if (cell.outputs.some((output) => output.data && "text/html" in (output.data as Json))) this.renderOutputs(cell);
    }
  }

  focus(): void {
    this.el.focus({ preventScroll: true });
  }

  /** Entrega ya los cambios pendientes. */
  flush(): void {
    if (this.changeTimer === null) return;
    window.clearTimeout(this.changeTimer);
    this.changeTimer = null;
    this.host.onChange(this.serialize());
  }

  dispose(): void {
    if (this.changeTimer !== null) window.clearTimeout(this.changeTimer);
    this.nearby.disconnect();
    window.removeEventListener("message", this.onFrameMessage);
    this.stopKernel();
    for (const cell of this.cells) cell.view?.destroy();
    this.el.remove();
  }

  // -------------------------
  // Archivo
  // -------------------------

  private changed(cell?: Cell): void {
    if (cell) cell.json = null;
    this.changeTimer ??= window.setTimeout(() => this.flush(), 200);
  }

  /** Mismo formato que escribe Jupyter, para que Git solo muestre las celdas que cambian. */
  private serialize(): string {
    const cells = this.cells.map((cell) => {
      cell.json ??= JSON.stringify({
        ...cell.raw,
        ...(cell.kind === "code" ? { execution_count: cell.count, outputs: cell.outputs.map(storeOutput) } : {}),
        source: toLines(cell.source),
      }, null, 1).replace(/^/gm, "  ");
      return cell.json;
    });
    return `{\n "cells": [\n${cells.join(",\n")}\n ],\n${JSON.stringify(this.rest, null, 1).slice(2)}\n`;
  }

  // -------------------------
  // Celdas
  // -------------------------

  private emptyCell(kind: CellKind): Json {
    const id = Number(this.rest.nbformat_minor) >= 5 ? { id: crypto.randomUUID().slice(0, 8) } : {};
    return kind === "code"
      ? { cell_type: kind, execution_count: null, ...id, metadata: {}, outputs: [], source: [] }
      : { cell_type: kind, ...id, metadata: {}, source: [] };
  }

  private createCell(raw: Json): Cell {
    const kind: CellKind = raw.cell_type === "markdown" || raw.cell_type === "raw" ? raw.cell_type : "code";
    const cell: Cell = {
      kind, raw, source: text(raw.source),
      outputs: Array.isArray(raw.outputs) ? (raw.outputs as Output[]).map((output) => ({ ...output })) : [],
      count: typeof raw.execution_count === "number" ? raw.execution_count : null,
      json: null, view: null,
      el: div(`notebook-cell is-${kind}`), prompt: div("notebook-prompt"), editor: div("notebook-editor"),
      rendered: div("markdown notebook-markdown"), results: div("notebook-results"),
    };
    const actions = div("notebook-actions");
    if (kind === "code") actions.append(button("play", "Ejecutar celda (Ctrl+Enter)", () => this.runCell(cell)));
    if (kind === "markdown") actions.append(button("pencil", "Editar texto", () => this.edit(cell)));
    actions.append(
      button("arrow-up", "Subir celda", () => this.moveCell(cell, -1)),
      button("arrow-down", "Bajar celda", () => this.moveCell(cell, 1)),
      button(kind === "code" ? "type" : "braces", kind === "code" ? "Convertir en texto" : "Convertir en código", () => this.convertCell(cell)),
      button("x", "Eliminar celda", () => this.removeCell(cell)),
    );
    const body = div("notebook-body");
    body.append(cell.editor, cell.rendered, cell.results);
    cell.el.append(cell.prompt, body, actions);
    cell.el.addEventListener("focusin", () => this.select(cell));
    cell.el.addEventListener("pointerdown", () => this.select(cell));
    cell.rendered.addEventListener("dblclick", () => this.edit(cell));
    cell.rendered.tabIndex = 0;
    cell.rendered.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || e.target !== cell.rendered) return;
      e.preventDefault();
      if (e.shiftKey) this.goNext(cell); else this.edit(cell);
    });
    this.showSource(cell);
    this.showPrompt(cell);
    this.renderOutputs(cell);
    if (kind === "markdown") this.renderText(cell); else cell.rendered.classList.add("hidden");
    this.nearby.observe(cell.el);
    return cell;
  }

  private showSource(cell: Cell): void {
    const source = document.createElement("pre");
    source.className = "notebook-source";
    source.textContent = cell.source || " ";
    cell.editor.replaceChildren(source);
  }

  private mountEditor(cell: Cell): EditorView {
    if (cell.view) return cell.view;
    const run = (next: boolean) => () => {
      if (cell.kind === "code") this.runCell(cell);
      else if (cell.kind === "markdown") this.renderText(cell);
      if (next) this.goNext(cell);
      return true;
    };
    const leave = (step: 1 | -1) => (view: EditorView) => {
      const { main } = view.state.selection;
      const edge = step === 1 ? view.state.doc.length : 0;
      const target = this.cells[this.cells.indexOf(cell) + step];
      if (!main.empty || !target || view.state.doc.lineAt(main.head).number !== view.state.doc.lineAt(edge).number) return false;
      this.focusCell(target, step === 1 ? 0 : target.source.length);
      return true;
    };
    cell.view = new EditorView({
      state: EditorState.create({
        doc: cell.source,
        extensions: [
          Prec.highest(keymap.of([
            { key: "Shift-Enter", run: run(true) },
            { key: "Mod-Enter", run: run(false) },
          ])),
          this.settings.of(this.host.extensions(this.completionFor(cell))),
          keymap.of([{ key: "ArrowUp", run: leave(-1) }, { key: "ArrowDown", run: leave(1) }]),
          cell.kind === "code" ? this.python : cell.kind === "markdown" ? markdown() : [],
          EditorView.contentAttributes.of({ "aria-label": cell.kind === "code" ? "Celda de código" : "Celda de texto" }),
          EditorView.updateListener.of((update) => {
            if (!update.docChanged) return;
            cell.source = update.state.doc.toString();
            this.changed(cell);
          }),
        ],
      }),
    });
    cell.editor.replaceChildren(cell.view.dom);
    return cell.view;
  }

  private renderText(cell: Cell): void {
    cell.editor.classList.add("hidden");
    cell.rendered.classList.remove("hidden");
    if (cell.source.trim()) {
      cell.rendered.replaceChildren(renderMarkdown(cell.source, { attachment: (name) => {
        const files = (cell.raw.attachments as Json | undefined)?.[name] as Json | undefined;
        const found = files && Object.entries(files)[0];
        return found ? `data:${found[0]};base64,${text(found[1])}` : null;
      } }));
    } else {
      const hint = document.createElement("p");
      hint.className = "notebook-hint";
      hint.textContent = "Texto vacío. Pulsa Enter para escribir";
      cell.rendered.replaceChildren(hint);
    }
  }

  private edit(cell: Cell): void {
    cell.rendered.classList.add("hidden");
    cell.editor.classList.remove("hidden");
    this.mountEditor(cell).focus();
  }

  private focusCell(cell: Cell, anchor?: number): void {
    if (cell.kind === "markdown" && cell.editor.classList.contains("hidden")) cell.rendered.focus();
    else {
      const view = this.mountEditor(cell);
      if (anchor !== undefined) view.dispatch({ selection: { anchor } });
      view.focus();
    }
    cell.el.scrollIntoView({ block: "nearest" });
  }

  private select(cell: Cell): void {
    if (this.selected === cell) return;
    this.selected?.el.classList.remove("is-selected");
    this.selected = cell;
    cell.el.classList.add("is-selected");
  }

  private goNext(cell: Cell): void {
    const next = this.cells[this.cells.indexOf(cell) + 1];
    if (next) this.focusCell(next); else this.addCell("code");
  }

  private insertCell(cell: Cell, index: number): void {
    this.cells.splice(index, 0, cell);
    this.cellsEl.insertBefore(cell.el, this.cellsEl.children[index] ?? null);
    this.changed();
  }

  private addCell(kind: CellKind): void {
    const cell = this.createCell(this.emptyCell(kind));
    const after = this.selected ? this.cells.indexOf(this.selected) : -1;
    this.insertCell(cell, after === -1 ? this.cells.length : after + 1);
    if (kind === "markdown") this.edit(cell); else this.focusCell(cell);
  }

  private moveCell(cell: Cell, step: 1 | -1): void {
    const index = this.cells.indexOf(cell);
    if (!this.cells[index + step]) return;
    this.cells.splice(index, 1);
    cell.el.remove();
    this.insertCell(cell, index + step);
    this.focusCell(cell);
  }

  private convertCell(cell: Cell): void {
    const kind: CellKind = cell.kind === "code" ? "markdown" : "code";
    const { execution_count: _count, outputs: _outputs, attachments: _attachments, ...kept } = cell.raw;
    const index = this.detach(cell);
    const converted = this.createCell({ ...this.emptyCell(kind), ...kept, cell_type: kind, source: toLines(cell.source) });
    this.insertCell(converted, index);
    if (kind === "markdown") this.edit(converted); else this.focusCell(converted);
  }

  /** Quita la celda de la lista y devuelve dónde estaba. */
  private detach(cell: Cell): number {
    const index = this.cells.indexOf(cell);
    this.cells.splice(index, 1);
    this.queue = this.queue.filter((queued) => queued !== cell);
    if (this.selected === cell) this.selected = null;
    cell.el.remove();
    return index;
  }

  private removeCell(cell: Cell): void {
    const index = this.detach(cell);
    this.deleted.push({ cell, index });
    this.restoreBtn.classList.remove("hidden");
    if (this.cells.length === 0) this.insertCell(this.createCell(this.emptyCell("code")), 0);
    this.changed();
    this.focusCell(this.cells[Math.min(index, this.cells.length - 1)]!);
  }

  private restoreCell(): void {
    const last = this.deleted.pop();
    if (!last) return;
    this.insertCell(last.cell, Math.min(last.index, this.cells.length));
    this.showPrompt(last.cell);
    this.restoreBtn.classList.toggle("hidden", this.deleted.length === 0);
    this.focusCell(last.cell);
  }

  // -------------------------
  // Resultados
  // -------------------------

  private showPrompt(cell: Cell): void {
    if (cell.kind !== "code") return;
    const busy = cell === this.running || this.queue.includes(cell);
    cell.prompt.textContent = busy ? "[*]" : `[${cell.count ?? " "}]`;
    cell.el.classList.toggle("is-running", busy);
  }

  private renderOutputs(cell: Cell): void {
    cell.results.replaceChildren(...cell.outputs.map((output) => this.renderOutput(output)));
  }

  private renderOutput(output: Output): HTMLElement {
    if (output.output_type === "stream") {
      return this.renderPlain(terminalText(text(output.text)), output.name === "stderr" ? "is-stderr" : "");
    }
    if (output.output_type === "error") {
      const trace = ((output.traceback as string[] | undefined) ?? []).join("\n");
      return this.renderPlain((trace || `${text(output.ename)}: ${text(output.evalue)}`).replace(ANSI, ""), "is-error");
    }
    const data = (output.data ?? {}) as Json;
    const image = (["image/svg+xml", "image/png", "image/jpeg", "image/gif"] as const).find((mime) => mime in data);
    if ("text/html" in data) return this.renderHtml(text(data["text/html"]));
    if (image) {
      const img = document.createElement("img");
      img.alt = text(data["text/plain"]) || "Resultado de la celda";
      img.src = image === "image/svg+xml"
        ? `data:${image};charset=utf-8,${encodeURIComponent(text(data[image]))}`
        : `data:${image};base64,${text(data[image]).replace(/\s/g, "")}`;
      return img;
    }
    if ("text/markdown" in data) {
      const el = div("markdown notebook-markdown");
      el.append(renderMarkdown(text(data["text/markdown"])));
      return el;
    }
    return this.renderPlain(text(data["text/plain"]) || "Resultado sin vista previa");
  }

  private renderPlain(value: string, className = ""): HTMLElement {
    const pre = document.createElement("pre");
    pre.className = className;
    pre.textContent = value;
    return pre;
  }

  /** El HTML de un resultado va en un origen aparte: sus scripts no alcanzan la aplicación ni los archivos. */
  private renderHtml(html: string): HTMLElement {
    const styles = getComputedStyle(document.body);
    const color = (name: string) => styles.getPropertyValue(name).trim();
    const frame = document.createElement("iframe");
    frame.title = "Resultado de la celda";
    frame.setAttribute("sandbox", "allow-scripts");
    frame.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob:; font-src data:; worker-src blob:; style-src 'unsafe-inline' ${SCRIPT_HOSTS}; script-src 'unsafe-inline' 'unsafe-eval' ${SCRIPT_HOSTS}">
<script>${FRAME_SCRIPT}</script>
<style>html,body{height:auto!important}:root{color-scheme:${styles.colorScheme}}body{margin:0;color:${color("--text")};font:13px/1.5 system-ui,sans-serif}table{border:0;border-collapse:collapse;font-variant-numeric:tabular-nums}
th,td{padding:4px 12px;border:0;border-bottom:1px solid ${color("--border-soft")};text-align:right}a{color:${color("--accent-text") || color("--accent-bright")}}</style>${html}`;
    frame.addEventListener("load", () => {
      const page = frame.contentDocument;
      if (!page?.body) return;
      frame.style.height = `${Math.min(480, page.documentElement.scrollHeight)}px`;
      page.addEventListener("click", (event) => {
        const link = (event.target as Element | null)?.closest?.("a[href]");
        if (!link) return;
        event.preventDefault();
        const href = link.getAttribute("href")!;
        if (/^https?:/i.test(href)) void openUrl(href);
      });
    });
    return frame;
  }

  private addOutput(output: Output): void {
    const cell = this.running ?? this.lastRun;
    if (!cell) return;
    if (this.clearNext) this.clearOutputs(cell);
    const last = cell.outputs[cell.outputs.length - 1];
    if (output.output_type === "stream" && last?.output_type === "stream" && last.name === output.name) {
      const added = text(output.text);
      last.text = text(last.text) + added;
      const el = cell.results.lastElementChild!;
      if (/[\r\x1b]/.test(added)) el.textContent = terminalText(text(last.text)); else el.append(added);
    } else {
      cell.outputs.push(output);
      cell.results.append(this.renderOutput(output));
    }
    const shown = cell.results.lastElementChild!;
    shown.scrollTop = shown.scrollHeight;
    this.changed(cell);
  }

  private clearOutputs(cell: Cell): void {
    this.clearNext = false;
    cell.outputs = [];
    this.renderOutputs(cell);
    this.changed(cell);
  }

  private askInput(prompt: string): void {
    const cell = this.running;
    if (!cell) return;
    const label = document.createElement("label");
    label.className = "notebook-input";
    const input = document.createElement("input");
    input.className = "settings-input";
    input.autocomplete = "off";
    label.append(prompt || "Entrada del programa", input);
    input.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      label.remove();
      this.send({ type: "input", text: input.value });
    });
    cell.results.append(label);
    input.focus();
  }

  // -------------------------
  // Python
  // -------------------------

  private showStatus(message?: string): void {
    this.interruptBtn.disabled = !this.running;
    this.statusEl.textContent = message ?? (this.running ? "Ejecutando" : this.kernel ? "Python listo" : "Python sin iniciar");
  }

  runAll(): void {
    for (const cell of this.cells) if (cell.kind === "code") this.enqueue(cell);
    void this.runQueue();
  }

  private runCell(cell: Cell): void {
    this.enqueue(cell);
    void this.runQueue();
  }

  private enqueue(cell: Cell): void {
    if (!cell.source.trim() || cell === this.running || this.queue.includes(cell)) return;
    this.queue.push(cell);
    this.showPrompt(cell);
  }

  private clearQueue(): void {
    const waiting = this.queue;
    this.queue = [];
    for (const cell of waiting) this.showPrompt(cell);
  }

  private async runQueue(): Promise<void> {
    if (this.running) return;
    const metadata = (this.rest.metadata ?? {}) as { kernelspec?: Json; language_info?: Json };
    const language = text(metadata.kernelspec?.language) || text(metadata.language_info?.name) || "python";
    if (language.toLowerCase() !== "python") {
      this.clearQueue();
      this.host.setStatus(`Este cuaderno usa ${language}: aquí solo se ejecuta Python`);
      return;
    }
    const cell = this.queue.shift();
    if (!cell) { this.showStatus(); return; }
    this.running = this.lastRun = cell;
    this.clearNext = false;
    cell.outputs = [];
    cell.count = null;
    this.renderOutputs(cell);
    this.showPrompt(cell);
    this.changed(cell);
    this.showStatus(this.kernel ? undefined : "Iniciando Python");
    try {
      this.kernel ??= this.startKernel();
      const kernel = this.kernel;
      const id = await kernel.started;
      if (this.kernel === kernel && this.running === cell) {
        await invoke("notebook_send", { id, message: { type: "run", code: cell.source } });
      }
    } catch (err) {
      if (this.running !== cell) return;
      this.kernel = null;
      this.finishRun();
      this.showStatus("Python no se pudo iniciar");
      this.host.setStatus(String(err));
    }
  }

  private startKernel(): { id: number | null; started: Promise<number> } {
    const onMessage = new Channel<KernelMessage>();
    const kernel: { id: number | null; started: Promise<number> } = {
      id: null,
      started: invoke<{ id: number; python: string }>("notebook_start", { root: this.host.root(), path: this.host.path(), onMessage })
        .then(({ id, python }) => {
          kernel.id = id;
          this.statusEl.title = python;
          if (this.kernel !== kernel) void invoke("notebook_stop", { id });
          return id;
        }),
    };
    onMessage.onmessage = (message) => { if (this.kernel === kernel) this.onMessage(message); };
    return kernel;
  }

  private onMessage(message: KernelMessage): void {
    switch (message.type) {
      case "ready": this.showStatus(); break;
      case "output": this.addOutput(message.output); break;
      case "input": this.askInput(message.prompt); break;
      case "clear":
        if (message.wait) this.clearNext = true;
        else if (this.running) this.clearOutputs(this.running);
        break;
      case "matches": this.pendingMatches.shift()?.(message.matches); break;
      case "done": {
        const cell = this.running;
        if (cell) { cell.count = message.count; this.changed(cell); }
        this.running = null;
        if (cell) { cell.results.querySelector(".notebook-input")?.remove(); this.showPrompt(cell); }
        if (!message.ok) this.clearQueue();
        void this.runQueue();
        break;
      }
      case "exit":
        this.kernel = null;
        this.finishRun();
        this.showStatus("Python terminó: las variables se perdieron");
        break;
    }
  }

  /** Deja de esperar resultados cuando Python ya no responde. */
  private finishRun(): void {
    const cell = this.running;
    this.running = null;
    this.clearQueue();
    if (cell) { cell.results.querySelector(".notebook-input")?.remove(); this.showPrompt(cell); }
    for (const resolve of this.pendingMatches.splice(0)) resolve([]);
  }

  private send(message: Json): void {
    const id = this.kernel?.id;
    if (id == null) return;
    invoke("notebook_send", { id, message }).catch((err) => this.host.setStatus(String(err)));
  }

  private async interrupt(): Promise<void> {
    const id = this.kernel?.id;
    if (id == null) return;
    try {
      await invoke("notebook_interrupt", { id });
    } catch (err) {
      this.host.setStatus(String(err));
    }
  }

  private stopKernel(): void {
    const kernel = this.kernel;
    this.kernel = null;
    if (kernel?.id != null) void invoke("notebook_stop", { id: kernel.id });
    this.finishRun();
  }

  private async restart(): Promise<void> {
    this.stopKernel();
    this.kernel = this.startKernel();
    this.showStatus("Iniciando Python");
    try {
      await this.kernel.started;
    } catch (err) {
      this.kernel = null;
      this.showStatus("Python no se pudo iniciar");
      this.host.setStatus(String(err));
    }
  }

  private completionFor(cell: Cell): CompletionSource {
    return (context) => (cell.kind === "code" ? this.complete(cell, context) : null);
  }

  /** Nombres que ya existen en Python, más los que deduce el servidor de lenguaje. */
  private async complete(cell: Cell, context: CompletionContext): Promise<CompletionResult | null> {
    const word = context.matchBefore(/[A-Za-z_][\w.]*/);
    if (!word && !context.explicit) return null;
    const start = word ? word.text.lastIndexOf(".") + 1 : 0;
    const from = (word?.from ?? context.pos) + start;
    const [live, server, basic] = await Promise.all([
      this.liveNames(word?.text ?? ""), this.serverCompletion(cell, context, from), basicCompletion(context),
    ]);
    const options = new Map<string, Completion>();
    for (const option of [
      ...(start ? [] : basic?.options ?? []),
      ...live.map((match): Completion => ({ label: match.slice(start), type: start ? "property" : "variable" })),
      ...server,
    ]) options.set(option.label, option);
    if (options.size === 0) return basic;
    // El servidor puede haber dejado sugerencias fuera: se le vuelve a preguntar.
    return { from, options: [...options.values()], ...(server.length < 200 ? { validFor: /^\w*$/ } : {}) };
  }

  /** Lo que sabe el Python en marcha; mientras ejecuta una celda no puede contestar. */
  private liveNames(typed: string): Promise<string[]> {
    if (!typed || this.kernel?.id == null || this.running) return Promise.resolve([]);
    return new Promise((resolve) => {
      this.pendingMatches.push(resolve);
      this.send({ type: "complete", text: typed });
    });
  }

  private serverCompletion(cell: Cell, context: CompletionContext, from: number): Promise<Completion[]> {
    const code = this.cells.filter((c) => c.kind === "code");
    const join = (cells: Cell[]) => cells.map((c) => `${withoutMagics(c.source)}\n`).join("");
    const at = code.indexOf(cell);
    const doc = withoutMagics(context.state.doc.toString());
    return this.host.complete(
      join(code.slice(0, at)) + doc.slice(0, context.pos),
      `${doc.slice(context.pos)}\n${join(code.slice(at + 1))}`,
      context.state.sliceDoc(from, context.pos),
    );
  }
}
