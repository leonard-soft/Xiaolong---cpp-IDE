import { RangeSet, StateEffect, StateField, type Extension, type Text } from "@codemirror/state";
import { Decoration, EditorView, gutter, GutterMarker, showTooltip, type Tooltip } from "@codemirror/view";

const STORAGE_KEY = "cpp-ide.breakpoints.v1";

/** `condition`: expresión C++ que debe cumplirse para detenerse. */
export type Breakpoint = { line: number; condition?: string };

function readBreakpoint(raw: unknown): Breakpoint[] {
  // Los primeros se guardaban solo como número de línea.
  const { line, condition } = (typeof raw === "number" ? { line: raw } : raw ?? {}) as Partial<Breakpoint>;
  if (!Number.isInteger(line) || line! < 1) return [];
  return [typeof condition === "string" && condition ? { line: line!, condition } : { line: line! }];
}

/** Breakpoints por archivo (líneas desde 1), recordados entre sesiones. */
export class BreakpointStore {
  private byPath = new Map<string, Breakpoint[]>();

  constructor() {
    try {
      const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") as Record<string, unknown>;
      for (const [path, list] of Object.entries(raw)) {
        if (Array.isArray(list)) this.byPath.set(path, list.flatMap(readBreakpoint));
      }
    } catch {
      // Datos ilegibles: se empieza sin breakpoints.
    }
  }

  get(path: string): Breakpoint[] { return this.byPath.get(path) ?? []; }
  pathsUnder(root: string): string[] {
    return [...this.byPath.keys()].filter((path) => path.startsWith(root) && /[\\/]/.test(path.charAt(root.length)));
  }

  set(path: string, breakpoints: Breakpoint[]): void {
    if (breakpoints.length > 0) this.byPath.set(path, breakpoints); else this.byPath.delete(path);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(this.byPath)));
    } catch {
      // Sin localStorage solo duran esta sesión.
    }
  }
}

export const setBreakpoints = StateEffect.define<Breakpoint[]>();
const toggleBreakpoint = StateEffect.define<number>();
const setCondition = StateEffect.define<Breakpoint>();
export const setStopLine = StateEffect.define<number | null>();
/** Línea cuya condición se está editando. */
const editCondition = StateEffect.define<number | null>();

const clamp = (list: Breakpoint[], doc: Text): Breakpoint[] => list.filter(({ line }) => line <= doc.lines);
const put = (list: Breakpoint[], added: Breakpoint): Breakpoint[] =>
  [...list.filter(({ line }) => line !== added.line), added].sort((a, b) => a.line - b.line);

const breakpointField = StateField.define<Breakpoint[]>({
  create: () => [],
  update(list, tr) {
    if (tr.docChanged) {
      let whole = false;
      tr.changes.iterChangedRanges((from, to) => { if (from === 0 && to === tr.startState.doc.length) whole = true; });
      // Un reemplazo completo (recargar, reemplazar todo) conserva los números de línea.
      list = whole
        ? clamp(list, tr.newDoc)
        : list
          .map((bp) => ({ ...bp, line: tr.newDoc.lineAt(tr.changes.mapPos(tr.startState.doc.line(bp.line).from, 1)).number }))
          .filter((bp, i, all) => all.findIndex((other) => other.line === bp.line) === i);
    }
    for (const effect of tr.effects) {
      if (effect.is(setBreakpoints)) list = clamp(effect.value, tr.newDoc);
      else if (effect.is(setCondition)) list = put(list, effect.value);
      else if (effect.is(toggleBreakpoint)) {
        list = list.some(({ line }) => line === effect.value) ? list.filter(({ line }) => line !== effect.value) : put(list, { line: effect.value });
      }
    }
    return list;
  },
});

const stopLineField = StateField.define<number | null>({
  create: () => null,
  update(line, tr) {
    for (const effect of tr.effects) if (effect.is(setStopLine)) return effect.value;
    if (line === null || !tr.docChanged) return line;
    return tr.newDoc.lineAt(tr.changes.mapPos(tr.startState.doc.line(line).from, 1)).number;
  },
  provide: (field) => EditorView.decorations.from(field, (line) => (view) =>
    line === null || line > view.state.doc.lines
      ? Decoration.none
      : Decoration.set([Decoration.line({ class: "cm-stop-line" }).range(view.state.doc.line(line).from)])),
});

const conditionField = StateField.define<Tooltip | null>({
  create: () => null,
  update(tooltip, tr) {
    if (tr.docChanged) tooltip = null;
    for (const effect of tr.effects) {
      if (!effect.is(editCondition)) continue;
      const line = effect.value;
      if (line === null) { tooltip = null; continue; }
      const current = tr.state.field(breakpointField).find((bp) => bp.line === line)?.condition ?? "";
      tooltip = { pos: tr.newDoc.line(line).from, above: false, create: (view) => ({ dom: conditionForm(view, line, current), mount: focusForm }) };
    }
    return tooltip;
  },
  provide: (field) => showTooltip.from(field),
});

function focusForm(this: void, view: EditorView): void {
  view.dom.querySelector<HTMLInputElement>(".cm-condition input")?.select();
}

function conditionForm(view: EditorView, line: number, current: string): HTMLElement {
  const form = document.createElement("form");
  form.className = "cm-condition";
  const label = document.createElement("label");
  label.textContent = `Parar en la línea ${line} solo si`;
  const input = document.createElement("input");
  input.className = "settings-input";
  input.value = current;
  input.placeholder = "i == 50";
  input.spellcheck = false;
  input.autocomplete = "off";
  label.append(input);
  const hint = document.createElement("span");
  hint.textContent = "Enter guarda, Esc cancela. Vacío para siempre";
  form.append(label, hint);
  let open = true;
  const close = (effects: StateEffect<unknown>[] = []) => {
    if (!open) return;
    open = false;
    view.dispatch({ effects: [...effects, editCondition.of(null)] });
  };
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const condition = input.value.trim();
    close([setCondition.of(condition ? { line, condition } : { line })]);
    view.focus();
  });
  form.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") { close(); view.focus(); }
  });
  input.addEventListener("blur", () => close());
  return form;
}

class BreakpointMarker extends GutterMarker {
  constructor(private condition = "") { super(); }
  eq(other: BreakpointMarker): boolean { return other.condition === this.condition; }
  toDOM(): Node {
    const dot = document.createElement("span");
    dot.className = `cm-breakpoint${this.condition ? " has-condition" : ""}`;
    dot.title = `${this.condition ? `Para si ${this.condition}` : "Breakpoint"} (clic para quitar, clic derecho para la condición)`;
    return dot;
  }
}
const spacer = new BreakpointMarker();

const cursorLine = (view: EditorView): number => view.state.doc.lineAt(view.state.selection.main.head).number;

export function toggleBreakpointAtCursor(view: EditorView): void {
  view.dispatch({ effects: toggleBreakpoint.of(cursorLine(view)) });
}

export function editConditionAtCursor(view: EditorView): void {
  view.dispatch({ effects: editCondition.of(cursorLine(view)) });
}

/** `onChange` avisa cuando cambian; `edited` indica que fue el usuario y no una edición del texto. */
export function breakpointExtension(
  isEnabled: () => boolean,
  onChange: (breakpoints: Breakpoint[], edited: boolean) => void,
): Extension {
  return [
    breakpointField,
    stopLineField,
    conditionField,
    gutter({
      class: "cm-breakpoint-gutter",
      markers: (view) => RangeSet.of(view.state.field(breakpointField).map((bp) => new BreakpointMarker(bp.condition).range(view.state.doc.line(bp.line).from)), true),
      initialSpacer: () => spacer,
      domEventHandlers: {
        mousedown(view, block, event) {
          if (!isEnabled() || (event as MouseEvent).button !== 0) return false;
          view.dispatch({ effects: toggleBreakpoint.of(view.state.doc.lineAt(block.from).number) });
          return true;
        },
        contextmenu(view, block, event) {
          if (!isEnabled()) return false;
          event.preventDefault();
          view.dispatch({ effects: editCondition.of(view.state.doc.lineAt(block.from).number) });
          return true;
        },
      },
    }),
    EditorView.updateListener.of((update) => {
      const list = update.state.field(breakpointField);
      if (list === update.startState.field(breakpointField)) return;
      const effects = update.transactions.flatMap((tr) => tr.effects);
      if (effects.some((e) => e.is(setBreakpoints))) return;
      onChange(list, effects.some((e) => e.is(toggleBreakpoint) || e.is(setCondition)));
    }),
  ];
}
