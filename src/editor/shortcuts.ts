import { icon } from "./icons";

const STORAGE_KEY = "cpp-ide.shortcuts.v1";

/** Atajo de fábrica de cada comando de la paleta que se puede cambiar. */
const DEFAULTS: Record<string, string> = {
  "open-palette": "Ctrl+Shift+P", "open-commands": "F1", "quick-open": "Ctrl+P", "project-search": "Ctrl+Shift+F",
  "open-folder": "Ctrl+O", "save": "Ctrl+S", "new-file": "Ctrl+Alt+N", "new-folder": "Ctrl+Shift+N", "rename-file": "F2",
  "find": "Ctrl+F", "replace": "Ctrl+H", "goto-line": "Ctrl+G", "format": "Shift+Alt+F",
  "task-default": "F5", "debug-start": "F6", "debug-breakpoint": "F9", "debug-condition": "Shift+F9",
  "toggle-terminal": "Ctrl+J", "new-terminal": "", "toggle-build-panel": "Ctrl+`", "git-panel": "Ctrl+Shift+G",
  "agent-toggle": "Ctrl+Shift+A", "agent-ask": "", "agent-fix": "", "file-history": "",
  "split-editor": "Ctrl+\\", "focus-left": "Ctrl+1", "focus-right": "Ctrl+2", "markdown-preview": "Ctrl+Shift+V",
  "lsp-definition": "F12", "lsp-declaration": "Ctrl+Shift+F12", "lsp-implementation": "Alt+F12", "lsp-references": "Shift+F12",
  "lsp-symbols": "Ctrl+T", "document-symbols": "Ctrl+Shift+O", "lsp-rename-symbol": "Ctrl+Shift+R", "lsp-code-actions": "Ctrl+.",
};
/** Funcionan también con el foco en una terminal; el resto son de la shell o del programa que corre en ella. */
const EVERYWHERE = new Set(["open-palette", "open-commands", "toggle-build-panel", "toggle-terminal", "agent-toggle"]);
/** Edición básica y teclas del depurador: cambiarlas dejaría el editor sin ellas. */
const RESERVED = new Set(["Ctrl+C", "Ctrl+V", "Ctrl+X", "Ctrl+Z", "Ctrl+Y", "Ctrl+A", "Ctrl+Shift+Z", "Ctrl+Shift+C", "Shift+F5", "F10", "F11", "Shift+F11"]);

type Command = { id: string; label: string };

/** Combinación pulsada, como `Ctrl+Shift+P`; `null` si solo hay teclas modificadoras. */
function readKey(event: KeyboardEvent): string | null {
  if (["Control", "Shift", "Alt", "Meta", "AltGraph"].includes(event.key) || event.getModifierState("AltGraph")) return null;
  let { key } = event;
  // Con Alt o en una tecla muerta, `key` no es la letra que hay en el teclado.
  if (event.altKey || key === "Dead") key = /^(?:Key|Digit)(.)$/.exec(event.code)?.[1] ?? (event.code === "Backquote" ? "`" : key);
  if (key === " ") key = "Espacio";
  if (key.length === 1) key = key.toUpperCase();
  return [event.ctrlKey || event.metaKey ? "Ctrl" : "", event.shiftKey ? "Shift" : "", event.altKey ? "Alt" : "", key].filter(Boolean).join("+");
}

/** Atajos de los comandos del IDE, que el usuario puede cambiar. */
export class Shortcuts {
  private custom: Record<string, string> = {};
  /** Elementos de la página que mencionan un atajo en su descripción. */
  private titled: { el: HTMLElement; id: string; text: string }[] = [];
  private capturing: { id: string; key: HTMLElement } | null = null;
  private commands: Command[] = [];
  private message = "";

  constructor(private list: HTMLElement) {
    try {
      const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") as Record<string, unknown>;
      for (const [id, key] of Object.entries(raw)) if (id in DEFAULTS && typeof key === "string") this.custom[id] = key;
    } catch { /* datos ilegibles: se usan los de fábrica */ }
    const byKey = new Map(Object.entries(DEFAULTS).map(([id, key]) => [key, id]));
    for (const el of document.querySelectorAll<HTMLElement>("[title]")) {
      const match = /^(.*) \(([^()]+)\)$/.exec(el.title);
      const id = match && byKey.get(match[2]!);
      if (id) this.titled.push({ el, id, text: match[1]! });
    }
    this.refresh();
  }

  keyOf(id: string): string | undefined {
    return this.custom[id] ?? DEFAULTS[id];
  }

  /** `texto (atajo)`, o solo el texto si el comando no tiene. */
  describe(text: string, id: string): string {
    const key = this.keyOf(id);
    return key ? `${text} (${key})` : text;
  }

  /** Comando que corresponde a la tecla y si vale también dentro de una terminal. */
  match(event: KeyboardEvent): { id: string; everywhere: boolean } | null {
    const pressed = readKey(event);
    const id = pressed && Object.keys(DEFAULTS).find((command) => this.keyOf(command) === pressed);
    return id ? { id, everywhere: EVERYWHERE.has(id) } : null;
  }

  private set(id: string, key: string): void {
    if (key === DEFAULTS[id]) delete this.custom[id]; else this.custom[id] = key;
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(this.custom)); } catch { /* sin localStorage solo dura la sesión */ }
    this.refresh();
  }

  private refresh(): void {
    for (const { el, id, text } of this.titled) {
      const named = el.getAttribute("aria-label") === el.title;
      el.title = this.describe(text, id);
      if (named) el.setAttribute("aria-label", el.title);
    }
    for (const el of document.querySelectorAll<HTMLElement>("[data-shortcut]")) {
      const key = this.keyOf(el.dataset.shortcut!);
      el.replaceChildren(...(key ? key.split("+") : []).flatMap((part) => { const kbd = document.createElement("kbd"); kbd.textContent = part; return [kbd, " "]; }));
    }
  }

  // -------------------------
  // Lista para cambiarlos
  // -------------------------

  /** Atiende la tecla si se está eligiendo un atajo nuevo. */
  capture(event: KeyboardEvent): boolean {
    if (!this.capturing) return false;
    event.preventDefault();
    event.stopPropagation();
    const { id } = this.capturing;
    if (event.key === "Escape") { this.stop(); return true; }
    if ((event.key === "Backspace" || event.key === "Delete") && !event.ctrlKey && !event.altKey) { this.set(id, ""); this.stop(); return true; }
    const key = readKey(event);
    if (!key) return true;
    if (!/^(?:Ctrl|Alt|Shift\+Alt)\+|^(?:Shift\+)?F\d+$/.test(key)) { this.stop("Usa Ctrl, Alt o una tecla de función"); return true; }
    if (RESERVED.has(key)) { this.stop(`${key} ya lo usa el editor`); return true; }
    const other = this.commands.find((command) => command.id !== id && this.keyOf(command.id) === key);
    if (other) { this.stop(`${key} ya es de "${other.label}"`); return true; }
    this.set(id, key);
    this.stop();
    return true;
  }

  private stop(message = ""): void {
    const id = this.capturing?.id;
    this.capturing = null;
    this.message = message;
    this.render(this.commands);
    this.list.querySelector<HTMLElement>(`[data-command="${id}"]`)?.focus();
  }

  render(commands: Command[]): void {
    this.commands = commands.filter(({ id }) => id in DEFAULTS);
    const status = document.createElement("p");
    status.className = "shortcut-status";
    status.setAttribute("role", "status");
    status.textContent = this.message;
    this.message = "";
    this.list.replaceChildren(status, ...this.commands.map(({ id, label }) => {
      const row = document.createElement("div");
      row.className = "shortcut-row";
      const change = document.createElement("button");
      change.type = "button";
      change.dataset.command = id;
      change.title = "Cambiar el atajo";
      const text = document.createElement("span");
      text.textContent = label;
      const key = document.createElement("kbd");
      key.textContent = this.keyOf(id) || "Sin atajo";
      change.append(text, key);
      change.addEventListener("click", () => {
        if (this.capturing) this.stop();
        const current = this.list.querySelector<HTMLElement>(`[data-command="${id}"]`)!;
        const kbd = current.querySelector("kbd")!;
        this.capturing = { id, key: kbd };
        current.classList.add("is-capturing");
        kbd.textContent = "Pulsa las teclas";
        this.list.querySelector(".shortcut-status")!.textContent = "Esc cancela, Retroceso lo quita";
        current.focus();
      });
      change.addEventListener("blur", () => { if (this.capturing?.key === key) this.stop(); });
      row.append(change);
      if (id in this.custom) {
        const reset = document.createElement("button");
        reset.type = "button";
        reset.className = "icon-btn";
        reset.append(icon("undo-2"));
        reset.title = DEFAULTS[id] ? `Volver a ${DEFAULTS[id]}` : "Quitar el atajo";
        reset.setAttribute("aria-label", `${reset.title}: ${label}`);
        reset.addEventListener("click", () => {
          const taken = this.commands.find((command) => command.id !== id && DEFAULTS[id] && this.keyOf(command.id) === DEFAULTS[id]);
          if (taken) this.message = `${DEFAULTS[id]} ya es de "${taken.label}"`; else this.set(id, DEFAULTS[id]!);
          this.render(this.commands);
        });
        row.append(reset);
      }
      return row;
    }));
  }
}
