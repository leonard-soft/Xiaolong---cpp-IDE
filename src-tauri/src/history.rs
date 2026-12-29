use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

const MAX_VERSIONS: usize = 50;
const MAX_SIZE: u64 = 1024 * 1024;
const MAX_AGE: Duration = Duration::from_secs(60 * 24 * 3600);
/// Guardados tan seguidos cuentan como uno: el autoguardado llenaría el historial.
const MIN_INTERVAL: Duration = Duration::from_secs(60);

#[derive(Serialize, Debug, PartialEq)]
pub struct Version {
    /// Milisegundos desde 1970; también es el nombre del archivo guardado.
    id: u64,
    size: u64,
}

/// FNV-1a: el nombre de la carpeta debe ser el mismo en cada versión del IDE.
fn hash(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3))
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}

/// Las claves no deben quedar copiadas fuera del proyecto.
fn is_private(path: &Path) -> bool {
    let name = path.file_name().unwrap_or_default().to_string_lossy().to_ascii_lowercase();
    name.starts_with(".env") || name.starts_with("id_") || [".pem", ".key", ".p12", ".pfx"].iter().any(|ext| name.ends_with(ext))
}

struct Store(PathBuf);

impl Store {
    fn of(app: &AppHandle) -> Result<Self, String> {
        app.path().app_data_dir().map(|dir| Self(dir.join("history"))).map_err(|e| e.to_string())
    }

    fn folder(&self, path: &str) -> PathBuf {
        self.0.join(format!("{:016x}", hash(&path.replace('\\', "/"))))
    }

    /// De la más reciente a la más antigua.
    fn list(&self, path: &str) -> Vec<Version> {
        let mut versions: Vec<Version> = fs::read_dir(self.folder(path)).into_iter().flatten().flatten()
            .filter_map(|entry| Some(Version { id: entry.file_name().to_str()?.parse().ok()?, size: entry.metadata().ok()?.len() }))
            .collect();
        versions.sort_by_key(|version| std::cmp::Reverse(version.id));
        versions
    }

    /// Guarda `contents` salvo que ya sea la última versión; con `force`, también si hay otra muy reciente.
    fn save(&self, path: &str, contents: &str, force: bool, at: u64) -> std::io::Result<()> {
        if contents.is_empty() || contents.len() as u64 > MAX_SIZE || is_private(Path::new(path)) { return Ok(()); }
        let folder = self.folder(path);
        let versions = self.list(path);
        if let Some(last) = versions.first() {
            if !force && at.saturating_sub(last.id) < MIN_INTERVAL.as_millis() as u64 { return Ok(()); }
            if fs::read(folder.join(last.id.to_string())).is_ok_and(|saved| saved == contents.as_bytes()) { return Ok(()); }
        }
        fs::create_dir_all(&folder)?;
        #[cfg(unix)]
        fs::set_permissions(&self.0, std::os::unix::fs::PermissionsExt::from_mode(0o700))?;
        fs::write(folder.join(at.to_string()), contents)?;
        for (index, version) in versions.iter().enumerate() {
            if index + 1 >= MAX_VERSIONS || at.saturating_sub(version.id) > MAX_AGE.as_millis() as u64 {
                let _ = fs::remove_file(folder.join(version.id.to_string()));
            }
        }
        Ok(())
    }

    fn read(&self, path: &str, id: u64) -> Result<String, String> {
        fs::read_to_string(self.folder(path).join(id.to_string())).map_err(|e| format!("No se pudo leer la versión: {e}"))
    }
}

/// Conserva lo que hay en disco antes de sobrescribirlo. Un fallo aquí nunca impide guardar.
pub fn keep_previous(app: &AppHandle, path: &str, next: &str) {
    let Ok(store) = Store::of(app) else { return };
    if fs::metadata(path).map_or(true, |meta| meta.len() > MAX_SIZE) { return; }
    let Ok(previous) = fs::read_to_string(path) else { return };
    if previous != next { let _ = store.save(path, &previous, false, now()); }
}

/// El historial sigue al archivo cuando cambia de nombre.
pub fn renamed(app: &AppHandle, from: &str, to: &str) {
    let Ok(store) = Store::of(app) else { return };
    let (from, to) = (store.folder(from), store.folder(to));
    if from.is_dir() && !to.exists() { let _ = fs::rename(from, to); }
}

/// Guarda una versión que otro programa, como un agente, acaba de reemplazar.
#[tauri::command(async)]
pub fn history_save(app: AppHandle, path: String, contents: String) -> Result<(), String> {
    Store::of(&app)?.save(&path, &contents, true, now()).map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn history_list(app: AppHandle, path: String) -> Result<Vec<Version>, String> {
    Ok(Store::of(&app)?.list(&path))
}

#[tauri::command(async)]
pub fn history_read(app: AppHandle, path: String, id: u64) -> Result<String, String> {
    Store::of(&app)?.read(&path, id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_versions_without_repeating_and_discards_old_ones() {
        let dir = std::env::temp_dir().join(format!("xiaolong-history-{}", std::process::id()));
        let store = Store(dir.clone());
        let path = "/proyecto/main.cpp";
        let minute = MIN_INTERVAL.as_millis() as u64;
        let start = MAX_AGE.as_millis() as u64;
        let ids = |store: &Store| store.list(path).iter().map(|version| version.id).collect::<Vec<_>>();

        store.save(path, "uno", false, start).unwrap();
        store.save(path, "dos", false, start + 1000).unwrap();
        assert_eq!(ids(&store), [start], "dos guardados seguidos cuentan como uno");
        store.save(path, "dos", true, start + 1000).unwrap();
        store.save(path, "dos", true, start + minute * 2).unwrap();
        assert_eq!(ids(&store), [start + 1000, start], "no se repite la misma versión");
        assert_eq!(store.read(path, start).unwrap(), "uno");

        for n in 0..60 { store.save(path, &n.to_string(), false, start + minute * (3 + n)).unwrap(); }
        assert_eq!(ids(&store).len(), MAX_VERSIONS);
        store.save(path, "última", false, start * 3).unwrap();
        assert_eq!(ids(&store), [start * 3], "las antiguas caducan");

        store.save("/proyecto/.env", "CLAVE=1", true, start).unwrap();
        assert!(store.list("/proyecto/.env").is_empty());
        fs::remove_dir_all(&dir).unwrap();
    }
}
