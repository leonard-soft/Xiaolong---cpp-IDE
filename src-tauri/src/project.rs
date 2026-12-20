use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Clone, Serialize, Debug)]
pub struct ProjectConfigOut {
    pub kind: String,
    pub name: String,
    pub path: String,
    pub detail: String,
}

/// Archivos de configuración que clangd / CMake / make pueden aprovechar.
const KNOWN_FILES: &[(&str, &str, &str)] = &[
    ("cmake", "CMakeLists.txt", "Proyecto CMake"),
    ("compile-commands", "compile_commands.json", "Base de compilación para clangd"),
    ("makefile", "Makefile", "Build con make"),
    ("clangd", ".clangd", "Configuración de clangd"),
    ("clang-format", ".clang-format", "Estilo de formateo C/C++"),
];

const BUILD_DIRS: &[&str] = &[
    "build",
    "out",
    "cmake-build-debug",
    "cmake-build-release",
    "cmake-build-relwithdebinfo",
];

fn clean_path(path: PathBuf) -> String {
    path.to_string_lossy().replace('\\', "/")
}

/// Busca `compile_commands.json` en la raíz o en una carpeta de build conocida.
pub fn find_compile_commands_dir(root: &Path) -> Option<PathBuf> {
    if root.join("compile_commands.json").is_file() {
        return Some(root.to_path_buf());
    }
    let mut candidates: Vec<PathBuf> = BUILD_DIRS.iter().map(|dir| root.join(dir)).collect();
    if let Ok(entries) = fs::read_dir(root) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() && !candidates.contains(&path) {
                candidates.push(path);
            }
        }
    }
    candidates
        .into_iter()
        .find(|dir| dir.join("compile_commands.json").is_file())
}

#[tauri::command]
pub fn project_detect_config(root: String) -> Result<Vec<ProjectConfigOut>, String> {
    let root_path = Path::new(&root);
    if !root_path.is_dir() {
        return Err("La carpeta indicada no existe".to_string());
    }

    let mut found: Vec<ProjectConfigOut> = Vec::new();
    for (kind, name, detail) in KNOWN_FILES {
        let path = root_path.join(name);
        if path.is_file() {
            found.push(ProjectConfigOut {
                kind: (*kind).to_string(),
                name: (*name).to_string(),
                path: clean_path(path),
                detail: (*detail).to_string(),
            });
        }
    }

    // Variantes habituales de Makefile en la raíz.
    for name in ["makefile", "GNUmakefile"] {
        let path = root_path.join(name);
        if path.is_file() {
            found.push(ProjectConfigOut {
                kind: "makefile".to_string(),
                name: name.to_string(),
                path: clean_path(path),
                detail: "Build con make".to_string(),
            });
        }
    }

    // Si no hay base de compilación en la raíz, la buscamos en build/.
    if !found.iter().any(|item| item.kind == "compile-commands") {
        if let Some(dir) = find_compile_commands_dir(root_path) {
            let path = dir.join("compile_commands.json");
            let relative = path
                .strip_prefix(root_path)
                .map(|p| clean_path(p.to_path_buf()))
                .unwrap_or_else(|_| "compile_commands.json".to_string());
            found.push(ProjectConfigOut {
                kind: "compile-commands".to_string(),
                name: relative,
                path: clean_path(path),
                detail: "Base de compilación para clangd (carpeta de build)".to_string(),
            });
        }
    }

    found.sort_by(|a, b| a.kind.cmp(&b.kind).then(a.name.cmp(&b.name)));
    Ok(found)
}
