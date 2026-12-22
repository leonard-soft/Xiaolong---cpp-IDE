use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize, SlavePty};
use std::collections::HashMap;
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
    master: Box<dyn MasterPty + Send>,
    input: mpsc::Sender<String>,
    /// Shell que hay que matar al cerrar; una consola de depuración no tiene.
    killer: Option<Box<dyn ChildKiller + Send + Sync>>,
    /// Mantiene viva la consola hasta que el programa depurado la abre.
    _slave: Option<Box<dyn SlavePty + Send>>,
    flow: Arc<Flow>,
}

impl Drop for Session {
    fn drop(&mut self) {
        self.flow.close();
        if let Some(killer) = &mut self.killer { let _ = killer.kill(); }
    }
}

#[derive(Default)]
pub struct TerminalState {
    sessions: Mutex<HashMap<u64, Session>>,
    next_id: AtomicU64,
}

impl TerminalState {
    pub fn close(&self, id: u64) {
        let session = self.sessions.lock().ok().and_then(|mut sessions| sessions.remove(&id));
        drop(session);
    }

    /// Conecta el PTY con la interfaz: por `on_data` llegan los bytes y, al terminar, un `null`.
    fn connect(
        &self,
        master: Box<dyn MasterPty + Send>,
        killer: Option<Box<dyn ChildKiller + Send + Sync>>,
        slave: Option<Box<dyn SlavePty + Send>>,
        on_data: Channel<InvokeResponseBody>,
    ) -> Result<u64, String> {
        let mut reader = master.try_clone_reader().map_err(|e| e.to_string())?;
        let mut writer = master.take_writer().map_err(|e| e.to_string())?;

        // Hilo propio: escribir puede bloquear si el programa no lee, y las teclas deben llegar en orden.
        let (input, pending_input) = mpsc::channel::<String>();
        thread::spawn(move || {
            for text in pending_input {
                if writer.write_all(text.as_bytes()).and_then(|_| writer.flush()).is_err() { break; }
            }
        });

        let id = self.next_id.fetch_add(1, Ordering::SeqCst) + 1;
        let flow = Arc::new(Flow::default());
        let session = Session { master, input, killer, _slave: slave, flow: flow.clone() };
        self.sessions.lock().map_err(|e| e.to_string())?.insert(id, session);

        thread::spawn(move || {
            let mut chunk = vec![0u8; 32 * 1024];
            while let Ok(read) = reader.read(&mut chunk) {
                if read == 0 || on_data.send(InvokeResponseBody::Raw(chunk[..read].to_vec())).is_err() { break; }
                flow.sent(read);
            }
            let _ = on_data.send(InvokeResponseBody::Json("null".to_string()));
        });
        Ok(id)
    }
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize { rows: rows.max(1), cols: cols.max(1), pixel_width: 0, pixel_height: 0 }
}

/// Terminal sin shell para el programa depurado: devuelve su id y la ruta del dispositivo.
#[cfg(unix)]
pub fn open_console(
    state: &TerminalState,
    cols: u16,
    rows: u16,
    on_data: Channel<InvokeResponseBody>,
) -> Result<Option<(u64, String)>, String> {
    let pair = native_pty_system().openpty(size(cols, rows)).map_err(|e| e.to_string())?;
    let Some(tty) = pair.master.tty_name() else { return Ok(None) };
    let id = state.connect(pair.master, None, Some(pair.slave), on_data)?;
    Ok(Some((id, tty.to_string_lossy().to_string())))
}

#[cfg(not(unix))]
pub fn open_console(
    _state: &TerminalState,
    _cols: u16,
    _rows: u16,
    _on_data: Channel<InvokeResponseBody>,
) -> Result<Option<(u64, String)>, String> {
    Ok(None)
}

/// Ejecuta `cmd` en una terminal propia y devuelve su id. Al cerrarla, el programa termina.
pub fn spawn_in_terminal(
    app: &AppHandle,
    cmd: CommandBuilder,
    cols: u16,
    rows: u16,
    on_data: Channel<InvokeResponseBody>,
) -> Result<u64, String> {
    let pair = native_pty_system().openpty(size(cols, rows)).map_err(|e| e.to_string())?;
    let mut child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
    drop(pair.slave);
    let id = app.state::<TerminalState>().connect(pair.master, Some(child.clone_killer()), None, on_data)?;
    let app = app.clone();
    thread::spawn(move || {
        let _ = child.wait();
        // En Windows la lectura solo termina al soltar el PTY.
        app.state::<TerminalState>().close(id);
    });
    Ok(id)
}

/// Abre la shell del usuario en `cwd`.
#[tauri::command]
pub fn terminal_open(
    app: AppHandle,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
    on_data: Channel<InvokeResponseBody>,
) -> Result<u64, String> {
    let mut cmd = CommandBuilder::new_default_prog();
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    if let Some(dir) = cwd.filter(|dir| Path::new(dir).is_dir()) { cmd.cwd(dir); }
    spawn_in_terminal(&app, cmd, cols, rows, on_data).map_err(|e| format!("No se pudo iniciar la shell: {}", e))
}

fn with_session<T>(state: &TerminalState, id: u64, action: impl FnOnce(&Session) -> T) -> Result<T, String> {
    let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
    sessions.get(&id).map(action).ok_or_else(|| "La terminal ya no está abierta".to_string())
}

#[tauri::command]
pub fn terminal_close(state: State<'_, TerminalState>, id: u64) {
    state.close(id);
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
