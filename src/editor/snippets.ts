import { syntaxTree } from "@codemirror/language";
import {
  snippet,
  snippetCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import type { EditorView } from "@codemirror/view";
import { CPP_SNIPPETS } from "./constants";
import type { CppSnippetDef } from "./types";

export function formatSnippetPreview(template: string): string {
  return template
    .replace(/\\([{}])/g, "$1")
    .replace(/\$\{\d+:([^}]*)\}/g, "$1")
    .replace(/\$\{\d+\}/g, "|")
    .replace(/\t/g, "  ");
}

export const CPP_COMPLETIONS: Completion[] = CPP_SNIPPETS.map((def) =>
  snippetCompletion(def.template, {
    label: def.label,
    detail: def.detail,
    type: "keyword",
    boost: 10,
    info: () => {
      const pre = document.createElement("pre");
      pre.className = "cm-snippetPreview";
      pre.textContent = formatSnippetPreview(def.template);
      return pre;
    },
  }),
);

export function cppSnippetSource(context: CompletionContext): CompletionResult | null {
  const word = context.matchBefore(/#?[\w]*/);
  if (!word || (word.from === word.to && !context.explicit)) return null;

  if (!context.explicit) {
    const nodeName = syntaxTree(context.state).resolveInner(context.pos, -1).name;
    if (/Comment|String|CharLiteral/.test(nodeName)) return null;
  }

  return {
    from: word.from,
    options: CPP_COMPLETIONS,
    validFor: /^#?[\w]*$/,
  };
}

export function insertSnippet(view: EditorView, def: CppSnippetDef): void {
  const { from, to } = view.state.selection.main;
  snippet(def.template)(view, null, from, to);
  view.focus();
}
