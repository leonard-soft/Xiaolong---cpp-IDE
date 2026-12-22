import { openUrl } from "@tauri-apps/plugin-opener";
import { markdownLanguage } from "@codemirror/lang-markdown";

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

/** Convierte Markdown en elementos; nada del texto se interpreta como HTML. */
export function renderMarkdown(source: string, attachment: (name: string) => string | null = () => null): DocumentFragment {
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
    if (heading) { element(`h${heading[1]}`, node, into); return; }
    if (name === "TableCell") { element(node.parent?.name === "TableHeader" ? "th" : "td", node, into); return; }
    if (TAGS[name]) {
      const el = element(TAGS[name], node, into);
      if (name === "OrderedList") (el as HTMLOListElement).start = Number.parseInt(slice(node), 10) || 1;
      return;
    }
    switch (name) {
      case "FencedCode": case "CodeBlock": {
        const pre = document.createElement("pre");
        pre.textContent = node.getChildren("CodeText").map(slice).join("");
        into.appendChild(pre);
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
        const src = target.startsWith("attachment:") ? attachment(decodeURI(target.slice("attachment:".length))) : /^(https:|data:image\/)/i.test(target) ? target : null;
        if (!src) { into.appendChild(document.createTextNode(alt || target)); break; }
        const img = document.createElement("img");
        img.src = src;
        img.alt = alt;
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
        }
        into.appendChild(el);
        break;
      }
      default: content(node, into);
    }
  };

  const result = document.createDocumentFragment();
  content(markdownLanguage.parser.parse(source).topNode, result);
  return result;
}
