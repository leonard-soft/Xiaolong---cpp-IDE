import { completionStatus } from "@codemirror/autocomplete";
import { Prec, StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { Decoration, EditorView, keymap, ViewPlugin, WidgetType, type ViewUpdate } from "@codemirror/view";

const DELAY = 350;
const MAX_PREFIX = 4000;
const MAX_SUFFIX = 1200;

type Ghost = { pos: number; text: string };
type GhostSource = {
  /** Texto que iría en el cursor, o `null` si no hay nada que sugerir. */
  complete(prefix: string, suffix: string, singleLine: boolean): Promise<string | null>;
  cancel(): void;
};

const setGhost = StateEffect.define<Ghost | null>();

class GhostWidget extends WidgetType {
  constructor(private text: string) { super(); }
  eq(other: GhostWidget): boolean { return other.text === this.text; }
  toDOM(): HTMLElement {
    const el = document.createElement("span");
    el.className = "cm-ghost";
    el.setAttribute("aria-label", `Sugerencia: ${this.text}`);
    el.textContent = this.text;
    return el;
  }
}

const ghostField = StateField.define<Ghost | null>({
  create: () => null,
  update(ghost, tr) {
    for (const effect of tr.effects) if (effect.is(setGhost)) return effect.value;
    if (!ghost || (!tr.docChanged && !tr.selection)) return ghost;
    if (!tr.docChanged) return null;
    // Escribir lo mismo que se sugiere consume la sugerencia en lugar de quitarla.
    let next: Ghost | null = null;
    let edits = 0;
    tr.changes.iterChanges((from, to, _start, _end, inserted) => {
      const text = inserted.toString();
      if (++edits === 1 && from === ghost.pos && to === from && ghost.text.startsWith(text) && text.length < ghost.text.length) next = { pos: from + text.length, text: ghost.text.slice(text.length) };
    });
    return edits === 1 ? next : null;
  },
  provide: (field) => EditorView.decorations.from(field, (ghost) => (ghost
    ? Decoration.set([Decoration.widget({ widget: new GhostWidget(ghost.text), side: 1 }).range(ghost.pos)])
    : Decoration.none)),
});

/** Quita lo que el modelo repite de lo que ya hay detrás del cursor. */
export function cleanSuggestion(raw: string, suffix: string, singleLine: boolean): string {
  const rest = suffix.split("\n", 1)[0]!;
  let text = raw.replace(/\r/g, "");
  if (singleLine) text = text.split("\n", 1)[0]!;
  else {
    const next = suffix.split("\n").slice(1).find((line) => line.trim());
    const lines = text.split("\n");
    const repeated = next === undefined ? -1 : lines.findIndex((line, index) => index > 0 && line === next);
    if (repeated > 0) text = lines.slice(0, repeated).join("\n");
  }
  text = text.trimEnd();
  for (let size = Math.min(rest.length, text.length); size > 0; size--) {
    if (text.endsWith(rest.slice(0, size))) { text = text.slice(0, -size); break; }
  }
  return text.trim() ? text : "";
}

/** Solo tiene sentido sugerir al final de la línea, salvo por los cierres que el editor pone solo. */
function canSuggest(state: EditorState): boolean {
  const { main, ranges } = state.selection;
  if (!main.empty || ranges.length > 1 || state.readOnly) return false;
  const line = state.doc.lineAt(main.head);
  return /^[\s)\]}"'`;,]*$/.test(line.text.slice(main.head - line.from));
}

function accept(view: EditorView): boolean {
  const ghost = view.state.field(ghostField, false);
  if (!ghost || completionStatus(view.state) === "active") return false;
  view.dispatch({ changes: { from: ghost.pos, insert: ghost.text }, selection: { anchor: ghost.pos + ghost.text.length }, effects: setGhost.of(null), userEvent: "input.complete", scrollIntoView: true });
  return true;
}

function dismiss(view: EditorView): boolean {
  if (!view.state.field(ghostField, false) || completionStatus(view.state) === "active") return false;
  view.dispatch({ effects: setGhost.of(null) });
  return true;
}

/** Sugiere en gris cómo seguir; `Tab` lo acepta y `Esc` lo quita. */
export function ghostTextExtension(source: GhostSource): Extension {
  return [
    ghostField,
    Prec.highest(keymap.of([{ key: "Tab", run: accept }, { key: "Escape", run: dismiss }])),
    ViewPlugin.fromClass(class {
      private timer = 0;
      private waiting = false;
      private turn = 0;
      constructor(private view: EditorView) {}

      update(update: ViewUpdate): void {
        if (!update.docChanged && !update.selectionSet) return;
        if (update.state.field(ghostField)) return;
        this.stop();
        if (update.transactions.some((tr) => tr.isUserEvent("input.type") || tr.isUserEvent("input.complete") || tr.isUserEvent("delete.backward") || tr.isUserEvent("input"))) {
          this.timer = window.setTimeout(() => void this.ask(), DELAY);
        }
      }

      private stop(): void {
        window.clearTimeout(this.timer);
        this.turn++;
        if (this.waiting) { this.waiting = false; source.cancel(); }
      }

      private async ask(): Promise<void> {
        const { state } = this.view;
        if (!this.view.hasFocus || !canSuggest(state)) return;
        const pos = state.selection.main.head;
        const prefix = state.sliceDoc(Math.max(0, pos - MAX_PREFIX), pos);
        const suffix = state.sliceDoc(pos, pos + MAX_SUFFIX);
        if (!prefix.trim()) return;
        const singleLine = state.doc.lineAt(pos).text.trim() !== "";
        const turn = ++this.turn;
        this.waiting = true;
        const raw = await source.complete(prefix, suffix, singleLine).catch(() => null);
        if (turn !== this.turn) return;
        this.waiting = false;
        const text = raw && cleanSuggestion(raw, suffix, singleLine);
        if (text) this.view.dispatch({ effects: setGhost.of({ pos, text }) });
      }

      destroy(): void { this.stop(); }
    }),
  ];
}
