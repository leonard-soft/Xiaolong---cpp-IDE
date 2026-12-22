import { cpp } from "@codemirror/lang-cpp";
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

/** Resaltado para el archivo; los lenguajes que no son C/C++ se cargan la primera vez que se usan. */
export async function languageExtension(path: string): Promise<Extension> {
  if (isCppPath(path)) return cpp();
  const name = basename(path);
  const known = BY_NAME[name.toLowerCase()];
  const description = known
    ? LanguageDescription.matchLanguageName(languages, known)
    : LanguageDescription.matchFilename(languages, name);
  return description ? await description.load() : [];
}
