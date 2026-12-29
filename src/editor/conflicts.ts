import { StateField, type EditorState, type Extension, type Range, type Text } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";

/** Líneas (desde 1) de las marcas que deja Git; `base` solo está con el estilo `diff3`. */
type Conflict = { start: number; base: number | null; middle: number; end: number; ours: string; theirs: string };
type Side = "ours" | "theirs" | "both";

function findConflicts(doc: Text): Conflict[] {
  const found: Conflict[] = [];
  let open: Partial<Conflict> | null = null;
  let number = 0;
  for (const line of doc.iterLines()) {
    number++;
    const mark = /^(<{7}|\|{7}|={7}|>{7})(?: (.*))?$/.exec(line);
    if (!mark) continue;
    if (mark[1]![0] === "<") open = { start: number, base: null, ours: mark[2] ?? "" };
    else if (!open) continue;
    else if (mark[1]![0] === "|") open.base = number;
    else if (mark[1]![0] === "=") open.middle ??= number;
    else if (open.middle) { found.push({ ...open, end: number, theirs: mark[2] ?? "" } as Conflict); open = null; }
  }
  return found;
}

function resolve(view: EditorView, conflict: Conflict, side: Side): void {
  const { doc } = view.state;
  const lines = (first: number, last: number) => (last < first ? [] : doc.sliceString(doc.line(first).from, doc.line(last).to).split("\n"));
  const ours = lines(conflict.start + 1, (conflict.base ?? conflict.middle) - 1);
  const theirs = lines(conflict.middle + 1, conflict.end - 1);
  const kept = side === "ours" ? ours : side === "theirs" ? theirs : [...ours, ...theirs];
  const from = doc.line(conflict.start).from;
  let { to } = doc.line(conflict.end);
  if (!kept.length && to < doc.length) to++;
  view.dispatch({ changes: { from, to, insert: kept.join("\n") }, selection: { anchor: from }, userEvent: "input.conflict" });
  view.focus();
}

class ConflictBar extends WidgetType {
  constructor(private conflict: Conflict) { super(); }
  eq(other: ConflictBar): boolean { return JSON.stringify(other.conflict) === JSON.stringify(this.conflict); }
  toDOM(view: EditorView): HTMLElement {
    const bar = document.createElement("div");
    bar.className = "cm-conflict-bar";
    const action = (label: string, title: string, side: Side) => {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = label;
      button.title = title;
      button.addEventListener("click", () => resolve(view, this.conflict, side));
      bar.append(button);
    };
    const { ours, theirs } = this.conflict;
    action("Aceptar la mía", `Conserva la versión de ${ours || "esta rama"}`, "ours");
    action("Aceptar la suya", `Conserva la versión de ${theirs || "la otra rama"}`, "theirs");
    action("Aceptar ambas", "Conserva las dos, primero la mía", "both");
    return bar;
  }
}

function decorate(state: EditorState): DecorationSet {
  const { doc } = state;
  const ranges: Range<Decoration>[] = [];
  for (const conflict of findConflicts(doc)) {
    ranges.push(Decoration.widget({ widget: new ConflictBar(conflict), block: true, side: -1 }).range(doc.line(conflict.start).from));
    for (let line = conflict.start; line <= conflict.end; line++) {
      const kind = line === conflict.start || line === conflict.base || line === conflict.middle || line === conflict.end ? "marker"
        : line < (conflict.base ?? conflict.middle) ? "ours" : line < conflict.middle ? "base" : "theirs";
      ranges.push(Decoration.line({ class: `cm-conflict-${kind}` }).range(doc.line(line).from));
    }
  }
  return Decoration.set(ranges, true);
}

/** Botones para resolver los conflictos de Git que hay en el texto. `onResolved` avisa al quitar el último. */
export function conflictExtension(onResolved: () => void): Extension {
  const field = StateField.define<DecorationSet>({
    create: decorate,
    update: (decorations, tr) => (tr.docChanged ? decorate(tr.state) : decorations),
    provide: (self) => EditorView.decorations.from(self),
  });
  return [field, EditorView.updateListener.of((update) => {
    if (update.transactions.some((tr) => tr.isUserEvent("input.conflict")) && !update.state.field(field).size) onResolved();
  })];
}
