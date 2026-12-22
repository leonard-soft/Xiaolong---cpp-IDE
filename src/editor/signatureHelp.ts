import { Prec, StateEffect, StateField, type Extension } from "@codemirror/state";
import { EditorView, keymap, showTooltip, ViewPlugin, type Tooltip, type ViewUpdate } from "@codemirror/view";
import type { LspClient, LspSignatureHelp } from "./lsp";

const setTooltip = StateEffect.define<Tooltip | null>();

const tooltipField = StateField.define<Tooltip | null>({
  create: () => null,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setTooltip)) return effect.value;
    // Al cambiar de archivo el documento se reemplaza sin que el usuario escriba.
    if (tr.docChanged && !tr.isUserEvent("input") && !tr.isUserEvent("delete")) return null;
    return value && tr.docChanged ? { ...value, pos: tr.changes.mapPos(value.pos) } : value;
  },
  provide: (field) => showTooltip.from(field),
});

function render({ signatures, active }: LspSignatureHelp): HTMLElement {
  const dom = document.createElement("div");
  dom.className = "cm-lsp-hover cm-signature";
  const { label, active: range } = signatures[active]!;
  const code = document.createElement("code");
  if (range) {
    const param = document.createElement("strong");
    param.textContent = label.slice(range[0], range[1]);
    code.append(label.slice(0, range[0]), param, label.slice(range[1]));
  } else {
    code.textContent = label;
  }
  dom.append(code);
  if (signatures.length > 1) {
    const count = document.createElement("div");
    count.className = "cm-signature-count";
    count.textContent = `${active + 1} de ${signatures.length} sobrecargas`;
    dom.append(count);
  }
  return dom;
}

/** Muestra la firma de la función mientras se escriben sus argumentos. */
export function signatureHelpExtension(client: LspClient): Extension {
  const plugin = ViewPlugin.fromClass(class {
    private timer: number | null = null;
    private request = 0;

    constructor(private view: EditorView) {}

    update(update: ViewUpdate): void {
      const visible = update.state.field(tooltipField) !== null;
      let typed = false;
      for (const tr of update.transactions) {
        if (!tr.isUserEvent("input")) continue;
        tr.changes.iterChanges((_fromA, _toA, _fromB, _toB, inserted) => {
          if (/[(,]/.test(inserted.toString())) typed = true;
        });
      }
      if (typed || (visible && (update.docChanged || update.selectionSet))) this.schedule();
      else if (update.docChanged) this.cancel();
    }

    destroy(): void { this.cancel(); }

    cancel(): void {
      this.request++;
      if (this.timer !== null) window.clearTimeout(this.timer);
      this.timer = null;
    }

    schedule(): void {
      this.cancel();
      this.timer = window.setTimeout(() => { this.timer = null; void this.fetch(); }, 120);
    }

    private async fetch(): Promise<void> {
      const request = ++this.request;
      await client.flushChanges();
      const { state } = this.view;
      const pos = state.selection.main.head;
      const line = state.doc.lineAt(pos);
      const help = await client.signatureHelp({ line: line.number - 1, character: pos - line.from });
      if (request !== this.request) return;
      if (!help && !this.view.state.field(tooltipField)) return;
      this.view.dispatch({
        effects: setTooltip.of(help ? { pos, above: true, create: () => ({ dom: render(help) }) } : null),
      });
    }
  });

  return [tooltipField, plugin, Prec.high(keymap.of([
    { key: "Ctrl-Shift-Space", run: (view) => { view.plugin(plugin)?.schedule(); return true; } },
    {
      key: "Escape",
      run: (view) => {
        view.plugin(plugin)?.cancel();
        if (!view.state.field(tooltipField)) return false;
        view.dispatch({ effects: setTooltip.of(null) });
        return true;
      },
    },
  ]))];
}
