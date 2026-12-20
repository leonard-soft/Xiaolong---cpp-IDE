import { ALLOWED_TAB_SIZES, DEFAULT_SETTINGS, SETTINGS_STORAGE_KEY } from "./constants";
import type { EditorSettings } from "./types";

export function loadSettings(): EditorSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };

    const parsed = JSON.parse(raw) as Partial<EditorSettings>;
    const rawTabSize = parsed.tabSize;
    const tabSize =
      typeof rawTabSize === "number" && ALLOWED_TAB_SIZES.some((size) => size === rawTabSize)
        ? rawTabSize
        : DEFAULT_SETTINGS.tabSize;

    const indentStyle =
      parsed.indentStyle === "tabs" || parsed.indentStyle === "spaces"
        ? parsed.indentStyle
        : DEFAULT_SETTINGS.indentStyle;

    return {
      tabSize,
      indentStyle,
      autoIndent: typeof parsed.autoIndent === "boolean" ? parsed.autoIndent : DEFAULT_SETTINGS.autoIndent,
      autoCloseBrackets:
        typeof parsed.autoCloseBrackets === "boolean"
          ? parsed.autoCloseBrackets
          : DEFAULT_SETTINGS.autoCloseBrackets,
      bracketMatching:
        typeof parsed.bracketMatching === "boolean" ? parsed.bracketMatching : DEFAULT_SETTINGS.bracketMatching,
      quickComments:
        typeof parsed.quickComments === "boolean" ? parsed.quickComments : DEFAULT_SETTINGS.quickComments,
      codeFolding:
        typeof parsed.codeFolding === "boolean" ? parsed.codeFolding : DEFAULT_SETTINGS.codeFolding,
      snippets: typeof parsed.snippets === "boolean" ? parsed.snippets : DEFAULT_SETTINGS.snippets,
      wordHighlight:
        typeof parsed.wordHighlight === "boolean" ? parsed.wordHighlight : DEFAULT_SETTINGS.wordHighlight,
      stickyScroll:
        typeof parsed.stickyScroll === "boolean" ? parsed.stickyScroll : DEFAULT_SETTINGS.stickyScroll,
      minimap: typeof parsed.minimap === "boolean" ? parsed.minimap : DEFAULT_SETTINGS.minimap,
      inlayHints:
        typeof parsed.inlayHints === "boolean" ? parsed.inlayHints : DEFAULT_SETTINGS.inlayHints,
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings: EditorSettings): void {
  try {
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Algunos contextos webview pueden bloquear localStorage; los ajustes siguen activos en la sesión.
  }
}
