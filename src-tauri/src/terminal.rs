use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::thread;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Manager, State};

/// Bytes enviados sin confirmar a partir de los cuales se deja de leer del PTY.
const MAX_UNACKED: usize = 512 * 1024;

/// Control de flujo: frena al programa si la interfaz no alcanza a dibujar su salida.
#[derive(Default)]
struct Flow {
    state: Mutex<(usize, bool)>, // (bytes sin confirmar, cerrado)
    changed: Condvar,
}

impl Flow {
    fn sent(&self, bytes: usize) {
        let mut state = self.state.lock().unwrap();
        state.0 += bytes;
        while state.0 > MAX_UNACKED && !state.1 {
            state = self.changed.wait(state).unwrap();
        }
    }

    fn ack(&self, bytes: usize) {
        let mut state = self.state.lock().unwrap();
        state.0 = state.0.saturating_sub(bytes);
        self.changed.notify_all();
    }

    fn close(&self) {
        self.state.lock().unwrap().1 = true;
        self.changed.notify_all();
    }
}

struct Session {
    id: u64,
    master: Box<dyn MasterPty + Send>,
    input: mpsc::Sender<String>,
    killer: Box<dyn ChildKiller + Send + Sync>,
    flow: Arc<Flow>,
}

impl Drop for Session {
    fn drop(&mut self) {
        self.flow.close();
        let _ = self.killer.kill();
    }
}

#[derive(Default)]
pub struct TerminalState {
    session: Mutex<Option<Session>>,
    next_id: AtomicU64,
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize { rows: rows.max(1), cols: cols.max(1), pixel_width: 0, pixel_height: 0 }
}

/// Abre la shell del usuario en `cwd`, sustituyendo a la anterior.
/// Por `on_data` llegan los bytes de salida y, al terminar, un `null`.
#[tauri::command]
pub fn terminal_open(
    app: AppHandle,
    state: State<'_, TerminalState>,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
    on_data: Channel<InvokeResponseBody>,
) -> Result<u64, String> {
    let pair = native_pty_system().openpty(size(cols, rows)).map_err(|e| e.to_string())?;
    let mut cmd = CommandBuilder::new_default_prog();
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    if let Some(dir) = cwd.filter(|dir| Path::new(dir).is_dir()) { cmd.cwd(dir); }

    let mut child = pair.slave.spawn_command(cmd).map_err(|e| format!("No se pudo iniciar la shell: {}", e))?;
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let mut writer = pair.master.take_writer().map_err(|e| e.to_string())?;

    // Hilo propio: escribir puede bloquear si el programa no lee, y las teclas deben llegar en orden.
    let (input, pending_input) = mpsc::channel::<String>();
    thread::spawn(move || {
        for text in pending_input {
            if writer.write_all(text.as_bytes()).and_then(|_| writer.flush()).is_err() { break; }
        }
    });

    let id = state.next_id.fetch_add(1, Ordering::SeqCst) + 1;
    let flow = Arc::new(Flow::default());
    let session = Session { id, master: pair.master, input, killer: child.clone_killer(), flow: flow.clone() };
    let previous = state.session.lock().map_err(|e| e.to_string())?.replace(session);
    drop(previous);

    thread::spawn(move || {
        let mut chunk = vec![0u8; 32 * 1024];
        while let Ok(read) = reader.read(&mut chunk) {
            if read == 0 || on_data.send(InvokeResponseBody::Raw(chunk[..read].to_vec())).is_err() { break; }
            flow.sent(read);
        }
        let _ = on_data.send(InvokeResponseBody::Json("null".to_string()));
    });

    thread::spawn(move || {
        let _ = child.wait();
        // En Windows la lectura solo termina al soltar el PTY.
        let state = app.state::<TerminalState>();
        let finished = match state.session.lock() {
            Ok(mut current) if current.as_ref().is_some_and(|s| s.id == id) => current.take(),
            _ => None,
        };
        drop(finished);
    });
    Ok(id)
}

fn with_session<T>(state: &TerminalState, id: u64, action: impl FnOnce(&Session) -> T) -> Result<T, String> {
    let session = state.session.lock().map_err(|e| e.to_string())?;
    session
        .as_ref()
        .filter(|s| s.id == id)
        .map(action)
        .ok_or_else(|| "La terminal ya no está abierta".to_string())
}

#[tauri::command]
pub fn terminal_input(state: State<'_, TerminalState>, id: u64, text: String) -> Result<(), String> {
    with_session(&state, id, |s| s.input.send(text).map_err(|e| e.to_string()))?
}

#[tauri::command]
pub fn terminal_resize(state: State<'_, TerminalState>, id: u64, cols: u16, rows: u16) -> Result<(), String> {
    with_session(&state, id, |s| s.master.resize(size(cols, rows)).map_err(|e| e.to_string()))?
}

/// Confirma que la interfaz ya procesó `bytes` de salida.
#[tauri::command]
pub fn terminal_ack(state: State<'_, TerminalState>, id: u64, bytes: usize) -> Result<(), String> {
    with_session(&state, id, |s| s.flow.ack(bytes))
}
