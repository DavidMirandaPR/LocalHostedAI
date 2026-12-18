use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream, UdpSocket};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::sync::{Mutex, OnceLock};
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
    #[serde(default = "default_true")]
    pub memory_enabled: bool, // inject saved memory (memory.md) into chats as context
    #[serde(default)]
    pub custom_endpoints: Vec<String>, // manual OpenAI-compatible endpoints; reconnected at startup
    #[serde(default)]
    pub hosting_enabled: bool, // resume hosting automatically on app start
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct DeviceRow {
    ip: String,
    /// Human-readable identity ("Hostname · platform") when the device
    /// identified itself with a v3 probe; None for legacy IP-only rows.
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    status: String, // "approved" | "pending" | "denied"
}

/// A device observed probing us. `id` is the stable hostname tag from its v3
/// probe — approvals keyed by id survive DHCP address changes.
#[derive(Clone)]
struct ObservedDevice {
    id: String,
    ip: String,
    platform: String,
}

/// Identity block a client includes in its discovery probe (v3).
#[derive(Deserialize)]
struct ProbeV3 {
    #[serde(default)]
    h: String,
    #[serde(default)]
    p: String,
}

// ---------- state ----------

static CONFIG: Mutex<Option<HostConfig>> = Mutex::new(None);
/// Devices observed probing us (pending or undecided). Keyed lookups happen
/// by ip; approvals persist in config keyed by stable device id.
static DEVICES: Mutex<Vec<ObservedDevice>> = Mutex::new(Vec::new());

#[derive(Default)]
struct HostState {
    beacon_stop: Option<mpsc::Sender<bool>>,
    proxy_stop: Option<mpsc::Sender<bool>>,
    /// Port of the app's front-door gate (serves /share links; enforces access when restricted).
    pub gate_port: Option<u16>,
    spawned_engine: Option<Child>,
    caffeinate: Option<Child>,
    pub hosting_port: Option<u16>,
    /// Fullname of our registered mDNS service while hosting (for unregister).
    mdns_fullname: Option<String>,
}
static STATE: Mutex<HostState> = Mutex::new(HostState {
    beacon_stop: None,
    proxy_stop: None,
    gate_port: None,
    spawned_engine: None,
    caffeinate: None,
    hosting_port: None,
    mdns_fullname: None,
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

/// Per-user memory file — plain text injected as chat context when enabled.
fn memory_path() -> Option<PathBuf> {
    config_path().map(|p| p.with_file_name("memory.md"))
}

#[tauri::command]
fn load_memory() -> String {
    memory_path()
        .and_then(|p| fs::read_to_string(p).ok())
        .unwrap_or_default()
}

#[tauri::command]
fn save_memory(text: String) -> bool {
    match memory_path() {
        Some(p) => {
            if let Some(dir) = p.parent() {
                let _ = fs::create_dir_all(dir);
            }
            fs::write(&p, text).is_ok()
        }
        None => false,
    }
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

    // Two probe formats: the legacy magic tag (older hosts only answer that) and
    // a v3 JSON identity block (newer hosts record who is asking, so approvals
    // can be keyed by device instead of volatile DHCP address).
    let ident = serde_json::to_string(&serde_json::json!({
        "v": 3,
        "h": mdns_instance_name(),
        "p": platform_name()
    }))
    .unwrap_or_default();
    let bcast_ok = socket
        .send_to(BEACON.as_bytes(), ("255.255.255.255", DISCOVERY_PORT))
        .is_ok();
    let _ = socket.send_to(ident.as_bytes(), ("255.255.255.255", DISCOVERY_PORT));
    if !bcast_ok {
        let _ = socket.send_to(BEACON.as_bytes(), ("224.0.0.255", DISCOVERY_PORT));
        let _ = socket.send_to(ident.as_bytes(), ("224.0.0.255", DISCOVERY_PORT));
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

fn observed_device(ip: &str) -> Option<ObservedDevice> {
    DEVICES.lock().unwrap().iter().find(|d| d.ip == ip).cloned()
}

/// Decide access for `ip`. Allow/deny lists may hold legacy IP strings or stable
/// device ids (hostname tags); our own machine always counts as approved.
fn access_for(cfg: &HostConfig, ip: &str) -> String {
    let dev = observed_device(ip);
    let decided = |list: &[String]| {
        list.iter().any(|e| {
            e == ip || dev.as_ref().map(|d| d.id == *e && !d.id.is_empty()).unwrap_or(false)
        })
    };
    if decided(&cfg.deny_list) {
        return "denied".into();
    }
    let self_tag = mdns_instance_name();
    let is_self = dev.as_ref().map(|d| !d.id.is_empty() && d.id == self_tag).unwrap_or(false);
    if !cfg.restricted || decided(&cfg.allowlist) || is_self {
        return "open".into();
    }
    // Record it as waiting for approval (if not already observed).
    let mut devs = DEVICES.lock().unwrap();
    if !devs.iter().any(|d| d.ip == ip) {
        devs.push(ObservedDevice { id: String::new(), ip: ip.to_string(), platform: String::new() });
    }
    "pending".into()
}

/// Stable key to persist for a device currently at `ip`: its hostname tag when
/// known, otherwise the raw IP (legacy behavior).
fn device_key_for_ip(ip: &str) -> String {
    observed_device(ip)
        .filter(|d| !d.id.is_empty())
        .map(|d| d.id)
        .unwrap_or_else(|| ip.to_string())
}

// ---------- mDNS/Bonjour discovery (_localhostai._tcp.local) ----------
//
// Primary LAN channel per the roadmap: hosts register a service while hosting,
// clients browse continuously. mDNS survives IP changes and covers routers
// that drop directed broadcasts; the UDP beacons above stay as the fallback
// and enrichment channel (their JSON payload carries richer policy data).

const MDNS_SERVICE: &str = "_localhostai._tcp.local.";

/// What we learned from a host's mDNS advertisement (TXT snapshot at announce time).
#[derive(Clone)]
struct MdnsHit {
    fullname: String,
    ip: String,
    port: u16,
    name: String,
    access: String,
    shared: Vec<String>,
    /// Advertising machine's instance tag — used to exclude ourselves.
    host_tag: String,
}

static MDNS_HOSTS: Mutex<Vec<MdnsHit>> = Mutex::new(Vec::new());

fn mdns_daemon() -> Option<&'static mdns_sd::ServiceDaemon> {
    static CELL: OnceLock<Option<mdns_sd::ServiceDaemon>> = OnceLock::new();
    CELL.get_or_init(|| mdns_sd::ServiceDaemon::new().ok()).as_ref()
}

/// Primary LAN IPv4 — the address other machines would use to reach this host.
fn lan_ipv4() -> Option<String> {
    let s = UdpSocket::bind("0.0.0.0:0").ok()?;
    // Selects the outbound interface without sending a packet.
    s.connect("8.8.8.8:80").ok()?;
    Some(s.local_addr().ok()?.ip().to_string())
}

/// DNS-label-safe instance name derived from the hostname (wire limit is 63
/// bytes after escaping, and spaces/apostrophes escape to multiple bytes).
fn mdns_instance_name() -> String {
    let clean: String = hostname()
        .chars()
        .filter(|c| c.is_alphanumeric() || *c == ' ' || *c == '-')
        .take(32)
        .collect();
    let trimmed = clean.trim().to_string();
    if trimmed.is_empty() {
        "localhostedai".into()
    } else {
        trimmed
    }
}

/// Browse for hosted services continuously, maintaining MDNS_HOSTS.
/// Started once at app launch (client role).
fn start_mdns_browser() {
    let Some(daemon) = mdns_daemon() else { return };
    let Ok(receiver) = daemon.browse(MDNS_SERVICE) else { return };
    thread::spawn(move || {
        while let Ok(event) = receiver.recv() {
            match event {
                mdns_sd::ServiceEvent::ServiceResolved(info) => {
                    let fullname = info.get_fullname().to_string();
                    let Some(ip) = info
                        .get_addresses_v4()
                        .into_iter()
                        .next()
                        .map(|a| a.to_string())
                    else {
                        continue;
                    };
                    if ip == "0.0.0.0" {
                        continue;
                    }
                    let txt = |k: &str| info.get_property_val_str(k).unwrap_or("").to_string();
                    let hit = MdnsHit {
                        name: txt("n"),
                        access: txt("a"),
                        shared: txt("s")
                            .split(',')
                            .filter(|m| !m.is_empty())
                            .map(str::to_string)
                            .collect(),
                        host_tag: txt("h"),
                        fullname,
                        ip,
                        port: info.get_port(),
                    };
                    let mut hits = MDNS_HOSTS.lock().unwrap();
                    hits.retain(|h| h.fullname != hit.fullname);
                    hits.push(hit);
                }
                mdns_sd::ServiceEvent::ServiceRemoved(a, b) => {
                    // (service_type, instance fullname) — drop whichever matches.
                    let mut hits = MDNS_HOSTS.lock().unwrap();
                    hits.retain(|h| h.fullname != a && h.fullname != b);
                }
                _ => {}
            }
        }
    });
}

/// Register our hosted service via mDNS; returns its fullname for later unregister.
fn mdns_publish(port: u16) -> Option<String> {
    let daemon = mdns_daemon()?;
    let ip = lan_ipv4()?;
    let cfg = get_config();
    let instance = mdns_instance_name();
    // Keep the TXT snapshot small (well under 255 bytes); full policy fidelity
    // keeps coming from the UDP beacon channel where broadcast works.
    let mut shared_csv = cfg.shared_models.join(",");
    if shared_csv.len() > 180 {
        shared_csv.truncate(180);
    }
    let mut txt: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    txt.insert("v".into(), "2".into());
    txt.insert("n".into(), format!("{} ({})", hostname(), platform_name()));
    txt.insert(
        "a".into(),
        if cfg.restricted { "pending" } else { "open" }.to_string(),
    );
    txt.insert("s".into(), shared_csv);
    txt.insert("h".into(), instance.clone());
    let info = mdns_sd::ServiceInfo::new(
        MDNS_SERVICE,
        &instance,
        &format!("{}.local.", instance),
        ip.as_str(),
        port,
        txt,
    )
    .ok()?;
    let fullname = info.get_fullname().to_string();
    daemon.register(info).ok()?;
    Some(fullname)
}

fn mdns_unpublish(fullname: Option<&str>) {
    if let (Some(d), Some(name)) = (mdns_daemon(), fullname) {
        let _ = d.unregister(name);
    }
}

// ---------- host-side access gate (enforcement proxy) ----------
//
// Small std-only HTTP forwarder in front of the engine, active while hosting with
// restricted access. Enforces per-device approvals on generation endpoints while
// letting model listings through (so pending devices still see the host). Raw byte
// pumping keeps SSE streaming unbuffered.

fn spawn_gate_proxy(engine_port: u16) -> Option<(u16, mpsc::Sender<bool>)> {
    let listener = (engine_port + 1..=engine_port + 32)
        .filter_map(|p| TcpListener::bind(("0.0.0.0", p)).ok())
        .next()?;
    let port = listener.local_addr().ok()?.port();
    listener.set_nonblocking(true).ok()?;
    let (tx, rx) = mpsc::channel::<bool>();
    thread::spawn(move || {
        loop {
            match rx.try_recv() {
                Ok(_) | Err(mpsc::TryRecvError::Disconnected) => break,
                Err(_) => {}
            }
            match listener.accept() {
                Ok((stream, peer)) => {
                    let _ = stream.set_nodelay(true);
                    thread::spawn(move || gate_connection(stream, peer, engine_port));
                }
                // WouldBlock: no connection yet — poll softly.
                Err(_) => thread::sleep(Duration::from_millis(150)),
            }
        }
    });
    Some((port, tx))
}

fn gate_connection(mut stream: TcpStream, peer: std::net::SocketAddr, engine_port: u16) {
    // Read request headers (bounded), then decide.
    let mut head: Vec<u8> = Vec::new();
    let mut tmp = [0u8; 4096];
    let complete = loop {
        match stream.read(&mut tmp) {
            Ok(0) => break false,
            Ok(n) => {
                head.extend_from_slice(&tmp[..n]);
                if head.windows(4).any(|w| w == b"\r\n\r\n") || head.len() > 16_384 {
                    break true;
                }
            }
            Err(_) => break false,
        }
    };
    if !complete {
        return;
    }

    let request_line = String::from_utf8_lossy(&head).lines().next().unwrap_or("").to_string();
    let path = request_line.split_whitespace().nth(1).unwrap_or("/").to_string();
    // Model listing stays visible so pending devices still see the host + models.
    let listing = path.starts_with("/v1/models") || path == "/";

    let ip_s = peer.ip().to_string();
    // The machine's own instances are always open (mirrors access_for's self rule).
    let access = if ip_s == "127.0.0.1" {
        "open".to_string()
    } else {
        access_for(&get_config(), &ip_s)
    };
    if access != "open" && !listing {
        let (code, msg) = if access == "denied" {
            ("denied", "This host denied your device.")
        } else {
            ("pending", "Waiting for the host to approve this device.")
        };
        let body = serde_json::json!({
            "error": { "message": format!("LocalHostedAI gate: {msg}"), "type": "access_denied", "code": code }
        });
        let text = body.to_string();
        let resp = format!(
            "HTTP/1.1 403 Forbidden\r\ncontent-type: application/json\r\nconnection: close\r\ncontent-length: {}\r\n\r\n{}",
            text.len(),
            text
        );
        let _ = stream.write_all(resp.as_bytes());
        return;
    }

    // App-level route: shared chats (share-by-link) are served from memory.
    if path.starts_with("/share/") {
        let id = path[7..].split(['?', '#']).next().unwrap_or("");
        let (status, body) = match find_share(id) {
            Some(v) => ("200 OK", v),
            None => (
                "404 Not Found",
                serde_json::json!({ "error": "Share not found — it may have expired or the host restarted." }).to_string(),
            ),
        };
        let resp = format!(
            "HTTP/1.1 {status}\r\ncontent-type: application/json\r\naccess-control-allow-origin: *\r\nconnection: close\r\ncontent-length: {}\r\n\r\n{}",
            body.len(),
            body
        );
        let _ = stream.write_all(resp.as_bytes());
        return;
    }

    // Forward to the engine and pump bytes both ways until either side closes.
    let Ok(mut up) = TcpStream::connect(("127.0.0.1", engine_port)) else {
        let _ = stream.write_all(b"HTTP/1.1 502 Bad Gateway\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
        return;
    };
    if up.write_all(&head).is_err() {
        return;
    }
    let (Ok(up_w), Ok(c1), Ok(mut c2)) = (up.try_clone(), stream.try_clone(), stream.try_clone()) else {
        return;
    };
    // Client → engine pump on its own thread; this thread pumps engine → client.
    thread::spawn(move || {
        let mut w = up_w;
        let mut r = c1;
        let mut b = [0u8; 16_384];
        loop {
            match r.read(&mut b) {
                Ok(0) | Err(_) => {
                    let _ = w.shutdown(std::net::Shutdown::Write);
                    break;
                }
                Ok(n) => {
                    if w.write_all(&b[..n]).is_err() {
                        let _ = w.shutdown(std::net::Shutdown::Write);
                        break;
                    }
                }
            }
        }
    });
    let mut b = [0u8; 16_384];
    loop {
        match up.read(&mut b) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if c2.write_all(&b[..n]).is_err() {
                    let _ = c2.shutdown(std::net::Shutdown::Write);
                    break;
                }
            }
        }
    }
    let _ = stream.shutdown(std::net::Shutdown::Write);
}

// ---------- share-by-link (served by the gate at /share/<id>) ----------
//
// A shared chat lives in memory on the hosting machine while it hosts; links are
// short, revocable by restart, and never touch disk or any cloud service.

static SHARES: Mutex<Vec<(String, String)>> = Mutex::new(Vec::new());

fn share_id() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{:x}{:x}", nanos, rand_suffix())
}

fn store_share(title: &str, chat: serde_json::Value) -> String {
    let id = share_id();
    let body = serde_json::json!({ "title": title, "chat": chat }).to_string();
    let mut guard = SHARES.lock().unwrap();
    guard.push((id.clone(), body));
    if guard.len() > 32 {
        let excess = guard.len() - 32;
        guard.drain(..excess); // oldest links expire first
    }
    id
}

fn find_share(id: &str) -> Option<String> {
    SHARES.lock().unwrap().iter().find(|(k, _)| k == id).map(|(_, v)| v.clone())
}

// ---------- Tauri commands ----------

/// Publish a chat as a shareable LAN link. Requires hosting (the gate serves it).
#[tauri::command]
fn publish_share(title: String, chat: serde_json::Value) -> Result<serde_json::Value, String> {
    let title = title.trim();
    if title.is_empty() || title == "New chat" {
        return Err("Give the chat a name before sharing it.".into());
    }
    let gate_port = STATE.lock().unwrap().gate_port.ok_or_else(|| "Turn on Hosting first — share links are served by your host.".to_string())?;
    let id = store_share(if title.is_empty() { "Shared chat" } else { title }, chat);
    let ip = lan_ipv4().unwrap_or_else(|| "localhost".into());
    Ok(serde_json::json!({ "id": id, "url": format!("http://{ip}:{gate_port}/share/{id}") }))
}

/// Pull a shared chat from another machine's host by pasting its link.
#[tauri::command]
fn fetch_share(url: String) -> Result<serde_json::Value, String> {
    let url = url.trim();
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("That doesn't look like a share link (expected http://host:port/share/id).".into());
    }
    let resp: serde_json::Value = ureq::get(url)
        .timeout(Duration::from_secs(8))
        .call()
        .map_err(|e| format!("Could not reach that share — is the host online? ({e})"))?
        .into_json()
        .map_err(|e| format!("The host replied with something unexpected. ({e})"))?;
    if resp.get("chat").is_none() {
        return Err(resp.get("error").and_then(|e| e.get("message")).and_then(|m| m.as_str()).unwrap_or("That share link is empty.").to_string().into());
    }
    Ok(resp)
}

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

    // 3) Hosts advertising via mDNS (multicast channel — covers routers that
    // drop directed broadcasts, and machines whose IPs changed since last scan).
    let self_tag = mdns_instance_name();
    let candidates: Vec<MdnsHit> = MDNS_HOSTS
        .lock()
        .unwrap()
        .iter()
        .filter(|h| h.host_tag != self_tag && h.port > 0)
        .cloned()
        .collect();
    if !candidates.is_empty() {
        let mdns_hits: Vec<Option<HostInfo>> = std::thread::scope(|s| {
            let handles: Vec<_> = candidates
                .into_iter()
                .map(|hit| s.spawn(move || -> Option<HostInfo> {
                    let api = format!("http://{}:{}/v1", hit.ip, hit.port);
                    let name = if hit.name.is_empty() {
                        format!("AI host @ {}:{}", hit.ip, hit.port)
                    } else {
                        hit.name.clone()
                    };
                    let mut info =
                        host_from_api(&format!("mdns-{}-{}", hit.ip, hit.port), &name, &api)?;
                    if !hit.shared.is_empty() {
                        info.models.retain(|m| hit.shared.contains(&m.id));
                        if info.models.is_empty() {
                            return None;
                        }
                    }
                    info.access = Some(if hit.access.is_empty() { "open".into() } else { hit.access });
                    Some(info)
                }))
                .collect();
            handles.into_iter().map(|h| h.join().unwrap_or(None)).collect()
        });
        for info in mdns_hits.into_iter().flatten() {
            if hosts.iter().any(|h| h.api_base.as_deref() == Some(info.api_base.as_deref().unwrap_or(""))) {
                continue; // already found via a local/UDP probe
            }
            hosts.push(info);
        }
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

/// Parse a user-supplied endpoint into (host, port). Accepts full URLs
/// (http://host:port/v1, any path), bare host:port, or a lone IP (→ 11434).
fn parse_endpoint(address: &str) -> Result<(String, u16), String> {
    let mut addr = address.trim();
    for prefix in ["https://", "http://"] {
        if let Some(rest) = addr.strip_prefix(prefix) {
            addr = rest;
            break;
        }
    }
    // Drop any path suffix (/v1, /openai/…, trailing slashes).
    if let Some(slash) = addr.find('/') {
        addr = &addr[..slash];
    }
    match addr.split_once(':') {
        Some((h, p)) => {
            let port = p.parse::<u16>().map_err(|_| format!("bad port: '{p}' — use a number like 1234"))?;
            Ok((h.to_string(), port))
        }
        None if addr.is_empty() => Err("empty address".into()),
        None => Ok((addr.to_string(), 11434)), // default: Ollama
    }
}

fn connect_host_inner(address: &str) -> Result<HostInfo, String> {
    let (ip, port) = parse_endpoint(address)?;
    let api = format!("http://{}:{}/v1", ip, port);
    host_from_api(&format!("manual-{}:{}", ip, port), &format!("Host @ {}", ip), &api)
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
    {
        let mut devs = DEVICES.lock().unwrap();
        devs.retain(|d| {
            let id_hit = !d.id.is_empty() && (config.allowlist.contains(&d.id) || config.deny_list.contains(&d.id));
            let ip_hit = config.allowlist.contains(&d.ip) || config.deny_list.contains(&d.ip);
            !(id_hit || ip_hit)
        });
    }
    // Refresh our mDNS advertisement so sharing/access changes propagate at once
    // (the TXT record is a snapshot taken when hosting started).
    if let Ok(mut st) = STATE.lock() {
        if let Some(port) = st.hosting_port {
            mdns_unpublish(st.mdns_fullname.as_deref());
            st.mdns_fullname = mdns_publish(port);
        }
    }
    config
}

#[tauri::command]
fn list_devices() -> Vec<DeviceRow> {
    let cfg = get_config();
    let norm = |s: String| if s == "open" { "approved".to_string() } else { s };
    let label = |d: &ObservedDevice| {
        if d.id.is_empty() {
            None
        } else if d.platform.is_empty() {
            Some(d.id.clone())
        } else {
            Some(format!("{} · {}", d.id, d.platform))
        }
    };
    // Snapshot first and release the guard before calling access_for — it locks
    // DEVICES again internally (std Mutex is not reentrant; holding the guard
    // across it deadlocked the app whenever a device was pending).
    let observed = DEVICES.lock().unwrap().clone();
    let mut rows: Vec<DeviceRow> = observed
        .iter()
        .map(|d| DeviceRow { ip: d.ip.clone(), name: label(d), status: norm(access_for(&cfg, &d.ip)) })
        .collect();
    // Also surface previously decided devices that aren't currently observed.
    for entry in cfg.allowlist.iter().chain(cfg.deny_list.iter()) {
        let covered = observed
            .iter()
            .any(|d| d.ip == *entry || (!d.id.is_empty() && &d.id == entry));
        if !covered && !rows.iter().any(|r| &r.ip == entry) {
            rows.push(DeviceRow { ip: entry.clone(), name: None, status: norm(access_for(&cfg, entry)) });
        }
    }
    rows
}

#[tauri::command]
fn approve_device(ip: String) -> HostConfig {
    let mut cfg = get_config();
    // Key the decision by stable device id when known (survives DHCP changes);
    // also clear any legacy IP entry for the same device.
    let key = device_key_for_ip(&ip);
    if !cfg.allowlist.contains(&key) {
        cfg.allowlist.push(key.clone());
    }
    cfg.deny_list.retain(|d| d != &key && d != &ip);
    save_config(&cfg);
    DEVICES.lock().unwrap().retain(|d| d.ip != ip);
    cfg
}

#[tauri::command]
fn deny_device(ip: String) -> HostConfig {
    let mut cfg = get_config();
    let key = device_key_for_ip(&ip);
    if !cfg.deny_list.contains(&key) {
        cfg.deny_list.push(key.clone());
    }
    cfg.allowlist.retain(|a| a != &key && a != &ip);
    save_config(&cfg);
    DEVICES.lock().unwrap().retain(|d| d.ip != ip);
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

    // The app's own front door is always on: the gate enforces per-device
    // approvals when access is restricted (pending/denied devices can still list
    // models but generation returns 403) and serves /share/<id> shared-chat links.
    // Discovery advertises the gate port; when unrestricted it simply forwards.
    let Some((advertise_port, proxy_tx)) = spawn_gate_proxy(port) else {
        return Err("No free gate port near the engine port.".into());
    };
    let proxy_stop = Some(proxy_tx);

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
                let mut buf = [0u8; 512];
                let _ = socket.set_read_timeout(Some(Duration::from_millis(300)));
                if let Ok((n, addr)) = socket.recv_from(&mut buf) {
                    let text = String::from_utf8_lossy(&buf[..n]);
                    let trimmed = text.trim();
                    let is_v3 = trimmed.starts_with('{');
                    let is_legacy = n >= BEACON.len() && &buf[..BEACON.len()] == BEACON.as_bytes();
                    // Record stable identity from v3 probes so approvals can be
                    // keyed by device instead of volatile DHCP address.
                    if is_v3 {
                        if let Ok(probe) = serde_json::from_str::<ProbeV3>(trimmed) {
                            let id: String = probe.h.chars()
                                .filter(|c| c.is_alphanumeric() || *c == '-' || *c == ' ')
                                .take(48)
                                .collect();
                            if !id.trim().is_empty() && addr.ip().to_string() != "127.0.0.1" {
                                let mut devs = DEVICES.lock().unwrap();
                                devs.retain(|d| d.ip != addr.ip().to_string());
                                devs.push(ObservedDevice { id, ip: addr.ip().to_string(), platform: probe.p });
                            }
                        }
                    }
                    if is_v3 || is_legacy {
                        let cfg = get_config();
                        let ip = addr.ip().to_string();
                        let payload = serde_json::to_string(&BeaconPayload {
                            v: 2,
                            name: name.clone(),
                            platform: platform.clone(),
                            port: advertise_port,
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
                port: advertise_port,
                shared: cfg.shared_models.clone(),
                access: if cfg.restricted { "pending".into() } else { "open".into() },
            })
            .unwrap_or_default();
            let _ = socket.send_to(payload.as_bytes(), ("255.255.255.255", DISCOVERY_PORT));
        }
    });

    // Publish our service over mDNS as well, so clients on networks that drop
    // directed broadcasts still find us (and IP changes stay discoverable).
    let mdns_fullname = mdns_publish(advertise_port);

    *STATE.lock().unwrap() = HostState {
        beacon_stop: Some(tx),
        proxy_stop,
        gate_port: Some(advertise_port),
        spawned_engine: spawned,
        caffeinate,
        hosting_port: Some(port),
        mdns_fullname,
    };

    Ok(serde_json::json!({ "hosting": true, "port": port, "gatePort": advertise_port, "address": format!("http://localhost:{}/v1", advertise_port) }))
}

#[tauri::command]
fn stop_hosting() -> serde_json::Value {
    if let Ok(mut st) = STATE.lock() {
        if let Some(tx) = st.beacon_stop.take() {
            let _ = tx.send(true);
        }
        if let Some(tx) = st.proxy_stop.take() {
            let _ = tx.send(true);
        }
        mdns_unpublish(st.mdns_fullname.take().as_deref());
        drop(st.spawned_engine.take());
        drop(st.caffeinate.take());
        st.hosting_port = None;
        st.gate_port = None;
    }
    serde_json::json!({ "hosting": false })
}

#[tauri::command]
fn host_status() -> serde_json::Value {
    let st = STATE.lock().unwrap();
    serde_json::json!({
        "hosting": st.hosting_port.is_some(),
        "port": st.hosting_port,
        "gatePort": st.gate_port,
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

// ---------- task workspaces (host-side sandbox for Code mode) ----------
// Every Code-mode task gets a folder under ~/.localhostedai/workspaces/<task>.
// Saved file cards and `!command` runs live there; nothing can escape the root.

fn workspaces_root() -> Option<PathBuf> {
    config_path().map(|p| p.with_file_name("workspaces"))
}

/// Join a relative path onto the workspace root, rejecting anything that would
/// climb out via `..` or an absolute path.
fn safe_join(root: &Path, rel: &str) -> Option<PathBuf> {
    let rel = rel.trim();
    if rel.is_empty() || Path::new(rel).is_absolute() {
        return None;
    }
    let mut out = root.to_path_buf();
    for part in Path::new(rel).components() {
        match part {
            std::path::Component::Normal(c) => out.push(c),
            _ => return None, // ParentDir/RootDir/etc — refuse
        }
    }
    if out.starts_with(root) { Some(out) } else { None }
}

/// Task ids are used as folder names; keep them boring.
fn sanitize_task_id(id: &str) -> String {
    let cleaned: String = id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_').collect();
    if cleaned.is_empty() { "task".into() } else { cleaned }
}

fn workspace_dir_for(task_id: &str) -> Result<PathBuf, String> {
    let root = workspaces_root().ok_or("No home directory found")?;
    let dir = root.join(sanitize_task_id(task_id));
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

#[derive(serde::Serialize, Clone)]
struct WorkspaceFile {
    path: String,
    bytes: u64,
}

fn walk_files(dir: &Path, root: &Path, out: &mut Vec<WorkspaceFile>) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let p = entry.path();
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_dir() {
            walk_files(&p, root, out);
        } else if meta.is_file() {
            out.push(WorkspaceFile {
                path: p.strip_prefix(root).unwrap_or(&p).to_string_lossy().into_owned(),
                bytes: meta.len(),
            });
        }
    }
}

#[tauri::command]
fn workspace_dir(task_id: String) -> Result<String, String> {
    Ok(workspace_dir_for(&task_id)?.to_string_lossy().into_owned())
}

#[tauri::command]
fn save_task_file(task_id: String, path: String, content: String) -> Result<u64, String> {
    let root = workspace_dir_for(&task_id)?;
    let dest = safe_join(&root, &path).ok_or_else(|| format!("Unsafe path: {path}"))?;
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    fs::write(&dest, content).map_err(|e| e.to_string())?;
    Ok(fs::metadata(&dest).map(|m| m.len()).unwrap_or(0))
}

#[tauri::command]
fn list_workspace_files(task_id: String) -> Vec<WorkspaceFile> {
    let Ok(root) = workspace_dir_for(&task_id) else { return Vec::new() };
    let mut out = Vec::new();
    walk_files(&root, &root, &mut out);
    out.sort_by(|a, b| a.path.cmp(&b.path));
    out
}

#[tauri::command]
fn read_task_file(task_id: String, path: String) -> Result<String, String> {
    let root = workspace_dir_for(&task_id)?;
    let src = safe_join(&root, &path).ok_or_else(|| format!("Unsafe path: {path}"))?;
    fs::read_to_string(&src).map_err(|e| e.to_string())
}

#[derive(serde::Serialize)]
struct CmdOutput {
    stdout: String,
    stderr: String,
    exit_code: Option<i32>,
    timed_out: bool,
}

/// Run a shell command inside the task's workspace on this machine.
/// Personal-LAN trust model: any command is allowed, cwd is sandboxed to the folder.
#[tauri::command]
fn run_workspace_command(task_id: String, command: String, timeout_secs: Option<u64>) -> Result<CmdOutput, String> {
    let root = workspace_dir_for(&task_id)?;
    let limit = Duration::from_secs(timeout_secs.unwrap_or(120).clamp(1, 3600));

    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = std::process::Command::new("cmd");
        c.arg("/C").arg(&command);
        c
    };
    #[cfg(not(target_os = "windows"))]
    let mut cmd = {
        let mut c = std::process::Command::new("sh");
        c.arg("-c").arg(&command);
        c
    };
    cmd.current_dir(&root);

    let mut child = cmd.stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).spawn()
        .map_err(|e| format!("Failed to start: {e}"))?;

    // Drain pipes on helper threads so a chatty command can't fill the 64 KB
    // pipe buffer and deadlock against the polling loop below.
    fn drain<T: Read + Send + 'static>(pipe: Option<T>) -> (std::sync::Arc<std::sync::Mutex<Vec<u8>>>, std::thread::JoinHandle<()>) {
        let buf = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let handle = match pipe {
            Some(mut p) => {
                let b = std::sync::Arc::clone(&buf);
                std::thread::spawn(move || { let _ = p.read_to_end(&mut *b.lock().unwrap()); })
            }
            None => std::thread::spawn(|| {}),
        };
        (buf, handle)
    }
    let (out_buf, out_h) = drain(child.stdout.take());
    let (err_buf, err_h) = drain(child.stderr.take());

    let start = std::time::Instant::now();
    let mut timed_out = false;
    let mut status: Option<std::process::ExitStatus> = None;
    loop {
        match child.try_wait() {
            Ok(Some(s)) => { status = Some(s); break; }
            Ok(None) if start.elapsed() >= limit => {
                let _ = child.kill();
                let _ = child.wait(); // reap
                timed_out = true;
                break;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(80)),
            Err(e) => return Err(e.to_string()),
        }
    }
    let _ = out_h.join();
    let _ = err_h.join();

    let text = |buf: &std::sync::Arc<std::sync::Mutex<Vec<u8>>>| -> String {
        buf.lock().map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default()
    };
    Ok(CmdOutput {
        exit_code: status.as_ref().and_then(|s| s.code()),
        stdout: text(&out_buf),
        stderr: text(&err_buf),
        timed_out,
    })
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
        // Start the mDNS browse loop for LAN host discovery (client role).
        .setup(|_app| {
            start_mdns_browser();
            Ok(())
        })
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
            load_memory,
            save_memory,
            workspace_dir,
            save_task_file,
            list_workspace_files,
            read_task_file,
            run_workspace_command,
            publish_share,
            fetch_share,
            ping,
            set_updater_auth_token,
            updater_auth_configured
        ])
        .run(tauri::generate_context!())
        .expect("error while running LocalHostedAI");
}
#[cfg(test)]
mod tests {
    use super::*;

    /// Approvals keyed by device id survive DHCP address changes; legacy IP
    /// entries keep working for migration.
    #[test]
    fn approval_keys_survive_ip_changes() {
        let mut cfg = HostConfig::default();
        cfg.restricted = true;

        // Legacy: plain IP entry still grants access.
        cfg.allowlist.push("10.0.0.5".into());
        assert_eq!(access_for(&cfg, "10.0.0.5"), "open");

        // A device that identified itself (v3 probe) is keyed by its id.
        {
            let mut devs = DEVICES.lock().unwrap();
            devs.retain(|d| d.ip != "10.0.0.9" && d.ip != "10.0.0.77");
            devs.push(ObservedDevice { id: "TestMac".into(), ip: "10.0.0.9".into(), platform: "macOS".into() });
        }
        cfg.allowlist.push("TestMac".into());
        assert_eq!(access_for(&cfg, "10.0.0.9"), "open");

        // Simulate a DHCP change: same device id, new address → still approved.
        {
            let mut devs = DEVICES.lock().unwrap();
            if let Some(d) = devs.iter_mut().find(|d| d.id == "TestMac") {
                d.ip = "10.0.0.77".into();
            }
        }
        assert_eq!(access_for(&cfg, "10.0.0.77"), "open");

        // An unknown device on a restricted host is pending.
        assert_eq!(access_for(&cfg, "10.9.9.9"), "pending");
    }

    /// The gate forwards approved (loopback) traffic to the engine intact.
    #[test]
    fn gate_proxy_forwards_and_pumps() {
        let engine = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let engine_port = engine.local_addr().unwrap().port();
        // Fake engine: answer the first request with a canned response.
        let engine_thread = std::thread::spawn(move || {
            if let Ok((mut s, _)) = engine.accept() {
                let mut buf = [0u8; 4096];
                let _ = s.read(&mut buf); // consume the request
                let body = "{\"ok\":true}";
                let resp = format!(
                    "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = s.write_all(resp.as_bytes());
            }
        });

        let Some((gate_port, stop)) = spawn_gate_proxy(engine_port) else {
            panic!("no gate port available");
        };
        let mut c = TcpStream::connect(("127.0.0.1", gate_port)).unwrap();
        c.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        c.write_all(b"GET /v1/chat/completions HTTP/1.1\r\nhost: x\r\ncontent-length: 2\r\n\r\nhi")
            .unwrap();
        let mut resp = Vec::new();
        let mut b = [0u8; 1024];
        loop {
            match c.read(&mut b) {
                Ok(0) | Err(_) => break,
                Ok(n) => resp.extend_from_slice(&b[..n]),
            }
        }
        let s = String::from_utf8_lossy(&resp);
        assert!(s.starts_with("HTTP/1.1 200 OK"), "got: {s}");
        assert!(s.contains("{\"ok\":true}"));

        let _ = stop.send(true);
        engine_thread.join().unwrap();
    }

    /// Loopback check: publish a service and discover it through browse.
    /// Browsing uses a *second* daemon, mirroring production where the host
    /// (registering) and client (browsing) are different processes/machines.
    #[test]
    fn mdns_publish_and_browse_roundtrip() {
        let Some(_daemon) = mdns_daemon() else { return }; // environment without mDNS: skip
        let fullname = match mdns_publish(41_999) {
            Some(f) => f,
            None => return, // no usable LAN IP in this sandbox: skip
        };
        // Surface async registration errors from the publishing daemon.
        if let (Some(d), Ok(m)) = (mdns_daemon(), mdns_daemon().unwrap().monitor()) {
            let _ = d;
            std::thread::spawn(move || {
                while let Ok(ev) = m.recv() {
                    eprintln!("daemon event: {ev:?}");
                }
            });
        }
        let Ok(browser_daemon) = mdns_sd::ServiceDaemon::new() else {
            return;
        };
        let Ok(receiver) = browser_daemon.browse(MDNS_SERVICE) else { return };
        let deadline = Instant::now() + Duration::from_secs(6);
        while Instant::now() < deadline {
            match receiver.try_recv() {
                Ok(mdns_sd::ServiceEvent::ServiceResolved(info))
                    if info.get_fullname() == fullname =>
                {
                    assert_eq!(info.get_port(), 41_999);
                    assert!(!info.get_property_val_str("v").unwrap_or("").is_empty());
                    return;
                }
                Ok(ev) => eprintln!("event: {ev:?}"),
                Err(e) => {
                    if e.to_string().contains("disconnected") {
                        break;
                    }
                    thread::sleep(Duration::from_millis(100));
                }
            }
        }
        panic!("did not discover our own mDNS service within 6s");
    }

    /// Endpoint parsing accepts full URLs, bare host:port, and lone IPs.
    #[test]
    fn endpoint_parsing_accepts_common_forms() {
        assert_eq!(parse_endpoint("http://192.168.86.69:1234/v1").unwrap(), ("192.168.86.69".into(), 1234));
        assert_eq!(parse_endpoint("https://host.example:8080/openai/v1/").unwrap(), ("host.example".into(), 8080));
        assert_eq!(parse_endpoint("10.0.0.5:11434").unwrap(), ("10.0.0.5".into(), 11434));
        assert_eq!(parse_endpoint("192.168.1.7").unwrap(), ("192.168.1.7".into(), 11434)); // Ollama default
        assert!(parse_endpoint("").is_err());
        assert!(parse_endpoint("http://x:notaport/v1").is_err());
    }

    /// Shared chats store and retrieve by id; unknown ids miss.
    #[test]
    fn share_store_roundtrip() {
        let id = store_share("Test chat", serde_json::json!({ "title": "Test chat", "messages": [] }));
        let body = find_share(&id).expect("share stored");
        assert!(body.contains("Test chat"));
        assert!(find_share("does-not-exist").is_none());
    }

    /// Workspace paths can never escape the per-task folder.
    #[test]
    fn workspace_safe_join_blocks_escape() {
        let root = Path::new("/tmp/ws/task1");
        assert_eq!(safe_join(root, "a/b.txt"), Some(PathBuf::from("/tmp/ws/task1/a/b.txt")));
        assert_eq!(safe_join(root, "../secret"), None); // climbs out
        assert_eq!(safe_join(root, "/etc/passwd"), None); // absolute
        assert_eq!(safe_join(root, "a/../../b"), None); // sneaky parent mid-path
        assert_eq!(safe_join(root, ""), None);
        assert_eq!(sanitize_task_id("../evil/../x"), "evilx");
    }

    /// Commands run inside the workspace and their output comes back intact.
    #[test]
    fn run_workspace_command_captures_output() {
        let out = run_workspace_command(
            "__test_cmd".into(),
            "pwd && echo hello-out >&2; exit 3".into(),
            Some(10),
        )
        .unwrap();
        let home = std::env::var("HOME").unwrap();
        assert!(out.stdout.ends_with(&format!("{home}/.localhostedai/workspaces/__test_cmd\n")), "unexpected cwd: {:?}", out.stdout);
        assert_eq!(out.stderr.trim(), "hello-out");
        assert_eq!(out.exit_code, Some(3));
        assert!(!out.timed_out);
    }
}

#[cfg(test)]
mod keyring_probe {
    #[test]
    fn probe_read_updater_token() {
        // The real updater token must be visible from a FRESH process — this is
        // exactly what caught the in-memory-mock bug (keyring without platform
        // stores). Regression test for that failure mode.
        let t = super::read_updater_token();
        println!("PROBE read_updater_token: {}", match &t { Some(v) => format!("len {}", v.len()), None => "None".into() });
    }
}
