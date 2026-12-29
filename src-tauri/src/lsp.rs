use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::Duration;
use crate::tools::{find_in, find_program, find_python, hide_console};
use std::path::PathBuf;
use tauri::{AppHandle, Emitter, Manager, State};

#[derive(Clone, Serialize, Deserialize, Debug)]
pub struct LspPosition {
    pub line: u32,
    pub character: u32,
}

#[derive(Clone, Serialize, Deserialize, Debug)]
pub struct LspRange {
    pub start: LspPosition,
    pub end: LspPosition,
}

#[derive(Clone, Serialize, Deserialize, Debug)]
pub struct LspDiagnostic {
    pub range: LspRange,
    pub severity: Option<u32>,
    pub message: String,
    pub source: Option<String>,
}

#[derive(Clone, Serialize, Debug)]
pub struct DiagnosticPayload {
    pub uri: String,
    pub diagnostics: Vec<LspDiagnostic>,
}

#[derive(Clone, Serialize, Debug)]
pub struct CompletionItemOut {
    pub label: String,
    pub kind: Option<u32>,
    pub detail: Option<String>,
    pub insert_text: Option<String>,
    pub insert_text_format: Option<u32>,
}

#[derive(Clone, Serialize, Debug)]
pub struct HoverOut {
    pub contents: String,
    pub range: Option<LspRange>,
}

#[derive(Clone, Serialize, Debug)]
pub struct LocationOut {
    pub uri: String,
    pub range: LspRange,
}

#[derive(Clone, Serialize, Debug)]
pub struct DocumentSymbolOut {
    pub name: String,
    pub kind: u32,
    pub detail: Option<String>,
    pub range: LspRange,
    pub selection_range: LspRange,
    pub children: Vec<DocumentSymbolOut>,
}

#[derive(Clone, Serialize, Debug)]
pub struct WorkspaceSymbolOut {
    pub name: String,
    pub kind: u32,
    pub container_name: Option<String>,
    pub uri: String,
    pub range: LspRange,
}

#[derive(Clone, Serialize, Debug)]
pub struct PrepareRenameOut {
    pub range: LspRange,
    pub placeholder: String,
}

#[derive(Clone, Serialize, Debug)]
pub struct RenameEditOut {
    pub uri: String,
    pub range: LspRange,
    pub new_text: String,
}

#[derive(Clone, Serialize, Debug)]
pub struct CodeActionOut {
    pub title: String,
    pub kind: Option<String>,
    pub is_preferred: bool,
    pub edits: Vec<RenameEditOut>,
    pub command: Option<String>,
    pub arguments: Option<Value>,
}

#[derive(Clone, Serialize, Debug)]
pub struct InlayHintOut {
    pub line: u32,
    pub character: u32,
    pub label: String,
    pub kind: Option<u32>,
    pub padding_left: bool,
    pub padding_right: bool,
}

#[derive(Clone, Serialize, Debug, PartialEq)]
pub struct SignatureOut {
    pub label: String,
    /// Tramo UTF-16 de `label` que ocupa el parámetro actual.
    pub active: Option<(u32, u32)>,
}

#[derive(Clone, Serialize, Debug, PartialEq)]
pub struct SignatureHelpOut {
    pub signatures: Vec<SignatureOut>,
    pub active: usize,
}

struct Pending {
    tx: mpsc::Sender<Result<Value, String>>,
}

struct Inner {
    stdin: Mutex<ChildStdin>,
    child: Mutex<Child>,
    next_id: AtomicI64,
    pending: Mutex<HashMap<i64, Pending>>,
    initialized: Mutex<bool>,
    /// Algunos servidores (TypeScript 7) solo dan los errores si se les piden.
    pull_diagnostics: AtomicBool,
    name: &'static str,
    root_uri: Option<String>,
    open_docs: Mutex<HashMap<String, i32>>, // uri -> version
}

/// Servidores en marcha, uno por lenguaje.
#[derive(Default)]
pub struct LspState(Mutex<HashMap<&'static str, Arc<Inner>>>);

/// Programas que sirven para cada lenguaje, del más completo al más básico.
fn candidates(language: &str) -> &'static [(&'static str, &'static [&'static str])] {
    match language {
        "cpp" => &[("clangd", &["--background-index", "--header-insertion=iwyu", "--completion-style=detailed", "--clang-tidy", "--pch-storage=memory"])],
        "python" => &[
            ("basedpyright-langserver", &["--stdio"]),
            ("pyright-langserver", &["--stdio"]),
            ("ty", &["server"]),
            ("pylsp", &[]),
            ("ruff", &["server"]),
        ],
        "javascript" => &[("typescript-language-server", &["--stdio"]), ("tsc", &["--lsp", "--stdio"]), ("biome", &["lsp-proxy"])],
        "html" => &[("vscode-html-language-server", &["--stdio"])],
        "css" => &[("vscode-css-language-server", &["--stdio"]), ("biome", &["lsp-proxy"])],
        _ => &[],
    }
}

/// Carpeta propia del IDE para los servidores que instala; no toca los del sistema.
fn servers_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map(|dir| dir.join("servers")).map_err(|e| e.to_string())
}

/// Descarga el servidor del lenguaje de `uri`: clangd con pip y los demás con npm.
#[tauri::command(async)]
pub fn lsp_install(app: AppHandle, uri: String) -> Result<(), String> {
    let language = language_of(&uri).ok_or("Este lenguaje no tiene un servidor que instalar")?;
    let dir = servers_dir(&app)?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let mut cmd = if language == "cpp" {
        let python = find_python(None, &dir).map_err(|_| "Hace falta Python para descargar clangd. Instala Python o clangd e inténtalo de nuevo")?;
        let mut cmd = Command::new(python);
        cmd.args(["-m", "pip", "install", "--quiet", "--disable-pip-version-check", "--no-input", "--only-binary=:all:", "--upgrade", "--target"])
            .arg(dir.join("clangd"))
            .arg("clangd");
        cmd
    } else {
        let package = match language {
            "python" => "pyright",
            "javascript" => "typescript",
            _ => "vscode-langservers-extracted",
        };
        let npm = find_program(&["npm"]).ok_or("Hace falta Node.js, que incluye npm. Instálalo e inténtalo de nuevo")?;
        let mut cmd = Command::new(npm);
        cmd.args(["install", "--no-audit", "--no-fund", "--ignore-scripts", "--loglevel=error", "--prefix"]).arg(&dir).arg(package);
        cmd
    };
    cmd.current_dir(&dir).stdin(Stdio::null());
    let output = hide_console(&mut cmd).output().map_err(|e| format!("No se pudo iniciar la descarga: {e}"))?;
    if output.status.success() { return Ok(()); }
    let details = String::from_utf8_lossy(&output.stderr);
    Err(format!("La descarga falló: {}", details.lines().find(|line| !line.trim().is_empty()).unwrap_or("error desconocido")))
}

/// Servidor que atiende un documento según su extensión.
fn language_of(uri: &str) -> Option<&'static str> {
    let extension = uri.rsplit_once('.')?.1.to_ascii_lowercase();
    Some(match extension.as_str() {
        "c" | "h" | "cpp" | "cc" | "cxx" | "hpp" | "hh" | "hxx" => "cpp",
        "py" | "pyi" => "python",
        "js" | "mjs" | "cjs" | "jsx" | "ts" | "mts" | "cts" | "tsx" => "javascript",
        "html" | "htm" => "html",
        "css" | "scss" | "less" => "css",
        _ => return None,
    })
}

pub(crate) fn write_message(stdin: &mut impl Write, value: &Value) -> Result<(), String> {
    let body = serde_json::to_vec(value).map_err(|e| e.to_string())?;
    let header = format!("Content-Length: {}\r\n\r\n", body.len());
    stdin
        .write_all(header.as_bytes())
        .and_then(|_| stdin.write_all(&body))
        .and_then(|_| stdin.flush())
        .map_err(|e| format!("error al enviar el mensaje: {e}"))
}

pub(crate) fn read_message(reader: &mut impl BufRead) -> Result<Option<Value>, String> {
    let mut content_length: Option<usize> = None;
    loop {
        let mut line = String::new();
        let bytes = reader.read_line(&mut line).map_err(|e| e.to_string())?;
        if bytes == 0 {
            return Ok(None);
        }
        let line_trim = line.trim_end_matches(['\r', '\n']);
        if line_trim.is_empty() {
            break;
        }
        if let Some((name, value)) = line_trim.split_once(':') {
            if name.eq_ignore_ascii_case("Content-Length") {
                content_length = value.trim().parse::<usize>().ok();
            }
        }
        // ignore other headers (Content-Type, etc.)
    }
    let len = content_length.ok_or_else(|| "mensaje LSP sin Content-Length".to_string())?;
    let mut buf = vec![0u8; len];
    reader.read_exact(&mut buf).map_err(|e| e.to_string())?;
    let val: Value = serde_json::from_slice(&buf).map_err(|e| format!("JSON LSP inválido: {e}"))?;
    Ok(Some(val))
}

fn send_raw(inner: &Arc<Inner>, value: &Value) -> Result<(), String> {
    let mut stdin = inner.stdin.lock().map_err(|_| "stdin lock poisoned".to_string())?;
    write_message(&mut *stdin, value)
}

fn send_request(inner: &Arc<Inner>, method: &str, params: Value) -> Result<mpsc::Receiver<Result<Value, String>>, String> {
    let id = inner.next_id.fetch_add(1, Ordering::SeqCst);
    let (tx, rx) = mpsc::channel();
    inner.pending.lock().map_err(|_| "pending lock poisoned".to_string())?.insert(id, Pending { tx });
    let msg = json!({"jsonrpc":"2.0","id": id, "method": method, "params": params});
    if let Err(e) = send_raw(inner, &msg) {
        inner.pending.lock().unwrap().remove(&id);
        return Err(e);
    }
    Ok(rx)
}

fn send_notification(inner: &Arc<Inner>, method: &str, params: Value) -> Result<(), String> {
    let msg = json!({"jsonrpc":"2.0","method": method, "params": params});
    send_raw(inner, &msg)
}

fn wait_response(rx: mpsc::Receiver<Result<Value, String>>, timeout_ms: u64) -> Result<Value, String> {
    match rx.recv_timeout(Duration::from_millis(timeout_ms)) {
        Ok(r) => r,
        Err(mpsc::RecvTimeoutError::Timeout) => Err("timeout esperando respuesta del servidor de lenguaje".to_string()),
        Err(mpsc::RecvTimeoutError::Disconnected) => Err("canal LSP desconectado".to_string()),
    }
}

fn handle_incoming(app: &AppHandle, inner: &Arc<Inner>, msg: Value) {
    // Response
    if let Some(id_val) = msg.get("id") {
        if msg.get("method").is_none() {
            if let Some(id) = id_val.as_i64() {
                if let Some(pending) = inner.pending.lock().unwrap().remove(&id) {
                    if let Some(err) = msg.get("error") {
                        let message = err.get("message").and_then(|m| m.as_str()).unwrap_or("error LSP").to_string();
                        let _ = pending.tx.send(Err(message));
                    } else {
                        let _ = pending.tx.send(Ok(msg.get("result").cloned().unwrap_or(Value::Null)));
                    }
                }
            }
            return;
        }
    }

    // Server -> client request/notification
    if let Some(method) = msg.get("method").and_then(|m| m.as_str()) {
        let params = msg.get("params").cloned().unwrap_or(Value::Null);
        match method {
            "textDocument/publishDiagnostics" => {
                let uri = params.get("uri").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let diagnostics: Vec<LspDiagnostic> = params
                    .get("diagnostics")
                    .and_then(|v| serde_json::from_value(v.clone()).ok())
                    .unwrap_or_default();
                let _ = app.emit("lsp://diagnostics", DiagnosticPayload { uri, diagnostics });
            }
            "window/logMessage" | "window/showMessage" | "$/progress" | "telemetry/event" => {
                let message = params.get("message").and_then(|m| m.as_str()).unwrap_or("").to_string();
                let _ = app.emit("lsp://log", json!({"method": method, "message": message, "params": params}));
            }
            _ => {
                // Reply to server-side requests that expect a response
                if let Some(id_val) = msg.get("id") {
                    // Pide un valor por cada elemento: `null` deja el predeterminado.
                    let result = match params.get("items").and_then(|v| v.as_array()) {
                        Some(items) if method == "workspace/configuration" => json!(vec![Value::Null; items.len()]),
                        _ => Value::Null,
                    };
                    let response = json!({"jsonrpc":"2.0","id": id_val, "result": result});
                    let _ = send_raw(inner, &response);
                }
            }
        }
    }
}

fn spawn_reader(app: AppHandle, language: &'static str, inner: Arc<Inner>, stdout: ChildStdout) {
    thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let message = loop {
            match read_message(&mut reader) {
                Ok(Some(msg)) => handle_incoming(&app, &inner, msg),
                Ok(None) => break "terminó".to_string(),
                Err(err) => break err,
            }
        };
        let state = app.state::<LspState>();
        let mut servers = state.0.lock().unwrap();
        // Si ya hay otro en su lugar es que este se cerró a propósito.
        if servers.get(language).is_some_and(|current| Arc::ptr_eq(current, &inner)) {
            servers.remove(language);
            if *inner.initialized.lock().unwrap() {
                let _ = app.emit("lsp://status", json!({ "language": language, "message": message }));
            }
        }
        drop(servers);
        // fail pending
        let mut pending = inner.pending.lock().unwrap();
        for (_, p) in pending.drain() {
            let _ = p.tx.send(Err("el servidor de lenguaje se detuvo".to_string()));
        }
    });
}

fn uri_from_path(path: &str) -> String {
    if path.starts_with("file://") {
        return path.to_string();
    }
    format!("file://{}", percent_encode(path))
}

pub(crate) fn percent_encode(path: &str) -> String {
    let mut out = String::new();
    for ch in path.chars() {
        match ch {
            'A'..='Z' | 'a'..='z' | '0'..='9' | '-' | '_' | '.' | '~' | '/' | ':' => out.push(ch),
            ' ' => out.push_str("%20"),
            _ => {
                let mut buf = [0u8; 4];
                for b in ch.encode_utf8(&mut buf).as_bytes() {
                    out.push('%');
                    out.push_str(&format!("{:02X}", b));
                }
            }
        }
    }
    out
}

/// Convierte un `file://` URI de vuelta a una ruta de sistema (para buscar
/// `compile_commands.json` o `.clangd` en la carpeta raíz).
fn path_from_uri(uri: &str) -> String {
    let raw = uri.strip_prefix("file://").unwrap_or(uri);
    // file:///C:/... -> C:/... en Windows
    let drive = raw.starts_with('/') && raw.as_bytes().get(2) == Some(&b':');
    percent_decode(if drive { &raw[1..] } else { raw })
}

pub(crate) fn percent_decode(text: &str) -> String {
    let raw = text.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(raw.len());
    let mut i = 0;
    while i < raw.len() {
        if raw[i] == b'%' && i + 2 < raw.len() {
            let high = (raw[i + 1] as char).to_digit(16);
            let low = (raw[i + 2] as char).to_digit(16);
            if let (Some(high), Some(low)) = (high, low) {
                out.push((high * 16 + low) as u8);
                i += 3;
                continue;
            }
        }
        out.push(raw[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn ensure_inner(state: &State<LspState>, uri: &str) -> Result<Arc<Inner>, String> {
    let servers = state.0.lock().map_err(|_| "state lock poisoned".to_string())?;
    language_of(uri)
        .and_then(|language| servers.get(language).cloned())
        .ok_or_else(|| "No hay servidor de lenguaje para este archivo".to_string())
}

/// Arranca el servidor de lenguaje de `uri` si hace falta y devuelve su nombre, o `None` si no hay ninguno instalado.
#[tauri::command(async)]
pub fn lsp_start(app: AppHandle, state: State<'_, LspState>, uri: String, root_uri: Option<String>) -> Result<Option<String>, String> {
    let Some(language) = language_of(&uri) else { return Ok(None) };
    let root = root_uri.map(|r| uri_from_path(&r));

    let previous = {
        let mut servers = state.0.lock().unwrap();
        match servers.get(language) {
            Some(running) if running.root_uri == root => return Ok(Some(running.name.to_string())),
            _ => servers.remove(language),
        }
    };
    if let Some(previous) = previous { shutdown(&previous); }

    let servers = servers_dir(&app)?;
    let installed = [servers.join("node_modules").join(".bin"), servers.join("clangd/clangd/data/bin")];
    let mut failure = None;
    for (name, args) in candidates(language) {
        // Una versión del sistema demasiado antigua no debe tapar la que instaló el IDE.
        for program in [find_program(&[*name]), find_in(&[*name], installed.clone())].into_iter().flatten() {
            match launch(&app, &state, language, name, args, &program, root.clone()) {
                Ok(()) => return Ok(Some(name.to_string())),
                Err(err) => failure = failure.or(Some(format!("{name}: {err}"))),
            }
        }
    }
    failure.map_or(Ok(None), Err)
}

fn launch(
    app: &AppHandle,
    state: &LspState,
    language: &'static str,
    name: &'static str,
    args: &[&str],
    program: &std::path::Path,
    root: Option<String>,
) -> Result<(), String> {
    let mut cmd = Command::new(program);
    cmd.args(args);
    if let Some(root) = root.as_deref().map(path_from_uri) {
        let root = std::path::Path::new(&root);
        if root.is_dir() { cmd.current_dir(root); }
        // Con compile_commands.json clangd usa los flags reales del proyecto.
        if language == "cpp" {
            if let Some(dir) = crate::project::find_compile_commands_dir(root) {
                cmd.arg(format!("--compile-commands-dir={}", dir.to_string_lossy()));
            }
        }
    }

    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    let mut child = hide_console(&mut cmd).spawn().map_err(|e| format!("no se pudo iniciar: {e}"))?;
    let stdin = child.stdin.take().ok_or("servidor de lenguaje sin entrada")?;
    let stdout = child.stdout.take().ok_or("servidor de lenguaje sin salida")?;

    let inner = Arc::new(Inner {
        name,
        stdin: Mutex::new(stdin),
        child: Mutex::new(child),
        next_id: AtomicI64::new(1),
        pending: Mutex::new(HashMap::new()),
        initialized: Mutex::new(false),
        pull_diagnostics: AtomicBool::new(false),
        root_uri: root.clone(),
        open_docs: Mutex::new(HashMap::new()),
    });

    state.0.lock().unwrap().insert(language, inner.clone());
    spawn_reader(app.clone(), language, inner.clone(), stdout);

    // initialize
    let params = json!({
        "processId": std::process::id(),
        "rootUri": root,
        "workspaceFolders": root.as_ref().map(|uri| json!([{ "uri": uri, "name": "proyecto" }])),
        "capabilities": {
            "textDocument": {
                "synchronization": { "didSave": true, "dynamicRegistration": false },
                "completion": { "completionItem": { "snippetSupport": false, "documentationFormat": ["plaintext"] } },
                "hover": { "contentFormat": ["plaintext", "markdown"] },
                "signatureHelp": {
                    "signatureInformation": {
                        "documentationFormat": ["plaintext"],
                        "parameterInformation": { "labelOffsetSupport": true }
                    }
                },
                "definition": { "dynamicRegistration": false },
                "declaration": { "dynamicRegistration": false },
                "implementation": { "dynamicRegistration": false },
                "references": { "dynamicRegistration": false },
                "documentSymbol": { "hierarchicalDocumentSymbolSupport": true, "labelSupport": true },
                "rename": { "dynamicRegistration": false, "prepareSupport": true },
                "codeAction": {
                    "codeActionLiteralSupport": {
                        "codeActionKind": {
                            "valueSet": ["quickfix", "refactor", "source", "source.organizeImports"]
                        }
                    }
                },
                "inlayHint": { "dynamicRegistration": false },
                "publishDiagnostics": { "relatedInformation": false }
            },
            "workspace": {
                "workspaceFolders": true,
                "symbol": { "dynamicRegistration": false }
            }
        },
        "clientInfo": { "name": "cpp-ide-tauri", "version": "0.1.0" }
    });

    let rx = send_request(&inner, "initialize", params)?;
    match wait_response(rx, 20000) {
        Ok(reply) => {
            let pull = reply.pointer("/capabilities/diagnosticProvider").is_some_and(|provider| !provider.is_null());
            inner.pull_diagnostics.store(pull, Ordering::Relaxed);
        }
        Err(err) => {
            state.0.lock().unwrap().retain(|_, current| !Arc::ptr_eq(current, &inner));
            shutdown(&inner);
            return Err(err);
        }
    }
    send_notification(&inner, "initialized", json!({}))?;
    *inner.initialized.lock().unwrap() = true;
    Ok(())
}

fn shutdown(inner: &Arc<Inner>) {
    if *inner.initialized.lock().unwrap() {
        if let Ok(rx) = send_request(inner, "shutdown", Value::Null) {
            let _ = wait_response(rx, 1500);
        }
        let _ = send_notification(inner, "exit", Value::Null);
    }
    if let Ok(mut child) = inner.child.lock() {
        let _ = child.kill();
        let _ = child.wait();
    }
}

/// Pide los errores del documento y los publica igual que si el servidor los hubiera enviado.
fn request_diagnostics(app: AppHandle, inner: Arc<Inner>, uri: String, version: i32) {
    if !inner.pull_diagnostics.load(Ordering::Relaxed) { return; }
    thread::spawn(move || {
        let request = send_request(&inner, "textDocument/diagnostic", json!({ "textDocument": { "uri": uri } }));
        let Ok(reply) = request.and_then(|rx| wait_response(rx, 10000)) else { return };
        let Some(items) = reply.get("items").cloned() else { return };
        let current = inner.open_docs.lock().unwrap().get(&uri).copied();
        if current != Some(version) { return; }
        let _ = app.emit("lsp://diagnostics", DiagnosticPayload { uri, diagnostics: serde_json::from_value(items).unwrap_or_default() });
    });
}

#[tauri::command]
pub fn lsp_open(app: AppHandle, state: State<'_, LspState>, uri: String, language_id: String, version: i32, text: String) -> Result<bool, String> {
    let inner = ensure_inner(&state, &uri)?;
    let uri = uri_from_path(&uri);
    inner.open_docs.lock().unwrap().insert(uri.clone(), version);
    send_notification(&inner, "textDocument/didOpen", json!({
        "textDocument": { "uri": uri, "languageId": language_id, "version": version, "text": text }
    }))?;
    request_diagnostics(app, inner, uri, version);
    Ok(true)
}

#[tauri::command]
pub fn lsp_change(app: AppHandle, state: State<'_, LspState>, uri: String, version: i32, text: String) -> Result<bool, String> {
    let inner = ensure_inner(&state, &uri)?;
    let uri = uri_from_path(&uri);
    inner.open_docs.lock().unwrap().insert(uri.clone(), version);
    send_notification(&inner, "textDocument/didChange", json!({
        "textDocument": { "uri": uri, "version": version },
        "contentChanges": [ { "text": text } ]
    }))?;
    request_diagnostics(app, inner, uri, version);
    Ok(true)
}

/// Debe coincidir con `MAX_COMPLETIONS` de `lsp.ts`: al llegar al límite, el editor vuelve a preguntar.
const MAX_COMPLETIONS: usize = 200;

/// Si `text` contiene las letras de `query` en el mismo orden, sin distinguir mayúsculas.
fn contains_in_order(text: &str, query: &str) -> bool {
    let mut letters = text.chars().flat_map(char::to_lowercase);
    query.chars().flat_map(char::to_lowercase).all(|wanted| letters.any(|letter| letter == wanted))
}

#[tauri::command(async)]
pub fn lsp_completion(state: State<'_, LspState>, uri: String, line: u32, character: u32, prefix: String) -> Result<Vec<CompletionItemOut>, String> {
    let inner = ensure_inner(&state, &uri)?;
    let uri = uri_from_path(&uri);
    let rx = send_request(&inner, "textDocument/completion", json!({
        "textDocument": {"uri": uri},
        "position": {"line": line, "character": character},
        "context": {"triggerKind": 1}
    }))?;
    let result = wait_response(rx, 4000)?;
    let items_val = if result.is_array() { result } else { result.get("items").cloned().unwrap_or(Value::Array(vec![])) };
    let mut out: Vec<CompletionItemOut> = Vec::new();
    if let Some(arr) = items_val.as_array() {
        let field = |item: &Value, name: &str| item.get(name).and_then(|v| v.as_str()).unwrap_or("").to_string();
        // Algunos servidores envían todos los nombres globales: se filtra antes de limitar.
        let mut items: Vec<&Value> = arr.iter().filter(|item| contains_in_order(&field(item, "label"), &prefix)).collect();
        items.sort_by_cached_key(|item| field(item, "sortText"));
        for item in items.into_iter().take(MAX_COMPLETIONS) {
            let label = item.get("label").and_then(|v| v.as_str()).unwrap_or("").to_string();
            if label.is_empty() { continue; }
            let kind = item.get("kind").and_then(|v| v.as_u64()).map(|v| v as u32);
            let detail = item.get("detail").and_then(|v| v.as_str()).map(|s| s.to_string());
            // prefer textEdit.newText, then insertText, then label
            let insert_text = item.get("textEdit")
                .and_then(|te| te.get("newText"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
                .or_else(|| item.get("insertText").and_then(|v| v.as_str()).map(|s| s.to_string()));
            let insert_text_format = item.get("insertTextFormat").and_then(|v| v.as_u64()).map(|v| v as u32);
            out.push(CompletionItemOut { label, kind, detail, insert_text, insert_text_format });
        }
    }
    Ok(out)
}

#[tauri::command(async)]
pub fn lsp_hover(state: State<'_, LspState>, uri: String, line: u32, character: u32) -> Result<Option<HoverOut>, String> {
    let inner = ensure_inner(&state, &uri)?;
    let uri = uri_from_path(&uri);
    let rx = send_request(&inner, "textDocument/hover", json!({
        "textDocument": {"uri": uri},
        "position": {"line": line, "character": character}
    }))?;
    let result = wait_response(rx, 3000)?;
    if result.is_null() { return Ok(None); }
    let contents = extract_hover_contents(&result.get("contents").cloned().unwrap_or(Value::Null));
    if contents.trim().is_empty() { return Ok(None); }
    let range = result.get("range").and_then(|r| serde_json::from_value::<LspRange>(r.clone()).ok());
    Ok(Some(HoverOut { contents, range }))
}

fn extract_hover_contents(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Object(map) => {
            if let Some(val) = map.get("value").and_then(|x| x.as_str()) { return val.to_string(); }
            String::new()
        }
        Value::Array(arr) => {
            let mut parts: Vec<String> = Vec::new();
            for item in arr {
                let s = extract_hover_contents(item);
                if !s.trim().is_empty() { parts.push(s); }
            }
            parts.join("\n\n")
        }
        _ => String::new(),
    }
}

#[tauri::command(async)]
pub fn lsp_definition(state: State<'_, LspState>, uri: String, line: u32, character: u32) -> Result<Option<LocationOut>, String> {
    let inner = ensure_inner(&state, &uri)?;
    let uri = uri_from_path(&uri);
    let rx = send_request(&inner, "textDocument/definition", json!({
        "textDocument": {"uri": uri},
        "position": {"line": line, "character": character}
    }))?;
    let result = wait_response(rx, 3000)?;
    if result.is_null() { return Ok(None); }
    // result can be Location | Location[] | LocationLink[]
    let loc_val = if result.is_array() {
        result.as_array().and_then(|a| a.first()).cloned().unwrap_or(Value::Null)
    } else {
        result
    };
    if loc_val.is_null() { return Ok(None); }
    // LocationLink has targetUri/targetSelectionRange
    let (uri_out, range_out) = if let Some(u) = loc_val.get("targetUri") {
        let r = loc_val.get("targetSelectionRange").or_else(|| loc_val.get("targetRange")).cloned().unwrap_or(Value::Null);
        (u.as_str().unwrap_or("").to_string(), r)
    } else {
        let u = loc_val.get("uri").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let r = loc_val.get("range").cloned().unwrap_or(Value::Null);
        (u, r)
    };
    if uri_out.is_empty() { return Ok(None); }
    let range: LspRange = serde_json::from_value(range_out).unwrap_or(LspRange{ start: LspPosition{line:0,character:0}, end: LspPosition{line:0,character:0}});
    Ok(Some(LocationOut { uri: uri_out, range }))
}

/// Convierte la respuesta LSP (Location | Location[] | LocationLink[]) a ubicaciones.
fn locations_from_value(result: &Value) -> Vec<LocationOut> {
    let values: Vec<Value> = if result.is_array() {
        result.as_array().cloned().unwrap_or_default()
    } else if result.is_object() {
        vec![result.clone()]
    } else {
        Vec::new()
    };

    let zero = LspRange {
        start: LspPosition { line: 0, character: 0 },
        end: LspPosition { line: 0, character: 0 },
    };
    let mut out: Vec<LocationOut> = Vec::new();
    for value in values {
        // LocationLink usa targetUri/targetSelectionRange; Location usa uri/range.
        let (uri, range_value) = if let Some(u) = value.get("targetUri") {
            let r = value
                .get("targetSelectionRange")
                .or_else(|| value.get("targetRange"))
                .cloned()
                .unwrap_or(Value::Null);
            (u.as_str().unwrap_or("").to_string(), r)
        } else {
            (
                value.get("uri").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                value.get("range").cloned().unwrap_or(Value::Null),
            )
        };
        if uri.is_empty() {
            continue;
        }
        let range: LspRange = serde_json::from_value(range_value).unwrap_or(zero.clone());
        out.push(LocationOut { uri, range });
    }
    out
}

fn range_or_zero(value: Option<&Value>) -> LspRange {
    value
        .and_then(|v| serde_json::from_value::<LspRange>(v.clone()).ok())
        .unwrap_or(LspRange {
            start: LspPosition { line: 0, character: 0 },
            end: LspPosition { line: 0, character: 0 },
        })
}

/// Parsea DocumentSymbol[] (y SymbolInformation[] como fallback) a un árbol serializable.
fn parse_document_symbols(value: &Value) -> Vec<DocumentSymbolOut> {
    let items = match value.as_array() {
        Some(arr) => arr,
        None => return Vec::new(),
    };
    let mut out: Vec<DocumentSymbolOut> = Vec::new();
    for item in items {
        let name = item.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if name.is_empty() {
            continue;
        }
        let kind = item.get("kind").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
        let detail = item.get("detail").and_then(|v| v.as_str()).map(|s| s.to_string());

        // Servidores antiguos devuelven SymbolInformation con `location`.
        if let Some(location) = item.get("location") {
            let range = range_or_zero(location.get("range"));
            let container = item.get("containerName").and_then(|v| v.as_str()).map(|s| s.to_string());
            out.push(DocumentSymbolOut {
                name,
                kind,
                detail: detail.or(container),
                range: range.clone(),
                selection_range: range,
                children: Vec::new(),
            });
            continue;
        }

        out.push(DocumentSymbolOut {
            name,
            kind,
            detail,
            range: range_or_zero(item.get("range")),
            selection_range: range_or_zero(item.get("selectionRange")),
            children: item.get("children").map(parse_document_symbols).unwrap_or_default(),
        });
    }
    out
}

fn parse_workspace_symbols(value: &Value) -> Vec<WorkspaceSymbolOut> {
    let items = match value.as_array() {
        Some(arr) => arr,
        None => return Vec::new(),
    };
    let mut out: Vec<WorkspaceSymbolOut> = Vec::new();
    for item in items {
        let name = item.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if name.is_empty() {
            continue;
        }
        let kind = item.get("kind").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
        let container_name = item.get("containerName").and_then(|v| v.as_str()).map(|s| s.to_string());
        let location = item.get("location").cloned().unwrap_or(Value::Null);
        let uri = location.get("uri").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if uri.is_empty() {
            continue;
        }
        out.push(WorkspaceSymbolOut {
            name,
            kind,
            container_name,
            uri,
            range: range_or_zero(location.get("range")),
        });
    }
    out
}

#[tauri::command(async)]
pub fn lsp_document_symbols(state: State<'_, LspState>, uri: String) -> Result<Vec<DocumentSymbolOut>, String> {
    let inner = ensure_inner(&state, &uri)?;
    let uri = uri_from_path(&uri);
    let rx = send_request(
        &inner,
        "textDocument/documentSymbol",
        json!({ "textDocument": { "uri": uri } }),
    )?;
    let result = wait_response(rx, 4000)?;
    Ok(parse_document_symbols(&result))
}

#[tauri::command(async)]
pub fn lsp_workspace_symbols(state: State<'_, LspState>, uri: String, query: String) -> Result<Vec<WorkspaceSymbolOut>, String> {
    let inner = ensure_inner(&state, &uri)?;
    let rx = send_request(&inner, "workspace/symbol", json!({ "query": query }))?;
    let result = wait_response(rx, 5000)?;
    Ok(parse_workspace_symbols(&result))
}

#[tauri::command(async)]
pub fn lsp_declaration(
    state: State<'_, LspState>,
    uri: String,
    line: u32,
    character: u32,
) -> Result<Option<LocationOut>, String> {
    let inner = ensure_inner(&state, &uri)?;
    let uri = uri_from_path(&uri);
    let rx = send_request(
        &inner,
        "textDocument/declaration",
        json!({
            "textDocument": {"uri": uri},
            "position": {"line": line, "character": character}
        }),
    )?;
    let result = wait_response(rx, 3000)?;
    Ok(locations_from_value(&result).into_iter().next())
}

#[tauri::command(async)]
pub fn lsp_implementation(
    state: State<'_, LspState>,
    uri: String,
    line: u32,
    character: u32,
) -> Result<Vec<LocationOut>, String> {
    let inner = ensure_inner(&state, &uri)?;
    let uri = uri_from_path(&uri);
    let rx = send_request(
        &inner,
        "textDocument/implementation",
        json!({
            "textDocument": {"uri": uri},
            "position": {"line": line, "character": character}
        }),
    )?;
    let result = wait_response(rx, 4000)?;
    Ok(locations_from_value(&result))
}

#[tauri::command(async)]
pub fn lsp_references(
    state: State<'_, LspState>,
    uri: String,
    line: u32,
    character: u32,
) -> Result<Vec<LocationOut>, String> {
    let inner = ensure_inner(&state, &uri)?;
    let uri = uri_from_path(&uri);
    let rx = send_request(
        &inner,
        "textDocument/references",
        json!({
            "textDocument": {"uri": uri},
            "position": {"line": line, "character": character},
            "context": {"includeDeclaration": true}
        }),
    )?;
    let result = wait_response(rx, 4000)?;
    Ok(locations_from_value(&result))
}

fn push_rename_edits(out: &mut Vec<RenameEditOut>, uri: &str, edits: Option<&Vec<Value>>) {
    let Some(edits) = edits else { return };
    for edit in edits {
        let new_text = edit.get("newText").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let range = range_or_zero(edit.get("range"));
        let duplicated = out.iter().any(|existing| {
            existing.uri == uri
                && existing.new_text == new_text
                && existing.range.start.line == range.start.line
                && existing.range.start.character == range.start.character
                && existing.range.end.line == range.end.line
                && existing.range.end.character == range.end.character
        });
        if !duplicated {
            out.push(RenameEditOut { uri: uri.to_string(), range, new_text });
        }
    }
}

/// Acepta WorkspaceEdit.changes y WorkspaceEdit.documentChanges.
fn rename_edits_from_workspace_edit(value: &Value) -> Vec<RenameEditOut> {
    let mut out: Vec<RenameEditOut> = Vec::new();
    if let Some(changes) = value.get("changes").and_then(|v| v.as_object()) {
        for (uri, edits) in changes {
            push_rename_edits(&mut out, uri, edits.as_array());
        }
    }
    if let Some(document_changes) = value.get("documentChanges").and_then(|v| v.as_array()) {
        for change in document_changes {
            let uri = change
                .get("textDocument")
                .and_then(|doc| doc.get("uri"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if uri.is_empty() {
                continue;
            }
            push_rename_edits(&mut out, uri, change.get("edits").and_then(|v| v.as_array()));
        }
    }
    out
}

fn inlay_label(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(parts)) => parts
            .iter()
            .filter_map(|part| part.get("value").and_then(|v| v.as_str()))
            .collect::<Vec<_>>()
            .join(""),
        _ => String::new(),
    }
}

fn parse_inlay_hints(value: &Value) -> Vec<InlayHintOut> {
    let items = match value.as_array() {
        Some(arr) => arr,
        None => return Vec::new(),
    };
    let mut out: Vec<InlayHintOut> = Vec::new();
    for item in items {
        let Some(position) = item.get("position") else { continue };
        let line = position.get("line").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
        let character = position.get("character").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
        let label = inlay_label(item.get("label"));
        if label.is_empty() {
            continue;
        }
        out.push(InlayHintOut {
            line,
            character,
            label,
            kind: item.get("kind").and_then(|v| v.as_u64()).map(|v| v as u32),
            padding_left: item.get("paddingLeft").and_then(|v| v.as_bool()).unwrap_or(false),
            padding_right: item.get("paddingRight").and_then(|v| v.as_bool()).unwrap_or(false),
        });
    }
    out
}

fn parse_code_actions(value: &Value) -> Vec<CodeActionOut> {
    let items = match value.as_array() {
        Some(arr) => arr,
        None => return Vec::new(),
    };
    let mut out: Vec<CodeActionOut> = Vec::new();
    for item in items {
        let title = item.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if title.is_empty() {
            continue;
        }
        let edits = item.get("edit").map(rename_edits_from_workspace_edit).unwrap_or_default();
        let (command, arguments) = match item.get("command") {
            Some(Value::Object(obj)) => (
                obj.get("command").and_then(|v| v.as_str()).map(|s| s.to_string()),
                obj.get("arguments").cloned(),
            ),
            Some(Value::String(s)) => (Some(s.clone()), None),
            _ => (None, None),
        };
        out.push(CodeActionOut {
            title,
            kind: item.get("kind").and_then(|v| v.as_str()).map(|s| s.to_string()),
            is_preferred: item.get("isPreferred").and_then(|v| v.as_bool()).unwrap_or(false),
            edits,
            command,
            arguments,
        });
    }
    out
}

#[tauri::command(async)]
pub fn lsp_code_actions(
    state: State<'_, LspState>,
    uri: String,
    line: u32,
    character: u32,
    diagnostics: Option<Vec<LspDiagnostic>>,
) -> Result<Vec<CodeActionOut>, String> {
    let inner = ensure_inner(&state, &uri)?;
    let uri = uri_from_path(&uri);
    let position = json!({ "line": line, "character": character });
    let rx = send_request(
        &inner,
        "textDocument/codeAction",
        json!({
            "textDocument": { "uri": uri },
            "range": { "start": position.clone(), "end": position },
            "context": { "diagnostics": diagnostics.unwrap_or_default() }
        }),
    )?;
    let result = wait_response(rx, 4000)?;
    Ok(parse_code_actions(&result))
}

#[tauri::command(async)]
pub fn lsp_execute_command(
    state: State<'_, LspState>, uri: String,
    command: String,
    arguments: Option<Value>,
) -> Result<bool, String> {
    let inner = ensure_inner(&state, &uri)?;
    let args = arguments.unwrap_or(Value::Array(Vec::new()));
    let rx = send_request(
        &inner,
        "workspace/executeCommand",
        json!({ "command": command, "arguments": args }),
    )?;
    let _ = wait_response(rx, 5000)?;
    Ok(true)
}

#[tauri::command(async)]
pub fn lsp_inlay_hints(state: State<'_, LspState>, uri: String) -> Result<Vec<InlayHintOut>, String> {
    let inner = ensure_inner(&state, &uri)?;
    let uri = uri_from_path(&uri);
    let rx = send_request(
        &inner,
        "textDocument/inlayHint",
        json!({ "textDocument": { "uri": uri } }),
    )?;
    let result = wait_response(rx, 4000)?;
    Ok(parse_inlay_hints(&result))
}

#[tauri::command(async)]
pub fn lsp_prepare_rename(
    state: State<'_, LspState>,
    uri: String,
    line: u32,
    character: u32,
) -> Result<Option<PrepareRenameOut>, String> {
    let inner = ensure_inner(&state, &uri)?;
    let uri = uri_from_path(&uri);
    let rx = send_request(
        &inner,
        "textDocument/prepareRename",
        json!({
            "textDocument": {"uri": uri},
            "position": {"line": line, "character": character}
        }),
    )?;
    let result = wait_response(rx, 3000)?;
    if result.is_null() {
        return Ok(None);
    }
    // clangd devuelve { range, placeholder }; algunos servidores devuelven solo un Range.
    let range = if result.get("range").is_some() {
        range_or_zero(result.get("range"))
    } else {
        range_or_zero(Some(&result))
    };
    let placeholder = result.get("placeholder").and_then(|v| v.as_str()).unwrap_or("").to_string();
    Ok(Some(PrepareRenameOut { range, placeholder }))
}

#[tauri::command(async)]
pub fn lsp_rename_symbol(
    state: State<'_, LspState>,
    uri: String,
    line: u32,
    character: u32,
    new_name: String,
) -> Result<Vec<RenameEditOut>, String> {
    if new_name.trim().is_empty() {
        return Err("El nuevo nombre no puede estar vacío".to_string());
    }
    let inner = ensure_inner(&state, &uri)?;
    let uri = uri_from_path(&uri);
    let rx = send_request(
        &inner,
        "textDocument/rename",
        json!({
            "textDocument": {"uri": uri},
            "position": {"line": line, "character": character},
            "newName": new_name
        }),
    )?;
    let result = wait_response(rx, 5000)?;
    Ok(rename_edits_from_workspace_edit(&result))
}

fn parse_signature_help(value: &Value) -> Option<SignatureHelpOut> {
    let list = value.get("signatures")?.as_array()?;
    let index = |value: &Value, key: &str| value.get(key).and_then(|v| v.as_u64()).map(|v| v as usize);
    let shared_param = index(value, "activeParameter").unwrap_or(0);
    let signatures: Vec<SignatureOut> = list
        .iter()
        .filter_map(|signature| {
            let label = signature.get("label")?.as_str()?.to_string();
            let param = index(signature, "activeParameter").unwrap_or(shared_param);
            let active = signature
                .get("parameters")
                .and_then(|p| p.get(param))
                .and_then(|p| p.get("label"))
                .and_then(|range| match range {
                    Value::Array(range) => Some((range.first()?.as_u64()? as u32, range.get(1)?.as_u64()? as u32)),
                    Value::String(text) => {
                        let start = label[..label.find(text.as_str())?].encode_utf16().count() as u32;
                        Some((start, start + text.encode_utf16().count() as u32))
                    }
                    _ => None,
                });
            Some(SignatureOut { label, active })
        })
        .collect();
    if signatures.is_empty() { return None; }
    let active = index(value, "activeSignature").unwrap_or(0).min(signatures.len() - 1);
    Some(SignatureHelpOut { signatures, active })
}

/// Firmas de la función cuya llamada contiene la posición.
#[tauri::command(async)]
pub fn lsp_signature_help(
    state: State<'_, LspState>,
    uri: String,
    line: u32,
    character: u32,
) -> Result<Option<SignatureHelpOut>, String> {
    let inner = ensure_inner(&state, &uri)?;
    let uri = uri_from_path(&uri);
    let rx = send_request(
        &inner,
        "textDocument/signatureHelp",
        json!({
            "textDocument": {"uri": uri},
            "position": {"line": line, "character": character}
        }),
    )?;
    Ok(parse_signature_help(&wait_response(rx, 3000)?))
}

/// Ediciones para formatear el documento según `.clang-format` (o el estilo por defecto de clangd).
#[tauri::command(async)]
pub fn lsp_format(
    state: State<'_, LspState>,
    uri: String,
    tab_size: u32,
    insert_spaces: bool,
) -> Result<Vec<RenameEditOut>, String> {
    let inner = ensure_inner(&state, &uri)?;
    let uri = uri_from_path(&uri);
    let rx = send_request(
        &inner,
        "textDocument/formatting",
        json!({
            "textDocument": {"uri": uri},
            "options": {"tabSize": tab_size, "insertSpaces": insert_spaces}
        }),
    )?;
    let result = wait_response(rx, 5000)?;
    let mut out = Vec::new();
    push_rename_edits(&mut out, &uri, result.as_array());
    Ok(out)
}

#[tauri::command]
pub fn lsp_close(state: State<'_, LspState>, uri: String) -> Result<bool, String> {
    let inner = ensure_inner(&state, &uri)?;
    let uri = uri_from_path(&uri);
    inner.open_docs.lock().unwrap().remove(&uri);
    send_notification(&inner, "textDocument/didClose", json!({
        "textDocument": { "uri": uri }
    }))?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_typed_letters_in_order() {
        assert!(contains_in_order("getElementById", "gebi"));
        assert!(contains_in_order("total", ""));
        assert!(!contains_in_order("total", "lat"));
    }

    #[test]
    fn parses_signature_help_with_offsets_and_text_labels() {
        let help = parse_signature_help(&json!({
            "activeSignature": 1,
            "activeParameter": 1,
            "signatures": [
                { "label": "f(int a, int b) -> int", "parameters": [{ "label": [2, 7] }, { "label": [9, 14] }] },
                { "label": "f(año a, int b)", "parameters": [{ "label": "año a" }, { "label": "int b" }] },
                { "label": "f()", "parameters": [] }
            ]
        }))
        .unwrap();
        assert_eq!(help.active, 1);
        let active: Vec<_> = help.signatures.iter().map(|s| s.active).collect();
        assert_eq!(active, [Some((9, 14)), Some((9, 14)), None]);
        assert_eq!(parse_signature_help(&json!({ "signatures": [] })), None);
        assert_eq!(parse_signature_help(&Value::Null), None);
    }
}
