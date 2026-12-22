import { invoke } from "@tauri-apps/api/core";
import { fileIcon } from "./workspace";
import { icon } from "./icons";

export type ProjectConfigEntry = {
  kind: string;
  name: string;
  path: string;
  detail: string;
};

/** Los cinco archivos que el IDE sabe detectar en la raíz del proyecto. */
export const PROJECT_CONFIG_KINDS = [
  { kind: "cmake", name: "CMakeLists.txt" },
  { kind: "compile-commands", name: "compile_commands.json" },
  { kind: "makefile", name: "Makefile" },
  { kind: "clangd", name: ".clangd" },
  { kind: "clang-format", name: ".clang-format" },
] as const;

export async function detectProjectConfig(root: string): Promise<ProjectConfigEntry[]> {
  try {
    return (await invoke<ProjectConfigEntry[]>("project_detect_config", { root })) ?? [];
  } catch {
    return [];
  }
}

export type ProjectConfigActions = {
  onCreateCmake?: () => void;
  onReconfigure?: () => void;
  onCreateProject?: () => void;
  cmakeStale?: boolean;
};

/** Dibuja el panel de configuración; `onOpen` abre el archivo en el editor. */
export function renderProjectConfig(
  container: HTMLElement,
  entries: ProjectConfigEntry[],
  onOpen: (path: string) => void,
  actions: ProjectConfigActions = {},
): void {
  container.textContent = "";

  if (actions.onCreateProject && !entries.some((entry) => entry.kind === "cmake")) {
    const callout = document.createElement("div");
    callout.className = "config-callout";
    const text = document.createElement("span");
    text.textContent = "Sin proyecto C++ configurado";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn btn-small btn-primary";
    button.textContent = "Crear proyecto…";
    button.addEventListener("click", actions.onCreateProject);
    callout.append(text, button);
    container.appendChild(callout);
  }

  if (actions.cmakeStale && actions.onReconfigure) {
    const callout = document.createElement("div");
    callout.className = "config-callout is-warning";
    const text = document.createElement("span");
    text.textContent = "CMakeLists.txt desactualizado";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn btn-small";
    button.textContent = "Reconfigurar";
    button.title = "Regenerar CMakeLists.txt desde la configuración guardada";
    button.addEventListener("click", actions.onReconfigure);
    callout.append(text, button);
    container.appendChild(callout);
  }

  if (!entries.some((entry) => entry.kind === "cmake") && actions.onCreateCmake && !actions.onCreateProject) {
    const callout = document.createElement("div");
    callout.className = "config-callout";
    const text = document.createElement("span");
    text.textContent = "No hay CMakeLists.txt";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn btn-small btn-primary";
    button.textContent = "Crear…";
    button.title = "Configurar y generar CMakeLists.txt";
    button.addEventListener("click", () => actions.onCreateCmake?.());
    callout.append(text, button);
    container.appendChild(callout);
  }

  if (entries.length === 0) {
    const empty = document.createElement("div");
    empty.className = "tree-empty";
    empty.textContent = "Sin compile_commands.json, Makefile, .clangd ni .clang-format.";
    container.appendChild(empty);
    return;
  }

  for (const entry of entries) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "tree-item config-item";
    row.title = `${entry.path}\n${entry.detail}`;
    const badge = fileIcon(entry.path);
    const iconEl = document.createElement("span");
    iconEl.className = `tree-icon${badge ? ` file-badge ${badge.className}` : ""}`;
    iconEl.append(badge?.label ?? icon("file"));
    const name = document.createElement("span");
    name.className = "tree-label";
    name.textContent = entry.name;
    row.append(iconEl, name);
    row.addEventListener("click", () => onOpen(entry.path));
    container.appendChild(row);
  }

  const missing = PROJECT_CONFIG_KINDS.filter(
    (expected) => !entries.some((entry) => entry.kind === expected.kind),
  );
  if (missing.length > 0) {
    const note = document.createElement("div");
    note.className = "config-missing";
    note.textContent = `No detectados: ${missing.map((item) => item.name).join(", ")}`;
    container.appendChild(note);
  }
}
