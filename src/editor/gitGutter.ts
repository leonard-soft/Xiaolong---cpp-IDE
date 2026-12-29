import { RangeSet, StateEffect, StateField, type EditorState, type Extension, type Text } from "@codemirror/state";
import { Decoration, EditorView, gutter, GutterMarker, showTooltip, ViewPlugin, WidgetType, type Tooltip, type ViewUpdate } from "@codemirror/view";
import { lineChanges, type LineChange } from "./lineDiff";

const MAX_LINES = 20_000;
const BLAME_DELAY = 600;

/** Contenido con el que se compara el documento; `null` si Git no sigue el archivo. */
export const setGitBase = StateEffect.define<string | null>();
const showChange = StateEffect.define<LineChange | null>();
const setBlame = StateEffect.define<string | null>();

type GitState = { base: string | null; changes: LineChange[] };

const compare = (base: string | null, doc: Text): LineChange[] => (base === null || doc.lines > MAX_LINES ? [] : lineChanges(base, doc.toString()));

const gitField = StateField.define<GitState>({
  create: () => ({ base: null, changes: [] }),
  update(value, tr) {
    let { base } = value;
    for (const effect of tr.effects) if (effect.is(setGitBase)) base = effect.value;
    return base === value.base && !tr.docChanged ? value : { base, changes: compare(base, tr.newDoc) };
  },
});

class ChangeMarker extends GutterMarker {
  constructor(private kind: "added" | "changed" | "removed" | "removed-below") { super(); }
  eq(other: ChangeMarker): boolean { return other.kind === this.kind; }
  toDOM(): Node {
    const mark = document.createElement("span");
    mark.className = `cm-git-mark is-${this.kind}`;
    mark.title = `${this.kind === "added" ? "Líneas nuevas" : this.kind === "changed" ? "Líneas cambiadas" : "Líneas borradas"} (clic para ver o deshacer)`;
    return mark;
  }
}
const MARKERS = { added: new ChangeMarker("added"), changed: new ChangeMarker("changed"), removed: new ChangeMarker("removed"), below: new ChangeMarker("removed-below") };

function markers(state: EditorState): RangeSet<GutterMarker> {
  const { doc } = state;
  const ranges = state.field(gitField).changes.flatMap(({ line, added, removed }) => {
    if (!added) return [line > doc.lines ? MARKERS.below.range(doc.line(doc.lines).from) : MARKERS.removed.range(doc.line(line).from)];
    const marker = removed.length ? MARKERS.changed : MARKERS.added;
    return Array.from({ length: added }, (_, index) => line + index).filter((number) => number <= doc.lines).map((number) => marker.range(doc.line(number).from));
  });
  return RangeSet.of(ranges, true);
}

function revert(view: EditorView, { line, added, removed }: LineChange): void {
  const { doc } = view.state;
  const text = removed.join("\n");
  if (!added) {
    const from = line > doc.lines ? doc.length : doc.line(line).from;
    view.dispatch({ changes: { from, insert: line > doc.lines ? `\n${text}` : `${text}\n` } });
    return;
  }
  let { from } = doc.line(line);
  let { to } = doc.line(Math.min(doc.lines, line + added - 1));
  // Al quitar líneas enteras sobra también un salto.
  if (!removed.length) { if (to < doc.length) to++; else if (from > 0) from--; }
  view.dispatch({ changes: { from, to, insert: text } });
}

function changeCard(view: EditorView, change: LineChange): HTMLElement {
  const card = document.createElement("div");
  card.className = "cm-git-change";
  if (change.removed.length) {
    const before = document.createElement("pre");
    before.textContent = change.removed.join("\n");
    card.append(before);
  }
  const undo = document.createElement("button");
  undo.type = "button";
  undo.className = "btn btn-small";
  undo.textContent = change.removed.length ? "Volver a lo anterior" : "Quitar estas líneas";
  undo.addEventListener("click", () => { revert(view, change); view.focus(); });
  card.append(undo);
  return card;
}

const changeField = StateField.define<Tooltip | null>({
  create: () => null,
  update(tooltip, tr) {
    if (tr.docChanged || tr.selection) tooltip = null;
    for (const effect of tr.effects) {
      if (!effect.is(showChange)) continue;
      const change = effect.value;
      tooltip = change && { pos: tr.newDoc.line(Math.min(tr.newDoc.lines, change.line)).from, above: false, create: (view) => ({ dom: changeCard(view, change) }) };
    }
    return tooltip;
  },
  provide: (field) => showTooltip.from(field),
});

class BlameWidget extends WidgetType {
  constructor(private text: string) { super(); }
  eq(other: BlameWidget): boolean { return other.text === this.text; }
  ignoreEvent(): boolean { return false; }
  toDOM(): HTMLElement {
    const el = document.createElement("span");
    el.className = "cm-blame";
    el.textContent = this.text;
    return el;
  }
}

const cursorLine = (state: EditorState): number => state.doc.lineAt(state.selection.main.head).number;

const blameField = StateField.define<string | null>({
  create: () => null,
  update(text, tr) {
    if (tr.docChanged || (tr.selection && cursorLine(tr.state) !== cursorLine(tr.startState))) text = null;
    for (const effect of tr.effects) {
      if (effect.is(setBlame)) text = effect.value;
      if (effect.is(setGitBase)) text = null;
    }
    return text;
  },
  provide: (field) => EditorView.decorations.compute([field, "selection"], (state) => {
    const text = state.field(field);
    return text ? Decoration.set([Decoration.widget({ widget: new BlameWidget(text), side: 2 }).range(state.doc.lineAt(state.selection.main.head).to)]) : Decoration.none;
  }),
});

/** Marcas de las líneas que cambiaron desde lo último preparado en Git. */
export function gitGutterExtension(): Extension {
  return [
    gitField,
    changeField,
    gutter({
      class: "cm-git-gutter",
      markers: (view) => markers(view.state),
      lineMarkerChange: (update) => update.startState.field(gitField) !== update.state.field(gitField),
      domEventHandlers: {
        mousedown(view, block) {
          const { doc } = view.state;
          const line = doc.lineAt(block.from).number;
          const change = view.state.field(gitField).changes.find((item) => (item.added ? line >= item.line && line < item.line + item.added : line === Math.min(doc.lines, item.line)));
          if (!change) return false;
          view.dispatch({ effects: showChange.of(view.state.field(changeField) ? null : change) });
          return true;
        },
      },
    }),
  ];
}

/** Autor de la línea del cursor, cuando este se queda quieto. `load` recibe el texto completo y la línea. */
export function blameExtension(load: (contents: string, line: number) => Promise<string | null>): Extension {
  return [
    blameField,
    ViewPlugin.fromClass(class {
      private timer = 0;
      constructor(private view: EditorView) {}

      update(update: ViewUpdate): void {
        const reset = update.docChanged || update.transactions.some((tr) => tr.effects.some((effect) => effect.is(setGitBase)));
        if (reset || (update.selectionSet && cursorLine(update.state) !== cursorLine(update.startState))) this.schedule();
      }

      private schedule(): void {
        window.clearTimeout(this.timer);
        this.timer = window.setTimeout(() => void this.show(), BLAME_DELAY);
      }

      private async show(): Promise<void> {
        const { state } = this.view;
        const line = cursorLine(state);
        if (state.field(gitField).base === null || !this.view.hasFocus || !state.doc.line(line).text.trim()) return;
        const text = await load(state.doc.toString(), line).catch(() => null);
        if (text && this.view.state.doc === state.doc && cursorLine(this.view.state) === line) this.view.dispatch({ effects: setBlame.of(text) });
      }

      destroy(): void { window.clearTimeout(this.timer); }
    }),
  ];
}
