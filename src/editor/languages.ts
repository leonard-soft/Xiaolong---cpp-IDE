import { completeFromList, type Completion, type CompletionContext, type CompletionResult, type CompletionSource } from "@codemirror/autocomplete";
import { cpp } from "@codemirror/lang-cpp";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import type { Extension } from "@codemirror/state";
import { basename, extname } from "./workspace";

const CPP_EXTENSIONS = [".c", ".h", ".cpp", ".cc", ".cxx", ".hpp", ".hh", ".hxx", ".ipp", ".inl", ".tpp"];
/** Archivos cuyo lenguaje no se deduce de la extensión. */
const BY_NAME: Record<string, string> = { ".clangd": "YAML", ".clang-format": "YAML", ".clang-tidy": "YAML", "cargo.lock": "TOML" };

export function isCppPath(path: string): boolean {
  return CPP_EXTENSIONS.includes(extname(path));
}

export type RunKind = "script" | "page" | "notebook";

/** Cómo se ejecuta un archivo por sí solo; `null` si depende del proyecto, como en C/C++. */
export function runKind(path: string): RunKind | null {
  switch (extname(path)) {
    case ".py": case ".js": case ".mjs": case ".cjs": return "script";
    case ".html": case ".htm": return "page";
    case ".ipynb": return "notebook";
    default: return null;
  }
}

/** Si el archivo admite breakpoints: proyectos de C/C++ y archivos sueltos de Python o Node.js. */
export function canDebug(path: string): boolean {
  return isCppPath(path) || runKind(path) === "script";
}

/** Resaltado para el archivo; los lenguajes que no son C/C++ se cargan la primera vez que se usan. */
export async function languageExtension(path: string): Promise<Extension> {
  if (isCppPath(path)) return cpp();
  // Con su lenguaje base no se colorean los bloques de código ni las tablas.
  if ([".md", ".markdown", ".mdown"].includes(extname(path))) return markdown({ base: markdownLanguage, codeLanguages: languages });
  const name = basename(path);
  const known = BY_NAME[name.toLowerCase()];
  const description = known
    ? LanguageDescription.matchLanguageName(languages, known)
    : LanguageDescription.matchFilename(languages, name);
  return description ? await description.load() : [];
}

/** Sugerencias que trae cada lenguaje (etiquetas, propiedades CSS, palabras clave), sin servidor. */
export async function basicCompletion(context: CompletionContext): Promise<CompletionResult | null> {
  const sources = context.state.languageDataAt<CompletionSource | readonly (string | Completion)[]>("autocomplete", context.pos);
  const found = await Promise.all(sources.map((source) => (typeof source === "function" ? source : completeFromList(source))(context)));
  const results = found.filter((result) => result !== null);
  const first = results[0];
  if (!first) return null;
  return { ...first, options: results.filter((result) => result.from === first.from).flatMap((result) => result.options) };
}
