import type { EditorView } from "@codemirror/view";
import { headingSlug, renderMarkdown } from "./markdown";
import { basename } from "./workspace";

type PreviewHost = {
  /** Dirección con la que se puede mostrar una imagen del proyecto. */
  imageUrl(target: string): Promise<string>;
  openFile(target: string): void;
};

/** Vista previa de un archivo Markdown. Si además está en un editor, sigue su desplazamiento. */
export class MarkdownPreview {
  private el: HTMLElement;
  private path: string | null = null;
  private text: () => string = () => "";
  private rendered: string | null = null;
  private view: EditorView | null = null;
  private frame = 0;
  /** Las direcciones de las imágenes se conservan para que no parpadeen al escribir. */
  private images = new Map<string, Promise<string>>();
  private readonly onScroll = () => this.sync();

  constructor(private panel: HTMLElement, private host: PreviewHost) {
    this.el = panel.querySelector<HTMLElement>(".preview-body")!;
  }

  /** Muestra el texto de `path`; `view` es el editor que lo tiene abierto, si lo hay. */
  show(path: string, text: () => string, view: EditorView | null): void {
    if (this.path !== path) {
      this.images.clear();
      this.rendered = null;
      this.el.scrollTop = 0;
      const title = this.panel.querySelector<HTMLElement>(".pane-title")!;
      title.textContent = `Vista previa: ${basename(path)}`;
      title.title = path;
    }
    this.path = path;
    this.text = text;
    this.setView(view);
    this.panel.classList.remove("hidden");
    this.scheduleRender();
  }

  hide(): void {
    this.path = null;
    this.setView(null);
    this.panel.classList.add("hidden");
    this.el.replaceChildren();
  }

  private setView(view: EditorView | null): void {
    if (view === this.view) return;
    this.view?.scrollDOM.removeEventListener("scroll", this.onScroll);
    this.view = view;
    view?.scrollDOM.addEventListener("scroll", this.onScroll, { passive: true });
  }

  scheduleRender(): void {
    if (!this.path || this.frame) return;
    this.frame = requestAnimationFrame(() => { this.frame = 0; this.render(); });
  }

  private render(): void {
    const text = this.text();
    if (!this.path || text === this.rendered) return;
    this.rendered = text;
    const article = document.createElement("article");
    article.className = "markdown";
    article.append(renderMarkdown(text, {
      lines: true,
      localImage: (target, img) => {
        let url = this.images.get(target);
        if (!url) this.images.set(target, url = this.host.imageUrl(target));
        void url.then((src) => { img.src = src; }, () => { img.replaceWith(img.alt || target); });
      },
      openLink: (target) => {
        if (!target.startsWith("#")) { this.host.openFile(target); return; }
        const slug = headingSlug(decodeURIComponent(target.slice(1)));
        [...this.el.querySelectorAll<HTMLElement>("[data-slug]")].find((heading) => heading.dataset.slug === slug)?.scrollIntoView();
      },
    }));
    const { scrollTop } = this.el;
    this.el.replaceChildren(article);
    this.el.scrollTop = scrollTop;
  }

  /** Coloca arriba el bloque que corresponde a la primera línea visible del editor. */
  private sync(): void {
    if (!this.view) return;
    const { scrollTop, scrollHeight, clientHeight } = this.view.scrollDOM;
    if (scrollTop + clientHeight >= scrollHeight - 2 && scrollTop > 0) { this.el.scrollTop = this.el.scrollHeight; return; }
    const block = this.view.lineBlockAtHeight(scrollTop);
    const line = this.view.state.doc.lineAt(block.from).number + (scrollTop - block.top) / Math.max(1, block.height);
    const blocks = [...this.el.querySelectorAll<HTMLElement>("[data-line]")];
    const after = blocks.findIndex((el) => Number(el.dataset.line) > line);
    const index = (after < 0 ? blocks.length : after) - 1;
    if (index < 0 || line <= 1) { this.el.scrollTop = 0; return; }
    const current = blocks[index]!;
    const next = blocks[index + 1];
    const from = Number(current.dataset.line);
    const to = next ? Number(next.dataset.line) : this.view.state.doc.lines + 1;
    const height = (next?.offsetTop ?? current.offsetTop + current.offsetHeight) - current.offsetTop;
    this.el.scrollTop = current.offsetTop + height * Math.min(1, (line - from) / Math.max(1, to - from)) - 16;
  }
}
