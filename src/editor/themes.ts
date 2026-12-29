import { HighlightStyle } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";

/** Temas de la interfaz; sus colores están en `themes.css`. El final del identificador dice si son claros u oscuros. */
export const UI_THEMES = [
  { id: "ruby-dark", label: "Ruby Dark" },
  { id: "onyx-dark", label: "Onyx Dark" },
  { id: "jade-dark", label: "Jade Dark" },
  { id: "kanagawa-dark", label: "Kanagawa" },
  { id: "tokyo-dark", label: "Tokyo Night" },
  { id: "mocha-dark", label: "Catppuccin Mocha" },
  { id: "gruvbox-dark", label: "Gruvbox" },
  { id: "nord-dark", label: "Nord" },
  { id: "rosepine-dark", label: "Rosé Pine" },
  { id: "dracula-dark", label: "Dracula" },
  { id: "everforest-dark", label: "Everforest" },
  { id: "jetbrains-light", label: "JetBrains Light" },
  { id: "diamond-light", label: "Diamond Light" },
  { id: "latte-light", label: "Catppuccin Latte" },
  { id: "solarized-light", label: "Solarized Light" },
  { id: "rosepine-light", label: "Rosé Pine Dawn" },
] as const;

export type UiTheme = (typeof UI_THEMES)[number]["id"];

export function isDarkTheme(theme: UiTheme): boolean {
  return theme.endsWith("-dark");
}

/** Colores del código: los pone el tema activo con variables CSS. */
export const codeHighlight = HighlightStyle.define([
  { tag: [t.keyword, t.modifier, t.controlKeyword, t.operatorKeyword, t.self], color: "var(--syn-keyword)" },
  { tag: [t.string, t.special(t.string), t.regexp, t.attributeValue, t.inserted], color: "var(--syn-string)" },
  { tag: [t.number, t.bool, t.null, t.atom, t.unit, t.color, t.constant(t.name)], color: "var(--syn-number)" },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName, t.labelName], color: "var(--syn-function)" },
  { tag: [t.typeName, t.className, t.namespace, t.standard(t.name), t.annotation], color: "var(--syn-type)" },
  { tag: [t.propertyName, t.attributeName, t.tagName, t.deleted], color: "var(--syn-property)" },
  { tag: [t.operator, t.escape, t.url, t.link], color: "var(--syn-operator)" },
  { tag: [t.comment, t.meta, t.processingInstruction, t.documentMeta], color: "var(--syn-comment)" },
  { tag: t.heading, color: "var(--syn-property)", fontWeight: "600" },
  { tag: t.strong, fontWeight: "600" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: t.link, textDecoration: "underline" },
  { tag: t.invalid, color: "var(--danger)" },
]);
