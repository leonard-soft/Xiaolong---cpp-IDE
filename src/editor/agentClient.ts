import { Channel, invoke } from "@tauri-apps/api/core";

export type AgentInfo = {
  id: string;
  name: string;
  /** Página con las instrucciones de instalación. */
  site: string;
  path: string | null;
  /** `null` si el agente solo se puede usar en la terminal. */
  protocol: "acp" | "claude" | null;
};

export type ToolKind = "read" | "edit" | "execute" | "search" | "fetch" | "other";
export type ToolDiff = { path: string; before: string; after: string };
export type ToolUpdate = {
  id: string;
  title?: string;
  kind?: ToolKind;
  status?: "running" | "done" | "failed";
  /** Comando o parámetros con los que se llamó. */
  input?: string;
  output?: string;
  path?: string;
  diffs?: ToolDiff[];
};

/** Ajuste que ofrece el agente, como el modelo o el modo de permisos. */
export type AgentOption = { id: string; name: string; category: string; value: string; choices: { value: string; name: string }[] };
export type AgentCommand = { name: string; description: string };
export type AgentQuestion = { question: string; multiple: boolean; choices: { label: string; description: string }[] };

export type AgentRequest = {
  id: string;
  title: string;
  /** Texto en Markdown que hay que revisar, como un plan. */
  body?: string;
  tool?: ToolUpdate;
} & (
  | { questions: AgentQuestion[]; answer: (answers: Record<string, string> | null) => void }
  | { choices: { label: string; allow: boolean; run: () => void }[] }
);

export type AgentEvent =
  | { type: "text"; text: string }
  | { type: "thought"; text: string }
  | { type: "tool"; tool: ToolUpdate }
  | { type: "plan"; entries: { text: string; status: "pending" | "running" | "done" }[] }
  | { type: "request"; request: AgentRequest }
  | { type: "request-closed"; id: string }
  | { type: "options"; options: AgentOption[] }
  | { type: "commands"; commands: AgentCommand[] }
  /** Identificador con el que el agente puede retomar la conversación. */
  | { type: "session"; id: string }
  | { type: "exit"; detail: string };

/** El agente necesita que el usuario inicie sesión. */
export class AgentAuthError extends Error {}

export interface AgentConnection {
  /** Arranca el agente; con `resume`, devuelve si pudo retomar esa sesión o empezó otra. */
  start(resume?: string): Promise<boolean>;
  /** Envía un mensaje y espera a que el agente termine de responder. */
  prompt(text: string): Promise<void>;
  cancel(): void;
  setOption(id: string, value: string): Promise<void>;
  close(): void;
}

type Json = Record<string, any>;
type Pending = { resolve: (value: any) => void; reject: (error: Error) => void };

export function connectAgent(agent: AgentInfo, root: string, emit: (event: AgentEvent) => void): AgentConnection {
  return agent.protocol === "claude" ? new ClaudeConnection(agent, root, emit) : new AcpConnection(agent, root, emit);
}

const AUTH_PATTERN = /auth(entication)?[ _]?required|not logged in|\/login|log ?in first|invalid api key|unauthorized/i;

/** Proceso del agente: lo que comparten los dos protocolos. */
abstract class ProcessConnection implements AgentConnection {
  private process: Promise<number> | null = null;
  private closed = false;
  /** Hasta que termina de arrancar, un cierre es un fallo de `start` y no el fin de la sesión. */
  private live = false;
  protected pending = new Map<string, Pending>();
  private nextRequest = 0;

  constructor(protected agent: AgentInfo, protected root: string, protected emit: (event: AgentEvent) => void) {}

  protected abstract connect(resume?: string): Promise<boolean>;
  abstract prompt(text: string): Promise<void>;
  abstract cancel(): void;
  abstract setOption(id: string, value: string): Promise<void>;
  protected abstract receive(message: Json): void;

  async start(resume?: string): Promise<boolean> {
    const resumed = await this.connect(resume);
    this.live = true;
    return resumed;
  }

  close(): void {
    this.closed = true;
    void this.process?.then((id) => invoke("agent_stop", { id })).catch(() => { /* nunca llegó a arrancar */ });
  }

  protected async open(resume?: string): Promise<void> {
    const onMessage = new Channel<Json>();
    onMessage.onmessage = (event) => {
      if (event.type === "message") { this.receive(event.message as Json); return; }
      const detail = String(event.detail ?? "").replace(/\x1b\[[\d;]*m/g, "");
      const error = AUTH_PATTERN.test(detail) ? new AgentAuthError(detail) : new Error(detail || `${this.agent.name} se cerró`);
      for (const { reject } of this.pending.values()) reject(error);
      this.pending.clear();
      if (this.live && !this.closed) this.emit({ type: "exit", detail });
    };
    this.process = invoke<number>("agent_start", { agentId: this.agent.id, root: this.root, resume, onMessage });
    await this.process;
  }

  protected send(message: Json): void {
    void this.process?.then((id) => invoke("agent_send", { id, message })).catch(() => { /* el cierre ya se avisa con `exit` */ });
  }

  /** Envía lo que construya `build` con un identificador nuevo y espera su respuesta. */
  protected request(build: (id: string) => Json): Promise<any> {
    const id = String(++this.nextRequest);
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send(build(id));
    });
  }

  protected take(id: unknown): Pending | undefined {
    const pending = this.pending.get(String(id));
    this.pending.delete(String(id));
    return pending;
  }
}

// -------------------------
// Agent Client Protocol
// -------------------------

const ACP_KINDS: Record<string, ToolKind> = { read: "read", edit: "edit", delete: "edit", move: "edit", execute: "execute", search: "search", fetch: "fetch" };
const ACP_STATUS: Record<string, ToolUpdate["status"]> = { pending: "running", in_progress: "running", completed: "done", failed: "failed" };

export function acpTool(update: Json): ToolUpdate {
  const tool: ToolUpdate = { id: String(update.toolCallId) };
  if (update.title) tool.title = String(update.title);
  if (update.kind) tool.kind = ACP_KINDS[update.kind] ?? "other";
  if (update.status) tool.status = ACP_STATUS[update.status] ?? "running";
  const path = update.locations?.[0]?.path;
  if (path) tool.path = String(path);
  const command = update.rawInput?.command;
  if (command) tool.input = Array.isArray(command) ? command.join(" ") : String(command);
  if (Array.isArray(update.content)) {
    const output = update.content.filter((item: Json) => item.type === "content" && item.content?.type === "text").map((item: Json) => item.content.text).join("\n");
    if (output) tool.output = output;
    const diffs = update.content.filter((item: Json) => item.type === "diff")
      .map((item: Json) => ({ path: String(item.path), before: String(item.oldText ?? ""), after: String(item.newText ?? "") }));
    if (diffs.length) tool.diffs = diffs;
  }
  return tool;
}

export function acpOptions(session: Json): AgentOption[] {
  if (Array.isArray(session.configOptions)) {
    return session.configOptions.filter((option: Json) => Array.isArray(option.options)).map((option: Json) => ({
      id: String(option.id), name: String(option.name), category: String(option.category ?? ""), value: String(option.currentValue),
      choices: option.options.flatMap((choice: Json) => (Array.isArray(choice.options) ? choice.options : [choice]))
        .map((choice: Json) => ({ value: String(choice.value), name: String(choice.name) })),
    }));
  }
  // Antes de `configOptions`, los modos y los modelos iban aparte.
  const options: AgentOption[] = [];
  if (session.modes) options.push({
    id: "mode", name: "Modo", category: "mode", value: String(session.modes.currentModeId),
    choices: session.modes.availableModes.map((mode: Json) => ({ value: String(mode.id), name: String(mode.name) })),
  });
  if (session.models) options.push({
    id: "model", name: "Modelo", category: "model", value: String(session.models.currentModelId),
    choices: session.models.availableModels.map((model: Json) => ({ value: String(model.modelId), name: String(model.name) })),
  });
  return options;
}

class AcpConnection extends ProcessConnection {
  private session = "";
  private options: AgentOption[] = [];
  private legacyOptions = false;
  private requests = new Map<string, () => void>();

  private call(method: string, params: Json): Promise<any> {
    return this.request((id) => ({ jsonrpc: "2.0", id: Number(id), method, params }));
  }

  protected async connect(resume?: string): Promise<boolean> {
    await this.open();
    const info = await this.call("initialize", {
      protocolVersion: 1,
      clientInfo: { name: "xiaolong", title: "Xiaolong", version: "0.1.0" },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    const { loadSession, sessionCapabilities } = (info?.agentCapabilities ?? {}) as Json;
    const method = sessionCapabilities?.resume ? "session/resume" : loadSession ? "session/load" : null;
    let resumed = false;
    const open = async (): Promise<Json> => {
      if (resume && method) {
        try {
          const session = await this.call(method, { sessionId: resume, cwd: this.root, mcpServers: [] });
          resumed = true;
          return { ...session, sessionId: resume };
        } catch (err) {
          // El agente ya no la conserva: se empieza otra.
          if (err instanceof AgentAuthError) throw err;
        }
      }
      return await this.call("session/new", { cwd: this.root, mcpServers: [] });
    };
    let session: Json;
    try {
      session = await open();
    } catch (err) {
      const login = localStorage.getItem(LOGIN_KEY) === this.agent.id ? info?.authMethods?.[0]?.id : null;
      if (!(err instanceof AgentAuthError) || !login) throw err;
      // Tras iniciar sesión en la terminal, algunos esperan que se elija ese método.
      await this.call("authenticate", { methodId: login });
      session = await open();
    }
    this.session = String(session.sessionId);
    this.emit({ type: "session", id: this.session });
    this.legacyOptions = !Array.isArray(session.configOptions);
    this.setOptions(acpOptions(session));
    return resumed;
  }

  async prompt(text: string): Promise<void> {
    const result = await this.call("session/prompt", { sessionId: this.session, prompt: [{ type: "text", text }] });
    if (result?.stopReason === "refusal") throw new Error(`${this.agent.name} rechazó la petición`);
    if (result?.stopReason === "max_tokens") throw new Error("La respuesta se cortó al llegar al límite de tokens");
  }

  cancel(): void {
    for (const dismiss of [...this.requests.values()]) dismiss();
    this.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: this.session } });
  }

  async setOption(id: string, value: string): Promise<void> {
    if (!this.legacyOptions) {
      const result = await this.call("session/set_config_option", { sessionId: this.session, configId: id, value });
      if (Array.isArray(result?.configOptions)) { this.setOptions(acpOptions(result)); return; }
    } else if (id === "mode") {
      await this.call("session/set_mode", { sessionId: this.session, modeId: value });
    } else {
      await this.call("session/set_model", { sessionId: this.session, modelId: value });
    }
    this.setOptions(this.options.map((option) => (option.id === id ? { ...option, value } : option)));
  }

  private setOptions(options: AgentOption[]): void {
    this.options = options;
    this.emit({ type: "options", options });
  }

  protected receive(message: Json): void {
    if (message.method === "session/update") { this.update(message.params?.update ?? {}); return; }
    if (message.method === "session/request_permission") { this.askPermission(message.id, message.params ?? {}); return; }
    if (message.method) {
      if (message.id !== undefined) this.send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    const pending = this.take(message.id);
    if (!message.error) { pending?.resolve(message.result); return; }
    const detail = [message.error.message, message.error.data?.message ?? message.error.data?.details].filter(Boolean).join(": ");
    pending?.reject(message.error.code === -32000 || AUTH_PATTERN.test(detail) ? new AgentAuthError(detail) : new Error(detail));
  }

  private update(update: Json): void {
    const text = update.content?.type === "text" ? String(update.content.text) : "";
    switch (update.sessionUpdate) {
      case "agent_message_chunk": if (text) this.emit({ type: "text", text }); break;
      case "agent_thought_chunk": if (text) this.emit({ type: "thought", text }); break;
      case "tool_call": this.emit({ type: "tool", tool: { status: "running", kind: "other", ...acpTool(update) } }); break;
      case "tool_call_update": this.emit({ type: "tool", tool: acpTool(update) }); break;
      case "plan":
        this.emit({ type: "plan", entries: (update.entries ?? []).map((entry: Json) => ({
          text: String(entry.content), status: entry.status === "completed" ? "done" : entry.status === "in_progress" ? "running" : "pending",
        })) });
        break;
      case "available_commands_update":
        this.emit({ type: "commands", commands: (update.availableCommands ?? []).map((command: Json) => ({ name: String(command.name), description: String(command.description ?? "") })) });
        break;
      case "config_option_update": this.setOptions(acpOptions(update)); break;
      case "current_mode_update":
        this.setOptions(this.options.map((option) => (option.category === "mode" ? { ...option, value: String(update.currentModeId) } : option)));
        break;
    }
  }

  private askPermission(rpcId: number | string, params: Json): void {
    const id = `acp-${rpcId}`;
    const reply = (outcome: Json) => {
      if (!this.requests.delete(id)) return;
      this.send({ jsonrpc: "2.0", id: rpcId, result: { outcome } });
      this.emit({ type: "request-closed", id });
    };
    this.requests.set(id, () => reply({ outcome: "cancelled" }));
    const tool = acpTool(params.toolCall ?? {});
    this.emit({
      type: "request",
      request: {
        id, tool, title: `${this.agent.name} pide permiso`,
        choices: (params.options ?? []).map((option: Json) => ({
          label: ACP_CHOICES[option.kind] ?? String(option.name),
          allow: String(option.kind).startsWith("allow"),
          run: () => reply({ outcome: "selected", optionId: option.optionId }),
        })),
      },
    });
  }
}

const ACP_CHOICES: Record<string, string> = { allow_once: "Permitir", allow_always: "Permitir siempre", reject_once: "Rechazar", reject_always: "Rechazar siempre" };
const LOGIN_KEY = "cpp-ide.agent-login.v1";

/** Recuerda que el usuario acaba de iniciar sesión en este agente desde la terminal. */
export function rememberLogin(agentId: string): void {
  try { localStorage.setItem(LOGIN_KEY, agentId); } catch { /* sin localStorage no hace falta recordarlo */ }
}

// -------------------------
// Claude Code
// -------------------------

const CLAUDE_KINDS: Record<string, ToolKind> = {
  Read: "read", NotebookRead: "read", Edit: "edit", MultiEdit: "edit", Write: "edit", NotebookEdit: "edit",
  Bash: "execute", BashOutput: "execute", Grep: "search", Glob: "search", LS: "search", WebFetch: "fetch", WebSearch: "fetch",
};
const CLAUDE_NAMES: Record<string, string> = {
  Read: "Leer", NotebookRead: "Leer", Edit: "Editar", MultiEdit: "Editar", Write: "Escribir", NotebookEdit: "Editar",
  Bash: "Comando", Grep: "Buscar", Glob: "Buscar archivos", LS: "Ver carpeta", WebFetch: "Abrir página", WebSearch: "Buscar en internet",
  Task: "Subagente", Agent: "Subagente",
};
const CLAUDE_MODES = [
  { value: "default", name: "Preguntar" },
  { value: "acceptEdits", name: "Aceptar ediciones" },
  { value: "auto", name: "Automático" },
  { value: "plan", name: "Solo planificar" },
];
/** Herramientas que se muestran de otra forma: como plan o como pregunta. */
const CLAUDE_HIDDEN = new Set(["TodoWrite", "AskUserQuestion", "ExitPlanMode", "EnterPlanMode"]);

export function claudeTool(id: string, name: string, input: Json): ToolUpdate {
  const path = input.file_path ?? input.notebook_path ?? input.path;
  const tool: ToolUpdate = { id, kind: CLAUDE_KINDS[name] ?? "other", title: CLAUDE_NAMES[name] ?? name };
  if (path) tool.path = String(path);
  const subject = input.description ?? input.pattern ?? input.query ?? input.url ?? input.skill;
  if (name === "Bash") {
    tool.title = String(input.description ?? input.command ?? name);
    if (input.command) tool.input = String(input.command);
  } else if (subject) {
    tool.title = `${tool.title}: ${subject}`;
  } else if (!path && Object.keys(input).length) {
    tool.input = JSON.stringify(input, null, 2);
  }
  if (name === "Write") tool.diffs = [{ path: String(path), before: "", after: String(input.content ?? "") }];
  if (name === "Edit") tool.diffs = [{ path: String(path), before: String(input.old_string ?? ""), after: String(input.new_string ?? "") }];
  if (name === "MultiEdit" && Array.isArray(input.edits)) {
    tool.diffs = input.edits.map((edit: Json) => ({ path: String(path), before: String(edit.old_string ?? ""), after: String(edit.new_string ?? "") }));
  }
  return tool;
}

class ClaudeConnection extends ProcessConnection {
  private options: AgentOption[] = [];
  private turn: Pending | null = null;
  /** Mensajes cuyo texto ya llegó poco a poco. */
  private streamed = new Set<string>();
  private answered = false;
  private requests = new Map<string, () => void>();

  private control(request: Json): Promise<any> {
    return this.request((id) => ({ type: "control_request", request_id: id, request }));
  }

  protected async connect(resume?: string): Promise<boolean> {
    const open = async (session?: string) => { await this.open(session); return await this.control({ subtype: "initialize" }); };
    let resumed = resume !== undefined;
    let info: Json;
    try {
      info = await open(resume);
    } catch (err) {
      // Claude Code se cierra si ya no conserva la sesión.
      if (!resume || err instanceof AgentAuthError) throw err;
      resumed = false;
      info = await open();
    }
    this.emit({ type: "commands", commands: (info?.commands ?? []).map((command: Json) => ({ name: String(command.name), description: String(command.description ?? "") })) });
    const mode = info?.current_permission_mode === "manual" ? "default" : String(info?.current_permission_mode ?? "default");
    this.options = [
      { id: "mode", name: "Permisos", category: "mode", value: mode, choices: CLAUDE_MODES.some((known) => known.value === mode) ? CLAUDE_MODES : [...CLAUDE_MODES, { value: mode, name: mode }] },
    ];
    if (info?.models?.length) this.options.push({
      id: "model", name: "Modelo", category: "model", value: "default",
      choices: info.models.map((model: Json) => ({ value: String(model.value), name: model.value === "default" ? "Modelo predeterminado" : String(model.displayName) })),
    });
    this.emit({ type: "options", options: this.options });
    return resumed;
  }

  prompt(text: string): Promise<void> {
    this.answered = false;
    return new Promise((resolve, reject) => {
      const finish = (action: () => void) => { this.turn = null; this.pending.delete("turn"); action(); };
      this.turn = { resolve: () => finish(resolve), reject: (error) => finish(() => reject(error)) };
      this.pending.set("turn", this.turn);
      this.send({ type: "user", message: { role: "user", content: [{ type: "text", text }] } });
    });
  }

  cancel(): void {
    for (const dismiss of [...this.requests.values()]) dismiss();
    void this.control({ subtype: "interrupt" }).catch(() => { /* ya terminó */ });
  }

  async setOption(id: string, value: string): Promise<void> {
    await this.control(id === "mode" ? { subtype: "set_permission_mode", mode: value } : { subtype: "set_model", model: value === "default" ? undefined : value });
    this.setValue(id, value);
  }

  private setValue(id: string, value: string): void {
    this.options = this.options.map((option) => (option.id === id ? { ...option, value } : option));
    this.emit({ type: "options", options: this.options });
  }

  protected receive(message: Json): void {
    switch (message.type) {
      case "control_response": {
        const { response } = message;
        const pending = this.take(response.request_id);
        if (response.subtype === "success") pending?.resolve(response.response); else pending?.reject(new Error(String(response.error)));
        break;
      }
      case "control_request": this.onControl(String(message.request_id), message.request); break;
      case "control_cancel_request": this.requests.delete(String(message.request_id)); this.emit({ type: "request-closed", id: String(message.request_id) }); break;
      // Lo que hacen los subagentes no se muestra: su resultado llega con la herramienta que los lanzó.
      case "stream_event": if (!message.parent_tool_use_id) this.onStream(message.event); break;
      case "assistant": if (!message.parent_tool_use_id) this.onAssistant(message.message); break;
      case "user": if (!message.parent_tool_use_id) this.onToolResults(message.message); break;
      case "system":
        if (message.subtype === "init" && message.session_id) this.emit({ type: "session", id: String(message.session_id) });
        if (message.subtype === "status" && message.permissionMode) this.setValue("mode", message.permissionMode === "manual" ? "default" : String(message.permissionMode));
        break;
      case "result": this.onResult(message); break;
    }
  }

  private onStream(event: Json): void {
    if (event.type === "message_start") this.streamed.add(String(event.message?.id));
    const block = event.type === "content_block_start" ? event.content_block : null;
    if (block?.type === "tool_use" && !CLAUDE_HIDDEN.has(block.name)) {
      this.emit({ type: "tool", tool: { id: String(block.id), title: CLAUDE_NAMES[block.name] ?? String(block.name), kind: CLAUDE_KINDS[block.name] ?? "other", status: "running" } });
    }
    if (event.type !== "content_block_delta") return;
    if (event.delta?.type === "text_delta") this.say(String(event.delta.text));
    if (event.delta?.type === "thinking_delta" && event.delta.thinking) this.emit({ type: "thought", text: String(event.delta.thinking) });
  }

  private say(text: string): void {
    if (!text) return;
    this.answered = true;
    this.emit({ type: "text", text });
  }

  private onAssistant(message: Json): void {
    for (const block of message.content ?? []) {
      if (block.type === "text" && !this.streamed.has(String(message.id))) this.say(String(block.text));
      if (block.type !== "tool_use") continue;
      if (block.name === "TodoWrite") {
        this.emit({ type: "plan", entries: (block.input?.todos ?? []).map((todo: Json) => ({
          text: String(todo.content), status: todo.status === "completed" ? "done" : todo.status === "in_progress" ? "running" : "pending",
        })) });
      } else if (!CLAUDE_HIDDEN.has(block.name)) {
        this.emit({ type: "tool", tool: claudeTool(String(block.id), String(block.name), block.input ?? {}) });
      }
    }
  }

  private onToolResults(message: Json): void {
    if (!Array.isArray(message.content)) return;
    for (const block of message.content) {
      if (block.type !== "tool_result") continue;
      const output = typeof block.content === "string" ? block.content
        : (block.content ?? []).filter((item: Json) => item.type === "text").map((item: Json) => item.text).join("\n");
      this.emit({ type: "tool", tool: { id: String(block.tool_use_id), status: block.is_error ? "failed" : "done", output } });
    }
  }

  private onResult(message: Json): void {
    const text = String(message.result ?? message.errors?.join("\n") ?? "");
    if (message.is_error && message.terminal_reason !== "aborted_streaming" && message.terminal_reason !== "aborted_tools") {
      this.turn?.reject(AUTH_PATTERN.test(text) ? new AgentAuthError(text) : new Error(text || "Claude Code no pudo terminar"));
      return;
    }
    // Los comandos como /cost responden solo con el resultado.
    if (!this.answered && !message.is_error) this.say(text);
    this.turn?.resolve(undefined);
  }

  private onControl(id: string, request: Json): void {
    const respond = (response: Json) => {
      if (!this.requests.delete(id)) return;
      this.send({ type: "control_response", response: { subtype: "success", request_id: id, response } });
      this.emit({ type: "request-closed", id });
    };
    if (request.subtype !== "can_use_tool") {
      this.send({ type: "control_response", response: { subtype: "error", request_id: id, error: "No disponible" } });
      return;
    }
    const input: Json = request.input ?? {};
    const deny = (message = "El usuario lo rechazó") => respond({ behavior: "deny", message });
    this.requests.set(id, () => deny("El usuario detuvo la tarea"));
    if (request.tool_name === "AskUserQuestion") {
      this.emit({ type: "request", request: {
        id, title: "Claude Code pregunta",
        questions: (input.questions ?? []).map((question: Json) => ({
          question: String(question.question), multiple: Boolean(question.multiSelect),
          choices: (question.options ?? []).map((option: Json) => ({ label: String(option.label), description: String(option.description ?? "") })),
        })),
        answer: (answers) => (answers ? respond({ behavior: "allow", updatedInput: { ...input, answers } }) : deny("El usuario prefirió no responder")),
      } });
      return;
    }
    const allow = (extra: Json = {}) => respond({ behavior: "allow", updatedInput: input, ...extra });
    if (request.tool_name === "ExitPlanMode") {
      this.emit({ type: "request", request: {
        id, title: "Plan de Claude Code", body: String(input.plan ?? ""),
        choices: [{ label: "Aprobar", allow: true, run: allow }, { label: "Seguir planificando", allow: false, run: () => deny("El usuario quiere seguir planificando") }],
      } });
      return;
    }
    const suggestions = request.permission_suggestions;
    this.emit({ type: "request", request: {
      id, title: "Claude Code pide permiso", tool: claudeTool(String(request.tool_use_id), String(request.tool_name), input),
      choices: [
        { label: "Permitir", allow: true, run: () => allow() },
        ...(suggestions?.length ? [{ label: "Permitir siempre", allow: true, run: () => allow({ updatedPermissions: suggestions }) }] : []),
        { label: "Rechazar", allow: false, run: () => deny() },
      ],
    } });
  }
}
