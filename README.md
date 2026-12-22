# 小龙

IDE ligero para C, C++, Python, cuadernos de Jupyter, HTML, CSS y JavaScript, hecho con Tauri 2 (Rust) y TypeScript.

## Lenguajes

No se incluye ningún intérprete ni servidor: el IDE usa los que ya estén instalados y cada parte se carga la primera vez que hace falta.

| Archivo | `F5` o **Ejecutar** | Para ver errores y más autocompletado |
| --- | --- | --- |
| C, C++ | compila y ejecuta el proyecto | `clangd` |
| Python | Python de `.venv` o `venv`, o el del sistema | `npm install -g pyright` |
| Cuaderno (`.ipynb`) | todas las celdas; no necesita tener Jupyter | |
| JavaScript | Node.js | `npm install -g typescript` |
| HTML | lo abre en el navegador con un servidor local | `npm install -g vscode-langservers-extracted` |
| CSS | | `npm install -g vscode-langservers-extracted` |

En los cuadernos, `Shift+Enter` ejecuta la celda y pasa a la siguiente y `Ctrl+Enter` solo la ejecuta. Admiten tablas de pandas, gráficos de matplotlib, `input()`, `!orden` y `%pip`. Los resultados HTML se muestran sin scripts, así que los gráficos interactivos no funcionan. En Windows no se puede interrumpir una celda: hay que reiniciar Python.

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

- Terminal integrada (`Ctrl+J`) con la shell del usuario, abierta en la carpeta del proyecto. Copiar y pegar: `Ctrl+Shift+C` / `Ctrl+Shift+V`.
- Abrir archivo por nombre (`Ctrl+P`), buscar y reemplazar texto en todo el proyecto (`Ctrl+Shift+F`) y formatear (`Shift+Alt+F`; en C/C++, según `.clang-format`).
- Ayuda de parámetros al escribir una llamada (`Ctrl+Shift+Espacio`), resaltado para CMake, JSON, YAML, Markdown, Python y otros lenguajes, y autoguardado opcional en **Ajustes**.
- Al iniciar se recuperan la última carpeta y sus pestañas.
- Depurador (`F6` compila y depura; requiere GDB 14 o superior): breakpoints con clic en el margen o `F9`, con condición (clic derecho o `Shift+F9`), `F5` continuar, `F10` siguiente, `F11` entrar, `Shift+F11` salir, `Shift+F5` detener. Muestra variables, expresiones, pila de llamadas, hilos y la consola del programa. Usa el perfil **Debug** para tener símbolos.
- Vista dividida (`Ctrl+\`): dos archivos a la vez, o el mismo en dos sitios.
- Panel Git (`Ctrl+Shift+G`): estado, diff, preparar, descartar, commit, ramas, traer y subir. Usa el `git` instalado y sus credenciales.
- Conexión con GitHub desde el panel Git: con el navegador o con un token, para clonar, traer y subir sin configurar claves. La cuenta se guarda en el llavero del sistema.
- Los archivos abiertos sin cambios pendientes se actualizan solos si cambian en disco.
- Runner de tareas `configure` / `build` / `run` / `test` con comandos configurables en `.cpp-ide.json` o `.cpp-ide.toml` (vacío = generar desde compilador/flags/targets).
- Entrada estándar para los programas lanzados con `run` (`Enter` envía la línea, `Ctrl+D` cierra la entrada) y botón **Detener** para terminar la tarea en curso.
- Panel de salida en tiempo real con estado, contador de problemas y lista clicable de errores/avisos de GCC, Clang, Python y Node.js.
- Perfiles **Debug** / **Release**: cada uno define tipo de build, flags adicionales y rutas opcionales de build/binario; el perfil activo se aplica a tareas, build/run/clean y generación de `CMakeLists.txt`.
- Tarea por defecto configurable (botón `▶` en el panel de salida o `F5`). Los comandos personalizados pueden usar marcadores como `${PROFILE}`, `${BUILD_TYPE}`, `${BUILD_DIR}`, `${BINARY_DIR}`, `${FLAGS}`, `${COMPILER}` y `${STANDARD}`.

