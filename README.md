# 小龙

IDE ligero para C, C++, Python, cuadernos de Jupyter, HTML, CSS, JavaScript y TypeScript, hecho con Tauri 2 (Rust) y TypeScript.

## Lenguajes

No se incluye ningún intérprete ni servidor: el IDE usa los que ya estén instalados y cada parte se carga la primera vez que hace falta. Si falta el servidor de un lenguaje, "Instalar ayuda" en la barra de estado lo descarga en la carpeta de datos del IDE (con pip para `clangd` y con npm para los demás).

| Archivo | `F5` o **Ejecutar** | Servidor de autocompletado y errores |
| --- | --- | --- |
| C, C++ | compila y ejecuta el proyecto | `clangd` |
| Python | Python de `.venv` o `venv`, o el del sistema | Pyright |
| Cuaderno (`.ipynb`) | todas las celdas; no necesita tener Jupyter | Pyright |
| JavaScript | Node.js | TypeScript 7 |
| TypeScript | Node.js 22.18 o posterior, que ignora los tipos sin comprobarlos | TypeScript 7 |
| HTML | lo abre en el navegador con un servidor local | vscode-langservers-extracted |
| CSS | | vscode-langservers-extracted |

En los cuadernos, `Shift+Enter` ejecuta la celda y pasa a la siguiente y `Ctrl+Enter` solo la ejecuta. Admiten tablas de pandas, gráficos de matplotlib, `input()`, `!orden` y `%pip`. También funcionan los gráficos interactivos de plotly, bokeh y altair, que descargan su biblioteca de internet; se ejecutan aislados, sin acceso al IDE ni a los archivos.

`F9` pone un breakpoint y `F6` depura: en C y C++ compila el proyecto y usa GDB 14 o posterior; en Python (3.10 o posterior) y JavaScript (Node.js 20 o posterior; 22.18 para TypeScript) depura el archivo abierto sin instalar nada. En los módulos ES (`.mjs`), un error no capturado termina el programa sin detenerlo en la línea. Los cuadernos y las páginas HTML no se depuran.

## Agentes de IA

`Ctrl+Shift+A` abre un panel con los agentes que ya estén instalados en el equipo. Cada uno usa su propia cuenta y trabaja sobre la carpeta abierta; el IDE no guarda claves.

| Agente | Chat en el IDE | Terminal |
| --- | --- | --- |
| Claude Code | sí, con su formato `stream-json` | sí |
| OpenCode, Kimi Code, Gemini CLI, Cursor, GitHub Copilot, Qwen Code, Goose | sí, con [ACP](https://agentclientprotocol.com) | sí |
| Codex, Amp | solo si también está instalado `codex-acp` o `amp-acp` | sí |
| Aider, Crush | | sí |

El chat envía como contexto el archivo abierto o las líneas seleccionadas, muestra los cambios de cada archivo y pide permiso según el modo elegido. `/` sugiere los comandos del agente y `@` los archivos del proyecto. Las conversaciones se guardan en la carpeta de datos del IDE y se retoman desde una conversación nueva, en "Conversaciones anteriores"; se conservan las 30 últimas de cada carpeta.

**Arreglar con IA**, en la salida, en cada problema y en las acciones rápidas (`Ctrl+.`), envía el error al agente.

Para añadir otro agente basta con una línea en `AGENTS`, en `src-tauri/src/agents.rs`.

## Autocompletado con IA

Sugiere en gris cómo seguir mientras escribes: `Tab` acepta y `Esc` descarta. Usa [Ollama](https://ollama.com) en el propio equipo, así que el código no sale de él. Viene desactivado: instala un modelo ligero (`ollama pull qwen2.5-coder:1.5b`) y elígelo en **Ajustes**.

## Recommended IDE Setup

- [VS Code](https://code.visualstudio.com/) + [Tauri](https://marketplace.visualstudio.com/items?itemName=tauri-apps.tauri-vscode) + [rust-analyzer](https://marketplace.visualstudio.com/items?itemName=rust-lang.rust-analyzer)

## Instaladores

- Cada cambio en `main` y cada pull request se compila y se prueba en Linux, Windows y macOS (`.github/workflows/ci.yml`).
- Para publicar una versión: sube el número en `src-tauri/tauri.conf.json`, crea la etiqueta (`git tag v0.1.0 && git push origin v0.1.0`) y revisa el borrador de release con los instaladores (`.deb`, `.rpm`, `.AppImage`, `.msi`, `.exe` y `.dmg`). También se pueden generar sin publicar desde Actions, "Instaladores", "Run workflow".
- No están firmados: Windows y macOS avisarán al abrirlos por primera vez.

## Editor features

The editor is built on CodeMirror 6 and includes:

- Auto-indentación al pulsar `Enter` y al escribir (según las reglas de cada lenguaje), con `indentOnInput`.
- Tabulación configurable desde **Ajustes** o desde el indicador de la barra de estado (`Espacios: 4` / `Tabs: 4`):
  - Tamaño: 2, 4 u 8 columnas.
  - Carácter: espacios o tabulaciones.
- Auto-cierre de `()`, `[]`, `{}`, `''` y `""`, con salto sobre el carácter de cierre y borrado del par con `Backspace`.
- Atajos: `Tab` / `Shift+Tab` indentan o desindentan la selección.

Los ajustes se aplican en caliente mediante `Compartment` y se guardan en `localStorage` (`cpp-ide.editor-settings.v1`).

## Project features

- Vista previa de Markdown (`Ctrl+Shift+V`) al lado del editor, con imágenes del proyecto, tablas y código coloreado. Sigue abierta al cambiar de archivo o cerrar la pestaña del Markdown.
- 16 temas con vista previa en **Ajustes**; sus colores están en `src/themes.css` y la lista en `src/editor/themes.ts`.
- Terminal integrada (`Ctrl+J`), con varias pestañas, con la shell del usuario y abierta en la carpeta del proyecto. Copiar y pegar: `Ctrl+Shift+C` / `Ctrl+Shift+V`.
- Abrir archivo por nombre (`Ctrl+P`), buscar y reemplazar texto en todo el proyecto (`Ctrl+Shift+F`) y formatear (`Shift+Alt+F`; en C/C++, según `.clang-format`).
- Ayuda de parámetros al escribir una llamada (`Ctrl+Shift+Espacio`), resaltado para CMake, JSON, YAML, Markdown, Python y otros lenguajes, y autoguardado opcional en **Ajustes**.
- Al iniciar se recuperan la última carpeta y sus pestañas.
- Depurador (`F6` compila y depura; requiere GDB 14 o superior): breakpoints con clic en el margen o `F9`, con condición (clic derecho o `Shift+F9`), `F5` continuar, `F10` siguiente, `F11` entrar, `Shift+F11` salir, `Shift+F5` detener. Muestra variables, expresiones, pila de llamadas, hilos y la consola del programa. Usa el perfil **Debug** para tener símbolos.
- Vista dividida (`Ctrl+\`): dos archivos a la vez, o el mismo en dos sitios. Arrastra una pestaña o un archivo del árbol a un lado del editor para dividirlo; `Ctrl+clic` en el árbol, o **Abrir al lado** en el menú de un archivo o pestaña, lo abre en el otro editor.
- Panel Git (`Ctrl+Shift+G`): estado, diff, preparar, descartar, commit, ramas, traer y subir. Usa el `git` instalado y sus credenciales.
- Conexión con GitHub desde el panel Git: con el navegador o con un token, para clonar, traer y subir sin configurar claves. La cuenta se guarda en el llavero del sistema.
- Marcas en el margen de las líneas que cambiaron según Git (clic para ver lo anterior o deshacer), autor de la línea del cursor y botones para resolver conflictos en el propio editor.
- Historial local: cada vez que se guarda o un agente cambia un archivo se conserva la versión anterior, hasta 50 por archivo durante 60 días. Se ven con "Versiones anteriores" en el árbol o en la paleta. No se guardan los `.env` ni las claves.
- Atajos configurables en `F1`.
- Aviso en la barra de estado cuando hay una versión nueva publicada; se puede desactivar en **Ajustes**.
- Los archivos abiertos sin cambios pendientes se actualizan solos si cambian en disco.
- Runner de tareas `configure` / `build` / `run` / `test` con comandos configurables en `.cpp-ide.json` o `.cpp-ide.toml` (vacío = generar desde compilador/flags/targets).
- Entrada estándar para los programas lanzados con `run` (`Enter` envía la línea, `Ctrl+D` cierra la entrada) y botón **Detener** para terminar la tarea en curso.
- Panel de salida en tiempo real con estado, contador de problemas y lista clicable de errores/avisos de GCC, Clang, Python, Node.js y TypeScript.
- Perfiles **Debug** / **Release**: cada uno define tipo de build, flags adicionales y rutas opcionales de build/binario; el perfil activo se aplica a tareas, build/run/clean y generación de `CMakeLists.txt`.
- Tarea por defecto configurable (botón `▶` en el panel de salida o `F5`). Los comandos personalizados pueden usar marcadores como `${PROFILE}`, `${BUILD_TYPE}`, `${BUILD_DIR}`, `${BINARY_DIR}`, `${FLAGS}`, `${COMPILER}` y `${STANDARD}`.

