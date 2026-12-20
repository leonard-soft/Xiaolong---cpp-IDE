import type { EditorView } from "@codemirror/view";

export class Minimap {
  private container: HTMLElement;
  private content: HTMLPreElement;
  private viewportEl: HTMLElement;
  private enabled = false;
  private view: EditorView | null = null;
  private raf = 0;
  private dragging = false;

  // scale: font-size in px for minimap text
  private readonly lineH = 4;

  constructor(container: HTMLElement) {
    this.container = container;
    this.content = container.querySelector<HTMLPreElement>("#minimap-content")!;
    this.viewportEl = container.querySelector<HTMLElement>("#minimap-viewport")!;
    this.bindEvents();
  }

  attach(view: EditorView): void {
    this.view = view;
    this.render();
    this.syncViewport();
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
    this.container.classList.toggle("hidden", !on);
    if (on) {
      this.render();
      this.syncViewport();
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  scheduleSync(): void {
    if (!this.enabled) return;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.syncViewport();
    });
  }

  render(): void {
    if (!this.view) return;
    // Render full document as plain text (simple, fast enough for typical files)
    this.content.textContent = this.view.state.doc.toString();
    this.syncViewport();
  }

  private syncViewport(): void {
    if (!this.view || !this.enabled) return;
    const view = this.view;
    const scrollDom = view.scrollDOM;
    const totalLines = view.state.doc.lines;
    const contentHeight = Math.max(1, totalLines * this.lineH);
    const containerH = this.container.clientHeight;

    // Scale scroll position to minimap space
    const scrollTop = scrollDom.scrollTop;
    const scrollHeight = Math.max(1, scrollDom.scrollHeight);
    const clientHeight = scrollDom.clientHeight;

    // If content taller than container, offset minimap content so viewport stays visible
    let offset = 0;
    if (contentHeight > containerH) {
      const scrollRatio = scrollTop / Math.max(1, scrollHeight - clientHeight);
      offset = scrollRatio * (contentHeight - containerH);
    }
    this.content.style.transform = `translateY(${-offset}px)`;

    // Viewport indicator
    const vpTop = (scrollTop / scrollHeight) * contentHeight - offset;
    const vpHeight = Math.max(20, (clientHeight / scrollHeight) * contentHeight);
    this.viewportEl.style.top = `${Math.max(0, vpTop)}px`;
    this.viewportEl.style.height = `${vpHeight}px`;
  }

  private scrollFromY(clientY: number): void {
    if (!this.view) return;
    const rect = this.container.getBoundingClientRect();
    const y = clientY - rect.top;
    const ratio = Math.min(1, Math.max(0, y / Math.max(1, rect.height)));
    const scrollDom = this.view.scrollDOM;
    const maxScroll = scrollDom.scrollHeight - scrollDom.clientHeight;
    scrollDom.scrollTop = ratio * Math.max(0, maxScroll);
  }

  private bindEvents(): void {
    this.container.addEventListener("mousedown", (e) => {
      if (!this.enabled || !this.view) return;
      e.preventDefault();
      this.dragging = true;
      this.container.classList.add("dragging");
      this.scrollFromY(e.clientY);
    });
    window.addEventListener("mousemove", (e) => {
      if (!this.dragging) return;
      this.scrollFromY(e.clientY);
    });
    window.addEventListener("mouseup", () => {
      if (!this.dragging) return;
      this.dragging = false;
      this.container.classList.remove("dragging");
    });
  }
}
