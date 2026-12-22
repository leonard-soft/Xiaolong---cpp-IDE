use crate::project_settings::{default_task_command, effective_settings, project_settings_load, BuildResult, ProjectSettings};
use crate::tools::{find_program, find_python, hide_console};
use serde::Serialize;
use std::fs;
use std::io::{Read, Write};
use std::path::Path;
use std::process::{ChildStdin, Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

/// Límite de salida conservada por flujo: un bucle infinito que imprime no debe agotar la memoria.
const MAX_STREAM_OUTPUT: usize = 1024 * 1024;
/// Pausa entre lecturas para agrupar escrituras pequeñas en un solo evento.
const OUTPUT_INTERVAL: Duration = Duration::from_millis(50);
const STOP_GRACE: Duration = Duration::from_secs(2);

#[derive(Clone, Serialize, Debug)]
pub struct TaskOutputEvent {
    pub task: String,
    pub stream: String,
    pub text: String,
}

/// Tarea en curso. `stdin` va en su propio candado: una escritura bloqueada no debe impedir detenerla.
#[derive(Default)]
pub struct TaskState {
    pid: Mutex<Option<u32>>,
    stdin: Mutex<Option<ChildStdin>>,
}

impl TaskState {
    /// Mata la tarea en curso, si la hay, junto con sus procesos hijos.
    pub fn kill(&self) {
        self.signal(true);
    }

    fn signal(&self, force: bool) -> bool {
        let Ok(pid) = self.pid.lock() else { return false };
        if let Some(pid) = *pid { signal_tree(pid, force); }
        pid.is_some()
    }
}

#[cfg(unix)]
pub(crate) fn signal_tree(pid: u32, force: bool) {
    let _ = Command::new("kill")
        .args([if force { "-KILL" } else { "-TERM" }, "--", &format!("-{}", pid)])
        .stderr(Stdio::null())
        .status();
}

#[cfg(windows)]
pub(crate) fn signal_tree(pid: u32, _force: bool) {
    let _ = Command::new("taskkill")
        .args(["/T", "/F", "/PID", &pid.to_string()])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

fn shell_quote(value: &str) -> String {
    if cfg!(windows) {
        format!("\"{}\"", value.replace('"', "\\\""))
    } else {
        format!("'{}'", value.replace('\'', "'\\''"))
    }
}

/// Expande marcadores simples en comandos personalizados para que sigan siendo sensibles al perfil.
fn expand_placeholders(template: &str, settings: &ProjectSettings, profile: &str) -> String {
    template
        .replace("${PROFILE}", profile)
        .replace("${BUILD_TYPE}", &settings.build_type)
        .replace("${BUILD_DIR}", &settings.build_dir)
        .replace("${BINARY_DIR}", &settings.binary_dir)
        .replace("${SOURCE_DIR}", &settings.source_dir)
        .replace("${COMPILER}", &settings.compiler)
        .replace("${STANDARD}", &settings.standard)
        .replace("${FLAGS}", &settings.flags.join(" "))
}

fn shell_command(command: &str) -> (&'static str, Vec<String>) {
    if cfg!(windows) {
        ("cmd", vec!["/C".to_string(), command.to_string()])
    } else {
        ("sh", vec!["-c".to_string(), command.to_string()])
    }
}

/// Extrae el texto disponible y deja en `pending` un carácter UTF-8 partido al final de la lectura.
pub(crate) fn take_text(pending: &mut Vec<u8>) -> String {
    let len = pending.len();
    let keep = (1..=len.min(3))
        .find(|n| matches!(
            std::str::from_utf8(&pending[len - n..]),
            Err(e) if e.valid_up_to() == 0 && e.error_len().is_none()
        ))
        .unwrap_or(0);
    let ready: Vec<u8> = pending.drain(..len - keep).collect();
    String::from_utf8_lossy(&ready).into_owned()
}

/// Lee por bloques, no por líneas, para mostrar también los prompts sin salto de línea.
fn pump<R, F>(mut reader: R, emit: F) -> thread::JoinHandle<String>
where
    R: Read + Send + 'static,
    F: Fn(&str) + Send + 'static,
{
    thread::spawn(move || {
        let mut output = String::new();
        let mut pending: Vec<u8> = Vec::new();
        let mut chunk = vec![0u8; 64 * 1024];
        let mut truncated = false;
        loop {
            let read = match reader.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => n,
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            };
            if truncated { continue; }
            pending.extend_from_slice(&chunk[..read]);
            let mut text = take_text(&mut pending);
            if output.len() + text.len() > MAX_STREAM_OUTPUT {
                truncated = true;
                pending.clear();
                let room = MAX_STREAM_OUTPUT.saturating_sub(output.len());
                text.truncate((0..=room).rev().find(|&i| text.is_char_boundary(i)).unwrap_or(0));
                text.push_str("\n[salida truncada: demasiado larga]\n");
            }
            if !text.is_empty() {
                emit(&text);
                output.push_str(&text);
            }
            thread::sleep(OUTPUT_INTERVAL);
        }
        if !pending.is_empty() {
            let text = String::from_utf8_lossy(&pending).into_owned();
            emit(&text);
            output.push_str(&text);
        }
        output
    })
}

fn run_shell<F>(state: &TaskState, root: &Path, command: &str, interactive: bool, emit: F) -> Result<(bool, String), String>
where
    F: Fn(&'static str, &str) + Clone + Send + 'static,
{
    let (shell, shell_args) = shell_command(command);
    let mut cmd = Command::new(shell);
    cmd.args(shell_args).current_dir(root);
    run_command(state, cmd, interactive, emit)
}

/// Lanza el comando en su propio grupo de procesos y espera a que termine.
fn run_command<F>(
    state: &TaskState,
    mut cmd: Command,
    interactive: bool,
    emit: F,
) -> Result<(bool, String), String>
where
    F: Fn(&'static str, &str) + Clone + Send + 'static,
{
    cmd.stdin(if interactive { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut cmd, 0);

    let mut child = {
        let mut pid = state.pid.lock().map_err(|e| e.to_string())?;
        if pid.is_some() { return Err("Ya hay una tarea en ejecución".to_string()); }
        let child = hide_console(&mut cmd).spawn().map_err(|e| e.to_string())?;
        *pid = Some(child.id());
        child
    };
    if let Ok(mut stdin) = state.stdin.lock() { *stdin = child.stdin.take(); }

    let emit_err = emit.clone();
    let stdout = child.stdout.take().map(|r| pump(r, move |text| emit("stdout", text)));
    let stderr = child.stderr.take().map(|r| pump(r, move |text| emit_err("stderr", text)));

    let status = child.wait();
    let mut output = String::new();
    for reader in [stdout, stderr].into_iter().flatten() {
        output.push_str(&reader.join().unwrap_or_default());
    }
    // Tras leer toda la salida: un hijo en segundo plano aún debe poder detenerse.
    if let Ok(mut pid) = state.pid.lock() { *pid = None; }
    if let Ok(mut stdin) = state.stdin.lock() { *stdin = None; }
    Ok((status.map_err(|e| e.to_string())?.success(), output))
}

/// Ejecuta una tarea (configure/build/run/test) desde la configuración del proyecto.
/// Si el usuario no definió comando, se genera uno a partir de compilador/flags/targets.
#[tauri::command]
pub async fn project_task_run(
    app: AppHandle,
    root: String,
    task: String,
    extra_args: Option<Vec<String>>,
) -> Result<BuildResult, String> {
    tauri::async_runtime::spawn_blocking(move || run_task(app, root, task, extra_args))
        .await
        .map_err(|e| e.to_string())?
}

/// Ejecuta un archivo suelto con el intérprete de su lenguaje.
#[tauri::command]
pub async fn project_file_run(app: AppHandle, root: Option<String>, path: String) -> Result<BuildResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let file = Path::new(&path);
        let root = root.as_deref().map(Path::new).filter(|root| file.starts_with(root));
        let extension = file.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
        let (program, args): (_, &[&str]) = match extension.as_str() {
            "py" => (find_python(root, file)?, &["-u"]),
            "js" | "mjs" | "cjs" => (find_program(&["node"]).ok_or("No se encontró Node.js. Instálalo para ejecutar JavaScript")?, &[]),
            _ => return Err(format!("No se puede ejecutar un archivo .{extension}")),
        };
        let mut cmd = Command::new(&program);
        cmd.args(args).arg(file).env("PYTHONIOENCODING", "utf-8");
        if let Some(dir) = root.or(file.parent()) { cmd.current_dir(dir); }
        let events = app.clone();
        let (ok, output) = run_command(&app.state::<TaskState>(), cmd, true, move |stream, text| {
            let _ = events.emit("task://output", TaskOutputEvent {
                task: "file".to_string(),
                stream: stream.to_string(),
                text: text.to_string(),
            });
        })
        .map_err(|e| format!("No se pudo iniciar {}: {}", program.display(), e))?;
        let name = program.file_stem().unwrap_or_default().to_string_lossy();
        Ok(BuildResult { ok, command: format!("{name} {}", file.file_name().unwrap_or_default().to_string_lossy()), output })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Envía texto a la entrada estándar de la tarea en curso; `None` la cierra (EOF).
#[tauri::command]
pub async fn project_task_input(app: AppHandle, text: Option<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<TaskState>();
        let mut stdin = state.stdin.lock().map_err(|e| e.to_string())?;
        match text {
            Some(text) => {
                let pipe = stdin.as_mut().ok_or_else(|| "La tarea no acepta entrada".to_string())?;
                pipe.write_all(text.as_bytes()).and_then(|_| pipe.flush()).map_err(|e| e.to_string())
            }
            None => {
                *stdin = None;
                Ok(())
            }
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Pide a la tarea que termine y la fuerza si no lo hace a tiempo.
#[tauri::command]
pub async fn project_task_stop(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || stop_task(&app.state::<TaskState>()))
        .await
        .map_err(|e| e.to_string())
}

fn stop_task(state: &TaskState) {
    let current = || state.pid.lock().ok().and_then(|pid| *pid);
    let Some(target) = current() else { return };
    state.signal(false);
    let deadline = Instant::now() + STOP_GRACE;
    while Instant::now() < deadline {
        if current() != Some(target) { return; }
        thread::sleep(Duration::from_millis(50));
    }
    if current() == Some(target) { state.signal(true); }
}

fn run_task(
    app: AppHandle,
    root: String,
    task: String,
    extra_args: Option<Vec<String>>,
) -> Result<BuildResult, String> {
    let root_path = Path::new(&root);
    let settings = effective_settings(&project_settings_load(root.clone())?.unwrap_or_default());

    let custom = match task.as_str() {
        "configure" => &settings.tasks.configure.command,
        "build" => &settings.tasks.build.command,
        "run" => &settings.tasks.run.command,
        "test" => &settings.tasks.test.command,
        _ => return Err(format!("Tarea desconocida: {}", task)),
    };

    let mut command = if custom.trim().is_empty() {
        default_task_command(root_path, &settings, &task)?
    } else {
        expand_placeholders(custom.trim(), &settings, &settings.profile)
    };
    if let Some(args) = &extra_args {
        if !args.is_empty() {
            command.push(' ');
            command.push_str(&args.iter().map(|a| shell_quote(a)).collect::<Vec<_>>().join(" "));
        }
    }

    if task == "build" {
        fs::create_dir_all(root_path.join(&settings.binary_dir)).map_err(|e| e.to_string())?;
    }

    let state = app.state::<TaskState>();
    let events = app.clone();
    let name = task.clone();
    let (ok, output) = run_shell(&state, root_path, &command, task == "run", move |stream, text| {
        let _ = events.emit("task://output", TaskOutputEvent {
            task: name.clone(),
            stream: stream.to_string(),
            text: text.to_string(),
        });
    })
    .map_err(|e| format!("No se pudo iniciar la tarea '{}': {}", task, e))?;
    Ok(BuildResult { ok, command, output })
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::sync::Arc;

    type Run = thread::JoinHandle<Result<(bool, String), String>>;

    fn start(command: &'static str) -> (Arc<TaskState>, Arc<Mutex<String>>, Run) {
        let state = Arc::new(TaskState::default());
        let seen = Arc::new(Mutex::new(String::new()));
        let (task_state, sink) = (state.clone(), seen.clone());
        let run = thread::spawn(move || {
            run_shell(&task_state, Path::new("/"), command, true, move |_, text| {
                sink.lock().unwrap().push_str(text);
            })
        });
        (state, seen, run)
    }

    fn wait_for(seen: &Mutex<String>, expected: &str) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !seen.lock().unwrap().contains(expected) {
            assert!(Instant::now() < deadline, "no apareció {:?}", expected);
            thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn shows_prompt_without_newline_and_accepts_input() {
        let (state, seen, run) = start("printf 'n: '; read n; echo \"leido $n\"; cat; echo fin");
        wait_for(&seen, "n: ");
        state.stdin.lock().unwrap().as_mut().unwrap().write_all(b"42\n").unwrap();
        wait_for(&seen, "leido 42");
        *state.stdin.lock().unwrap() = None;
        assert_eq!(run.join().unwrap().unwrap(), (true, "n: leido 42\nfin\n".to_string()));
    }

    #[test]
    fn stops_task_that_ignores_term_including_children() {
        let (state, seen, run) = start("trap '' TERM; (while :; do sleep 0.1; done) & echo listo; wait; while :; do sleep 0.1; done");
        wait_for(&seen, "listo");
        stop_task(&state);
        assert!(!run.join().unwrap().unwrap().0);
        assert!(state.pid.lock().unwrap().is_none());
    }

    #[test]
    fn truncates_endless_output_and_still_stops() {
        let (state, seen, run) = start("yes");
        wait_for(&seen, "salida truncada");
        stop_task(&state);
        assert!(run.join().unwrap().unwrap().1.len() < MAX_STREAM_OUTPUT + 1024);
    }

    #[test]
    fn keeps_split_utf8_characters() {
        let mut pending = "a\u{f1}".as_bytes()[..2].to_vec();
        assert_eq!(take_text(&mut pending), "a");
        pending.push(0xb1);
        assert_eq!(take_text(&mut pending), "\u{f1}");
    }
}
