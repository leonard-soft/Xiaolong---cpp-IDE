use std::env;
use std::path::{Path, PathBuf};
use std::process::Command;

/// En Windows, evita que cada programa abra su propia ventana de consola.
pub fn hide_console(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(cmd, 0x0800_0000);
    cmd
}

/// Primer programa de `names` que está en el PATH.
pub fn find_program(names: &[&str]) -> Option<PathBuf> {
    find_in(names, env::split_paths(&env::var_os("PATH")?))
}

pub fn find_in(names: &[&str], dirs: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    let extensions: &[&str] = if cfg!(windows) { &["exe", "cmd", "bat"] } else { &[""] };
    let dirs: Vec<PathBuf> = dirs.into_iter().collect();
    names.iter().find_map(|name| {
        dirs.iter().find_map(|dir| {
            extensions.iter().map(|ext| dir.join(name).with_extension(ext)).find(|file| file.is_file())
        })
    })
}

/// Python del entorno virtual del proyecto o, si no hay, el del sistema.
pub fn find_python(root: Option<&Path>, file: &Path) -> Result<PathBuf, String> {
    let inside = if cfg!(windows) { "Scripts/python.exe" } else { "bin/python" };
    root.into_iter()
        .chain(file.parent())
        .flat_map(|dir| [dir.join(".venv"), dir.join("venv")])
        .map(|venv| venv.join(inside))
        .find(|python| python.is_file())
        // En Windows `python3` suele ser el acceso directo a la tienda.
        .or_else(|| find_program(if cfg!(windows) { &["python", "py"] } else { &["python3", "python"] }))
        .ok_or_else(|| "No se encontró Python. Instálalo o crea un entorno en .venv".to_string())
}
