import type { LspDocumentSymbol } from "./lsp";
import { basename, pathFromUri } from "./workspace";
import { icon, type IconName } from "./icons";

const KIND_NAMES: Record<number, string> = {
  1: "Archivo", 2: "Módulo", 3: "Namespace", 4: "Paquete",
  5: "Clase", 6: "Método", 7: "Propiedad", 8: "Campo",
  9: "Constructor", 10: "Enum", 11: "Interfaz", 12: "Función",
  13: "Variable", 14: "Constante", 15: "Texto", 16: "Número",
  17: "Booleano", 18: "Arreglo", 19: "Objeto", 20: "Clave",
  21: "Null", 22: "Enumerador", 23: "Struct", 24: "Tipo",
  25: "Evento", 26: "Operador",
};

const KIND_ICONS: Record<number, IconName> = {
  1: "file", 2: "box", 3: "braces", 4: "box", 5: "box", 6: "square-function",
  9: "square-function", 10: "list", 12: "square-function", 13: "variable",
  18: "list", 19: "braces", 23: "box", 24: "type",
};

export function symbolKindName(kind: number): string {
  return KIND_NAMES[kind] ?? "Símbolo";
}

function symbolKindIcon(kind: number): SVGSVGElement {
  return icon(KIND_ICONS[kind] ?? "tag");
}

export type SymbolTarget = { uri: string; line: number; character: number };

/** Dibuja el árbol de símbolos del documento en el panel lateral (outline). */
export function renderOutline(
  host: HTMLElement,
  symbols: LspDocumentSymbol[],
  onPick: (target: SymbolTarget) => void,
): void {
  host.textContent = "";
  if (symbols.length === 0) {
    const empty = document.createElement("div");
    empty.className = "tree-empty";
    empty.textContent = "Sin símbolos en el archivo activo.";
    host.appendChild(empty);
    return;
  }

  const renderLevel = (items: LspDocumentSymbol[], container: HTMLElement, depth: number): void => {
    for (const symbol of items) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "outline-row";
      row.style.paddingLeft = `${8 + depth * 12}px`;
      row.title = `${symbol.name} · ${symbolKindName(symbol.kind)}${symbol.detail ? ` · ${symbol.detail}` : ""}`;

      const iconEl = document.createElement("span");
      iconEl.className = "outline-icon kind-" + symbol.kind;
      iconEl.append(symbolKindIcon(symbol.kind));
      const label = document.createElement("span");
      label.className = "outline-label";
      label.textContent = symbol.name;
      const kind = document.createElement("span");
      kind.className = "outline-kind";
      kind.textContent = symbolKindName(symbol.kind);
      row.append(iconEl, label, kind);

      row.addEventListener("click", () => {
        onPick({ uri: "", line: symbol.selectionRange.start.line, character: symbol.selectionRange.start.character });
      });
      container.appendChild(row);

      if (symbol.children.length > 0) {
        const children = document.createElement("div");
        container.appendChild(children);
        renderLevel(symbol.children, children, depth + 1);
      }
    }
  };

  renderLevel(symbols, host, 0);
}

/** Dibuja los resultados de búsqueda y devuelve las filas y sus destinos. */
export function renderSymbolSearchResults(
  host: HTMLElement,
  items: Array<{ name: string; kind: number; detail?: string; target: SymbolTarget }>,
  onPick: (target: SymbolTarget) => void,
): HTMLElement[] {
  host.textContent = "";
  const rows: HTMLElement[] = [];
  if (items.length === 0) {
    const empty = document.createElement("div");
    empty.className = "tree-empty";
    empty.textContent = "Sin símbolos para esta búsqueda.";
    host.appendChild(empty);
    return rows;
  }

  for (const item of items) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "symbol-result-row";
    const iconEl = document.createElement("span");
    iconEl.className = "symbol-result-icon kind-" + item.kind;
    iconEl.append(symbolKindIcon(item.kind));
    const name = document.createElement("span");
    name.className = "symbol-result-name";
    name.textContent = item.name;
    const detail = document.createElement("span");
    detail.className = "symbol-result-detail";
    const path = pathFromUri(item.target.uri);
    detail.textContent = `${item.detail ? `${item.detail} · ` : ""}${path ? basename(path) : ""}:${item.target.line + 1}`;
    row.append(iconEl, name, detail);
    row.title = `${item.name} · ${symbolKindName(item.kind)}`;
    row.addEventListener("click", () => onPick(item.target));
    host.appendChild(row);
    rows.push(row);
  }
  return rows;
}
