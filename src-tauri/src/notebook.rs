use crate::task_runner::{signal_tree, take_text};
use crate::tools::{find_python, hide_console};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;
use std::process::{ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};

const KERNEL: &str = include_str!("kernel.py");

struct Kernel {
    pid: u32,
    stdin: Mutex<ChildStdin>,
}

impl Kernel {
    fn send(&self, message: &Value) -> Result<(), String> {
        let mut stdin = self.stdin.lock().map_err(|e| e.to_string())?;
        writeln!(stdin, "{}", message).and_then(|_| stdin.flush()).map_err(|e| e.to_string())
    }
}

/// Un proceso de Python por cuaderno en marcha.
#[derive(Default)]
pub struct NotebookState {
    kernels: Mutex<HashMap<u64, Arc<Kernel>>>,
    next_id: AtomicU64,
}

impl NotebookState {
    fn get(&self, id: u64) -> Result<Arc<Kernel>, String> {
        let kernels = self.kernels.lock().map_err(|e| e.to_string())?;
        kernels.get(&id).cloned().ok_or_else(|| "Python ya no está en marcha en este cuaderno".to_string())
    }

    pub fn kill_all(&self) {
        let Ok(kernels) = self.kernels.lock() else { return };
        for kernel in kernels.values() { signal_tree(kernel.pid, true); }
    }
}

#[derive(Serialize)]
pub struct StartedKernel {
    id: u64,
    python: String,
}

/// Lanza Python para el cuaderno; sus mensajes llegan por `on_message` y terminan con `exit`.
#[tauri::command(async)]
pub fn notebook_start(
    app: AppHandle,
    root: Option<String>,
    path: String,
    on_message: Channel<Value>,
) -> Result<StartedKernel, String> {
    let file = Path::new(&path);
    let python = find_python(root.as_deref().map(Path::new), file)?;
    let mut cmd = Command::new(&python);
    cmd.args(["-u", "-c", KERNEL])
        .env("PYTHONIOENCODING", "utf-8")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(dir) = file.parent() { cmd.current_dir(dir); }
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
    let mut child = hide_console(&mut cmd).spawn().map_err(|e| format!("No se pudo iniciar {}: {}", python.display(), e))?;

    let stdin = child.stdin.take().ok_or("Python sin entrada")?;
    let stdout = child.stdout.take().ok_or("Python sin salida")?;
    let mut stderr = child.stderr.take().ok_or("Python sin salida de errores")?;
    let state = app.state::<NotebookState>();
    let id = state.next_id.fetch_add(1, Ordering::Relaxed);
    state.kernels.lock().map_err(|e| e.to_string())?
        .insert(id, Arc::new(Kernel { pid: child.id(), stdin: Mutex::new(stdin) }));

    let raw_output = on_message.clone();
    thread::spawn(move || {
        let mut chunk = [0u8; 8192];
        let mut pending = Vec::new();
        while let Ok(read) = stderr.read(&mut chunk) {
            if read == 0 { break; }
            pending.extend_from_slice(&chunk[..read]);
            let text = take_text(&mut pending);
            let _ = raw_output.send(json!({
                "type": "output",
                "output": { "output_type": "stream", "name": "stderr", "text": text }
            }));
        }
    });
    thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if let Ok(message) = serde_json::from_str::<Value>(&line) { let _ = on_message.send(message); }
        }
        // Se quita antes de esperar: después su número de proceso puede ser de otro.
        if let Ok(mut kernels) = app.state::<NotebookState>().kernels.lock() { kernels.remove(&id); }
        let _ = child.wait();
        let _ = on_message.send(json!({ "type": "exit" }));
    });
    Ok(StartedKernel { id, python: python.display().to_string() })
}

#[tauri::command(async)]
pub fn notebook_send(state: State<'_, NotebookState>, id: u64, message: Value) -> Result<(), String> {
    state.get(id)?.send(&message)
}

/// Interrumpe la celda en curso sin perder las variables.
#[tauri::command(async)]
pub fn notebook_interrupt(state: State<'_, NotebookState>, id: u64) -> Result<(), String> {
    let kernel = state.get(id)?;
    if cfg!(windows) { return kernel.send(&json!({ "type": "interrupt" })); }
    // La señal al grupo detiene también los programas que lanzó la celda.
    Command::new("kill")
        .args(["-INT", "--", &format!("-{}", kernel.pid)])
        .status()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn notebook_stop(state: State<'_, NotebookState>, id: u64) {
    if let Ok(kernel) = state.get(id) { signal_tree(kernel.pid, true); }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Envía los mensajes a un Python nuevo y devuelve lo que responde.
    fn talk(messages: &[Value]) -> Vec<Value> {
        let mut child = Command::new(find_python(None, Path::new("cuaderno.ipynb")).unwrap())
            .args(["-u", "-c", KERNEL])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let mut stdin = child.stdin.take().unwrap();
        for message in messages { writeln!(stdin, "{}", message).unwrap(); }
        drop(stdin);
        BufReader::new(child.stdout.take().unwrap())
            .lines()
            .map(|line| serde_json::from_str(&line.unwrap()).unwrap())
            .collect()
    }

    fn run(code: &str) -> Value {
        json!({ "type": "run", "code": code })
    }

    #[test]
    fn keeps_variables_between_cells_and_shows_last_value() {
        let replies = talk(&[run("x = 20\nprint('hola')"), run("x + 1")]);
        assert_eq!(replies[1]["output"]["text"], "hola\n");
        assert_eq!(replies[3]["output"]["data"]["text/plain"], "21");
        assert_eq!(replies[4], json!({ "type": "done", "ok": true, "count": 2 }));
    }

    #[test]
    fn reports_errors_with_the_cell_line_and_keeps_running() {
        let replies = talk(&[run("a = 1\n1 / 0"), run("a")]);
        let error = &replies[1]["output"];
        assert_eq!(error["ename"], "ZeroDivisionError");
        let trace = error["traceback"].to_string();
        assert!(trace.contains("<celda 1>\\\", line 2") && trace.contains("1 / 0"), "{trace}");
        assert_eq!(replies[2]["ok"], false);
        assert_eq!(replies[3]["output"]["data"]["text/plain"], "1");
    }

    #[test]
    fn interrupts_a_cell_and_keeps_variables() {
        let mut child = Command::new(find_python(None, Path::new("cuaderno.ipynb")).unwrap())
            .args(["-u", "-c", KERNEL])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let mut stdin = child.stdin.take().unwrap();
        writeln!(stdin, "{}", run("x = 7\nprint('ya', flush=True)\nimport time\ntime.sleep(60)")).unwrap();
        let mut replies = BufReader::new(child.stdout.take().unwrap()).lines().map(|line| serde_json::from_str::<Value>(&line.unwrap()).unwrap());
        assert!(replies.any(|reply| reply["output"]["text"] == "ya\n"));
        thread::sleep(std::time::Duration::from_millis(200));
        let start = std::time::Instant::now();
        writeln!(stdin, "{}", json!({ "type": "interrupt" })).unwrap();
        writeln!(stdin, "{}", run("x")).unwrap();
        assert_eq!(replies.next().unwrap()["output"]["ename"], "KeyboardInterrupt");
        assert!(start.elapsed().as_secs() < 10);
        assert_eq!(replies.nth(1).unwrap()["output"]["data"]["text/plain"], "7");
        let _ = child.kill();
    }

    #[test]
    fn shows_ipython_display_content() {
        let replies = talk(&[run("from IPython.display import display, HTML\ndisplay(HTML('<b>hola</b>'))")]);
        assert_eq!(replies[1]["output"]["data"]["text/html"], "<b>hola</b>");
    }

    #[test]
    fn asks_for_input_and_keeps_subprocess_output_apart() {
        let replies = talk(&[
            run("import os\nos.system('echo {}')\nn = input('n: ')\nn * 2"),
            json!({ "type": "input", "text": "ab" }),
        ]);
        assert_eq!(replies[1], json!({ "type": "input", "prompt": "n: " }));
        assert_eq!(replies[2]["output"]["text"], "n: ab\n");
        assert_eq!(replies[3]["output"]["data"]["text/plain"], "'abab'");
    }

    #[test]
    fn supports_await_shell_commands_and_completion() {
        let replies = talk(&[
            run("import asyncio\nawait asyncio.sleep(0, 'listo')"),
            run("!echo desde la shell"),
            json!({ "type": "complete", "text": "asyncio.slee" }),
        ]);
        assert_eq!(replies[1]["output"]["data"]["text/plain"], "'listo'");
        assert_eq!(replies[3]["output"]["text"], "desde la shell\n");
        assert_eq!(replies[5]["matches"], json!(["asyncio.sleep"]));
    }
}
