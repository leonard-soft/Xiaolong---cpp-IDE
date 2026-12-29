import type { EditorView } from "@codemirror/view";
import { headingSlug, renderMarkdown } from "./markdown";
import { extname } from "./workspace";

export function isMarkdown(path: string): boolean {
  return [".md", ".markdown", ".mdown"].includes(extname(path));
}

type PreviewHost = {
  /** Dirección con la que se puede mostrar una imagen del proyecto. */
  imageUrl(target: string): Promise<string>;
  openFile(target: string): void;
};

/** Vista previa del archivo Markdown activo, al lado del editor y con su mismo desplazamiento. */
export class MarkdownPreview {
  private view: EditorView | null = null;
  private frame = 0;
  /** Las direcciones de las imágenes se conservan para que no parpadeen al escribir. */
  private images = new Map<string, Promise<string>>();
  private readonly onScroll = () => this.sync();

  constructor(private el: HTMLElement, private host: PreviewHost) {}

  /** Muestra el documento de `view`, o se oculta con `null`. */
  attach(view: EditorView | null, path = ""): void {
    this.view?.scrollDOM.removeEventListener("scroll", this.onScroll);
    if (this.el.dataset.path !== path) this.images.clear();
    this.el.dataset.path = path;
    this.view = view;
    this.el.classList.toggle("hidden", !view);
    if (!view) { this.el.replaceChildren(); return; }
    view.scrollDOM.addEventListener("scroll", this.onScroll, { passive: true });
    this.render();
  }

  scheduleRender(): void {
    if (!this.view || this.frame) return;
    this.frame = requestAnimationFrame(() => { this.frame = 0; this.render(); });
  }

  private render(): void {
    if (!this.view) return;
    const article = document.createElement("article");
    article.className = "markdown";
    article.append(renderMarkdown(this.view.state.doc.toString(), {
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
