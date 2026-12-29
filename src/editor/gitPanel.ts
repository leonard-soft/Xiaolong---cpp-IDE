import { invoke } from "@tauri-apps/api/core";
import { basename, dirname } from "./workspace";
import { icon } from "./icons";

type GitFile = { path: string; original: string | null; index: string; worktree: string; conflict: boolean };
type GitStatus = {
  root: string;
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  files: GitFile[];
};
type DiffTarget = { file: GitFile; staged: boolean };

export type GitBranchChoice = { name: string; current: boolean };

export type GitHost = {
  root(): string | null;
  confirm(message: string): Promise<boolean>;
  setStatus(message: string): void;
  openFile(path: string): void;
  unsavedFiles(): string[];
  /** Git cambió archivos del disco: el editor y el árbol deben releerlos. */
  onFilesChanged(): Promise<void>;
  pickBranch(branches: GitBranchChoice[], onPick: (name: string) => void, onCreate: () => void): void;
  showDiffPanel(): void;
  /** El estado del repositorio pudo cambiar. */
  onRefresh(): void;
};

const MAX_DIFF_LINES = 5000;
const STATE_NAMES: Record<string, string> = {
  M: "modificado", A: "añadido", D: "eliminado", R: "renombrado", C: "copiado", T: "cambio de tipo", "?": "sin seguimiento", U: "conflicto",
};

export class GitPanel {
  private status: GitStatus | null = null;
  private request = 0;
  private busy = false;
  private diffTarget: DiffTarget | null = null;

  constructor(private panel: HTMLElement, private diffPanel: HTMLElement, private host: GitHost) {
    const on = (id: string, fn: () => void) => this.get(id).addEventListener("click", fn);
    on("#btn-git-refresh", () => void this.refresh());
    on("#btn-git-init", () => void this.run("Iniciando repositorio…", "Repositorio creado", () => invoke("git_init", { root: this.host.root() })));
    on("#btn-git-branch", () => void this.chooseBranch());
    on("#btn-git-pull", () => void this.pull());
    on("#btn-git-push", () => void this.push());
    on("#btn-git-commit", () => void this.commit());
    on("#btn-git-branch-cancel", () => this.toggleBranchForm(false));
    this.get("#git-branch-form").addEventListener("submit", (e) => { e.preventDefault(); void this.createBranch(); });
    this.message.addEventListener("input", () => this.syncControls());
    this.message.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void this.commit(); }
    });
    diffPanel.querySelector("#btn-diff-open")!.addEventListener("click", () => {
      if (this.status && this.diffTarget) this.host.openFile(this.absolute(this.diffTarget.file.path));
    });
  }

  private get<T extends HTMLElement>(selector: string): T { return this.panel.querySelector<T>(selector)!; }
  private get message(): HTMLTextAreaElement { return this.get("#git-message"); }
  private absolute(path: string): string { return `${this.status!.root}/${path}`; }
  private staged(): GitFile[] { return this.status?.files.filter((f) => !f.conflict && f.index !== ".") ?? []; }

  async refresh(): Promise<void> {
    const request = ++this.request;
    const root = this.host.root();
    let status: GitStatus | null = null;
    let error = "";
    if (root) {
      try {
        status = await invoke<GitStatus | null>("git_status", { root });
      } catch (err) {
        error = String(err);
      }
    }
    if (request !== this.request) return;
    this.status = status;
    this.host.onRefresh();
    if (error) this.showError(error);
    this.render(root !== null && !error);
  }

  private render(canInit: boolean): void {
    const status = this.status;
    this.get("#git-empty").classList.toggle("hidden", status !== null);
    this.get("#git-content").classList.toggle("hidden", status === null);
    this.get("#btn-git-init").classList.toggle("hidden", !canInit);
    this.get("#git-empty-text").textContent = canInit
      ? "Esta carpeta no es un repositorio Git."
      : "Abre una carpeta para ver sus cambios.";

    const count = document.querySelector<HTMLElement>("#git-count")!;
    count.textContent = status?.files.length ? String(status.files.length) : "";
    this.syncControls();
    if (!status) return;

    const branch = this.get("#btn-git-branch");
    branch.textContent = status.branch ?? "Sin rama (HEAD suelto)";
    branch.title = `Cambiar de rama${status.upstream ? ` · sigue a ${status.upstream}` : ""}`;

    const conflicts = status.files.filter((f) => f.conflict);
    const changes = status.files.filter((f) => !f.conflict && f.worktree !== ".");
    const lists = this.get("#git-lists");
    const focused = (document.activeElement as HTMLElement | null)?.dataset.gitKey;
    lists.replaceChildren(
      ...this.renderSection("Conflictos", conflicts, false),
      ...this.renderSection("Preparados", this.staged(), true),
      ...this.renderSection("Cambios", changes, false),
    );
    if (status.files.length === 0) {
      const empty = document.createElement("div");
      empty.className = "tree-empty";
      empty.textContent = "No hay cambios. Los archivos que guardes con cambios aparecerán aquí.";
      lists.append(empty);
    }
    if (focused) [...lists.querySelectorAll<HTMLElement>("[data-git-key]")].find((el) => el.dataset.gitKey === focused)?.focus();
  }

  private syncControls(): void {
    const status = this.status;
    const button = (id: string) => this.get<HTMLButtonElement>(id);
    button("#btn-git-commit").disabled = this.busy || this.staged().length === 0 || !this.message.value.trim();
    button("#btn-git-pull").disabled = this.busy || !status?.upstream;
    button("#btn-git-push").disabled = this.busy || !status?.branch || (!!status.upstream && status.ahead === 0);
    button("#btn-git-pull").textContent = status?.behind ? `Traer (${status.behind})` : "Traer";
    button("#btn-git-push").textContent = status?.ahead ? `Subir (${status.ahead})` : "Subir";
    for (const el of this.panel.querySelectorAll<HTMLButtonElement>("#btn-git-branch, #btn-git-init, #git-lists .git-action")) el.disabled = this.busy;
  }

  private renderSection(title: string, files: GitFile[], staged: boolean): HTMLElement[] {
    if (files.length === 0) return [];
    const header = document.createElement("div");
    header.className = "git-section";
    const label = document.createElement("span");
    label.textContent = `${title} (${files.length})`;
    header.append(label);
    if (staged) header.append(this.action("Quitar todo", "Quitar todos los archivos del próximo commit", () => this.setStaged(files, false)));
    // Los conflictos se marcan como resueltos uno a uno.
    else if (!files[0]!.conflict) header.append(this.action("Preparar todo", "Incluir todos estos archivos en el próximo commit", () => this.setStaged(files, true)));
    return [header, ...files.map((file) => this.renderFile(file, staged))];
  }

  private renderFile(file: GitFile, staged: boolean): HTMLElement {
    const row = document.createElement("div");
    row.className = "git-file";
    const state = file.conflict ? "U" : staged ? file.index : file.worktree;

    const open = document.createElement("button");
    open.type = "button";
    open.className = "git-file-open";
    open.dataset.gitKey = `${staged}:${file.path}`;
    open.title = `${file.original ? `${file.original} → ` : ""}${file.path} · ${STATE_NAMES[state] ?? state}`;
    const letter = document.createElement("span");
    letter.className = `git-state git-state-${state === "?" || state === "A" ? "new" : state === "D" || state === "U" ? "gone" : "changed"}`;
    letter.textContent = state === "?" ? "N" : state;
    const name = document.createElement("span");
    name.className = "git-file-name";
    name.textContent = basename(file.path);
    const dir = document.createElement("span");
    dir.className = "git-file-dir";
    dir.textContent = file.path.includes("/") ? dirname(file.path) : "";
    open.append(letter, name, dir);
    // Un conflicto se resuelve en el editor.
    open.addEventListener("click", () => { if (file.conflict) this.host.openFile(this.absolute(file.path)); else void this.showDiff({ file, staged }); });

    row.append(open);
    if (staged) row.append(this.action(icon("minus"), `Quitar ${file.path} del próximo commit`, () => this.setStaged([file], false)));
    else {
      if (!file.conflict) row.append(this.action(icon("undo-2"), `Descartar los cambios de ${file.path}`, () => this.discard(file)));
      row.append(this.action(icon("plus"), file.conflict ? `Marcar ${file.path} como resuelto` : `Preparar ${file.path}`, () => this.setStaged([file], true)));
    }
    return row;
  }

  private action(content: string | SVGSVGElement, label: string, fn: () => Promise<void>): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "git-action";
    button.append(content);
    button.title = label;
    button.setAttribute("aria-label", label);
    button.addEventListener("click", () => void fn());
    return button;
  }

  private showError(message: string): void {
    const error = this.get("#git-error");
    error.textContent = message;
    error.classList.toggle("hidden", !message);
  }

  /** Ejecuta una operación a la vez y refresca el estado, también si falla. */
  private async run(progress: string, done: string, operation: () => Promise<unknown>, touchesFiles = false): Promise<boolean> {
    if (this.busy) return false;
    this.busy = true;
    this.showError("");
    this.syncControls();
    if (progress) this.host.setStatus(progress);
    let ok = true;
    try {
      await operation();
      if (done) this.host.setStatus(done);
    } catch (err) {
      ok = false;
      this.showError(String(err));
      this.host.setStatus("Git: la operación falló; revisa el panel Git");
    }
    this.busy = false;
    if (touchesFiles) await this.host.onFilesChanged();
    await this.refresh();
    if (this.diffTarget && !this.diffPanel.classList.contains("hidden")) await this.reloadDiff();
    return ok;
  }

  private async setStaged(files: GitFile[], stage: boolean): Promise<void> {
    const root = this.status!.root;
    const paths = files.flatMap((f) => (!stage && f.original ? [f.path, f.original] : [f.path]));
    await this.run("", "", () => invoke(stage ? "git_stage" : "git_unstage", { root, paths }));
  }

  private async discard(file: GitFile): Promise<void> {
    const root = this.status!.root;
    const untracked = file.worktree === "?";
    const ok = await this.host.confirm(untracked
      ? `"${file.path}" no está en Git: se borrará del disco y no se podrá recuperar. ¿Borrarlo?`
      : `Se perderán los cambios sin preparar de "${file.path}". ¿Descartarlos?`);
    if (!ok) return;
    await this.run("", `Cambios descartados: ${basename(file.path)}`, () => invoke("git_discard", { root, path: file.path, untracked }), true);
  }

  private async commit(): Promise<void> {
    if (this.get<HTMLButtonElement>("#btn-git-commit").disabled) return;
    const unsaved = this.host.unsavedFiles();
    if (unsaved.length > 0 && !(await this.host.confirm(`Hay cambios sin guardar que no entrarán en el commit: ${unsaved.join(", ")}. ¿Continuar?`))) return;
    const root = this.status!.root;
    const message = this.message.value;
    if (await this.run("Creando commit…", "Commit creado", () => invoke("git_commit", { root, message }))) {
      this.message.value = "";
      this.syncControls();
    }
  }

  private async push(): Promise<void> {
    const { root, upstream } = this.status!;
    await this.run("Subiendo commits…", "Commits subidos", () => invoke("git_push", { root, hasUpstream: upstream !== null }));
  }

  private async pull(): Promise<void> {
    if (this.blockedByUnsaved()) return;
    const root = this.status!.root;
    await this.run("Trayendo cambios…", "Rama actualizada", () => invoke("git_pull", { root }), true);
  }

  private blockedByUnsaved(): boolean {
    const unsaved = this.host.unsavedFiles();
    if (unsaved.length > 0) this.showError(`Guarda o descarta antes los cambios de: ${unsaved.join(", ")}`);
    return unsaved.length > 0;
  }

  async chooseBranch(): Promise<void> {
    if (!this.status || this.busy) return;
    const { root, branch } = this.status;
    try {
      const names = await invoke<string[]>("git_branches", { root });
      this.host.pickBranch(
        names.map((name) => ({ name, current: name === branch })),
        (name) => void this.switchBranch(name, false),
        () => this.toggleBranchForm(true),
      );
    } catch (err) {
      this.showError(String(err));
    }
  }

  private toggleBranchForm(show: boolean): void {
    this.get("#git-branch-form").classList.toggle("hidden", !show);
    const input = this.get<HTMLInputElement>("#git-branch-name");
    input.value = "";
    if (show) input.focus(); else this.get("#btn-git-branch").focus();
  }

  private async createBranch(): Promise<void> {
    const name = this.get<HTMLInputElement>("#git-branch-name").value.trim();
    if (name && (await this.switchBranch(name, true))) this.toggleBranchForm(false);
  }

  private async switchBranch(branch: string, create: boolean): Promise<boolean> {
    if (branch === this.status?.branch) return false;
    // Crear una rama no toca los archivos, así que lo no guardado no corre peligro.
    if (!create && this.blockedByUnsaved()) return false;
    const root = this.status!.root;
    return await this.run(`Cambiando a ${branch}…`, `Rama activa: ${branch}`, () => invoke("git_switch", { root, branch, create }), !create);
  }

  /** Deja el panel de diferencias a otro contenido. */
  releaseDiff(): void {
    this.diffTarget = null;
  }

  private async showDiff(target: DiffTarget): Promise<void> {
    this.diffPanel.classList.remove("is-history");
    this.diffTarget = target;
    this.host.showDiffPanel();
    await this.reloadDiff();
  }

  private async reloadDiff(): Promise<void> {
    const target = this.diffTarget;
    if (!target || !this.status) return;
    const { file, staged } = target;
    this.diffPanel.querySelector("#diff-title")!.textContent = `${file.path}${staged ? " (preparado)" : ""}`;
    const output = this.diffPanel.querySelector<HTMLElement>("#diff-output")!;
    let text: string;
    try {
      text = await invoke<string>("git_diff", { root: this.status.root, path: file.path, staged, untracked: file.worktree === "?" });
    } catch (err) {
      text = String(err);
    }
    if (this.diffTarget !== target) return;
    const lines = text.replace(/\r/g, "").replace(/\n$/, "").split("\n");
    const hidden = lines.length - MAX_DIFF_LINES;
    let inHunk = false;
    output.replaceChildren(...lines.slice(0, MAX_DIFF_LINES).map((line) => {
      const row = document.createElement("span");
      if (line.startsWith("@@")) inHunk = true;
      row.className = line.startsWith("@@") ? "diff-hunk"
        : !inHunk ? "diff-meta"
        : line.startsWith("+") ? "diff-add"
        : line.startsWith("-") ? "diff-del" : "";
      row.textContent = `${line}\n`;
      return row;
    }));
    if (!text.trim()) output.textContent = "Sin diferencias.";
    else if (hidden > 0) output.append(`… ${hidden} líneas más`);
  }
}
