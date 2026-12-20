# Tauri + Vanilla TS

This template should help get you started developing with Tauri in vanilla HTML, CSS and Typescript.

## Recommended IDE Setup

- [VS Code](https://code.visualstudio.com/) + [Tauri](https://marketplace.visualstudio.com/items?itemName=tauri-apps.tauri-vscode) + [rust-analyzer](https://marketplace.visualstudio.com/items?itemName=rust-lang.rust-analyzer)

## Editor features

The editor is built on CodeMirror 6 and includes:

- Auto-indentación al pulsar `Enter` y al escribir (según las reglas de C++), con `indentOnInput`.
- Tabulación configurable desde **Ajustes** o desde el indicador de la barra de estado (`Espacios: 4` / `Tabs: 4`):
  - Tamaño: 2, 4 u 8 columnas.
  - Carácter: espacios o tabulaciones.
- Auto-cierre de `()`, `[]`, `{}`, `''` y `""`, con salto sobre el carácter de cierre y borrado del par con `Backspace`.
- Atajos: `Tab` / `Shift+Tab` indentan o desindentan la selección.

Los ajustes se aplican en caliente mediante `Compartment` y se guardan en `localStorage` (`cpp-ide.editor-settings.v1`).
