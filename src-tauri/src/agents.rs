use crate::task_runner::signal_tree;
use crate::terminal::spawn_in_terminal;
use crate::tools::{find_in, hide_console};
use portable_pty::CommandBuilder;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::env;
use std::ffi::OsString;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Manager, State};

/// Últimos bytes de la salida de errores que se guardan para explicar por qué terminó un agente.
const MAX_STDERR: usize = 4 * 1024;

/// Cómo se conversa con un agente sin usar su interfaz de terminal.
#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Protocol {
    /// Agent Client Protocol (https://agentclientprotocol.com): JSON-RPC, un mensaje por línea.
    Acp,
    /// Mensajes `stream-json` de Claude Code.
    Claude,
}

struct Agent {
    id: &'static str,
    name: &'static str,
    /// Programa que el usuario instala y usa en la terminal.
    program: &'static str,
    /// Programa, argumentos y protocolo del chat; sin él, el agente solo se usa en la terminal.
    chat: Option<(&'static str, &'static [&'static str], Protocol)>,
    /// Argumentos para iniciar sesión; si no hay, lo pide su propia interfaz.
    login: &'static [&'static str],
    site: &'static str,
}

const CLAUDE_ARGS: &[&str] = &[
    "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
    "--include-partial-messages", "--permission-prompt-tool", "stdio",
];

const AGENTS: &[Agent] = &[
    Agent { id: "claude", name: "Claude Code", program: "claude", chat: Some(("claude", CLAUDE_ARGS, Protocol::Claude)), login: &["auth", "login"], site: "https://claude.com/product/claude-code" },
    Agent { id: "opencode", name: "OpenCode", program: "opencode", chat: Some(("opencode", &["acp"], Protocol::Acp)), login: &["auth", "login"], site: "https://opencode.ai" },
    Agent { id: "kimi", name: "Kimi Code", program: "kimi", chat: Some(("kimi", &["acp"], Protocol::Acp)), login: &[], site: "https://www.kimi.com/code" },
    Agent { id: "codex", name: "Codex", program: "codex", chat: Some(("codex-acp", &[], Protocol::Acp)), login: &["login"], site: "https://github.com/openai/codex" },
    Agent { id: "gemini", name: "Gemini CLI", program: "gemini", chat: Some(("gemini", &["--acp"], Protocol::Acp)), login: &[], site: "https://github.com/google-gemini/gemini-cli" },
    Agent { id: "cursor", name: "Cursor", program: "cursor-agent", chat: Some(("cursor-agent", &["acp"], Protocol::Acp)), login: &["login"], site: "https://cursor.com/cli" },
    Agent { id: "copilot", name: "GitHub Copilot", program: "copilot", chat: Some(("copilot", &["--acp"], Protocol::Acp)), login: &[], site: "https://github.com/github/copilot-cli" },
    Agent { id: "qwen", name: "Qwen Code", program: "qwen", chat: Some(("qwen", &["--acp"], Protocol::Acp)), login: &[], site: "https://github.com/QwenLM/qwen-code" },
    Agent { id: "goose", name: "Goose", program: "goose", chat: Some(("goose", &["acp"], Protocol::Acp)), login: &["configure"], site: "https://github.com/block/goose" },
    Agent { id: "amp", name: "Amp", program: "amp", chat: Some(("amp-acp", &[], Protocol::Acp)), login: &[], site: "https://ampcode.com" },
    Agent { id: "aider", name: "Aider", program: "aider", chat: None, login: &[], site: "https://aider.chat" },
    Agent { id: "crush", name: "Crush", program: "crush", chat: None, login: &[], site: "https://github.com/charmbracelet/crush" },
];

struct Process {
    pid: u32,
    stdin: Mutex<ChildStdin>,
}

/// Un proceso por conversación abierta.
#[derive(Default)]
pub struct AgentState {
    processes: Mutex<HashMap<u64, Arc<Process>>>,
    next_id: AtomicU64,
}

impl AgentState {
    fn get(&self, id: u64) -> Result<Arc<Process>, String> {
        let processes = self.processes.lock().map_err(|e| e.to_string())?;
        processes.get(&id).cloned().ok_or_else(|| "El agente ya no está en marcha".to_string())
    }

    pub fn kill_all(&self) {
        let Ok(processes) = self.processes.lock() else { return };
        for process in processes.values() { signal_tree(process.pid, true); }
    }
}

/// Carpetas donde se instalan estos programas. Abierto desde el escritorio, el IDE no hereda el PATH de la shell.
fn search_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = env::var_os("PATH").map(|path| env::split_paths(&path).collect()).unwrap_or_default();
    if let Some(home) = env::home_dir() {
        for dir in [
            ".local/bin", ".opencode/bin", ".kimi/bin", ".kimi-code/bin", ".bun/bin", ".cargo/bin", ".npm-global/bin",
            ".local/share/pnpm", ".local/share/pnpm/bin", "Library/pnpm", ".volta/bin", ".asdf/shims", ".local/share/mise/shims",
            "go/bin", "AppData/Roaming/npm", "AppData/Local/pnpm",
        ] { dirs.push(home.join(dir)); }
        if let Ok(versions) = home.join(".nvm/versions/node").read_dir() {
            let mut versions: Vec<PathBuf> = versions.flatten().map(|version| version.path().join("bin")).collect();
            versions.sort();
            dirs.extend(versions.into_iter().rev());
        }
    }
    if cfg!(unix) { dirs.extend(["/usr/local/bin", "/opt/homebrew/bin"].map(PathBuf::from)); }
    let mut seen = std::collections::HashSet::new();
    dirs.retain(|dir| seen.insert(dir.clone()));
    dirs
}

/// PATH para los agentes: muchos son scripts que a su vez buscan `node`.
fn search_path(dirs: &[PathBuf]) -> OsString {
    env::join_paths(dirs).unwrap_or_else(|_| env::var_os("PATH").unwrap_or_default())
}

fn agent(id: &str) -> Result<&'static Agent, String> {
    AGENTS.iter().find(|agent| agent.id == id).ok_or_else(|| format!("Agente desconocido: {id}"))
}

#[derive(Serialize)]
pub struct AgentInfo {
    id: &'static str,
    name: &'static str,
    site: &'static str,
    path: Option<String>,
    /// Protocolo del chat, solo si el programa que lo habla está instalado.
    protocol: Option<Protocol>,
}

fn detect(dirs: &[PathBuf]) -> Vec<AgentInfo> {
    let find = |program: &str| find_in(&[program], dirs.iter().cloned());
    AGENTS.iter().map(|agent| {
        let path = find(agent.program);
        let protocol = agent.chat
            .filter(|(program, ..)| path.is_some() && find(program).is_some())
            .map(|(.., protocol)| protocol);
        AgentInfo { id: agent.id, name: agent.name, site: agent.site, path: path.map(|path| path.display().to_string()), protocol }
    }).collect()
}

/// Agentes que conoce el IDE y cuáles están instalados.
#[tauri::command(async)]
pub fn agents_list() -> Vec<AgentInfo> {
    detect(&search_dirs())
}

/// Lanza `cmd` y entrega cada línea JSON de su salida; al terminar envía `exit` con el final de sus errores.
fn launch(
    cmd: &mut Command,
    on_start: impl FnOnce(u32, ChildStdin) -> Result<(), String>,
    on_exit: impl FnOnce() + Send + 'static,
    send: impl Fn(Value) + Send + 'static,
) -> Result<(), String> {
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(cmd, 0);
    let mut child = hide_console(cmd).spawn().map_err(|e| format!("No se pudo iniciar el agente: {e}"))?;
    let stdin = child.stdin.take().ok_or("Agente sin entrada")?;
    let stdout = child.stdout.take().ok_or("Agente sin salida")?;
    let mut stderr = child.stderr.take().ok_or("Agente sin salida de errores")?;
    on_start(child.id(), stdin)?;

    let errors = Arc::new(Mutex::new(Vec::new()));
    let tail = errors.clone();
    thread::spawn(move || {
        let mut chunk = [0u8; 4096];
        while let Ok(read) = stderr.read(&mut chunk) {
            if read == 0 { break; }
            let Ok(mut tail) = tail.lock() else { break };
            tail.extend_from_slice(&chunk[..read]);
            let extra = tail.len().saturating_sub(MAX_STDERR);
            tail.drain(..extra);
        }
    });
    thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut line = Vec::new();
        while reader.read_until(b'\n', &mut line).is_ok_and(|read| read > 0) {
            // Algunos escriben avisos sueltos entre los mensajes.
            if let Ok(message) = serde_json::from_slice::<Value>(&line) { send(json!({ "type": "message", "message": message })); }
            line.clear();
        }
        // Se quita antes de esperar: después su número de proceso puede ser de otro.
        on_exit();
        let code = child.wait().ok().and_then(|status| status.code());
        let detail = errors.lock().map(|tail| String::from_utf8_lossy(&tail).trim().to_string()).unwrap_or_default();
        send(json!({ "type": "exit", "code": code, "detail": detail }));
    });
    Ok(())
}

/// Abre una conversación con el agente en la carpeta `root`; sus mensajes llegan por `on_message`.
/// `resume` es la sesión de Claude Code que se retoma; con ACP eso se pide por mensajes.
#[tauri::command(async)]
pub fn agent_start(app: AppHandle, agent_id: String, root: String, resume: Option<String>, on_message: Channel<Value>) -> Result<u64, String> {
    let info = agent(&agent_id)?;
    let (program, args, protocol) = info.chat.ok_or_else(|| format!("{} solo se puede usar en la terminal", info.name))?;
    let dirs = search_dirs();
    let path = find_in(&[program], dirs.iter().cloned()).ok_or_else(|| format!("No se encontró {program}"))?;
    let mut cmd = Command::new(path);
    if let Some(session) = resume.filter(|_| protocol == Protocol::Claude) {
        if session.is_empty() || !session.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') { return Err("Sesión no válida".to_string()); }
        cmd.args(["--resume", &session]);
    }
    cmd.args(args).env("PATH", search_path(&dirs)).current_dir(&root);

    let id = app.state::<AgentState>().next_id.fetch_add(1, Ordering::Relaxed);
    let registry = app.clone();
    launch(
        &mut cmd,
        |pid, stdin| {
            app.state::<AgentState>().processes.lock().map_err(|e| e.to_string())?
                .insert(id, Arc::new(Process { pid, stdin: Mutex::new(stdin) }));
            Ok(())
        },
        move || {
            if let Ok(mut processes) = registry.state::<AgentState>().processes.lock() { processes.remove(&id); }
        },
        move |message| { let _ = on_message.send(message); },
    )?;
    Ok(id)
}

#[tauri::command(async)]
pub fn agent_send(state: State<'_, AgentState>, id: u64, message: Value) -> Result<(), String> {
    let process = state.get(id)?;
    let mut stdin = process.stdin.lock().map_err(|e| e.to_string())?;
    writeln!(stdin, "{message}").and_then(|_| stdin.flush()).map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn agent_stop(state: State<'_, AgentState>, id: u64) {
    if let Ok(process) = state.get(id) { signal_tree(process.pid, true); }
}

fn terminal_command(program: &Path, args: &[&str]) -> CommandBuilder {
    let script = program.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"));
    let mut cmd = if script { CommandBuilder::new("cmd.exe") } else { CommandBuilder::new(program) };
    if script {
        cmd.arg("/c");
        cmd.arg(program);
    }
    cmd.args(args);
    cmd
}

/// Abre la interfaz de terminal del agente o, con `login`, su inicio de sesión.
#[tauri::command(async)]
pub fn agent_terminal(
    app: AppHandle,
    agent_id: String,
    login: bool,
    root: Option<String>,
    cols: u16,
    rows: u16,
    on_data: Channel<InvokeResponseBody>,
) -> Result<u64, String> {
    let info = agent(&agent_id)?;
    let dirs = search_dirs();
    let path = find_in(&[info.program], dirs.iter().cloned()).ok_or_else(|| format!("No se encontró {}", info.program))?;
    let mut cmd = terminal_command(&path, if login { info.login } else { &[] });
    cmd.env("PATH", search_path(&dirs));
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    if let Some(dir) = root.filter(|dir| Path::new(dir).is_dir()) { cmd.cwd(dir); }
    spawn_in_terminal(&app, cmd, cols, rows, on_data).map_err(|e| format!("No se pudo abrir {}: {e}", info.name))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::find_python;
    use std::fs;
    use std::sync::mpsc;
    use std::time::Duration;

    #[test]
    fn detects_installed_agents_and_whether_they_can_chat() {
        let dir = env::temp_dir().join(format!("xiaolong-agents-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        for program in ["opencode", "codex", "aider"] {
            fs::write(dir.join(if cfg!(windows) { format!("{program}.exe") } else { program.to_string() }), "").unwrap();
        }
        let found = detect(std::slice::from_ref(&dir));
        let get = |id: &str| found.iter().find(|agent| agent.id == id).unwrap();
        assert!(get("opencode").path.is_some() && get("opencode").protocol == Some(Protocol::Acp));
        assert!(get("codex").path.is_some() && get("codex").protocol.is_none(), "sin codex-acp no hay chat");
        assert!(get("aider").path.is_some() && get("aider").protocol.is_none());
        assert!(get("claude").path.is_none() && get("claude").protocol.is_none());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn exchanges_json_lines_and_explains_the_exit() {
        let script = "import sys\nprint('aviso suelto')\nprint(input(), flush=True)\nsys.stderr.write('falta iniciar sesión')\nsys.stderr.flush()\nsys.exit(3)";
        let mut cmd = Command::new(find_python(None, Path::new("agente.py")).unwrap());
        cmd.args(["-c", script]).env("PYTHONIOENCODING", "utf-8");
        let (tx, rx) = mpsc::channel();
        let mut input = None;
        launch(&mut cmd, |_, stdin| { input = Some(stdin); Ok(()) }, || {}, move |message| { let _ = tx.send(message); }).unwrap();
        writeln!(input.unwrap(), "{}", json!({ "id": 1, "texto": "añade" })).unwrap();
        let next = || rx.recv_timeout(Duration::from_secs(20)).unwrap();
        assert_eq!(next(), json!({ "type": "message", "message": { "id": 1, "texto": "añade" } }));
        let exit = next();
        assert_eq!((&exit["type"], &exit["code"]), (&json!("exit"), &json!(3)));
    }
}
