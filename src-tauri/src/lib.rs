use serde::{Deserialize, Serialize};
use std::fs;
use std::net::UdpSocket;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

/// UDP discovery port for LocalHostedAI LAN beacons.
const DISCOVERY_PORT: u16 = 41234;
const BEACON: &str = "LHA1"; // protocol probe tag

// ---------- wire types (camelCase to match the TypeScript frontend) ----------

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    pub id: String,
    pub name: String,
    pub size_gb: f64,
    pub quant: String,
    pub status: String, // "ready" | "busy"
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct HostInfo {
    pub id: String,
    pub name: String,
    pub platform: String,
    pub online: bool,
    pub address: Option<String>,
    pub api_base: Option<String>, // e.g. http://192.168.1.42:11434/v1 — enables real chat
    /// "open" | "pending" (awaiting host approval) | "denied" — only set for LAN hosts.
    pub access: Option<String>,
    pub models: Vec<ModelInfo>,
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
struct BeaconPayload {
    v: u8,
    name: String,
    platform: String,
    port: u16,
    #[serde(default)]
    shared: Vec<String>, // empty = share all models
    #[serde(default)]
    access: String, // "open" | "pending" | "denied"
}

/// Persisted host configuration (Settings → Hosting).
fn default_true() -> bool {
    true
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct HostConfig {
    #[serde(default)]
    pub shared_models: Vec<String>, // empty = share everything
    #[serde(default)]
    pub allowlist: Vec<String>,
    #[serde(default)]
    pub deny_list: Vec<String>,
    #[serde(default)]
    pub restricted: bool, // true = only approved devices see this host
    #[serde(default)]
    pub parallel: Option<u32>,
    #[serde(default)]
    pub max_context: Option<u32>,
    #[serde(default = "default_true")]
    pub keep_awake: bool, // run caffeinate while hosting so the machine doesn't sleep
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct DeviceRow {
    ip: String,
    status: String, // "approved" | "pending" | "denied"
}

// ---------- state ----------

static CONFIG: Mutex<Option<HostConfig>> = Mutex::new(None);
/// IPs that probed our beacon while access was restricted and we hadn't decided yet.
static DEVICES: Mutex<Vec<String>> = Mutex::new(Vec::new());

#[derive(Default)]
struct HostState {
    beacon_stop: Option<mpsc::Sender<bool>>,
    spawned_engine: Option<Child>,
    caffeinate: Option<Child>,
    pub hosting_port: Option<u16>,
}
static STATE: Mutex<HostState> = Mutex::new(HostState {
    beacon_stop: None,
    spawned_engine: None,
    caffeinate: None,
    hosting_port: None,
});

fn platform_name() -> String {
    if cfg!(target_os = "macos") {
        "macOS".into()
    } else if cfg!(target_os = "windows") {
        "Windows".into()
    } else {
        "Linux".into()
    }
}

fn hostname() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "localhost".into())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AppInfo {
    username: String,
    hostname: String,
    version: &'static str,
}

#[tauri::command]
fn app_info() -> AppInfo {
    AppInfo {
        username: std::env::var("USER")
            .or_else(|_| std::env::var("USERNAME"))
            .unwrap_or_else(|_| "user".into()),
        hostname: hostname(),
        version: env!("CARGO_PKG_VERSION"),
    }
}

fn sessions_path() -> Option<PathBuf> {
    config_path().map(|p| p.with_file_name("sessions.json"))
}

/// Load persisted chats/tasks. Returns {} when nothing has been saved yet.
#[tauri::command]
fn load_sessions() -> serde_json::Value {
    sessions_path()
        .and_then(|p| fs::read_to_string(p).ok())
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .unwrap_or_else(|| serde_json::json!({}))
}

/// Persist the full app state (chats, tasks, active selections).
#[tauri::command]
fn save_sessions(data: serde_json::Value) -> bool {
    match sessions_path() {
        Some(p) => {
            if let Some(dir) = p.parent() {
                let _ = fs::create_dir_all(dir);
            }
            fs::write(&p, data.to_string()).is_ok()
        }
        None => false,
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StorageInfo {
    path: String,
    sessions_bytes: u64,
    config_bytes: u64,
}

#[tauri::command]
fn storage_info() -> Option<StorageInfo> {
    let sp = sessions_path()?;
    Some(StorageInfo {
        path: sp.parent()?.to_string_lossy().into_owned(),
        sessions_bytes: fs::metadata(&sp).map(|m| m.len()).unwrap_or(0),
        config_bytes: config_path()
            .and_then(|p| fs::metadata(p).ok())
            .map(|m| m.len())
            .unwrap_or(0),
    })
}

fn config_path() -> Option<PathBuf> {
    if let Ok(appdata) = std::env::var("APPDATA") {
        return Some(PathBuf::from(appdata).join("LocalHostedAI").join("config.json"));
    }
    std::env::var("HOME").ok().map(|h| PathBuf::from(h).join(".localhostedai").join("config.json"))
}

fn get_config() -> HostConfig {
    let mut guard = CONFIG.lock().unwrap();
    if let Some(c) = guard.clone() {
        return c;
    }
    let loaded = config_path()
        .and_then(|p| fs::read_to_string(p).ok())
        .and_then(|s| serde_json::from_str::<HostConfig>(&s).ok())
        .unwrap_or_default();
    *guard = Some(loaded.clone());
    loaded
}

fn save_config(cfg: &HostConfig) {
    if let Some(p) = config_path() {
        if let Some(dir) = p.parent() {
            let _ = fs::create_dir_all(dir);
        }
        let _ = fs::write(&p, serde_json::to_string_pretty(cfg).unwrap_or_default());
    }
    *CONFIG.lock().unwrap() = Some(cfg.clone());
}

// ---------- engine + model probing (ureq, OpenAI-compatible) ----------

fn probe_models(api_base: &str) -> Option<Vec<ModelInfo>> {
    let url = format!("{}/models", api_base.trim_end_matches('/'));
    let resp: serde_json::Value = ureq::get(&url).timeout(Duration::from_secs(3)).call().ok()?.into_json().ok()?;
    let mut models = Vec::new();
    for m in resp.get("data")?.as_array()? {
        let id = m.get("id")?.as_str()?.to_string();
        models.push(ModelInfo {
            name: id.split(':').next().unwrap_or(&id).to_string(),
            size_gb: 0.0,
            quant: String::new(),
            status: "ready".into(),
            id,
        });
    }
    if models.is_empty() {
        return None;
    }
    Some(models)
}

/// Ollama exposes sizes via /api/tags — enrich when available.
fn enrich_sizes(api_base: &str, models: &mut [ModelInfo]) {
    let base = api_base.trim_end_matches("/v1").trim_end_matches('/');
    let Ok(resp) = ureq::get(&format!("{}/api/tags", base)).timeout(Duration::from_secs(2)).call() else { return };
    let Ok(json) = resp.into_json::<serde_json::Value>() else { return };
    if let Some(list) = json.get("models").and_then(|m| m.as_array()) {
        for entry in list {
            let Some(name) = entry.get("name").and_then(|n| n.as_str()) else { continue };
            let size = entry.get("size").and_then(|s| s.as_f64()).unwrap_or(0.0);
            if let Some(target) = models.iter_mut().find(|m| name.starts_with(&m.id)) {
                target.size_gb = (size / 1e9 * 10.0).round() / 10.0;
            }
        }
    }
}

fn host_from_api(id: &str, name: &str, api_base: &str) -> Option<HostInfo> {
    let mut models = probe_models(api_base)?;
    enrich_sizes(api_base, &mut models);
    Some(HostInfo {
        id: id.into(),
        name: name.into(),
        platform: platform_name(),
        online: true,
        address: Some(api_base.trim_end_matches("/v1").into()),
        api_base: Some(api_base.into()),
        access: None,
        models,
    })
}

// ---------- LAN discovery (UDP beacons) ----------

/// Broadcast a probe and collect beacon replies for `window`.
fn lan_scan(window_ms: u64) -> Vec<(String, BeaconPayload)> {
    let socket = match UdpSocket::bind("0.0.0.0:0") {
        Ok(s) => s,
        Err(_) => return vec![],
    };
    let _ = socket.set_broadcast(true);
    let deadline = Instant::now() + Duration::from_millis(window_ms);

    if socket.send_to(BEACON.as_bytes(), ("255.255.255.255", DISCOVERY_PORT)).is_err() {
        let _ = socket.send_to(BEACON.as_bytes(), ("224.0.0.255", DISCOVERY_PORT));
    }

    let mut found: Vec<(String, BeaconPayload)> = vec![];
    let mut buf = [0u8; 1024];
    while Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(Instant::now());
        let _ = socket.set_read_timeout(Some(remaining.min(Duration::from_millis(400))));
        match socket.recv_from(&mut buf) {
            Ok((n, addr)) => {
                if n < BEACON.len() || &buf[..BEACON.len()] != BEACON.as_bytes() {
                    continue;
                }
                let text = String::from_utf8_lossy(&buf[..n]);
                if let Ok(payload) = serde_json::from_str::<BeaconPayload>(text.trim()) {
                    if payload.port > 0 && addr.ip().to_string() != "127.0.0.1" {
                        found.push((addr.ip().to_string(), payload));
                    }
                }
            }
            Err(_) => continue,
        }
    }

    let mut seen = std::collections::HashMap::new();
    found.retain(|(ip, p)| seen.insert((ip.clone(), p.port), true).is_none());
    found
}

fn access_for(cfg: &HostConfig, ip: &str) -> String {
    if cfg.deny_list.iter().any(|d| d == ip) {
        "denied".into()
    } else if !cfg.restricted || cfg.allowlist.iter().any(|a| a == ip) {
        "open".into()
    } else {
        // Record it as waiting for approval.
        let mut devs = DEVICES.lock().unwrap();
        if !devs.contains(&ip.to_string()) {
            devs.push(ip.to_string());
        }
        "pending".into()
    }
}

// ---------- Tauri commands ----------

/// Discover every AI host: local engines first, then LAN beacons.
#[tauri::command]
async fn discover_hosts() -> Vec<HostInfo> {
    // Off the main thread: this blocks on network probes for ~2s per call.
    tauri::async_runtime::spawn_blocking(discover_hosts_inner)
        .await
        .unwrap_or_default()
}

fn discover_hosts_inner() -> Vec<HostInfo> {
    // 1) Local engines on this machine (always fully accessible). Probed in
    // parallel: each one can burn its full timeout when nothing is listening.
    let me = hostname();
    let locals: Vec<Option<HostInfo>> = std::thread::scope(|s| {
        let handles: Vec<_> = [
            ("local-ollama", format!("{me} (Ollama)"), 11434u16),
            ("local-lmstudio", format!("{me} (LM Studio)"), 1234u16),
            ("local-llamacpp", format!("{me} (llama.cpp)"), 8080u16),
        ]
        .into_iter()
        .map(|(id, label, port)| {
            let id = id.to_string();
            s.spawn(move || {
                let api = format!("http://localhost:{}/v1", port);
                host_from_api(&id, &label, &api)
            })
        })
        .collect();
        handles.into_iter().map(|h| h.join().unwrap_or(None)).collect()
    });

    let mut hosts: Vec<HostInfo> = locals.into_iter().flatten().collect();

    // 2) Other machines on the LAN answering our beacon probe (parallel probes).
    let lan_hits: Vec<Option<HostInfo>> = std::thread::scope(|s| {
        let handles: Vec<_> = lan_scan(1800)
            .into_iter()
            .map(|(ip, payload)| s.spawn(move || -> Option<HostInfo> {
                let api = format!("http://{}:{}/v1", ip, payload.port);
                let name = if payload.name.is_empty() {
                    format!("AI host @ {}:{}", ip, payload.port)
                } else {
                    payload.name.clone()
                };
                let mut info = host_from_api(&format!("lan-{}-{}", ip, payload.port), &name, &api)?;
                // Honor the host's sharing policy: empty list = everything shared.
                if !payload.shared.is_empty() {
                    info.models.retain(|m| payload.shared.contains(&m.id));
                    if info.models.is_empty() {
                        return None;
                    }
                }
                info.access = Some(if payload.access.is_empty() { "open".into() } else { payload.access });
                Some(info)
            }))
            .collect();
        handles.into_iter().map(|h| h.join().unwrap_or(None)).collect()
    });

    for info in lan_hits.into_iter().flatten() {
        if hosts.iter().any(|h| h.api_base.as_deref() == Some(info.api_base.as_deref().unwrap_or(""))) {
            continue; // already covered by the local-engine probes
        }
        hosts.push(info);
    }

    hosts
}

/// Escape hatch for networks that block broadcast: connect by IP directly.
#[tauri::command]
async fn connect_host(address: String) -> Result<HostInfo, String> {
    tauri::async_runtime::spawn_blocking(move || connect_host_inner(&address))
        .await
        .map_err(|e| e.to_string())?
}

fn connect_host_inner(address: &str) -> Result<HostInfo, String> {
    let addr = address.trim().trim_start_matches("http://").trim_end_matches('/');
    let (ip, port) = match addr.split_once(':') {
        Some((h, p)) => (h.to_string(), p.parse::<u16>().map_err(|_| "bad port".to_string())?),
        None => (addr.to_string(), 11434), // default: Ollama
    };
    let api = format!("http://{}:{}/v1", ip, port);
    host_from_api(&format!("manual-{}", addr), &format!("Host @ {}", ip), &api)
        .ok_or_else(|| format!("No OpenAI-compatible engine answered at {}", api))
}

// ---------- hosting config (Settings → Hosting) ----------

#[tauri::command]
fn get_host_config() -> HostConfig {
    get_config()
}

#[tauri::command]
fn save_host_config(config: HostConfig) -> HostConfig {
    save_config(&config);
    // Drop cached device rows that are now decided.
    let mut devs = DEVICES.lock().unwrap();
    devs.retain(|ip| !config.allowlist.contains(ip) && !config.deny_list.contains(ip));
    config
}

#[tauri::command]
fn list_devices() -> Vec<DeviceRow> {
    let cfg = get_config();
    let norm = |s: String| if s == "open" { "approved".to_string() } else { s };
    let mut rows: Vec<DeviceRow> = DEVICES
        .lock()
        .unwrap()
        .iter()
        .map(|ip| DeviceRow {
            ip: ip.clone(),
            status: norm(access_for(&cfg, ip)),
        })
        .collect();
    // Also surface previously decided devices.
    for ip in cfg.allowlist.iter().chain(cfg.deny_list.iter()) {
        if !rows.iter().any(|r| &r.ip == ip) {
            rows.push(DeviceRow {
                ip: ip.clone(),
                status: norm(access_for(&cfg, ip)),
            });
        }
    }
    rows
}

#[tauri::command]
fn approve_device(ip: String) -> HostConfig {
    let mut cfg = get_config();
    if !cfg.allowlist.contains(&ip) {
        cfg.allowlist.push(ip.clone());
    }
    cfg.deny_list.retain(|d| d != &ip);
    save_config(&cfg);
    DEVICES.lock().unwrap().retain(|d| d != &ip && !cfg.deny_list.contains(d));
    cfg
}

#[tauri::command]
fn deny_device(ip: String) -> HostConfig {
    let mut cfg = get_config();
    if !cfg.deny_list.contains(&ip) {
        cfg.deny_list.push(ip.clone());
    }
    cfg.allowlist.retain(|a| a != &ip);
    save_config(&cfg);
    DEVICES.lock().unwrap().retain(|d| d != &ip);
    cfg
}

// ---------- model pulling ----------

#[tauri::command]
fn pull_model(name: String) -> Result<String, String> {
    let ok_chars = name
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | ':' | '_' | '-' | '/' ));
    if !ok_chars || name.is_empty() || name.len() > 120 {
        return Err("Invalid model name (use letters, numbers, dots, dashes, colons — e.g. qwen3:32b)".into());
    }
    Command::new("ollama")
        .args(["pull", &name])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Could not start `ollama pull`: {e}. Is Ollama installed?"))?;
    Ok(format!("Pulling {name} in the background — it will appear here when ready."))
}

// ---------- built-in voice (works with zero engines or models installed) ----------
// TTS: the operating system's own voices (`say` on macOS, System.Speech on Windows).
// STT: whisper.cpp compiled into this app; a small English model downloads once on first use.

const WHISPER_MODEL_URL: &str = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin";

static WHISPER_CTX: Mutex<Option<whisper_rs::WhisperContext>> = Mutex::new(None);

fn models_dir() -> Option<PathBuf> {
    let cfg = config_path()?;
    Some(cfg.parent()?.join("models"))
}

/// Download the whisper model once; returns its path. (~140 MB, cached forever.)
fn ensure_whisper_model() -> Result<PathBuf, String> {
    let dir = models_dir().ok_or("No home directory found")?;
    let path = dir.join("ggml-base.en.bin");
    if path.exists() && fs::metadata(&path).map(|m| m.len() > 1_000_000).unwrap_or(false) {
        return Ok(path);
    }
    let _ = fs::create_dir_all(&dir);
    let tmp = path.with_extension("bin.download");
    let resp = ureq::get(WHISPER_MODEL_URL)
        .timeout(Duration::from_secs(600))
        .call()
        .map_err(|e| format!("Could not download the voice model: {e}"))?;
    let mut file = fs::File::create(&tmp).map_err(|e| e.to_string())?;
    std::io::copy(&mut resp.into_reader(), &mut file).map_err(|e| e.to_string())?;
    drop(file);
    fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
    Ok(path)
}

/// Text-to-speech using the OS voice. Returns base64-encoded WAV.
#[tauri::command]
async fn tts_say(text: String) -> Result<String, String> {
    // Off the main thread: `say`/PowerShell take seconds to start and speak.
    tauri::async_runtime::spawn_blocking(move || tts_say_inner(&text))
        .await
        .map_err(|e| e.to_string())?
}

fn tts_say_inner(text: &str) -> Result<String, String> {
    let out = std::env::temp_dir().join(format!("lha-tts-{}-{}.wav", std::process::id(), rand_suffix()));
    if cfg!(target_os = "macos") {
        Command::new("say")
            .arg("-o").arg(&out)
            .arg(&text)
            .status()
            .map_err(|e| format!("`say` failed: {e}"))?;
    } else if cfg!(target_os = "windows") {
        let escaped = text.replace('\'', "''");
        let script = format!(
            "Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; \
             $s.SetOutputToWaveFile('{}'); $s.Speak('{}'); $s.Dispose();",
            out.display(), escaped
        );
        Command::new("powershell")
            .args(["-NoProfile", "-Command", &script])
            .status()
            .map_err(|e| format!("PowerShell TTS failed: {e}"))?;
    } else {
        return Err("Built-in voice is available on macOS and Windows.".into());
    }
    let bytes = fs::read(&out).map_err(|e| format!("Voice output missing: {e}"))?;
    let _ = fs::remove_file(&out);
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    Ok(STANDARD.encode(bytes))
}

fn rand_suffix() -> u32 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.subsec_nanos()).unwrap_or(0)
}

/// Minimal WAV parser for 16-bit PCM mono audio (what the app records); resamples to 16 kHz if needed.
fn wav_to_f32(bytes: &[u8]) -> Result<Vec<f32>, String> {
    // Locate the "data" chunk; assume canonical RIFF/WAVE PCM layout we produce ourselves.
    let mut pos = 12usize;
    let mut sample_rate = 16000u32;
    let mut data: &[u8] = &[];
    while pos + 8 <= bytes.len() {
        let id = &bytes[pos..pos + 4];
        let size = u32::from_le_bytes(bytes[pos + 4..pos + 8].try_into().unwrap()) as usize;
        match id {
            b"fmt " if pos + 24 <= bytes.len() => {
                sample_rate = u32::from_le_bytes(bytes[pos + 12..pos + 16].try_into().unwrap());
            }
            b"data" => {
                let start = (pos + 8).min(bytes.len());
                data = &bytes[start..(start + size).min(bytes.len())];
            }
            _ => {}
        }
        pos += 8 + size + (size & 1); // chunks are word-aligned
    }
    if data.is_empty() {
        return Err("No audio data found in WAV.".into());
    }
    let samples: Vec<f32> = data
        .chunks_exact(2)
        .map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0)
        .collect();
    // Decimate to 16 kHz with simple averaging if recorded at a different rate.
    if sample_rate == 16000 || samples.len() < 16 {
        return Ok(samples);
    }
    let ratio = sample_rate as f32 / 16000.0;
    let out_len = (samples.len() as f32 / ratio) as usize;
    let mut out = Vec::with_capacity(out_len);
    for i in 0..out_len {
        let start = (i as f32 * ratio) as usize;
        let end = ((start as f32 + ratio) as usize).min(samples.len());
        out.push(samples[start..end].iter().sum::<f32>() / (end - start) as f32);
    }
    Ok(out)
}

/// Speech-to-text with the in-app whisper.cpp build. Returns the transcript.
#[tauri::command]
async fn stt_transcribe(wav_b64: String) -> Result<String, String> {
    // Off the main thread: model download (first run) + inference are slow.
    tauri::async_runtime::spawn_blocking(move || stt_transcribe_inner(&wav_b64))
        .await
        .map_err(|e| e.to_string())?
}

fn stt_transcribe_inner(wav_b64: &str) -> Result<String, String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    let bytes = STANDARD.decode(wav_b64.trim()).map_err(|e| format!("Bad audio payload: {e}"))?;
    let samples = wav_to_f32(&bytes)?;

    // Lazily create (and cache) the whisper context.
    let mut guard = WHISPER_CTX.lock().unwrap();
    if guard.is_none() {
        let model = ensure_whisper_model()?;
        let ctx = whisper_rs::WhisperContext::new_with_params(
            model.to_str().ok_or("Bad model path")?,
            whisper_rs::WhisperContextParameters::default(),
        )
        .map_err(|e| format!("Could not load the voice model: {e:?}"))?;
        *guard = Some(ctx);
    }
    let ctx = guard.as_ref().unwrap();
    let mut state = ctx.create_state().map_err(|e| format!("Whisper state failed: {e:?}"))?;

    let mut params = whisper_rs::FullParams::new(whisper_rs::SamplingStrategy::Greedy { best_of: 1 });
    params.set_print_progress(false);
    params.set_print_realtime(false);
    params.set_no_timestamps(true);
    params.set_language(Some("en"));

    state.full(params, &samples).map_err(|e| format!("Transcription failed: {e:?}"))?;

    let mut text = String::new();
    for i in 0..state.full_n_segments() {
        if let Some(seg) = state.get_segment(i) {
            if let Ok(t) = seg.to_str_lossy() {
                text.push_str(t.trim());
                text.push(' ');
            }
        }
    }
    Ok(text.trim().to_string())
}

// ---------- hosting on/off + LAN beacon ----------

#[tauri::command]
async fn start_hosting(port: Option<u16>) -> Result<serde_json::Value, String> {
    // Off the main thread: engine startup can wait up to 10s.
    tauri::async_runtime::spawn_blocking(move || start_hosting_inner(port))
        .await
        .map_err(|e| e.to_string())?
}

fn start_hosting_inner(port: Option<u16>) -> Result<serde_json::Value, String> {
    let port = port.unwrap_or(11434);
    let cfg = get_config();

    // Ensure an engine answers on that port; spawn Ollama if nothing is up there.
    let api = format!("http://localhost:{}/v1", port);
    let mut spawned: Option<Child> = None;
    if probe_models(&api).is_none() && port == 11434 {
        let mut cmd = Command::new("ollama");
        cmd.arg("serve").stdout(Stdio::null()).stderr(Stdio::null());
        // Apply persisted serving options to the engine we launch.
        if let Some(p) = cfg.parallel {
            cmd.env("OLLAMA_NUM_PARALLEL", p.to_string());
        }
        spawned = Some(cmd.spawn().map_err(|e| format!("Could not start `ollama serve`: {e}. Is Ollama installed?"))?);
        let mut up = false;
        for _ in 0..20 {
            thread::sleep(Duration::from_millis(500));
            if probe_models(&api).is_some() {
                up = true;
                break;
            }
        }
        if !up {
            return Err("Engine did not become ready in time.".into());
        }
    } else if probe_models(&api).is_none() {
        return Err(format!(
            "No engine answering on port {} yet. Start Ollama/LM Studio/llama-server there, or use the Ollama port (11434) for auto-launch.",
            port
        ));
    }

    // Keep the machine awake while hosting (real sleep prevention on macOS/Windows).
    let caffeinate = if cfg.keep_awake {
        Command::new("caffeinate")
            .args(["-is"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .ok()
    } else {
        None
    };

    // Beacon broadcaster thread: answers probes (with per-IP access decisions read
    // live from config) and re-announces every 2s.
    let name = format!("{} ({})", hostname(), platform_name());
    let platform = platform_name();
    let (tx, rx) = mpsc::channel::<bool>();
    thread::spawn(move || {
        let socket = match UdpSocket::bind(("0.0.0.0", DISCOVERY_PORT)) {
            Ok(s) => s,
            Err(_) => return, // another instance already bound it
        };
        let _ = socket.set_broadcast(true);
        loop {
            let deadline = Instant::now() + Duration::from_secs(2);
            while Instant::now() < deadline {
                if rx.try_recv().is_ok() {
                    return;
                }
                let mut buf = [0u8; 64];
                let _ = socket.set_read_timeout(Some(Duration::from_millis(300)));
                if let Ok((n, addr)) = socket.recv_from(&mut buf) {
                    if n >= BEACON.len() && &buf[..BEACON.len()] == BEACON.as_bytes() {
                        let cfg = get_config();
                        let ip = addr.ip().to_string();
                        let payload = serde_json::to_string(&BeaconPayload {
                            v: 2,
                            name: name.clone(),
                            platform: platform.clone(),
                            port,
                            shared: cfg.shared_models.clone(),
                            access: access_for(&cfg, &ip),
                        })
                        .unwrap_or_default();
                        let _ = socket.send_to(payload.as_bytes(), addr);
                    }
                }
            }
            // Periodic announce (no per-IP context; assume open for announcements).
            let cfg = get_config();
            let payload = serde_json::to_string(&BeaconPayload {
                v: 2,
                name: name.clone(),
                platform: platform.clone(),
                port,
                shared: cfg.shared_models.clone(),
                access: if cfg.restricted { "pending".into() } else { "open".into() },
            })
            .unwrap_or_default();
            let _ = socket.send_to(payload.as_bytes(), ("255.255.255.255", DISCOVERY_PORT));
        }
    });

    *STATE.lock().unwrap() = HostState {
        beacon_stop: Some(tx),
        spawned_engine: spawned,
        caffeinate,
        hosting_port: Some(port),
    };

    Ok(serde_json::json!({ "hosting": true, "port": port, "address": format!("http://localhost:{}/v1", port) }))
}

#[tauri::command]
fn stop_hosting() -> serde_json::Value {
    if let Ok(mut st) = STATE.lock() {
        if let Some(tx) = st.beacon_stop.take() {
            let _ = tx.send(true);
        }
        drop(st.spawned_engine.take());
        drop(st.caffeinate.take());
        st.hosting_port = None;
    }
    serde_json::json!({ "hosting": false })
}

#[tauri::command]
fn host_status() -> serde_json::Value {
    let st = STATE.lock().unwrap();
    serde_json::json!({
        "hosting": st.hosting_port.is_some(),
        "port": st.hosting_port,
    })
}

#[tauri::command]
fn ping() -> &'static str {
    "pong"
}

// ---------- updater auth (Cloudflare Worker proxy for private releases) ----------
//
// Each computer stores the shared APP_AUTH_SECRET once in the OS credential
// manager (macOS Keychain / Windows Credential Manager). The secret is read at
// startup and attached to every updater request, so the GitHub token never
// ships inside the app.

const KEYRING_SERVICE: &str = "LocalHostedAI";
const KEYRING_UPDATER_TOKEN_USER: &str = "updater-auth-token";

fn updater_keyring_entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE, KEYRING_UPDATER_TOKEN_USER).map_err(|e| e.to_string())
}

/// Read the stored updater token; None when this machine hasn't been set up yet.
fn read_updater_token() -> Option<String> {
    updater_keyring_entry().ok()?.get_password().ok()
}

#[tauri::command]
fn set_updater_auth_token(token: String) -> Result<(), String> {
    let token = token.trim();
    if token.is_empty() {
        return Err("Token is empty.".into());
    }
    updater_keyring_entry()?
        .set_password(token)
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn updater_auth_configured() -> bool {
    read_updater_token().is_some()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default();

    // Auto-updater: checks the Cloudflare Worker endpoint configured in
    // tauri.conf.json (which proxies private GitHub Releases), verifies
    // minisign signatures, installs in place. When this machine has a stored
    // APP_AUTH_SECRET it is attached to every updater request — manifest check
    // and asset download alike — via the plugin's global headers.
    if let Some(token) = read_updater_token() {
        builder = builder.plugin(
            tauri_plugin_updater::Builder::new()
                .header("authorization", format!("Bearer {token}"))
                .expect("valid authorization header")
                .build(),
        );
    } else {
        // Still register the plugin so update checks fail with a clear 401
        // from the Worker instead of "updater not configured".
        builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    }

    builder
        .plugin(tauri_plugin_process::init())
        .invoke_handler(tauri::generate_handler![
            discover_hosts,
            connect_host,
            start_hosting,
            stop_hosting,
            host_status,
            get_host_config,
            save_host_config,
            list_devices,
            approve_device,
            deny_device,
            pull_model,
            app_info,
            tts_say,
            stt_transcribe,
            load_sessions,
            save_sessions,
            storage_info,
            ping,
            set_updater_auth_token,
            updater_auth_configured
        ])
        .run(tauri::generate_context!())
        .expect("error while running LocalHostedAI");
}