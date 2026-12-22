use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};

const MAX_FILES: usize = 20_000;
const MAX_RESULTS: usize = 500;
const MAX_FILE_SIZE: u64 = 2 * 1024 * 1024;
const MAX_PREVIEW: usize = 200;
const IGNORED_DIRS: &[&str] = &["node_modules", "target", "dist", "build", "out", "bin"];

#[derive(Serialize, Debug, PartialEq)]
pub struct SearchMatch {
    pub path: String,
    pub line: u32,
    /// Columna en unidades UTF-16, como las posiciones del editor.
    pub character: u32,
    pub text: String,
}

#[derive(Serialize)]
pub struct SearchResult {
    pub matches: Vec<SearchMatch>,
    pub truncated: bool,
}

fn collect_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    let mut entries: Vec<_> = entries.flatten().collect();
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        if out.len() >= MAX_FILES { return; }
        // file_type no sigue enlaces simbólicos, así que no hay ciclos.
        let Ok(kind) = entry.file_type() else { continue };
        let name = entry.file_name().to_string_lossy().to_string();
        if kind.is_file() {
            out.push(entry.path());
        } else if kind.is_dir()
            && !name.starts_with('.')
            && !name.starts_with("cmake-build-")
            && !IGNORED_DIRS.contains(&name.as_str())
        {
            collect_files(&entry.path(), out);
        }
    }
}

fn fold(c: char, case_sensitive: bool) -> char {
    if case_sensitive { c } else { c.to_lowercase().next().unwrap_or(c) }
}

fn find_in_line(line: &str, needle: &[char], case_sensitive: bool) -> Option<u32> {
    let chars: Vec<char> = line.chars().collect();
    let start = chars
        .windows(needle.len())
        .position(|window| window.iter().zip(needle).all(|(a, b)| fold(*a, case_sensitive) == *b))?;
    Some(chars[..start].iter().map(|c| c.len_utf16() as u32).sum())
}

/// Archivos del proyecto, sin carpetas ocultas ni de build.
#[tauri::command(async)]
pub fn project_list_files(root: String) -> Result<Vec<String>, String> {
    let mut files = Vec::new();
    collect_files(Path::new(&root), &mut files);
    Ok(files.into_iter().map(|path| path.to_string_lossy().to_string()).collect())
}

/// Busca texto literal en los archivos guardados del proyecto (una coincidencia por línea).
#[tauri::command(async)]
pub fn project_search(root: String, query: String, case_sensitive: bool) -> Result<SearchResult, String> {
    let needle: Vec<char> = query.chars().map(|c| fold(c, case_sensitive)).collect();
    let mut matches = Vec::new();
    if needle.is_empty() { return Ok(SearchResult { matches, truncated: false }); }

    let mut files = Vec::new();
    collect_files(Path::new(&root), &mut files);
    for path in files {
        if fs::metadata(&path).map_or(true, |meta| meta.len() > MAX_FILE_SIZE) { continue; }
        let Ok(content) = fs::read_to_string(&path) else { continue };
        for (index, line) in content.lines().enumerate() {
            let Some(character) = find_in_line(line, &needle, case_sensitive) else { continue };
            if matches.len() == MAX_RESULTS { return Ok(SearchResult { matches, truncated: true }); }
            matches.push(SearchMatch {
                path: path.to_string_lossy().to_string(),
                line: index as u32,
                character,
                text: line.trim().chars().take(MAX_PREVIEW).collect(),
            });
        }
    }
    Ok(SearchResult { matches, truncated: false })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_text_with_utf16_columns() {
        let needle: Vec<char> = "año".chars().collect();
        assert_eq!(find_in_line("😀 AÑO", &needle, false), Some(3));
        assert_eq!(find_in_line("😀 AÑO", &needle, true), None);
        assert_eq!(find_in_line("a", &needle, false), None);
    }

    #[test]
    fn searches_project_skipping_build_and_hidden_dirs() {
        let root = std::env::temp_dir().join(format!("cpp-ide-search-{}", std::process::id()));
        for dir in ["src", "build", ".git"] {
            fs::create_dir_all(root.join(dir)).unwrap();
            fs::write(root.join(dir).join("a.cpp"), "int x;\n  int Total = 1;\n").unwrap();
        }
        let root_text = root.to_string_lossy().to_string();
        let found = project_search(root_text.clone(), "total".into(), false).unwrap().matches;
        let files = project_list_files(root_text).unwrap();
        fs::remove_dir_all(&root).unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(found.len(), 1);
        assert_eq!((found[0].line, found[0].character, found[0].text.as_str()), (1, 6, "int Total = 1;"));
    }
}
