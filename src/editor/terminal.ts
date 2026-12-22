import { Channel, invoke } from "@tauri-apps/api/core";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";

/** Terminal integrada: una shell real del usuario conectada por PTY. */
export class TerminalPanel {
  private term: Terminal | null = null;
  private fitAddon = new FitAddon();
  private session: Promise<number> | null = null;

  constructor(
    private panel: HTMLElement,
    private host: HTMLElement,
    private onStatus: (message: string) => void,
  ) {
    new ResizeObserver(() => this.fit()).observe(host);
  }

  isVisible(): boolean {
    return !this.panel.classList.contains("hidden");
  }

  hide(): void {
    this.panel.classList.add("hidden");
  }

  async show(cwd: string | null): Promise<void> {
    this.panel.classList.remove("hidden");
    const term = this.term ?? this.createTerminal();
    this.fit();
    term.focus();
    if (!this.session) await this.start(cwd);
  }

  async restart(cwd: string | null): Promise<void> {
    this.term?.reset();
    this.session = null;
    await this.show(cwd);
  }

  /** Vuelve a leer los colores del tema activo. */
  refreshTheme(): void {
    if (this.term) this.term.options.theme = this.theme();
  }

  private theme() {
    const styles = getComputedStyle(document.body);
    const color = (name: string) => styles.getPropertyValue(name).trim();
    return {
      background: color("--bg-editor"),
      foreground: color("--text"),
      cursor: color("--accent-bright"),
      selectionBackground: color("--selection"),
    };
  }

  private createTerminal(): Terminal {
    const term = new Terminal({
      fontFamily: '"JetBrains Mono", "Fira Code", ui-monospace, monospace',
      fontSize: 13,
      minimumContrastRatio: 4.5,
      theme: this.theme(),
    });
    term.loadAddon(this.fitAddon);
    term.open(this.host);
    term.onData((text) => this.send("terminal_input", { text }));
    term.onResize(({ cols, rows }) => this.send("terminal_resize", { cols, rows }));
    term.attachCustomKeyEventHandler((event) => {
      if (!event.ctrlKey || !event.shiftKey) return true;
      const key = event.key.toLowerCase();
      if (key === "c") {
        event.preventDefault();
        if (event.type === "keydown" && term.hasSelection()) document.execCommand("copy");
        return false;
      }
      return key !== "v";
    });
    this.term = term;
    return term;
  }

  private send(command: string, args: Record<string, unknown>): void {
    void this.session?.then((id) => invoke(command, { id, ...args })).catch(() => { /* la shell ya terminó */ });
  }

  private fit(): void {
    if (this.term && this.isVisible()) this.fitAddon.fit();
  }

  private async start(cwd: string | null): Promise<void> {
    const term = this.term!;
    const onData = new Channel<ArrayBuffer | null>();
    const session = invoke<number>("terminal_open", { cwd, cols: term.cols, rows: term.rows, onData });
    this.session = session;
    onData.onmessage = (data) => {
      if (this.session !== session) return;
      if (data === null) {
        this.session = null;
        term.write("\r\n[terminal cerrada: pulsa ↻ para abrir otra]\r\n");
        return;
      }
      term.write(new Uint8Array(data), () => this.send("terminal_ack", { bytes: data.byteLength }));
    };
    try {
      await session;
    } catch (err) {
      if (this.session === session) this.session = null;
      this.onStatus(`No se pudo abrir la terminal: ${String(err)}`);
    }
  }
}
