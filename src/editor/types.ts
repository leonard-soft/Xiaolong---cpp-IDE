import type { EditorView } from "@codemirror/view";

export type FindMatch = { start: number; end: number };
export type IndentStyle = "spaces" | "tabs";
export type LineNumbersMode = "on" | "relative" | "off";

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
