import { openUrl } from "@tauri-apps/plugin-opener";
import { markdownLanguage } from "@codemirror/lang-markdown";
import { LanguageDescription, type LanguageSupport } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { highlightCode } from "@lezer/highlight";
import { icon, type IconName } from "./icons";
import { codeHighlight } from "./themes";

type SyntaxNode = ReturnType<typeof markdownLanguage.parser.parse>["topNode"];

const TAGS: Record<string, string> = {
  Paragraph: "p", Blockquote: "blockquote", BulletList: "ul", OrderedList: "ol", ListItem: "li",
  Emphasis: "em", StrongEmphasis: "strong", Strikethrough: "s", InlineCode: "code",
  SetextHeading1: "h1", SetextHeading2: "h2", Table: "table", TableHeader: "tr", TableRow: "tr", TableCell: "td",
};
/** Contenedores de bloques: los saltos entre sus hijos no son texto. */
const BLOCKS = new Set(["Document", "Blockquote", "BulletList", "OrderedList", "ListItem", "Table", "TableHeader", "TableRow"]);
const HIDDEN = new Set([
  "HeaderMark", "ListMark", "QuoteMark", "EmphasisMark", "CodeMark", "LinkMark", "StrikethroughMark", "SubscriptMark", "SuperscriptMark",
  "CodeInfo", "LinkTitle", "LinkLabel", "LinkReference", "TableDelimiter", "Comment", "CommentBlock", "ProcessingInstruction",
]);

export type MarkdownOptions = {
  /** Contenido de una imagen adjunta a la celda de un cuaderno. */
  attachment?: (name: string) => string | null;
  /** Pone la dirección de una imagen que no es de internet, como `docs/captura.png`. */
  localImage?: (target: string, img: HTMLImageElement) => void;
  /** Abre un enlace que no es de internet, como `docs/uso.md` o `#instalar`. */
  openLink?: (target: string) => void;
  /** Añade a cada bloque de código un botón que lo inserta en el editor. */
  insertCode?: (code: string) => void;
  /** Anota en cada bloque la línea del texto de la que sale. */
  lines?: boolean;
};

function paintCode(target: HTMLElement, code: string, support: LanguageSupport): void {
  const result = document.createDocumentFragment();
  highlightCode(code, support.language.parser.parse(code), codeHighlight, (text, classes) => {
    if (!classes) { result.append(text); return; }
    const span = document.createElement("span");
    span.className = classes;
    span.textContent = text;
    result.append(span);
  }, () => result.append("\n"));
  target.replaceChildren(result);
}

function codeAction(name: IconName, title: string, run: (button: HTMLButtonElement) => void): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "code-action";
  button.title = title;
  button.setAttribute("aria-label", title);
  button.append(icon(name));
  button.addEventListener("click", () => run(button));
  return button;
}

function codeBlock(code: string, info: string, insert?: (code: string) => void): HTMLElement {
  const block = document.createElement("div");
  block.className = "code-block";
  const header = document.createElement("div");
  header.className = "code-header";
  const label = document.createElement("span");
  const name = info.trim().split(/[\s{:,]/)[0] ?? "";
  const description = name ? LanguageDescription.matchLanguageName(languages, name, true) : null;
  label.textContent = description?.name ?? name;
  const pre = document.createElement("pre");
  const body = document.createElement("code");
  body.textContent = code;
  pre.append(body);
  header.append(label);
  if (insert) header.append(codeAction("corner-down-right", "Insertar en el editor", () => insert(code)));
  header.append(codeAction("copy", "Copiar", (button) => {
    void navigator.clipboard.writeText(code).then(() => {
      button.replaceChildren(icon("check"));
      window.setTimeout(() => button.replaceChildren(icon("copy")), 1500);
    });
  }));
  block.append(header, pre);
  if (description?.support) paintCode(body, code, description.support);
  else if (description) void description.load().then((support) => paintCode(body, code, support), () => { /* se queda sin color */ });
  return block;
}

/** Identificador de un título para los enlaces `#titulo`, como los de GitHub. */
export function headingSlug(text: string): string {
  return text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");
}

/** Convierte Markdown en elementos; nada del texto se interpreta como HTML. */
export function renderMarkdown(source: string, options: MarkdownOptions = {}): DocumentFragment {
  const slice = (node: SyntaxNode) => source.slice(node.from, node.to);

  const content = (node: SyntaxNode, into: Node): void => {
    let position = node.from;
    const gap = (to: number) => {
      if (!BLOCKS.has(node.name) && to > position) into.appendChild(document.createTextNode(source.slice(position, to)));
    };
    for (let child = node.firstChild; child; child = child.nextSibling) {
      gap(child.from);
      convert(child, into);
      position = child.to;
    }
    gap(node.to);
  };

  const element = (tag: string, node: SyntaxNode, into: Node): HTMLElement => {
    const el = document.createElement(tag);
    content(node, el);
    into.appendChild(el);
    return el;
  };

  const convert = (node: SyntaxNode, into: Node): void => {
    const { name } = node;
    if (HIDDEN.has(name)) return;
    const heading = /^ATXHeading(\d)$/.exec(name);
    if (heading) {
      const el = element(`h${heading[1]}`, node, into);
      el.dataset.slug = headingSlug(el.textContent ?? "");
      return;
    }
    if (name === "TableCell") { element(node.parent?.name === "TableHeader" ? "th" : "td", node, into); return; }
    if (TAGS[name]) {
      const el = element(TAGS[name], node, into);
      if (name === "OrderedList") (el as HTMLOListElement).start = Number.parseInt(slice(node), 10) || 1;
      return;
    }
    switch (name) {
      case "FencedCode": case "CodeBlock": {
        const info = node.getChild("CodeInfo");
        into.appendChild(codeBlock(node.getChildren("CodeText").map(slice).join(""), info ? slice(info) : "", options.insertCode));
        break;
      }
      case "HorizontalRule": into.appendChild(document.createElement("hr")); break;
      case "HardBreak": into.appendChild(document.createElement("br")); break;
      case "Escape": into.appendChild(document.createTextNode(slice(node).slice(1))); break;
      case "TaskMarker": {
        const box = document.createElement("input");
        box.type = "checkbox";
        box.disabled = true;
        box.checked = /x/i.test(slice(node));
        into.appendChild(box);
        break;
      }
      case "HTMLTag": if (/^<br\b/i.test(slice(node))) into.appendChild(document.createElement("br")); break;
      case "HTMLBlock": case "Entity": {
        const parsed = new DOMParser().parseFromString(slice(node), "text/html").body.textContent ?? "";
        into.appendChild(document.createTextNode(parsed));
        break;
      }
      case "Image": {
        const url = node.getChild("URL");
        const marks = node.getChildren("LinkMark");
        const alt = marks.length > 1 ? source.slice(marks[0]!.to, marks[1]!.from) : "";
        const target = url ? slice(url) : "";
        const attached = target.startsWith("attachment:");
        const src = attached ? options.attachment?.(decodeURI(target.slice("attachment:".length))) ?? null : /^(https:|data:image\/)/i.test(target) ? target : null;
        const local = !src && !attached && target && !/^[a-z][\w+.-]*:/i.test(target) ? options.localImage : undefined;
        if (!src && !local) { into.appendChild(document.createTextNode(alt || target)); break; }
        const img = document.createElement("img");
        img.alt = alt;
        if (src) img.src = src; else local!(target, img);
        into.appendChild(img);
        break;
      }
      case "Link": case "Autolink": case "URL": {
        const url = name === "URL" ? node : node.getChild("URL");
        // Dentro de un enlace con texto, la dirección no se muestra.
        if (name === "URL" && node.parent?.name === "Link") break;
        const target = url ? slice(url) : "";
        const href = /^www\./i.test(target) ? `https://${target}` : target;
        const el = document.createElement("a");
        if (name === "Link") content(node, el); else el.textContent = target;
        if (/^(https?:|mailto:)/i.test(href)) {
          el.href = href;
          el.addEventListener("click", (event) => { event.preventDefault(); void openUrl(href); });
        } else if (options.openLink && target && !/^[a-z][\w+.-]+:/i.test(target)) {
          el.href = "#";
          el.addEventListener("click", (event) => { event.preventDefault(); options.openLink!(target); });
        }
        into.appendChild(el);
        break;
      }
      default: content(node, into);
    }
  };

  const result = document.createDocumentFragment();
  const root = markdownLanguage.parser.parse(source).topNode;
  if (!options.lines) { content(root, result); return result; }
  let line = 1;
  let position = 0;
  for (let child = root.firstChild; child; child = child.nextSibling) {
    for (; position < child.from; position++) if (source.charCodeAt(position) === 10) line++;
    const before = result.childNodes.length;
    convert(child, result);
    const el = result.childNodes[before];
    if (el instanceof HTMLElement) el.dataset.line = String(line);
  }
  return result;
}
