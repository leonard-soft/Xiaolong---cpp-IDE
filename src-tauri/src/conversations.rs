use serde::Serialize;
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

const MAX_PER_FOLDER: usize = 30;

/// Datos para la lista; el resto del archivo solo se lee al abrir la conversación.
#[derive(Serialize, Debug, PartialEq)]
pub struct Summary {
    id: String,
    agent: String,
    title: String,
    updated: u64,
}

fn folder(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map(|dir| dir.join("conversations")).map_err(|e| e.to_string())
}

fn file(dir: &Path, id: &str) -> Result<PathBuf, String> {
    let valid = !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
    if valid { Ok(dir.join(format!("{id}.json"))) } else { Err("Conversación no válida".to_string()) }
}

fn read(path: &Path) -> Option<Value> {
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

/// Conversaciones de la carpeta `root`, de la más reciente a la más antigua.
fn list(dir: &Path, root: &str) -> Vec<Summary> {
    let text = |value: &Value, key: &str| value[key].as_str().unwrap_or_default().to_string();
    let mut found: Vec<Summary> = fs::read_dir(dir).into_iter().flatten().flatten()
        .filter_map(|entry| read(&entry.path()))
        .filter(|value| value["root"] == root)
        .map(|value| Summary { id: text(&value, "id"), agent: text(&value, "agent"), title: text(&value, "title"), updated: value["updated"].as_u64().unwrap_or(0) })
        .collect();
    found.sort_by_key(|summary| std::cmp::Reverse(summary.updated));
    found
}

fn save(dir: &Path, conversation: &Value) -> Result<(), String> {
    let path = file(dir, conversation["id"].as_str().unwrap_or_default())?;
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    fs::set_permissions(dir, std::os::unix::fs::PermissionsExt::from_mode(0o700)).map_err(|e| e.to_string())?;
    // Se escribe aparte: un cierre a medias no debe estropear la que ya había.
    let partial = path.with_extension("tmp");
    fs::write(&partial, conversation.to_string()).and_then(|_| fs::rename(&partial, &path)).map_err(|e| e.to_string())?;
    for old in list(dir, conversation["root"].as_str().unwrap_or_default()).iter().skip(MAX_PER_FOLDER) {
        if let Ok(path) = file(dir, &old.id) { let _ = fs::remove_file(path); }
    }
    Ok(())
}

#[tauri::command(async)]
pub fn conversation_list(app: AppHandle, root: String) -> Result<Vec<Summary>, String> {
    Ok(list(&folder(&app)?, &root))
}

#[tauri::command(async)]
pub fn conversation_read(app: AppHandle, id: String) -> Result<Value, String> {
    read(&file(&folder(&app)?, &id)?).ok_or_else(|| "No se pudo leer la conversación".to_string())
}

#[tauri::command(async)]
pub fn conversation_save(app: AppHandle, conversation: Value) -> Result<(), String> {
    save(&folder(&app)?, &conversation)
}

#[tauri::command(async)]
pub fn conversation_delete(app: AppHandle, id: String) -> Result<(), String> {
    fs::remove_file(file(&folder(&app)?, &id)?).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn stores_by_folder_and_keeps_the_most_recent() {
        let dir = std::env::temp_dir().join(format!("xiaolong-conversations-{}", std::process::id()));
        let put = |id: &str, root: &str, updated: u64| save(&dir, &json!({ "id": id, "root": root, "agent": "claude", "title": "Hola", "updated": updated, "turns": [] }));
        for n in 0..=MAX_PER_FOLDER as u64 { put(&format!("a-{n}"), "/uno", n).unwrap(); }
        put("b", "/dos", 1).unwrap();
        let found = list(&dir, "/uno");
        assert_eq!((found.len(), found[0].id.as_str()), (MAX_PER_FOLDER, "a-30"));
        assert!(found.iter().all(|summary| summary.id != "a-0"));
        assert_eq!(list(&dir, "/dos").len(), 1);
        assert!(put("../fuera", "/uno", 1).is_err() && put("", "/uno", 1).is_err());
        fs::remove_dir_all(&dir).unwrap();
    }
}
