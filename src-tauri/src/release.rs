use serde::Serialize;
use serde_json::Value;
use std::time::Duration;
use tauri::AppHandle;

const LATEST: &str = "https://api.github.com/repos/leonard-soft/Xiaolong---cpp-IDE/releases/latest";

#[derive(Serialize)]
pub struct Release {
    version: String,
    url: String,
}

/// Versión publicada más reciente, solo si es posterior a la instalada.
#[tauri::command(async)]
pub fn release_check(app: AppHandle) -> Result<Option<Release>, String> {
    let agent: ureq::Agent = ureq::Agent::config_builder().timeout_global(Some(Duration::from_secs(10))).http_status_as_error(false).build().into();
    let mut response = agent.get(LATEST).header("User-Agent", "Xiaolong").header("Accept", "application/vnd.github+json").call().map_err(|e| e.to_string())?;
    // 404: todavía no se ha publicado ninguna.
    if !response.status().is_success() { return Ok(None); }
    let latest: Value = response.body_mut().read_json().map_err(|e| e.to_string())?;
    let version = latest["tag_name"].as_str().unwrap_or_default().trim_start_matches('v').to_string();
    let newer = version.parse().is_ok_and(|latest| app.package_info().version < latest);
    let url = latest["html_url"].as_str().unwrap_or_default().to_string();
    Ok(newer.then_some(Release { version, url }))
}
