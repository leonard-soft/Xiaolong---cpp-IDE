use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};

const MAX_FILES: usize = 20_000;
const MAX_RESULTS: usize = 500;
const MAX_FILE_SIZE: u64 = 2 * 1024 * 1024;
const MAX_PREVIEW: usize = 200;
const IGNORED_DIRS: &[&str] = &["node_modules", "target", "dist", "build", "out", "bin", "venv", "__pycache__"];

#[derive(Serialize, Debug, PartialEq)]
pub struct SearchMatch {
    pub path: String,
    pub line: u32,
    /// Columna en unidades UTF-16, como las posiciones del editor.
    pub character: u32,
    pub text: String,
}

#[derive(Serialize)]
pub struct ReplaceResult {
    pub files: usize,
    pub replacements: usize,
    /// Archivos que no se pudieron escribir, con el motivo.
    pub failed: Vec<String>,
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

/// Archivos de texto del proyecto con su contenido.
fn text_files(root: &str) -> impl Iterator<Item = (PathBuf, String)> {
    let mut files = Vec::new();
    collect_files(Path::new(root), &mut files);
    files.into_iter().filter_map(|path| {
        if fs::metadata(&path).ok()?.len() > MAX_FILE_SIZE { return None; }
        let content = fs::read_to_string(&path).ok()?;
        Some((path, content))
    })
}

fn replace_text(content: &str, needle: &[char], replacement: &str, case_sensitive: bool) -> (String, usize) {
    let chars: Vec<char> = content.chars().collect();
    let mut out = String::with_capacity(content.len());
    let (mut index, mut count) = (0, 0);
    while index < chars.len() {
        let matches = chars.len() - index >= needle.len()
            && chars[index..].iter().zip(needle).all(|(a, b)| fold(*a, case_sensitive) == *b);
        if matches {
            out.push_str(replacement);
            index += needle.len();
            count += 1;
        } else {
            out.push(chars[index]);
            index += 1;
        }
    }
    (out, count)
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

    for (path, content) in text_files(&root) {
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

/// Sustituye todas las apariciones en los mismos archivos que recorre `project_search`.
#[tauri::command(async)]
pub fn project_replace(
    root: String,
    query: String,
    replacement: String,
    case_sensitive: bool,
) -> Result<ReplaceResult, String> {
    let needle: Vec<char> = query.chars().map(|c| fold(c, case_sensitive)).collect();
    let mut result = ReplaceResult { files: 0, replacements: 0, failed: Vec::new() };
    if needle.is_empty() { return Ok(result); }
    for (path, content) in text_files(&root) {
        let (updated, count) = replace_text(&content, &needle, &replacement, case_sensitive);
        if count == 0 { continue; }
        match fs::write(&path, updated) {
            Ok(()) => {
                result.files += 1;
                result.replacements += count;
            }
            Err(e) => result.failed.push(format!("{}: {}", path.display(), e)),
        }
    }
    Ok(result)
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
    fn replaces_every_occurrence_keeping_line_endings() {
        let needle: Vec<char> = "aa".chars().collect();
        assert_eq!(replace_text("aaa AA\r\nñ", &needle, "b", false), ("ba b\r\nñ".to_string(), 2));
        assert_eq!(replace_text("AA", &needle, "b", true), ("AA".to_string(), 0));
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
        let files = project_list_files(root_text.clone()).unwrap();
        let replaced = project_replace(root_text, "TOTAL".into(), "suma".into(), false).unwrap();
        let after = |dir: &str| fs::read_to_string(root.join(dir).join("a.cpp")).unwrap();
        assert_eq!((replaced.files, replaced.replacements, replaced.failed.len()), (1, 1, 0));
        assert_eq!(after("src"), "int x;\n  int suma = 1;\n");
        assert!(after("build").contains("Total"));
        fs::remove_dir_all(&root).unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(found.len(), 1);
        assert_eq!((found[0].line, found[0].character, found[0].text.as_str()), (1, 6, "int Total = 1;"));
    }
}
