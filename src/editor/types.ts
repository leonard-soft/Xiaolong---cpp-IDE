import type { EditorView } from "@codemirror/view";
import type { UiTheme } from "./themes";

export type FindMatch = { start: number; end: number };
export type IndentStyle = "spaces" | "tabs";
export type LineNumbersMode = "on" | "relative" | "off";

/** `theme` deja el acento propio de cada tema. */
export type UiAccent = "theme" | "ruby" | "emerald" | "sapphire" | "amber" | "violet";
export type UiDensity = "comfortable" | "compact";

export type EditorSettings = {
  tabSize: number;
  indentStyle: IndentStyle;
  autoIndent: boolean;
  autoCloseBrackets: boolean;
  bracketMatching: boolean;
  quickComments: boolean;
  codeFolding: boolean;
  snippets: boolean;
  wordHighlight: boolean;
  stickyScroll: boolean;
  minimap: boolean;
  inlayHints: boolean;
  autoSave: boolean;
  gitBlame: boolean;
  checkUpdates: boolean;
  /** Modelo de Ollama que completa al escribir; vacío, desactivado. */
  aiModel: string;
  uiTheme: UiTheme;
  uiAccent: UiAccent;
  uiDensity: UiDensity;
};

export type CppSnippetDef = {
  label: string;
  detail: string;
  template: string;
};

export type SettingsChangeHandler = (status?: string) => void;

export type EditorContext = {
  getView(): EditorView;
  setStatus(message: string): void;
};
