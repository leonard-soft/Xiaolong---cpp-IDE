use crate::history;
use serde::Serialize;
use std::fs;
use std::path::Path;
use tauri::AppHandle;

#[derive(Serialize)]
pub struct DirEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
}

#[tauri::command]
pub fn fs_read_file(path: String) -> Result<String, String> {
    fs::read_to_string(&path).map_err(|e| format!("No se pudo leer {}: {}", path, e))
}

#[tauri::command]
pub fn fs_write_file(app: AppHandle, path: String, contents: String) -> Result<(), String> {
    if let Some(parent) = Path::new(&path).parent() {
        fs::create_dir_all(parent).map_err(|e| format!("No se pudo crear directorio: {}", e))?;
    }
    history::keep_previous(&app, &path, &contents);
    fs::write(&path, contents).map_err(|e| format!("No se pudo guardar {}: {}", path, e))
}

#[tauri::command]
pub fn fs_list_dir(path: String) -> Result<Vec<DirEntry>, String> {
    let dir = Path::new(&path);
    let mut entries: Vec<DirEntry> = Vec::new();
    let read = fs::read_dir(dir).map_err(|e| format!("No se pudo listar {}: {}", path, e))?;
    for entry in read {
        let entry = entry.map_err(|e| e.to_string())?;
        let p = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if name == ".git" || name == "node_modules" || name == "target" || name == "dist" || name == ".opencode" || name == "__pycache__" {
            continue;
        }
        let is_dir = p.is_dir();
        entries.push(DirEntry {
            name,
            path: p.to_string_lossy().to_string(),
            is_dir,
        });
    }
    entries.sort_by(|a, b| match (a.is_dir, b.is_dir) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
    });
    Ok(entries)
}

#[tauri::command]
pub fn fs_create_dir(parent: String, name: String) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("El nombre de la carpeta no puede estar vacío".to_string());
    }
    if name == "." || name == ".." || name.contains('/') || name.contains('\\') {
        return Err("El nombre no puede contener separadores de ruta ni ser '.' o '..'".to_string());
    }
    let path = Path::new(&parent).join(name);
    if path.exists() {
        return Err("Ya existe una carpeta o archivo con ese nombre".to_string());
    }
    fs::create_dir(&path).map_err(|e| format!("No se pudo crear la carpeta: {}", e))?;
    Ok(path.to_string_lossy().to_string())
}

#[tauri::command]
pub fn fs_create_file(parent: String, name: String, contents: String) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("El nombre del archivo no puede estar vacío".to_string());
    }
    if name == "." || name == ".." || name.contains('/') || name.contains('\\') {
        return Err("El nombre no puede contener separadores de ruta ni ser '.' o '..'".to_string());
    }
    let path = Path::new(&parent).join(name);
    if path.exists() {
        return Err("Ya existe una carpeta o archivo con ese nombre".to_string());
    }
    fs::write(&path, contents).map_err(|e| format!("No se pudo crear el archivo: {}", e))?;
    Ok(path.to_string_lossy().to_string())
}

#[tauri::command]
pub fn fs_rename(app: AppHandle, from: String, to: String) -> Result<String, String> {
    let from_path = Path::new(&from);
    let to_path = Path::new(&to);
    if !from_path.exists() {
        return Err("No existe el elemento a renombrar".to_string());
    }
    let name = to_path.file_name().and_then(|n| n.to_str()).unwrap_or("").trim();
    if name.is_empty() || name == "." || name == ".." || name.contains('/') || name.contains('\\') {
        return Err("Nombre inválido".to_string());
    }
    if to_path.exists() {
        return Err("Ya existe un elemento con ese nombre".to_string());
    }
    fs::rename(from_path, to_path).map_err(|e| format!("No se pudo renombrar: {}", e))?;
    history::renamed(&app, &from, &to);
    Ok(to_path.to_string_lossy().to_string())
}

#[tauri::command]
pub fn fs_remove(path: String) -> Result<(), String> {
    let p = Path::new(&path);
    if !p.exists() {
        return Err("No existe el elemento".to_string());
    }
    if p.is_dir() {
        fs::remove_dir_all(p).map_err(|e| format!("No se pudo eliminar la carpeta: {}", e))?;
    } else {
        fs::remove_file(p).map_err(|e| format!("No se pudo eliminar el archivo: {}", e))?;
    }
    Ok(())
}
