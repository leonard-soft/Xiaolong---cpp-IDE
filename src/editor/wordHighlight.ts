import { RangeSetBuilder, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";

const mark = Decoration.mark({ class: "cm-word-highlight" });

function getWordAtSelection(view: EditorView): { word: string; from: number; to: number } | null {
  const main = view.state.selection.main;
  if (!main.empty) {
    if (main.from === main.to) return null;
    const text = view.state.sliceDoc(main.from, main.to);
    if (!/^[A-Za-z_]\w*$/.test(text) || text.length > 80) return null;
    return { word: text, from: main.from, to: main.to };
  }

  const pos = main.head;
  const line = view.state.doc.lineAt(pos);
  const rel = pos - line.from;
  const text = line.text;
  let start = rel;
  let end = rel;
  while (start > 0 && /[A-Za-z0-9_]/.test(text[start - 1]!)) start--;
  while (end < text.length && /[A-Za-z0-9_]/.test(text[end]!)) end++;
  if (end <= start) return null;
  const word = text.slice(start, end);
  if (!/^[A-Za-z_]\w*$/.test(word) || word.length < 2) return null;
  return { word, from: line.from + start, to: line.from + end };
}

function buildDecorations(view: EditorView): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const found = getWordAtSelection(view);
  if (!found) return builder.finish();

  const { word } = found;
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`\\b${escaped}\\b`, "g");
  const doc = view.state.doc;

  // Scan full document (fine for typical editor-sized C++ files). Keep a guard.
  let count = 0;
  for (let i = 1; i <= doc.lines; i++) {
    const line = doc.line(i);
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line.text))) {
      const from = line.from + m.index;
      const to = from + m[0].length;
      builder.add(from, to, mark);
      count++;
      if (count > 2000) return builder.finish();
      if (re.lastIndex === m.index) re.lastIndex++;
    }
  }
  return builder.finish();
}

export function wordHighlightExtension(): Extension {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildDecorations(view);
      }
      update(update: ViewUpdate) {
        if (update.docChanged || update.selectionSet || update.viewportChanged) {
          this.decorations = buildDecorations(update.view);
        }
      }
    },
    {
      decorations: (v) => v.decorations,
    },
  );
}
