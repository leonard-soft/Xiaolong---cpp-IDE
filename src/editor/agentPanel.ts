import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  AgentAuthError, connectAgent, rememberLogin, type AgentCommand, type AgentConnection, type AgentEvent,
  type AgentInfo, type AgentOption, type AgentRequest, type ToolDiff, type ToolKind, type ToolUpdate,
} from "./agentClient";
import { icon, type IconName } from "./icons";
import { lineDiff } from "./lineDiff";
import { renderMarkdown } from "./markdown";
import { relativePath } from "./projectSearch";
import { TerminalPanel } from "./terminal";
import { timeAgo } from "./time";
import { basename } from "./workspace";

/** Archivo activo y, si hay, el tramo seleccionado. */
export type EditorContext = { path: string; selection: { from: number; to: number; text: string } | null };

type AgentHost = {
  root(): string | null;
  context(): EditorContext | null;
  projectFiles(): Promise<string[]>;
  unsavedFiles(): string[];
  openFile(path: string): void;
  insertCode(code: string): void;
  openFolder(): void;
  setStatus(message: string): void;
  /** El agente pudo cambiar archivos del proyecto. */
  onFilesChanged(): Promise<void>;
  onVisibility(visible: boolean): void;
};

type ToolRow = { el: HTMLDetailsElement; tool: ToolUpdate };
type Turn = {
  body: HTMLElement;
  startedAt: number;
  tools: Map<string, ToolRow>;
  plan: HTMLElement | null;
  /** Bloque de texto o de razonamiento que aún está creciendo. */
  open: { block: TextBlock; el: HTMLElement } | null;
  saved: SavedTurn;
};
type TextBlock = { kind: "text" | "thought"; text: string };
type PlanBlock = { kind: "plan"; entries: { text: string; status: string }[] };
type SavedTurn = { question: string; context?: string; note?: string; blocks: (TextBlock | PlanBlock | { kind: "tool"; tool: ToolUpdate })[] };
type SavedConversation = { id: string; root: string; agent: string; title: string; updated: number; session: string; turns: SavedTurn[] };
type SavedSummary = Pick<SavedConversation, "id" | "agent" | "title" | "updated">;
type Conversation = {
  id: string;
  agent: AgentInfo;
  root: string;
  connection: AgentConnection | null;
  ready: Promise<void> | null;
  starting: boolean;
  log: HTMLElement;
  turn: Turn | null;
  cancelled: boolean;
  options: AgentOption[];
  commands: AgentCommand[];
  requests: Map<string, HTMLElement>;
  /** Sesión del agente, vacía hasta que la comunica. */
  session: string;
  turns: SavedTurn[];
};
type Suggestion = { label: string; detail: string; insert: string };

const AGENT_KEY = "cpp-ide.agent.v1";
const MODELS_KEY = "cpp-ide.agent-models.v1";
const MAX_SELECTION = 20_000;
const MAX_OUTPUT = 20_000;
const MAX_DIFF_LINES = 400;
/** Al guardar una conversación se recortan las salidas y los cambios enormes. */
const MAX_SAVED_OUTPUT = 4_000;
const MAX_SAVED_DIFF = 40_000;
const MAX_SAVED_TURNS = 100;
const MAX_RECENT = 6;
const TOOL_ICONS: Record<ToolKind, IconName> = { read: "file", edit: "pencil", execute: "terminal", search: "search", fetch: "globe", other: "hammer" };
/** Agentes que se sugieren cuando no están instalados. */
const SUGGESTED = ["claude", "opencode", "kimi", "codex", "gemini", "cursor", "copilot"];

function make<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

function button(label: string, className: string, run: () => void): HTMLButtonElement {
  const el = make("button", className, label);
  el.type = "button";
  el.addEventListener("click", run);
  return el;
}

function readStored<T>(key: string, fallback: T): T {
  try { return (JSON.parse(localStorage.getItem(key) ?? "null") as T) ?? fallback; } catch { return fallback; }
}

function store(key: string, value: unknown): void {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* sin localStorage solo dura la sesión */ }
}

/** Copia de una respuesta sin las salidas y los cambios que ocuparían demasiado. */
function compactTurn(turn: SavedTurn): SavedTurn {
  return {
    ...turn,
    blocks: turn.blocks.map((block) => {
      if (block.kind !== "tool") return block;
      const { output, diffs, ...tool } = block.tool;
      const size = (diffs ?? []).reduce((total, diff) => total + diff.before.length + diff.after.length, 0);
      return { kind: "tool", tool: { ...tool, output: output?.slice(0, MAX_SAVED_OUTPUT), diffs: size > MAX_SAVED_DIFF ? undefined : diffs } };
    }),
  };
}

/** Panel para conversar con los agentes de IA instalados en el equipo. */
export class AgentPanel {
  private agents: AgentInfo[] = [];
  private current: AgentInfo | null = null;
  private conversations = new Map<string, Conversation>();
  private terminals = new Map<string, TerminalPanel>();
  private mode: "home" | "chat" | "terminal" = "home";
  private useContext = true;
  private suggestions: Suggestion[] = [];
  private suggestionIndex = 0;
  private suggestionQuery = 0;
  private painting = new Set<Conversation>();
  private clock = 0;

  private select = this.find<HTMLSelectElement>("#agent-select");
  private home = this.find<HTMLElement>("#agent-home");
  private chat = this.find<HTMLElement>("#agent-chat");
  private terminalArea = this.find<HTMLElement>("#agent-terminals");
  private scroller = this.find<HTMLElement>("#agent-scroller");
  private input = this.find<HTMLTextAreaElement>("#agent-input");
  private note = this.find<HTMLElement>("#agent-note");
  private contextButton = this.find<HTMLButtonElement>("#agent-context");
  private optionsEl = this.find<HTMLElement>("#agent-options");
  private menu = this.find<HTMLElement>("#agent-menu");
  private sendButton = this.find<HTMLButtonElement>("#btn-agent-send");
  private stopButton = this.find<HTMLButtonElement>("#btn-agent-stop");
  private newButton = this.find<HTMLButtonElement>("#btn-agent-new");
  private terminalButton = this.find<HTMLButtonElement>("#btn-agent-terminal");

  constructor(private panel: HTMLElement, private host: AgentHost) {
    this.select.addEventListener("change", () => {
      const agent = this.agents.find(({ id }) => id === this.select.value);
      if (agent) this.choose(agent); else this.showHome();
    });
    this.newButton.addEventListener("click", () => this.startOver());
    this.terminalButton.addEventListener("click", () => {
      if (!this.current) return;
      if (this.mode === "terminal" && this.current.protocol) this.showChat(); else void this.showTerminal(false);
    });
    this.find("#btn-agent-close").addEventListener("click", () => this.hide());
    this.find("#agent-form").addEventListener("submit", (event) => { event.preventDefault(); void this.submit(); });
    this.stopButton.addEventListener("click", () => this.stop());
    this.contextButton.addEventListener("click", () => { this.useContext = !this.useContext; this.refreshContext(); });
    this.input.addEventListener("focus", () => { this.refreshContext(); void this.prepare(); });
    this.input.addEventListener("input", () => { this.resizeInput(); void this.suggest(); });
    this.input.addEventListener("blur", () => this.closeMenu());
    this.input.addEventListener("keydown", (event) => this.onKey(event));
  }

  private find<T extends HTMLElement>(selector: string): T {
    return document.querySelector<T>(selector)!;
  }

  isVisible(): boolean {
    return !this.panel.classList.contains("hidden");
  }

  toggle(): void {
    if (this.isVisible()) this.hide(); else void this.show();
  }

  async show(focus = true): Promise<void> {
    if (!this.isVisible()) {
      this.panel.classList.remove("hidden");
      this.host.onVisibility(true);
      await this.detect();
    }
    if (focus) this.focus();
  }

  hide(): void {
    this.panel.classList.add("hidden");
    this.host.onVisibility(false);
  }

  /** Abre el chat con el tramo seleccionado listo para preguntar por él. */
  ask(): void {
    this.useContext = true;
    void this.show();
    this.refreshContext();
  }

  /** Abre el chat y envía `text`; si no hay agente elegido o está ocupado, lo deja escrito. */
  async send(text: string): Promise<void> {
    await this.show(false);
    if (this.current?.protocol && this.host.root()) { this.mode = "chat"; this.render(); }
    if (this.mode === "chat" && this.host.root() && !this.conversation()?.turn) { await this.submit(text, false); return; }
    this.input.value = text;
    this.resizeInput();
    this.host.setStatus(this.mode === "chat" ? "El agente está ocupado: el mensaje queda escrito para después" : "Elige un agente y envía el mensaje");
  }

  refreshTheme(): void {
    for (const terminal of this.terminals.values()) terminal.refreshTheme();
  }

  /** Las conversaciones son de una carpeta: al abrir otra se cierran. */
  onWorkspaceChanged(): void {
    const root = this.host.root();
    for (const [id, conversation] of this.conversations) {
      if (conversation.root === root) continue;
      conversation.connection?.close();
      conversation.log.remove();
      this.conversations.delete(id);
    }
    if (this.isVisible()) this.render();
  }

  private focus(): void {
    if (this.mode === "chat") this.input.focus();
    else if (this.mode === "terminal" && this.current) this.terminals.get(this.current.id)?.focus();
  }

  // -------------------------
  // Agentes instalados
  // -------------------------

  private async detect(): Promise<void> {
    try {
      this.agents = await invoke<AgentInfo[]>("agents_list");
    } catch (err) {
      this.host.setStatus(`No se pudieron buscar los agentes: ${String(err)}`);
      return;
    }
    const installed = this.installed();
    this.current = installed.find(({ id }) => id === (this.current?.id ?? readStored(AGENT_KEY, ""))) ?? null;
    if (this.current && this.mode === "home") this.mode = this.current.protocol ? "chat" : "home";
    this.select.replaceChildren(
      ...installed.map(({ id, name }) => new Option(name, id)),
      new Option("Agentes de IA", ""),
    );
    this.render();
  }

  private installed(): AgentInfo[] {
    return this.agents.filter(({ path }) => path !== null);
  }

  private choose(agent: AgentInfo): void {
    this.current = agent;
    store(AGENT_KEY, agent.id);
    if (!agent.protocol) { void this.showTerminal(false); return; }
    this.showChat();
  }

  private showHome(): void {
    this.mode = "home";
    this.render();
  }

  private showChat(): void {
    this.mode = "chat";
    this.render();
    this.input.focus();
  }

  private render(): void {
    const agent = this.mode === "home" ? null : this.current;
    this.select.value = agent?.id ?? "";
    const all = this.select.querySelector<HTMLOptionElement>('option[value=""]');
    if (all) all.textContent = agent ? "Ver todos los agentes" : "Agentes de IA";
    this.home.classList.toggle("hidden", this.mode !== "home");
    this.chat.classList.toggle("hidden", this.mode !== "chat");
    this.terminalArea.classList.toggle("hidden", this.mode !== "terminal");
    this.newButton.classList.toggle("hidden", this.mode !== "chat");
    this.terminalButton.classList.toggle("hidden", !agent);
    this.terminalButton.setAttribute("aria-pressed", String(this.mode === "terminal"));
    this.terminalButton.title = this.mode === "terminal" && agent?.protocol ? "Volver al chat" : `Abrir ${agent?.name ?? "el agente"} en la terminal`;
    if (this.mode === "home") this.renderHome();
    if (this.mode === "chat") this.renderChat();
  }

  private renderHome(): void {
    const installed = this.installed();
    const missing = this.agents.filter(({ id, path }) => path === null && SUGGESTED.includes(id));
    const parts: HTMLElement[] = [
      make("h2", "agent-title", installed.length ? "Elige un agente" : "No hay agentes instalados"),
      make("p", "agent-lead", installed.length
        ? "Trabajan con tu cuenta y sobre la carpeta abierta"
        : "Instala uno y vuelve a buscar. El IDE usa tu cuenta y no guarda ninguna clave."),
    ];
    if (installed.length) {
      const list = make("div", "agent-list");
      for (const agent of installed) {
        const row = button("", "agent-row", () => this.choose(agent));
        row.append(make("span", "agent-row-name", agent.name), make("span", "agent-row-detail", agent.protocol ? "Chat y terminal" : "Terminal"));
        row.title = agent.path!;
        list.append(row);
      }
      parts.push(list);
    }
    if (missing.length) {
      parts.push(make("h3", "agent-subtitle", "Sin instalar"));
      const list = make("div", "agent-list");
      for (const agent of missing) {
        const row = button("", "agent-row is-missing", () => void openUrl(agent.site));
        row.append(make("span", "agent-row-name", agent.name), make("span", "agent-row-detail", "Cómo instalarlo"));
        list.append(row);
      }
      parts.push(list);
    }
    parts.push(button("Buscar otra vez", "btn btn-small agent-rescan", () => void this.detect()));
    this.home.replaceChildren(...parts);
  }

  // -------------------------
  // Conversación
  // -------------------------

  private conversation(): Conversation | null {
    const root = this.host.root();
    if (!this.current || !root) return null;
    let conversation = this.conversations.get(this.current.id);
    if (!conversation) {
      conversation = this.createConversation(this.current, root);
      this.conversations.set(this.current.id, conversation);
    }
    return conversation;
  }

  private createConversation(agent: AgentInfo, root: string): Conversation {
    return {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
      agent, root, connection: null, ready: null, starting: false, log: make("div", "agent-log"), turn: null,
      cancelled: false, options: [], commands: [], requests: new Map(), session: "", turns: [],
    };
  }

  private isShown(conversation: Conversation): boolean {
    return this.mode === "chat" && this.current?.id === conversation.agent.id;
  }

  private renderChat(): void {
    const conversation = this.conversation();
    this.find("#agent-form").classList.toggle("hidden", !conversation);
    if (!conversation) {
      const empty = make("div", "agent-empty");
      empty.append(make("p", "", "Abre una carpeta para que el agente sepa en qué proyecto trabajar"), button("Abrir carpeta", "btn", () => this.host.openFolder()));
      this.scroller.replaceChildren(empty);
      return;
    }
    if (!conversation.log.childElementCount) this.renderEmpty(conversation);
    this.scroller.replaceChildren(conversation.log);
    this.scroller.scrollTop = this.scroller.scrollHeight;
    this.input.placeholder = `Escribe a ${conversation.agent.name}`;
    this.renderOptions(conversation);
    this.refreshRunning(conversation);
    this.refreshContext();
  }

  private renderEmpty(conversation: Conversation): void {
    const empty = make("div", "agent-empty");
    const ideas = make("div", "agent-ideas");
    for (const idea of ["Explica cómo está organizado este proyecto", "Busca errores en el archivo abierto", "Escribe pruebas para el código seleccionado"]) {
      ideas.append(button(idea, "agent-idea", () => { this.input.value = idea; this.resizeInput(); this.input.focus(); }));
    }
    empty.append(make("p", "", `${conversation.agent.name} puede leer y cambiar los archivos de ${basename(conversation.root)}`), ideas);
    conversation.log.replaceChildren(empty);
    void this.renderRecent(conversation, empty);
  }

  // -------------------------
  // Conversaciones guardadas
  // -------------------------

  private async renderRecent(conversation: Conversation, empty: HTMLElement): Promise<void> {
    const saved = await invoke<SavedSummary[]>("conversation_list", { root: conversation.root }).catch(() => []);
    if (!saved.length || !empty.isConnected) return;
    const list = make("div", "agent-list");
    list.append(...saved.slice(0, MAX_RECENT).map((summary) => {
      const row = make("div", "agent-recent");
      const open = button("", "agent-row", () => void this.openSaved(summary.id));
      const agent = this.agents.find(({ id }) => id === summary.agent)?.name ?? summary.agent;
      open.append(make("span", "agent-row-name", summary.title), make("span", "agent-row-detail", `${agent}, ${timeAgo(summary.updated)}`));
      open.title = summary.title;
      const remove = button("", "icon-btn", () => {
        void invoke("conversation_delete", { id: summary.id }).then(() => row.remove(), (err: unknown) => this.host.setStatus(`No se pudo borrar: ${String(err)}`));
      });
      remove.append(icon("x"));
      remove.title = "Borrar esta conversación";
      remove.setAttribute("aria-label", `Borrar la conversación: ${summary.title}`);
      row.append(open, remove);
      return row;
    }));
    empty.append(make("h3", "agent-subtitle", "Conversaciones anteriores"), list);
  }

  private async openSaved(id: string): Promise<void> {
    let saved: SavedConversation;
    try {
      saved = await invoke<SavedConversation>("conversation_read", { id });
    } catch (err) {
      this.host.setStatus(String(err));
      return;
    }
    const agent = this.installed().find((known) => known.id === saved.agent && known.protocol);
    if (!agent) { this.host.setStatus("El agente de esa conversación ya no está instalado"); return; }
    if (this.host.root() !== saved.root) return;
    const previous = this.conversations.get(agent.id);
    if (previous?.turn) { this.host.setStatus(`${agent.name} todavía está respondiendo en otra conversación`); return; }
    previous?.connection?.close();
    const conversation = { ...this.createConversation(agent, saved.root), id: saved.id, session: saved.session, turns: saved.turns };
    for (const turn of saved.turns) this.replay(conversation, turn);
    this.conversations.set(agent.id, conversation);
    this.choose(agent);
  }

  private replay(conversation: Conversation, saved: SavedTurn): void {
    const { el, turn } = this.createTurn(saved.question, saved.context);
    for (const block of saved.blocks) {
      if (block.kind === "tool") this.updateTool(conversation, turn, block.tool, false);
      else if (block.kind === "plan") this.updatePlan(turn, block.entries);
      else this.paintBlock(conversation, block, this.openBlock(turn, block.kind));
    }
    this.finishTools(turn, true);
    if (saved.note) el.append(make("p", "agent-progress", saved.note));
    this.appendChanges(el, turn, conversation);
    conversation.log.append(el);
  }

  private async save(conversation: Conversation): Promise<void> {
    // Sin sesión, el agente no llegó a contestar.
    if (!conversation.session || !conversation.turns.length) return;
    const saved: SavedConversation = {
      id: conversation.id, root: conversation.root, agent: conversation.agent.id, session: conversation.session, updated: Date.now(),
      title: conversation.turns[0]!.question.split("\n").filter((line) => line && !line.startsWith("```")).slice(0, 2).join(" ").slice(0, 120), turns: conversation.turns.slice(-MAX_SAVED_TURNS).map(compactTurn),
    };
    try {
      await invoke("conversation_save", { conversation: saved });
    } catch (err) {
      this.host.setStatus(`No se pudo guardar la conversación: ${String(err)}`);
    }
  }

  private startOver(): void {
    const conversation = this.conversation();
    if (!conversation) return;
    conversation.connection?.close();
    this.conversations.delete(conversation.agent.id);
    this.render();
    this.input.focus();
  }

  private connect(conversation: Conversation): Promise<void> {
    if (conversation.ready) return conversation.ready;
    const connection = connectAgent(conversation.agent, conversation.root, (event) => {
      if (conversation.connection === connection) this.onEvent(conversation, event);
    });
    conversation.connection = connection;
    conversation.starting = true;
    const ready = (async () => {
      const resumed = await connection.start(conversation.session || undefined);
      if (!resumed && conversation.turns.length) conversation.log.append(make("p", "agent-progress", `${conversation.agent.name} ya no conserva esta conversación: no recordará lo anterior`));
      const model = conversation.options.find(({ category }) => category === "model");
      const saved = readStored<Record<string, string>>(MODELS_KEY, {})[conversation.agent.id];
      if (model && saved && saved !== model.value && model.choices.some(({ value }) => value === saved)) await connection.setOption(model.id, saved);
    })();
    conversation.ready = ready;
    ready.catch(() => this.disconnect(conversation, connection)).finally(() => {
      conversation.starting = false;
      if (this.isShown(conversation)) this.refreshContext();
    });
    return ready;
  }

  private disconnect(conversation: Conversation, connection: AgentConnection): void {
    if (conversation.connection !== connection) return;
    connection.close();
    conversation.connection = null;
    conversation.ready = null;
  }

  /** Arranca el agente al ir a escribir para que el modelo y los comandos ya estén listos. */
  private async prepare(): Promise<void> {
    const conversation = this.conversation();
    if (!conversation || conversation.ready) return;
    try {
      const ready = this.connect(conversation);
      this.refreshContext();
      await ready;
    } catch (err) {
      this.showError(conversation, conversation.log, err);
    }
  }

  private createTurn(question: string, context = ""): { el: HTMLElement; turn: Turn } {
    const el = make("section", "agent-turn");
    const asked = make("div", "agent-question");
    asked.append(make("p", "", question));
    if (context) asked.append(make("span", "agent-question-context", context));
    const body = make("div", "agent-answer");
    el.append(asked, body);
    const saved: SavedTurn = { question, blocks: [] };
    if (context) saved.context = context;
    return { el, turn: { body, startedAt: Date.now(), tools: new Map(), plan: null, open: null, saved } };
  }

  private async submit(text = this.input.value.trim(), useContext = this.useContext): Promise<void> {
    const conversation = this.conversation();
    if (!conversation || conversation.turn || !text) return;
    this.closeMenu();
    if (text === this.input.value.trim()) this.input.value = "";
    this.resizeInput();

    const context = useContext && !text.startsWith("/") ? this.host.context() : null;
    conversation.log.querySelector(".agent-empty")?.remove();
    for (const old of conversation.log.querySelectorAll(":scope > .agent-error")) old.remove();
    const { el, turn } = this.createTurn(text, context ? this.contextLabel(context) : "");
    const progress = make("p", "agent-progress", "Trabajando");
    el.append(progress);
    conversation.log.append(el);
    conversation.turn = turn;
    conversation.cancelled = false;
    this.refreshRunning(conversation);
    this.scroller.scrollTop = this.scroller.scrollHeight;

    let error: unknown = null;
    try {
      await this.connect(conversation);
      await conversation.connection!.prompt(this.withContext(text, context));
    } catch (err) {
      error = err;
    }
    this.paint(conversation);
    conversation.turn = null;
    progress.remove();
    this.finishTools(turn, error !== null || conversation.cancelled);
    const seconds = Math.max(1, Math.round((Date.now() - turn.startedAt) / 1000));
    if (conversation.cancelled) {
      turn.saved.note = `Detenido a los ${seconds} s`;
      el.append(make("p", "agent-progress", turn.saved.note));
    }
    else if (error) this.showError(conversation, el, error, text);
    this.appendChanges(el, turn, conversation);
    if (error === null || turn.saved.blocks.length) {
      conversation.turns.push(turn.saved);
      void this.save(conversation);
    }
    this.refreshRunning(conversation);
    if (this.isShown(conversation)) this.keepBottom();
    else this.host.setStatus(`${conversation.agent.name} terminó de responder`);
    await this.host.onFilesChanged();
  }

  private stop(): void {
    const conversation = this.conversation();
    if (!conversation?.turn) return;
    conversation.cancelled = true;
    conversation.connection?.cancel();
  }

  private withContext(text: string, context: EditorContext | null): string {
    if (!context) return text;
    const path = relativePath(context.path, this.host.root()!);
    if (!context.selection) return `[Contexto del IDE: el archivo abierto es ${path}]\n\n${text}`;
    const { from, to, text: code } = context.selection;
    const fence = "`".repeat(Math.max(3, ...[...code.matchAll(/`+/g)].map(([run]) => run.length + 1)));
    return `[Contexto del IDE: en ${path} están seleccionadas las líneas ${from} a ${to}]\n${fence}\n${code.slice(0, MAX_SELECTION)}\n${fence}\n\n${text}`;
  }

  private contextLabel({ path, selection }: EditorContext): string {
    if (!selection) return basename(path);
    return `${basename(path)}, ${selection.from === selection.to ? `línea ${selection.from}` : `líneas ${selection.from} a ${selection.to}`}`;
  }

  refreshContext(): void {
    if (this.mode !== "chat" || !this.isVisible()) return;
    const context = this.host.context();
    this.contextButton.classList.toggle("hidden", !context);
    if (context) {
      this.contextButton.querySelector("span")!.textContent = this.contextLabel(context);
      this.contextButton.setAttribute("aria-pressed", String(this.useContext));
      this.contextButton.title = this.useContext ? "Se envía como contexto; pulsa para no incluirlo" : "Pulsa para enviarlo como contexto";
    }
    const conversation = this.conversation();
    if (conversation?.starting) { this.setNote(`Iniciando ${conversation.agent.name}`); return; }
    const unsaved = this.host.unsavedFiles();
    this.setNote(!unsaved.length ? "" : unsaved.length === 1
      ? `${basename(unsaved[0]!)} tiene cambios sin guardar; el agente leerá la versión guardada`
      : `Hay ${unsaved.length} archivos sin guardar; el agente leerá las versiones guardadas`);
  }

  private setNote(text: string): void {
    this.note.textContent = text;
  }

  private refreshRunning(conversation: Conversation): void {
    if (!this.isShown(conversation)) return;
    const running = conversation.turn !== null;
    this.sendButton.classList.toggle("hidden", running);
    this.stopButton.classList.toggle("hidden", !running);
    window.clearInterval(this.clock);
    if (!running) return;
    const tick = () => {
      const progress = conversation.log.querySelector<HTMLElement>(".agent-turn:last-child > .agent-progress");
      if (!progress || !conversation.turn) return;
      const seconds = Math.round((Date.now() - conversation.turn.startedAt) / 1000);
      progress.textContent = conversation.requests.size ? "Esperando tu respuesta" : seconds < 3 ? "Trabajando" : `Trabajando, ${seconds} s`;
    };
    tick();
    this.clock = window.setInterval(tick, 1000);
  }

  private renderOptions(conversation: Conversation): void {
    if (!this.isShown(conversation)) return;
    this.optionsEl.replaceChildren(...conversation.options.filter(({ choices }) => choices.length > 1).map((option) => {
      const select = make("select", "agent-option");
      select.append(...option.choices.map(({ value, name }) => new Option(name, value)));
      select.value = option.value;
      select.title = option.name;
      select.setAttribute("aria-label", option.name);
      select.addEventListener("change", () => {
        const { value } = select;
        void conversation.connection?.setOption(option.id, value).then(() => {
          if (option.category === "model") store(MODELS_KEY, { ...readStored(MODELS_KEY, {}), [conversation.agent.id]: value });
        }, (err: unknown) => {
          this.host.setStatus(`No se pudo cambiar: ${err instanceof Error ? err.message : String(err)}`);
          this.renderOptions(conversation);
        });
      });
      return select;
    }));
  }

  // -------------------------
  // Lo que hace el agente
  // -------------------------

  private onEvent(conversation: Conversation, event: AgentEvent): void {
    switch (event.type) {
      case "options": conversation.options = event.options; this.renderOptions(conversation); return;
      case "session": conversation.session = event.id; return;
      case "commands": conversation.commands = event.commands; return;
      case "exit":
        for (const el of conversation.requests.values()) el.remove();
        conversation.requests.clear();
        conversation.connection = null;
        conversation.ready = null;
        if (!conversation.turn) conversation.log.append(make("p", "agent-progress", "La sesión terminó. Tu próximo mensaje la retomará"));
        return;
      case "request-closed":
        conversation.requests.get(event.id)?.remove();
        conversation.requests.delete(event.id);
        this.refreshRunning(conversation);
        return;
    }
    const { turn } = conversation;
    if (!turn) return;
    switch (event.type) {
      case "text": case "thought":
        if (turn.open?.block.kind !== event.type) {
          this.paint(conversation);
          turn.open = { block: { kind: event.type, text: "" }, el: this.openBlock(turn, event.type) };
          turn.saved.blocks.push(turn.open.block);
        }
        turn.open.block.text += event.text;
        this.schedulePaint(conversation);
        break;
      case "tool": this.paint(conversation); turn.open = null; this.updateTool(conversation, turn, event.tool); break;
      case "plan": this.updatePlan(turn, event.entries); break;
      case "request": {
        this.paint(conversation);
        const el = this.requestCard(event.request);
        conversation.requests.set(event.request.id, el);
        turn.body.append(el);
        this.refreshRunning(conversation);
        if (!this.isShown(conversation) || !this.isVisible()) this.host.setStatus(`${conversation.agent.name} espera tu respuesta`);
        break;
      }
    }
    if (this.isShown(conversation)) this.keepBottom();
  }

  private openBlock(turn: Turn, kind: "text" | "thought"): HTMLElement {
    const content = make("div", "markdown agent-text");
    if (kind === "text") { turn.body.append(content); return content; }
    const details = make("details", "agent-thought");
    const summary = make("summary");
    summary.title = "Razonamiento";
    summary.append(icon("chevron-right"), make("span", "agent-tool-title", "Razonamiento"));
    details.append(summary, content);
    turn.body.append(details);
    return content;
  }

  private schedulePaint(conversation: Conversation): void {
    if (this.painting.has(conversation)) return;
    this.painting.add(conversation);
    requestAnimationFrame(() => { if (this.painting.has(conversation)) this.paint(conversation); });
  }

  private paint(conversation: Conversation): void {
    this.painting.delete(conversation);
    const open = conversation.turn?.open;
    if (!open) return;
    const pinned = this.atBottom();
    this.paintBlock(conversation, open.block, open.el);
    if (pinned && this.isShown(conversation)) this.scroller.scrollTop = this.scroller.scrollHeight;
  }

  private paintBlock(conversation: Conversation, { kind, text }: TextBlock, el: HTMLElement): void {
    if (kind === "thought") {
      const first = text.trim().split("\n")[0]!.replace(/[*_`#]/g, "").slice(0, 120);
      if (first) el.previousElementSibling!.querySelector("span")!.textContent = first;
    }
    el.replaceChildren(renderMarkdown(text, {
      insertCode: (code) => this.host.insertCode(code),
      openLink: (target) => this.openPath(target, conversation.root),
    }));
  }

  private atBottom(): boolean {
    return this.scroller.scrollHeight - this.scroller.scrollTop - this.scroller.clientHeight < 80;
  }

  /** Sigue la respuesta salvo que el usuario haya subido a leer. */
  private keepBottom(): void {
    if (this.scroller.scrollHeight - this.scroller.scrollTop - this.scroller.clientHeight < 240) this.scroller.scrollTop = this.scroller.scrollHeight;
  }

  private openPath(target: string, root: string): void {
    const path = target.replace(/#L?\d.*$/, "").replace(/:\d+(-\d+)?$/, "");
    if (!path || path.startsWith("#")) return;
    this.host.openFile(/^(\/|[A-Za-z]:[\\/])/.test(path) ? path : `${root}/${path}`);
  }

  private updateTool(conversation: Conversation, turn: Turn, update: ToolUpdate, live = true): void {
    let row = turn.tools.get(update.id);
    if (!row) {
      row = { el: make("details", "agent-tool"), tool: { id: update.id, status: "running" } };
      turn.tools.set(update.id, row);
      turn.saved.blocks.push({ kind: "tool", tool: row.tool });
      turn.body.append(row.el);
    }
    const before = row.tool.status;
    Object.assign(row.tool, Object.fromEntries(Object.entries(update).filter(([, value]) => value !== undefined)));
    this.renderTool(row, conversation.root);
    if (live && row.tool.status === "done" && before !== "done" && (row.tool.kind === "edit" || row.tool.kind === "execute")) void this.host.onFilesChanged();
  }

  private renderTool({ el, tool }: ToolRow, root: string): void {
    const summary = make("summary");
    summary.append(icon(TOOL_ICONS[tool.kind ?? "other"]));
    const path = tool.path && tool.kind !== "execute" ? relativePath(tool.path, root) : "";
    const title = tool.title ?? "Herramienta";
    summary.append(make("span", "agent-tool-title", path && !title.includes(path) && !title.includes(basename(path)) ? `${title} ${path}` : title.replace(`${root}/`, "")));
    const counts = this.countLines(tool.diffs);
    if (counts.added || counts.removed) summary.append(this.countsEl(counts));
    if (tool.status !== "done") summary.append(make("span", `agent-tool-status is-${tool.status}`, tool.status === "failed" ? "Falló" : "En curso"));
    const detail = this.toolDetail(tool);
    el.classList.toggle("is-plain", !detail.length);
    el.replaceChildren(summary, ...detail);
  }

  private toolDetail(tool: ToolUpdate): HTMLElement[] {
    const parts: HTMLElement[] = [];
    if (tool.input) parts.push(make("pre", "agent-tool-input", tool.input));
    for (const diff of tool.diffs ?? []) parts.push(this.diffEl(diff));
    // El resultado de una edición solo repite lo que ya se ve en las diferencias.
    if (tool.output && (!tool.diffs?.length || tool.status === "failed")) parts.push(make("pre", "agent-tool-output", tool.output.slice(0, MAX_OUTPUT)));
    return parts;
  }

  private diffEl({ before, after }: ToolDiff): HTMLElement {
    const el = make("pre", "diff-output agent-diff");
    const lines = lineDiff(before, after);
    for (const { kind, text } of lines.slice(0, MAX_DIFF_LINES)) {
      el.append(make("span", kind === "add" ? "diff-add" : kind === "del" ? "diff-del" : "diff-meta", kind === "gap" ? "⋯" : `${kind === "add" ? "+" : kind === "del" ? "-" : " "} ${text}`));
    }
    if (lines.length > MAX_DIFF_LINES) el.append(make("span", "diff-meta", `y ${lines.length - MAX_DIFF_LINES} líneas más`));
    return el;
  }

  private countLines(diffs: ToolDiff[] = []): { added: number; removed: number } {
    const counts = { added: 0, removed: 0 };
    for (const { before, after } of diffs) {
      for (const { kind } of lineDiff(before, after)) {
        if (kind === "add") counts.added++;
        if (kind === "del") counts.removed++;
      }
    }
    return counts;
  }

  private countsEl({ added, removed }: { added: number; removed: number }): HTMLElement {
    const el = make("span", "agent-counts");
    if (added) el.append(make("span", "is-added", `+${added}`));
    if (removed) el.append(make("span", "is-removed", `-${removed}`));
    return el;
  }

  private updatePlan(turn: Turn, entries: { text: string; status: string }[]): void {
    if (!turn.plan) {
      turn.plan = make("ol", "agent-plan");
      turn.body.append(turn.plan);
      turn.open = null;
      turn.saved.blocks.push({ kind: "plan", entries });
    }
    for (const block of turn.saved.blocks) if (block.kind === "plan") block.entries = entries;
    turn.plan.replaceChildren(...entries.map(({ text, status }) => {
      const item = make("li", `is-${status}`, text);
      if (status === "done") item.prepend(icon("check"));
      if (status === "running") item.setAttribute("aria-current", "step");
      return item;
    }));
  }

  /** Lo que quedó a medias no va a recibir ya ningún resultado. */
  private finishTools(turn: Turn, failed: boolean): void {
    for (const row of turn.tools.values()) {
      if (row.tool.status !== "running") continue;
      row.el.querySelector(".agent-tool-status")?.remove();
      row.tool.status = failed ? "failed" : "done";
    }
  }

  /** Resumen sellado con los archivos que cambió la respuesta. */
  private appendChanges(el: HTMLElement, turn: Turn, conversation: Conversation): void {
    const files = new Map<string, { added: number; removed: number }>();
    for (const { tool } of turn.tools.values()) {
      if (tool.kind !== "edit" || tool.status !== "done") continue;
      for (const path of new Set(tool.diffs?.map((diff) => diff.path) ?? (tool.path ? [tool.path] : []))) {
        const total = files.get(path) ?? { added: 0, removed: 0 };
        const counts = this.countLines(tool.diffs?.filter((diff) => diff.path === path));
        files.set(path, { added: total.added + counts.added, removed: total.removed + counts.removed });
      }
    }
    if (!files.size) return;
    const box = make("div", "agent-changes");
    const title = make("p", "agent-changes-title");
    const seal = make("span", "seal", "龙");
    seal.setAttribute("aria-hidden", "true");
    title.append(seal, files.size === 1 ? "1 archivo cambiado" : `${files.size} archivos cambiados`);
    box.append(title);
    for (const [path, counts] of files) {
      const row = button("", "agent-change", () => this.host.openFile(/^(\/|[A-Za-z]:[\\/])/.test(path) ? path : `${conversation.root}/${path}`));
      row.append(make("span", "agent-change-path", relativePath(path, conversation.root)), this.countsEl(counts));
      box.append(row);
    }
    el.append(box);
  }

  private requestCard(request: AgentRequest): HTMLElement {
    const card = make("div", "agent-request");
    card.setAttribute("role", "group");
    card.setAttribute("aria-label", request.title);
    card.append(make("p", "agent-request-title", request.title));
    if (request.body) {
      const body = make("div", "markdown agent-text");
      body.append(renderMarkdown(request.body));
      card.append(body);
    }
    if (request.tool) {
      const { tool } = request;
      const root = this.host.root() ?? "";
      if (tool.title && tool.title !== tool.input) card.append(make("p", "agent-request-what", tool.path && !tool.title.includes(basename(tool.path)) ? `${tool.title} ${relativePath(tool.path, root)}` : tool.title));
      card.append(...this.toolDetail({ ...tool, output: undefined }));
    }
    const actions = make("div", "agent-request-actions");
    if ("choices" in request) {
      request.choices.forEach(({ label, run }, index) => actions.append(button(label, index === 0 ? "btn btn-small btn-primary" : "btn btn-small", () => run())));
    } else {
      const groups = request.questions.map((question, index) => {
        const field = make("fieldset", "agent-choices");
        field.append(make("legend", "", question.question));
        for (const choice of question.choices) {
          const label = make("label");
          const box = make("input");
          box.type = question.multiple ? "checkbox" : "radio";
          box.name = `${request.id}-${index}`;
          box.value = choice.label;
          const text = make("span", "", choice.label);
          if (choice.description) text.append(make("small", "", choice.description));
          label.append(box, text);
          field.append(label);
        }
        const other = make("input", "settings-input");
        other.placeholder = "Otra respuesta";
        other.setAttribute("aria-label", `Otra respuesta a: ${question.question}`);
        field.append(other);
        card.append(field);
        return { question, field, other };
      });
      actions.append(
        button("Responder", "btn btn-small btn-primary", () => {
          const answers = groups.map(({ question, field, other }) => [
            question.question,
            other.value.trim() || [...field.querySelectorAll<HTMLInputElement>("input:checked")].map((box) => box.value).join(", "),
          ] as const);
          const missing = answers.findIndex(([, answer]) => !answer);
          if (missing >= 0) { groups[missing]!.field.querySelector("input")!.focus(); return; }
          request.answer(Object.fromEntries(answers));
        }),
        button("No responder", "btn btn-small", () => request.answer(null)),
      );
    }
    card.append(actions);
    return card;
  }

  private showError(conversation: Conversation, into: HTMLElement, err: unknown, text = ""): void {
    into.querySelector(":scope > .agent-error")?.remove();
    const el = make("div", "agent-error");
    const message = err instanceof Error ? err.message : String(err);
    const retry = () => {
      el.remove();
      if (text && !this.input.value) { this.input.value = text; this.resizeInput(); }
      this.input.focus();
      void this.prepare();
    };
    if (err instanceof AgentAuthError) {
      el.classList.add("is-login");
      el.append(make("p", "", `${conversation.agent.name} necesita que inicies sesión`));
      const actions = make("div", "agent-request-actions");
      actions.append(
        button("Iniciar sesión", "btn btn-small btn-primary", () => { rememberLogin(conversation.agent.id); void this.showTerminal(true); }),
        button("Ya la inicié", "btn btn-small", retry),
      );
      el.append(actions);
    } else {
      el.append(make("p", "", message || `${conversation.agent.name} no respondió`), button("Reintentar", "btn btn-small", retry));
    }
    into.append(el);
    if (this.isShown(conversation)) this.scroller.scrollTop = this.scroller.scrollHeight;
  }

  // -------------------------
  // Escritura
  // -------------------------

  private resizeInput(): void {
    this.input.style.height = "auto";
    this.input.style.height = `${this.input.scrollHeight + 2}px`;
  }

  private onKey(event: KeyboardEvent): void {
    if (this.suggestions.length) {
      const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
      if (step) {
        event.preventDefault();
        this.suggestionIndex = (this.suggestionIndex + step + this.suggestions.length) % this.suggestions.length;
        this.renderMenu();
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") { event.preventDefault(); this.accept(this.suggestions[this.suggestionIndex]!); return; }
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); this.closeMenu(); return; }
    }
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); void this.submit(); }
    else if (event.key === "Escape" && this.conversation()?.turn) { event.preventDefault(); event.stopPropagation(); this.stop(); }
  }

  /** Palabra que se está escribiendo si es un comando (`/`) o un archivo (`@`). */
  private trigger(): { kind: "/" | "@"; query: string; from: number } | null {
    const before = this.input.value.slice(0, this.input.selectionStart);
    const command = /^\/(\S*)$/.exec(before);
    if (command) return { kind: "/", query: command[1]!, from: 0 };
    const file = /(?:^|\s)@(\S*)$/.exec(before);
    return file ? { kind: "@", query: file[1]!, from: before.length - file[1]!.length - 1 } : null;
  }

  private async suggest(): Promise<void> {
    const turn = ++this.suggestionQuery;
    const trigger = this.trigger();
    if (!trigger) { this.closeMenu(); return; }
    const query = trigger.query.toLowerCase();
    let found: Suggestion[];
    if (trigger.kind === "/") {
      found = (this.conversation()?.commands ?? []).filter(({ name }) => name.toLowerCase().includes(query))
        .sort((a, b) => Number(b.name.toLowerCase().startsWith(query)) - Number(a.name.toLowerCase().startsWith(query)))
        .map(({ name, description }) => ({ label: `/${name}`, detail: description, insert: `/${name} ` }));
    } else {
      const files = await this.host.projectFiles().catch(() => []);
      if (turn !== this.suggestionQuery) return;
      const root = this.host.root() ?? "";
      found = files.map((path) => relativePath(path, root)).filter((path) => path.toLowerCase().includes(query))
        .sort((a, b) => Number(basename(b).toLowerCase().startsWith(query)) - Number(basename(a).toLowerCase().startsWith(query)) || a.length - b.length)
        .map((path) => ({ label: basename(path), detail: path, insert: `@${path} ` }));
    }
    this.suggestions = found.slice(0, 8);
    this.suggestionIndex = 0;
    this.renderMenu();
  }

  private renderMenu(): void {
    this.menu.classList.toggle("hidden", !this.suggestions.length);
    this.input.setAttribute("aria-expanded", String(this.suggestions.length > 0));
    this.menu.replaceChildren(...this.suggestions.map((suggestion, index) => {
      const item = make("div", "agent-menu-item");
      item.id = `agent-menu-${index}`;
      item.setAttribute("role", "option");
      item.setAttribute("aria-selected", String(index === this.suggestionIndex));
      item.append(make("span", "agent-menu-label", suggestion.label), make("span", "agent-menu-detail", suggestion.detail));
      item.addEventListener("mousedown", (event) => { event.preventDefault(); this.accept(suggestion); });
      return item;
    }));
    if (this.suggestions.length) this.input.setAttribute("aria-activedescendant", `agent-menu-${this.suggestionIndex}`);
    else this.input.removeAttribute("aria-activedescendant");
  }

  private accept({ insert }: Suggestion): void {
    const trigger = this.trigger();
    if (trigger) this.input.setRangeText(insert, trigger.from, this.input.selectionStart, "end");
    this.closeMenu();
    this.resizeInput();
  }

  private closeMenu(): void {
    this.suggestionQuery++;
    this.suggestions = [];
    this.renderMenu();
  }

  // -------------------------
  // Terminal
  // -------------------------

  /** Abre la interfaz propia del agente o su inicio de sesión. */
  private async showTerminal(login: boolean): Promise<void> {
    const agent = this.current;
    if (!agent) return;
    this.mode = "terminal";
    this.render();
    let terminal = this.terminals.get(agent.id);
    if (!terminal) {
      const host = make("div", "terminal-host");
      this.terminalArea.append(host);
      terminal = new TerminalPanel(host, host, "sesión terminada");
      this.terminals.set(agent.id, terminal);
    }
    for (const other of this.terminals.values()) if (other !== terminal) other.hide();
    terminal.show();
    try {
      if (login || !terminal.hasSession()) {
        await terminal.start((options) => invoke<number>("agent_terminal", { agentId: agent.id, login, root: this.host.root(), ...options }));
      }
      terminal.focus();
    } catch (err) {
      this.host.setStatus(String(err));
    }
  }
}
