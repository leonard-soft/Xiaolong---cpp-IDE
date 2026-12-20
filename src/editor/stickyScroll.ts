import type { EditorView } from "@codemirror/view";

export class StickyScroll {
  private el: HTMLElement;
  private enabled = true;
  private view: EditorView | null = null;

  constructor(el: HTMLElement) {
    this.el = el;
  }

  attach(view: EditorView): void {
    this.view = view;
    this.update();
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
    this.el.classList.toggle("hidden", !on);
    if (on) this.update();
  }

  update(): void {
    if (!this.view || !this.enabled) return;
    const view = this.view;
    const scrollTop = view.scrollDOM.scrollTop;
    // First visible line/block
    const block = view.lineBlockAtHeight(scrollTop + 4);
    const firstLine = view.state.doc.lineAt(block.from).number;

    // Walk upward collecting lines that open a block scope enclosing firstLine.
    // Simple heuristic: a line that contains '{' increases depth for following lines,
    // and a line that contains '}' decreases. We want the nearest enclosing openers.
    // We'll scan from start to firstLine tracking a stack.
    const stack: { num: number; text: string }[] = [];
    for (let i = 1; i <= firstLine; i++) {
      const line = view.state.doc.line(i);
      const text = line.text;
      // count braces naively (good enough for C++ simple view; ignores strings/comments in edge cases)
      for (let c = 0; c < text.length; c++) {
        const ch = text[c];
        if (ch === "{") {
          // record the line that opens this scope (use its trimmed text)
          const trimmed = text.trim();
          if (trimmed) stack.push({ num: i, text: trimmed });
          else stack.push({ num: i, text: "{" });
        } else if (ch === "}") {
          stack.pop();
        }
      }
    }

    // Show last up to 3 context lines (closest to cursor/viewport top), excluding the first visible line itself
    const ctx = stack.filter((s) => s.num < firstLine).slice(-3);
    this.el.innerHTML = "";
    if (ctx.length === 0) {
      this.el.classList.add("hidden");
      return;
    }
    this.el.classList.remove("hidden");
    ctx.forEach((item, idx) => {
      const row = document.createElement("div");
      row.className = "sticky-scroll-line";
      row.style.paddingLeft = `${10 + idx * 14}px`;
      row.textContent = item.text;
      row.title = `Línea ${item.num}`;
      row.addEventListener("mousedown", (e) => {
        e.preventDefault();
        const v = this.view;
        if (!v) return;
        const line = v.state.doc.line(item.num);
        v.dispatch({ selection: { anchor: line.from }, scrollIntoView: true });
        v.focus();
      });
      this.el.appendChild(row);
    });
  }
}
