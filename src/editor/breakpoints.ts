import { RangeSet, StateEffect, StateField, type Extension, type Text } from "@codemirror/state";
import { Decoration, EditorView, gutter, GutterMarker } from "@codemirror/view";

const STORAGE_KEY = "cpp-ide.breakpoints.v1";

/** Breakpoints por archivo (líneas desde 1), recordados entre sesiones. */
export class BreakpointStore {
  private byPath = new Map<string, number[]>();

  constructor() {
    try {
      const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") as Record<string, unknown>;
      for (const [path, lines] of Object.entries(raw)) {
        if (Array.isArray(lines)) this.byPath.set(path, lines.filter((n) => Number.isInteger(n) && n > 0));
      }
    } catch {
      // Datos ilegibles: se empieza sin breakpoints.
    }
  }

  get(path: string): number[] { return this.byPath.get(path) ?? []; }
  pathsUnder(root: string): string[] {
    return [...this.byPath.keys()].filter((path) => path.startsWith(root) && /[\\/]/.test(path.charAt(root.length)));
  }

  set(path: string, lines: number[]): void {
    if (lines.length > 0) this.byPath.set(path, lines); else this.byPath.delete(path);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(this.byPath)));
    } catch {
      // Sin localStorage solo duran esta sesión.
    }
  }
}

export const setBreakpoints = StateEffect.define<number[]>();
const toggleBreakpoint = StateEffect.define<number>();
export const setStopLine = StateEffect.define<number | null>();

const clamp = (lines: number[], doc: Text): number[] => lines.filter((line) => line <= doc.lines);

const breakpointField = StateField.define<number[]>({
  create: () => [],
  update(lines, tr) {
    if (tr.docChanged) {
      let whole = false;
      tr.changes.iterChangedRanges((from, to) => { if (from === 0 && to === tr.startState.doc.length) whole = true; });
      // Un reemplazo completo (recargar, reemplazar todo) conserva los números de línea.
      lines = whole
        ? clamp(lines, tr.newDoc)
        : [...new Set(lines.map((line) => tr.newDoc.lineAt(tr.changes.mapPos(tr.startState.doc.line(line).from, 1)).number))];
    }
    for (const effect of tr.effects) {
      if (effect.is(setBreakpoints)) lines = clamp(effect.value, tr.newDoc);
      else if (effect.is(toggleBreakpoint)) {
        lines = lines.includes(effect.value) ? lines.filter((l) => l !== effect.value) : [...lines, effect.value].sort((a, b) => a - b);
      }
    }
    return lines;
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

class BreakpointMarker extends GutterMarker {
  toDOM(): Node {
    const dot = document.createElement("span");
    dot.className = "cm-breakpoint";
    dot.title = "Breakpoint (clic para quitar)";
    return dot;
  }
}
const marker = new BreakpointMarker();

export function toggleBreakpointAtCursor(view: EditorView): void {
  view.dispatch({ effects: toggleBreakpoint.of(view.state.doc.lineAt(view.state.selection.main.head).number) });
}

/** `onChange` avisa cuando cambian las líneas; `toggled` indica que fue el usuario y no una edición del texto. */
export function breakpointExtension(
  isEnabled: () => boolean,
  onChange: (lines: number[], toggled: boolean) => void,
): Extension {
  return [
    breakpointField,
    stopLineField,
    gutter({
      class: "cm-breakpoint-gutter",
      markers: (view) => RangeSet.of(view.state.field(breakpointField).map((line) => marker.range(view.state.doc.line(line).from)), true),
      initialSpacer: () => marker,
      domEventHandlers: {
        mousedown(view, block) {
          if (!isEnabled()) return false;
          view.dispatch({ effects: toggleBreakpoint.of(view.state.doc.lineAt(block.from).number) });
          return true;
        },
      },
    }),
    EditorView.updateListener.of((update) => {
      const lines = update.state.field(breakpointField);
      if (lines === update.startState.field(breakpointField)) return;
      const has = (type: typeof setBreakpoints | typeof toggleBreakpoint) =>
        update.transactions.some((tr) => tr.effects.some((e) => e.is(type as typeof toggleBreakpoint)));
      if (!has(setBreakpoints)) onChange(lines, has(toggleBreakpoint));
    }),
  ];
}

