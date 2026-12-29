import { icon } from "./icons";
import { TerminalPanel, type OpenSession } from "./terminal";

type Tab = { terminal: TerminalPanel; host: HTMLElement; button: HTMLElement };

/** Panel inferior con una o varias terminales. */
export class TerminalTabs {
  private tabs: Tab[] = [];
  private current: Tab | null = null;
  private count = 0;

  constructor(
    private panel: HTMLElement,
    private list: HTMLElement,
    private area: HTMLElement,
    private open: OpenSession,
    private onError: (err: unknown) => void,
    /** Se cerró la última terminal. */
    private onEmpty: () => void,
  ) {
    list.addEventListener("keydown", (event) => {
      const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
      if (!step || !this.current) return;
      event.preventDefault();
      this.select(this.tabs[(this.tabs.indexOf(this.current) + step + this.tabs.length) % this.tabs.length]!);
      this.current.button.querySelector("button")!.focus();
    });
  }

  isVisible(): boolean {
    return !this.panel.classList.contains("hidden");
  }

  hasTabs(): boolean {
    return this.tabs.length > 0;
  }

  show(): void {
    this.panel.classList.remove("hidden");
    if (!this.tabs.length) { void this.add(); return; }
    this.current?.terminal.show();
    this.focus();
  }

  hide(): void {
    this.panel.classList.add("hidden");
  }

  focus(): void {
    this.current?.terminal.focus();
  }

  refreshTheme(): void {
    for (const { terminal } of this.tabs) terminal.refreshTheme();
  }

  async add(): Promise<void> {
    const host = document.createElement("div");
    host.className = "terminal-host";
    host.setAttribute("role", "tabpanel");
    this.area.append(host);
    const name = `Terminal ${++this.count}`;
    host.setAttribute("aria-label", name);

    const button = document.createElement("div");
    button.className = "terminal-tab";
    const label = document.createElement("button");
    label.type = "button";
    label.textContent = name;
    label.setAttribute("role", "tab");
    const close = document.createElement("button");
    close.type = "button";
    close.className = "tab-close";
    close.append(icon("x"));
    close.title = `Cerrar ${name}`;
    close.setAttribute("aria-label", close.title);
    button.append(label, close);
    this.list.append(button);

    const tab: Tab = { host, button, terminal: new TerminalPanel(host, host, "terminal cerrada: usa el botón de reiniciar para abrir otra") };
    label.addEventListener("click", () => { this.select(tab); this.focus(); });
    button.addEventListener("auxclick", (event) => { if (event.button === 1) this.close(tab); });
    close.addEventListener("click", () => this.close(tab));
    this.tabs.push(tab);
    this.select(tab);
    await this.start(tab);
  }

  /** Cambia la terminal visible por una sesión nueva. */
  async restart(): Promise<void> {
    if (this.current) await this.start(this.current); else await this.add();
  }

  private async start(tab: Tab): Promise<void> {
    try {
      await tab.terminal.start(this.open);
      if (tab === this.current) tab.terminal.focus();
    } catch (err) {
      this.onError(err);
    }
  }

  private select(tab: Tab): void {
    this.current = tab;
    for (const other of this.tabs) {
      const label = other.button.querySelector("button")!;
      other.button.classList.toggle("is-active", other === tab);
      label.setAttribute("aria-selected", String(other === tab));
      label.tabIndex = other === tab ? 0 : -1;
      if (other !== tab) other.terminal.hide();
    }
    tab.terminal.show();
  }

  private close(tab: Tab): void {
    const index = this.tabs.indexOf(tab);
    if (index < 0) return;
    this.tabs.splice(index, 1);
    tab.terminal.dispose();
    tab.host.remove();
    tab.button.remove();
    if (tab !== this.current) return;
    this.current = null;
    const next = this.tabs[index] ?? this.tabs[index - 1];
    if (next) { this.select(next); this.focus(); } else { this.count = 0; this.onEmpty(); }
  }
}
