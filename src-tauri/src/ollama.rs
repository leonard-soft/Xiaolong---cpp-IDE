use serde::Serialize;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tauri::State;

const DEFAULT_HOST: &str = "http://127.0.0.1:11434";
const MAX_TOKENS: u32 = 96;
const MAX_LINES: usize = 8;

/// Número de la última petición: las anteriores se abandonan.
#[derive(Default)]
pub struct OllamaState(AtomicU64);

#[derive(Serialize, Debug, PartialEq)]
pub struct Model {
    name: String,
    size: u64,
}

/// Dirección de Ollama, con el mismo formato que admite su variable `OLLAMA_HOST`.
fn host() -> String {
    address(&std::env::var("OLLAMA_HOST").unwrap_or_default())
}

fn address(text: &str) -> String {
    let text = text.trim().trim_end_matches('/');
    if text.is_empty() { return DEFAULT_HOST.to_string(); }
    let (scheme, rest) = text.split_once("://").unwrap_or(("http", text));
    // `0.0.0.0` es donde escucha el servidor, no una dirección a la que conectarse.
    let rest = rest.replace("0.0.0.0", "127.0.0.1");
    let port = if rest.contains(':') || text.contains("://") { "" } else { ":11434" };
    format!("{scheme}://{rest}{port}")
}

fn agent(timeout: Duration) -> ureq::Agent {
    ureq::Agent::config_builder().timeout_global(Some(timeout)).build().into()
}

/// Qwen Coder rellena huecos aunque su plantilla de Ollama no lo indique.
fn needs_raw_prompt(name: &str) -> bool {
    name.contains("qwen") && name.contains("coder") && !name.contains("qwen2.5")
}

/// Modelos que saben completar entre un texto anterior y otro posterior, del más ligero al más pesado.
fn usable_models(tags: &Value) -> Vec<Model> {
    let mut models: Vec<Model> = tags["models"].as_array().into_iter().flatten()
        .filter_map(|model| {
            let name = model["name"].as_str()?;
            let lower = name.to_ascii_lowercase();
            let inserts = model["capabilities"].as_array().is_some_and(|all| all.iter().any(|c| c == "insert"));
            // Las versiones antiguas de Ollama no informan de las capacidades.
            let known = ["qwen2.5-coder", "codellama", "starcoder", "codegemma", "deepseek-coder", "codestral", "granite-code"].iter().any(|known| lower.contains(known));
            (inserts || known || needs_raw_prompt(&lower)).then(|| Model { name: name.to_string(), size: model["size"].as_u64().unwrap_or(0) })
        })
        .collect();
    models.sort_by_key(|model| model.size);
    models
}

#[tauri::command(async)]
pub fn ollama_models() -> Result<Vec<Model>, String> {
    let mut response = agent(Duration::from_secs(3)).get(format!("{}/api/tags", host())).call()
        .map_err(|_| "Ollama no está en marcha".to_string())?;
    response.body_mut().read_json().map(|tags| usable_models(&tags)).map_err(|e| e.to_string())
}

fn request(model: &str, prefix: &str, suffix: &str, single_line: bool) -> Value {
    let mut stop = vec!["\n\n\n", "<|fim_prefix|>", "<|fim_suffix|>", "<|fim_middle|>", "<|endoftext|>", "<|im_end|>", "<|file_sep|>"];
    if single_line { stop.push("\n"); }
    let mut body = json!({
        "model": model, "stream": true, "keep_alive": "10m",
        "options": { "temperature": 0, "num_predict": MAX_TOKENS, "num_ctx": 4096, "stop": stop },
    });
    if needs_raw_prompt(&model.to_ascii_lowercase()) {
        body["raw"] = json!(true);
        body["prompt"] = json!(format!("<|fim_prefix|>{prefix}<|fim_suffix|>{suffix}<|fim_middle|>"));
    } else {
        body["prompt"] = json!(prefix);
        // Sin texto posterior, algunos modelos contestan como en un chat.
        body["suffix"] = json!(if suffix.is_empty() { "\n" } else { suffix });
    }
    body
}

/// Texto que iría entre `prefix` y `suffix`; `None` si otra petición la reemplazó.
#[tauri::command(async)]
pub fn ollama_complete(state: State<'_, OllamaState>, model: String, prefix: String, suffix: String, single_line: bool) -> Result<Option<String>, String> {
    let turn = state.0.fetch_add(1, Ordering::SeqCst) + 1;
    let current = || state.0.load(Ordering::SeqCst) == turn;
    let response = agent(Duration::from_secs(60)).post(format!("{}/api/generate", host()))
        .send_json(request(&model, &prefix, &suffix, single_line))
        .map_err(|e| format!("Ollama no respondió: {e}"))?;
    let mut text = String::new();
    // Soltar la conexión a medias hace que Ollama deje de generar.
    for line in BufReader::new(response.into_body().into_reader()).lines() {
        if !current() { return Ok(None); }
        let event: Value = serde_json::from_str(&line.map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        if let Some(error) = event["error"].as_str() { return Err(error.to_string()); }
        text.push_str(event["response"].as_str().unwrap_or_default());
        if event["done"] == true || text.matches('\n').count() >= MAX_LINES { break; }
    }
    Ok(current().then_some(text))
}

/// Abandona la petición en curso.
#[tauri::command]
pub fn ollama_cancel(state: State<'_, OllamaState>) {
    state.0.fetch_add(1, Ordering::SeqCst);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_models_that_can_fill_the_middle() {
        let tags = json!({ "models": [
            { "name": "qwen3-coder:30b", "size": 18, "capabilities": ["completion", "tools"] },
            { "name": "qwen3:8b", "size": 5, "capabilities": ["completion", "tools"] },
            { "name": "qwen2.5-coder:1.5b", "size": 1, "capabilities": ["completion", "insert"] },
            { "name": "codellama:7b", "size": 4 },
        ] });
        let names: Vec<_> = usable_models(&tags).into_iter().map(|model| model.name).collect();
        assert_eq!(names, ["qwen2.5-coder:1.5b", "codellama:7b", "qwen3-coder:30b"]);
        assert_eq!(request("qwen3-coder:30b", "a", "b", true)["prompt"], "<|fim_prefix|>a<|fim_suffix|>b<|fim_middle|>");
        assert_eq!(request("qwen2.5-coder:1.5b", "a", "", false)["suffix"], "\n");
    }

    #[test]
    fn reads_the_address_like_ollama() {
        for (text, expected) in [
            ("", DEFAULT_HOST), ("0.0.0.0", DEFAULT_HOST), ("0.0.0.0:8080", "http://127.0.0.1:8080"),
            ("http://equipo:11434/", "http://equipo:11434"), ("https://ia.example.com", "https://ia.example.com"),
        ] { assert_eq!(address(text), expected); }
    }
}
