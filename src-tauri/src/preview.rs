use crate::lsp::percent_decode;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use tauri::State;

/// Servidor local para ver páginas: con `file://` no funcionan los módulos de JavaScript ni `fetch`.
#[derive(Default)]
pub struct PreviewState {
    root: Arc<Mutex<PathBuf>>,
    port: Mutex<Option<u16>>,
}

fn content_type(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "json" | "map" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "wasm" => "application/wasm",
        "mp4" => "video/mp4",
        "mp3" => "audio/mpeg",
        "txt" | "md" | "csv" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// Archivo pedido, solo si está dentro de `root` y no es oculto (`.env`, `.git`).
fn resolve(root: &Path, target: &str) -> Option<PathBuf> {
    let decoded = percent_decode(target.split(['?', '#']).next()?);
    let relative = PathBuf::from(decoded.trim_start_matches('/'));
    let visible = relative.components().all(|part| {
        matches!(part, Component::Normal(name) if !name.to_string_lossy().starts_with('.'))
    });
    if !visible { return None; }
    let mut file = root.join(relative);
    if file.is_dir() { file.push("index.html"); }
    let file = file.canonicalize().ok()?;
    (file.is_file() && file.starts_with(root.canonicalize().ok()?)).then_some(file)
}

fn serve(mut stream: TcpStream, root: &Path, port: u16) -> std::io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(5)))?;
    let mut lines = BufReader::new(stream.try_clone()?.take(16 * 1024)).lines();
    let request = lines.next().transpose()?.unwrap_or_default();
    let mut host = String::new();
    for line in lines {
        let line = line?;
        if line.is_empty() { break; }
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("host") { host = value.trim().to_string(); }
        }
    }
    let mut parts = request.split(' ');
    let (method, target) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
    // El nombre del servidor se comprueba para que otra web no pueda leer los archivos.
    let allowed = method == "GET" && (host == format!("127.0.0.1:{port}") || host == format!("localhost:{port}"));
    let found = allowed.then(|| resolve(root, target)).flatten().and_then(|file| Some((content_type(&file), fs::read(&file).ok()?)));
    let (status, kind, body) = match found {
        Some((kind, body)) => ("200 OK", kind, body),
        None => ("404 Not Found", "text/plain; charset=utf-8", "No se encontró el archivo".as_bytes().to_vec()),
    };
    write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n",
        body.len()
    )?;
    stream.write_all(&body)
}

fn start(root: Arc<Mutex<PathBuf>>) -> std::io::Result<u16> {
    let listener = TcpListener::bind(("127.0.0.1", 0))?;
    let port = listener.local_addr()?.port();
    thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let Ok(root) = root.lock().map(|root| root.clone()) else { break };
            thread::spawn(move || { let _ = serve(stream, &root, port); });
        }
    });
    Ok(port)
}

/// Prepara la vista previa de `path` y devuelve su dirección.
#[tauri::command]
pub fn preview_url(state: State<'_, PreviewState>, root: Option<String>, path: String) -> Result<String, String> {
    let file = PathBuf::from(&path);
    let folder = root.map(PathBuf::from).filter(|root| file.starts_with(root))
        .or_else(|| file.parent().map(Path::to_path_buf))
        .ok_or("Archivo sin carpeta")?;
    let relative = file.strip_prefix(&folder).map_err(|e| e.to_string())?.to_string_lossy().replace('\\', "/");
    *state.root.lock().map_err(|e| e.to_string())? = folder;
    let mut port = state.port.lock().map_err(|e| e.to_string())?;
    let port = match *port {
        Some(port) => port,
        None => *port.insert(start(state.root.clone()).map_err(|e| format!("No se pudo abrir la vista previa: {e}"))?),
    };
    Ok(format!("http://127.0.0.1:{port}/{}", crate::lsp::percent_encode(&relative)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serves_only_visible_files_inside_the_folder() {
        let base = std::env::temp_dir().join(format!("xiaolong-preview-{}", std::process::id()));
        let root = base.join("sitio");
        fs::create_dir_all(root.join("sub dir")).unwrap();
        fs::write(base.join("fuera.txt"), "secreto").unwrap();
        fs::write(root.join(".env"), "secreto").unwrap();
        fs::write(root.join("index.html"), "<h1>hola</h1>").unwrap();
        fs::write(root.join("sub dir/app.js"), "1").unwrap();
        let port = start(Arc::new(Mutex::new(root))).unwrap();
        let get = |target: &str, host: &str| {
            let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
            write!(stream, "GET {target} HTTP/1.1\r\nHost: {host}\r\n\r\n").unwrap();
            let mut reply = String::new();
            stream.read_to_string(&mut reply).unwrap();
            reply
        };
        let host = format!("127.0.0.1:{port}");
        assert!(get("/", &host).ends_with("<h1>hola</h1>"));
        assert!(get("/sub%20dir/app.js?v=1", &host).contains("text/javascript"));
        for target in ["/.env", "/../fuera.txt", "/%2e%2e/fuera.txt", "//etc/passwd"] {
            assert!(get(target, &host).starts_with("HTTP/1.1 404"), "{target}");
        }
        assert!(get("/", "otra-web.example").starts_with("HTTP/1.1 404"));
        fs::remove_dir_all(&base).unwrap();
    }
}
