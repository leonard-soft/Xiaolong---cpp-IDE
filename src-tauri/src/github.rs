use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

/// Client ID (público) de la OAuth App del proyecto, con "Device Flow" activado.
/// Vacío: solo se puede entrar con un token.
const CLIENT_ID: &str = "";
/// `workflow` hace falta para subir cambios en `.github/workflows`.
const SCOPES: &str = "repo workflow";
const WEB: &str = "https://github.com";
const API: &str = "https://api.github.com";
const KEYRING_SERVICE: &str = "com.archwaifu.cppide";
const CANCELLED: &str = "Conexión cancelada";

#[derive(Clone, Serialize, Deserialize)]
struct Account {
    login: String,
    token: String,
}

#[derive(Default)]
pub struct GithubState {
    /// `None` hasta que se lee el llavero por primera vez.
    account: Mutex<Option<Option<Account>>>,
    /// Cambia al empezar o cancelar un inicio de sesión: invalida el anterior.
    attempt: AtomicU64,
}

#[derive(Serialize)]
pub struct Session {
    login: Option<String>,
    /// Si se puede entrar con el navegador.
    device_flow: bool,
    /// Falso si no hay llavero: la sesión se pierde al cerrar el IDE.
    saved: bool,
}

#[derive(Serialize)]
pub struct DeviceCode {
    attempt: u64,
    user_code: String,
    device_code: String,
    interval: u64,
    expires_in: u64,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Repo {
    name: String,
    private: bool,
    clone_url: String,
}

fn keyring_entry() -> Result<keyring::Entry, keyring::Error> {
    keyring::Entry::new(KEYRING_SERVICE, "github")
}

impl GithubState {
    fn account(&self) -> Option<Account> {
        let mut account = self.account.lock().ok()?;
        account
            .get_or_insert_with(|| {
                let text = keyring_entry().and_then(|entry| entry.get_password()).ok()?;
                serde_json::from_str(&text).ok()
            })
            .clone()
    }

    /// Devuelve si la cuenta quedó guardada en el llavero.
    fn sign_in(&self, account: Account) -> bool {
        let saved = serde_json::to_string(&account)
            .is_ok_and(|text| keyring_entry().and_then(|entry| entry.set_password(&text)).is_ok());
        if let Ok(mut current) = self.account.lock() { *current = Some(Some(account)); }
        saved
    }

    /// Entorno con el que `git` usa esta cuenta en github.com, también para remotos SSH.
    /// El token va en una variable y no en los argumentos, que son visibles para otros procesos.
    pub fn git_env(&self) -> Vec<(String, String)> {
        self.account().map(|account| git_env(&account.token)).unwrap_or_default()
    }
}

fn git_env(token: &str) -> Vec<(String, String)> {
    let config = [
        // El valor vacío descarta los demás gestores de credenciales para este host.
        ("credential.https://github.com.helper", ""),
        (
            "credential.https://github.com.helper",
            "!f() { test \"$1\" = get && echo username=x-access-token && echo \"password=$CPP_IDE_GITHUB_TOKEN\"; }; f",
        ),
        ("url.https://github.com/.insteadOf", "git@github.com:"),
        ("url.https://github.com/.insteadOf", "ssh://git@github.com/"),
    ];
    let mut env = vec![
        ("CPP_IDE_GITHUB_TOKEN".to_string(), token.to_string()),
        ("GIT_CONFIG_COUNT".to_string(), config.len().to_string()),
    ];
    for (i, (key, value)) in config.iter().enumerate() {
        env.push((format!("GIT_CONFIG_KEY_{}", i), key.to_string()));
        env.push((format!("GIT_CONFIG_VALUE_{}", i), value.to_string()));
    }
    env
}

fn agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .http_status_as_error(false)
        .timeout_global(Some(Duration::from_secs(20)))
        .user_agent("cpp-ide")
        .build()
        .into()
}

fn offline(error: ureq::Error) -> String {
    format!("No se pudo conectar con GitHub: {}", error)
}

fn post_form(url: &str, form: &[(&str, &str)]) -> Result<Value, String> {
    let mut response = agent()
        .post(url)
        .header("Accept", "application/json")
        .send_form(form.iter().copied())
        .map_err(offline)?;
    response.body_mut().read_json().map_err(offline)
}

fn get(url: &str, token: &str) -> Result<Value, String> {
    let mut response = agent()
        .get(url)
        .header("Accept", "application/vnd.github+json")
        .header("Authorization", &format!("Bearer {}", token))
        .call()
        .map_err(offline)?;
    match response.status().as_u16() {
        200 => response.body_mut().read_json().map_err(offline),
        401 => Err("GitHub no acepta estas credenciales: caducaron o se revocaron. Vuelve a conectarte".to_string()),
        status => Err(format!("GitHub respondió con el error {}", status)),
    }
}

fn fetch_account(api: &str, token: &str) -> Result<Account, String> {
    let user = get(&format!("{}/user", api), token)?;
    let login = user["login"].as_str().ok_or("GitHub no devolvió el usuario")?;
    Ok(Account { login: login.to_string(), token: token.to_string() })
}

fn oauth_error(response: &Value) -> String {
    match response["error"].as_str().unwrap_or_default() {
        "access_denied" => "Rechazaste el acceso en GitHub".to_string(),
        "expired_token" => "El código caducó. Vuelve a intentarlo".to_string(),
        "device_flow_disabled" => "La OAuth App no tiene activado \"Device Flow\"".to_string(),
        "incorrect_client_credentials" | "Not Found" => "El Client ID de la OAuth App no es válido".to_string(),
        other => response["error_description"].as_str().unwrap_or(if other.is_empty() { "Respuesta inesperada de GitHub" } else { other }).to_string(),
    }
}

/// Pregunta a GitHub hasta que el usuario acepta, rechaza, caduca el código o se cancela.
fn wait_for_token(web: &str, device_code: &str, mut interval: Duration, expires: Duration, cancelled: impl Fn() -> bool) -> Result<String, String> {
    let deadline = Instant::now() + expires;
    loop {
        let next = Instant::now() + interval;
        while Instant::now() < next {
            if cancelled() { return Err(CANCELLED.to_string()); }
            thread::sleep(Duration::from_millis(100).min(interval));
        }
        if Instant::now() >= deadline { return Err("El código caducó. Vuelve a intentarlo".to_string()); }
        let response = match post_form(&format!("{}/login/oauth/access_token", web), &[
            ("client_id", CLIENT_ID),
            ("device_code", device_code),
            ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
        ]) {
            Ok(response) => response,
            // Un corte de red momentáneo no obliga a empezar de nuevo.
            Err(_) => continue,
        };
        if let Some(token) = response["access_token"].as_str() { return Ok(token.to_string()); }
        match response["error"].as_str() {
            Some("authorization_pending") => {}
            Some("slow_down") => interval += Duration::from_secs(5),
            _ => return Err(oauth_error(&response)),
        }
    }
}

fn parse_repos(list: &Value) -> Vec<Repo> {
    list.as_array()
        .into_iter()
        .flatten()
        .filter_map(|repo| {
            Some(Repo {
                name: repo["full_name"].as_str()?.to_string(),
                private: repo["private"].as_bool().unwrap_or(false),
                clone_url: repo["clone_url"].as_str()?.to_string(),
            })
        })
        .collect()
}

/// Red y llavero pueden tardar: fuera de los hilos que atienden al resto de comandos.
async fn blocking<T: Send + 'static>(task: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(task).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn github_session(app: AppHandle) -> Result<Session, String> {
    let account = blocking(move || app.state::<GithubState>().account()).await?;
    Ok(Session { login: account.map(|a| a.login), device_flow: !CLIENT_ID.is_empty(), saved: true })
}

#[tauri::command]
pub async fn github_device_start(app: AppHandle) -> Result<DeviceCode, String> {
    let attempt = app.state::<GithubState>().attempt.fetch_add(1, Ordering::SeqCst) + 1;
    let response = blocking(|| post_form(&format!("{}/login/device/code", WEB), &[("client_id", CLIENT_ID), ("scope", SCOPES)])).await??;
    match (response["device_code"].as_str(), response["user_code"].as_str()) {
        (Some(device_code), Some(user_code)) => Ok(DeviceCode {
            attempt,
            user_code: user_code.to_string(),
            device_code: device_code.to_string(),
            interval: response["interval"].as_u64().unwrap_or(5),
            expires_in: response["expires_in"].as_u64().unwrap_or(900),
        }),
        _ => Err(oauth_error(&response)),
    }
}

/// Termina cuando el usuario acepta en el navegador o el intento se cancela.
#[tauri::command]
pub async fn github_device_wait(app: AppHandle, attempt: u64, device_code: String, interval: u64, expires_in: u64) -> Result<Session, String> {
    blocking(move || {
        let state = app.state::<GithubState>();
        let cancelled = || state.attempt.load(Ordering::SeqCst) != attempt;
        let token = wait_for_token(WEB, &device_code, Duration::from_secs(interval.max(1)), Duration::from_secs(expires_in), cancelled)?;
        let account = fetch_account(API, &token)?;
        if cancelled() { return Err(CANCELLED.to_string()); }
        let login = account.login.clone();
        Ok(Session { login: Some(login), device_flow: true, saved: state.sign_in(account) })
    })
    .await?
}

#[tauri::command]
pub fn github_device_cancel(app: AppHandle) {
    app.state::<GithubState>().attempt.fetch_add(1, Ordering::SeqCst);
}

#[tauri::command]
pub async fn github_use_token(app: AppHandle, token: String) -> Result<Session, String> {
    blocking(move || {
        let token = token.trim();
        if token.is_empty() || !token.chars().all(|c| c.is_ascii_graphic()) { return Err("El token no es válido".to_string()); }
        let account = fetch_account(API, token)?;
        let login = account.login.clone();
        Ok(Session { login: Some(login), device_flow: !CLIENT_ID.is_empty(), saved: app.state::<GithubState>().sign_in(account) })
    })
    .await?
}

#[tauri::command]
pub async fn github_sign_out(app: AppHandle) -> Result<(), String> {
    blocking(move || {
        let state = app.state::<GithubState>();
        // Sin llavero la cuenta solo estaba en memoria y no hay nada que borrar.
        let stored = keyring_entry().is_ok_and(|entry| entry.get_password().is_ok());
        if stored {
            keyring_entry()
                .and_then(|entry| entry.delete_credential())
                .map_err(|e| format!("No se pudo borrar la cuenta del llavero: {}", e))?;
        }
        *state.account.lock().map_err(|e| e.to_string())? = Some(None);
        Ok(())
    })
    .await?
}

/// Los 100 repositorios con actividad más reciente a los que tiene acceso la cuenta.
#[tauri::command]
pub async fn github_repos(app: AppHandle) -> Result<Vec<Repo>, String> {
    blocking(move || {
        let account = app.state::<GithubState>().account().ok_or("Conéctate a GitHub primero")?;
        get(&format!("{}/user/repos?per_page=100&sort=pushed", API), &account.token).map(|list| parse_repos(&list))
    })
    .await?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::process::Command;

    /// Servidor que contesta una respuesta por conexión y devuelve las peticiones recibidas.
    fn serve(responses: Vec<(u16, &'static str)>) -> (String, thread::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let handle = thread::spawn(move || {
            responses
                .into_iter()
                .map(|(status, body)| {
                    let (mut stream, _) = listener.accept().unwrap();
                    stream.set_read_timeout(Some(Duration::from_millis(200))).unwrap();
                    let (mut request, mut chunk) = (Vec::new(), [0u8; 4096]);
                    while let Ok(n) = stream.read(&mut chunk) {
                        if n == 0 { break; }
                        request.extend_from_slice(&chunk[..n]);
                    }
                    write!(stream, "HTTP/1.1 {} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", status, body.len(), body).unwrap();
                    String::from_utf8_lossy(&request).into_owned()
                })
                .collect()
        });
        (url, handle)
    }

    fn wait(url: &str, cancelled: bool) -> Result<String, String> {
        wait_for_token(url, "dev", Duration::from_millis(1), Duration::from_secs(10), || cancelled)
    }

    #[test]
    fn device_flow_waits_until_the_user_decides() {
        let (url, server) = serve(vec![
            (200, r#"{"error":"authorization_pending"}"#),
            (200, r#"{"access_token":"tok","scope":"repo"}"#),
        ]);
        assert_eq!(wait(&url, false).unwrap(), "tok");
        assert!(server.join().unwrap()[1].contains("device_code=dev"));

        let (url, _server) = serve(vec![(200, r#"{"error":"access_denied"}"#)]);
        assert!(wait(&url, false).unwrap_err().contains("Rechazaste"));
        assert_eq!(wait("http://127.0.0.1:1", true).unwrap_err(), CANCELLED);
    }

    #[test]
    fn token_is_checked_against_the_api() {
        let (url, server) = serve(vec![(200, r#"{"login":"ana"}"#), (401, r#"{"message":"Bad credentials"}"#)]);
        assert_eq!(fetch_account(&url, "tok").unwrap().login, "ana");
        assert!(fetch_account(&url, "malo").err().unwrap().contains("Vuelve a conectarte"));
        assert!(server.join().unwrap()[0].to_lowercase().contains("authorization: bearer tok"));
    }

    #[test]
    fn git_receives_the_account_only_for_github() {
        let git = |args: &[&str], input: &str| {
            let mut child = Command::new("git")
                .args(args)
                .envs(git_env("s3cr3t"))
                .env("GIT_TERMINAL_PROMPT", "0")
                .env("GIT_ASKPASS", "true")
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::null())
                .spawn()
                .unwrap();
            child.stdin.take().unwrap().write_all(input.as_bytes()).unwrap();
            String::from_utf8_lossy(&child.wait_with_output().unwrap().stdout).into_owned()
        };
        assert!(git(&["credential", "fill"], "protocol=https\nhost=github.com\n\n").contains("password=s3cr3t"));
        assert!(!git(&["credential", "fill"], "protocol=https\nhost=example.com\n\n").contains("s3cr3t"));
        assert_eq!(git(&["ls-remote", "--get-url", "git@github.com:a/b.git"], "").trim(), "https://github.com/a/b.git");
        assert_eq!(git(&["ls-remote", "--get-url", "git@example.com:a/b.git"], "").trim(), "git@example.com:a/b.git");
    }
}
