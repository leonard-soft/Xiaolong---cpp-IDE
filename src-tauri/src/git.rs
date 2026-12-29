use crate::github::GithubState;
use serde::Serialize;
use std::io::Write;
use std::path::Path;
use std::process::{Command, Output, Stdio};
use tauri::State;

const MAX_DIFF: usize = 1024 * 1024;

#[derive(Serialize, Debug, PartialEq)]
pub struct GitFile {
    pub path: String,
    /// Ruta anterior si el archivo se renombró.
    pub original: Option<String>,
    /// Letra de estado en el índice y en el árbol de trabajo; `.` = sin cambios, `?` = sin seguimiento.
    pub index: char,
    pub worktree: char,
    pub conflict: bool,
}

#[derive(Serialize, Debug, Default)]
pub struct GitStatus {
    /// Raíz del repositorio; las rutas de `files` son relativas a ella.
    pub root: String,
    /// `None` si HEAD no está en ninguna rama.
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub files: Vec<GitFile>,
}

type Env = [(String, String)];

fn git(root: &str, args: &[&str], input: Option<&str>, env: &Env) -> Result<Output, String> {
    let mut child = Command::new("git")
        .args(args)
        .envs(env.iter().map(|(key, value)| (key, value)))
        .current_dir(root)
        // Las rutas llegan de `git status`: `*` o `:` en un nombre no son patrones.
        .env("GIT_LITERAL_PATHSPECS", "1")
        .env("GIT_OPTIONAL_LOCKS", "0")
        // No hay consola donde responder: las credenciales salen del agente o de un diálogo gráfico.
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("SSH_ASKPASS_REQUIRE", "force")
        .stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("No se pudo ejecutar git: {}. ¿Está instalado?", e))?;
    if let (Some(text), Some(mut stdin)) = (input, child.stdin.take()) {
        let _ = stdin.write_all(text.as_bytes());
    }
    child.wait_with_output().map_err(|e| e.to_string())
}

fn failure(output: &Output) -> String {
    let stderr = String::from_utf8_lossy(&output.stderr);
    let text = if stderr.trim().is_empty() { String::from_utf8_lossy(&output.stdout) } else { stderr };
    text.trim().to_string()
}

fn run(root: &str, args: &[&str]) -> Result<String, String> {
    run_with_env(root, args, &[])
}

fn run_with_env(root: &str, args: &[&str], env: &Env) -> Result<String, String> {
    let output = git(root, args, None, env)?;
    if !output.status.success() { return Err(failure(&output)); }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn run_on_paths(root: &str, args: &[&str], paths: &[String]) -> Result<(), String> {
    if paths.is_empty() { return Ok(()); }
    let mut all: Vec<&str> = args.to_vec();
    all.push("--");
    all.extend(paths.iter().map(String::as_str));
    run(root, &all).map(|_| ())
}

/// Interpreta `git status --porcelain=v2 --branch -z`.
fn parse_status(text: &str) -> GitStatus {
    let mut status = GitStatus::default();
    let mut records = text.split('\0');
    while let Some(record) = records.next() {
        let (kind, rest) = record.split_once(' ').unwrap_or((record, ""));
        // Campos fijos que preceden a la ruta, que puede contener espacios.
        let fields = match kind {
            "#" => {
                let (name, value) = rest.split_once(' ').unwrap_or((rest, ""));
                match name {
                    "branch.head" if value != "(detached)" => status.branch = Some(value.to_string()),
                    "branch.upstream" => status.upstream = Some(value.to_string()),
                    "branch.ab" => {
                        let mut counts = value.split(' ').map(|n| n[1..].parse().unwrap_or(0));
                        status.ahead = counts.next().unwrap_or(0);
                        status.behind = counts.next().unwrap_or(0);
                    }
                    _ => {}
                }
                continue;
            }
            "?" => {
                status.files.push(GitFile {
                    path: rest.to_string(), original: None, index: '.', worktree: '?', conflict: false,
                });
                continue;
            }
            "1" => 7,
            "2" => 8,
            "u" => 9,
            _ => continue,
        };
        let mut state = rest.chars();
        let (index, worktree) = (state.next().unwrap_or('.'), state.next().unwrap_or('.'));
        let Some(path) = rest.splitn(fields + 1, ' ').nth(fields) else { continue };
        status.files.push(GitFile {
            path: path.to_string(),
            original: if kind == "2" { records.next().map(str::to_string) } else { None },
            index,
            worktree,
            conflict: kind == "u",
        });
    }
    status
}

/// Estado del repositorio que contiene `root`, o `None` si no hay ninguno.
#[tauri::command(async)]
pub fn git_status(root: String) -> Result<Option<GitStatus>, String> {
    let top = match run(&root, &["rev-parse", "--show-toplevel"]) {
        Ok(top) => top.trim_end_matches(['\r', '\n']).to_string(),
        Err(_) if !Path::new(&root).ancestors().any(|dir| dir.join(".git").exists()) => {
            // Distingue "no es un repositorio" de "git no está instalado".
            return run(&root, &["--version"]).map(|_| None);
        }
        Err(e) => return Err(e),
    };
    let text = run(&top, &["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"])?;
    Ok(Some(GitStatus { root: top, ..parse_status(&text) }))
}

#[tauri::command(async)]
pub fn git_diff(root: String, path: String, staged: bool, untracked: bool) -> Result<String, String> {
    let mut args = vec!["diff", "--no-color", "--no-ext-diff"];
    if untracked { args.extend(["--no-index", "--", "/dev/null", &path]); }
    else {
        if staged { args.push("--cached"); }
        args.extend(["--", &path]);
    }
    let output = git(&root, &args, None, &[])?;
    // Con --no-index el código 1 solo significa que hay diferencias.
    if !output.status.success() && !(untracked && output.status.code() == Some(1)) {
        return Err(failure(&output));
    }
    let shown = &output.stdout[..output.stdout.len().min(MAX_DIFF)];
    let mut text = String::from_utf8_lossy(shown).into_owned();
    if shown.len() < output.stdout.len() { text.push_str("\n[diff truncado: demasiado largo]\n"); }
    Ok(text)
}

/// Carpeta y nombre de un archivo: así sirve también si está en un submódulo o en otro repositorio.
fn locate(path: &str) -> Result<(String, String), String> {
    let path = Path::new(path);
    let (Some(dir), Some(name)) = (path.parent(), path.file_name()) else { return Err("Ruta no válida".to_string()) };
    Ok((dir.to_string_lossy().into_owned(), name.to_string_lossy().into_owned()))
}

/// Contenido preparado de un archivo, con el que se comparan sus cambios; `None` si Git no lo sigue o tiene conflictos.
#[tauri::command(async)]
pub fn git_base(path: String) -> Result<Option<String>, String> {
    let (dir, name) = locate(&path)?;
    let output = git(&dir, &["cat-file", "blob", &format!(":./{name}")], None, &[])?;
    let usable = output.status.success() && output.stdout.len() <= MAX_DIFF && !output.stdout.contains(&0);
    Ok(usable.then(|| String::from_utf8_lossy(&output.stdout).into_owned()))
}

#[derive(Serialize, Debug, PartialEq, Default)]
pub struct Blame {
    author: String,
    /// Segundos desde 1970.
    time: u64,
    summary: String,
    commit: String,
}

/// Autor de una línea de `contents`, que puede tener cambios sin guardar; `None` si aún no está en ningún commit.
#[tauri::command(async)]
pub fn git_blame(path: String, contents: String, line: u32) -> Result<Option<Blame>, String> {
    let (dir, name) = locate(&path)?;
    let range = format!("{line},{line}");
    let output = git(&dir, &["blame", "--porcelain", "-L", &range, "--contents", "-", "--", &name], Some(&contents), &[])?;
    if !output.status.success() { return Err(failure(&output)); }
    Ok(parse_blame(&String::from_utf8_lossy(&output.stdout)))
}

fn parse_blame(text: &str) -> Option<Blame> {
    let commit = text.split_whitespace().next()?;
    if commit.bytes().all(|b| b == b'0') { return None; }
    let field = |name: &str| text.lines().find_map(|line| line.strip_prefix(name)).unwrap_or_default().to_string();
    Some(Blame { author: field("author "), time: field("author-time ").parse().unwrap_or(0), summary: field("summary "), commit: commit.chars().take(8).collect() })
}

#[tauri::command(async)]
pub fn git_stage(root: String, paths: Vec<String>) -> Result<(), String> {
    run_on_paths(&root, &["add", "-A"], &paths)
}

#[tauri::command(async)]
pub fn git_unstage(root: String, paths: Vec<String>) -> Result<(), String> {
    run_on_paths(&root, &["reset", "-q"], &paths)
}

/// Descarta los cambios no preparados; un archivo sin seguimiento se borra del disco.
#[tauri::command(async)]
pub fn git_discard(root: String, path: String, untracked: bool) -> Result<(), String> {
    let args: &[&str] = if untracked { &["clean", "-f", "-q"] } else { &["restore"] };
    run_on_paths(&root, args, &[path])
}

#[tauri::command(async)]
pub fn git_commit(root: String, message: String) -> Result<(), String> {
    if message.trim().is_empty() { return Err("Escribe un mensaje para el commit".to_string()); }
    let output = git(&root, &["commit", "-q", "-F", "-"], Some(&message), &[])?;
    if output.status.success() { Ok(()) } else { Err(failure(&output)) }
}

/// Ramas locales y, después, las remotas que aún no existen en local.
#[tauri::command(async)]
pub fn git_branches(root: String) -> Result<Vec<String>, String> {
    let mut branches: Vec<String> = Vec::new();
    for args in [
        ["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"],
        ["for-each-ref", "--format=%(refname:lstrip=3)", "refs/remotes"],
    ] {
        for name in run(&root, &args)?.lines() {
            if name != "HEAD" && !branches.iter().any(|b| b == name) { branches.push(name.to_string()); }
        }
    }
    Ok(branches)
}

#[tauri::command(async)]
pub fn git_switch(root: String, branch: String, create: bool) -> Result<(), String> {
    let branch = branch.trim();
    if branch.is_empty() || branch.starts_with('-') { return Err("Nombre de rama no válido".to_string()); }
    let args: &[&str] = if create { &["switch", "-q", "-c", branch] } else { &["switch", "-q", branch] };
    run(&root, args).map(|_| ())
}

#[tauri::command(async)]
pub fn git_push(github: State<'_, GithubState>, root: String, has_upstream: bool) -> Result<(), String> {
    push(&root, has_upstream, &github.git_env())
}

fn push(root: &str, has_upstream: bool, env: &Env) -> Result<(), String> {
    if has_upstream { return run_with_env(root, &["push"], env).map(|_| ()); }
    let remotes = run(root, &["remote"])?;
    let remote = remotes
        .lines()
        .find(|name| *name == "origin")
        .or_else(|| remotes.lines().next())
        .ok_or_else(|| "El repositorio no tiene un remoto. Añade uno con: git remote add origin <url>".to_string())?;
    run_with_env(root, &["push", "-u", remote, "HEAD"], env).map(|_| ())
}

#[tauri::command(async)]
pub fn git_pull(github: State<'_, GithubState>, root: String) -> Result<(), String> {
    run_with_env(&root, &["pull", "--ff-only"], &github.git_env()).map(|_| ())
}

/// Clona `url` en una carpeta nueva dentro de `parent` y devuelve su ruta.
#[tauri::command(async)]
pub fn git_clone(github: State<'_, GithubState>, url: String, parent: String) -> Result<String, String> {
    clone(&url, &parent, &github.git_env())
}

fn clone(url: &str, parent: &str, env: &Env) -> Result<String, String> {
    let name = url.trim_end_matches('/').rsplit(['/', ':']).next().unwrap_or("").trim_end_matches(".git");
    if name.is_empty() || name == "." || name == ".." { return Err("La dirección del repositorio no es válida".to_string()); }
    let target = Path::new(parent).join(name);
    if target.exists() { return Err(format!("Ya existe la carpeta '{}'", target.display())); }
    run_with_env(parent, &["clone", "-q", "--", url, name], env)?;
    Ok(target.to_string_lossy().to_string())
}

#[tauri::command(async)]
pub fn git_init(root: String) -> Result<(), String> {
    run(&root, &["init", "-q"]).map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn parses_branch_renames_conflicts_and_spaces() {
        let status = parse_status(concat!(
            "# branch.oid abc\0# branch.head main\0# branch.upstream origin/main\0# branch.ab +5 -2\0",
            "1 .M N... 100644 100644 100644 aaa bbb src/mi archivo.cpp\0",
            "2 R. N... 100644 100644 100644 aaa bbb R100 nuevo.cpp\0viejo nombre.cpp\0",
            "u UU N... 100644 100644 100644 100644 a b c choque.cpp\0? otro.txt\0",
        ));
        assert_eq!((status.branch.as_deref(), status.upstream.as_deref()), (Some("main"), Some("origin/main")));
        assert_eq!((status.ahead, status.behind), (5, 2));
        let paths: Vec<_> = status.files.iter().map(|f| (f.path.as_str(), f.index, f.worktree, f.conflict)).collect();
        assert_eq!(paths, [
            ("src/mi archivo.cpp", '.', 'M', false),
            ("nuevo.cpp", 'R', '.', false),
            ("choque.cpp", 'U', 'U', true),
            ("otro.txt", '.', '?', false),
        ]);
        assert_eq!(status.files[1].original.as_deref(), Some("viejo nombre.cpp"));
    }

    #[test]
    fn full_flow_against_a_real_repository() {
        let base = std::env::temp_dir().join(format!("cpp-ide-git-{}", std::process::id()));
        let (work, remote) = (base.join("work"), base.join("remote.git"));
        fs::create_dir_all(work.join("sub")).unwrap();
        fs::create_dir_all(&remote).unwrap();
        let root = work.to_string_lossy().to_string();
        assert!(git_status(root.clone()).unwrap().is_none());

        run(&remote.to_string_lossy(), &["init", "-q", "--bare"]).unwrap();
        git_init(root.clone()).unwrap();
        for (key, value) in [("user.name", "Test"), ("user.email", "test@example.com"), ("commit.gpgsign", "false")] {
            run(&root, &["config", key, value]).unwrap();
        }
        let file = "a[b].txt".to_string();
        fs::write(work.join(&file), "uno\n").unwrap();
        fs::write(work.join("ab.txt"), "otro\n").unwrap();

        // `[b]` es literal y no un patrón: solo se prepara ese archivo, también antes del primer commit.
        git_stage(root.clone(), vec![file.clone()]).unwrap();
        git_unstage(root.clone(), vec![file.clone()]).unwrap();
        git_stage(root.clone(), vec![file.clone()]).unwrap();
        let status = git_status(work.join("sub").to_string_lossy().to_string()).unwrap().unwrap();
        let staged: Vec<_> = status.files.iter().filter(|f| f.index == 'A').map(|f| &f.path).collect();
        assert_eq!(staged, [&file]);
        assert!(git_diff(root.clone(), "ab.txt".into(), false, true).unwrap().contains("+otro"));
        assert!(git_diff(root.clone(), file.clone(), true, false).unwrap().contains("+uno"));

        git_commit(root.clone(), "feat: añade \"a\"\n\ncuerpo".into()).unwrap();
        assert!(push(&root, false, &[]).unwrap_err().contains("remoto"));
        run(&root, &["remote", "add", "origin", &remote.to_string_lossy()]).unwrap();
        push(&root, false, &[]).unwrap();
        let copies = base.join("copias");
        fs::create_dir_all(&copies).unwrap();
        let (url, copies) = (remote.to_string_lossy().to_string(), copies.to_string_lossy().to_string());
        assert!(Path::new(&clone(&url, &copies, &[]).unwrap()).join(&file).is_file());
        assert!(clone(&url, &copies, &[]).unwrap_err().contains("Ya existe"));
        assert!(git_status(root.clone()).unwrap().unwrap().upstream.is_some());

        let path = work.join(&file).to_string_lossy().to_string();
        assert_eq!(git_base(path.clone()).unwrap().as_deref(), Some("uno\n"));
        assert_eq!(git_base(work.join("ab.txt").to_string_lossy().to_string()).unwrap(), None);
        let blame = git_blame(path.clone(), "nueva\nuno\n".into(), 2).unwrap().unwrap();
        assert_eq!((blame.author.as_str(), blame.summary.as_str()), ("Test", "feat: añade \"a\""));
        assert_eq!(git_blame(path, "nueva\nuno\n".into(), 1).unwrap(), None);

        fs::write(work.join(&file), "dos\n").unwrap();
        git_discard(root.clone(), file.clone(), false).unwrap();
        assert_eq!(fs::read_to_string(work.join(&file)).unwrap().trim_end(), "uno");
        git_discard(root.clone(), "ab.txt".into(), true).unwrap();
        assert!(!work.join("ab.txt").exists());

        git_switch(root.clone(), "nueva".into(), true).unwrap();
        assert_eq!(git_status(root.clone()).unwrap().unwrap().branch.as_deref(), Some("nueva"));
        assert_eq!(git_branches(root.clone()).unwrap().len(), 2);
        assert!(git_switch(root, "--orphan".into(), false).is_err());
        fs::remove_dir_all(&base).unwrap();
    }
}
