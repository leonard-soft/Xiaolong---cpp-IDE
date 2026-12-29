use crate::lsp::{read_message, write_message};
use crate::project_settings::debug_program;
use crate::terminal::{self, TerminalState};
use crate::tools::{find_node, find_python};
use portable_pty::CommandBuilder;
use serde::Serialize;
use serde_json::Value;
use std::ffi::OsString;
use std::io::{BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};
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

const PYTHON_ADAPTER: &str = include_str!("pydebug.py");
const NODE_ADAPTER: &str = include_str!("jsdebug.cjs");
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

struct Session {
    id: u64,
    input: Box<dyn Write + Send>,
    /// GDB; en Python y JavaScript el propio programa vive en la consola.
    child: Option<Child>,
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
    /// Guarda la sesión y reenvía sus mensajes hasta que termine.
    fn follow(
        &self,
        app: AppHandle,
        input: Box<dyn Write + Send>,
        output: impl Read + Send + 'static,
        child: Option<Child>,
        console: Option<u64>,
        on_message: Channel<Value>,
    ) -> Result<u64, String> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst) + 1;
        *self.session.lock().map_err(|e| e.to_string())? = Some(Session { id, input, child, console });
        thread::spawn(move || {
            let mut reader = BufReader::new(output);
            while let Ok(Some(message)) = read_message(&mut reader) {
                if on_message.send(message).is_err() { break; }
            }
            app.state::<DebugState>().close(&app.state::<TerminalState>(), Some(id));
            let _ = on_message.send(Value::Null);
        });
        Ok(id)
    }

    /// Cierra la sesión `id` (o la que haya, con `None`). GDB mata al programa al terminar.
    pub fn close(&self, terminals: &TerminalState, id: Option<u64>) {
        let session = match self.session.lock() {
            Ok(mut current) if current.as_ref().is_some_and(|s| id.is_none_or(|id| s.id == id)) => current.take(),
            _ => None,
        };
        let Some(mut session) = session else { return };
        if let Some(child) = &mut session.child {
            let _ = child.kill();
            let _ = child.wait();
        }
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

/// Programa y argumentos para depurar un archivo de Python o JavaScript.
fn script_command(root: Option<&Path>, file: &Path, scripts: &Path) -> Result<(OsString, Vec<OsString>), String> {
    match file.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
        "py" => Ok((find_python(root, file)?.into(), vec!["-u".into(), "-c".into(), PYTHON_ADAPTER.into(), file.into()])),
        "js" | "mjs" | "cjs" | "ts" | "mts" | "cts" => {
            let node = find_node(file)?;
            std::fs::create_dir_all(scripts).map_err(|e| e.to_string())?;
            let adapter = scripts.join("jsdebug.cjs");
            std::fs::write(&adapter, NODE_ADAPTER).map_err(|e| e.to_string())?;
            Ok((node.into(), vec!["--require".into(), adapter.into(), file.into()]))
        }
        _ => Err("Este tipo de archivo no se puede depurar".to_string()),
    }
}

/// Espera a que el depurador se conecte y demuestre que es el que se lanzó.
fn accept(listener: &TcpListener, token: &str) -> Result<TcpStream, String> {
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let deadline = Instant::now() + CONNECT_TIMEOUT;
    while Instant::now() < deadline {
        let Ok((stream, _)) = listener.accept() else {
            thread::sleep(Duration::from_millis(20));
            continue;
        };
        stream.set_nonblocking(false).map_err(|e| e.to_string())?;
        stream.set_read_timeout(Some(Duration::from_secs(2))).map_err(|e| e.to_string())?;
        // Byte a byte: lo que siga al código ya son mensajes.
        let mut received = Vec::new();
        for byte in (&stream).bytes().take(token.len() + 1).map_while(Result::ok) { received.push(byte); }
        if received == format!("{token}\n").as_bytes() {
            stream.set_read_timeout(None).map_err(|e| e.to_string())?;
            return Ok(stream);
        }
    }
    Err("el programa no respondió al depurador".to_string())
}

fn random_token() -> String {
    use std::hash::{BuildHasher, RandomState};
    (0..4).map(|n| format!("{:016x}", RandomState::new().hash_one(n))).collect()
}

/// Depura un archivo de Python o JavaScript: corre en su propia consola y se controla por un socket local.
#[tauri::command(async)]
pub fn debug_start_file(
    app: AppHandle,
    state: State<'_, DebugState>,
    terminals: State<'_, TerminalState>,
    root: Option<String>,
    path: String,
    cols: u16,
    rows: u16,
    on_message: Channel<Value>,
    on_console: Channel<InvokeResponseBody>,
) -> Result<DebugStarted, String> {
    let file = Path::new(&path);
    let root = root.as_deref().map(Path::new).filter(|root| file.starts_with(root));
    let scripts = app.path().app_cache_dir().map_err(|e| e.to_string())?;
    let (program, args) = script_command(root, file, &scripts)?;
    state.close(&terminals, None);

    let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|e| e.to_string())?;
    let token = random_token();
    let mut cmd = CommandBuilder::new(&program);
    cmd.args(&args);
    cmd.env("XIAOLONG_PORT", listener.local_addr().map_err(|e| e.to_string())?.port().to_string());
    cmd.env("XIAOLONG_TOKEN", &token);
    cmd.env("TERM", "xterm-256color");
    if let Some(dir) = root.or(file.parent()) { cmd.cwd(dir); }
    let console = terminal::spawn_in_terminal(&app, cmd, cols, rows, on_console)
        .map_err(|e| format!("No se pudo iniciar {}: {}", program.to_string_lossy(), e))?;
    let connected = accept(&listener, &token).and_then(|stream| Ok((stream.try_clone().map_err(|e| e.to_string())?, stream)));
    let (input, output) = match connected {
        Ok(streams) => streams,
        Err(e) => {
            terminals.close(console);
            return Err(e);
        }
    };
    let id = state.follow(app.clone(), Box::new(input), output, None, Some(console), on_message)?;
    Ok(DebugStarted { id, console: Some(console), program: path })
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

    let id = state.follow(app.clone(), Box::new(stdin), stdout, Some(child), console, on_message)?;
    Ok(DebugStarted { id, console, program: program.to_string_lossy().to_string() })
}

#[tauri::command]
pub fn debug_send(state: State<'_, DebugState>, id: u64, message: Value) -> Result<(), String> {
    let mut session = state.session.lock().map_err(|e| e.to_string())?;
    match session.as_mut().filter(|s| s.id == id) {
        Some(session) => write_message(&mut session.input, &message),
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
    use serde_json::json;

    /// Una sesión contra el depurador real de cada lenguaje, sin la interfaz.
    struct Client {
        child: Child,
        stream: TcpStream,
        reader: BufReader<TcpStream>,
        seq: i64,
        events: Vec<Value>,
    }

    impl Client {
        fn start(name: &str, code: &str, breakpoints: Value) -> Self {
            let dir = std::env::temp_dir().join(format!("xiaolong-debug-{}-{name}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            let file = dir.canonicalize().unwrap().join(name);
            // Windows devuelve rutas `\\\\?\\C:\\...`, que el IDE no usa.
            let file = std::path::PathBuf::from(file.to_string_lossy().trim_start_matches(r"\\?\"));
            std::fs::write(&file, code).unwrap();
            let (program, args) = script_command(None, &file, &dir).unwrap();
            let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
            let child = Command::new(program)
                .args(args)
                .env("XIAOLONG_PORT", listener.local_addr().unwrap().port().to_string())
                .env("XIAOLONG_TOKEN", "clave")
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            let stream = accept(&listener, "clave").unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
            let reader = BufReader::new(stream.try_clone().unwrap());
            let mut client = Client { child, stream, reader, seq: 0, events: Vec::new() };
            client.request("initialize", json!({}));
            client.request("launch", json!({}));
            let placed = client.request("setBreakpoints", json!({ "source": { "path": file }, "breakpoints": breakpoints }));
            assert_eq!(placed["breakpoints"].as_array().unwrap().len(), breakpoints.as_array().unwrap().len());
            client.request("configurationDone", json!({}));
            client
        }

        fn request(&mut self, command: &str, arguments: Value) -> Value {
            self.seq += 1;
            write_message(&mut self.stream, &json!({ "seq": self.seq, "type": "request", "command": command, "arguments": arguments })).unwrap();
            loop {
                let message = read_message(&mut self.reader).unwrap().unwrap();
                if message["type"] == "event" { self.events.push(message); continue; }
                assert_eq!(message["request_seq"], self.seq);
                return if message["success"] == true { message["body"].clone() } else { message };
            }
        }

        fn wait(&mut self, event: &str) -> Value {
            loop {
                if let Some(at) = self.events.iter().position(|e| e["event"] == event) { return self.events.remove(at)["body"].clone(); }
                let message = read_message(&mut self.reader).unwrap().unwrap();
                self.events.push(message);
            }
        }

        /// Espera a que se detenga: motivo, función, línea y variables locales.
        fn stopped(&mut self) -> (String, String, u64, Vec<String>) {
            let body = self.wait("stopped");
            let stack = self.request("stackTrace", json!({ "threadId": body["threadId"] }));
            let frame = stack["stackFrames"][0].clone();
            let scopes = self.request("scopes", json!({ "frameId": frame["id"] }));
            let mut variables = Vec::new();
            for scope in scopes["scopes"].as_array().unwrap() {
                let found = self.request("variables", json!({ "variablesReference": scope["variablesReference"] }));
                for v in found["variables"].as_array().unwrap() { variables.push(format!("{}={}", v["name"].as_str().unwrap(), v["value"].as_str().unwrap())); }
            }
            (body["reason"].as_str().unwrap().into(), frame["name"].as_str().unwrap().into(), frame["line"].as_u64().unwrap(), variables)
        }

        fn go(&mut self, command: &str) {
            self.request(command, json!({ "threadId": 1 }));
        }

        fn output(mut self) -> String {
            let mut text = String::new();
            self.child.stdout.take().unwrap().read_to_string(&mut text).unwrap();
            self.child.wait().unwrap();
            text.replace("\r\n", "\n")
        }
    }

    impl Drop for Client {
        fn drop(&mut self) { let _ = self.child.kill(); }
    }

    #[test]
    fn debugs_python() {
        let code = "def doble(n):\n    r = n * 2\n    return r\n\ntotal = 0\nfor i in range(5):\n    total += doble(i)\nprint(total)\n[][1]\n";
        let mut client = Client::start("prueba.py", code, json!([{ "line": 2, "condition": "n == 3" }]));
        let (reason, name, line, variables) = client.stopped();
        assert_eq!((reason.as_str(), name.as_str(), line), ("breakpoint", "doble", 2));
        assert_eq!(variables, ["n=3"]);
        assert_eq!(client.request("evaluate", json!({ "expression": "n + total", "frameId": 0 }))["result"], "9");
        client.go("next");
        assert_eq!(client.stopped().2, 3);
        client.go("stepOut");
        let (reason, name, line, _) = client.stopped();
        assert_eq!((reason.as_str(), name.as_str(), line), ("step", "<module>", 6));
        client.go("next");
        assert_eq!(client.stopped().2, 7);
        client.go("stepIn");
        assert_eq!(client.stopped().1, "doble");
        client.go("continue");
        let (reason, _, line, _) = client.stopped();
        assert_eq!((reason.as_str(), line), ("exception", 9));
        client.go("continue");
        assert_eq!(client.wait("exited")["exitCode"], 1);
        assert_eq!(client.output(), "20\n");
    }

    #[test]
    fn debugs_javascript() {
        let code = "function doble(n) {\n  const r = n * 2;\n  return r;\n}\nlet total = 0;\nfor (let i = 0; i < 5; i++) {\n  total += doble(i);\n}\nconsole.log(total);\nnull.x;\n";
        let typed = code.replace("(n)", "(n: number): number");
        let mut cases = vec![("prueba.cjs", code), ("prueba.mjs", code)];
        // Con un Node.js antiguo, TypeScript no se puede ejecutar.
        if find_node(Path::new("prueba.cts")).is_ok() { cases.push(("prueba.cts", &typed)); }
        for (name, code) in cases {
            let mut client = Client::start(name, code, json!([{ "line": 2, "condition": "n === 3" }]));
            let (reason, function, line, variables) = client.stopped();
            assert_eq!((reason.as_str(), function.as_str(), line), ("breakpoint", "doble", 2));
            assert!(variables.contains(&"n=3".to_string()), "{variables:?}");
            assert_eq!(client.request("evaluate", json!({ "expression": "n * 3", "frameId": 0 }))["result"], "9");
            client.go("next");
            assert_eq!(client.stopped().2, 3);
            client.go("stepOut");
            assert_eq!(client.stopped().2, 6);
            client.go("continue");
            // En un módulo ES, Node captura el error y el programa termina sin detenerse.
            if !name.ends_with("mjs") {
                let (reason, _, line, _) = client.stopped();
                assert_eq!((reason.as_str(), line), ("exception", 10));
                client.go("continue");
            }
            assert_eq!(client.wait("exited")["exitCode"], 1);
            assert_eq!(client.output(), "20\n");
        }
    }

    #[test]
    fn pauses_an_endless_loop() {
        for (name, code) in [("bucle.py", "n = 0\nwhile True:\n    n += 1\n"), ("bucle.js", "let n = 0;\nwhile (true) {\n  n += 1;\n}\n")] {
            let mut client = Client::start(name, code, json!([]));
            thread::sleep(Duration::from_millis(300));
            client.request("pause", json!({}));
            assert_eq!(client.stopped().0, "pause");
        }
    }

    #[test]
    fn reads_gdb_major_version_across_distributions() {
        assert_eq!(gdb_major("GNU gdb (GDB) 18.1\nCopyright"), Some(18));
        assert_eq!(gdb_major("GNU gdb (Ubuntu 15.0.50.20240403-0ubuntu1) 15.0.50.20240403-git"), Some(15));
        assert_eq!(gdb_major("GNU gdb (Fedora Linux) 13.2-3.fc38"), Some(13));
        assert_eq!(gdb_major(""), None);
    }
}
