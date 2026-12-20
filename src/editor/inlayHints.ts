import { StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import type { LspInlayHint } from "./lsp";

/** Reemplaza todas las pistas visuales del documento con las que devuelve clangd. */
export const setInlayHints = StateEffect.define<LspInlayHint[]>();
export const clearInlayHints = StateEffect.define<void>();

/** Convierte una posición LSP (línea/carácter 0-based) en offset del documento. */
function offsetAt(doc: { lines: number; line(n: number): { from: number; to: number } }, line: number, character: number): number {
  if (line < 1 || line > doc.lines) return -1;
  const l = doc.line(line);
  return Math.max(l.from, Math.min(l.to, l.from + character));
}

class InlayHintWidget extends WidgetType {
  constructor(
    readonly label: string,
    readonly kind: number | undefined,
    readonly paddingLeft: boolean,
    readonly paddingRight: boolean,
  ) {
    super();
  }

  eq(other: InlayHintWidget): boolean {
    return (
      this.label === other.label &&
      this.kind === other.kind &&
      this.paddingLeft === other.paddingLeft &&
      this.paddingRight === other.paddingRight
    );
  }

  toDOM(): HTMLElement {
    const el = document.createElement("span");
    el.className = "cm-inlay-hint";
    if (this.kind === 1) el.classList.add("cm-inlay-type");
    else if (this.kind === 2) el.classList.add("cm-inlay-parameter");
    if (this.paddingLeft) el.classList.add("cm-inlay-pad-left");
    if (this.paddingRight) el.classList.add("cm-inlay-pad-right");
    el.textContent = this.label;
    el.title = this.kind === 2 ? "Nombre del parámetro (clangd)" : "Tipo inferido (clangd)";
    return el;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

function buildDecorations(hints: LspInlayHint[], doc: Parameters<typeof offsetAt>[0]): DecorationSet {
  const ranges = hints
    .map((hint) => {
      const from = offsetAt(doc, hint.line + 1, hint.character);
      if (from < 0) return null;
      const widget = new InlayHintWidget(hint.label, hint.kind, hint.padding_left, hint.padding_right);
      // side: 1 → la pista aparece después del carácter (p. ej. `x : int`).
      return Decoration.widget({ widget, side: 1 }).range(from);
    })
    .filter((range): range is NonNullable<typeof range> => range !== null);

  // El segundo argumento indica a CodeMirror que ordene los rangos por posición.
  return Decoration.set(ranges, true);
}

export const inlayHintsField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    value = value.map(tr.changes);
    for (const effect of tr.effects) {
      if (effect.is(setInlayHints)) value = buildDecorations(effect.value, tr.state.doc);
      else if (effect.is(clearInlayHints)) value = Decoration.none;
    }
    return value;
  },
  provide: (field) => EditorView.decorations.from(field),
});
