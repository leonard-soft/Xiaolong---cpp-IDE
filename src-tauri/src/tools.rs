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

/// Node.js para ejecutar o depurar `file`; TypeScript exige una versión que lo entienda sin compilar.
pub fn find_node(file: &Path) -> Result<PathBuf, String> {
    let node = find_program(&["node"]).ok_or("No se encontró Node.js. Instálalo para usar JavaScript y TypeScript")?;
    let typescript = file.extension().and_then(|ext| ext.to_str()).is_some_and(|ext| matches!(ext.to_ascii_lowercase().as_str(), "ts" | "mts" | "cts"));
    if typescript {
        let output = hide_console(Command::new(&node).arg("--version")).output().map_err(|e| format!("No se pudo iniciar Node.js: {e}"))?;
        let version = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if !runs_typescript(&version) { return Err(format!("Node.js {version} no ejecuta TypeScript: hace falta la versión 22.18 o posterior")); }
    }
    Ok(node)
}

/// Sin opciones, desde 22.18 en la rama 22 y desde 23.6 en las siguientes.
fn runs_typescript(version: &str) -> bool {
    let mut parts = version.trim_start_matches('v').split('.').map(|part| part.parse::<u32>().unwrap_or(0));
    let (major, minor) = (parts.next().unwrap_or(0), parts.next().unwrap_or(0));
    major > 23 || (major == 23 && minor >= 6) || (major == 22 && minor >= 18)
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knows_which_node_runs_typescript() {
        for version in ["v22.18.0", "v23.6.1", "v24.0.0", "v26.13.0"] { assert!(runs_typescript(version), "{version}"); }
        for version in ["v20.19.0", "v22.17.1", "v23.5.0", ""] { assert!(!runs_typescript(version), "{version}"); }
    }
}
