use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

pub const CONFIG_JSON: &str = ".cpp-ide.json";
pub const CONFIG_TOML: &str = ".cpp-ide.toml";

fn default_name() -> String { "project".to_string() }
fn default_compiler() -> String { "g++".to_string() }
fn default_standard() -> String { "c++17".to_string() }
fn default_source_dir() -> String { "src".to_string() }
fn default_build_dir() -> String { "build".to_string() }
fn default_binary_dir() -> String { "bin".to_string() }
fn default_build_type() -> String { "Debug".to_string() }
fn default_target_kind() -> String { "executable".to_string() }
fn default_profile_name() -> String { "Debug".to_string() }
fn default_task_id() -> String { "build".to_string() }
fn default_debug_build_type() -> String { "Debug".to_string() }
fn default_release_build_type() -> String { "Release".to_string() }
fn default_debug_flags() -> Vec<String> { vec!["-g".to_string(), "-O0".to_string()] }
fn default_release_flags() -> Vec<String> { vec!["-O2".to_string(), "-DNDEBUG".to_string()] }

/// Comando configurable de una tarea. `command` vacío significa "generar automáticamente".
#[derive(Clone, Serialize, Deserialize, Debug, Default)]
pub struct ProjectTask {
    #[serde(default)]
    pub command: String,
}

#[derive(Clone, Serialize, Deserialize, Debug)]
pub struct ProjectTasks {
    #[serde(default)]
    pub configure: ProjectTask,
    #[serde(default)]
    pub build: ProjectTask,
    #[serde(default)]
    pub run: ProjectTask,
    #[serde(default)]
    pub test: ProjectTask,
    /// Tarea ejecutada por el botón/atajo "tarea por defecto".
    #[serde(default = "default_task_id")]
    pub default_task: String,
}

impl Default for ProjectTasks {
    fn default() -> Self {
        Self {
            configure: ProjectTask::default(),
            build: ProjectTask::default(),
            run: ProjectTask::default(),
            test: ProjectTask::default(),
            default_task: default_task_id(),
        }
    }
}

/// Overrides de un perfil. Los campos vacíos se heredan de la configuración base.
#[derive(Clone, Serialize, Deserialize, Debug, Default)]
pub struct ProjectProfile {
    #[serde(default)]
    pub build_type: String,
    #[serde(default)]
    pub flags: Vec<String>,
    #[serde(default)]
    pub build_dir: String,
    #[serde(default)]
    pub binary_dir: String,
}

#[derive(Clone, Serialize, Deserialize, Debug)]
pub struct ProjectProfiles {
    #[serde(default = "default_debug_profile")]
    pub debug: ProjectProfile,
    #[serde(default = "default_release_profile")]
    pub release: ProjectProfile,
}

fn default_debug_profile() -> ProjectProfile {
    ProjectProfile {
        build_type: default_debug_build_type(),
        flags: default_debug_flags(),
        build_dir: String::new(),
        binary_dir: String::new(),
    }
}

fn default_release_profile() -> ProjectProfile {
    ProjectProfile {
        build_type: default_release_build_type(),
        flags: default_release_flags(),
        build_dir: String::new(),
        binary_dir: String::new(),
    }
}

impl Default for ProjectProfiles {
    fn default() -> Self {
        Self { debug: default_debug_profile(), release: default_release_profile() }
    }
}

#[derive(Clone, Serialize, Deserialize, Debug)]
pub struct ProjectTarget {
    #[serde(default = "default_name")]
    pub name: String,
    #[serde(default)]
    pub sources: Vec<String>,
    #[serde(default = "default_target_kind")]
    pub kind: String,
    #[serde(default)]
    pub output: String,
}

#[derive(Clone, Serialize, Deserialize, Debug)]
pub struct ProjectSettings {
    #[serde(default = "default_name")]
    pub name: String,
    #[serde(default = "default_compiler")]
    pub compiler: String,
    #[serde(default = "default_standard")]
    pub standard: String,
    #[serde(default = "default_build_type")]
    pub build_type: String,
    #[serde(default)]
    pub flags: Vec<String>,
    #[serde(default)]
    pub include_dirs: Vec<String>,
    #[serde(default = "default_source_dir")]
    pub source_dir: String,
    #[serde(default = "default_build_dir")]
    pub build_dir: String,
    #[serde(default = "default_binary_dir")]
    pub binary_dir: String,
    #[serde(default)]
    pub targets: Vec<ProjectTarget>,
    #[serde(default)]
    pub export_compile_commands: bool,
    #[serde(default)]
    pub use_cmake: bool,
    #[serde(default)]
    pub tasks: ProjectTasks,
    /// Perfil activo: "Debug" o "Release" (case-insensitive).
    #[serde(default = "default_profile_name")]
    pub profile: String,
    #[serde(default)]
    pub profiles: ProjectProfiles,
}

impl Default for ProjectSettings {
    fn default() -> Self {
        Self {
            name: default_name(),
            compiler: default_compiler(),
            standard: default_standard(),
            build_type: default_build_type(),
            flags: Vec::new(),
            include_dirs: Vec::new(),
            source_dir: default_source_dir(),
            build_dir: default_build_dir(),
            binary_dir: default_binary_dir(),
            targets: Vec::new(),
            export_compile_commands: true,
            use_cmake: false,
            tasks: ProjectTasks::default(),
            profile: default_profile_name(),
            profiles: ProjectProfiles::default(),
        }
    }
}

/// Devuelve una copia de la configuración con los overrides del perfil activo aplicados.
/// Las flags del perfil se añaden a las globales; las rutas vacías se heredan.
pub fn effective_settings(settings: &ProjectSettings) -> ProjectSettings {
    let mut out = settings.clone();
    let release = settings.profile.eq_ignore_ascii_case("release");
    let profile = if release { &settings.profiles.release } else { &settings.profiles.debug };

    if !profile.build_type.trim().is_empty() {
        out.build_type = profile.build_type.trim().to_string();
    }
    for flag in &profile.flags {
        if !out.flags.contains(flag) { out.flags.push(flag.clone()); }
    }
    if !profile.build_dir.trim().is_empty() {
        out.build_dir = profile.build_dir.trim().to_string();
    }
    if !profile.binary_dir.trim().is_empty() {
        out.binary_dir = profile.binary_dir.trim().to_string();
    }
    out
}

/// Tarea por defecto configurada (con fallback a build).
pub fn default_task(settings: &ProjectSettings) -> String {
    let task = settings.tasks.default_task.trim();
    if ["configure", "build", "run", "test"].iter().any(|t| t.eq_ignore_ascii_case(task)) {
        task.to_ascii_lowercase()
    } else {
        default_task_id()
    }
}


#[derive(Clone, Serialize, Debug)]
pub struct BuildResult {
    pub ok: bool,
    pub command: String,
    pub output: String,
}

#[derive(Clone, Serialize, Debug)]
pub struct CmakeStatus {
    pub exists: bool,
    pub needs_update: bool,
    pub reasons: Vec<String>,
    pub generated: String,
}

fn config_path(root: &Path, format: &str) -> PathBuf {
    if format.eq_ignore_ascii_case("toml") { root.join(CONFIG_TOML) } else { root.join(CONFIG_JSON) }
}

/// Carga `.cpp-ide.json` o `.cpp-ide.toml` de la carpeta raíz.
#[tauri::command]
pub fn project_settings_load(root: String) -> Result<Option<ProjectSettings>, String> {
    let root = Path::new(&root);
    let json_path = root.join(CONFIG_JSON);
    if json_path.is_file() {
        let text = fs::read_to_string(&json_path).map_err(|e| e.to_string())?;
        return serde_json::from_str(&text)
            .map(Some)
            .map_err(|e| format!("{} inválido: {}", CONFIG_JSON, e));
    }
    let toml_path = root.join(CONFIG_TOML);
    if toml_path.is_file() {
        let text = fs::read_to_string(&toml_path).map_err(|e| e.to_string())?;
        return toml::from_str(&text)
            .map(Some)
            .map_err(|e| format!("{} inválido: {}", CONFIG_TOML, e));
    }
    Ok(None)
}

#[tauri::command]
pub fn project_settings_save(root: String, settings: ProjectSettings, format: String) -> Result<String, String> {
    let root = Path::new(&root);
    let path = config_path(root, &format);
    let text = if format.eq_ignore_ascii_case("toml") {
        toml::to_string_pretty(&settings).map_err(|e| e.to_string())?
    } else {
        serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?
    };
    fs::write(&path, text).map_err(|e| format!("No se pudo guardar {}: {}", path.display(), e))?;
    Ok(path.to_string_lossy().replace('\\', "/"))
}

fn cpp_files(dir: &Path, out: &mut Vec<PathBuf>) {
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                if path.file_name().and_then(|n| n.to_str()) == Some("build") { continue; }
                cpp_files(&path, out);
            } else if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
                if ["cpp", "cc", "cxx", "c", "hpp", "hh", "hxx", "h"].contains(&ext.to_lowercase().as_str()) {
                    out.push(path);
                }
            }
        }
    }
}

/// Comparador de comodines mínimo (`*` y `?`) sobre rutas relativas.
fn wildcard_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.replace('\\', "/").chars().collect();
    let t: Vec<char> = text.replace('\\', "/").chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let (mut star, mut mark) = (None, 0usize);
    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = Some(pi);
            pi += 1;
            mark = ti;
        } else if let Some(s) = star {
            pi = s + 1;
            mark += 1;
            ti = mark;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' { pi += 1; }
    pi == p.len()
}

fn resolve_sources(root: &Path, settings: &ProjectSettings, target: &ProjectTarget) -> Vec<PathBuf> {
    let base = root.join(&settings.source_dir);
    let mut all: Vec<PathBuf> = Vec::new();
    cpp_files(&base, &mut all);
    if all.is_empty() { cpp_files(root, &mut all); }

    let mut out: Vec<PathBuf> = Vec::new();
    for entry in &target.sources {
        let direct = root.join(entry);
        if direct.is_file() && !out.contains(&direct) {
            out.push(direct);
            continue;
        }
        let pattern = if entry.contains('/') { entry.clone() } else { format!("**/{}", entry) };
        for file in &all {
            let rel = file.strip_prefix(root).unwrap_or(file).to_string_lossy().replace('\\', "/");
            let plain = file.strip_prefix(&base).unwrap_or(file).to_string_lossy().replace('\\', "/");
            if wildcard_match(&pattern, &rel) || wildcard_match(entry, &plain) {
                if !out.contains(file) { out.push(file.clone()); }
            }
        }
    }
    if out.is_empty() { out = all; }
    out.sort();
    out
}

fn effective_targets(settings: &ProjectSettings) -> Vec<ProjectTarget> {
    if !settings.targets.is_empty() { return settings.targets.clone(); }
    vec![ProjectTarget {
        name: settings.name.clone(),
        sources: vec!["*.cpp".to_string(), "*.cc".to_string()],
        kind: "executable".to_string(),
        output: String::new(),
    }]
}

fn shell_quote(value: &str) -> String {
    if cfg!(windows) {
        format!("\"{}\"", value.replace('"', "\\\""))
    } else {
        format!("'{}'", value.replace('\'', "'\\''"))
    }
}

/// Comando automático de cada tarea cuando no hay uno configurado a mano.
pub fn default_task_command(root: &Path, settings: &ProjectSettings, task: &str) -> Result<String, String> {
    let cmake = settings.use_cmake && root.join("CMakeLists.txt").is_file();
    match task {
        "configure" => {
            if !cmake {
                return Err("No hay CMakeLists.txt; configura el comando de configure".to_string());
            }
            let mut parts = vec![
                "cmake".to_string(),
                "-S".to_string(),
                ".".to_string(),
                "-B".to_string(),
                shell_quote(&settings.build_dir),
                format!("-DCMAKE_BUILD_TYPE={}", settings.build_type),
                format!("-DCMAKE_CXX_COMPILER={}", shell_quote(&settings.compiler)),
            ];
            if settings.export_compile_commands {
                parts.push("-DCMAKE_EXPORT_COMPILE_COMMANDS=ON".to_string());
            }
            Ok(parts.join(" "))
        }
        "build" => {
            if cmake {
                return Ok(format!(
                    "cmake --build {} --config {} --parallel",
                    shell_quote(&settings.build_dir),
                    settings.build_type
                ));
            }
            let mut commands: Vec<String> = Vec::new();
            for target in effective_targets(settings) {
                let sources = resolve_sources(root, settings, &target);
                if sources.is_empty() {
                    return Err(format!("No se encontraron fuentes para '{}'", target.name));
                }
                let binary_name = if target.output.is_empty() { target.name.clone() } else { target.output.clone() };
                let output = root.join(&settings.binary_dir).join(binary_name);
                let mut parts = vec![
                    shell_quote(&settings.compiler),
                    format!("-std={}", shell_quote(&settings.standard)),
                ];
                parts.extend(settings.flags.iter().map(|f| shell_quote(f)));
                for include in &settings.include_dirs {
                    parts.push("-I".to_string());
                    parts.push(shell_quote(root.join(include).to_string_lossy().as_ref()));
                }
                if target.kind == "library" {
                    parts.push("-shared".to_string());
                    if cfg!(target_os = "linux") { parts.push("-fPIC".to_string()); }
                }
                for source in sources {
                    parts.push(shell_quote(source.to_string_lossy().as_ref()));
                }
                parts.push("-o".to_string());
                parts.push(shell_quote(output.to_string_lossy().as_ref()));
                commands.push(parts.join(" "));
            }
            Ok(commands.join(" && "))
        }
        "run" => {
            let target = effective_targets(settings)
                .into_iter()
                .next()
                .ok_or_else(|| "No hay targets configurados".to_string())?;
            let binary = find_binary(root, settings, &target)
                .ok_or_else(|| format!("No se encontró el binario de '{}'. Compila primero.", target.name))?;
            Ok(shell_quote(binary.to_string_lossy().as_ref()))
        }
        "test" => {
            if !cmake {
                return Err("No hay CMakeLists.txt; configura el comando de test".to_string());
            }
            Ok(format!("ctest --test-dir {} --output-on-failure", shell_quote(&settings.build_dir)))
        }
        _ => Err(format!("Tarea desconocida: {}", task)),
    }
}

fn output_string(result: std::process::Output) -> (bool, String) {
    let mut text = String::new();
    text.push_str(&String::from_utf8_lossy(&result.stdout));
    text.push_str(&String::from_utf8_lossy(&result.stderr));
    (result.status.success(), text.trim_end().to_string())
}

fn run_command(mut cmd: Command, label: String) -> Result<BuildResult, String> {
    match cmd.output() {
        Ok(output) => {
            let (ok, text) = output_string(output);
            Ok(BuildResult { ok, command: label, output: text })
        }
        Err(e) => Ok(BuildResult {
            ok: false,
            command: label,
            output: format!("No se pudo ejecutar: {}", e),
        }),
    }
}

#[tauri::command]
pub fn project_build(root: String, target_name: Option<String>) -> Result<BuildResult, String> {
    let root_path = Path::new(&root);
    let settings = effective_settings(&project_settings_load(root.clone())?.unwrap_or_default());
    let targets: Vec<ProjectTarget> = effective_targets(&settings)
        .into_iter()
        .filter(|t| target_name.as_deref().map_or(true, |n| n == t.name))
        .collect();
    if targets.is_empty() {
        return Ok(BuildResult { ok: false, command: String::new(), output: "No hay targets para compilar".to_string() });
    }

    let mut report = String::new();
    let mut all_ok = true;
    let mut label = String::new();

    let cmake_file = root_path.join("CMakeLists.txt");
    if settings.use_cmake && cmake_file.is_file() {
        let build_dir = root_path.join(&settings.build_dir);
        let mut configure = Command::new("cmake");
        configure.arg("-S").arg(root_path).arg("-B").arg(&build_dir)
            .arg(format!("-DCMAKE_BUILD_TYPE={}", settings.build_type))
            .arg(format!("-DCMAKE_CXX_COMPILER={}", settings.compiler));
        if settings.export_compile_commands { configure.arg("-DCMAKE_EXPORT_COMPILE_COMMANDS=ON"); }
        label = format!("cmake -S . -B {}", settings.build_dir);
        let (ok, text) = output_string(configure.output().map_err(|e| e.to_string())?);
        all_ok &= ok;
        report.push_str(&format!("$ {}\n{}\n", label, text));

        let mut build = Command::new("cmake");
        build.arg("--build").arg(&build_dir).arg("--config").arg(&settings.build_type).arg("--parallel");
        let build_label = "cmake --build".to_string();
        let (ok, text) = output_string(build.output().map_err(|e| e.to_string())?);
        all_ok &= ok;
        report.push_str(&format!("$ {}\n{}\n", build_label, text));
    } else {
        for target in &targets {
            let sources = resolve_sources(root_path, &settings, target);
            if sources.is_empty() {
                all_ok = false;
                report.push_str(&format!("No se encontraron fuentes para '{}'\n", target.name));
                continue;
            }
            let binary_name = if target.output.is_empty() { target.name.clone() } else { target.output.clone() };
            let output_path = root_path.join(&settings.binary_dir).join(binary_name);
            if let Some(parent) = output_path.parent() { let _ = fs::create_dir_all(parent); }

            let mut cmd = Command::new(&settings.compiler);
            cmd.arg(format!("-std={}", settings.standard));
            for flag in &settings.flags { cmd.arg(flag); }
            for include in &settings.include_dirs { cmd.arg("-I").arg(root_path.join(include)); }
            if target.kind == "library" { cmd.arg("-shared"); }
            if target.kind == "library" && cfg!(target_os = "linux") { cmd.arg("-fPIC"); }
            for source in &sources { cmd.arg(source); }
            cmd.arg("-o").arg(&output_path);
            label = format!("{} -std={} {} -o {}", settings.compiler, settings.standard, sources.len(), output_path.display());
            let (ok, text) = output_string(cmd.output().map_err(|e| e.to_string())?);
            all_ok &= ok;
            report.push_str(&format!("$ {}\n{}\n", label, text));
        }
    }

    Ok(BuildResult { ok: all_ok, command: label, output: report.trim_end().to_string() })
}

/// Ejecutable ya compilado que debe abrir el depurador.
pub fn debug_program(root: &str) -> Result<PathBuf, String> {
    let settings = effective_settings(&project_settings_load(root.to_string())?.unwrap_or_default());
    let target = effective_targets(&settings)
        .into_iter()
        .find(|t| t.kind == "executable")
        .ok_or_else(|| "El proyecto no tiene ningún target ejecutable".to_string())?;
    find_binary(Path::new(root), &settings, &target)
        .ok_or_else(|| format!("No se encontró el binario de '{}'. Compila primero.", target.name))
}

fn find_binary(root: &Path, settings: &ProjectSettings, target: &ProjectTarget) -> Option<PathBuf> {
    let name = if target.output.is_empty() { target.name.clone() } else { target.output.clone() };
    let mut candidates = vec![
        root.join(&settings.binary_dir).join(&name),
        root.join(&settings.build_dir).join(&settings.binary_dir).join(&name),
        root.join(&settings.build_dir).join("bin").join(&name),
        root.join(&settings.build_dir).join(&name),
    ];
    if settings.use_cmake {
        if let Ok(entries) = fs::read_dir(root.join(&settings.build_dir)) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_file() && path.file_name().and_then(|n| n.to_str()) == Some(name.as_str()) {
                    candidates.push(path);
                }
            }
        }
    }
    candidates.into_iter().find(|p| p.is_file())
}

#[tauri::command]
pub fn project_run(root: String, args: Option<Vec<String>>, target_name: Option<String>) -> Result<BuildResult, String> {
    let root_path = Path::new(&root);
    let settings = effective_settings(&project_settings_load(root.clone())?.unwrap_or_default());
    let target = effective_targets(&settings)
        .into_iter()
        .find(|t| target_name.as_deref().map_or(true, |n| n == t.name))
        .ok_or_else(|| "No existe ese target".to_string())?;
    let binary = find_binary(root_path, &settings, &target)
        .ok_or_else(|| format!("No se encontró el binario de '{}'. Compila primero.", target.name))?;

    let label = format!("{} {}", binary.display(), args.clone().unwrap_or_default().join(" "));
    let mut cmd = Command::new(&binary);
    cmd.current_dir(root_path);
    if let Some(arguments) = args { cmd.args(arguments); }
    run_command(cmd, label.trim().to_string())
}

#[tauri::command(async)]
pub fn project_clean(root: String) -> Result<BuildResult, String> {
    let root_path = Path::new(&root);
    let settings = effective_settings(&project_settings_load(root.clone())?.unwrap_or_default());
    let build_dir = root_path.join(&settings.build_dir);
    let binary_dir = root_path.join(&settings.binary_dir);
    let mut removed: Vec<String> = Vec::new();
    for dir in [&build_dir, &binary_dir] {
        if dir.is_dir() {
            match fs::remove_dir_all(dir) {
                Ok(_) => removed.push(dir.to_string_lossy().replace('\\', "/")),
                Err(e) => return Ok(BuildResult { ok: false, command: "clean".to_string(), output: e.to_string() }),
            }
        }
    }
    Ok(BuildResult {
        ok: true,
        command: "clean".to_string(),
        output: if removed.is_empty() { "No hay artefactos que limpiar".to_string() } else { format!("Eliminado: {}", removed.join(", ")) },
    })
}

fn cmake_lists(settings: &ProjectSettings, targets: &[ProjectTarget]) -> String {
    let mut out = String::new();
    out.push_str("cmake_minimum_required(VERSION 3.16)\n");
    out.push_str(&format!("project({} LANGUAGES CXX)\n\n", settings.name));
    out.push_str(&format!("set(CMAKE_CXX_STANDARD {})\n", settings.standard.replace("c++", "")));
    out.push_str("set(CMAKE_CXX_STANDARD_REQUIRED ON)\n");
    out.push_str("set(CMAKE_CXX_EXTENSIONS OFF)\n\n");
    if settings.export_compile_commands { out.push_str("set(CMAKE_EXPORT_COMPILE_COMMANDS ON)\n\n"); }
    out.push_str("if(NOT CMAKE_BUILD_TYPE)\n");
    out.push_str(&format!("  set(CMAKE_BUILD_TYPE {} CACHE STRING \"\" FORCE)\n", settings.build_type));
    out.push_str("endif()\n\n");
    out.push_str(&format!("set(CMAKE_RUNTIME_OUTPUT_DIRECTORY ${{CMAKE_BINARY_DIR}}/{})\n\n", settings.binary_dir));
    if !settings.flags.is_empty() {
        out.push_str(&format!("add_compile_options({})\n\n", settings.flags.join(" ")));
    }
    for target in targets {
        let var = format!("{}_SOURCES", target.name.to_uppercase().replace('-', "_"));
        out.push_str(&format!(
            "file(GLOB_RECURSE {var} \"${{CMAKE_CURRENT_SOURCE_DIR}}/{dir}/*.cpp\" \"${{CMAKE_CURRENT_SOURCE_DIR}}/{dir}/**/*.cpp\")\n",
            var = var, dir = settings.source_dir
        ));
        out.push_str(&format!(
            "file(GLOB_RECURSE {var}_CC \"${{CMAKE_CURRENT_SOURCE_DIR}}/{dir}/*.cc\" \"${{CMAKE_CURRENT_SOURCE_DIR}}/{dir}/**/*.cc\")\n",
            var = var, dir = settings.source_dir
        ));
        out.push_str(&format!("list(APPEND {} ${{{}_CC}})\n", var, var));
        if target.kind == "library" {
            out.push_str(&format!("add_library({} STATIC ${{{}}})\n", target.name, var));
        } else {
            out.push_str(&format!("add_executable({} ${{{}}})\n", target.name, var));
        }
        if !settings.include_dirs.is_empty() {
            out.push_str(&format!("target_include_directories({} PRIVATE {})\n", target.name, settings.include_dirs.iter().map(|d| format!("${{CMAKE_CURRENT_SOURCE_DIR}}/{d}")).collect::<Vec<_>>().join(" ")));
        }
        out.push('\n');
    }
    out
}

/// Crea CMakeLists.txt (y opcionalmente .clangd / .clang-format / .gitignore) y guarda la configuración.
#[tauri::command]
pub fn project_create_cmake(root: String, settings: ProjectSettings, format: String, extras: Option<Vec<String>>) -> Result<String, String> {
    let root_path = Path::new(&root);
    if !root_path.is_dir() { return Err("La carpeta del proyecto no existe".to_string()); }
    let extras = extras.unwrap_or_default();
    let mut settings = settings;
    settings.use_cmake = true;
    if settings.name.trim().is_empty() { settings.name = default_name(); }
    let effective = effective_settings(&settings);
    if settings.targets.is_empty() {
        settings.targets.push(ProjectTarget {
            name: settings.name.clone(),
            sources: vec!["*.cpp".to_string(), "*.cc".to_string()],
            kind: "executable".to_string(),
            output: String::new(),
        });
    }

    let cmake_path = root_path.join("CMakeLists.txt");
    let targets = effective_targets(&effective);
    fs::write(&cmake_path, cmake_lists(&effective, &targets))
        .map_err(|e| format!("No se pudo crear CMakeLists.txt: {}", e))?;

    if extras.iter().any(|e| e.as_str() == "clangd") {
        let path = root_path.join(".clangd");
        if !path.exists() {
            let text = format!("CompileFlags:\n  CompilationDatabase: {}\n", effective.build_dir);
            fs::write(path, text).map_err(|e| e.to_string())?;
        }
    }
    if extras.iter().any(|e| e.as_str() == "clang-format") {
        let path = root_path.join(".clang-format");
        if !path.exists() {
            fs::write(path, "BasedOnStyle: LLVM\nIndentWidth: 4\nTabWidth: 4\nUseTab: Never\nColumnLimit: 100\n")
                .map_err(|e| e.to_string())?;
        }
    }
    if extras.iter().any(|e| e.as_str() == "gitignore") {
        let path = root_path.join(".gitignore");
        let mut text = fs::read_to_string(&path).unwrap_or_default();
        for dir in [&effective.build_dir, &effective.binary_dir] {
            let line = format!("{}/", dir.trim_end_matches('/'));
            if !text.lines().any(|l| l.trim() == line) {
                if !text.is_empty() && !text.ends_with('\n') { text.push('\n'); }
                text.push_str(&line);
                text.push('\n');
            }
        }
        fs::write(&path, text).map_err(|e| e.to_string())?;
    }

    project_settings_save(root.clone(), settings, format)?;
    Ok(cmake_path.to_string_lossy().replace('\\', "/"))
}

/// Compara el CMakeLists.txt actual con el que generaría la configuración guardada.
#[tauri::command]
pub fn project_cmake_status(root: String) -> Result<CmakeStatus, String> {
    let root_path = Path::new(&root);
    let path = root_path.join("CMakeLists.txt");
    if !path.is_file() {
        return Ok(CmakeStatus { exists: false, needs_update: false, reasons: Vec::new(), generated: String::new() });
    }
    let current = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let settings = effective_settings(&project_settings_load(root)?.unwrap_or_default());
    let generated = cmake_lists(&settings, &effective_targets(&settings));
    let standard = settings.standard.replace("c++", "");
    let mut reasons: Vec<String> = Vec::new();

    if !current.contains(&format!("CMAKE_CXX_STANDARD {}", standard)) {
        reasons.push(format!("Estándar C++ distinto de {}", settings.standard));
    }
    if !current.contains(&format!("CMAKE_BUILD_TYPE {}", settings.build_type)) {
        reasons.push(format!("Tipo de compilación distinto de {}", settings.build_type));
    }
    if settings.export_compile_commands && !current.contains("CMAKE_EXPORT_COMPILE_COMMANDS ON") {
        reasons.push("Falta exportar compile_commands.json".to_string());
    }
    if !current.contains("CMAKE_RUNTIME_OUTPUT_DIRECTORY") {
        reasons.push("Falta configurar el directorio del binario".to_string());
    }
    for flag in &settings.flags {
        if !current.contains(flag) { reasons.push(format!("Falta la flag {}", flag)); }
    }
    for target in &effective_targets(&settings) {
        if !current.contains(&format!("add_executable({} ", target.name)) && !current.contains(&format!("add_library({} ", target.name)) {
            reasons.push(format!("Falta el target '{}'", target.name));
        }
    }
    if !current.contains(&format!("{}/**/*.cpp", settings.source_dir)) {
        reasons.push(format!("Las fuentes no apuntan a '{}'", settings.source_dir));
    }

    let normalize = |text: &str| -> String {
        text.lines().map(|l| l.trim()).filter(|l| !l.is_empty()).collect::<Vec<_>>().join("\n")
    };
    let needs_update = !reasons.is_empty() || normalize(&current) != normalize(&generated);
    if needs_update && reasons.is_empty() {
        reasons.push("El contenido difiere del generado por la configuración guardada".to_string());
    }
    Ok(CmakeStatus { exists: true, needs_update, reasons, generated })
}

/// Regenera CMakeLists.txt desde la configuración (guardando una copia de seguridad).
#[tauri::command]
pub fn project_reconfigure_cmake(
    root: String,
    settings: Option<ProjectSettings>,
    format: String,
) -> Result<String, String> {
    let root_path = Path::new(&root);
    if !root_path.is_dir() { return Err("La carpeta del proyecto no existe".to_string()); }
    let mut settings = match settings {
        Some(value) => value,
        None => project_settings_load(root.clone())?.unwrap_or_default(),
    };
    settings.use_cmake = true;
    if settings.name.trim().is_empty() { settings.name = default_name(); }
    if settings.targets.is_empty() {
        settings.targets.push(ProjectTarget {
            name: settings.name.clone(),
            sources: vec!["*.cpp".to_string(), "*.cc".to_string()],
            kind: "executable".to_string(),
            output: String::new(),
        });
    }
    let effective = effective_settings(&settings);

    let path = root_path.join("CMakeLists.txt");
    if path.is_file() {
        let backup = root_path.join("CMakeLists.txt.bak");
        fs::copy(&path, &backup).map_err(|e| format!("No se pudo hacer copia de seguridad: {}", e))?;
    }
    let targets = effective_targets(&effective);
    fs::write(&path, cmake_lists(&effective, &targets))
        .map_err(|e| format!("No se pudo reconfigurar CMakeLists.txt: {}", e))?;
    project_settings_save(root, settings, format)?;
    Ok(path.to_string_lossy().replace('\\', "/"))
}

/// Crea una carpeta de proyecto con fuentes mínimas y su CMakeLists.txt.
#[tauri::command]
pub fn project_new(
    parent: String,
    name: String,
    settings: ProjectSettings,
    format: String,
    extras: Option<Vec<String>>,
) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty() || name == "." || name == ".." || name.contains('/') || name.contains('\\') {
        return Err("El nombre del proyecto no es válido".to_string());
    }
    let parent_path = Path::new(&parent);
    if !parent_path.is_dir() { return Err("La carpeta de destino no existe".to_string()); }
    let root = parent_path.join(name);
    if root.exists() { return Err(format!("Ya existe '{}' en esa ubicación", name)); }
    fs::create_dir_all(root.join("src")).map_err(|e| e.to_string())?;
    fs::create_dir_all(root.join("include")).map_err(|e| e.to_string())?;

    let main_cpp = format!(
        "#include <iostream>\n\nint main() {{\n    std::cout << \"Hola desde {}!\" << std::endl;\n    return 0;\n}}\n",
        name
    );
    fs::write(root.join("src").join("main.cpp"), main_cpp).map_err(|e| e.to_string())?;

    let mut settings = settings;
    settings.name = name.to_string();
    if settings.targets.is_empty() || settings.targets[0].name.is_empty() {
        settings.targets = vec![ProjectTarget {
            name: name.to_string(),
            sources: vec!["*.cpp".to_string(), "*.cc".to_string()],
            kind: "executable".to_string(),
            output: String::new(),
        }];
    }
    project_create_cmake(root.to_string_lossy().to_string(), settings, format, extras)?;
    Ok(root.to_string_lossy().replace('\\', "/"))
}

/// Devuelve la tarea por defecto configurada para el proyecto.
#[tauri::command]
pub fn project_default_task(root: String) -> Result<String, String> {
    let settings = project_settings_load(root)?.unwrap_or_default();
    Ok(default_task(&settings))
}
