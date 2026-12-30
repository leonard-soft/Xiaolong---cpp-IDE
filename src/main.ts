import { getCurrentWindow } from "@tauri-apps/api/window";
import { confirm } from "@tauri-apps/plugin-dialog";
import { Annotation, Compartment, EditorState, Prec, Transaction, type Extension, type StateEffect } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, highlightActiveLineGutter, highlightActiveLine, drawSelection, rectangularSelection, crosshairCursor, type ViewUpdate } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab, insertNewline, insertNewlineAndIndent, moveLineUp, moveLineDown, copyLineDown, deleteLine, toggleBlockComment, toggleComment, addCursorAbove, addCursorBelow, selectLine } from "@codemirror/commands";
import { acceptCompletion, autocompletion, closeBrackets, closeBracketsKeymap, type CompletionContext, type CompletionSource } from "@codemirror/autocomplete";
import { gotoLine, searchKeymap, highlightSelectionMatches } from "@codemirror/search";
import { bracketMatching, codeFolding, foldAll, foldCode, foldGutter, foldState, unfoldAll, unfoldCode, indentOnInput, indentUnit, syntaxHighlighting } from "@codemirror/language";

import { ALLOWED_TAB_SIZES, CPP_SNIPPETS, DEFAULT_SETTINGS } from "./editor/constants";
import { cppSnippetSource, formatSnippetPreview, insertSnippet } from "./editor/snippets";
import { loadSettings, saveSettings } from "./editor/settings";
import { wordHighlightExtension } from "./editor/wordHighlight";
import { StickyScroll } from "./editor/stickyScroll";
import { Minimap } from "./editor/minimap";
import { diagnosticsField, diagnosticsGutter, lspHoverExtension, LspClient, type LspCodeAction, type LspDiagnostic, type LspLocation, type LspRenameEdit } from "./editor/lsp";
import { clearInlayHints, inlayHintsField, setInlayHints } from "./editor/inlayHints";
import { detectProjectConfig, PROJECT_CONFIG_KINDS, renderProjectConfig } from "./editor/projectConfig";
import {
  cleanProject, cmakeStatus, createCmakeProject, DEFAULT_PROJECT_SETTINGS, formatList,
  loadDefaultTask, loadProjectSettings, newProject, reconfigureCmake, saveProjectSettings, splitList,
  type BuildResult, type ConfigFormat, type ProfileId, type ProjectProfile, type ProjectSettings, type ProjectTargetKind,
} from "./editor/projectSettings";
import { onTaskOutput, runFile, runTask, sendTaskInput, stopTask, type TaskId, type TaskOutputEvent } from "./editor/taskRunner";
import { ProblemCollector, resolveProblemPath, type Problem } from "./editor/problemMatchers";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { breakpointExtension, BreakpointStore, editConditionAtCursor, setBreakpoints, setStopLine, toggleBreakpointAtCursor } from "./editor/breakpoints";
import { Debugger } from "./editor/debugger";
import type { AgentPanel, EditorContext } from "./editor/agentPanel";
import { conflictExtension } from "./editor/conflicts";
import { ghostTextExtension } from "./editor/ghostText";
import { blameExtension, gitGutterExtension, setGitBase } from "./editor/gitGutter";
import { GitPanel } from "./editor/gitPanel";
import { GithubAccount } from "./editor/github";
import { basicCompletion, canDebug, isCppPath, isMarkdown, languageExtension, runKind } from "./editor/languages";
import { lineDiff } from "./editor/lineDiff";
import { makeDraggable, type DropZone } from "./editor/fileDrag";
import type { MarkdownPreview } from "./editor/markdownPreview";
import type { NotebookView } from "./editor/notebook";
import { signatureHelpExtension } from "./editor/signatureHelp";
import { listProjectFiles, ProjectSearch, relativePath } from "./editor/projectSearch";
import { loadAgentPanel, loadPanelHeight, loadSession, saveAgentPanel, savePanelHeight, saveSession } from "./editor/session";
import { Shortcuts } from "./editor/shortcuts";
import { TerminalTabs } from "./editor/terminalTabs";
import { timeAgo } from "./editor/time";
import { renderOutline, renderSymbolSearchResults, type SymbolTarget } from "./editor/symbols";
import { basename, createFile, createFolder, dirname, diskText, fileIcon, isTextLike, languageNameForPath, listDir, pathFromUri, pickFolder, readFile, removePath, renamePath, writeFile, type FsEntry } from "./editor/workspace";
import { hydrateIcons, icon } from "./editor/icons";
import { codeHighlight, isDarkTheme, UI_THEMES } from "./editor/themes";
import type { EditorSettings, FindMatch } from "./editor/types";

const BASE_DEFAULT_KEYMAP = defaultKeymap.filter((b) => b.run !== toggleComment && b.run !== toggleBlockComment);
const EDITING_KEYMAP = [
  { key: "Mod-Shift-k", run: deleteLine },
  { key: "Alt-ArrowUp", run: moveLineUp },
  { key: "Alt-ArrowDown", run: moveLineDown },
  { key: "Shift-Alt-ArrowDown", run: copyLineDown },
  { key: "Mod-l", run: selectLine },
  { key: "Mod-Alt-ArrowUp", run: addCursorAbove },
  { key: "Mod-Alt-ArrowDown", run: addCursorBelow },
  ...BASE_DEFAULT_KEYMAP, ...historyKeymap, indentWithTab,
];
/** Salida del final de una tarea que se envía al agente. */
const MAX_FAILURE_OUTPUT = 6000;
const UPDATE_CHECK_KEY = "cpp-ide.update-check.v1";
const DAY = 24 * 3600 * 1000;
/** Una celda de cuaderno crece con su contenido en lugar de tener su propia barra. */
const CELL_THEME = EditorView.theme({ "&": { height: "auto" }, ".cm-content": { padding: "8px 0" }, ".cm-line": { padding: "0 12px" } });

type OpenFile = {
  path: string;
  name: string;
  content: string;
  savedContent: string;
  scrollTop: number;
  /** Cuaderno que se muestra como texto porque su contenido no se pudo interpretar. */
  asText?: boolean;
};

/** Cada uno de los editores visibles: uno, o dos con la vista dividida. */
type Pane = { el: HTMLElement; title: HTMLElement; notebookEl: HTMLElement; view: EditorView; path: string | null; sticky: StickyScroll };

/** Cambio que no debe repetirse en el otro editor: ya viene de él o reemplaza el archivo mostrado. */
const localChange = Annotation.define<boolean>();

type PaletteCommand = {
  id: string;
  label: string;
  category: string;
  shortcut?: string;
  run: () => void;
};

class EditorApp {
  private panes: Pane[] = [];
  /** Editor activo: el último que tuvo el foco. */
  private pane!: Pane;
  private get view(): EditorView { return this.pane?.view; }
  private get activePath(): string | null { return this.pane?.path ?? null; }
  private set activePath(path: string | null) { this.pane.path = path; }
  private cursorPosEl = this.mustGet<HTMLElement>("#cursor-pos");
  private statusMessageEl = this.mustGet<HTMLElement>("#status-message");
  private dirtyDotEl = this.mustGet<HTMLElement>("#dirty-dot");
  private lspInfoEl = this.mustGet<HTMLButtonElement>("#lsp-info");
  private diagInfoEl = this.mustGet<HTMLElement>("#diag-info");
  private fileNameEl = this.mustGet<HTMLElement>("#file-name");
  private editorMetaEl = this.mustGet<HTMLElement>("#editor-meta");
  private tabsEl = this.mustGet<HTMLElement>("#tabs");
  private fileTreeEl = this.mustGet<HTMLElement>("#file-tree");
  private projectConfigEl = this.mustGet<HTMLElement>("#project-config");
  private outlineEl = this.mustGet<HTMLElement>("#outline");

  private settings: EditorSettings;
  private terminal: TerminalTabs;
  private shortcuts: Shortcuts;
  private projectSearch: ProjectSearch;
  private git: GitPanel;
  /** El panel de agentes y la vista previa se cargan la primera vez que se abren. */
  private agents: AgentPanel | null = null;
  private agentsLoading: Promise<AgentPanel> | null = null;
  private preview: MarkdownPreview | null = null;
  private previewLoading: Promise<MarkdownPreview> | null = null;
  /** Markdown que se ve en la vista previa: sigue ahí aunque se cierre su pestaña. */
  private previewPath: string | null = null;
  private github: GithubAccount;
  private debug: Debugger;
  private breakpoints = new BreakpointStore();
  private debugLocation: { path: string; line: number } | null = null;
  private autoSaveTimer: number | null = null;
  private languageCompartment = new Compartment();
  private highlightCompartment = new Compartment();
  private historyCompartment = new Compartment();
  private indentCompartment = new Compartment();
  private enterKeymapCompartment = new Compartment();
  private bracketCompartment = new Compartment();
  private bracketMatchingCompartment = new Compartment();
  private commentCompartment = new Compartment();
  private foldingCompartment = new Compartment();
  private snippetsCompartment = new Compartment();
  private wordHighlightCompartment = new Compartment();
  private inlayHintsCompartment = new Compartment();
  private themeCompartment = new Compartment();
  private blameCompartment = new Compartment();
  private ghostCompartment = new Compartment();

  private settingsOverlay = this.mustGet<HTMLElement>("#settings-overlay");
  private commandsOverlay = this.mustGet<HTMLElement>("#commands-overlay");
  private commandsDoneBtn = this.mustGet<HTMLButtonElement>("#btn-commands-done");
  private snippetGridEl = this.mustGet<HTMLElement>("#snippet-grid");
  private tabSizeSelect = this.mustGet<HTMLSelectElement>("#setting-tab-size");
  private indentStyleSelect = this.mustGet<HTMLSelectElement>("#setting-indent-style");
  private uiThemeGrid = this.mustGet<HTMLElement>("#setting-ui-theme");
  private uiAccentSelect = this.mustGet<HTMLSelectElement>("#setting-ui-accent");
  private uiDensitySelect = this.mustGet<HTMLSelectElement>("#setting-ui-density");
  private autoIndentCheckbox = this.mustGet<HTMLInputElement>("#setting-auto-indent");
  private autoCloseCheckbox = this.mustGet<HTMLInputElement>("#setting-auto-close");
  private bracketMatchingCheckbox = this.mustGet<HTMLInputElement>("#setting-bracket-matching");
  private quickCommentsCheckbox = this.mustGet<HTMLInputElement>("#setting-quick-comments");
  private codeFoldingCheckbox = this.mustGet<HTMLInputElement>("#setting-code-folding");
  private snippetsCheckbox = this.mustGet<HTMLInputElement>("#setting-snippets");
  private wordHighlightCheckbox = this.mustGet<HTMLInputElement>("#setting-word-highlight");
  private stickyScrollCheckbox = this.mustGet<HTMLInputElement>("#setting-sticky-scroll");
  private minimapCheckbox = this.mustGet<HTMLInputElement>("#setting-minimap");
  private autoSaveCheckbox = this.mustGet<HTMLInputElement>("#setting-auto-save");
  private gitBlameCheckbox = this.mustGet<HTMLInputElement>("#setting-git-blame");
  private updatesCheckbox = this.mustGet<HTMLInputElement>("#setting-updates");
  private aiModelSelect = this.mustGet<HTMLSelectElement>("#setting-ai-model");
  private inlayHintsCheckbox = this.mustGet<HTMLInputElement>("#setting-inlay-hints");

  private findBar = this.mustGet<HTMLElement>("#find-bar");
  private findInput = this.mustGet<HTMLInputElement>("#find-input");
  private replaceInput = this.mustGet<HTMLInputElement>("#replace-input");
  private replaceRow = this.mustGet<HTMLElement>("#replace-row");
  private findCountEl = this.mustGet<HTMLElement>("#find-count");
  private findHintEl = this.mustGet<HTMLElement>("#find-hint");
  private optCaseBtn = this.mustGet<HTMLButtonElement>("#opt-case");
  private optWordBtn = this.mustGet<HTMLButtonElement>("#opt-word");
  private optRegexBtn = this.mustGet<HTMLButtonElement>("#opt-regex");

  private findMatches: FindMatch[] = [];
  private activeMatchIndex = -1;

  private minimap: Minimap;
  private lsp: LspClient;

  // Workspace / tabs
  private workspaceRoot: string | null = null;
  private openFiles: OpenFile[] = [];
  private notebooks = new Map<OpenFile, NotebookView>();
  private expandedDirs = new Set<string>();
  private outlineTimer: number | null = null;
  private symbolSearchRows: HTMLElement[] = [];
  private symbolSearchTargets: SymbolTarget[] = [];
  private symbolSearchIndex = -1;
  private inlayHintTimer: number | null = null;
  private configTimer: number | null = null;
  private projectConfiguration: ProjectSettings | null = null;
  private configSummary = "Configuración: sin detectar";
  private taskUnlisten: (() => void) | null = null;
  private currentTask: TaskId | "file" | null = null;
  private taskRunning = false;
  private taskStopping = false;
  private taskOutputLength = 0;
  /** Última línea aún incompleta de cada flujo, pendiente de analizar. */
  private taskPartialLines = { stdout: "", stderr: "" };
  private problems = new ProblemCollector();
  private problemsVisible = false;
  private diagnostics: LspDiagnostic[] = [];
  /** Última tarea que falló, para pedir ayuda a un agente. */
  private failure: { command: string; output: string } | null = null;
  private aiError = "";

  constructor() {
    this.settings = loadSettings();
    hydrateIcons(document);
    this.applyUiSettings();
    this.renderThemeGrid();
    this.syncSettingsControls();
    this.renderSnippetGrid();
    this.minimap = new Minimap(this.mustGet<HTMLElement>("#minimap"));
    this.lsp = new LspClient();
    this.shortcuts = new Shortcuts(this.mustGet<HTMLElement>("#shortcut-list"));
    this.terminal = new TerminalTabs(
      this.mustGet<HTMLElement>("#terminal-panel"), this.mustGet<HTMLElement>("#terminal-tabs"), this.mustGet<HTMLElement>("#terminal-area"),
      (options) => invoke<number>("terminal_open", { cwd: this.workspaceRoot, ...options }),
      (err) => this.setStatus(`No se pudo abrir la terminal: ${String(err)}`),
      () => { this.terminal.hide(); this.view.focus(); },
    );
    this.debug = new Debugger(this.mustGet<HTMLElement>("#debug-panel"), this.breakpoints, {
      setStatus: (message) => this.setStatus(message),
      showPanel: () => this.showBottomPanel("#debug-panel"),
      showLocation: (path, line) => this.showDebugLocation(path, line),
      clearLocation: () => { this.debugLocation = null; this.markDebugLocation(); },
    });
    this.projectSearch = new ProjectSearch(
      this.mustGet<HTMLElement>("#project-search-overlay"),
      {
        openMatch: (path, line, character) => void this.navigateToUri(path, line, character),
        confirm: (message) => confirm(message),
        unsavedFiles: () => this.unsavedFiles(),
        onFilesChanged: async () => { await this.syncOpenFilesFromDisk(); await this.git.refresh(); },
      },
    );
    this.git = new GitPanel(this.mustGet<HTMLElement>("#sidebar-git"), this.mustGet<HTMLElement>("#diff-panel"), {
      root: () => this.workspaceRoot,
      confirm: (message) => confirm(message),
      setStatus: (message) => this.setStatus(message),
      openFile: (path) => void this.openFile(path),
      unsavedFiles: () => this.unsavedFiles(),
      onFilesChanged: async () => { await this.syncOpenFilesFromDisk(); await this.renderFileTree(); },
      pickBranch: (branches, onPick, onCreate) => this.showPalette([
        ...branches.map(({ name, current }) => ({ id: name, label: name, category: current ? "Actual" : "Rama", run: () => onPick(name) })),
        { id: "\0new", label: "Crear rama nueva…", category: "Git", run: onCreate },
      ], "Cambiar de rama", "Nombre de la rama"),
      showDiffPanel: () => this.showBottomPanel("#diff-panel"),
      onRefresh: () => { for (const pane of this.panes) void this.loadGitBase(pane); },
    });
    this.github = new GithubAccount(this.mustGet<HTMLElement>("#github-account"), {
      setStatus: (message) => this.setStatus(message),
      pickRepo: (repos, onPick) => this.showPalette(
        repos.map((repo) => ({ id: repo.name, label: repo.name, category: repo.private ? "Privado" : "Público", run: () => onPick(repo) })),
        "Clonar de GitHub", "Nombre del repositorio",
      ),
      openFolder: (path) => this.openWorkspace(path),
    });

    this.panes = [this.createPane()];
    this.setActivePane(this.panes[0]!);
    this.lsp.onStatus = ({ state, label, detail }) => {
      this.lspInfoEl.textContent = label;
      this.lspInfoEl.title = detail;
      this.lspInfoEl.classList.toggle("is-match", state === "ready");
      this.lspInfoEl.classList.toggle("is-off", state === "error");
      this.lspInfoEl.disabled = state !== "missing";
      if (state === "error") this.setStatus(detail);
      if (state === "ready") {
        void this.refreshOutline();
        this.scheduleInlayHints(500);
      }
    };
    this.lsp.onDiagnostics = (summary, diagnostics) => {
      this.diagnostics = diagnostics;
      const errs = diagnostics.filter((d) => d.severity === 1).length;
      this.diagInfoEl.textContent = diagnostics.length > 0 ? summary : "Sin problemas";
      this.diagInfoEl.classList.toggle("is-error", errs > 0);
      this.diagInfoEl.classList.toggle("is-warn", errs === 0 && diagnostics.length > 0);
    };
    this.lsp.onNavigate = (target) => void this.navigateToUri(target.uri, target.line, target.character);

    this.applyVisualSettings();
    this.bindEvents();
    this.updateStatus();
    this.renderTabs();
    this.renderEmptyEditorState();
    this.setStatus("Listo · abre una carpeta para empezar");
    this.syncTaskInputsFromSettings();
    void this.restoreSession();
    window.setTimeout(() => void this.checkUpdates(), 5000);
  }

  // -------------------------
  // Editores (vista dividida)
  // -------------------------

  private createPane(): Pane {
    const el = document.createElement("div");
    el.className = "editor-pane";
    const header = document.createElement("div");
    header.className = "pane-header";
    const title = document.createElement("span");
    title.className = "pane-title";
    const close = document.createElement("button");
    close.type = "button";
    close.className = "tab-close";
    close.append(icon("x"));
    close.title = "Cerrar este editor";
    close.setAttribute("aria-label", close.title);
    header.append(title, close);
    const stickyEl = document.createElement("div");
    stickyEl.className = "sticky-scroll hidden";
    stickyEl.setAttribute("aria-hidden", "true");
    const host = document.createElement("div");
    host.className = "editor-host";
    host.setAttribute("aria-label", "Editor de código");
    const notebookEl = document.createElement("div");
    notebookEl.className = "notebook-host";
    el.append(header, stickyEl, host, notebookEl);
    this.mustGet<HTMLElement>("#editor-panes").append(el);

    const pane: Pane = { el, title, notebookEl, path: null, sticky: new StickyScroll(stickyEl), view: undefined! };
    pane.view = new EditorView({ parent: host, state: EditorState.create({ doc: "", extensions: this.paneExtensions(pane) }) });
    pane.sticky.attach(pane.view);
    pane.sticky.setEnabled(this.settings.stickyScroll);
    pane.view.scrollDOM.addEventListener("scroll", () => { pane.sticky.update(); if (pane === this.pane) this.minimap.scheduleSync(); });
    for (const area of [pane.view.dom, notebookEl]) area.addEventListener("focusin", () => this.activatePane(pane));
    close.addEventListener("click", () => this.closePane(pane));
    return pane;
  }

  private paneExtensions(pane: Pane): Extension {
    return [
      breakpointExtension(
        () => pane.path !== null && canDebug(pane.path),
        (breakpoints, edited) => {
          if (!pane.path) return;
          this.breakpoints.set(pane.path, breakpoints);
          if (!edited) return;
          this.twinOf(pane)?.view.dispatch({ effects: setBreakpoints.of(breakpoints) });
          void this.debug.syncBreakpoints(pane.path);
        },
      ),
      lineNumbers(), highlightActiveLineGutter(),
      gitGutterExtension(),
      conflictExtension(() => this.setStatus("Conflictos resueltos: guarda el archivo y márcalo como resuelto en el panel Git")),
      this.blameCompartment.of(this.blameExtensions(pane)),
      this.ghostCompartment.of(this.ghostExtensions()),
      EditorState.phrases.of({ "Go to line": "Ir a la línea", go: "Ir" }),
      diagnosticsGutter,
      this.foldingCompartment.of(this.foldingExtensions()),
      drawSelection(), EditorState.allowMultipleSelections.of(true), rectangularSelection(), crosshairCursor(),
      this.indentCompartment.of(this.indentExtensions()), indentOnInput(),
      this.bracketMatchingCompartment.of(this.bracketMatchingExtensions()),
      this.bracketCompartment.of(this.bracketExtensions()),
      this.snippetsCompartment.of(this.snippetsExtensions()),
      this.wordHighlightCompartment.of(this.wordHighlightExtensions()),
      this.inlayHintsCompartment.of(this.inlayHintsExtensions()),
      diagnosticsField, ...lspHoverExtension(this.lsp),
      this.historyCompartment.of(history()), highlightActiveLine(), highlightSelectionMatches(),
      this.languageCompartment.of([]), this.highlightCompartment.of(this.highlightExtension()),
      signatureHelpExtension(this.lsp),
      this.enterKeymapCompartment.of(this.enterKeymapExtension()),
      this.commentCompartment.of(this.commentExtensions()),
      keymap.of([...EDITING_KEYMAP, ...searchKeymap]),
      EditorView.clickAddsSelectionRange.of((e) => e.altKey),
      EditorView.lineWrapping, this.themeCompartment.of(this.editorThemeExtension()), EditorView.updateListener.of((update) => this.onPaneUpdate(pane, update)),
    ];
  }

  private onPaneUpdate(pane: Pane, update: ViewUpdate): void {
    if (update.docChanged) {
      const file = this.openFiles.find((f) => f.path === pane.path);
      if (file && !this.isNotebook(file)) file.content = update.state.doc.toString();
      if (pane.path === this.previewPath) this.preview?.scheduleRender();
      const twin = this.twinOf(pane);
      for (const tr of update.transactions) {
        if (!twin || !tr.docChanged || tr.annotation(localChange)) continue;
        twin.view.dispatch({ changes: tr.changes, annotations: [localChange.of(true), Transaction.addToHistory.of(false)] });
      }
    }
    if (update.geometryChanged || update.docChanged || update.viewportChanged) pane.sticky.update();
    if (pane !== this.pane) return;

    const foldChanged = update.startState.field(foldState, false) !== update.state.field(foldState, false);
    if (update.docChanged || update.selectionSet || foldChanged) this.updateStatus();
    if (update.docChanged) {
      this.refreshFindMatches({ preserveActive: true, reveal: false });
      this.minimap.render();
      this.lsp.scheduleChange(update.state.doc.toString());
      this.scheduleInlayHints();
      this.scheduleOutlineRefresh();
      this.scheduleAutoSave();
    }
    if (update.docChanged || update.selectionSet) this.agents?.refreshContext();
    if (update.geometryChanged || update.docChanged || update.viewportChanged) this.minimap.scheduleSync();
    if (update.docChanged || update.selectionSet) this.syncDirty();
  }

  /** El otro editor, si muestra el mismo archivo que `pane`. */
  private twinOf(pane: Pane): Pane | undefined {
    return this.panes.find((other) => other !== pane && other.path !== null && other.path === pane.path);
  }

  /** Editor que muestra `path`; el activo tiene preferencia. */
  private paneFor(path: string): Pane | undefined {
    return this.activePath === path ? this.pane : this.panes.find((pane) => pane.path === path);
  }

  private setActivePane(pane: Pane): void {
    this.pane = pane;
    for (const other of this.panes) other.el.classList.toggle("active", other === pane);
    this.lsp.setView(pane.view);
    this.minimap.attach(pane.view);
  }

  private activatePane(pane: Pane): void {
    if (pane === this.pane || !this.panes.includes(pane)) return;
    this.setActivePane(pane);
    this.followPreview();
    this.showActiveFile();
  }

  private toggleSplit(): void {
    const other = this.panes.find((pane) => pane !== this.pane);
    if (other) { this.closePane(other); return; }
    const active = this.getActiveFile();
    if (!active) { this.setStatus("Abre un archivo para dividir el editor"); return; }
    active.scrollTop = this.scrollerOf(this.pane).scrollTop;
    this.splitWith(active).view.focus();
  }

  private splitWith(file: OpenFile, side: "left" | "right" = "right"): Pane {
    const panesEl = this.mustGet<HTMLElement>("#editor-panes");
    const divider = this.createDivider(panesEl);
    const pane = this.createPane();
    if (side === "left") { panesEl.prepend(pane.el, divider); this.panes.unshift(pane); }
    else { pane.el.before(divider); this.panes.push(pane); }
    panesEl.classList.add("is-split");
    this.mustGet<HTMLElement>("#btn-split").setAttribute("aria-pressed", "true");
    this.showInPane(pane, file);
    return pane;
  }

  /** Abre `path` en el otro editor y divide la vista si hace falta. */
  private async openBeside(path: string): Promise<void> {
    await this.openAt(path, this.panes.find((pane) => pane !== this.pane) ?? "right");
  }

  /** Abre `path` en un editor concreto o en uno nuevo a un lado del que hay. */
  private async openAt(path: string, place: Pane | "left" | "right"): Promise<void> {
    const file = await this.loadFile(path);
    if (!file) return;
    if (!this.activePath) { this.switchToFile(path); return; }
    for (const pane of this.panes) {
      const shown = this.openFiles.find((f) => f.path === pane.path);
      if (shown) shown.scrollTop = this.scrollerOf(pane).scrollTop;
    }
    const target = typeof place === "string" ? (this.panes.length > 1 ? this.pane : this.splitWith(file, place)) : this.panes.includes(place) ? place : this.pane;
    if (target.path !== path) this.showInPane(target, file);
    this.setActivePane(target);
    this.followPreview();
    this.showActiveFile();
    target.view.focus();
  }

  /** Suelta un archivo en `pane`; si ya se veía en el otro editor, los dos se intercambian. */
  private async dropInPane(path: string, pane: Pane): Promise<void> {
    const other = this.panes.find((p) => p !== pane && p.path === path);
    const replaced = this.openFiles.find((f) => f.path === pane.path);
    await this.openAt(path, pane);
    if (other && replaced && replaced.path !== path && this.panes.includes(other)) this.showInPane(other, replaced);
  }

  /** Zona del editor bajo el puntero: un lado para dividir, o el editor entero para abrirlo ahí. */
  private dropZone(path: string, x: number, y: number): DropZone | null {
    const inside = (box: DOMRect) => x >= box.left && x < box.right && y >= box.top && y < box.bottom;
    const zone = ({ left, top, width, height }: DOMRect, drop: () => void): DropZone => ({ left, top, width, height, drop });
    if (!this.activePath) {
      const box = this.mustGet<HTMLElement>(".editor-main").getBoundingClientRect();
      return inside(box) ? zone(box, () => void this.openFile(path)) : null;
    }
    const pane = this.panes.find(({ el }) => inside(el.getBoundingClientRect()));
    if (!pane) return null;
    const box = pane.el.getBoundingClientRect();
    const share = (x - box.left) / box.width;
    if (this.panes.length > 1 || (share > 0.3 && share < 0.7)) return zone(box, () => void this.dropInPane(path, pane));
    const side = share <= 0.3 ? "left" : "right";
    const half = box.width / 2;
    return zone(new DOMRect(side === "left" ? box.left : box.left + half, box.top, half, box.height), () => void this.openAt(path, side));
  }

  private createDivider(panesEl: HTMLElement): HTMLElement {
    const divider = document.createElement("div");
    divider.className = "pane-divider";
    divider.tabIndex = 0;
    divider.setAttribute("role", "separator");
    divider.setAttribute("aria-orientation", "vertical");
    divider.setAttribute("aria-label", "Ancho de los editores");
    let share = 50;
    const resize = (next: number) => {
      share = Math.min(80, Math.max(20, next));
      this.panes[0]!.el.style.flexGrow = String(share);
      this.panes[1]!.el.style.flexGrow = String(100 - share);
      divider.setAttribute("aria-valuenow", String(Math.round(share)));
    };
    divider.addEventListener("pointerdown", (e) => { e.preventDefault(); divider.setPointerCapture(e.pointerId); });
    divider.addEventListener("pointermove", (e) => {
      if (!divider.hasPointerCapture(e.pointerId)) return;
      const box = panesEl.getBoundingClientRect();
      resize(((e.clientX - box.left) / box.width) * 100);
    });
    divider.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      resize(share + (e.key === "ArrowLeft" ? -5 : 5));
    });
    return divider;
  }

  /** Quita un editor de la vista dividida; su archivo sigue abierto en las pestañas. */
  private closePane(pane: Pane): void {
    if (this.panes.length < 2) return;
    const file = this.openFiles.find((f) => f.path === pane.path);
    if (file) file.scrollTop = this.scrollerOf(pane).scrollTop;
    this.panes = this.panes.filter((other) => other !== pane);
    const rest = this.panes[0]!;
    if (pane === this.pane) { this.setActivePane(rest); this.showActiveFile(); }
    pane.view.destroy();
    pane.el.remove();
    rest.el.style.flexGrow = "";
    if (file && rest.path === file.path && this.isNotebook(file)) void this.mountNotebook(rest, file);
    const panesEl = this.mustGet<HTMLElement>("#editor-panes");
    panesEl.querySelector(".pane-divider")!.remove();
    panesEl.classList.remove("is-split");
    this.mustGet<HTMLElement>("#btn-split").setAttribute("aria-pressed", "false");
    this.refreshPreview();
    this.rememberSession();
    rest.view.focus();
  }

  private async restoreSession(): Promise<void> {
    const session = loadSession();
    if (session?.root) {
      try {
        await listDir(session.root);
        await this.openWorkspace(session.root);
        for (const path of session.files) {
          try {
            const content = await readFile(path);
            if (this.openFiles.some((f) => f.path === path)) continue;
            this.openFiles.push({ path, name: basename(path), content, savedContent: content, scrollTop: 0 });
          } catch { /* el archivo ya no existe */ }
        }
        const active = this.openFiles.find((f) => f.path === session.active) ?? this.openFiles[0];
        if (active && !this.activePath) {
          this.switchToFile(active.path);
          const split = this.openFiles.find((f) => f.path === session.split);
          if (split) this.splitWith(split);
        }
        this.previewPath = session.preview;
        this.refreshPreview();
      } catch { /* la carpeta ya no existe */ }
    }
    this.sessionReady = true;
    this.rememberSession();
  }

  private sessionReady = false;

  private rememberSession(): void {
    if (!this.sessionReady) return;
    saveSession({ root: this.workspaceRoot, files: this.openFiles.map((f) => f.path), active: this.activePath, split: this.panes.find((pane) => pane !== this.pane)?.path ?? null, preview: this.previewPath });
  }

  private mustGet<T extends Element>(selector: string): T {
    const el = document.querySelector<T>(selector);
    if (!el) throw new Error(`No se encontró el elemento: ${selector}`);
    return el;
  }

  // -------------------------
  // Workspace / files
  // -------------------------

  private getActiveFile(): OpenFile | null {
    if (!this.activePath) return null;
    return this.openFiles.find((f) => f.path === this.activePath) ?? null;
  }

  private renderEmptyEditorState(): void {
    this.fileNameEl.textContent = "Sin archivo";
    this.editorMetaEl.textContent = "UTF-8";
    this.showPaneKind(this.pane, false);
    this.showStartScreen(true);
    this.refreshPreview();
    this.agents?.refreshContext();
    this.view.dispatch({ changes: { from: 0, to: this.view.state.doc.length, insert: "" }, selection: { anchor: 0 }, effects: [setBreakpoints.of([]), setGitBase.of(null)], annotations: localChange.of(true) });
    this.syncDirty();
  }

  private showStartScreen(visible: boolean): void {
    this.mustGet<HTMLElement>("#start-screen").classList.toggle("hidden", !visible);
    this.mustGet<HTMLElement>("#start-title").textContent = this.workspaceRoot ? "Elige un archivo para empezar" : "Abre una carpeta para empezar";
    this.mustGet<HTMLElement>("#btn-start-file").classList.toggle("hidden", !this.workspaceRoot);
  }

  // -------------------------
  // Cuadernos de Jupyter
  // -------------------------

  private isNotebook(file: OpenFile): boolean {
    return runKind(file.path) === "notebook" && !file.asText;
  }

  private activeNotebook(): NotebookView | null {
    const active = this.getActiveFile();
    return (active && this.notebooks.get(active)) ?? null;
  }

  private showPaneKind(pane: Pane, notebook: boolean): void {
    pane.el.classList.toggle("is-notebook", notebook);
    if (!notebook) pane.notebookEl.replaceChildren();
    if (pane === this.pane) this.mustGet<HTMLElement>("#minimap").classList.toggle("is-empty", notebook);
  }

  private scrollerOf(pane: Pane): HTMLElement {
    return pane.notebookEl.querySelector<HTMLElement>(".notebook") ?? pane.view.scrollDOM;
  }

  private async mountNotebook(pane: Pane, file: OpenFile): Promise<void> {
    try {
      const { NotebookView } = await import("./editor/notebook");
      const notebook = this.notebooks.get(file) ?? await NotebookView.create(file.content, {
        path: () => file.path,
        root: () => this.workspaceRoot,
        extensions: (completion) => this.cellExtensions(completion),
        complete: (before, after, prefix) => this.lsp.notebookCompletion(before, after, prefix),
        onChange: (content) => {
          file.content = content;
          this.syncDirty();
          this.scheduleAutoSave();
        },
        setStatus: (message) => this.setStatus(message),
      });
      if (!this.openFiles.includes(file)) { notebook.dispose(); return; }
      if (this.notebooks.has(file) && this.notebooks.get(file) !== notebook) notebook.dispose();
      else this.notebooks.set(file, notebook);
      if (pane.path !== file.path || !this.panes.includes(pane)) return;
      // Las celdas y Python son únicos: el cuaderno solo puede estar en un editor.
      const other = this.panes.find((p) => p !== pane && p.path === file.path);
      const { el } = this.notebooks.get(file)!;
      pane.notebookEl.replaceChildren(el);
      if (other) this.showNotebookElsewhere(other, file);
      el.scrollTop = file.scrollTop;
      if (pane === this.pane) this.notebooks.get(file)!.focus();
    } catch (err) {
      if (!this.openFiles.includes(file)) return;
      file.asText = true;
      this.setStatus(`Se abre como texto: ${err instanceof Error ? err.message : String(err)}`);
      for (const other of this.panes) if (other.path === file.path) this.showInPane(other, file);
      if (this.getActiveFile() === file) this.showActiveFile();
    }
  }

  private showNotebookElsewhere(pane: Pane, file: OpenFile): void {
    const note = document.createElement("div");
    note.className = "notebook-elsewhere";
    const bring = document.createElement("button");
    bring.type = "button";
    bring.className = "btn btn-small";
    bring.textContent = "Mostrar aquí";
    bring.addEventListener("click", () => void this.mountNotebook(pane, file));
    note.append("Este cuaderno está abierto en el otro editor", bring);
    pane.notebookEl.replaceChildren(note);
  }

  private closeNotebook(file: OpenFile): void {
    this.notebooks.get(file)?.dispose();
    this.notebooks.delete(file);
  }

  /** Pasa a los archivos lo último que se escribió en las celdas. */
  private flushNotebooks(): void {
    for (const notebook of this.notebooks.values()) notebook.flush();
  }

  private cellExtensions(completion: CompletionSource): Extension {
    return [
      CELL_THEME, this.editorThemeExtension(), EditorView.lineWrapping, drawSelection(), history(),
      this.indentExtensions(), indentOnInput(), this.bracketMatchingExtensions(), this.bracketExtensions(),
      this.ghostExtensions(), autocompletion({ override: [completion] }), keymap.of([{ key: "Tab", run: acceptCompletion }]),
      this.highlightExtension(), this.enterKeymapExtension(), this.commentExtensions(), Prec.low(keymap.of(EDITING_KEYMAP)),
    ];
  }

  private openNewItemDialog(kind: "folder" | "file", parent?: string): void {
    const parentDir = parent ?? this.workspaceRoot;
    if (!parentDir) {
      this.setStatus("Abre una carpeta primero para crear un elemento");
      return;
    }
    const overlay = this.mustGet<HTMLElement>("#new-item-overlay");
    const title = this.mustGet<HTMLElement>("#new-item-title");
    const input = this.mustGet<HTMLInputElement>("#new-item-input");
    const hint = this.mustGet<HTMLElement>("#new-item-hint");
    const createBtn = this.mustGet<HTMLButtonElement>("#btn-new-item-create");
    const root = parentDir;

    title.textContent = kind === "folder" ? "Nueva carpeta" : "Nuevo archivo";
    this.mustGet<HTMLElement>("#new-item-icon").replaceChildren(icon(kind === "folder" ? "folder" : "file"));
    input.placeholder = kind === "folder" ? "Nombre de la carpeta" : "Nombre, por ejemplo main.py";
    input.value = "";
    hint.classList.remove("error");
    hint.textContent = `Se creará en: ${root}`;
    createBtn.textContent = kind === "folder" ? "Crear carpeta" : "Crear archivo";
    overlay.classList.remove("hidden");
    input.focus();

    const close = () => {
      overlay.classList.add("hidden");
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("mousedown", onBackdrop, true);
    };
    const submit = async () => {
      const name = input.value.trim();
      if (!name) { hint.textContent = "Escribe un nombre válido"; hint.classList.add("error"); input.focus(); return; }
      try {
        const path = kind === "folder"
          ? await createFolder(root, name)
          : await createFile(root, name, "");
        close();
        this.expandPath(root);
        await this.renderFileTree();
        if (kind === "folder") {
          this.setStatus(`Carpeta creada: ${name}`);
          const row = Array.from(this.fileTreeEl.querySelectorAll<HTMLElement>(".tree-item")).find((el) => el.title === path);
          row?.scrollIntoView({ block: "nearest" });
        } else {
          this.setStatus(`Archivo creado: ${name}`);
          await this.openFile(path);
        }
        this.view.focus();
      } catch (err) {
        hint.textContent = String(err);
        hint.classList.add("error");
        input.focus();
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); close(); this.view.focus(); }
      else if (e.key === "Enter") { e.preventDefault(); void submit(); }
    };
    const onBackdrop = (e: MouseEvent) => { if (e.target === overlay) close(); };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("mousedown", onBackdrop, true);

    // Usar onclick (en vez de addEventListener) evita acumular handlers entre aperturas del modal.
    this.mustGet<HTMLButtonElement>("#btn-new-item-close").onclick = close;
    this.mustGet<HTMLButtonElement>("#btn-new-item-cancel").onclick = close;
    createBtn.onclick = () => void submit();
  }

  private expandPath(path: string): void {
    if (!this.workspaceRoot) return;
    const root = this.workspaceRoot.replace(/\\/g, "/");
    const normalized = path.replace(/\\/g, "/");
    if (!normalized.startsWith(root)) return;
    let current = root;
    this.expandedDirs.add(current);
    for (const segment of normalized.slice(root.length).split("/").filter(Boolean)) {
      current += `/${segment}`;
      this.expandedDirs.add(current);
    }
  }

  private showTreeContextMenu(x: number, y: number, entry: FsEntry): void {
    this.showContextMenu(x, y, (addItem) => {
      if (entry.is_dir) {
        addItem("Nuevo archivo aquí", () => this.openNewItemDialog("file", entry.path));
        addItem("Nueva carpeta aquí", () => this.openNewItemDialog("folder", entry.path));
      } else {
        addItem("Abrir al lado", () => void this.openBeside(entry.path));
        addItem("Versiones anteriores", () => void this.openFileHistory(entry.path));
      }
      addItem(this.shortcuts.describe("Renombrar", "rename-file"), () => this.openRenameDialog(entry));
      addItem("Eliminar", () => void this.deleteTreeEntry(entry), true);
    });
  }

  private showContextMenu(x: number, y: number, build: (addItem: (label: string, fn: () => void, danger?: boolean) => void) => void): void {
    document.querySelector("#tree-context-menu")?.remove();
    const menu = document.createElement("div");
    menu.id = "tree-context-menu";
    menu.className = "tree-context-menu";

    build((label, fn, danger = false) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = label;
      if (danger) btn.classList.add("danger");
      btn.addEventListener("click", () => { fn(); menu.remove(); });
      menu.appendChild(btn);
    });

    document.body.appendChild(menu);
    menu.style.left = `${Math.max(0, Math.min(x, innerWidth - menu.offsetWidth - 8))}px`;
    menu.style.top = `${Math.max(0, Math.min(y, innerHeight - menu.offsetHeight - 8))}px`;
    const close = (e: MouseEvent) => { if (!menu.contains(e.target as Node)) { menu.remove(); document.removeEventListener("mousedown", close, true); } };
    setTimeout(() => document.addEventListener("mousedown", close, true), 0);
  }

  private openRenameDialog(entry?: FsEntry): void {
    const active = this.getActiveFile();
    const target: FsEntry | null = entry ?? (active
      ? { name: active.name, path: active.path, is_dir: false }
      : null);
    if (!target) {
      this.setStatus("Abre un archivo o selecciona un elemento del árbol para renombrar");
      return;
    }

    const overlay = this.mustGet<HTMLElement>("#rename-overlay");
    const input = this.mustGet<HTMLInputElement>("#rename-input");
    const hint = this.mustGet<HTMLElement>("#rename-hint");
    const confirmBtn = this.mustGet<HTMLButtonElement>("#btn-rename-confirm");

    hint.classList.remove("error");
    hint.textContent = `${dirname(target.path)} · usa un nombre sin / ni \\`;
    input.value = target.name;
    overlay.classList.remove("hidden");
    input.focus();
    input.select();

    const close = () => {
      overlay.classList.add("hidden");
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("mousedown", onBackdrop, true);
    };
    const submit = async () => {
      const name = input.value.trim();
      if (!name || name === target.name) {
        hint.textContent = name ? "El nombre no ha cambiado" : "Escribe un nombre válido";
        hint.classList.add("error");
        input.focus();
        return;
      }
      if (name === "." || name === ".." || name.includes("/") || name.includes("\\")) {
        hint.textContent = "El nombre no puede contener separadores de ruta ni ser '.' o '..'";
        hint.classList.add("error");
        input.focus();
        return;
      }
      try {
        const newPath = await renamePath(target.path, `${dirname(target.path)}/${name}`);
        close();

        // Actualiza las tabs abiertas (y las hijas si se renombró una carpeta).
        const reopened: OpenFile[] = [];
        for (const file of this.openFiles) {
          if (file.path === target.path || (target.is_dir && file.path.startsWith(target.path + "/"))) {
            const wasNotebook = this.isNotebook(file);
            this.notebooks.get(file)?.flush();
            file.path = newPath + file.path.slice(target.path.length);
            file.name = basename(file.path);
            file.asText = false;
            if (this.isNotebook(file) !== wasNotebook) { this.closeNotebook(file); reopened.push(file); }
          }
        }
        for (const pane of this.panes) {
          if (!pane.path || (pane.path !== target.path && !(target.is_dir && pane.path.startsWith(target.path + "/")))) continue;
          pane.path = newPath + pane.path.slice(target.path.length);
          pane.title.textContent = basename(pane.path);
          pane.title.title = pane.path;
          const file = reopened.find((f) => f.path === pane.path);
          if (file) this.showInPane(pane, file); else void this.loadLanguage(pane.path);
        }
        if (this.previewShows(target)) {
          const renamed = newPath + this.previewPath!.slice(target.path.length);
          this.previewPath = isMarkdown(renamed) ? renamed : null;
          this.refreshPreview();
        }

        await this.renderFileTree();
        this.renderTabs();
        this.showActiveFile();
        this.syncDirty();
        this.setStatus(`Renombrado: ${target.name} → ${name}`);
        this.view.focus();
      } catch (err) {
        hint.textContent = String(err);
        hint.classList.add("error");
        input.focus();
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); close(); this.view.focus(); }
      else if (e.key === "Enter") { e.preventDefault(); void submit(); }
    };
    const onBackdrop = (e: MouseEvent) => { if (e.target === overlay) close(); };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("mousedown", onBackdrop, true);

    // onclick evita acumular handlers entre aperturas del modal.
    this.mustGet<HTMLButtonElement>("#btn-rename-close").onclick = close;
    this.mustGet<HTMLButtonElement>("#btn-rename-cancel").onclick = close;
    confirmBtn.onclick = () => void submit();
  }

  private async deleteTreeEntry(entry: FsEntry): Promise<void> {
    const ok = await confirm(`¿Eliminar "${entry.name}"?${entry.is_dir ? " (carpeta completa)" : ""}`);
    if (!ok) return;
    try {
      for (const file of [...this.openFiles]) {
        if (file.path === entry.path || (entry.is_dir && file.path.startsWith(entry.path + "/"))) await this.closeFile(file.path, true);
      }
      await removePath(entry.path);
      if (this.previewShows(entry)) this.closePreview();
      await this.renderFileTree();
      this.renderTabs();
      this.setStatus(`Eliminado: ${entry.name}`);
    } catch (err) {
      this.setStatus(`Error al eliminar: ${String(err)}`);
    }
  }

  private async openFolder(): Promise<void> {
    try {
      const folder = await pickFolder();
      if (folder) await this.openWorkspace(folder);
    } catch (err) {
      this.setStatus(`No se pudo abrir carpeta: ${String(err)}`);
    }
  }

  private async openWorkspace(folder: string): Promise<void> {
    this.workspaceRoot = folder;
    if (!this.openFiles.some((f) => f.path === this.previewPath)) { this.previewPath = null; this.refreshPreview(); }
    this.rememberSession();
    void this.git.refresh();
    this.expandedDirs.clear();
    this.expandedDirs.add(folder);
    await this.renderFileTree();
    this.setStatus(`Carpeta abierta: ${folder}`);
    this.lsp.setRoot(folder);
    this.agents?.onWorkspaceChanged();
    const active = this.getActiveFile();
    if (active) void this.lsp.openDocument(active.path); else this.showStartScreen(true);
  }

  /** Detecta CMakeLists.txt, compile_commands.json, Makefile, .clangd y .clang-format. */
  private scheduleProjectConfig(): void {
    if (this.configTimer !== null) window.clearTimeout(this.configTimer);
    this.configTimer = window.setTimeout(() => {
      this.configTimer = null;
      void this.refreshProjectConfig();
    }, 120);
  }

  private async refreshProjectConfig(): Promise<void> {
    if (!this.workspaceRoot) {
      this.projectConfigEl.innerHTML = `<div class="tree-empty">Abre una carpeta para detectar archivos de configuración.</div>`;
      this.configSummary = "Configuración: sin detectar";
      this.renderCommandsStatus();
      return;
    }
    const root = this.workspaceRoot;
    const entries = await detectProjectConfig(root);
    if (this.workspaceRoot !== root) return;
    this.projectConfiguration = await loadProjectSettings(root);
    const cmake = await cmakeStatus(root);
    if (this.workspaceRoot !== root) return;
    this.syncTaskInputsFromSettings();
    const cpp = this.projectConfiguration !== null || entries.length > 0 || await this.hasCppFiles(root);
    if (this.workspaceRoot !== root) return;
    this.mustGet<HTMLElement>("#project-section").classList.toggle("hidden", !cpp);
    renderProjectConfig(
      this.projectConfigEl,
      entries,
      (path) => void this.openFile(path),
      {
        onCreateCmake: () => this.openProjectConfigDialog(),
        ...(this.projectConfiguration ? {} : { onCreateProject: () => this.openNewProjectDialog() }),
        onReconfigure: () => void this.reconfigureProjectCmake(),
        cmakeStale: cmake?.needs_update ?? false,
      },
    );
    const summary = this.projectConfiguration
      ? `${this.projectConfiguration.compiler} · ${this.projectConfiguration.standard} · ${this.projectConfiguration.profile} · default:${this.projectConfiguration.tasks.default_task} · ${this.projectConfiguration.targets.length} target(s)`
      : "Sin .cpp-ide.json/.toml";
    this.configSummary = `Configuración: ${entries.length}/${PROJECT_CONFIG_KINDS.length} · ${summary}`;
    this.renderCommandsStatus();
  }

  private cppFolder: { root: string; found: boolean } | null = null;

  /** Una carpeta vacía cuenta: puede ser el inicio de un proyecto. */
  private async hasCppFiles(root: string): Promise<boolean> {
    if (this.openFiles.some((file) => isCppPath(file.path) && file.path.startsWith(root))) return true;
    if (this.cppFolder?.root !== root) {
      const files = await listProjectFiles(root).catch(() => []);
      this.cppFolder = { root, found: files.length === 0 || files.some(isCppPath) };
    }
    return this.cppFolder.found;
  }

  private async renderFileTree(): Promise<void> {
    this.scheduleProjectConfig();
    this.fileTreeEl.innerHTML = "";
    if (!this.workspaceRoot) {
      this.fileTreeEl.innerHTML = `<div class="tree-empty">Abre una carpeta para ver archivos.</div>`;
      return;
    }
    const rootLabel = document.createElement("div");
    rootLabel.className = "tree-root";
    rootLabel.textContent = basename(this.workspaceRoot);
    rootLabel.title = this.workspaceRoot;
    this.fileTreeEl.appendChild(rootLabel);
    const container = document.createElement("div");
    this.fileTreeEl.appendChild(container);
    await this.renderDir(this.workspaceRoot, container, 0);
  }

  private async renderDir(dirPath: string, container: HTMLElement, depth: number): Promise<void> {
    let entries: FsEntry[] = [];
    try {
      entries = await listDir(dirPath);
    } catch (err) {
      const errEl = document.createElement("div");
      errEl.className = "tree-empty";
      errEl.textContent = `Error: ${String(err)}`;
      container.appendChild(errEl);
      return;
    }
    for (const entry of entries) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "tree-item";
      row.style.paddingLeft = `${10 + depth * 14}px`;
      if (!entry.is_dir && entry.path === this.activePath) row.classList.add("active");
      const iconEl = document.createElement("span");
      const badge = entry.is_dir ? null : fileIcon(entry.path);
      iconEl.className = `tree-icon${badge ? ` file-badge ${badge.className}` : ""}`;
      iconEl.append(entry.is_dir ? icon(this.expandedDirs.has(entry.path) ? "chevron-down" : "chevron-right") : (badge?.label ?? icon("file")));
      const label = document.createElement("span");
      label.className = "tree-label";
      label.textContent = entry.name;
      row.append(iconEl, label);
      row.title = entry.path;
      row.dataset.path = entry.path;
      row.dataset.name = entry.name;
      row.dataset.isDir = String(entry.is_dir);
      row.addEventListener("click", async (e) => {
        if (entry.is_dir) {
          if (this.expandedDirs.has(entry.path)) this.expandedDirs.delete(entry.path);
          else this.expandedDirs.add(entry.path);
          await this.renderFileTree();
        } else if (e.ctrlKey || e.metaKey) {
          await this.openBeside(entry.path);
        } else {
          await this.openFile(entry.path);
        }
      });
      if (!entry.is_dir) makeDraggable(row, entry.name, (x, y) => this.dropZone(entry.path, x, y));
      row.addEventListener("contextmenu", (e) => { e.preventDefault(); this.showTreeContextMenu(e.clientX, e.clientY, entry); });
      container.appendChild(row);

      if (entry.is_dir && this.expandedDirs.has(entry.path)) {
        const child = document.createElement("div");
        container.appendChild(child);
        await this.renderDir(entry.path, child, depth + 1);
      }
    }
  }

  private async openFile(path: string, forceText = false): Promise<void> {
    if (await this.loadFile(path, forceText)) this.switchToFile(path);
  }

  /** Archivo abierto en `path`; si no lo estaba, lo lee y le pone pestaña. */
  private async loadFile(path: string, forceText = false): Promise<OpenFile | null> {
    if (!forceText && !isTextLike(path)) {
      this.setStatus("Tipo de archivo no soportado para edición de texto");
      return null;
    }
    const find = () => this.openFiles.find((f) => f.path === path);
    const existing = find();
    if (existing) return existing;
    try {
      const content = await readFile(path);
      const meanwhile = find();
      if (meanwhile) return meanwhile;
      const file: OpenFile = { path, name: basename(path), content, savedContent: content, scrollTop: 0 };
      this.openFiles.push(file);
      this.setStatus(`Abierto: ${file.name}`);
      return file;
    } catch (err) {
      this.setStatus(`No se pudo abrir archivo: ${String(err)}`);
      return null;
    }
  }

  private switchToFile(path: string): void {
    const next = this.openFiles.find((f) => f.path === path);
    if (!next) return;
    const current = this.getActiveFile();
    if (current) current.scrollTop = this.scrollerOf(this.pane).scrollTop;
    this.showInPane(this.pane, next);
    this.followPreview();
    this.showActiveFile();
    this.view.focus();
  }

  /** Pone el contenido de `file` en un editor. */
  private showInPane(pane: Pane, file: OpenFile): void {
    pane.path = file.path;
    pane.title.textContent = file.name;
    pane.title.title = file.path;
    const notebook = this.isNotebook(file);
    this.showPaneKind(pane, notebook);
    this.showStartScreen(false);
    if (notebook) void this.mountNotebook(pane, file);
    pane.view.dispatch({
      changes: { from: 0, to: pane.view.state.doc.length, insert: notebook ? "" : file.content },
      selection: { anchor: 0 },
      effects: [setBreakpoints.of(this.breakpoints.get(file.path)), setGitBase.of(null)],
      annotations: localChange.of(true),
      scrollIntoView: false,
    });
    // El historial es del archivo anterior: deshacer mezclaría el contenido de ambos.
    pane.view.dispatch({ effects: this.historyCompartment.reconfigure([]) });
    pane.view.dispatch({ effects: this.historyCompartment.reconfigure(history()) });
    this.markDebugLocation();
    void this.loadGitBase(pane);
    void this.loadLanguage(file.path);
    // restore scroll after DOM update
    requestAnimationFrame(() => {
      this.scrollerOf(pane).scrollTop = file.scrollTop;
      pane.sticky.update();
      if (pane === this.pane) { this.minimap.render(); this.minimap.scheduleSync(); }
    });
  }

  /** Actualiza todo lo que depende del archivo activo: título, pestañas, símbolos y servidor de lenguaje. */
  private showActiveFile(): void {
    const next = this.getActiveFile();
    if (!next) return;
    this.fileNameEl.textContent = next.name;
    this.editorMetaEl.textContent = `UTF-8 · ${languageNameForPath(next.path)}`;
    this.renderTabs();
    void this.renderFileTree();
    this.syncDirty();
    this.refreshFindMatches({ preserveActive: false, reveal: false });
    this.updateStatus();
    void this.refreshOutline();
    this.mustGet<HTMLElement>("#minimap").classList.toggle("is-empty", this.isNotebook(next));
    this.refreshPreview();
    this.agents?.refreshContext();
    const kind = runKind(next.path);
    this.mustGet<HTMLElement>("#build-panel").classList.toggle("is-file", kind !== null);
    this.mustGet<HTMLElement>("#btn-run").title = kind === null ? "Compilar y ejecutar" : this.shortcuts.describe(kind === "script" ? `Ejecutar ${next.name}`
      : kind === "page" ? `Abrir ${next.name} en el navegador` : "Ejecutar todas las celdas", "task-default");
    this.mustGet<HTMLElement>("#btn-debug").title = this.shortcuts.describe(kind === "script" ? `Depurar ${next.name}` : "Compilar y depurar", "debug-start");
    void this.lsp.openDocument(next.path);
    this.scheduleInlayHints(700);
  }

  private async closeFile(path: string, discardChanges = false): Promise<void> {
    const file = this.openFiles.find((f) => f.path === path);
    if (!file) return;
    this.notebooks.get(file)?.flush();
    if (!discardChanges && file.content !== file.savedContent) {
      const ok = await confirm(`"${file.name}" tiene cambios sin guardar. ¿Cerrar de todos modos?`);
      if (!ok) return;
    }
    const idx = this.openFiles.indexOf(file);
    if (idx === -1) return;
    this.openFiles.splice(idx, 1);
    this.closeNotebook(file);
    if (!this.openFiles.length) {
      const other = this.panes.find((pane) => pane !== this.pane);
      if (other) this.closePane(other);
      this.activePath = null;
      this.renderEmptyEditorState();
      void this.lsp.closeDocument();
      void this.renderFileTree();
      return;
    }
    const wasActive = this.activePath === path;
    // El editor pasa a otro archivo que no esté ya a la vista; si no queda ninguno, se quita la división.
    const beside = this.panes.find((pane) => pane.path !== path)?.path;
    const next = [this.openFiles[idx], this.openFiles[idx - 1], ...this.openFiles].find((f) => f && f.path !== beside);
    for (const pane of [...this.panes]) {
      if (pane.path !== path) continue;
      if (next) this.showInPane(pane, next); else this.closePane(pane);
    }
    if (wasActive) { this.showActiveFile(); this.view.focus(); } else { this.renderTabs(); this.refreshPreview(); }
  }

  private renderTabs(): void {
    this.rememberSession();
    this.tabsEl.innerHTML = "";
    for (const file of this.openFiles) {
      const tab = document.createElement("div");
      tab.className = `tab ${file.path === this.activePath ? "active" : ""}`;
      tab.title = file.path;

      const badge = fileIcon(file.path);
      if (badge) {
        const kind = document.createElement("span");
        kind.className = `file-badge ${badge.className}`;
        kind.setAttribute("aria-hidden", "true");
        kind.textContent = badge.label;
        tab.append(kind);
      }
      const label = document.createElement("span");
      label.className = "tab-label";
      label.textContent = file.name;
      const close = document.createElement("button");
      close.type = "button";
      close.className = "tab-close";
      close.append(icon("x"));
      close.title = "Cerrar";
      close.setAttribute("aria-label", `Cerrar ${file.name}`);
      close.addEventListener("click", (e) => { e.stopPropagation(); void this.closeFile(file.path); });

      tab.addEventListener("click", () => this.switchToFile(file.path));
      makeDraggable(tab, file.name, (x, y) => this.dropZone(file.path, x, y));
      tab.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        this.showContextMenu(e.clientX, e.clientY, (addItem) => {
          addItem("Abrir al lado", () => void this.openBeside(file.path));
          addItem("Cerrar", () => void this.closeFile(file.path));
        });
      });
      tab.append(label);
      if (file.content !== file.savedContent) {
        const dirty = document.createElement("span");
        dirty.className = "tab-dirty";
        dirty.title = "Cambios sin guardar";
        tab.append(dirty);
      }
      tab.append(close);
      this.tabsEl.appendChild(tab);
    }
  }

  private async saveActiveFile(): Promise<void> {
    const active = this.getActiveFile();
    if (!active) { this.setStatus("No hay archivo activo para guardar"); return; }
    if (this.isNotebook(active)) this.notebooks.get(active)?.flush(); else active.content = this.view.state.doc.toString();
    const content = active.content;
    try {
      await writeFile(active.path, content);
      active.savedContent = content;
      void this.git.refresh();
      this.syncDirty();
      this.renderTabs();
      void this.refreshOutline();
      this.setStatus(`Guardado: ${active.name}`);
    } catch (err) {
      this.setStatus(`Error al guardar: ${String(err)}`);
    }
  }

  private scheduleAutoSave(): void {
    if (this.autoSaveTimer !== null) window.clearTimeout(this.autoSaveTimer);
    this.autoSaveTimer = null;
    if (!this.settings.autoSave || this.unsavedFiles().length === 0) return;
    this.autoSaveTimer = window.setTimeout(() => { this.autoSaveTimer = null; void this.autoSave(); }, 1000);
  }

  private async autoSave(): Promise<void> {
    this.flushNotebooks();
    for (const file of this.openFiles.filter((f) => f.content !== f.savedContent)) {
      const content = file.content;
      try {
        // Nunca pisa sin preguntar lo que otro programa escribió.
        if (await readFile(file.path) !== file.savedContent) {
          this.setStatus(`Autoguardado en pausa: "${file.name}" cambió en disco. Guarda con Ctrl+S para sobrescribirlo`);
          continue;
        }
        await writeFile(file.path, content);
        file.savedContent = content;
      } catch (err) {
        this.setStatus(`No se pudo autoguardar ${file.name}: ${String(err)}`);
      }
    }
    this.syncDirty();
    void this.git.refresh();
  }

  private unsavedFiles(): string[] {
    this.flushNotebooks();
    return this.openFiles.filter((f) => f.content !== f.savedContent).map((f) => f.name);
  }

  /** Relee los archivos abiertos que cambiaron fuera del editor, sin tocar los que tienen cambios sin guardar. */
  private async syncOpenFilesFromDisk(): Promise<void> {
    this.flushNotebooks();
    for (const file of [...this.openFiles]) {
      let disk: string;
      try {
        disk = await readFile(file.path);
      } catch {
        continue;
      }
      if (disk === file.savedContent || !this.openFiles.includes(file)) continue;
      if (file.content !== file.savedContent) {
        if (disk !== file.content) this.setStatus(`"${file.name}" cambió en disco y tiene cambios sin guardar`);
        continue;
      }
      const notebook = this.notebooks.get(file);
      try { notebook?.setContent(disk); } catch { continue; }
      const previous = file.content;
      // Otro programa, quizá un agente, reemplazó esta versión.
      void invoke("history_save", { path: file.path, contents: diskText(file.path, previous) }).catch(() => { /* no impide actualizar */ });
      file.content = disk;
      file.savedContent = disk;
      const pane = this.paneFor(file.path);
      if (!pane || notebook) continue;
      // Solo se reemplaza el tramo distinto para conservar cursor y desplazamiento.
      let from = 0;
      while (from < previous.length && from < disk.length && previous[from] === disk[from]) from++;
      let end = 0;
      while (end < previous.length - from && end < disk.length - from && previous[previous.length - 1 - end] === disk[disk.length - 1 - end]) end++;
      pane.view.dispatch({ changes: { from, to: previous.length - end, insert: disk.slice(from, disk.length - end) } });
      this.setStatus(`Actualizado desde disco: ${file.name}`);
    }
    this.syncDirty();
    this.refreshPreview();
  }

  private showSidebar(view: "files" | "git"): void {
    for (const name of ["files", "git"]) {
      this.mustGet<HTMLElement>(`#sidebar-${name}`).classList.toggle("hidden", name !== view);
      this.mustGet<HTMLElement>(`#tab-${name}`).setAttribute("aria-selected", String(name === view));
    }
    if (view === "git") { void this.git.refresh(); void this.github.load(); }
  }

  private async reloadActiveFile(): Promise<void> {
    const active = this.getActiveFile();
    if (!active) { this.setStatus("No hay archivo activo para recargar"); return; }
    if (active.content !== active.savedContent) {
      const ok = await confirm(`"${active.name}" tiene cambios sin guardar. ¿Recargar desde disco y perder cambios?`);
      if (!ok || this.getActiveFile() !== active) return;
    }
    try {
      const content = await readFile(active.path);
      const notebook = this.notebooks.get(active);
      notebook?.setContent(content);
      active.content = content;
      active.savedContent = content;
      if (!notebook) this.view.dispatch({ changes: { from: 0, to: this.view.state.doc.length, insert: content }, selection: { anchor: 0 } });
      this.syncDirty();
      this.renderTabs();
      this.minimap.render();
      void this.lsp.openDocument(active.path);
      void this.refreshOutline();
      this.scheduleInlayHints(700);
      this.setStatus(`Recargado: ${active.name}`);
    } catch (err) {
      this.setStatus(`No se pudo recargar: ${String(err)}`);
    }
  }

  // -------------------------
  // Historial local
  // -------------------------

  private async openFileHistory(path = this.activePath): Promise<void> {
    if (!path) { this.setStatus("Abre un archivo para ver sus versiones anteriores"); return; }
    const versions = await invoke<{ id: number }[]>("history_list", { path }).catch(() => []);
    if (!versions.length) { this.setStatus(`${basename(path)} no tiene versiones anteriores: se guardan al cambiar el archivo`); return; }
    const date = new Intl.DateTimeFormat("es", { dateStyle: "medium", timeStyle: "short" });
    this.showPalette(
      versions.map(({ id }) => ({ id: String(id), label: date.format(id), category: timeAgo(id), run: () => void this.showVersion(path, id) })),
      `Versiones de ${basename(path)}`, "Buscar por fecha", true,
    );
  }

  /** Muestra qué cambió desde una versión guardada y permite volver a ella. */
  private async showVersion(path: string, id: number): Promise<void> {
    try {
      const version = (await invoke<string>("history_read", { path, id })).replace(/\r\n/g, "\n");
      const open = this.openFiles.find((file) => file.path === path);
      const lines = lineDiff(version, open ? open.content : await readFile(path));
      this.git.releaseDiff();
      const panel = this.mustGet<HTMLElement>("#diff-panel");
      panel.classList.add("is-history");
      this.mustGet<HTMLElement>("#diff-title").textContent = `${basename(path)}, desde ${timeAgo(id)}`;
      this.mustGet<HTMLElement>("#diff-output").replaceChildren(...lines.map(({ kind, text }) => {
        const row = document.createElement("span");
        row.className = kind === "add" ? "diff-add" : kind === "del" ? "diff-del" : kind === "gap" ? "diff-meta" : "";
        row.textContent = kind === "gap" ? "⋯\n" : `${kind === "add" ? "+" : kind === "del" ? "-" : " "}${text}\n`;
        return row;
      }));
      if (!lines.length) this.mustGet<HTMLElement>("#diff-output").textContent = "Es igual que el archivo actual";
      this.mustGet<HTMLButtonElement>("#btn-diff-restore").onclick = () => void this.restoreVersion(path, version);
      this.showBottomPanel("#diff-panel");
    } catch (err) {
      this.setStatus(String(err));
    }
  }

  /** Pone la versión en el editor sin guardarla: se puede deshacer. */
  private async restoreVersion(path: string, version: string): Promise<void> {
    await this.openFile(path, true);
    const file = this.getActiveFile();
    if (file?.path !== path) return;
    const notebook = this.notebooks.get(file);
    if (notebook) { notebook.setContent(version); file.content = version; }
    else this.view.dispatch({ changes: { from: 0, to: this.view.state.doc.length, insert: version }, selection: { anchor: 0 } });
    this.syncDirty();
    this.mustGet<HTMLElement>("#diff-panel").classList.add("hidden");
    this.setStatus(`Versión anterior de ${file.name} en el editor: guarda para conservarla`);
  }

  // -------------------------
  // Autocompletado con IA y versiones nuevas
  // -------------------------

  private async renderAiModels(): Promise<void> {
    const current = this.settings.aiModel;
    const help = this.mustGet<HTMLElement>("#ai-model-help");
    const fill = (names: string[]) => {
      this.aiModelSelect.replaceChildren(new Option("Desactivado", ""), ...names.map((name) => new Option(name, name)));
      this.aiModelSelect.value = current;
    };
    fill(current ? [current] : []);
    try {
      const names = (await invoke<{ name: string }[]>("ollama_models")).map(({ name }) => name);
      fill(current && !names.includes(current) ? [...names, current] : names);
      help.textContent = names.length
        ? "Sugiere en gris mientras escribes; Tab lo acepta. El código no sale de tu equipo"
        : "Ollama no tiene modelos de código. Uno ligero: ollama pull qwen2.5-coder:1.5b";
    } catch {
      help.textContent = "Necesita Ollama (ollama.com) en marcha y un modelo como qwen2.5-coder:1.5b";
    }
  }

  private async chooseAiModel(model: string): Promise<void> {
    this.settings.aiModel = model;
    this.applySettings(model ? `Cargando ${model}` : "Autocompletado con IA desactivado");
    if (!model) return;
    try {
      await invoke("ollama_complete", { model, prefix: "a = ", suffix: "", singleLine: true });
      if (this.settings.aiModel === model) this.setStatus(`Autocompletado con ${model} listo`);
    } catch (err) {
      this.setStatus(`Autocompletado con IA: ${String(err)}`);
    }
  }

  private async checkUpdates(): Promise<void> {
    if (!this.settings.checkUpdates || Date.now() - Number(localStorage.getItem(UPDATE_CHECK_KEY)) < DAY) return;
    try {
      const release = await invoke<{ version: string; url: string } | null>("release_check");
      if (!release) { localStorage.setItem(UPDATE_CHECK_KEY, String(Date.now())); return; }
      const button = this.mustGet<HTMLButtonElement>("#update-info");
      button.textContent = `Versión ${release.version} disponible`;
      button.classList.remove("hidden");
      button.onclick = () => void openUrl(release.url);
    } catch { /* sin conexión: se vuelve a mirar la próxima vez */ }
  }

  // -------------------------
  // Command palette
  // -------------------------

  private paletteCommands: PaletteCommand[] = [];
  private paletteFiltered: PaletteCommand[] = [];
  private paletteIndex = 0;
  private paletteOrdered = false;

  private buildPaletteCommands(): PaletteCommand[] {
    const cmds: PaletteCommand[] = [
      { id: "open-folder", label: "Abrir carpeta", category: "Proyecto", run: () => void this.openFolder() },
      { id: "new-project", label: "Nuevo proyecto C++", category: "Proyecto", run: () => this.openNewProjectDialog() },
      { id: "save", label: "Guardar archivo", category: "Archivo", run: () => void this.saveActiveFile() },
      { id: "reload", label: "Recargar archivo desde disco", category: "Archivo", run: () => void this.reloadActiveFile() },
      { id: "new-file", label: "Nuevo archivo", category: "Archivo", run: () => this.openNewItemDialog("file") },
      { id: "new-folder", label: "Nueva carpeta", category: "Archivo", run: () => this.openNewItemDialog("folder") },
      { id: "rename-file", label: "Renombrar archivo/carpeta activo", category: "Archivo", run: () => this.renameFocused() },
      { id: "file-history", label: "Versiones anteriores del archivo", category: "Archivo", run: () => void this.openFileHistory() },

      { id: "find", label: "Buscar en archivo", category: "Editor", run: () => this.openFindBar(false) },
      { id: "replace", label: "Buscar y reemplazar", category: "Editor", run: () => this.openFindBar(true) },
      { id: "goto-line", label: "Ir a línea", category: "Editor", run: () => void gotoLine(this.view) },
      { id: "format", label: "Formatear documento", category: "Editor", run: () => void this.formatDocument() },
      { id: "quick-open", label: "Abrir archivo por nombre", category: "Archivo", run: () => void this.openQuickOpen() },
      { id: "project-search", label: "Buscar y reemplazar en el proyecto", category: "Proyecto", run: () => this.openProjectSearch() },
      { id: "git-panel", label: "Mostrar panel Git", category: "Git", run: () => this.showSidebar("git") },
      { id: "git-branch", label: "Cambiar de rama", category: "Git", run: () => { this.showSidebar("git"); void this.git.chooseBranch(); } },
      { id: "github-clone", label: "Clonar repositorio de GitHub", category: "Git", run: () => { this.showSidebar("git"); void this.github.clone(); } },
      { id: "debug-start", label: "Iniciar depuración", category: "Depurador", run: () => void this.startDebugging() },
      { id: "debug-breakpoint", label: "Poner / quitar breakpoint", category: "Depurador", run: () => this.toggleBreakpoint() },
      { id: "debug-condition", label: "Condición del breakpoint", category: "Depurador", run: () => this.toggleBreakpoint(true) },
      { id: "split-editor", label: this.panes.length > 1 ? "Quitar la división del editor" : "Dividir el editor", category: "Vista", run: () => this.toggleSplit() },
      { id: "focus-left", label: "Ir al editor izquierdo", category: "Vista", run: () => this.panes[0]?.view.focus() },
      { id: "focus-right", label: "Ir al editor derecho", category: "Vista", run: () => this.panes[1]?.view.focus() },
      { id: "debug-stop", label: "Detener la depuración", category: "Depurador", shortcut: "Shift+F5", run: () => void this.debug.stop() },
      { id: "toggle-terminal", label: "Mostrar / ocultar terminal", category: "Vista", run: () => this.toggleTerminal() },
      { id: "new-terminal", label: "Terminal nueva", category: "Vista", run: () => this.newTerminal() },
      { id: "agent-toggle", label: "Mostrar / ocultar agentes de IA", category: "IA", run: () => this.toggleAgents() },
      { id: "agent-ask", label: "Preguntar a la IA por la selección", category: "IA", run: () => void this.loadAgents().then((agents) => agents.ask()) },
      { id: "agent-fix", label: "Arreglar los errores con IA", category: "IA", run: () => void this.fixWithAi() },
      { id: "markdown-preview", label: "Vista previa de Markdown", category: "Vista", run: () => this.togglePreview() },
      { id: "fold-all", label: "Plegar todo", category: "Editor", shortcut: "Ctrl+Alt+[", run: () => { foldAll(this.view); this.setStatus("Todos los bloques plegados"); } },
      { id: "unfold-all", label: "Desplegar todo", category: "Editor", shortcut: "Ctrl+Alt+]", run: () => { unfoldAll(this.view); this.setStatus("Todos los bloques desplegados"); } },

      { id: "lsp-definition", label: "Ir a definición", category: "LSP", run: () => void this.lspGoTo("definition") },
      { id: "lsp-declaration", label: "Ir a declaración", category: "LSP", run: () => void this.lspGoTo("declaration") },
      { id: "lsp-implementation", label: "Ver implementaciones", category: "LSP", run: () => void this.showImplementations() },
      { id: "lsp-references", label: "Ver referencias", category: "LSP", run: () => void this.showReferences() },
      { id: "lsp-symbols", label: "Buscar símbolos (workspace)", category: "LSP", run: () => this.openSymbolSearch() },
      { id: "document-symbols", label: "Símbolos del documento", category: "LSP", run: () => this.openSymbolSearch("") },
      { id: "lsp-rename-symbol", label: "Renombrar símbolo", category: "LSP", run: () => void this.openSymbolRenameDialog() },
      { id: "lsp-code-actions", label: "Acciones rápidas / fixes", category: "LSP", run: () => void this.openCodeActions() },
      { id: "refresh-outline", label: "Actualizar símbolos", category: "LSP", run: () => { void this.refreshOutline().then(() => this.setStatus("Símbolos actualizados")); } },

      { id: "run-file", label: "Ejecutar", category: "Tareas", run: () => void this.run() },
      { id: "task-default", label: "Ejecutar el archivo o la tarea por defecto", category: "Tareas", run: () => void this.run(true) },
      { id: "task-configure", label: "Ejecutar tarea: Configure", category: "Tareas", run: () => void this.openBuildPanel("configure") },
      { id: "task-build", label: "Ejecutar tarea: Build", category: "Tareas", run: () => void this.openBuildPanel("build") },
      { id: "task-run", label: "Ejecutar tarea: Run", category: "Tareas", run: () => void this.openBuildPanel("run") },
      { id: "task-test", label: "Ejecutar tarea: Test", category: "Tareas", run: () => void this.openBuildPanel("test") },
      { id: "task-stop", label: "Detener tarea en curso", category: "Tareas", run: () => void this.stopCurrentTask() },
      { id: "task-clean", label: "Limpiar artefactos", category: "Tareas", run: () => void this.cleanWorkspace() },
      { id: "toggle-build-panel", label: "Mostrar / ocultar panel de salida", category: "Tareas", run: () => this.toggleBuildPanel() },
      { id: "project-config", label: "Configurar proyecto", category: "Proyecto", run: () => this.openProjectConfigDialog() },
      { id: "refresh-config", label: "Refrescar configuración del proyecto", category: "Proyecto", run: () => void this.refreshProjectConfig() },

      { id: "open-settings", label: "Abrir ajustes del editor", category: "Vista", run: () => this.openSettings() },
      { id: "open-commands", label: "Abrir panel de comandos y atajos", category: "Vista", run: () => this.openCommands() },
      { id: "open-palette", label: "Abrir paleta de comandos", category: "Vista", run: () => this.openPalette() },
      { id: "toggle-minimap", label: `${this.settings.minimap ? "Ocultar" : "Mostrar"} minimapa`, category: "Vista", run: () => { this.settings.minimap = !this.settings.minimap; this.applySettings(this.settings.minimap ? "Minimapa activado" : "Minimapa desactivado"); } },
      { id: "toggle-sticky", label: `${this.settings.stickyScroll ? "Desactivar" : "Activar"} sticky scroll`, category: "Vista", run: () => { this.settings.stickyScroll = !this.settings.stickyScroll; this.applySettings(this.settings.stickyScroll ? "Sticky scroll activado" : "Sticky scroll desactivado"); } },
      { id: "toggle-inlay", label: `${this.settings.inlayHints ? "Desactivar" : "Activar"} inlay hints`, category: "Vista", run: () => { this.settings.inlayHints = !this.settings.inlayHints; this.applySettings(this.settings.inlayHints ? "Inlay hints activados" : "Inlay hints desactivados"); } },
    ];
    // El depurador y el plegado tienen teclas fijas; las demás las decide `shortcuts`.
    return cmds.map((cmd) => ({ ...cmd, shortcut: this.shortcuts.keyOf(cmd.id) ?? cmd.shortcut }));
  }

  /** Fuzzy match con score simple (subsecuencia + bonus por prefijo/contiguidad/word-boundary). */
  private fuzzyScore(query: string, target: string): { score: number; indices: number[] } | null {
    const q = query.toLowerCase().trim();
    const t = target.toLowerCase();
    if (!q) return { score: 0, indices: [] };
    // Match subsequence
    const indices: number[] = [];
    let ti = 0;
    for (let qi = 0; qi < q.length; qi++) {
      const ch = q[qi]!;
      let found = -1;
      while (ti < t.length) {
        if (t[ti] === ch) { found = ti; ti++; break; }
        ti++;
      }
      if (found === -1) return null;
      indices.push(found);
    }
    // Score
    let score = 100;
    // prefer earlier start
    score -= (indices[0] ?? 0) * 2;
    // contiguity bonus
    for (let i = 1; i < indices.length; i++) {
      const gap = (indices[i]! - indices[i - 1]!);
      if (gap === 1) score += 8;
      else score -= Math.min(gap, 5);
      // word boundary bonus
      const idx = indices[i]!;
      const prev = t[idx - 1];
      if (idx === 0 || prev === " " || prev === ":" || prev === "/" || prev === "-" || prev === "_") score += 6;
    }
    // prefix bonus
    if (indices[0] === 0) score += 12;
    // shorter target slight bonus
    score -= Math.max(0, t.length - q.length) * 0.1;
    return { score, indices };
  }

  private openPalette(): void {
    this.showPalette(this.buildPaletteCommands(), "Paleta de comandos", "Buscar acción o comando");
  }

  private async openQuickOpen(): Promise<void> {
    const root = this.workspaceRoot;
    if (!root) { this.setStatus("Abre una carpeta para buscar archivos"); return; }
    try {
      const files = (await listProjectFiles(root)).filter(isTextLike);
      this.showPalette(
        files.map((path) => ({ id: path, label: relativePath(path, root), category: "Archivo", run: () => void this.openFile(path) })),
        "Abrir archivo",
        "Nombre del archivo...",
      );
    } catch (err) {
      this.setStatus(`No se pudieron listar los archivos: ${String(err)}`);
    }
  }

  private openProjectSearch(): void {
    if (!this.workspaceRoot) { this.setStatus("Abre una carpeta para buscar en el proyecto"); return; }
    const { from, to } = this.view.state.selection.main;
    const selected = this.view.state.sliceDoc(from, Math.min(to, from + 120));
    this.projectSearch.open(this.workspaceRoot, selected.includes("\n") ? "" : selected);
  }

  /** Con `ordered`, a igual coincidencia se respeta el orden de `commands` en lugar del alfabético. */
  private showPalette(commands: PaletteCommand[], title: string, placeholder: string, ordered = false): void {
    this.paletteOrdered = ordered;
    this.closeCommands();
    this.settingsOverlay.classList.add("hidden");
    const overlay = this.mustGet<HTMLElement>("#palette-overlay");
    const input = this.mustGet<HTMLInputElement>("#palette-input");
    this.paletteCommands = commands;
    this.mustGet<HTMLElement>("#palette-title").textContent = title;
    input.placeholder = placeholder;
    input.value = "";
    overlay.classList.remove("hidden");
    this.paletteIndex = 0;
    this.filterPalette("");
    input.focus();
  }

  private closePalette(): void {
    const overlay = this.mustGet<HTMLElement>("#palette-overlay");
    if (overlay.classList.contains("hidden")) return;
    overlay.classList.add("hidden");
    this.view.focus();
  }

  private filterPalette(query: string): void {
    const scored: Array<{ cmd: PaletteCommand; score: number; indices: number[] }> = [];
    for (const cmd of this.paletteCommands) {
      const hay = `${cmd.label} ${cmd.category} ${cmd.shortcut ?? ""}`;
      const m = this.fuzzyScore(query, hay);
      if (m) scored.push({ cmd, score: m.score, indices: this.fuzzyScore(query, cmd.label)?.indices ?? [] });
    }
    scored.sort((a, b) => b.score - a.score || (this.paletteOrdered ? 0 : a.cmd.label.localeCompare(b.cmd.label)));
    this.paletteFiltered = scored.slice(0, 200).map((s) => s.cmd);
    // store indices for rendering by attaching a weak map-like side channel: recompute per item
    this.paletteIndex = Math.min(this.paletteIndex, Math.max(0, this.paletteFiltered.length - 1));
    if (this.paletteFiltered.length === 0) this.paletteIndex = 0;
    this.renderPaletteList(query);
  }

  private renderPaletteLabel(label: string, query: string): HTMLElement {
    const span = document.createElement("span");
    span.className = "palette-item-label";
    const m = this.fuzzyScore(query, label);
    if (!m || m.indices.length === 0 || !query.trim()) { span.textContent = label; return span; }
    const idxSet = new Set(m.indices);
    let i = 0;
    while (i < label.length) {
      const isMatch = idxSet.has(i);
      let j = i + 1;
      while (j < label.length && idxSet.has(j) === isMatch) j++;
      const chunk = label.slice(i, j);
      if (isMatch) {
        const mark = document.createElement("span");
        mark.className = "palette-match";
        mark.textContent = chunk;
        span.appendChild(mark);
      } else {
        span.appendChild(document.createTextNode(chunk));
      }
      i = j;
    }
    return span;
  }

  private renderPaletteList(query: string): void {
    const list = this.mustGet<HTMLElement>("#palette-list");
    list.innerHTML = "";
    if (this.paletteFiltered.length === 0) {
      const empty = document.createElement("div");
      empty.className = "palette-empty";
      empty.textContent = "Sin coincidencias.";
      list.appendChild(empty);
      return;
    }
    this.paletteFiltered.forEach((cmd, i) => {
      const row = document.createElement("div");
      row.className = `palette-item ${i === this.paletteIndex ? "is-active" : ""}`;
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", i === this.paletteIndex ? "true" : "false");
      row.dataset.index = String(i);

      const main = document.createElement("div");
      main.className = "palette-item-main";
      const cat = document.createElement("span");
      cat.className = "palette-item-category";
      cat.textContent = cmd.category;
      main.append(cat, this.renderPaletteLabel(cmd.label, query));

      const shortcut = document.createElement("span");
      shortcut.className = "palette-item-shortcut";
      shortcut.textContent = cmd.shortcut ?? "";

      row.append(main, shortcut);
      row.addEventListener("mousedown", (e) => { e.preventDefault(); this.executePaletteIndex(i); });
      row.addEventListener("mousemove", () => {
        if (this.paletteIndex !== i) { this.paletteIndex = i; this.renderPaletteList(this.mustGet<HTMLInputElement>("#palette-input").value); }
      });
      list.appendChild(row);
    });
    this.ensurePaletteVisible();
  }

  private ensurePaletteVisible(): void {
    const list = this.mustGet<HTMLElement>("#palette-list");
    const active = list.querySelector<HTMLElement>(".palette-item.is-active");
    if (active) active.scrollIntoView({ block: "nearest" });
  }

  private movePalette(delta: number): void {
    if (this.paletteFiltered.length === 0) return;
    const len = this.paletteFiltered.length;
    this.paletteIndex = (this.paletteIndex + delta + len) % len;
    this.renderPaletteList(this.mustGet<HTMLInputElement>("#palette-input").value);
  }

  private executePaletteIndex(index: number): void {
    const cmd = this.paletteFiltered[index];
    if (!cmd) return;
    this.closePalette();
    cmd.run();
  }

  // -------------------------
  // Editor settings
  // -------------------------

  private indentString(): string { return this.settings.indentStyle === "tabs" ? "\t" : " ".repeat(this.settings.tabSize); }
  private indentExtensions(): Extension[] { return [EditorState.tabSize.of(this.settings.tabSize), indentUnit.of(this.indentString())]; }
  private bracketExtensions(): Extension[] { return this.settings.autoCloseBrackets ? [closeBrackets(), keymap.of(closeBracketsKeymap)] : []; }
  private bracketMatchingExtensions(): Extension[] { return this.settings.bracketMatching ? [bracketMatching()] : []; }
  private runLineComment = (view: EditorView): boolean => { const handled = toggleComment({ state: view.state, dispatch: view.dispatch }); if (handled) this.setStatus("Comentario alternado"); return handled; };
  private runBlockComment = (view: EditorView): boolean => { const handled = toggleBlockComment({ state: view.state, dispatch: view.dispatch }); if (handled) this.setStatus("Comentario de bloque alternado"); return handled; };
  private commentExtensions(): Extension[] {
    if (!this.settings.quickComments) return [];
    return [keymap.of([{ key: "Mod-/", run: this.runLineComment }, { key: "Alt-A", mac: "Ctrl-A", run: this.runBlockComment }, { key: "Shift-Alt-a", mac: "Shift-Ctrl-a", run: this.runBlockComment }])];
  }
  private runFoldCommand = (command: (view: EditorView) => boolean, message: string) => (view: EditorView): boolean => { const handled = command(view); if (handled) this.setStatus(message); return handled; };
  private foldingExtensions(): Extension[] {
    if (!this.settings.codeFolding) return [];
    return [
      foldGutter({ markerDOM: (open) => { const m = document.createElement("span"); m.className = `cm-foldMarker ${open ? "is-open" : "is-closed"}`; m.append(icon(open ? "chevron-down" : "chevron-right")); m.title = open ? "Plegar bloque" : "Desplegar bloque"; return m; } }),
      codeFolding({ preparePlaceholder: (state, range) => Math.max(0, state.doc.lineAt(range.to).number - state.doc.lineAt(range.from).number), placeholderDOM: (_v, onclick, lineSpan: number) => { const el = document.createElement("span"); el.className = "cm-foldPlaceholder"; el.textContent = lineSpan > 0 ? `… ${lineSpan} lín.` : "…"; el.title = "Clic para desplegar"; el.onclick = onclick; return el; } }),
      keymap.of([
        { key: "Ctrl-Shift-[", mac: "Cmd-Alt-[", run: this.runFoldCommand(foldCode, "Bloque plegado") },
        { key: "Ctrl-Shift-]", mac: "Cmd-Alt-]", run: this.runFoldCommand(unfoldCode, "Bloque desplegado") },
        { key: "Ctrl-Alt-[", run: this.runFoldCommand(foldAll, "Todos los bloques plegados") },
        { key: "Ctrl-Alt-]", run: this.runFoldCommand(unfoldAll, "Todos los bloques desplegados") },
      ]),
    ];
  }
  private snippetsExtensions(): Extension[] {
    const isCpp = () => !this.activePath || isCppPath(this.activePath);
    const sources: CompletionSource[] = [
      async (ctx: CompletionContext) => (await this.lsp.completion(ctx)) ?? (isCpp() ? null : basicCompletion(ctx)),
    ];
    if (this.settings.snippets) sources.push((ctx) => (isCpp() ? cppSnippetSource(ctx) : null));
    return [autocompletion({ override: sources, activateOnTyping: true, icons: true }), keymap.of([{ key: "Tab", run: acceptCompletion }])];
  }
  private wordHighlightExtensions(): Extension[] { return this.settings.wordHighlight ? [wordHighlightExtension()] : []; }
  private inlayHintsExtensions(): Extension[] { return this.settings.inlayHints ? [inlayHintsField] : []; }

  private blameExtensions(pane: Pane): Extension[] {
    if (!this.settings.gitBlame) return [];
    return [blameExtension(async (contents, line) => {
      const { path } = pane;
      if (!path) return null;
      const blame = await invoke<{ author: string; time: number; summary: string } | null>("git_blame", { path, contents: diskText(path, contents), line });
      return blame && `${blame.author}, ${timeAgo(blame.time * 1000)}: ${blame.summary}`;
    })];
  }

  private ghostExtensions(): Extension[] {
    const model = this.settings.aiModel;
    if (!model) return [];
    return [ghostTextExtension({
      complete: async (prefix, suffix, singleLine) => {
        try {
          const text = await invoke<string | null>("ollama_complete", { model, prefix, suffix, singleLine });
          this.aiError = "";
          return text;
        } catch (err) {
          // Se repetiría con cada tecla.
          if (this.aiError !== String(err)) this.setStatus(`Autocompletado con IA: ${String(err)}`);
          this.aiError = String(err);
          return null;
        }
      },
      cancel: () => void invoke("ollama_cancel"),
    })];
  }

  /** Marca las líneas que cambiaron respecto a Git en el archivo de `pane`. */
  private async loadGitBase(pane: Pane): Promise<void> {
    const { path } = pane;
    if (!path) return;
    const base = await invoke<string | null>("git_base", { path }).catch(() => null);
    if (pane.path === path && this.panes.includes(pane)) pane.view.dispatch({ effects: setGitBase.of(base?.replace(/\r\n/g, "\n") ?? null) });
  }

  /** Pide al servidor las inlay hints y las pinta sobre el documento activo. */
  private async refreshInlayHints(): Promise<void> {
    if (!this.settings.inlayHints || !this.lsp.isReady()) {
      if (this.view.state.field(inlayHintsField, false)) this.view.dispatch({ effects: clearInlayHints.of(undefined) });
      return;
    }
    const uri = this.lsp.getUri();
    const hints = await this.lsp.inlayHints();
    if (!this.settings.inlayHints || !this.lsp.isReady() || this.lsp.getUri() !== uri) return;
    if (this.view.state.field(inlayHintsField, false)) this.view.dispatch({ effects: setInlayHints.of(hints) });
  }

  /** Debounce para no saturar al servidor mientras se escribe. */
  private scheduleInlayHints(delay = 400): void {
    if (this.inlayHintTimer !== null) window.clearTimeout(this.inlayHintTimer);
    this.inlayHintTimer = window.setTimeout(() => {
      this.inlayHintTimer = null;
      void this.refreshInlayHints();
    }, delay);
  }

  private renderSnippetGrid(): void {
    this.snippetGridEl.textContent = "";
    for (const def of CPP_SNIPPETS) {
      const btn = document.createElement("button"); btn.type = "button"; btn.className = "snippet-chip"; btn.title = `${def.detail}\n\n${formatSnippetPreview(def.template)}`;
      const code = document.createElement("code"); code.textContent = def.label;
      const label = document.createElement("span"); label.textContent = def.detail;
      btn.append(code, label);
      btn.addEventListener("click", () => { this.closeCommands(); insertSnippet(this.view, def); this.setStatus(`Snippet '${def.label}' insertado`); });
      this.snippetGridEl.appendChild(btn);
    }
  }
  private enterKeymapExtension(): Extension {
    const run = (view: EditorView): boolean => { const command = this.settings.autoIndent ? insertNewlineAndIndent : insertNewline; return command({ state: view.state, dispatch: view.dispatch }); };
    return keymap.of([{ key: "Enter", run, shift: run }]);
  }

  private highlightExtension(): Extension {
    return syntaxHighlighting(codeHighlight);
  }

  private async loadLanguage(path: string): Promise<void> {
    let extension: Extension = [];
    try {
      extension = await languageExtension(path);
    } catch (err) {
      this.setStatus(`No se pudo cargar el resaltado: ${String(err)}`);
    }
    for (const pane of this.panes) if (pane.path === path) pane.view.dispatch({ effects: this.languageCompartment.reconfigure(extension) });
  }

  private editorThemeExtension(): Extension {
    const dark = isDarkTheme(this.settings.uiTheme);
    const theme = EditorView.theme({
      "&": { height: "100%", backgroundColor: "transparent", color: "var(--text)", fontSize: "14px" },
      ".cm-scroller": { fontFamily: "var(--mono)", lineHeight: "1.65", overflow: "auto" },
      ".cm-content": { padding: "12px 0", caretColor: "var(--accent-text)" },
      ".cm-line": { padding: "0 16px 0 8px" },
      ".cm-gutters": { backgroundColor: "var(--bg-editor)", color: "var(--text-dim)", border: "none", paddingRight: "4px" },
      ".cm-lineNumbers .cm-gutterElement": { padding: "0 8px 0 12px", minWidth: "48px" },
      ".cm-activeLineGutter": { backgroundColor: "var(--active-line)", color: "var(--text)" },
      ".cm-activeLine": { backgroundColor: "var(--active-line)" },
      "&.cm-focused .cm-cursor, .cm-cursor": { borderLeftColor: "var(--accent-text)", borderLeftWidth: "2px" },
      ".cm-selectionBackground, ::selection": { backgroundColor: "var(--selection) !important" },
      "&.cm-focused .cm-selectionBackground": { backgroundColor: "var(--selection) !important" },
      ".cm-panels": { backgroundColor: "var(--bg-panel)", color: "var(--text)", borderBottom: "1px solid var(--border)" },
      ".cm-searchMatch": { backgroundColor: "color-mix(in srgb, var(--warning) 28%, transparent)" },
      ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "color-mix(in srgb, var(--warning) 50%, transparent)" },
      ".cm-selectionMatch": { backgroundColor: "var(--match)" },
      ".cm-word-highlight": { backgroundColor: "var(--match)" },
      "&.cm-focused .cm-matchingBracket, .cm-matchingBracket": { backgroundColor: "var(--match)", outline: "1px solid var(--match-line)", borderRadius: "2px" },
      "&.cm-focused .cm-nonmatchingBracket, .cm-nonmatchingBracket": { backgroundColor: "color-mix(in srgb, var(--danger) 20%, transparent)", outline: "1px solid var(--danger)", borderRadius: "2px" },
      ".cm-tooltip": { backgroundColor: "var(--bg-elev)", border: "1px solid var(--border)", borderRadius: "10px", boxShadow: "var(--shadow)", color: "var(--text)" },
      ".cm-tooltip.cm-tooltip-autocomplete > ul": { fontFamily: "var(--mono)", padding: "4px" },
      ".cm-tooltip.cm-tooltip-autocomplete > ul > li": { padding: "4px 8px", borderRadius: "6px" },
      ".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]": { backgroundColor: "var(--bg-elev-2)", color: "var(--text)" },
      ".cm-completionMatchedText": { color: "var(--accent-text)", fontWeight: "600", textDecoration: "none" },
      ".cm-completionDetail": { color: "var(--text-muted)", fontSize: "11px", fontStyle: "normal", marginLeft: "8px" },
      ".cm-tooltip.cm-completionInfo": { padding: "8px 12px" },
      ".cm-snippetField": { backgroundColor: "var(--match)", borderRadius: "2px" },
      ".cm-snippetFieldPosition": { borderLeft: "2px dotted var(--accent-text)" },
      ".cm-foldGutter .cm-gutterElement": { padding: "0 4px", color: "var(--text-dim)" },
      ".cm-foldPlaceholder": { backgroundColor: "var(--bg-elev-2)", border: "none", color: "var(--text-muted)", borderRadius: "4px", margin: "0 4px", padding: "0 8px", fontSize: "12px", cursor: "pointer" },
    }, { dark });

    return theme;
  }
  /** Cada muestra lleva su propio `data-theme`, así que se dibuja con los colores de ese tema. */
  private renderThemeGrid(): void {
    this.uiThemeGrid.replaceChildren(...UI_THEMES.map(({ id, label }) => {
      const card = document.createElement("label");
      card.className = "theme-card";
      const input = document.createElement("input");
      input.type = "radio";
      input.name = "ui-theme";
      input.value = id;
      const sample = document.createElement("code");
      sample.dataset.theme = id;
      sample.setAttribute("aria-hidden", "true");
      for (const [kind, text] of [["keyword", "int"], ["function", " main"], ["operator", "()"], ["comment", "\n// 龙"], ["string", "\n\"hola\""]] as const) {
        const part = document.createElement("span");
        part.style.color = `var(--syn-${kind})`;
        part.textContent = text;
        sample.append(part);
      }
      card.append(input, sample, label);
      input.addEventListener("change", () => { this.settings.uiTheme = id; this.applySettings(`Tema: ${label}`); });
      return card;
    }));
  }

  private applyUiSettings(): void {
    document.body.dataset.theme = this.settings.uiTheme;
    document.body.dataset.accent = this.settings.uiAccent;
    document.body.dataset.density = this.settings.uiDensity;
  }

  private applySettings(status?: string): void {
    this.applyUiSettings();
    const effects = [
      this.highlightCompartment.reconfigure(this.highlightExtension()),
      this.indentCompartment.reconfigure(this.indentExtensions()),
      this.enterKeymapCompartment.reconfigure(this.enterKeymapExtension()),
      this.bracketCompartment.reconfigure(this.bracketExtensions()),
      this.bracketMatchingCompartment.reconfigure(this.bracketMatchingExtensions()),
      this.commentCompartment.reconfigure(this.commentExtensions()),
      this.foldingCompartment.reconfigure(this.foldingExtensions()),
      this.snippetsCompartment.reconfigure(this.snippetsExtensions()),
      this.wordHighlightCompartment.reconfigure(this.wordHighlightExtensions()),
      this.inlayHintsCompartment.reconfigure(this.inlayHintsExtensions()),
      this.themeCompartment.reconfigure(this.editorThemeExtension()),
    ];
    for (const pane of this.panes) {
      pane.view.dispatch({ effects: [...effects, this.blameCompartment.reconfigure(this.blameExtensions(pane)), this.ghostCompartment.reconfigure(this.ghostExtensions())] });
    }
    for (const notebook of this.notebooks.values()) notebook.applySettings();
    this.syncSettingsControls(); saveSettings(this.settings); this.applyVisualSettings();
    this.scheduleInlayHints(150);
    if (status) this.setStatus(status);
  }
  private applyVisualSettings(): void { this.terminal.refreshTheme(); this.debug.console.refreshTheme(); this.agents?.refreshTheme(); for (const pane of this.panes) pane.sticky.setEnabled(this.settings.stickyScroll); this.minimap.setEnabled(this.settings.minimap); }

  /** Estado detallado del editor, ahora dentro del panel de Comandos. */
  private renderCommandsStatus(): void {
    const el = document.querySelector<HTMLElement>("#commands-status");
    if (!el || !this.view) return;
    const state = this.view.state;
    const main = state.selection.main;
    const line = state.doc.lineAt(main.head);
    const indent = this.settings.indentStyle === "tabs" ? "Tabs" : "Espacios";
    const ranges = state.selection.ranges.length;
    el.textContent = [
      `Ln ${line.number}, Col ${main.head - line.from + 1}`,
      `Sel ${Math.abs(main.to - main.from)}`,
      `${state.doc.lines} ${state.doc.lines === 1 ? "línea" : "líneas"}`,
      `${ranges} ${ranges === 1 ? "cursor" : "cursores"}`,
      `${indent}: ${this.settings.tabSize}`,
      `Brackets: ${this.settings.bracketMatching ? "On" : "Off"}`,
      `Plegado: ${this.settings.codeFolding ? "On" : "Off"}`,
      `Snippets: ${this.settings.snippets ? "On" : "Off"}`,
      `Inlay hints: ${this.settings.inlayHints ? "On" : "Off"}`,
      this.configSummary,
    ].join(" · ");
  }

  private syncSettingsControls(): void {
    this.tabSizeSelect.value = String(this.settings.tabSize); this.indentStyleSelect.value = this.settings.indentStyle;
    this.uiThemeGrid.querySelector<HTMLInputElement>(`input[value="${this.settings.uiTheme}"]`)!.checked = true;
    this.uiAccentSelect.value = this.settings.uiAccent;
    this.uiDensitySelect.value = this.settings.uiDensity;
    this.autoIndentCheckbox.checked = this.settings.autoIndent; this.autoCloseCheckbox.checked = this.settings.autoCloseBrackets;
    this.bracketMatchingCheckbox.checked = this.settings.bracketMatching; this.quickCommentsCheckbox.checked = this.settings.quickComments;
    this.codeFoldingCheckbox.checked = this.settings.codeFolding; this.snippetsCheckbox.checked = this.settings.snippets;
    this.wordHighlightCheckbox.checked = this.settings.wordHighlight; this.stickyScrollCheckbox.checked = this.settings.stickyScroll; this.minimapCheckbox.checked = this.settings.minimap;
    this.autoSaveCheckbox.checked = this.settings.autoSave;
    this.inlayHintsCheckbox.checked = this.settings.inlayHints;
    this.gitBlameCheckbox.checked = this.settings.gitBlame;
    this.updatesCheckbox.checked = this.settings.checkUpdates;
    this.renderCommandsStatus();
  }
  private openSettings(): void { this.commandsOverlay.classList.add("hidden"); this.syncSettingsControls(); void this.renderAiModels(); this.settingsOverlay.classList.remove("hidden"); this.uiThemeGrid.querySelector<HTMLInputElement>("input:checked")!.focus(); this.setStatus("Ajustes del editor"); }
  private closeSettings(): void { this.settingsOverlay.classList.add("hidden"); this.view.focus(); }
  private openCommands(): void { this.settingsOverlay.classList.add("hidden"); this.renderCommandsStatus(); this.shortcuts.render(this.buildPaletteCommands()); this.commandsOverlay.classList.remove("hidden"); this.commandsDoneBtn.focus({ preventScroll: true }); this.commandsOverlay.firstElementChild!.scrollTop = 0; this.setStatus("Comandos y atajos"); }
  private closeCommands(): void { this.commandsOverlay.classList.add("hidden"); this.view.focus(); }

  private bindEvents(): void {
    const on = (id: string, fn: () => void) => document.querySelector<HTMLButtonElement>(id)?.addEventListener("click", fn);
    on("#btn-open-folder", () => void this.openFolder());
    on("#btn-new-project", () => this.openNewProjectDialog());
    on("#btn-save", () => void this.saveActiveFile());
    on("#btn-reload", () => void this.reloadActiveFile());
    on("#btn-tree-new-folder", () => this.openNewItemDialog("folder"));
    on("#btn-tree-new-file", () => this.openNewItemDialog("file"));
    on("#btn-tree-rename", () => this.openRenameDialog());
    on("#btn-refresh-tree", () => void this.renderFileTree());
    on("#btn-refresh-config", () => void this.refreshProjectConfig());
    on("#btn-project-configure", () => this.openProjectConfigDialog());
    on("#btn-symbol-search", () => this.openSymbolSearch());
    on("#btn-refresh-outline", () => { void this.refreshOutline().then(() => this.setStatus("Símbolos actualizados")); });

    // Acciones movidas de la barra de estado al panel de Comandos
    on("#cmd-definition", () => { this.closeCommands(); void this.lspGoTo("definition"); });
    on("#cmd-declaration", () => { this.closeCommands(); void this.lspGoTo("declaration"); });
    on("#cmd-implementation", () => { this.closeCommands(); void this.showImplementations(); });
    on("#cmd-references", () => { this.closeCommands(); void this.showReferences(); });
    on("#cmd-symbols", () => { this.closeCommands(); this.openSymbolSearch(); });
    on("#cmd-rename-symbol", () => { this.closeCommands(); void this.openSymbolRenameDialog(); });
    on("#cmd-code-actions", () => { this.closeCommands(); void this.openCodeActions(); });
    on("#cmd-default-task", () => { this.closeCommands(); void this.runDefaultTask(); });
    on("#cmd-configure", () => { this.closeCommands(); void this.openBuildPanel("configure"); });
    on("#cmd-build", () => { this.closeCommands(); void this.openBuildPanel("build"); });
    on("#cmd-run", () => { this.closeCommands(); void this.openBuildPanel("run"); });
    on("#cmd-test", () => { this.closeCommands(); void this.openBuildPanel("test"); });
    on("#cmd-clean", () => { this.closeCommands(); void this.cleanWorkspace(); });
    on("#cmd-config", () => {
      this.closeCommands();
      this.projectConfigEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
    on("#cmd-new-project", () => { this.closeCommands(); this.openNewProjectDialog(); });
    on("#cmd-settings", () => this.openSettings());

    // Settings
    on("#btn-settings", () => this.openSettings());
    on("#btn-settings-close", () => this.closeSettings());
    on("#btn-settings-done", () => this.closeSettings());
    on("#btn-settings-reset", () => { this.settings = { ...DEFAULT_SETTINGS }; this.syncSettingsControls(); this.applySettings("Ajustes del editor restablecidos"); });
    this.settingsOverlay.addEventListener("mousedown", (e) => { if (e.target === this.settingsOverlay) this.closeSettings(); });

    // Commands
    this.mustGet<HTMLButtonElement>("#btn-commands").addEventListener("click", () => this.openCommands());
    this.mustGet<HTMLButtonElement>("#btn-commands-close").addEventListener("click", () => this.closeCommands());
    this.commandsDoneBtn.addEventListener("click", () => this.closeCommands());
    this.commandsOverlay.addEventListener("mousedown", (e) => { if (e.target === this.commandsOverlay) this.closeCommands(); });
    on("#cmd-palette", () => { this.closeCommands(); this.openPalette(); });

    // Command palette
    this.mustGet<HTMLButtonElement>("#btn-palette-close").addEventListener("click", () => this.closePalette());
    this.mustGet<HTMLElement>("#palette-overlay").addEventListener("mousedown", (e) => {
      if (e.target === this.mustGet<HTMLElement>("#palette-overlay")) this.closePalette();
    });
    const paletteInput = this.mustGet<HTMLInputElement>("#palette-input");
    paletteInput.addEventListener("input", () => { this.paletteIndex = 0; this.filterPalette(paletteInput.value); });
    paletteInput.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") { e.preventDefault(); this.movePalette(1); }
      else if (e.key === "ArrowUp") { e.preventDefault(); this.movePalette(-1); }
      else if (e.key === "Enter") { e.preventDefault(); this.executePaletteIndex(this.paletteIndex); }
      else if (e.key === "Escape") { e.preventDefault(); this.closePalette(); }
    });

    this.tabSizeSelect.addEventListener("change", () => { const v = Number(this.tabSizeSelect.value); if (!ALLOWED_TAB_SIZES.some((s) => s === v)) return; this.settings.tabSize = v; this.applySettings(`Tamaño de tabulación: ${v}`); });
    this.indentStyleSelect.addEventListener("change", () => { this.settings.indentStyle = this.indentStyleSelect.value === "tabs" ? "tabs" : "spaces"; this.applySettings(this.settings.indentStyle === "tabs" ? "Indentación con tabulaciones" : "Indentación con espacios"); });
    this.uiAccentSelect.addEventListener("change", () => { this.settings.uiAccent = this.uiAccentSelect.value as EditorSettings["uiAccent"]; this.applySettings(`Acento: ${this.uiAccentSelect.selectedOptions[0]?.textContent ?? this.settings.uiAccent}`); });
    this.uiDensitySelect.addEventListener("change", () => { this.settings.uiDensity = this.uiDensitySelect.value as EditorSettings["uiDensity"]; this.applySettings(`Densidad: ${this.uiDensitySelect.selectedOptions[0]?.textContent ?? this.settings.uiDensity}`); });
    this.autoIndentCheckbox.addEventListener("change", () => { this.settings.autoIndent = this.autoIndentCheckbox.checked; this.applySettings(this.settings.autoIndent ? "Auto-indentación activada" : "Auto-indentación desactivada"); });
    this.autoCloseCheckbox.addEventListener("change", () => { this.settings.autoCloseBrackets = this.autoCloseCheckbox.checked; this.applySettings(this.settings.autoCloseBrackets ? "Auto-cierre de corchetes activado" : "Auto-cierre de corchetes desactivado"); });
    this.bracketMatchingCheckbox.addEventListener("change", () => { this.settings.bracketMatching = this.bracketMatchingCheckbox.checked; this.applySettings(this.settings.bracketMatching ? "Coincidencia de brackets activada" : "Coincidencia de brackets desactivada"); });
    this.quickCommentsCheckbox.addEventListener("change", () => { this.settings.quickComments = this.quickCommentsCheckbox.checked; this.applySettings(this.settings.quickComments ? "Comentado rápido activado" : "Comentado rápido desactivado"); });
    this.codeFoldingCheckbox.addEventListener("change", () => { this.settings.codeFolding = this.codeFoldingCheckbox.checked; this.applySettings(this.settings.codeFolding ? "Plegado de código activado" : "Plegado de código desactivado"); });
    this.snippetsCheckbox.addEventListener("change", () => { this.settings.snippets = this.snippetsCheckbox.checked; this.applySettings(this.settings.snippets ? "Snippets C++ activados" : "Snippets C++ desactivados"); });
    this.wordHighlightCheckbox.addEventListener("change", () => { this.settings.wordHighlight = this.wordHighlightCheckbox.checked; this.applySettings(this.settings.wordHighlight ? "Resaltado de ocurrencias activado" : "Resaltado de ocurrencias desactivado"); });
    this.stickyScrollCheckbox.addEventListener("change", () => { this.settings.stickyScroll = this.stickyScrollCheckbox.checked; this.applySettings(this.settings.stickyScroll ? "Sticky scroll activado" : "Sticky scroll desactivado"); });
    this.minimapCheckbox.addEventListener("change", () => { this.settings.minimap = this.minimapCheckbox.checked; this.applySettings(this.settings.minimap ? "Minimapa activado" : "Minimapa desactivado"); });
    this.autoSaveCheckbox.addEventListener("change", () => { this.settings.autoSave = this.autoSaveCheckbox.checked; this.applySettings(this.settings.autoSave ? "Autoguardado activado" : "Autoguardado desactivado"); this.scheduleAutoSave(); });
    this.inlayHintsCheckbox.addEventListener("change", () => { this.settings.inlayHints = this.inlayHintsCheckbox.checked; this.applySettings(this.settings.inlayHints ? "Inlay hints activados" : "Inlay hints desactivados"); });

    this.gitBlameCheckbox.addEventListener("change", () => { this.settings.gitBlame = this.gitBlameCheckbox.checked; this.applySettings(this.settings.gitBlame ? "Autor de la línea activado" : "Autor de la línea desactivado"); });
    this.updatesCheckbox.addEventListener("change", () => { this.settings.checkUpdates = this.updatesCheckbox.checked; this.applySettings(this.settings.checkUpdates ? "Aviso de versiones nuevas activado" : "Aviso de versiones nuevas desactivado"); });
    this.aiModelSelect.addEventListener("change", () => void this.chooseAiModel(this.aiModelSelect.value));

    // Build / tasks panel
    on("#tab-files", () => this.showSidebar("files"));
    on("#tab-git", () => this.showSidebar("git"));
    on("#btn-diff-close", () => { this.mustGet<HTMLElement>("#diff-panel").classList.add("hidden"); this.view.focus(); });
    on("#btn-toggle-terminal", () => this.toggleTerminal());
    on("#btn-terminal-close", () => this.toggleTerminal());
    on("#btn-terminal-restart", () => void this.terminal.restart());
    on("#btn-terminal-new", () => void this.terminal.add());
    on("#btn-build-fix", () => void this.fixWithAi());
    on("#btn-debug", () => void this.startDebugging());
    on("#lsp-info", () => void this.lsp.install());
    this.bindPanelDivider();
    this.bindAgentDivider();
    on("#btn-toggle-agent", () => this.toggleAgents());
    on("#btn-markdown-preview", () => this.togglePreview());
    on("#btn-preview-close", () => this.closePreview());
    on("#btn-split", () => this.toggleSplit());
    on("#btn-run", () => void this.run());
    on("#btn-start-folder", () => void this.openFolder());
    on("#btn-start-file", () => this.openNewItemDialog("file"));
    on("#btn-start-project", () => this.openNewProjectDialog());
    on("#btn-debug-close", () => { this.mustGet<HTMLElement>("#debug-panel").classList.add("hidden"); this.view.focus(); });
    on("#btn-toggle-build", () => this.toggleBuildPanel());
    on("#btn-build-default", () => void this.runDefaultTask());
    on("#btn-build-configure", () => void this.executeTask("configure"));
    on("#btn-build-compile", () => void this.executeTask("build"));
    on("#btn-build-run", () => void this.executeTask("run"));
    on("#btn-build-test", () => void this.executeTask("test"));
    on("#btn-build-clean", () => void this.cleanWorkspace());
    on("#btn-build-stop", () => void this.stopCurrentTask());
    this.mustGet<HTMLInputElement>("#task-input").addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); void this.submitTaskInput(); }
      else if (e.key.toLowerCase() === "d" && e.ctrlKey) { e.preventDefault(); void this.closeTaskInput(); }
    });
    on("#btn-build-stop-clear", () => this.clearBuildOutput());
    on("#btn-build-close", () => this.hideBuildPanel());
    on("#btn-problems-toggle", () => this.toggleProblemsPanel());

    // Find / Replace
    this.mustGet<HTMLButtonElement>("#btn-find").addEventListener("click", () => this.openFindBar(false));
    this.mustGet<HTMLButtonElement>("#btn-find-close").addEventListener("click", () => this.closeFindBar());
    this.mustGet<HTMLButtonElement>("#btn-find-next").addEventListener("click", () => this.findNext(1));
    this.mustGet<HTMLButtonElement>("#btn-find-prev").addEventListener("click", () => this.findNext(-1));
    this.mustGet<HTMLButtonElement>("#btn-toggle-replace").addEventListener("click", () => this.toggleReplaceRow());
    this.mustGet<HTMLButtonElement>("#btn-replace").addEventListener("click", () => this.replaceCurrentMatch());
    this.mustGet<HTMLButtonElement>("#btn-replace-all").addEventListener("click", () => this.replaceAllMatches());
    this.optCaseBtn.addEventListener("click", () => this.toggleFindOption(this.optCaseBtn, "Coincidir mayúsculas/minúsculas"));
    this.optWordBtn.addEventListener("click", () => this.toggleFindOption(this.optWordBtn, "Palabra completa"));
    this.optRegexBtn.addEventListener("click", () => this.toggleFindOption(this.optRegexBtn, "Expresión regular"));
    this.findInput.addEventListener("input", () => this.refreshFindMatches({ preserveActive: false, reveal: false }));
    this.findInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); this.findNext(e.shiftKey ? -1 : 1); } else if (e.key === "Escape") { e.preventDefault(); this.closeFindBar(); } });
    this.replaceInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); if (e.ctrlKey || e.metaKey) this.replaceAllMatches(); else this.replaceCurrentMatch(); } else if (e.key === "Escape") { e.preventDefault(); this.closeFindBar(); } });

    window.addEventListener("keydown", (e) => this.handleGlobalKeydown(e), true);
    window.addEventListener("focus", () => { void this.syncOpenFilesFromDisk(); void this.git.refresh(); });
    void getCurrentWindow().onCloseRequested(async (event) => {
      const unsaved = this.unsavedFiles();
      if (unsaved.length === 0) return;
      const ok = await confirm(`Hay cambios sin guardar en: ${unsaved.join(", ")}. ¿Salir y perderlos?`);
      if (!ok) event.preventDefault();
    });

    // LSP go-to-definition: Ctrl+Click (también abre el archivo destino si está en otro archivo)
    this.view.dom.addEventListener("mousedown", async (event) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      const pos = this.view.posAtCoords({ x: event.clientX, y: event.clientY });
      if (pos == null) return;
      const line = this.view.state.doc.lineAt(pos);
      const ok = await this.lsp.goTo("definition", { line: line.number - 1, character: pos - line.from });
      if (ok) event.preventDefault();
    });
  }

  private handleGlobalKeydown(event: KeyboardEvent): void {
    if (this.shortcuts.capture(event)) return;
    const settingsOpen = !this.settingsOverlay.classList.contains("hidden");
    const commandsOpen = !this.commandsOverlay.classList.contains("hidden");
    const paletteOpen = !this.mustGet<HTMLElement>("#palette-overlay").classList.contains("hidden");
    if (event.key === "Escape") {
      if (paletteOpen) { event.preventDefault(); this.closePalette(); return; }
      if (settingsOpen) { event.preventDefault(); this.closeSettings(); return; }
      if (commandsOpen) { event.preventDefault(); this.closeCommands(); return; }
      for (const selector of ["#new-project-overlay", "#project-config-overlay"]) {
        const overlay = document.querySelector<HTMLElement>(selector);
        if (overlay && !overlay.classList.contains("hidden")) {
          event.preventDefault();
          overlay.classList.add("hidden");
          this.view.focus();
          return;
        }
      }
    }
    if (this.handleDebugKey(event)) return;
    const shortcut = this.shortcuts.match(event);
    if (!shortcut) return;
    const { id, everywhere } = shortcut;
    if (id === "open-palette" && paletteOpen) { event.preventDefault(); this.closePalette(); return; }
    if (id === "open-commands" && commandsOpen) { event.preventDefault(); this.closeCommands(); return; }
    if (!everywhere) {
      // El resto de atajos (Ctrl+R, Ctrl+O, F2…) pertenecen a la shell o al programa que corre en ella.
      if ((event.target as Element | null)?.closest?.("#terminal-panel, #debug-console, #agent-terminals")) return;
      if (settingsOpen || commandsOpen || paletteOpen) return;
      const modalOpen = ["#rename-overlay", "#new-item-overlay", "#lsp-results-overlay", "#symbol-search-overlay", "#symbol-rename-overlay", "#code-actions-overlay", "#new-project-overlay", "#project-config-overlay", "#project-search-overlay"].some((sel) => {
        const el = document.querySelector(sel);
        return !!el && !el.classList.contains("hidden");
      });
      if (modalOpen) return;
      // Fuera de un archivo Markdown, esa combinación pega sin formato.
      if (id === "markdown-preview" && !(this.activePath && isMarkdown(this.activePath))) return;
    }
    event.preventDefault();
    event.stopPropagation();
    this.buildPaletteCommands().find((command) => command.id === id)?.run();
  }

  /** Cambia el nombre del elemento del árbol que tiene el foco o, si no, del archivo activo. */
  private renameFocused(): void {
    const row = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>(".tree-item");
    if (row?.dataset.path) this.openRenameDialog({ name: row.dataset.name ?? basename(row.dataset.path), path: row.dataset.path, is_dir: row.dataset.isDir === "true" });
    else this.openRenameDialog();
  }

  private async lspGoTo(kind: "definition" | "declaration"): Promise<void> {
    const label = kind === "definition" ? "Definición" : "Declaración";
    const ok = await this.lsp.goTo(kind);
    this.setStatus(ok ? `${label} (LSP)` : `No se encontró ${label.toLowerCase()} (LSP)`);
  }

  private async showImplementations(): Promise<void> {
    const locations = await this.lsp.implementation();
    await this.handleLspLocations("Implementaciones", "implementación", locations);
  }

  private async showReferences(): Promise<void> {
    const locations = await this.lsp.references();
    await this.handleLspLocations("Referencias", "referencia", locations);
  }

  private async handleLspLocations(title: string, singular: string, locations: LspLocation[]): Promise<void> {
    if (locations.length === 0) {
      this.setStatus(`No se encontraron ${singular}s (LSP)`);
      return;
    }
    if (locations.length === 1) {
      const ok = await this.lsp.navigate(locations[0]!);
      this.setStatus(ok ? `${title} (LSP)` : `No se pudo abrir ${singular} (LSP)`);
      return;
    }
    await this.showLspResultsPanel(title, locations);
    this.setStatus(`${locations.length} ${singular}s encontradas (LSP)`);
  }

  private async navigateToUri(uri: string, line: number, character: number): Promise<void> {
    const path = pathFromUri(uri);
    if (!path) return;
    if (this.activePath !== path) {
      if (!this.openFiles.some((f) => f.path === path)) await this.openFile(path, true);
      else this.switchToFile(path);
    }
    if (this.activePath === path) this.goToLspPosition(line, character);
  }

  private async showLspResultsPanel(title: string, locations: LspLocation[]): Promise<void> {
    const overlay = this.mustGet<HTMLElement>("#lsp-results-overlay");
    const heading = this.mustGet<HTMLElement>("#lsp-results-title");
    const list = this.mustGet<HTMLElement>("#lsp-results-list");
    const count = this.mustGet<HTMLElement>("#lsp-results-count");
    heading.textContent = title;
    count.textContent = `${locations.length} resultados`;
    list.textContent = "";
    overlay.classList.remove("hidden");

    const close = () => {
      overlay.classList.add("hidden");
      document.removeEventListener("keydown", onKey, true);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); close(); this.view.focus(); } };
    document.addEventListener("keydown", onKey, true);
    this.mustGet<HTMLButtonElement>("#btn-lsp-results-close").onclick = close;
    this.mustGet<HTMLButtonElement>("#btn-lsp-results-done").onclick = () => { close(); this.view.focus(); };

    for (const loc of locations) {
      const path = pathFromUri(loc.uri);
      const open = this.openFiles.find((f) => f.path === path);
      let text = "";
      if (open) {
        text = (open.content.split(/\r?\n/)[loc.range.start.line] ?? "").trim();
      } else {
        try {
          const content = await readFile(path);
          text = (content.split(/\r?\n/)[loc.range.start.line] ?? "").trim();
        } catch { /* archivo no legible: se muestra solo la ubicación */ }
      }
      if (overlay.classList.contains("hidden")) return;

      const row = document.createElement("button");
      row.type = "button";
      row.className = "lsp-result-row";
      row.title = path;
      const where = document.createElement("span");
      where.className = "lsp-result-where";
      where.textContent = `${basename(path)}:${loc.range.start.line + 1}:${loc.range.start.character + 1}`;
      const snippet = document.createElement("code");
      snippet.className = "lsp-result-snippet";
      snippet.textContent = text || "(sin texto)";
      row.append(where, snippet);
      row.onclick = async () => { close(); await this.lsp.navigate(loc); this.view.focus(); };
      list.appendChild(row);
    }
  }

  private goToLspPosition(lineZero: number, character: number): void {
    const lineNum = Math.min(this.view.state.doc.lines, Math.max(1, lineZero + 1));
    const line = this.view.state.doc.line(lineNum);
    const pos = Math.min(line.to, line.from + Math.max(0, character));
    this.view.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
    this.view.focus();
  }

  // -------------------------
  // Símbolos: outline y búsqueda
  // -------------------------

  private scheduleOutlineRefresh(): void {
    if (this.outlineTimer) window.clearTimeout(this.outlineTimer);
    this.outlineTimer = window.setTimeout(() => {
      this.outlineTimer = null;
      void this.refreshOutline();
    }, 600);
  }

  private async refreshOutline(): Promise<void> {
    const symbols = await this.lsp.documentSymbols();
    renderOutline(this.outlineEl, symbols, (target) => void this.navigateSymbolTarget(target));
  }

  private async navigateSymbolTarget(target: SymbolTarget): Promise<void> {
    if (!target.uri) {
      this.goToLspPosition(target.line, target.character);
      return;
    }
    await this.navigateToUri(target.uri, target.line, target.character);
  }

  private highlightSymbolSearch(): void {
    this.symbolSearchRows.forEach((row, i) => row.classList.toggle("is-active", i === this.symbolSearchIndex));
  }

  private moveSymbolSearch(delta: number): void {
    if (this.symbolSearchRows.length === 0) return;
    const total = this.symbolSearchRows.length;
    this.symbolSearchIndex = this.symbolSearchIndex < 0 ? 0 : (this.symbolSearchIndex + delta + total) % total;
    this.highlightSymbolSearch();
    this.symbolSearchRows[this.symbolSearchIndex]?.scrollIntoView({ block: "nearest" });
  }

  private openSymbolSearch(prefill = ""): void {
    const overlay = this.mustGet<HTMLElement>("#symbol-search-overlay");
    const input = this.mustGet<HTMLInputElement>("#symbol-search-input");
    const hint = this.mustGet<HTMLElement>("#symbol-search-hint");
    const resultsHost = this.mustGet<HTMLElement>("#symbol-search-results");
    input.value = prefill;
    hint.classList.remove("error");
    this.symbolSearchIndex = -1;
    overlay.classList.remove("hidden");

    let timer: number | null = null;
    const close = () => {
      overlay.classList.add("hidden");
      if (timer) window.clearTimeout(timer);
      input.removeEventListener("input", onInput);
      input.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onBackdrop, true);
    };
    const setRows = (items: Array<{ name: string; kind: number; detail?: string; target: SymbolTarget }>, label: string) => {
      hint.textContent = `${items.length} símbolo(s) · ${label}`;
      this.symbolSearchTargets = items.map((item) => item.target);
      this.symbolSearchRows = renderSymbolSearchResults(resultsHost, items, (target) => {
        close();
        void this.navigateSymbolTarget(target);
        this.view.focus();
      });
      this.symbolSearchIndex = items.length > 0 ? 0 : -1;
      this.highlightSymbolSearch();
    };
    const update = async () => {
      const query = input.value.trim();
      if (!query) {
        const symbols = await this.lsp.documentSymbols();
        const uri = this.lsp.getUri() ?? "";
        setRows(symbols.map((s) => ({
          name: s.name,
          kind: s.kind,
          detail: s.detail,
          target: { uri, line: s.selectionRange.start.line, character: s.selectionRange.start.character },
        })), "documento actual");
        return;
      }
      const symbols = await this.lsp.workspaceSymbols(query);
      setRows(symbols.map((s) => ({
        name: s.name,
        kind: s.kind,
        detail: s.containerName,
        target: { uri: s.uri, line: s.range.start.line, character: s.range.start.character },
      })), "workspace");
    };
    const onInput = () => {
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(() => void update(), 180);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); close(); this.view.focus(); }
      else if (e.key === "ArrowDown") { e.preventDefault(); this.moveSymbolSearch(1); }
      else if (e.key === "ArrowUp") { e.preventDefault(); this.moveSymbolSearch(-1); }
      else if (e.key === "Enter") {
        e.preventDefault();
        const target = this.symbolSearchTargets[this.symbolSearchIndex];
        if (target) { close(); void this.navigateSymbolTarget(target); this.view.focus(); }
      }
    };
    const onBackdrop = (e: MouseEvent) => { if (e.target === overlay) close(); };
    input.addEventListener("input", onInput);
    input.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onBackdrop, true);
    this.mustGet<HTMLButtonElement>("#btn-symbol-search-close").onclick = close;
    this.mustGet<HTMLButtonElement>("#btn-symbol-search-done").onclick = () => { close(); this.view.focus(); };

    input.focus();
    input.select();
    void update();
  }

  // -------------------------
  // Configuración por proyecto (JSON/TOML) y CMake
  // -------------------------

  /** Asistente para crear una carpeta de proyecto completa cuando no existe. */
  private openNewProjectDialog(): void {
    const overlay = this.mustGet<HTMLElement>("#new-project-overlay");
    const nameInput = this.mustGet<HTMLInputElement>("#new-project-name");
    const parentInput = this.mustGet<HTMLInputElement>("#new-project-parent");
    const hint = this.mustGet<HTMLElement>("#new-project-hint");
    parentInput.value = this.workspaceRoot ?? "";
    nameInput.value = this.workspaceRoot ? basename(this.workspaceRoot) : "mi-proyecto";
    hint.classList.remove("error");
    hint.textContent = "Se creará una nueva carpeta dentro de la ubicación elegida.";
    overlay.classList.remove("hidden");

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); close(); this.view.focus(); }
    };
    const close = () => {
      overlay.classList.add("hidden");
      document.removeEventListener("keydown", onKey, true);
    };
    const create = async () => {
      const name = nameInput.value.trim();
      const parent = parentInput.value.trim();
      if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\")) {
        hint.textContent = "Escribe un nombre de proyecto válido (sin separadores de ruta)";
        hint.classList.add("error");
        nameInput.focus();
        return;
      }
      if (!parent) {
        hint.textContent = "Elige la carpeta donde se creará el proyecto";
        hint.classList.add("error");
        return;
      }
      const kind = this.mustGet<HTMLSelectElement>("#new-project-kind").value as ProjectTargetKind;
      const settings: ProjectSettings = {
        ...DEFAULT_PROJECT_SETTINGS,
        name,
        compiler: this.mustGet<HTMLInputElement>("#new-project-compiler").value.trim() || "g++",
        standard: this.mustGet<HTMLSelectElement>("#new-project-standard").value,
        targets: [{ ...DEFAULT_PROJECT_SETTINGS.targets[0]!, name, kind }],
      };
      const format = this.mustGet<HTMLSelectElement>("#new-project-format").value as ConfigFormat;
      const extras: string[] = [];
      if (this.mustGet<HTMLInputElement>("#new-project-clangd").checked) extras.push("clangd");
      if (this.mustGet<HTMLInputElement>("#new-project-format-file").checked) extras.push("clang-format");
      if (this.mustGet<HTMLInputElement>("#new-project-gitignore").checked) extras.push("gitignore");
      try {
        const path = await newProject(parent, name, settings, format, extras);
        close();
        await this.openWorkspace(path);
        this.projectConfiguration = await loadProjectSettings(path);
        this.syncTaskInputsFromSettings();
        this.setStatus(`Proyecto creado: ${path}`);
        this.view.focus();
      } catch (err) {
        hint.textContent = String(err);
        hint.classList.add("error");
      }
    };

    document.addEventListener("keydown", onKey, true);
    this.mustGet<HTMLButtonElement>("#btn-new-project-close").onclick = close;
    this.mustGet<HTMLButtonElement>("#btn-new-project-cancel").onclick = close;
    this.mustGet<HTMLButtonElement>("#btn-new-project-pick").onclick = async () => {
      const folder = await pickFolder();
      if (folder) parentInput.value = folder;
    };
    this.mustGet<HTMLButtonElement>("#btn-new-project-create").onclick = () => void create();
    nameInput.focus();
    nameInput.select();
  }

  /** Regenera CMakeLists.txt desde la configuración actual del panel. */
  private async reconfigureProjectCmake(): Promise<void> {
    if (!this.workspaceRoot) { this.setStatus("Abre una carpeta para reconfigurar CMake"); return; }
    const root = this.workspaceRoot;
    const settings = this.projectConfiguration ?? { ...DEFAULT_PROJECT_SETTINGS, name: basename(root) };
    const format = (this.mustGet<HTMLSelectElement>("#project-format").value || "json") as ConfigFormat;
    try {
      await reconfigureCmake(root, settings, format);
      void this.refreshProjectConfig();
      void this.renderFileTree();
      this.setStatus("CMakeLists.txt reconfigurado (copia de seguridad en CMakeLists.txt.bak)");
    } catch (err) {
      this.setStatus(`No se pudo reconfigurar CMake: ${String(err)}`);
    }
  }

  private openProjectConfigDialog(): void {
    if (!this.workspaceRoot) { this.setStatus("Abre una carpeta para configurar el proyecto"); return; }
    const root = this.workspaceRoot;
    const defaultName = basename(root);
    const settings: ProjectSettings = this.projectConfiguration ?? {
      ...DEFAULT_PROJECT_SETTINGS,
      name: defaultName,
      targets: [{ ...DEFAULT_PROJECT_SETTINGS.targets[0]!, name: defaultName }],
    };

    const set = (selector: string, value: string): void => {
      this.mustGet<HTMLInputElement | HTMLSelectElement>(selector).value = value;
    };
    const targetsContainer = this.mustGet<HTMLElement>("#project-targets");
    const addTargetRow = (name: string, sources: string[], kind: ProjectTargetKind): void => {
      const row = document.createElement("div");
      row.className = "target-row";
      const nameInput = document.createElement("input");
      nameInput.className = "settings-input target-name";
      nameInput.value = name;
      nameInput.placeholder = "nombre del objetivo";
      const sourcesInput = document.createElement("input");
      sourcesInput.className = "settings-input target-sources";
      sourcesInput.value = formatList(sources);
      sourcesInput.placeholder = "*.cpp, src/main.cpp";
      const kindSelect = document.createElement("select");
      kindSelect.className = "settings-select target-kind";
      kindSelect.innerHTML = '<option value="executable">Ejecutable</option><option value="library">Librería</option>';
      kindSelect.value = kind;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "icon-btn";
      remove.append(icon("x"));
      remove.title = "Eliminar objetivo";
      remove.setAttribute("aria-label", remove.title);
      remove.onclick = () => row.remove();
      row.append(nameInput, sourcesInput, kindSelect, remove);
      targetsContainer.appendChild(row);
    };
    const collectTargets = () => Array.from(targetsContainer.querySelectorAll<HTMLElement>(".target-row")).map((row) => ({
      name: row.querySelector<HTMLInputElement>(".target-name")!.value.trim() || settings.name,
      sources: splitList(row.querySelector<HTMLInputElement>(".target-sources")!.value),
      kind: row.querySelector<HTMLSelectElement>(".target-kind")!.value as ProjectTargetKind,
      output: "",
    }));
    targetsContainer.textContent = "";
    for (const target of settings.targets.length > 0 ? settings.targets : DEFAULT_PROJECT_SETTINGS.targets) {
      addTargetRow(target.name, target.sources, target.kind);
    }
    set("#project-name", settings.name);
    set("#project-compiler", settings.compiler);
    set("#project-standard", settings.standard);
    set("#project-build-type", settings.build_type);
    set("#project-format", "json");
    set("#project-source-dir", settings.source_dir);
    set("#project-build-dir", settings.build_dir);
    set("#project-binary-dir", settings.binary_dir);
    set("#project-includes", formatList(settings.include_dirs));
    set("#project-flags", formatList(settings.flags));
    set("#project-run-args", "");
    set("#task-configure-command", settings.tasks.configure.command);
    set("#task-build-command", settings.tasks.build.command);
    set("#task-run-command", settings.tasks.run.command);
    set("#task-test-command", settings.tasks.test.command);
    set("#project-profile", settings.profile);
    set("#project-default-task", settings.tasks.default_task);
    const setProfile = (id: string, value: string) => set(id, value);
    setProfile("#profile-debug-build-type", settings.profiles.debug.build_type);
    setProfile("#profile-debug-flags", formatList(settings.profiles.debug.flags));
    setProfile("#profile-debug-build-dir", settings.profiles.debug.build_dir);
    setProfile("#profile-debug-binary-dir", settings.profiles.debug.binary_dir);
    setProfile("#profile-release-build-type", settings.profiles.release.build_type);
    setProfile("#profile-release-flags", formatList(settings.profiles.release.flags));
    setProfile("#profile-release-build-dir", settings.profiles.release.build_dir);
    setProfile("#profile-release-binary-dir", settings.profiles.release.binary_dir);
    this.mustGet<HTMLInputElement>("#project-export-cc").checked = settings.export_compile_commands;
    this.mustGet<HTMLInputElement>("#project-extra-clangd").checked = true;
    this.mustGet<HTMLInputElement>("#project-extra-format").checked = true;
    this.mustGet<HTMLInputElement>("#project-extra-gitignore").checked = true;

    const hint = this.mustGet<HTMLElement>("#project-config-hint");
    hint.classList.remove("error");
    hint.textContent = `${root} · se guardará como .cpp-ide.json o .cpp-ide.toml`;

    const overlay = this.mustGet<HTMLElement>("#project-config-overlay");
    overlay.classList.remove("hidden");

    const readProfile = (prefix: string): ProjectProfile => ({
      build_type: this.mustGet<HTMLInputElement>(`${prefix}-build-type`).value.trim(),
      flags: splitList(this.mustGet<HTMLInputElement>(`${prefix}-flags`).value),
      build_dir: this.mustGet<HTMLInputElement>(`${prefix}-build-dir`).value.trim(),
      binary_dir: this.mustGet<HTMLInputElement>(`${prefix}-binary-dir`).value.trim(),
    });
    const collect = (): ProjectSettings => {
      const get = (selector: string): string => this.mustGet<HTMLInputElement | HTMLSelectElement>(selector).value.trim();
      const name = get("#project-name") || defaultName;
      return {
        name,
        compiler: get("#project-compiler") || "g++",
        standard: get("#project-standard") || "c++17",
        build_type: get("#project-build-type") || "Debug",
        flags: splitList(get("#project-flags")),
        include_dirs: splitList(get("#project-includes")),
        source_dir: get("#project-source-dir") || "src",
        build_dir: get("#project-build-dir") || "build",
        binary_dir: get("#project-binary-dir") || "bin",
        targets: collectTargets(),
        export_compile_commands: this.mustGet<HTMLInputElement>("#project-export-cc").checked,
        use_cmake: settings.use_cmake,
        tasks: {
          configure: { command: get("#task-configure-command") },
          build: { command: get("#task-build-command") },
          run: { command: get("#task-run-command") },
          test: { command: get("#task-test-command") },
          default_task: (get("#project-default-task") || "build") as ProjectSettings["tasks"]["default_task"],
        },
        profile: (get("#project-profile") || "Debug") as ProfileId,
        profiles: {
          debug: readProfile("#profile-debug"),
          release: readProfile("#profile-release"),
        },
      };
    };

    const close = () => {
      overlay.classList.add("hidden");
      document.removeEventListener("keydown", onKey, true);
    };
    const save = async (createCmake: boolean) => {
      const config = collect();
      const format = this.mustGet<HTMLSelectElement>("#project-format").value as ConfigFormat;
      try {
        if (createCmake) {
          const extras: string[] = [];
          if (this.mustGet<HTMLInputElement>("#project-extra-clangd").checked) extras.push("clangd");
          if (this.mustGet<HTMLInputElement>("#project-extra-format").checked) extras.push("clang-format");
          if (this.mustGet<HTMLInputElement>("#project-extra-gitignore").checked) extras.push("gitignore");
          config.use_cmake = true;
          await createCmakeProject(root, config, format, extras);
        } else {
          await saveProjectSettings(root, config, format);
        }
        this.projectConfiguration = { ...config, use_cmake: createCmake || config.use_cmake };
        this.syncTaskInputsFromSettings();
        close();
        void this.refreshProjectConfig();
        void this.renderFileTree();
        this.setStatus(createCmake
          ? `CMakeLists.txt creado para '${config.name}' · ${format === "toml" ? ".cpp-ide.toml" : ".cpp-ide.json"} guardado`
          : `Configuración guardada (${format === "toml" ? ".cpp-ide.toml" : ".cpp-ide.json"})`);
      } catch (err) {
        hint.textContent = String(err);
        hint.classList.add("error");
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); close(); this.view.focus(); }
    };
    document.addEventListener("keydown", onKey, true);
    this.mustGet<HTMLButtonElement>("#btn-project-config-close").onclick = close;
    this.mustGet<HTMLButtonElement>("#btn-project-config-cancel").onclick = close;
    this.mustGet<HTMLButtonElement>("#btn-add-target").onclick = () => {
      addTargetRow(`target${targetsContainer.children.length + 1}`, ["*.cpp"], "executable");
    };
    this.mustGet<HTMLButtonElement>("#btn-project-save-only").onclick = () => void save(false);
    this.mustGet<HTMLButtonElement>("#btn-project-reconfigure").onclick = () => void (async () => {
      const config = collect();
      config.use_cmake = true;
      const format = this.mustGet<HTMLSelectElement>("#project-format").value as ConfigFormat;
      try {
        await reconfigureCmake(root, config, format);
        this.projectConfiguration = config;
        close();
        void this.refreshProjectConfig();
        void this.renderFileTree();
        this.setStatus("CMakeLists.txt reconfigurado (copia en CMakeLists.txt.bak)");
      } catch (err) {
        hint.textContent = String(err);
        hint.classList.add("error");
      }
    })();
    this.mustGet<HTMLButtonElement>("#btn-project-create-cmake").onclick = () => void save(true);
    this.mustGet<HTMLInputElement>("#project-name").focus();
  }

  private async openBuildPanel(action?: TaskId | "clean"): Promise<void> {
    if (!this.workspaceRoot) { this.setStatus("Abre una carpeta configurada para compilar"); return; }
    this.showBuildPanel();
    await this.ensureTaskListener();

    const initial: TaskId | null = action === "clean" ? null : (action ?? null);
    if (action === "clean") void this.cleanWorkspace();
    else if (initial) void this.executeTask(initial);
  }

  private toggleTerminal(): void {
    if (this.terminal.isVisible()) {
      this.terminal.hide();
      this.view.focus();
      return;
    }
    this.showBottomPanel("#terminal-panel");
    this.terminal.show();
  }

  private newTerminal(): void {
    const first = !this.terminal.isVisible();
    this.showBottomPanel("#terminal-panel");
    // Al mostrarse sin ninguna abierta, el panel ya crea la primera.
    if (first && !this.terminal.hasTabs()) this.terminal.show(); else void this.terminal.add();
  }

  private toggleBreakpoint(withCondition = false): void {
    if (!this.activePath || !canDebug(this.activePath)) { this.setStatus("Abre un archivo de C, C++, Python, JavaScript o TypeScript para poner breakpoints"); return; }
    if (withCondition) editConditionAtCursor(this.view); else toggleBreakpointAtCursor(this.view);
  }

  private showBottomPanel(selector: "#build-panel" | "#terminal-panel" | "#diff-panel" | "#debug-panel"): void {
    for (const panel of ["#build-panel", "#terminal-panel", "#diff-panel", "#debug-panel"]) {
      this.mustGet<HTMLElement>(panel).classList.toggle("hidden", panel !== selector);
    }
  }

  /** El borde superior de los paneles inferiores se arrastra; todos comparten la altura. */
  private bindPanelDivider(): void {
    const divider = this.mustGet<HTMLElement>("#panel-divider");
    const area = divider.parentElement!;
    const panel = () => area.querySelector<HTMLElement>(".build-panel:not(.hidden)")!;
    const resize = (height: number) => {
      area.style.setProperty("--panel-height", `${Math.max(0, Math.round(height))}px`);
      // El CSS limita la altura: se guarda la que de verdad tiene.
      const shown = panel().offsetHeight;
      divider.setAttribute("aria-valuenow", String(shown));
      return shown;
    };
    const saved = loadPanelHeight();
    if (saved) area.style.setProperty("--panel-height", `${saved}px`);
    let offset = 0;
    divider.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      offset = panel().getBoundingClientRect().top - e.clientY;
      divider.setPointerCapture(e.pointerId);
    });
    divider.addEventListener("pointermove", (e) => {
      if (divider.hasPointerCapture(e.pointerId)) resize(area.getBoundingClientRect().bottom - e.clientY - offset);
    });
    divider.addEventListener("lostpointercapture", () => savePanelHeight(resize(panel().offsetHeight)));
    divider.addEventListener("dblclick", () => {
      area.style.removeProperty("--panel-height");
      savePanelHeight(0);
    });
    divider.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
      e.preventDefault();
      savePanelHeight(resize(panel().offsetHeight + (e.key === "ArrowUp" ? 24 : -24)));
    });
  }

  // -------------------------
  // Agentes de IA y vista previa
  // -------------------------

  private loadAgents(): Promise<AgentPanel> {
    return (this.agentsLoading ??= import("./editor/agentPanel").then(({ AgentPanel }) => (this.agents = new AgentPanel(this.mustGet<HTMLElement>("#agent-panel"), {
      root: () => this.workspaceRoot,
      context: () => this.agentContext(),
      projectFiles: async () => (this.workspaceRoot ? listProjectFiles(this.workspaceRoot) : []),
      unsavedFiles: () => this.unsavedFiles(),
      openFile: (path) => void this.openFile(path),
      insertCode: (code) => this.insertCode(code),
      openFolder: () => void this.openFolder(),
      setStatus: (message) => this.setStatus(message),
      onFilesChanged: async () => { await this.syncOpenFilesFromDisk(); await this.renderFileTree(); await this.git.refresh(); },
      onVisibility: (visible) => this.onAgentVisibility(visible),
    }))));
  }

  private toggleAgents(): void {
    void this.loadAgents().then((agents) => agents.toggle());
  }

  private loadPreview(): Promise<MarkdownPreview> {
    return (this.previewLoading ??= import("./editor/markdownPreview").then(({ MarkdownPreview }) => (this.preview = new MarkdownPreview(this.mustGet<HTMLElement>("#markdown-preview"), {
      imageUrl: (target) => invoke<string>("preview_url", { root: this.workspaceRoot, path: this.besidePreview(target) }),
      openFile: (target) => void this.openFile(this.besidePreview(target)),
    }))));
  }

  /** Pide al agente que arregle `problem` o, sin él, lo último que falló o los errores del archivo abierto. */
  private async fixWithAi(problem?: { path: string; line: number; column: number; message: string }): Promise<void> {
    const root = this.workspaceRoot;
    if (!root) { this.setStatus("Abre una carpeta para pedir ayuda a la IA"); return; }
    const place = (item: { path: string; line: number; column: number; message: string }) => `${relativePath(resolveProblemPath(item.path, root), root)}:${item.line}:${item.column}: ${item.message}`;
    const path = this.activePath;
    const errors = path ? this.diagnostics.filter(({ severity }) => severity === 1).slice(0, 20)
      .map(({ range, message }) => place({ path, line: range.start.line + 1, column: range.start.character + 1, message })) : [];
    let text: string;
    if (problem) text = `Arregla este error:\n\n${place(problem)}`;
    else if (this.failure) {
      const { command, output } = this.failure;
      const fence = "`".repeat(Math.max(3, ...[...output.matchAll(/`+/g)].map(([run]) => run.length + 1)));
      text = `Arregla el error de esta orden: ${command}\n\n${fence}\n${output.trim().slice(-MAX_FAILURE_OUTPUT)}\n${fence}`;
    } else if (errors.length) text = `Arregla ${errors.length === 1 ? "este error" : "estos errores"}:\n\n${errors.join("\n")}`;
    else { this.setStatus("No hay errores que arreglar"); return; }
    if (!(await this.saveBefore("pedir ayuda a la IA"))) return;
    await (await this.loadAgents()).send(text);
  }

  private agentContext(): EditorContext | null {
    const file = this.getActiveFile();
    if (!file) return null;
    const { state } = this.view;
    const { from, to, empty } = state.selection.main;
    if (empty || this.isNotebook(file)) return { path: file.path, selection: null };
    return { path: file.path, selection: { from: state.doc.lineAt(from).number, to: state.doc.lineAt(to).number, text: state.sliceDoc(from, to) } };
  }

  private insertCode(code: string): void {
    const file = this.getActiveFile();
    if (!file || this.isNotebook(file)) { this.setStatus("Abre un archivo de texto para insertar el código"); return; }
    this.view.dispatch(this.view.state.replaceSelection(code), { scrollIntoView: true, userEvent: "input.paste" });
    this.view.focus();
  }

  private onAgentVisibility(visible: boolean): void {
    this.mustGet<HTMLElement>("#btn-toggle-agent").setAttribute("aria-pressed", String(visible));
    saveAgentPanel({ ...loadAgentPanel(), open: visible });
    if (!visible) this.view?.focus();
  }

  private bindAgentDivider(): void {
    const divider = this.mustGet<HTMLElement>("#agent-divider");
    const panel = this.mustGet<HTMLElement>("#agent-panel");
    const saved = loadAgentPanel();
    const resize = (width: number) => panel.style.setProperty("--agent-width", `${Math.max(0, Math.round(width))}px`);
    // El CSS limita el ancho: se guarda el que de verdad tiene.
    const save = () => saveAgentPanel({ open: true, width: panel.offsetWidth });
    if (saved.width) resize(saved.width);
    divider.addEventListener("pointerdown", (e) => { if (e.button === 0) { e.preventDefault(); divider.setPointerCapture(e.pointerId); } });
    divider.addEventListener("pointermove", (e) => { if (divider.hasPointerCapture(e.pointerId)) resize(panel.getBoundingClientRect().right - e.clientX); });
    divider.addEventListener("lostpointercapture", save);
    divider.addEventListener("dblclick", () => { panel.style.removeProperty("--agent-width"); saveAgentPanel({ open: true, width: 0 }); });
    divider.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      resize(panel.offsetWidth + (e.key === "ArrowLeft" ? 24 : -24));
      save();
    });
    if (saved.open) void this.loadAgents().then((agents) => agents.show(false));
  }

  /** Ruta de `target`, que en un archivo Markdown es relativa a su carpeta o, con `/`, al proyecto. */
  private besidePreview(target: string): string {
    const relative = decodeURIComponent(target.split(/[?#]/)[0]!);
    const base = relative.startsWith("/") && this.workspaceRoot ? this.workspaceRoot : dirname(this.previewPath ?? "");
    const parts: string[] = [];
    for (const part of `${base}/${relative}`.replace(/\\/g, "/").split("/")) {
      if (part === "..") parts.pop();
      else if (part !== "." && (part || !parts.length)) parts.push(part);
    }
    return parts.join("/");
  }

  private togglePreview(): void {
    const path = this.activePath && isMarkdown(this.activePath) ? this.activePath : null;
    if (this.previewPath && (!path || path === this.previewPath)) { this.closePreview(); return; }
    if (!path) { this.setStatus("Abre un archivo Markdown para ver la vista previa"); return; }
    this.previewPath = path;
    this.refreshPreview();
    this.rememberSession();
  }

  private closePreview(): void {
    this.previewPath = null;
    this.refreshPreview();
    this.rememberSession();
    this.view.focus();
  }

  /** Con la vista previa abierta, ir a otro Markdown la cambia; ir a cualquier otro archivo la deja como está. */
  private followPreview(): void {
    if (this.previewPath && this.activePath && isMarkdown(this.activePath)) this.previewPath = this.activePath;
  }

  /** Si la vista previa muestra `entry` o algo de dentro. */
  private previewShows(entry: FsEntry): boolean {
    return this.previewPath === entry.path || (entry.is_dir && !!this.previewPath?.startsWith(entry.path + "/"));
  }

  private refreshPreview(): void {
    const path = this.previewPath;
    const button = this.mustGet<HTMLElement>("#btn-markdown-preview");
    button.classList.toggle("hidden", !this.activePath || !isMarkdown(this.activePath));
    button.setAttribute("aria-pressed", String(path !== null && path === this.activePath));
    this.mustGet<HTMLElement>(".editor-main").classList.toggle("only-preview", path !== null && !this.openFiles.length);
    if (!path) { this.preview?.hide(); return; }
    void this.showPreview(path);
  }

  private async showPreview(path: string): Promise<void> {
    const preview = await this.loadPreview();
    const find = () => this.openFiles.find((f) => f.path === path);
    const file = find();
    try {
      const saved = file ? "" : await readFile(path);
      if (this.previewPath !== path || find() !== file) return;
      preview.show(path, () => file?.content ?? saved, this.paneFor(path)?.view ?? null);
    } catch (err) {
      if (this.previewPath !== path || find()) return;
      this.closePreview();
      this.setStatus(`No se pudo leer ${basename(path)}: ${String(err)}`);
    }
  }

  private showBuildPanel(): void {
    this.showBottomPanel("#build-panel");
  }

  private hideBuildPanel(): void {
    this.mustGet<HTMLElement>("#build-panel").classList.add("hidden");
    this.view?.focus();
  }

  private toggleBuildPanel(): void {
    const panel = this.mustGet<HTMLElement>("#build-panel");
    if (panel.classList.contains("hidden")) {
      this.showBuildPanel();
      void this.ensureTaskListener();
    } else {
      panel.classList.add("hidden");
    }
  }

  private async ensureTaskListener(): Promise<void> {
    if (!this.taskUnlisten) {
      this.taskUnlisten = await onTaskOutput((event) => this.onTaskOutputEvent(event));
    }
  }

  private async startDebugging(): Promise<void> {
    if (this.debug.isActive()) { this.showBottomPanel("#debug-panel"); return; }
    const root = this.workspaceRoot;
    const file = this.activePath;
    const kind = file ? runKind(file) : null;
    if (file && kind === "script") {
      if (await this.saveBefore("depurar")) await this.debug.start({ root, file });
      return;
    }
    if (kind) { this.setStatus("Los cuadernos y las páginas HTML no se depuran aquí: abre un archivo de C, C++, Python, JavaScript o TypeScript"); return; }
    if (!root) { this.setStatus("Abre una carpeta para depurar"); return; }
    // Se compila lo que hay en disco: sin guardar, las líneas no coincidirían.
    if (!(await this.saveBefore("depurar"))) return;
    if (this.projectConfiguration?.profile.toLowerCase() === "release") {
      const ok = await confirm("El perfil activo es Release: sin símbolos de depuración, los breakpoints pueden no funcionar. ¿Depurar de todos modos?");
      if (!ok) return;
    }
    if (!(await this.executeTask("build"))) return;
    await this.debug.start({ root, args: splitList(this.mustGet<HTMLInputElement>("#project-run-args").value) });
  }

  /** Atajos que solo existen mientras se depura; devuelve si atendió la tecla. */
  private handleDebugKey(event: KeyboardEvent): boolean {
    if (event.ctrlKey || event.metaKey || event.altKey || !this.debug.isActive()) return false;
    if (event.key === "F5") void (event.shiftKey ? this.debug.stop() : this.debug.resume("continue"));
    else if (event.key === "F10") void this.debug.resume("next");
    else if (event.key === "F11") void this.debug.resume(event.shiftKey ? "stepOut" : "stepIn");
    else return false;
    event.preventDefault();
    event.stopPropagation();
    return true;
  }

  private showDebugLocation(path: string, line: number): void {
    this.debugLocation = { path, line };
    // Reabrir el archivo activo perdería el historial de deshacer en cada paso.
    const pane = this.paneFor(path);
    if (pane) { this.activatePane(pane); this.markDebugLocation(true); }
    else void this.openFile(path, true).then(() => this.markDebugLocation(true));
  }

  private markDebugLocation(scroll = false): void {
    const location = this.debugLocation;
    for (const pane of this.panes) {
      const { doc } = pane.view.state;
      const here = location && location.path === pane.path && location.line <= doc.lines ? location.line : null;
      const effects: StateEffect<unknown>[] = [setStopLine.of(here)];
      if (here === null || !scroll || pane !== this.pane) { pane.view.dispatch({ effects }); continue; }
      const anchor = doc.line(here).from;
      effects.push(EditorView.scrollIntoView(anchor, { y: "center" }));
      pane.view.dispatch({ effects, selection: { anchor } });
    }
  }

  /** Devuelve si la tarea terminó bien. */
  private async executeTask(task: TaskId): Promise<boolean> {
    if (!this.workspaceRoot) { this.setStatus("Abre una carpeta configurada para compilar"); return false; }
    if (this.taskRunning) { this.setStatus("Ya hay una tarea en ejecución"); this.showBuildPanel(); return false; }
    const root = this.workspaceRoot;
    const args = task === "run" ? splitList(this.mustGet<HTMLInputElement>("#project-run-args").value) : [];
    const ok = await this.showTask(task, this.taskLabel(task), () => runTask(root, task, args));
    if (task === "configure" || task === "build") void this.refreshProjectConfig();
    return ok;
  }

  /** Muestra en el panel de salida la tarea que lanza `start`. */
  private async showTask(task: TaskId | "file", label: string, start: () => Promise<BuildResult>): Promise<boolean> {
    this.showBuildPanel();
    await this.ensureTaskListener();
    const output = this.mustGet<HTMLElement>("#build-output");
    const status = this.mustGet<HTMLElement>("#build-status");
    this.taskRunning = true;
    this.currentTask = task;
    this.taskStopping = false;
    this.taskOutputLength = 0;
    this.taskPartialLines = { stdout: "", stderr: "" };
    this.setTaskControls(true, task === "run" || task === "file");
    status.classList.remove("is-error", "is-match", "is-running");
    status.classList.add("is-running");
    status.textContent = `${label} en curso…`;
    output.textContent = "";
    this.problems.reset();
    this.renderProblems();
    this.setFailure(null);
    const result = await start();
    this.currentTask = null;
    this.taskRunning = false;
    status.classList.remove("is-running");
    this.setTaskControls(false, false);
    if (this.taskOutputLength < result.output.length) {
      // El streaming no llegó completo (o la tarea no arrancó): se usa la salida final.
      output.textContent = result.output;
      this.problems.reset();
      this.problems.parseText(result.output);
    } else {
      this.problems.add(this.taskPartialLines.stdout);
      this.problems.add(this.taskPartialLines.stderr);
      if (!output.textContent?.trim()) output.textContent = result.ok ? "OK" : "Error";
    }
    this.renderProblems();
    const outcome = this.taskStopping ? "detenido" : result.ok ? "correcto" : "falló";
    status.textContent = `${label}: ${outcome} · ${result.command}`;
    status.classList.add(result.ok ? "is-match" : "is-error");
    this.setStatus(`${label}: ${outcome}`);
    this.setFailure(result.ok || this.taskStopping ? null : { command: result.command, output: result.output });
    return result.ok;
  }

  private setFailure(failure: { command: string; output: string } | null): void {
    this.failure = failure;
    this.mustGet<HTMLElement>("#btn-build-fix").classList.toggle("hidden", !failure);
  }

  private setTaskControls(running: boolean, interactive: boolean): void {
    this.mustGet<HTMLButtonElement>("#btn-build-stop").disabled = !running;
    this.mustGet<HTMLElement>("#task-input-row").classList.toggle("hidden", !interactive);
    const input = this.mustGet<HTMLInputElement>("#task-input");
    input.value = "";
    input.disabled = !interactive;
    if (interactive) input.focus();
  }

  private async stopCurrentTask(): Promise<void> {
    if (!this.currentTask) { this.setStatus("No hay ninguna tarea en ejecución"); return; }
    this.taskStopping = true;
    this.mustGet<HTMLButtonElement>("#btn-build-stop").disabled = true;
    this.setStatus("Deteniendo tarea…");
    try {
      await stopTask();
    } catch (err) {
      this.taskStopping = false;
      this.mustGet<HTMLButtonElement>("#btn-build-stop").disabled = !this.currentTask;
      this.setStatus(`No se pudo detener la tarea: ${String(err)}`);
    }
  }

  private async submitTaskInput(): Promise<void> {
    const input = this.mustGet<HTMLInputElement>("#task-input");
    const text = `${input.value}\n`;
    input.value = "";
    this.appendTaskOutput(text);
    try {
      await sendTaskInput(text);
    } catch (err) {
      this.setStatus(`No se pudo enviar la entrada: ${String(err)}`);
    }
  }

  private async closeTaskInput(): Promise<void> {
    this.mustGet<HTMLInputElement>("#task-input").disabled = true;
    try {
      await sendTaskInput(null);
      this.setStatus("Entrada del programa cerrada");
    } catch (err) {
      this.setStatus(`No se pudo cerrar la entrada: ${String(err)}`);
    }
  }

  private appendTaskOutput(text: string): void {
    const output = this.mustGet<HTMLElement>("#build-output");
    output.append(text);
    output.scrollTop = output.scrollHeight;
  }

  private taskLabel(task: TaskId): string {
    switch (task) {
      case "configure": return "Configuración";
      case "build": return "Compilación";
      case "run": return "Ejecución";
      case "test": return "Tests";
    }
  }

  private onTaskOutputEvent(event: TaskOutputEvent): void {
    if (!this.currentTask || event.task !== this.currentTask) return;
    this.taskOutputLength += event.text.length;
    const lines = (this.taskPartialLines[event.stream] + event.text).split("\n");
    // El prefijo [err] solo se muestra; no debe alterar el parseo del compilador.
    const shown = event.stream === "stderr" && event.task !== "file"
      ? (this.taskPartialLines.stderr ? "" : "[err] ") + event.text.replace(/\n(?!$)/g, "\n[err] ")
      : event.text;
    this.taskPartialLines[event.stream] = lines.pop() ?? "";
    this.appendTaskOutput(shown);
    const added = lines.flatMap((line) => this.problems.add(line));
    if (added.length > 0) this.renderProblems();
  }

  private toggleProblemsPanel(): void {
    this.problemsVisible = !this.problemsVisible;
    this.mustGet<HTMLElement>("#problems-panel").classList.toggle("hidden", !this.problemsVisible);
    this.mustGet<HTMLButtonElement>("#btn-problems-toggle").classList.toggle("active", this.problemsVisible);
  }

  private clearBuildOutput(): void {
    this.mustGet<HTMLElement>("#build-output").textContent = "";
    this.problems.reset();
    this.renderProblems();
  }

  private renderProblems(): void {
    const countEl = this.mustGet<HTMLElement>("#problems-count");
    const list = this.mustGet<HTMLElement>("#problems-list");
    const problems = this.problems.all();
    const errors = problems.filter((p) => p.severity === "error").length;
    const warnings = problems.filter((p) => p.severity === "warning").length;
    countEl.textContent = problems.length ? `${errors} ${errors === 1 ? "error" : "errores"}, ${warnings} ${warnings === 1 ? "aviso" : "avisos"}` : "0 problemas";
    countEl.classList.toggle("has-errors", errors > 0);
    countEl.classList.toggle("has-warnings", errors === 0 && warnings > 0);
    list.textContent = "";
    for (const problem of problems) {
      list.appendChild(this.createProblemRow(problem));
    }
  }

  private createProblemRow(problem: Problem): HTMLElement {
    const row = document.createElement("button");
    row.type = "button";
    row.className = `problem-row sev-${problem.severity}`;
    row.title = `${problem.raw}\n${problem.path}:${problem.line}:${problem.column}`;
    const badge = document.createElement("span");
    badge.className = "problem-badge";
    badge.append(icon(problem.severity === "error" ? "circle-x" : problem.severity === "warning" ? "triangle-alert" : "info"));
    const info = document.createElement("span");
    info.className = "problem-info";
    const where = document.createElement("span");
    where.className = "problem-where";
    where.textContent = `${basename(problem.path)}:${problem.line}:${problem.column}`;
    const message = document.createElement("span");
    message.className = "problem-message";
    message.textContent = problem.message;
    info.append(where, message);
    row.append(badge, info);
    row.onclick = () => void this.openProblem(problem);
    if (problem.severity === "note") return row;
    const line = document.createElement("div");
    line.className = "problem-line";
    const fix = document.createElement("button");
    fix.type = "button";
    fix.className = "btn btn-small";
    fix.textContent = "Arreglar con IA";
    fix.setAttribute("aria-label", `Arreglar con IA: ${problem.message}`);
    fix.onclick = () => void this.fixWithAi(problem);
    line.append(row, fix);
    return line;
  }

  private async openProblem(problem: Problem): Promise<void> {
    const path = resolveProblemPath(problem.path, this.workspaceRoot);
    if (!this.openFiles.some((f) => f.path === path)) {
      try {
        await this.openFile(path, true);
      } catch {
        this.setStatus(`No se pudo abrir: ${path}`);
        return;
      }
    } else {
      this.switchToFile(path);
    }
    this.goToLspPosition(problem.line - 1, problem.column - 1);
    this.setStatus(`${problem.severity === "error" ? "Error" : "Aviso"}: ${problem.message}`);
  }

  private syncTaskInputsFromSettings(): void {
    const s = this.projectConfiguration ?? DEFAULT_PROJECT_SETTINGS;
    const set = (id: string, value: string) => {
      const el = document.querySelector<HTMLInputElement | HTMLSelectElement>(id);
      if (el && document.activeElement !== el) el.value = value;
    };
    set("#task-configure-command", s.tasks?.configure.command ?? "");
    set("#task-build-command", s.tasks?.build.command ?? "");
    set("#task-run-command", s.tasks?.run.command ?? "");
    set("#task-test-command", s.tasks?.test.command ?? "");
    set("#project-profile", s.profile ?? DEFAULT_PROJECT_SETTINGS.profile);
    set("#project-default-task", s.tasks?.default_task ?? DEFAULT_PROJECT_SETTINGS.tasks.default_task);
    set("#profile-debug-build-type", s.profiles?.debug.build_type ?? DEFAULT_PROJECT_SETTINGS.profiles.debug.build_type);
    set("#profile-debug-flags", formatList(s.profiles?.debug.flags ?? DEFAULT_PROJECT_SETTINGS.profiles.debug.flags));
    set("#profile-debug-build-dir", s.profiles?.debug.build_dir ?? "");
    set("#profile-debug-binary-dir", s.profiles?.debug.binary_dir ?? "");
    set("#profile-release-build-type", s.profiles?.release.build_type ?? DEFAULT_PROJECT_SETTINGS.profiles.release.build_type);
    set("#profile-release-flags", formatList(s.profiles?.release.flags ?? DEFAULT_PROJECT_SETTINGS.profiles.release.flags));
    set("#profile-release-build-dir", s.profiles?.release.build_dir ?? "");
    set("#profile-release-binary-dir", s.profiles?.release.binary_dir ?? "");

    const profile = s.profile === "Release" ? "Release" : "Debug";
    const badge = document.querySelector<HTMLElement>("#build-profile");
    if (badge) {
      badge.textContent = profile;
      badge.classList.toggle("is-release", profile === "Release");
      badge.title = `Perfil activo: ${profile}`;
    }
    const task = s.tasks?.default_task ?? DEFAULT_PROJECT_SETTINGS.tasks.default_task;
    const defaultBtn = document.querySelector<HTMLButtonElement>("#btn-build-default");
    if (defaultBtn) {
      const label = task === "configure" ? "Configure" : task === "build" ? "Build" : task === "run" ? "Run" : "Test";
      defaultBtn.querySelector("span")!.textContent = label;
      defaultBtn.title = this.shortcuts.describe(`Ejecutar tarea por defecto: ${label}`, "task-default");
    }
  }

  /** Guarda todo; devuelve si se puede seguir. */
  private async saveBefore(action: string): Promise<boolean> {
    await this.autoSave();
    const unsaved = this.unsavedFiles();
    if (unsaved.length > 0) this.setStatus(`Guarda antes de ${action}: ${unsaved.join(", ")}`);
    return unsaved.length === 0;
  }

  /** Ejecuta el archivo activo según su tipo; en C/C++, el proyecto. */
  private async run(defaultTask = false): Promise<void> {
    const active = this.getActiveFile();
    const kind = active && runKind(active.path);
    if (!active || !kind) { await (defaultTask ? this.runDefaultTask() : this.buildAndRun()); return; }
    if (kind === "notebook") {
      const notebook = this.activeNotebook();
      if (notebook) notebook.runAll(); else this.setStatus("Este cuaderno está abierto como texto");
      return;
    }
    if (!(await this.saveBefore("ejecutar"))) return;
    if (kind === "page") {
      try {
        await openUrl(await invoke<string>("preview_url", { root: this.workspaceRoot, path: active.path }));
        this.setStatus(`${active.name} abierto en el navegador`);
      } catch (err) {
        this.setStatus(String(err));
      }
      return;
    }
    if (this.taskRunning) { this.setStatus("Ya hay una tarea en ejecución"); this.showBuildPanel(); return; }
    await this.showTask("file", active.name, () => runFile(this.workspaceRoot, active.path));
  }

  private async runDefaultTask(): Promise<void> {
    if (!this.workspaceRoot) { this.setStatus("Abre una carpeta configurada para ejecutar la tarea por defecto"); return; }
    const task = this.projectConfiguration?.tasks?.default_task ?? await loadDefaultTask(this.workspaceRoot);
    await this.executeTask(task);
  }

  private async buildAndRun(): Promise<void> {
    if (!this.workspaceRoot) { this.setStatus("Abre una carpeta para ejecutar"); return; }
    if (!(await this.saveBefore("ejecutar"))) return;
    if (await this.executeTask("build")) await this.executeTask("run");
  }

  private async cleanWorkspace(): Promise<void> {
    if (!this.workspaceRoot) { this.setStatus("Abre una carpeta para limpiar"); return; }
    if (this.taskRunning) { this.setStatus("Ya hay una tarea en ejecución"); this.showBuildPanel(); return; }
    const root = this.workspaceRoot;
    this.showBuildPanel();
    const output = this.mustGet<HTMLElement>("#build-output");
    const status = this.mustGet<HTMLElement>("#build-status");
    this.taskRunning = true;
    status.classList.remove("is-error", "is-match", "is-running");
    status.classList.add("is-running");
    status.textContent = "Limpieza en curso…";
    output.textContent = "";
    const result = await cleanProject(root);
    this.taskRunning = false;
    status.classList.remove("is-running");
    if (result.output) this.problems.parseText(result.output);
    this.renderProblems();
    output.textContent = result.output || (result.ok ? "OK" : "Error");
    status.textContent = `Limpieza: ${result.ok ? "correcto" : "falló"} · ${result.command}`;
    status.classList.add(result.ok ? "is-match" : "is-error");
    this.setStatus(`Limpieza: ${result.ok ? "correcto" : "falló"}`);
    void this.refreshProjectConfig();
  }

  // -------------------------
  // Code actions / quick fixes (LSP)
  // -------------------------

  private async openCodeActions(): Promise<void> {
    const active = this.getActiveFile();
    if (!active) { this.setStatus("Abre un archivo para ver acciones rápidas"); return; }
    if (!this.lsp.isReady()) { this.setStatus("Sin servidor de lenguaje para este archivo: no hay acciones rápidas"); return; }

    await this.lsp.flushChanges();
    const head = this.view.state.selection.main.head;
    const line = this.view.state.doc.lineAt(head);
    const pos = { line: line.number - 1, character: head - line.from };
    const actions = (await this.lsp.codeActions(pos)).filter(
      (action) => action.edits.length > 0 || !!action.command,
    );

    const broken = this.diagnostics.find(({ range }) => range.start.line <= pos.line && range.end.line >= pos.line);
    if (actions.length === 0 && !broken) {
      this.setStatus("No hay acciones rápidas en esta posición ");
      return;
    }

    const overlay = this.mustGet<HTMLElement>("#code-actions-overlay");
    const count = this.mustGet<HTMLElement>("#code-actions-count");
    const list = this.mustGet<HTMLElement>("#code-actions-list");
    count.textContent = actions.length ? `${actions.length} acción(es) disponible(s)` : "El servidor de lenguaje no propone ninguna";
    list.textContent = "";

    const close = () => {
      overlay.classList.add("hidden");
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("mousedown", onBackdrop, true);
    };
    const apply = async (action: LspCodeAction) => {
      let touched = 0;
      if (action.edits.length > 0) touched = await this.applyRenameEdits(action.edits);
      if (action.command) {
        const ok = await this.lsp.executeCommand(action.command, action.arguments);
        if (!ok && touched === 0) {
          this.setStatus(`No se pudo ejecutar '${action.command}'`);
          close();
          return;
        }
      }
      close();
      void this.refreshOutline();
      this.renderTabs();
      this.syncDirty();
      this.scheduleInlayHints(150);
      this.setStatus(`Acción aplicada: ${action.title}${touched > 0 ? ` (${touched} archivo(s))` : ""}`);
      this.view.focus();
    };

    actions.forEach((action, index) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "code-action-item";
      const badge = document.createElement("span");
      badge.className = "code-action-badge";
      badge.textContent = String(index + 1);
      const info = document.createElement("span");
      info.className = "code-action-info";
      const title = document.createElement("strong");
      title.textContent = action.title;
      info.appendChild(title);
      if (action.kind) {
        const kind = document.createElement("small");
        kind.textContent = `${action.kind}${action.is_preferred ? " · preferida" : ""}`;
        info.appendChild(kind);
      }
      button.append(badge, info);
      button.onclick = () => void apply(action);
      list.appendChild(button);
    });
    if (broken) {
      const ask = document.createElement("button");
      ask.type = "button";
      ask.className = "code-action-item";
      const title = document.createElement("strong");
      title.textContent = "Arreglar con IA";
      const detail = document.createElement("small");
      detail.textContent = broken.message;
      const info = document.createElement("span");
      info.className = "code-action-info";
      info.append(title, detail);
      const badge = document.createElement("span");
      badge.className = "code-action-badge";
      badge.append(icon("message-square"));
      ask.append(badge, info);
      ask.onclick = () => { close(); void this.fixWithAi({ path: active.path, line: broken.range.start.line + 1, column: broken.range.start.character + 1, message: broken.message }); };
      list.appendChild(ask);
    }

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); close(); this.view.focus(); return; }
      const index = Number(e.key) - 1;
      if (Number.isInteger(index) && index >= 0 && index < actions.length) {
        e.preventDefault();
        void apply(actions[index]!);
      }
    };
    const onBackdrop = (e: MouseEvent) => { if (e.target === overlay) close(); };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("mousedown", onBackdrop, true);
    this.mustGet<HTMLButtonElement>("#btn-code-actions-close").onclick = close;
    this.mustGet<HTMLButtonElement>("#btn-code-actions-done").onclick = () => { close(); this.view.focus(); };
    overlay.classList.remove("hidden");
  }

  // -------------------------
  // Rename de símbolos (LSP)
  // -------------------------

  private async formatDocument(): Promise<void> {
    if (!this.getActiveFile()) { this.setStatus("Abre un archivo para formatearlo"); return; }
    if (!this.lsp.isReady() || !this.lsp.getUri()) { this.setStatus("Sin servidor de lenguaje para este archivo: no se puede formatear"); return; }
    await this.lsp.flushChanges();
    const doc = this.view.state.doc;
    try {
      const edits = await this.lsp.format(this.settings.tabSize, this.settings.indentStyle === "spaces");
      if (this.view.state.doc !== doc) { this.setStatus("El documento cambió mientras se formateaba; inténtalo de nuevo"); return; }
      if (edits.length === 0) { this.setStatus("El documento ya está formateado"); return; }
      const content = doc.toString();
      const changes = edits.map((edit) => ({
        from: this.offsetAt(content, edit.range.start.line, edit.range.start.character),
        to: this.offsetAt(content, edit.range.end.line, edit.range.end.character),
        insert: edit.new_text,
      }));
      this.view.dispatch({ changes });
      this.setStatus("Documento formateado");
    } catch (err) {
      this.setStatus(`No se pudo formatear: ${String(err)}`);
    }
  }

  private offsetAt(content: string, lineZero: number, character: number): number {
    const lines = content.split("\n");
    let offset = 0;
    for (let i = 0; i < lineZero && i < lines.length; i++) offset += lines[i]!.length + 1;
    return Math.min(content.length, offset + Math.max(0, character));
  }

  private async applyRenameEdits(edits: LspRenameEdit[]): Promise<number> {
    const byPath = new Map<string, LspRenameEdit[]>();
    for (const edit of edits) {
      const path = pathFromUri(edit.uri);
      if (!path) continue;
      const list = byPath.get(path) ?? [];
      list.push(edit);
      byPath.set(path, list);
    }

    let touched = 0;
    for (const [path, list] of byPath) {
      try {
        const open = this.openFiles.find((file) => file.path === path) ?? null;
        const content = open ? open.content : await readFile(path);
        const replacements = list
          .map((edit) => {
            const start = this.offsetAt(content, edit.range.start.line, edit.range.start.character);
            const end = this.offsetAt(content, edit.range.end.line, edit.range.end.character);
            return { from: Math.min(start, end), to: Math.max(start, end), insert: edit.new_text };
          })
          .filter((r) => r.to >= r.from)
          .sort((a, b) => b.from - a.from || b.to - a.to);

        let updated = content;
        for (const r of replacements) updated = updated.slice(0, r.from) + r.insert + updated.slice(r.to);

        await writeFile(path, updated);
        if (open) {
          open.content = updated;
          open.savedContent = updated;
        }
        this.paneFor(path)?.view.dispatch({ changes: [...replacements].sort((a, b) => a.from - b.from) });
        touched++;
      } catch (err) {
        this.setStatus(`No se pudieron aplicar cambios en ${basename(path)}: ${String(err)}`);
      }
    }
    return touched;
  }

  private async openSymbolRenameDialog(): Promise<void> {
    const active = this.getActiveFile();
    if (!active) { this.setStatus("Abre un archivo para renombrar un símbolo"); return; }
    if (!this.lsp.isReady()) { this.setStatus("Sin servidor de lenguaje para este archivo: no se pueden renombrar símbolos"); return; }

    await this.lsp.flushChanges();
    const head = this.view.state.selection.main.head;
    const line = this.view.state.doc.lineAt(head);
    const pos = { line: line.number - 1, character: head - line.from };
    const prepared = await this.lsp.prepareRename(pos);
    const word = this.view.state.wordAt(head);
    const fallback = word ? this.view.state.sliceDoc(word.from, word.to) : "";
    const initial = prepared?.placeholder || fallback;
    if (!initial) { this.setStatus("No se puede renombrar el símbolo en esta posición"); return; }

    const overlay = this.mustGet<HTMLElement>("#symbol-rename-overlay");
    const input = this.mustGet<HTMLInputElement>("#symbol-rename-input");
    const hint = this.mustGet<HTMLElement>("#symbol-rename-hint");
    hint.classList.remove("error");
    hint.textContent = `${active.name} · se actualizarán las referencias del proyecto`;
    input.value = initial;
    overlay.classList.remove("hidden");
    input.focus();
    input.select();

    const close = () => {
      overlay.classList.add("hidden");
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("mousedown", onBackdrop, true);
    };
    const submit = async () => {
      const name = input.value.trim();
      if (!name) { hint.textContent = "Escribe el nuevo nombre"; hint.classList.add("error"); input.focus(); return; }
      if (name === initial) { close(); this.view.focus(); return; }
      const edits = await this.lsp.renameSymbol(name, pos);
      if (edits.length === 0) {
        hint.textContent = "El servidor no devolvió cambios para este símbolo";
        hint.classList.add("error");
        input.focus();
        return;
      }
      const touched = await this.applyRenameEdits(edits);
      close();
      void this.refreshOutline();
      this.renderTabs();
      this.syncDirty();
      this.setStatus(`Símbolo renombrado a '${name}' en ${touched} archivo(s)`);
      this.view.focus();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); close(); this.view.focus(); }
      else if (e.key === "Enter") { e.preventDefault(); void submit(); }
    };
    const onBackdrop = (e: MouseEvent) => { if (e.target === overlay) close(); };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("mousedown", onBackdrop, true);
    this.mustGet<HTMLButtonElement>("#btn-symbol-rename-close").onclick = close;
    this.mustGet<HTMLButtonElement>("#btn-symbol-rename-cancel").onclick = close;
    this.mustGet<HTMLButtonElement>("#btn-symbol-rename-confirm").onclick = () => void submit();
  }

  private setStatus(message: string): void { this.statusMessageEl.textContent = message; }

  private updateStatus(): void {
    const active = this.getActiveFile();
    if (!active || this.isNotebook(active)) { this.cursorPosEl.textContent = ""; this.renderCommandsStatus(); return; }
    const state = this.view.state; const main = state.selection.main; const line = state.doc.lineAt(main.head);
    this.cursorPosEl.textContent = `Ln ${line.number}, Col ${main.head - line.from + 1}`;
    this.renderCommandsStatus();
  }

  private syncDirty(): void {
    const active = this.getActiveFile();
    const dirty = !!active && active.content !== active.savedContent;
    this.dirtyDotEl.classList.toggle("visible", dirty);
    this.dirtyDotEl.title = dirty ? "Cambios sin guardar" : "Sin cambios";
    this.renderTabs();
  }

  // -------------------------
  // Find / Replace
  // -------------------------
  private openFindBar(showReplace: boolean): void {
    if (this.activeNotebook()) { this.setStatus("En los cuadernos, busca con Ctrl+Shift+F en todo el proyecto"); return; }
    this.findBar.classList.remove("hidden");
    if (showReplace) this.replaceRow.classList.remove("hidden");
    const main = this.view.state.selection.main;
    if (main.from !== main.to) {
      const selected = this.view.state.sliceDoc(main.from, main.to);
      if (selected.length <= 120 && !selected.includes("\n")) this.findInput.value = selected;
    }
    this.refreshFindMatches({ preserveActive: false, reveal: false });
    this.findInput.focus(); this.findInput.select();
    this.setStatus(showReplace ? "Buscar y reemplazar" : "Buscar en archivo");
  }
  private closeFindBar(): void { this.findBar.classList.add("hidden"); this.replaceRow.classList.add("hidden"); this.setStatus("Búsqueda cerrada"); this.view.focus(); }
  private toggleReplaceRow(): void { this.replaceRow.classList.toggle("hidden"); const visible = !this.replaceRow.classList.contains("hidden"); if (visible) { this.replaceInput.focus(); this.replaceInput.select(); } else { this.findInput.focus(); } }
  private toggleFindOption(btn: HTMLButtonElement, label: string): void { const active = btn.classList.toggle("active"); btn.setAttribute("aria-pressed", active ? "true" : "false"); this.refreshFindMatches({ preserveActive: false, reveal: false }); this.setStatus(`${label}: ${active ? "activado" : "desactivado"}`); this.findInput.focus(); }
  private escapeRegExp(text: string): string { return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }
  private getFindFlags(): string { return this.optCaseBtn.classList.contains("active") ? "g" : "gi"; }
  private buildFindRegex(): RegExp | null {
    const query = this.findInput.value; if (!query) return null;
    const useRegex = this.optRegexBtn.classList.contains("active"); const wholeWord = this.optWordBtn.classList.contains("active");
    let source = useRegex ? query : this.escapeRegExp(query);
    if (wholeWord) source = `\\b(?:${source})\\b`;
    try { return new RegExp(source, this.getFindFlags()); } catch { return null; }
  }
  private computeFindMatches(regex: RegExp): FindMatch[] {
    const text = this.view.state.doc.toString(); const matches: FindMatch[] = []; regex.lastIndex = 0; let guard = 0;
    while (guard < 50000) { guard++; const m = regex.exec(text); if (!m) break; const start = m.index; const end = m.index + m[0].length; if (end <= start) { regex.lastIndex = m.index + 1; continue; } matches.push({ start, end }); if (regex.lastIndex === m.index) regex.lastIndex = end; }
    return matches;
  }
  private refreshFindMatches(opts: { preserveActive?: boolean; reveal?: boolean }): void {
    const query = this.findInput.value; this.findCountEl.classList.remove("no-match", "error");
    if (!query) { this.findMatches = []; this.activeMatchIndex = -1; this.findCountEl.textContent = "0 resultados"; this.findHintEl.textContent = "Escribe para buscar en el archivo actual"; return; }
    const regex = this.buildFindRegex();
    if (!regex) { this.findMatches = []; this.activeMatchIndex = -1; this.findCountEl.textContent = "Regex inválida"; this.findCountEl.classList.add("error"); this.findHintEl.textContent = "Revisa la expresión regular"; return; }
    const prevActive = this.activeMatchIndex; const caret = this.view.state.selection.main.head; this.findMatches = this.computeFindMatches(regex);
    if (this.findMatches.length === 0) { this.activeMatchIndex = -1; this.findCountEl.textContent = "Sin coincidencias"; this.findCountEl.classList.add("no-match"); this.findHintEl.textContent = "Prueba con otra búsqueda u opciones"; return; }
    if (opts.preserveActive && prevActive >= 0 && prevActive < this.findMatches.length) this.activeMatchIndex = prevActive;
    else { let idx = this.findMatches.findIndex((m) => m.start >= caret); if (idx === -1) idx = 0; const main = this.view.state.selection.main; const exact = this.findMatches.findIndex((m) => m.start === main.from && m.end === main.to); if (exact !== -1) idx = exact; this.activeMatchIndex = idx; }
    this.updateFindCountLabel(); if (opts.reveal) this.selectActiveMatch(false);
  }
  private updateFindCountLabel(): void { const total = this.findMatches.length; if (total === 0) { this.findCountEl.textContent = "Sin coincidencias"; return; } const current = this.activeMatchIndex >= 0 ? this.activeMatchIndex + 1 : 1; this.findCountEl.textContent = `${current} de ${total}`; }
  private selectActiveMatch(focusEditor: boolean): void { const match = this.findMatches[this.activeMatchIndex]; if (!match) return; this.view.dispatch({ selection: { anchor: match.start, head: match.end }, scrollIntoView: true }); if (focusEditor) this.view.focus(); else this.findInput.focus(); this.updateStatus(); this.updateFindCountLabel(); }
  private findNext(direction: 1 | -1): void {
    const query = this.findInput.value; if (!query) { this.openFindBar(false); return; }
    this.refreshFindMatches({ preserveActive: false, reveal: false });
    if (this.findMatches.length === 0) { this.setStatus("Sin coincidencias"); return; }
    const total = this.findMatches.length; if (this.activeMatchIndex === -1) this.activeMatchIndex = 0; else this.activeMatchIndex = (this.activeMatchIndex + direction + total) % total;
    this.selectActiveMatch(false); this.setStatus(`Coincidencia ${this.activeMatchIndex + 1}/${total}`);
  }
  private getReplacementText(matchText: string, regex: RegExp): string { const replacement = this.replaceInput.value; const useRegex = this.optRegexBtn.classList.contains("active"); if (!useRegex) return replacement; return matchText.replace(new RegExp(regex.source, this.getFindFlags()), replacement); }
  private replaceCurrentMatch(): void {
    const query = this.findInput.value; if (!query) { this.setStatus("Escribe un texto para buscar"); this.findInput.focus(); return; }
    this.refreshFindMatches({ preserveActive: false, reveal: false }); if (this.findMatches.length === 0) { this.setStatus("Sin coincidencias para reemplazar"); return; }
    const main = this.view.state.selection.main; let idx = this.findMatches.findIndex((m) => m.start === main.from && m.end === main.to);
    if (idx === -1) { this.findNext(1); const m2 = this.view.state.selection.main; idx = this.findMatches.findIndex((m) => m.start === m2.from && m.end === m2.to); if (idx === -1) return; }
    const match = this.findMatches[idx]; if (!match) return; const regex = this.buildFindRegex(); if (!regex) { this.setStatus("Regex inválida"); return; }
    const original = this.view.state.sliceDoc(match.start, match.end); const replacement = this.getReplacementText(original, regex); const newPos = match.start + replacement.length;
    this.view.dispatch({ changes: { from: match.start, to: match.end, insert: replacement }, selection: { anchor: newPos }, scrollIntoView: true });
    this.setStatus("Reemplazo aplicado"); this.refreshFindMatches({ preserveActive: false, reveal: false });
    if (this.findMatches.length > 0) { const nextIdx = this.findMatches.findIndex((m) => m.start >= newPos); this.activeMatchIndex = nextIdx === -1 ? 0 : nextIdx; this.selectActiveMatch(false); }
    else { this.findCountEl.textContent = "Sin coincidencias"; this.findCountEl.classList.add("no-match"); this.findInput.focus(); }
  }
  private replaceAllMatches(): void {
    const query = this.findInput.value; if (!query) { this.setStatus("Escribe un texto para buscar"); this.findInput.focus(); return; }
    const regex = this.buildFindRegex(); if (!regex) { this.setStatus("Regex inválida"); return; }
    const text = this.view.state.doc.toString(); const useRegex = this.optRegexBtn.classList.contains("active"); const replacementRaw = this.replaceInput.value; regex.lastIndex = 0;
    let count = 0; let result = ""; let lastIndex = 0; let guard = 0;
    for (;;) { if (guard++ > 50000) break; const m = regex.exec(text); if (!m) break; const start = m.index; const end = m.index + m[0].length; const matchedText = m[0]; if (end <= start) { regex.lastIndex = m.index + 1; continue; } result += text.slice(lastIndex, start); let replacement = replacementRaw; if (useRegex) replacement = matchedText.replace(new RegExp(regex.source, this.getFindFlags()), replacementRaw); result += replacement; lastIndex = end; count++; if (regex.lastIndex === m.index) regex.lastIndex = end; }
    if (count === 0) { this.refreshFindMatches({ preserveActive: false, reveal: false }); this.setStatus("Sin coincidencias para reemplazar"); return; }
    result += text.slice(lastIndex); const caret = Math.min(this.view.state.selection.main.head, result.length);
    this.view.dispatch({ changes: { from: 0, to: this.view.state.doc.length, insert: result }, selection: { anchor: caret }, scrollIntoView: true });
    this.setStatus(`Reemplazadas ${count} coincidencia(s)`); this.refreshFindMatches({ preserveActive: false, reveal: false }); this.findInput.focus();
  }
}

window.addEventListener("DOMContentLoaded", () => {
  try {
    new EditorApp();
  } catch (err) {
    console.error("Error inicializando el editor:", err);
    const msg = document.querySelector<HTMLElement>("#status-message");
    if (msg) msg.textContent = "Error al inicializar el editor";
  }
});
