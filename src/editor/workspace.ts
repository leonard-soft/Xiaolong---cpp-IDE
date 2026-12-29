import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";

export type FsEntry = { name: string; path: string; is_dir: boolean };

export async function pickFolder(title = "Abrir carpeta"): Promise<string | null> {
  const selected = await open({ directory: true, multiple: false, title });
  if (typeof selected === "string") return selected;
  return null;
}

export async function listDir(path: string): Promise<FsEntry[]> {
  return await invoke<FsEntry[]>("fs_list_dir", { path });
}

/** Archivos con saltos CRLF: el editor trabaja con LF y al guardar se restauran. */
const crlfFiles = new Set<string>();

export async function readFile(path: string): Promise<string> {
  const contents = await invoke<string>("fs_read_file", { path });
  if (!contents.includes("\r\n")) {
    crlfFiles.delete(path);
    return contents;
  }
  crlfFiles.add(path);
  return contents.replace(/\r\n/g, "\n");
}

/** `contents` con los saltos de línea que tiene el archivo en disco. */
export function diskText(path: string, contents: string): string {
  return crlfFiles.has(path) ? contents.replace(/\r?\n/g, "\r\n") : contents;
}

export async function writeFile(path: string, contents: string): Promise<void> {
  await invoke("fs_write_file", { path, contents: diskText(path, contents) });
}

export async function createFolder(parent: string, name: string): Promise<string> {
  return await invoke<string>("fs_create_dir", { parent, name });
}

export async function createFile(parent: string, name: string, contents = ""): Promise<string> {
  return await invoke<string>("fs_create_file", { parent, name, contents });
}

export async function renamePath(from: string, to: string): Promise<string> {
  const renamed = await invoke<string>("fs_rename", { from, to });
  if (crlfFiles.delete(from)) crlfFiles.add(renamed);
  return renamed;
}

export async function removePath(path: string): Promise<void> {
  await invoke("fs_remove", { path });
}

export function dirname(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx <= 0 ? normalized : normalized.slice(0, idx);
}

export function pathFromUri(uri: string): string {
  if (!uri.startsWith("file://")) return uri;
  try {
    let path = decodeURIComponent(uri.slice("file://".length));
    // file:///C:/... -> C:/... en Windows
    if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1);
    return path;
  } catch {
    return uri.slice("file://".length);
  }
}

export function basename(path: string): string {
  const parts = path.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts[parts.length - 1] || path;
}

export function extname(path: string): string {
  const name = basename(path);
  const idx = name.lastIndexOf(".");
  return idx >= 0 ? name.slice(idx).toLowerCase() : "";
}

export function languageNameForPath(path: string): string {
  const name = basename(path);
  if (name.toLowerCase() === "cmakelists.txt") return "CMake";
  if (name === "Makefile" || name === "makefile" || name === "GNUmakefile") return "Makefile";
  if (name === ".clangd" || name === ".clang-format") return "YAML";
  if (name === "compile_commands.json") return "JSON (compile commands)";
  const ext = extname(path);
  switch (ext) {
    case ".cpp": case ".cc": case ".cxx": case ".hpp": case ".hh": case ".hxx": return "C++";
    case ".c": case ".h": return "C";
    case ".rs": return "Rust";
    case ".ts": case ".mts": case ".cts": case ".tsx": return "TypeScript";
    case ".js": case ".mjs": case ".cjs": case ".jsx": return "JavaScript";
    case ".py": case ".pyi": return "Python";
    case ".ipynb": return "Cuaderno de Jupyter";
    case ".json": return "JSON";
    case ".html": case ".htm": return "HTML";
    case ".css": return "CSS";
    case ".md": return "Markdown";
    case ".toml": return "TOML";
    default: return "Texto";
  }
}

/** Distintivo de los lenguajes del IDE y de la configuración del proyecto; el resto usa el icono genérico. */
export function fileIcon(path: string): { label: string; className: string } | null {
  const name = basename(path);
  const ext = extname(path);
  if (name.toLowerCase() === "cmakelists.txt") return { label: "CM", className: "file-cmake" };
  if (name === "compile_commands.json") return { label: "CC", className: "file-compile" };
  if (name === "Makefile" || name === "makefile" || name === "GNUmakefile") return { label: "MK", className: "file-makefile" };
  if (name === ".clangd") return { label: "CD", className: "file-clangd" };
  if (name === ".clang-format") return { label: "CF", className: "file-clang-format" };
  if (ext === ".hpp" || ext === ".hh" || ext === ".hxx") return { label: "H+", className: "file-hpp" };
  if (ext === ".h") return { label: "H", className: "file-h" };
  if (ext === ".c") return { label: "C", className: "file-c" };
  if (ext === ".cpp" || ext === ".cc" || ext === ".cxx") return { label: "C+", className: "file-cpp" };
  if (ext === ".py" || ext === ".pyi") return { label: "PY", className: "file-py" };
  if (ext === ".ipynb") return { label: "NB", className: "file-notebook" };
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs" || ext === ".jsx") return { label: "JS", className: "file-js" };
  if (ext === ".ts" || ext === ".mts" || ext === ".cts" || ext === ".tsx") return { label: "TS", className: "file-ts" };
  if (ext === ".html" || ext === ".htm") return { label: "<>", className: "file-html" };
  if (ext === ".css" || ext === ".scss" || ext === ".less") return { label: "#", className: "file-css" };
  return null;
}

export function isTextLike(path: string): boolean {
  const name = basename(path);
  if (name === "Makefile" || name === "makefile" || name === "GNUmakefile") return true;
  const ext = extname(path);
  return [".cpp",".cc",".cxx",".hpp",".hh",".hxx",".c",".h",".rs",".ts",".mts",".cts",".tsx",".js",".mjs",".cjs",".jsx",".json",".html",".htm",".css",".scss",".less",".csv",".pyi",".ipynb",".md",".toml",".txt",".yml",".yaml",".xml",".svg",".gitignore",".lock",".cfg",".ini",".py",".java",".go",".cmake",".sh",".ipp",".inl",".tpp"].includes(ext) || name.startsWith(".");
}
