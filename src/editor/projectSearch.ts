import { invoke } from "@tauri-apps/api/core";
import { basename } from "./workspace";

type SearchMatch = { path: string; line: number; character: number; text: string };
type SearchResult = { matches: SearchMatch[]; truncated: boolean };

export async function listProjectFiles(root: string): Promise<string[]> {
  return await invoke<string[]>("project_list_files", { root });
}

export function relativePath(path: string, root: string): string {
  const normalized = path.replace(/\\/g, "/");
  const prefix = `${root.replace(/\\/g, "/").replace(/\/+$/, "")}/`;
  return normalized.startsWith(prefix) ? normalized.slice(prefix.length) : normalized;
}

/** Diálogo de búsqueda de texto en todos los archivos del proyecto. */
export class ProjectSearch {
  private root = "";
  private timer: number | null = null;
  private request = 0;

  constructor(
    private overlay: HTMLElement,
    private onPick: (path: string, line: number, character: number) => void,
  ) {
    this.input.addEventListener("input", () => this.schedule());
    this.caseCheckbox.addEventListener("change", () => this.schedule());
    this.get("#btn-project-search-close").addEventListener("click", () => this.close());
    overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) this.close(); });
    overlay.addEventListener("keydown", (e) => this.onKey(e));
  }

  private get<T extends HTMLElement>(selector: string): T { return this.overlay.querySelector<T>(selector)!; }
  private get input(): HTMLInputElement { return this.get("#project-search-input"); }
  private get caseCheckbox(): HTMLInputElement { return this.get("#project-search-case"); }
  private get hint(): HTMLElement { return this.get("#project-search-hint"); }
  private get results(): HTMLElement { return this.get("#project-search-results"); }

  open(root: string, query: string): void {
    this.root = root;
    this.overlay.classList.remove("hidden");
    if (query) this.input.value = query;
    this.input.focus();
    this.input.select();
    void this.search();
  }

  close(): void {
    this.request++;
    this.overlay.classList.add("hidden");
  }

  private onKey(event: KeyboardEvent): void {
    if (event.key === "Escape") { event.preventDefault(); this.close(); return; }
    const rows = [...this.results.querySelectorAll<HTMLElement>(".lsp-result-row")];
    const index = rows.indexOf(document.activeElement as HTMLElement);
    if (event.key === "ArrowDown") { event.preventDefault(); rows[Math.min(index + 1, rows.length - 1)]?.focus(); }
    else if (event.key === "ArrowUp") { event.preventDefault(); (rows[index - 1] ?? this.input).focus(); }
    else if (event.key === "Enter" && event.target === this.input) { event.preventDefault(); rows[0]?.click(); }
  }

  private schedule(): void {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => { this.timer = null; void this.search(); }, 250);
  }

  private async search(): Promise<void> {
    const request = ++this.request;
    const query = this.input.value;
    if (!query) {
      this.results.textContent = "";
      this.hint.textContent = "Escribe para buscar en los archivos guardados";
      return;
    }
    try {
      const result = await invoke<SearchResult>("project_search", {
        root: this.root, query, caseSensitive: this.caseCheckbox.checked,
      });
      if (request === this.request) this.render(result);
    } catch (err) {
      if (request === this.request) this.hint.textContent = `Error al buscar: ${String(err)}`;
    }
  }

  private render({ matches, truncated }: SearchResult): void {
    const files = new Set(matches.map((m) => m.path)).size;
    this.hint.textContent = matches.length === 0
      ? "Sin resultados"
      : `${matches.length}${truncated ? "+" : ""} línea(s) en ${files} archivo(s)`;
    this.results.replaceChildren(...matches.map((match) => {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "lsp-result-row";
      row.title = relativePath(match.path, this.root);
      const where = document.createElement("span");
      where.className = "lsp-result-where";
      where.textContent = `${basename(match.path)}:${match.line + 1}`;
      const text = document.createElement("code");
      text.className = "lsp-result-snippet";
      text.textContent = match.text;
      row.append(where, text);
      row.addEventListener("click", () => { this.close(); this.onPick(match.path, match.line, match.character); });
      return row;
    }));
  }
}
