import type { CppSnippetDef, EditorSettings } from "./types";

export const SETTINGS_STORAGE_KEY = "cpp-ide.editor-settings.v1";
export const ALLOWED_TAB_SIZES = [2, 4, 8] as const;

export const DEFAULT_SETTINGS: EditorSettings = {
  tabSize: 4,
  indentStyle: "spaces",
  autoIndent: true,
  autoCloseBrackets: true,
  bracketMatching: true,
  quickComments: true,
  codeFolding: true,
  snippets: true,
  wordHighlight: true,
  stickyScroll: true,
  minimap: false,
  inlayHints: true,
  autoSave: false,
  gitBlame: true,
  checkUpdates: true,
  aiModel: "",
  uiTheme: "ruby-dark",
  uiAccent: "theme",
  uiDensity: "comfortable",
};

export const CPP_SNIPPETS: CppSnippetDef[] = [
  { label: "main", detail: "int main()", template: "int main() \\{\n\t${1:// código}\n\treturn 0;\n\\}" },
  { label: "class", detail: "Clase C++", template: "class ${1:NombreClase} \\{\npublic:\n\t${1:NombreClase}() = default;\n\t~${1:NombreClase}() = default;\n\n\t${0}\nprivate:\n\t\n\\};" },
  { label: "struct", detail: "Estructura", template: "struct ${1:NombreStruct} \\{\n\t${2:int} ${3:campo};\n\t${0}\n\\};" },
  { label: "for", detail: "Bucle for índice", template: "for (${1:size_t} ${2:i} = 0; ${2:i} < ${3:n}; ++${2:i}) \\{\n\t${0}\n\\}" },
  { label: "rfor", detail: "Range-based for", template: "for (const auto& ${1:item} : ${2:container}) \\{\n\t${0}\n\\}" },
  { label: "guard", detail: "Include guard", template: "#ifndef ${1:HEADER_H}\n#define ${1:HEADER_H}\n\n${0}\n\n#endif // ${1:HEADER_H}" },
  { label: "once", detail: "#pragma once", template: "#pragma once\n\n${0}" },
  { label: "inc", detail: "#include <...>", template: "#include <${1:iostream}>\n${0}" },
  { label: "incl", detail: '#include "..."', template: '#include "${1:archivo.hpp}"\n${0}' },
  { label: "if", detail: "Condicional if", template: "if (${1:condicion}) \\{\n\t${0}\n\\}" },
  { label: "ife", detail: "Condicional if / else", template: "if (${1:condicion}) \\{\n\t${2}\n\\} else \\{\n\t${0}\n\\}" },
  { label: "while", detail: "Bucle while", template: "while (${1:condicion}) \\{\n\t${0}\n\\}" },
  { label: "switch", detail: "Bloque switch", template: "switch (${1:expr}) \\{\n\tcase ${2:valor}:\n\t\t${3}\n\t\tbreak;\n\tdefault:\n\t\t${0}\n\t\tbreak;\n\\}" },
  { label: "fn", detail: "Función C++", template: "${1:void} ${2:nombre}(${3}) \\{\n\t${0}\n\\}" },
  { label: "ns", detail: "namespace", template: "namespace ${1:mi_espacio} \\{\n\n${0}\n\n\\} // namespace ${1:mi_espacio}" },
  { label: "template", detail: "Template typename", template: "template <typename ${1:T}>\n${0}" },
  { label: "try", detail: "try / catch", template: "try \\{\n\t${1}\n\\} catch (const ${2:std::exception}& ${3:e}) \\{\n\t${0}\n\\}" },
  { label: "cout", detail: "std::cout", template: "std::cout << ${1:valor} << std::endl;${0}" },
    { label: "vec", detail: "std::vector<T>", template: "std::vector<${1:int}> ${2:vec} = {${3}};${0}" },
  { label: "enum", detail: "enum class", template: "enum class ${1:NombreEnum} \\{\n\t${2:Valor1},\n\t${3:Valor2}\n\\};${0}" },
];
