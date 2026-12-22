import { Channel, invoke } from "@tauri-apps/api/core";
import type { BreakpointStore } from "./breakpoints";
import { TerminalPanel } from "./terminal";
import { canDebug, isCppPath } from "./languages";
import { basename, dirname, extname } from "./workspace";
import { icon } from "./icons";

type Message = {
  type: "response" | "event" | "request";
  request_seq?: number;
  success?: boolean;
  message?: string;
  event?: string;
  body?: any;
};
type Frame = { id: number; name: string; line: number; source?: { path?: string } };
type Variable = { name: string; value: string; variablesReference: number; indexedVariables?: number };
type State = "idle" | "starting" | "running" | "stopped";

/** Un proyecto de C/C++ ya compilado o un archivo de Python o JavaScript. */
export type DebugTarget = { root: string; args: string[] } | { root: string | null; file: string };

export type DebugHost = {
  setStatus(message: string): void;
  showPanel(): void;
  /** Abre el archivo y marca la línea en la que está detenido el programa. */
  showLocation(path: string, line: number): void;
  clearLocation(): void;
};

const PAGE_SIZE = 100;
const SIGNALS: Record<string, string> = {
  "4": "instrucción ilegal (SIGILL)",
  "6": "abort (SIGABRT)",
  "7": "acceso a memoria inválido (SIGBUS)",
  "8": "error aritmético (SIGFPE), por ejemplo dividir entre cero",
  "11": "fallo de segmentación (SIGSEGV)",
};

const signalName = (number: string): string => SIGNALS[number] ?? `una señal${number ? ` (${number})` : ""}`;

/** Sesión de depuración (GDB, Python o Node.js) mediante el Debug Adapter Protocol, con su panel. */
export class Debugger {
  readonly console: TerminalPanel;
  private state: State = "idle";
  private session: number | null = null;
  private seq = 0;
  private pending = new Map<number, { resolve: (body: any) => void; reject: (err: Error) => void }>();
  private initialized: (() => void) | null = null;
  private hasConsole = false;
  /** Archivo que se depura; `null` con GDB. */
  private script: string | null = null;
  private threadId = 0;
  private frames: Frame[] = [];
  private frameId: number | null = null;
  private exitCode: number | null = null;
  /** Breakpoints que el depurador aún no ha podido situar en el código: id → "archivo:línea". */
  private unverified = new Map<number, string>();
  /** Invalida lo que se estaba cargando cuando el programa avanza. */
  private epoch = 0;
  /** Distingue esta sesión de los mensajes atrasados de la anterior. */
  private run = 0;
  private expanded = new Set<string>();
  private watches: string[] = [];

  constructor(private panel: HTMLElement, private breakpoints: BreakpointStore, private host: DebugHost) {
    this.console = new TerminalPanel(panel, this.get("#debug-console"));
    const on = (id: string, fn: () => void) => this.get(id).addEventListener("click", fn);
    on("#btn-debug-continue", () => void this.resume("continue"));
    on("#btn-debug-pause", () => void this.pause());
    on("#btn-debug-over", () => void this.resume("next"));
    on("#btn-debug-into", () => void this.resume("stepIn"));
    on("#btn-debug-out", () => void this.resume("stepOut"));
    on("#btn-debug-stop", () => void this.stop());
    this.get("#debug-thread").addEventListener("change", (e) => {
      this.threadId = Number((e.target as HTMLSelectElement).value);
      void this.loadStack(this.epoch);
    });
    this.get("#debug-watch-form").addEventListener("submit", (e) => {
      e.preventDefault();
      const input = this.get<HTMLInputElement>("#debug-watch-input");
      const expression = input.value.trim();
      input.value = "";
      if (!expression || this.watches.includes(expression)) return;
      this.watches.push(expression);
      void this.renderWatches(this.epoch);
    });
    this.setState("idle", "Sin iniciar");
  }

  private get<T extends HTMLElement>(selector: string): T { return this.panel.querySelector<T>(selector)!; }

  isActive(): boolean { return this.state !== "idle"; }

  private setState(state: State, text: string): void {
    this.state = state;
    this.get("#debug-status").textContent = text;
    const enable = (id: string, enabled: boolean) => { this.get<HTMLButtonElement>(id).disabled = !enabled; };
    for (const id of ["#btn-debug-continue", "#btn-debug-over", "#btn-debug-into", "#btn-debug-out"]) enable(id, state === "stopped");
    enable("#btn-debug-pause", state === "running");
    enable("#btn-debug-stop", state !== "idle");
  }

  async start(target: DebugTarget): Promise<void> {
    if (this.isActive()) return;
    const { root } = target;
    const script = this.script = "file" in target ? target.file : null;
    const args = "args" in target ? target.args : [];
    this.host.showPanel();
    this.setState("starting", "Iniciando…");
    this.exitCode = null;
    this.unverified.clear();
    this.expanded.clear();
    this.clearData("");
    const run = ++this.run;
    const onMessage = new Channel<Message | null>();
    const ready = new Promise<void>((resolve) => { this.initialized = resolve; });
    try {
      let program = "";
      // Los mensajes solo llegan tras pedir algo, así que `session` ya está asignada.
      onMessage.onmessage = (message) => { if (run === this.run) this.receive(message); };
      await this.console.start(async ({ cols, rows, onData }) => {
        const started = await invoke<{ id: number; console: number | null; program: string }>(script ? "debug_start_file" : "debug_start", {
          root, path: script, cols, rows, onMessage, onConsole: onData,
        });
        this.session = started.id;
        this.hasConsole = started.console !== null;
        program = started.program;
        return started.console ?? 0;
      });
      if (!this.isActive()) { await this.close(); return; }
      await this.request("initialize", {
        adapterID: "gdb", clientID: "xiaolong", pathFormat: "path",
        linesStartAt1: true, columnsStartAt1: true, supportsVariablePaging: true,
      });
      const launched = this.request("launch", { program, cwd: root, args });
      // Si launch falla antes de "initialized", el error debe salir por aquí.
      await Promise.race([ready, launched]);
      const folders = [root, script && dirname(script)].filter((folder) => folder !== null);
      for (const path of new Set(folders.flatMap((folder) => this.breakpoints.pathsUnder(folder)))) {
        const problem = await this.syncBreakpoints(path);
        // Con una condición rota el programa no pararía nunca, sin decir por qué.
        if (problem) throw new Error(problem);
      }
      await this.request("configurationDone");
      await launched;
      if ((this.state as State) === "starting") this.setState("running", `Ejecutando ${basename(program)}`);
      this.console.focus();
    } catch (err) {
      if (run !== this.run || !this.isActive()) return;
      const message = err instanceof Error ? err.message : String(err);
      await this.close();
      this.setState("idle", `No se pudo depurar: ${message}`);
      this.host.setStatus(`No se pudo depurar: ${message}`);
    }
  }

  private request(command: string, args: Record<string, unknown> = {}): Promise<any> {
    const seq = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(seq, { resolve, reject });
      invoke("debug_send", { id: this.session, message: { seq, type: "request", command, arguments: args } }).catch((err) => {
        this.pending.delete(seq);
        reject(new Error(String(err)));
      });
    });
  }

  private receive(message: Message | null): void {
    if (message === null) {
      if (this.isActive()) void this.finish("El depurador se cerró inesperadamente");
      return;
    }
    if (message.type === "response") {
      const waiting = this.pending.get(message.request_seq!);
      this.pending.delete(message.request_seq!);
      if (message.success) waiting?.resolve(message.body ?? {});
      else waiting?.reject(new Error(message.body?.error?.format ?? message.message ?? "el depurador rechazó la petición"));
      return;
    }
    if (message.type !== "event") return;
    switch (message.event) {
      case "initialized": this.initialized?.(); break;
      case "stopped": void this.onStopped(message.body); break;
      case "breakpoint":
        if (message.body?.breakpoint?.verified) this.unverified.delete(message.body.breakpoint.id);
        break;
      case "output":
        // Con consola propia, el programa escribe en ella y esto son avisos internos de GDB.
        if (!this.hasConsole && message.body?.category === "stdout") this.console.write(String(message.body.output).replace(/\r?\n/g, "\r\n"));
        break;
      case "exited": this.exitCode = message.body?.exitCode ?? null; break;
      case "terminated":
        void this.onTerminated();
        break;
    }
  }

  private isSameLanguage(path: string): boolean {
    if (!this.script) return isCppPath(path);
    return canDebug(path) && !isCppPath(path) && (extname(path) === ".py") === (extname(this.script) === ".py");
  }

  private async onTerminated(): Promise<void> {
    if (this.script) { await this.finish(`El programa terminó con código ${this.exitCode ?? 0}`); return; }
    // GDB da código 0 también cuando al programa lo mata una señal; `$_exitsignal` los distingue.
    const signal = await this.request("evaluate", { expression: "$_exitsignal", context: "watch" }).then((r) => String(r.result), () => "");
    if (/^\d+$/.test(signal)) await this.finish(`El programa terminó por ${signalName(signal)}`);
    else await this.finish(`El programa terminó${this.exitCode === null ? "" : ` con código ${this.exitCode}`}`);
  }

  /** Envía al depurador los breakpoints actuales de un archivo; devuelve el error de una condición no válida. */
  async syncBreakpoints(path: string): Promise<string> {
    if (!this.isActive() || this.session === null || !this.isSameLanguage(path)) return "";
    const list = this.breakpoints.get(path);
    let problem = "";
    const where = (line: number) => `${basename(path)}:${line}`;
    for (const [id, place] of this.unverified) if (place.startsWith(`${basename(path)}:`)) this.unverified.delete(id);
    try {
      const body = await this.request("setBreakpoints", { source: { path }, breakpoints: list });
      (body.breakpoints as Array<{ id?: number; verified: boolean; message?: string }>).forEach((bp, i) => {
        const { line, condition } = list[i]!;
        if (!bp.verified && bp.id !== undefined) this.unverified.set(bp.id, where(line));
        else if (!bp.verified && condition) problem = `condición no válida en ${where(line)} (${condition}): ${bp.message ?? ""}`;
      });
    } catch (err) {
      this.host.setStatus(`No se pudieron poner los breakpoints de ${basename(path)}: ${String(err)}`);
    }
    if (problem) this.host.setStatus(`Depurador: ${problem}`);
    return problem;
  }

  private async onStopped(body: { reason: string; threadId?: number; text?: string; description?: string }): Promise<void> {
    const epoch = ++this.epoch;
    if (body.threadId) this.threadId = body.threadId;
    this.setState("stopped", "Detenido");
    try {
      const { threads } = await this.request("threads") as { threads: Array<{ id: number; name?: string }> };
      if (epoch !== this.epoch) return;
      const select = this.get<HTMLSelectElement>("#debug-thread");
      select.replaceChildren(...threads.map((t) => new Option(`Hilo ${t.id}${t.name ? ` · ${t.name}` : ""}`, String(t.id), false, t.id === this.threadId)));
      select.classList.toggle("hidden", threads.length < 2);
      await this.loadStack(epoch);
      if (epoch !== this.epoch) return;
      // Al pasar del final de main se cae en código de arranque sin fuentes: no hay nada que mostrar.
      if (body.reason === "step" && !this.frames.some((f) => f.source?.path)) { await this.resume("continue"); return; }

      let reason = { breakpoint: "en un breakpoint", step: "tras un paso", pause: "por pausa", entry: "al inicio" }[body.reason] ?? body.text ?? body.description ?? body.reason;
      if (this.script && body.reason === "exception") reason = `por un error: ${body.text}`;
      else if (body.reason === "signal" || body.reason === "exception") {
        const number = await this.request("evaluate", { expression: "$_siginfo.si_signo", context: "watch" }).then((r) => String(r.result), () => "");
        // GDB informa de una pausa como SIGINT.
        if (number === "2") reason = "por pausa";
        else reason = `por ${signalName(number)}`;
      }
      if (epoch !== this.epoch) return;
      const missing = this.unverified.size > 0 ? ` · sin código en ${[...this.unverified.values()].join(", ")}` : "";
      this.get("#debug-status").textContent = `Detenido ${reason}${missing}`;
      this.host.setStatus(`Detenido ${reason}`);
    } catch (err) {
      if (epoch === this.epoch) this.host.setStatus(`Error al leer el estado del programa: ${String(err)}`);
    }
  }

  private async loadStack(epoch: number): Promise<void> {
    const { stackFrames } = await this.request("stackTrace", { threadId: this.threadId, startFrame: 0, levels: 50 }) as { stackFrames: Frame[] };
    if (epoch !== this.epoch) return;
    this.frames = stackFrames;
    // El primer marco con fuentes: tras un abort los de arriba son de la biblioteca de C.
    const frame = stackFrames.find((f) => f.source?.path) ?? stackFrames[0];
    if (frame) await this.selectFrame(frame, epoch);
  }

  private async selectFrame(frame: Frame, epoch: number): Promise<void> {
    this.frameId = frame.id;
    this.get("#debug-stack").replaceChildren(...this.frames.map((f) => {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "debug-frame";
      row.setAttribute("aria-current", String(f.id === frame.id));
      const name = document.createElement("span");
      name.textContent = f.name || "??";
      const where = document.createElement("span");
      where.className = "debug-muted";
      where.textContent = f.source?.path ? `${basename(f.source.path)}:${f.line}` : "sin fuentes";
      row.append(name, where);
      row.addEventListener("click", () => { if (this.state === "stopped") void this.selectFrame(f, this.epoch); });
      return row;
    }));
    if (frame.source?.path) this.host.showLocation(frame.source.path, frame.line); else this.host.clearLocation();
    await Promise.all([this.renderVariables(epoch), this.renderWatches(epoch)]);
  }

  private async renderVariables(epoch: number): Promise<void> {
    const frameId = this.frameId;
    const list = document.createElement("div");
    try {
      const { scopes } = await this.request("scopes", { frameId }) as { scopes: Array<{ name: string; variablesReference: number }> };
      for (const scope of scopes) {
        if (scope.name === "Registers" || scope.name === "Globals") continue;
        await this.renderChildren(list, scope.variablesReference, undefined, scope.name, 0, epoch);
      }
      if (!list.hasChildNodes()) list.append(this.muted("Sin variables locales."));
    } catch (err) {
      list.replaceChildren(this.muted(String(err)));
    }
    if (epoch === this.epoch && frameId === this.frameId) this.get("#debug-variables").replaceChildren(...list.childNodes);
  }

  private async renderChildren(host: HTMLElement, reference: number, indexed: number | undefined, key: string, depth: number, epoch: number): Promise<void> {
    // Un contenedor sin inicializar puede decir que tiene millones de elementos.
    const paged = (indexed ?? 0) > PAGE_SIZE;
    const { variables } = await this.request("variables", {
      variablesReference: reference, ...(paged ? { filter: "indexed", start: 0, count: PAGE_SIZE } : {}),
    }) as { variables: Variable[] };
    if (epoch !== this.epoch) return;
    for (const variable of variables.slice(0, PAGE_SIZE)) await this.renderVariable(host, variable, `${key}/${variable.name}`, depth, epoch);
    const total = Math.max(indexed ?? 0, variables.length);
    if (total > PAGE_SIZE) host.append(this.muted(`… ${total - PAGE_SIZE} elementos más`));
  }

  private async renderVariable(host: HTMLElement, variable: Variable, key: string, depth: number, epoch: number): Promise<void> {
    const expandable = variable.variablesReference > 0;
    const row = document.createElement(expandable ? "button" : "div");
    row.className = "debug-variable";
    row.style.paddingLeft = `${8 + depth * 14}px`;
    row.title = `${variable.name} = ${variable.value}`;
    const arrow = document.createElement("span");
    arrow.className = "debug-arrow";
    const name = document.createElement("span");
    name.className = "debug-name";
    name.textContent = variable.name;
    const value = document.createElement("span");
    value.className = "debug-value";
    value.textContent = variable.value;
    row.append(arrow, name, value);
    host.append(row);
    if (!expandable) return;

    const children = document.createElement("div");
    host.append(children);
    const show = async (): Promise<void> => {
      const open = this.expanded.has(key);
      row.setAttribute("aria-expanded", String(open));
      arrow.replaceChildren(icon(open ? "chevron-down" : "chevron-right"));
      children.replaceChildren();
      if (!open) return;
      try {
        await this.renderChildren(children, variable.variablesReference, variable.indexedVariables, key, depth + 1, epoch);
      } catch (err) {
        children.replaceChildren(this.muted(String(err)));
      }
    };
    row.addEventListener("click", () => {
      if (epoch !== this.epoch) return;
      if (!this.expanded.delete(key)) this.expanded.add(key);
      void show();
    });
    await show();
  }

  private async renderWatches(epoch: number): Promise<void> {
    const host = document.createElement("div");
    for (const expression of [...this.watches]) {
      const row = document.createElement("div");
      row.className = "debug-watch";
      const result = document.createElement("div");
      result.className = "debug-watch-value";
      if (this.state === "stopped" && this.frameId !== null) {
        try {
          const body = await this.request("evaluate", { expression, frameId: this.frameId, context: "watch" });
          await this.renderVariable(result, { ...body, name: expression, value: body.result }, `watch/${expression}`, 0, epoch);
        } catch (err) {
          result.append(this.muted(`${expression}: ${err instanceof Error ? err.message : String(err)}`));
        }
      } else {
        result.append(this.muted(expression));
      }
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "git-action";
      remove.append(icon("x"));
      remove.title = `Quitar ${expression}`;
      remove.setAttribute("aria-label", remove.title);
      remove.addEventListener("click", () => { this.watches = this.watches.filter((w) => w !== expression); void this.renderWatches(this.epoch); });
      row.append(result, remove);
      host.append(row);
    }
    if (epoch === this.epoch) this.get("#debug-watches").replaceChildren(...host.childNodes);
  }

  private muted(text: string): HTMLElement {
    const el = document.createElement("div");
    el.className = "debug-muted debug-note";
    el.textContent = text;
    return el;
  }

  private clearData(note: string): void {
    this.epoch++;
    this.frames = [];
    this.frameId = null;
    this.host.clearLocation();
    this.get("#debug-thread").classList.add("hidden");
    this.get("#debug-stack").replaceChildren(...(note ? [this.muted(note)] : []));
    this.get("#debug-variables").replaceChildren(...(note ? [this.muted(note)] : []));
    void this.renderWatches(this.epoch);
  }

  async resume(command: "continue" | "next" | "stepIn" | "stepOut"): Promise<void> {
    if (this.state !== "stopped") return;
    this.setState("running", "Ejecutando");
    this.clearData("Disponible cuando el programa se detenga.");
    try {
      await this.request(command, { threadId: this.threadId });
      if (command === "continue") this.console.focus();
    } catch (err) {
      if (!this.isActive()) return;
      this.host.setStatus(`El depurador no pudo continuar: ${String(err)}`);
      await this.onStopped({ reason: "pause" });
    }
  }

  async pause(): Promise<void> {
    if (this.state !== "running") return;
    try {
      await this.request("pause", { threadId: this.threadId || 1 });
    } catch (err) {
      this.host.setStatus(`No se pudo pausar: ${String(err)}`);
    }
  }

  async stop(): Promise<void> {
    if (this.isActive()) await this.finish("Depuración detenida");
  }

  private async finish(text: string): Promise<void> {
    if (!this.isActive()) return;
    this.setState("idle", text);
    this.clearData("");
    this.host.setStatus(text);
    await this.close();
  }

  private async close(): Promise<void> {
    const id = this.session;
    this.session = null;
    this.clearData("");
    for (const { reject } of this.pending.values()) reject(new Error("la depuración terminó"));
    this.pending.clear();
    if (id !== null) await invoke("debug_stop", { id }).catch(() => { /* ya estaba cerrada */ });
  }
}
