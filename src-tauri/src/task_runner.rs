use crate::project_settings::{default_task_command, effective_settings, project_settings_load, BuildResult, ProjectSettings};
use serde::Serialize;
use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use tauri::{AppHandle, Emitter};

#[derive(Clone, Serialize, Debug)]
pub struct TaskOutputEvent {
    pub task: String,
    pub stream: String,
    pub line: String,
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

fn pump<R>(
    reader: R,
    task: String,
    stream: &'static str,
    app: AppHandle,
    buffer: Arc<Mutex<String>>,
) -> thread::JoinHandle<()>
where
    R: Read + Send + 'static,
{
    thread::spawn(move || {
        for line in BufReader::new(reader).lines().map_while(Result::ok) {
            let _ = app.emit("task://output", TaskOutputEvent {
                task: task.clone(),
                stream: stream.to_string(),
                line: line.clone(),
            });
            if let Ok(mut text) = buffer.lock() {
                if !text.is_empty() { text.push('\n'); }
                text.push_str(&line);
            }
        }
    })
}

/// Ejecuta una tarea (configure/build/run/test) desde la configuración del proyecto.
/// Si el usuario no definió comando, se genera uno a partir de compilador/flags/targets.
#[tauri::command]
pub fn project_task_run(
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

    let (shell, shell_args) = shell_command(&command);
    let mut child = Command::new(shell)
        .args(shell_args)
        .current_dir(root_path)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("No se pudo iniciar la tarea '{}': {}", task, e))?;

    let stdout = child.stdout.take().ok_or_else(|| "Sin salida estándar".to_string())?;
    let stderr = child.stderr.take().ok_or_else(|| "Sin salida de error".to_string())?;
    let buffer = Arc::new(Mutex::new(String::new()));
    let readers = vec![
        pump(stdout, task.clone(), "stdout", app.clone(), buffer.clone()),
        pump(stderr, task.clone(), "stderr", app, buffer.clone()),
    ];

    let status = child.wait().map_err(|e| e.to_string())?;
    for reader in readers { let _ = reader.join(); }

    let output = buffer.lock().map(|g| g.clone()).unwrap_or_default();
    Ok(BuildResult { ok: status.success(), command, output })
}
