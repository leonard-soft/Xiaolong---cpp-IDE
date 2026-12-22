use crate::lsp::{read_message, write_message};
use crate::project_settings::debug_program;
use crate::terminal::{self, TerminalState};
use serde::Serialize;
use serde_json::Value;
use std::io::BufReader;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::thread;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Manager, State};

/// Primera versión de GDB con servidor DAP.
const MIN_GDB: u32 = 14;
const GDB_SETUP: &[&str] = &[
    "set debuginfod enabled off",
    // "Entrar" no debe meterse en la biblioteca estándar.
    "skip -gfi /usr/include/c++/*",
    "skip -gfi /usr/include/c++/*/*",
    "skip -gfi /usr/include/c++/*/*/*",
];

struct Session {
    id: u64,
    stdin: ChildStdin,
    child: Child,
    console: Option<u64>,
}

#[derive(Default)]
pub struct DebugState {
    session: Mutex<Option<Session>>,
    next_id: AtomicU64,
}

#[derive(Serialize)]
pub struct DebugStarted {
    pub id: u64,
    /// Terminal del programa; `None` si el sistema no permite asignarle una.
    pub console: Option<u64>,
    pub program: String,
}

impl DebugState {
    /// Cierra la sesión `id` (o la que haya, con `None`). GDB mata al programa al terminar.
    pub fn close(&self, terminals: &TerminalState, id: Option<u64>) {
        let session = match self.session.lock() {
            Ok(mut current) if current.as_ref().is_some_and(|s| id.is_none_or(|id| s.id == id)) => current.take(),
            _ => None,
        };
        let Some(mut session) = session else { return };
        let _ = session.child.kill();
        let _ = session.child.wait();
        if let Some(console) = session.console { terminals.close(console); }
    }
}

/// Número mayor de versión en la primera línea de `gdb --version`.
fn gdb_major(text: &str) -> Option<u32> {
    text.lines().next()?.split_whitespace().last()?.split('.').next()?.parse().ok()
}

fn check_gdb() -> Result<(), String> {
    let output = Command::new("gdb")
        .arg("--version")
        .output()
        .map_err(|_| format!("No se encontró GDB. Instala GDB {} o superior para depurar", MIN_GDB))?;
    match gdb_major(&String::from_utf8_lossy(&output.stdout)) {
        Some(major) if major < MIN_GDB => Err(format!("GDB {} es demasiado antiguo: hace falta la versión {} o superior", major, MIN_GDB)),
        _ => Ok(()),
    }
}

/// Arranca GDB como servidor DAP para el binario del proyecto.
/// Por `on_message` llegan sus mensajes y, al terminar, un `null`.
#[tauri::command(async)]
pub fn debug_start(
    app: AppHandle,
    state: State<'_, DebugState>,
    terminals: State<'_, TerminalState>,
    root: String,
    cols: u16,
    rows: u16,
    on_message: Channel<Value>,
    on_console: Channel<InvokeResponseBody>,
) -> Result<DebugStarted, String> {
    let program = debug_program(&root)?;
    check_gdb()?;
    state.close(&terminals, None);

    let console = terminal::open_console(&terminals, cols, rows, on_console)?;
    let mut cmd = Command::new("gdb");
    cmd.args(["-q", "-nx", "-i", "dap"]);
    for setup in GDB_SETUP { cmd.args(["-iex", setup]); }
    if let Some((_, tty)) = &console { cmd.args(["-iex", &format!("set inferior-tty {}", tty)]); }
    // Con los símbolos ya cargados, GDB valida los breakpoints y sus condiciones antes de ejecutar.
    cmd.arg(&program);
    cmd.current_dir(&root).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut cmd, 0);

    let console = console.map(|(id, _)| id);
    let spawned = cmd.spawn().map_err(|e| format!("No se pudo iniciar GDB: {}", e)).and_then(|mut child| {
        match (child.stdin.take(), child.stdout.take()) {
            (Some(stdin), Some(stdout)) => Ok((child, stdin, stdout)),
            _ => Err("GDB no tiene entrada o salida".to_string()),
        }
    });
    let (child, stdin, stdout) = match spawned {
        Ok(parts) => parts,
        Err(e) => {
            if let Some(console) = console { terminals.close(console); }
            return Err(e);
        }
    };

    let id = state.next_id.fetch_add(1, Ordering::SeqCst) + 1;
    *state.session.lock().map_err(|e| e.to_string())? = Some(Session { id, stdin, child, console });
    thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        while let Ok(Some(message)) = read_message(&mut reader) {
            if on_message.send(message).is_err() { break; }
        }
        app.state::<DebugState>().close(&app.state::<TerminalState>(), Some(id));
        let _ = on_message.send(Value::Null);
    });
    Ok(DebugStarted { id, console, program: program.to_string_lossy().to_string() })
}

#[tauri::command]
pub fn debug_send(state: State<'_, DebugState>, id: u64, message: Value) -> Result<(), String> {
    let mut session = state.session.lock().map_err(|e| e.to_string())?;
    match session.as_mut().filter(|s| s.id == id) {
        Some(session) => write_message(&mut session.stdin, &message),
        None => Err("La sesión de depuración ya terminó".to_string()),
    }
}

#[tauri::command(async)]
pub fn debug_stop(state: State<'_, DebugState>, terminals: State<'_, TerminalState>, id: u64) {
    state.close(&terminals, Some(id));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_gdb_major_version_across_distributions() {
        assert_eq!(gdb_major("GNU gdb (GDB) 18.1\nCopyright"), Some(18));
        assert_eq!(gdb_major("GNU gdb (Ubuntu 15.0.50.20240403-0ubuntu1) 15.0.50.20240403-git"), Some(15));
        assert_eq!(gdb_major("GNU gdb (Fedora Linux) 13.2-3.fc38"), Some(13));
        assert_eq!(gdb_major(""), None);
    }
}
