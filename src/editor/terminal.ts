import { Channel, invoke } from "@tauri-apps/api/core";
import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";

/** Abre el PTY con el tamaño dado y devuelve el id de su sesión. */
export type OpenSession = (options: { cols: number; rows: number; onData: Channel<ArrayBuffer | null> }) => Promise<number>;

/** Emulador de terminal conectado a un PTY del backend. */
export class TerminalPanel {
  private term: Terminal | null = null;
  private fitAddon: FitAddon | null = null;
  private loading: Promise<Terminal> | null = null;
  private session: Promise<number> | null = null;

  private observer = new ResizeObserver(() => this.fit());

  constructor(
    private panel: HTMLElement,
    private host: HTMLElement,
    private endMessage = "",
  ) {
    this.observer.observe(host);
  }

  isVisible(): boolean {
    return !this.panel.classList.contains("hidden");
  }

  hide(): void {
    this.panel.classList.add("hidden");
  }

  /** Cierra la sesión y libera el emulador. */
  dispose(): void {
    this.observer.disconnect();
    this.send("terminal_close", {});
    this.session = null;
    void this.loading?.then((term) => term.dispose());
  }

  hasSession(): boolean {
    return this.session !== null;
  }

  show(): void {
    this.panel.classList.remove("hidden");
    void this.load().then(() => this.fit());
  }

  focus(): void {
    void this.load().then((term) => { if (this.isVisible()) term.focus(); });
  }

  write(text: string): void {
    void this.loading?.then((term) => term.write(text));
  }

  /** Muestra el panel y conecta una sesión nueva en lugar de la anterior. */
  async start(open: OpenSession): Promise<number> {
    this.show();
    const term = await this.load();
    this.fit();
    this.send("terminal_close", {});
    term.reset();
    const onData = new Channel<ArrayBuffer | null>();
    const session = open({ cols: term.cols, rows: term.rows, onData });
    this.session = session;
    onData.onmessage = (data) => {
      if (this.session !== session) return;
      if (data === null) {
        this.session = null;
        if (this.endMessage) term.write(`\r\n[${this.endMessage}]\r\n`);
        return;
      }
      term.write(new Uint8Array(data), () => this.send("terminal_ack", { bytes: data.byteLength }));
    };
    try {
      return await session;
    } catch (err) {
      if (this.session === session) this.session = null;
      throw err;
    }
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

  /** El emulador se carga la primera vez que se abre una terminal. */
  private load(): Promise<Terminal> {
    return (this.loading ??= this.createTerminal());
  }

  private async createTerminal(): Promise<Terminal> {
    const [{ Terminal }, { FitAddon }] = await Promise.all([
      import("@xterm/xterm"), import("@xterm/addon-fit"), import("@xterm/xterm/css/xterm.css"),
    ]);
    const term = new Terminal({
      fontFamily: '"JetBrains Mono", "Fira Code", ui-monospace, monospace',
      fontSize: 13,
      minimumContrastRatio: 4.5,
      theme: this.theme(),
    });
    this.fitAddon = new FitAddon();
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
    if (this.term && this.isVisible()) this.fitAddon?.fit();
  }
}
