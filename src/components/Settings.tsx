import { useEffect, useRef, useState } from "react";
import {
  approveDevice, checkForUpdates, connectByAddress, denyDevice, getAppInfo, getHostConfig, getStorageInfo, installUpdate, isTauri, listDevices, loadState,
  pullModel, saveHostConfig, setUpdaterAuthToken, startHosting, stopHosting, updaterAuthConfigured,
  type AppInfo, type DeviceRow, type HostConfig, type HostInfo, type UpdateCheck,
} from "../lib/api";

export type SettingsTab = "general" | "hosting" | "data" | "about";

interface Props {
  // ----- memory (General tab) -----
  memoryEnabled?: boolean;
  onToggleMemory?: (enabled: boolean) => void;
  memoryText?: string;
  onSaveMemory?: (text: string) => void;
  tab: SettingsTab;
  setTab: (t: SettingsTab) => void;
  theme: "light" | "dark";
  setTheme: (t: "light" | "dark") => void;
  hosts: HostInfo[];
  onRefreshHosts?: () => void;
  /** Remove a custom endpoint from the live host list too (App-side state). */
  onRemoveCustomEndpoint?: (address: string) => void;
  onResetAll?: () => void;
}

const DEFAULT_CONFIG: HostConfig = { sharedModels: [], allowlist: [], denyList: [], restricted: false, keepAwake: true, customEndpoints: [], hostingEnabled: false };

/** Normalize an endpoint address for dedupe/comparison. */
const normAddr = (s: string) => s.trim().replace(/\/+$/, "").replace(/\/v1$/i, "");

/** Memory card: view/edit/forget saved memory + on/off toggle (General tab). */
function MemoryCard({ enabled, text, onToggle, onSave }:{
  enabled: boolean;
  text: string;
  onToggle: (b: boolean) => void;
  onSave: (t: string) => void;
}) {
  const [draft, setDraft] = useState(text);
  const [savedFlash, setSavedFlash] = useState(false);
  // Follow the stored memory when it changes elsewhere (or loads late).
  useEffect(() => { setDraft(text); }, [text]);

  return (
    <div className="card">
      <div className="rowline" style={{ borderTop: "none", paddingTop: 0 }}>
        <div>
          Memory
          <div className="sub">Facts every chat should remember — injected as context for whichever host serves you. Stored locally in memory.md; never leaves your machine.</div>
        </div>
        <label className="switch"><input type="checkbox" checked={enabled} onChange={(e) => onToggle(e.target.checked)} /><span className="slider" /></label>
      </div>
      {enabled && (
        <>
          <textarea
            className="inp" rows={5}
            style={{ width: "100%", marginTop: 8, resize: "vertical", fontFamily: "var(--mono)", fontSize: 12 }}
            placeholder={"e.g. I prefer concise answers.\nI'm working on the LocalHostedAI roadmap."}
            value={draft} onChange={(e) => setDraft(e.target.value)}
          />
          <div className="rowline" style={{ borderTop: "none", padding: "6px 0 0" }}>
            <div>{savedFlash && <span style={{ color: "var(--green)", fontSize: 12.5 }}>Saved ✓</span>}</div>
            <div style={{ display: "flex", gap: 6 }}>
              <button className="btn danger-ghost" onClick={() => { setDraft(""); onSave(""); }}>Forget everything</button>
              <button
                className="btn primary"
                onClick={() => { onSave(draft); setSavedFlash(true); window.setTimeout(() => setSavedFlash(false), 1500); }}
              >Save memory</button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

export default function Settings({ tab, setTab, theme, setTheme, hosts, onRefreshHosts, onRemoveCustomEndpoint, onResetAll, memoryEnabled, onToggleMemory, memoryText, onSaveMemory }: Props) {
  const [refreshing, setRefreshing] = useState(false);
  // ----- custom endpoints card (General tab) -----
  const [epInput, setEpInput] = useState("");
  const [epErr, setEpErr] = useState<string | null>(null);
  const [epBusy, setEpBusy] = useState(false);
  // ----- hosting runtime state -----
  const [hostingOn, setHostingOn] = useState(false);
  const [hostErr, setHostErr] = useState<string | null>(null);
  const [realAddress, setRealAddress] = useState<string | null>(null);
  const busyRef = useRef(false);

  // ----- persisted config + devices + info -----
  const [cfg, setCfg] = useState<HostConfig>(DEFAULT_CONFIG);
  const [devices, setDevices] = useState<DeviceRow[]>([]);
  const [pullName, setPullName] = useState("");
  const [pullMsg, setPullMsg] = useState<string | null>(null);
  const [storage, setStorage] = useState<{ path: string; sessionsBytes: number; configBytes: number } | null>(null);
  const [counts, setCounts] = useState({ chats: 0, tasks: 0 });
  const [info, setInfo] = useState<AppInfo | null>(null);

  // ----- auto-update state (About tab) -----
  type UpdateState =
    | { kind: "idle" }
    | { kind: "checking" }
    | { kind: "result"; check: UpdateCheck }
    | { kind: "installing"; pct: number | null }
    | { kind: "error"; message: string };
  const [upd, setUpd] = useState<UpdateState>({ kind: "idle" });

  // ----- updater token (one-time setup, stored in the OS credential manager) -----
  const [tokenConfigured, setTokenConfigured] = useState<boolean | null>(null);
  const [tokenInput, setTokenInput] = useState("");
  const [tokenMsg, setTokenMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!isTauri || tab !== "about") return;
    updaterAuthConfigured().then(setTokenConfigured).catch(() => setTokenConfigured(null));
  }, [tab]);

  const doSaveToken = async () => {
    try {
      await setUpdaterAuthToken(tokenInput);
      setTokenInput("");
      setTokenMsg("Saved. Restart the app so update requests pick it up.");
      setTokenConfigured(await updaterAuthConfigured());
    } catch (e: any) { setTokenMsg(String(e?.message ?? e)); }
  };

  // The local engine's real installed models are what we can share/pull.
  const localEngine = hosts.find((h) => h.online && h.apiBase?.includes("localhost"));
  const installedModels = localEngine?.models ?? [];

  useEffect(() => { getHostConfig().then(setCfg).catch(() => {}); }, []);
  useEffect(() => { getAppInfo().then(setInfo).catch(() => {}); }, []);
  useEffect(() => { loadState().then((s) => setCounts({ chats: s?.chats?.length ?? 0, tasks: s?.codeTasks?.length ?? 0 })); }, [tab]);

  // Poll real host status + device list while the Hosting tab is open.
  useEffect(() => {
    if (!isTauri || tab !== "hosting") return;
    let alive = true;
    const poll = async () => {
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const st = await invoke<{ hosting: boolean; port: number | null }>("host_status");
        if (!alive || busyRef.current) return;
        setHostingOn(st.hosting);
        setRealAddress(st.port ? `http://localhost:${st.port}/v1` : null);
      } catch { /* not ready */ }
      listDevices().then((d) => { if (alive) setDevices(d); }).catch(() => {});
    };
    poll();
    const t = window.setInterval(poll, 3000);
    return () => { alive = false; window.clearInterval(t); };
  }, [tab]);

  useEffect(() => {
    if (tab === "data") getStorageInfo().then((s) => setStorage(s)).catch(() => {});
  }, [tab]);

  const persist = async (next: HostConfig) => {
    setCfg(next);
    try { await saveHostConfig(next); } catch (e) { setHostErr(String(e)); }
  };

  /** Verify an endpoint answers, then persist it for startup auto-reconnect. */
  const addEndpoint = async () => {
    const addr = epInput.trim();
    if (!addr || epBusy) return;
    setEpBusy(true);
    setEpErr(null);
    try {
      await connectByAddress(addr); // fails fast with a clear error when unreachable
      const list = cfg.customEndpoints ?? [];
      if (!list.some((a) => normAddr(a) === normAddr(addr))) {
        await persist({ ...cfg, customEndpoints: [...list, addr] });
      }
      setEpInput("");
    } catch (e: any) {
      setEpErr(String(e?.message ?? e));
    } finally {
      setEpBusy(false);
    }
  };

  const removeEndpoint = async (addr: string) => {
    await persist({ ...cfg, customEndpoints: (cfg.customEndpoints ?? []).filter((a) => normAddr(a) !== normAddr(addr)) });
    onRemoveCustomEndpoint?.(addr);
  };

  const toggleShared = async (modelId: string, on: boolean) => {
    // Empty list means "share everything". Toggling builds an explicit list.
    let next: string[];
    if (on) {
      next = [...new Set([...cfg.sharedModels, modelId])];
    } else {
      const base = cfg.sharedModels.length === 0 ? installedModels.map((m) => m.id) : cfg.sharedModels;
      next = base.filter((id) => id !== modelId);
    }
    await persist({ ...cfg, sharedModels: next });
  };

  const toggleHosting = async (on: boolean) => {
    busyRef.current = true;
    setHostErr(null);
    try {
      if (on) {
        const res = await startHosting(11434);
        setRealAddress(res.address ?? null);
        // Remember the choice so hosting resumes on app start.
        void persist({ ...cfg, hostingEnabled: true });
      } else {
        await stopHosting();
        setRealAddress(null);
        void persist({ ...cfg, hostingEnabled: false });
      }
      setHostingOn(on);
    } catch (e: any) {
      setHostErr(String(e?.message ?? e));
    } finally {
      busyRef.current = false;
    }
  };

  const doPull = async () => {
    if (!pullName.trim()) return;
    try { setPullMsg(await pullModel(pullName.trim())); setPullName(""); }
    catch (e: any) { setPullMsg(String(e?.message ?? e)); }
  };

  const doCheckUpdates = async () => {
    setUpd({ kind: "checking" });
    try { setUpd({ kind: "result", check: await checkForUpdates() }); }
    catch (e: any) { setUpd({ kind: "error", message: String(e?.message ?? e) }); }
  };

  const doInstallUpdate = async () => {
    setUpd({ kind: "installing", pct: null });
    try {
      await installUpdate((p) =>
        setUpd({ kind: "installing", pct: p.total ? Math.min(99, Math.round((p.received / p.total) * 100)) : null })
      );
      // relaunch() restarts the app — this line is only reached if that fails.
      setUpd({ kind: "idle" });
    } catch (e: any) { setUpd({ kind: "error", message: String(e?.message ?? e) }); }
  };

  const kb = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

  return (
    <div className="settingsbody">
      <nav className="setnav">
        <h3>Settings</h3>
        <button className={tab === "general" ? "active" : ""} onClick={() => setTab("general")}>General</button>
        <button className={tab === "hosting" ? "active" : ""} onClick={() => setTab("hosting")}>Hosting</button>
        <button className={tab === "data" ? "active" : ""} onClick={() => setTab("data")}>Data &amp; Storage</button>
        <button className={tab === "about" ? "active" : ""} onClick={() => setTab("about")}>About</button>
      </nav>

      {tab === "general" && (
        <div className="setcontent">
          <h2>General</h2>
          <div className="desc">Appearance and app-wide preferences.</div>

          <div className="card">
            <h4>Appearance</h4>
            <div className="cdesc">Warm light theme or dark — matches the Claude Desktop look.</div>
            <div className="radio-group">
              <div className={`radio-card ${theme === "light" ? "sel" : ""}`} onClick={() => setTheme("light")}>☀ Light</div>
              <div className={`radio-card ${theme === "dark" ? "sel" : ""}`} onClick={() => setTheme("dark")}>● Dark</div>
            </div>
          </div>

          <MemoryCard
            enabled={memoryEnabled ?? true}
            text={memoryText ?? ""}
            onToggle={(b) => onToggleMemory?.(b)}
            onSave={(t) => onSaveMemory?.(t)}
          />

          <div className="card">
            <h4>Network</h4>
            <div className="cdesc">LocalHostedAI never needs the internet after models are downloaded — discovery and chat run entirely on your LAN.</div>
            <div className="rowline">
              <div>Discovery method<div className="sub">mDNS + LAN beacons with manual IP fallback</div></div>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                <span style={{ fontSize: 12.5, color: "var(--green)", fontWeight: 600 }}>● {hosts.filter((h) => h.online).length} host{hosts.length === 1 ? "" : "s"} found</span>
                <button
                  title="Search for hosts again now"
                  disabled={refreshing}
                  onClick={() => {
                    setRefreshing(true);
                    onRefreshHosts?.();
                    window.setTimeout(() => setRefreshing(false), 2500); // scans take ~2-3s; brief cooldown
                  }}
                  style={{ background: "none", border: "1px solid var(--border)", borderRadius: 6, cursor: refreshing ? "default" : "pointer", color: "var(--text-faint)", fontSize: 12, lineHeight: 1, padding: "4px 8px" }}
                >{refreshing ? "…" : "↻ Refresh"}</button>
              </span>
            </div>
          </div>

          <div className="card">
            <h4>Custom endpoints</h4>
            <div className="cdesc">Add any OpenAI-compatible server (LM Studio, Bionic, vLLM, a friend's PC…). Endpoints are saved and reconnected automatically on startup — then pick their models in the chat model menu.</div>
            {(cfg.customEndpoints ?? []).length > 0 && (
              <div style={{ marginTop: 8 }}>
                {(cfg.customEndpoints ?? []).map((a) => (
                  <div className="rowline" key={a} style={{ borderTop: "none", padding: "4px 0" }}>
                    <span style={{ fontFamily: "var(--mono)", fontSize: 12, overflow: "hidden", textOverflow: "ellipsis" }}>{a}</span>
                    <button
                      title="Remove this endpoint"
                      onClick={() => removeEndpoint(a)}
                      style={{ background: "none", border: "none", cursor: "pointer", color: "var(--text-faint)", fontSize: 13 }}
                    >✕</button>
                  </div>
                ))}
              </div>
            )}
            <div style={{ display: "flex", gap: 6, marginTop: 8 }}>
              <input
                className="inp" style={{ flex: 1, fontSize: 12.5 }}
                placeholder="http://192.168.1.42:1234/v1"
                value={epInput} onChange={(e) => { setEpInput(e.target.value); setEpErr(null); }}
                onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addEndpoint(); } }}
              />
              <button className="btn" disabled={epBusy || !epInput.trim()} onClick={addEndpoint}>{epBusy ? "Checking…" : "+ Add"}</button>
            </div>
            {epErr && <div style={{ fontSize: 12, color: "#C0392B", marginTop: 6 }}>{epErr}</div>}
          </div>
        </div>
      )}

      {tab === "hosting" && (
        <div className="setcontent">
          <h2>Hosting</h2>
          <div className="desc">Share AI models from this machine with devices on your local network.</div>

          <div className="card">
            <div className="rowline" style={{ borderTop: "none", paddingTop: 0 }}>
              <div>
                <b style={{ fontSize: 14 }}>Host models for my network</b>
                <div className="sub">Turns this machine into a local AI server. Others on the same Wi‑Fi can chat with your models.</div>
              </div>
              <label className="switch"><input type="checkbox" checked={hostingOn} onChange={(e) => toggleHosting(e.target.checked)} /><span className="slider" /></label>
            </div>
            {hostErr && <div style={{ color: "var(--red)", fontSize: 12.5, marginTop: 8 }}>{hostErr}</div>}
            {hostingOn && (
              <div className="serverstat" style={{ marginTop: 12 }}>
                <div><b>Status</b><span className="pill">● Hosting on LAN</span></div>
                <div><b>Engine</b><span className="v">{localEngine ? localEngine.name.replace(/^This \S+ /, "") : "Ollama"}</span></div>
                <div><b>Address</b><span className="v">{realAddress ?? "starting…"} ⧉</span></div>
              </div>
            )}
          </div>

          <div className="card">
            <h4>Shared models</h4>
            <div className="cdesc">
              {cfg.sharedModels.length === 0
                ? "Sharing everything you have installed. Toggle a model off to share only the ones you keep on."
                : `Sharing ${cfg.sharedModels.length} of your model${cfg.sharedModels.length === 1 ? "" : "s"}.`}{" "}
              Changes apply instantly to devices on your network.
            </div>
            {installedModels.length === 0 && (
              <div className="cdesc">No local engine detected — start Ollama or LM Studio to manage models here.</div>
            )}
            {installedModels.map((m) => {
              const shared = cfg.sharedModels.length === 0 ? true : cfg.sharedModels.includes(m.id);
              return (
                <div className="rowline" key={m.id}>
                  <div>{m.name}{m.quant && ` · ${m.quant}`}<div className="sub">{m.sizeGb ? `${m.sizeGb} GB` : "size unknown"} — {shared ? "shared with your network" : "private (this machine only)"}</div></div>
                  <label className="switch">
                    <input type="checkbox" checked={shared} onChange={(e) => toggleShared(m.id, e.target.checked)} />
                    <span className="slider" />
                  </label>
                </div>
              );
            })}
            <div className="rowline" style={{ borderTop: "none" }}>
              <input
                className="inp" style={{ flex: 1 }} placeholder="Pull a model — e.g. qwen3:32b (Ollama)"
                value={pullName} onChange={(e) => setPullName(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") doPull(); }}
              />
              <button className="btn primary" onClick={doPull}>Pull</button>
            </div>
            {pullMsg && <div style={{ fontSize: 12, color: "var(--text-soft)", marginTop: 6 }}>{pullMsg}</div>}
          </div>

          <div className="card">
            <h4>Devices &amp; access</h4>
            <div className="cdesc">Decide who on your network can use this host. Pending devices appear here when they probe for hosts.</div>
            <div className="rowline" style={{ borderTop: "none" }}>
              <div>Require approval for new devices<div className="sub">When off, any device on the LAN can connect</div></div>
              <label className="switch"><input type="checkbox" checked={cfg.restricted} onChange={(e) => persist({ ...cfg, restricted: e.target.checked })} /><span className="slider" /></label>
            </div>
            {devices.length === 0 && <div className="cdesc" style={{ marginTop: 8 }}>No devices have requested access{hostingOn ? " yet — they'll show up here automatically." : ". Turn on hosting to start listening."}</div>}
            {devices.map((d) => (
              <div className="devrow" key={d.ip}>
                <span className="avatar" style={{ background: d.status === "approved" ? "#7A9E7E" : d.status === "denied" ? "#8C8C97" : "#B0825B" }}>
                  {d.status === "pending" ? "?" : (d.name ?? d.ip).slice(-1)}
                </span>
                <div>
                  <div style={{ fontSize: 13.5 }}>{d.name ?? d.ip}{" "}
                    {(d.status === "pending" || d.status === "denied") && (
                      <span style={{ color: d.status === "denied" ? "var(--text-faint)" : "var(--accent)", fontSize: 11, fontWeight: 700 }}>
                        · {d.status.toUpperCase()}
                      </span>
                    )}
                  </div>
                  <div style={{ fontSize: 11.5, color: "var(--text-faint)" }}>{d.name && <span style={{ fontFamily: "var(--mono)", marginRight: 6 }}>{d.ip}</span>}{d.status === "approved" ? "Approved device" : d.status === "denied" ? "Denied — reset to allow again" : "Requested access"}</div>
                </div>
                <div style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
                  {d.status !== "approved" && <button className="btn primary" onClick={() => approveDevice(d.ip).then(() => listDevices().then(setDevices))}>Approve</button>}
                  {d.status === "pending" && <button className="btn danger-ghost" onClick={() => denyDevice(d.ip).then(() => listDevices().then(setDevices))}>Deny</button>}
                  {d.status !== "pending" && (
                    <button className="btn" onClick={async () => { await persist({ ...cfg, allowlist: cfg.allowlist.filter((a) => a !== d.ip), denyList: cfg.denyList.filter((x) => x !== d.ip) }); listDevices().then(setDevices); }}>Reset</button>
                  )}
                </div>
              </div>
            ))}
          </div>

          <div className="card">
            <h4>Serving options</h4>
            <div className="cdesc">Applied when this app launches the engine and advertised to clients.</div>
            <div className="rowline">
              <div>Parallel requests<div className="sub">How many chats the engine serves at once</div></div>
              <select className="inp" value={cfg.parallel ?? 2} onChange={(e) => persist({ ...cfg, parallel: Number(e.target.value) })}>
                <option value={1}>1</option><option value={2}>2 (recommended)</option><option value={4}>4</option>
              </select>
            </div>
            <div className="rowline">
              <div>Max context length<div className="sub">Lower = faster, uses less memory</div></div>
              <select className="inp" value={cfg.maxContext ?? 8192} onChange={(e) => persist({ ...cfg, maxContext: Number(e.target.value) })}>
                <option value={4096}>4096 tokens</option><option value={8192}>8192 tokens</option><option value={16384}>16384 tokens</option>
              </select>
            </div>
            <div className="rowline">
              <div>Keep this machine awake while hosting<div className="sub">Runs a system sleep-prevention lock (caffeinate) for as long as hosting is on</div></div>
              <label className="switch"><input type="checkbox" checked={cfg.keepAwake !== false} onChange={(e) => persist({ ...cfg, keepAwake: e.target.checked })} /><span className="slider" /></label>
            </div>
          </div>
        </div>
      )}

      {tab === "data" && (
        <div className="setcontent">
          <h2>Data &amp; Storage</h2>
          <div className="desc">Everything is stored locally on this machine. Nothing leaves your network.</div>

          <div className="card">
            <h4>Sessions</h4>
            <div className="cdesc">{counts.chats} chat{counts.chats === 1 ? "" : "s"} · {counts.tasks} code task{counts.tasks === 1 ? "" : "s"} saved on this device.</div>
            {storage ? (
              <>
                <div className="rowline"><div>Sessions file<div className="sub">{storage.path}/sessions.json</div></div><span style={{ fontFamily: "var(--mono)", fontSize: 12.5 }}>{kb(storage.sessionsBytes)}</span></div>
                <div className="rowline"><div>Host config<div className="sub">{storage.path}/config.json — sharing, devices, serving options</div></div><span style={{ fontFamily: "var(--mono)", fontSize: 12.5 }}>{kb(storage.configBytes)}</span></div>
              </>
            ) : (
              <div className="cdesc">Storage details are available in the desktop app.</div>
            )}
          </div>

          <div className="card">
            <h4>Clear data</h4>
            <div className="cdesc">Deletes all chats and code tasks. Models, host config and device approvals are kept.</div>
            <button className="btn danger-ghost" onClick={() => { onResetAll?.(); setCounts({ chats: 0, tasks: 0 }); }}>Clear all sessions</button>
          </div>
        </div>
      )}

      {tab === "about" && (
        <div className="setcontent">
          <h2>About</h2>
          <div className="desc">LocalHostedAI — like Claude, but on your own network.</div>

          <div className="card">
            <h4>✳ LocalHostedAI</h4>
            <div className="cdesc" style={{ marginBottom: 0 }}>
              Version {info?.version ?? "0.1.0"} · one installable app where anyone on your LAN can host AI models and everyone else consumes them — no accounts, no API keys, nothing leaves home.
            </div>
          </div>

          <div className="card">
            <h4>App updates</h4>
            {!isTauri && <div className="cdesc">Updates are managed by the desktop installer.</div>}
            {isTauri && (
              <>
                <div className="cdesc">
                  LocalHostedAI checks the update proxy for signed releases from private GitHub Releases. Downloads verify against the bundled public key before installing.
                </div>
                {tokenConfigured === false && (
                  <div style={{ marginTop: 8 }}>
                    <div className="cdesc" style={{ marginBottom: 4 }}>First-time setup: paste this machine&rsquo;s updater access token (stored in the OS credential manager).</div>
                    <div className="rowline" style={{ borderTop: "none", paddingTop: 0 }}>
                      <input
                        className="inp"
                        type="password"
                        value={tokenInput}
                        placeholder="Updater access token"
                        onChange={(e) => setTokenInput(e.target.value)}
                        style={{ flex: 1, minWidth: 0 }}
                      />
                      <button className="btn" disabled={!tokenInput.trim()} onClick={doSaveToken}>Save</button>
                    </div>
                    {tokenMsg && <div className="sub" style={{ marginTop: 4 }}>{tokenMsg}</div>}
                  </div>
                )}
                <div className="rowline" style={{ borderTop: "none", paddingTop: 4 }}>
                  <div>Update status
                    <div className="sub">
                      {upd.kind === "idle" && "Not checked yet this session"}
                      {upd.kind === "checking" && "Contacting the release feed…"}
                      {upd.kind === "result" && (upd.check.state === "up-to-date"
                        ? `You're on the latest version (${info?.version ?? "?"})`
                        : `Version ${upd.check.version} is available — you have ${upd.check.currentVersion}`)}
                      {upd.kind === "installing" && (upd.pct != null ? `Downloading… ${upd.pct}%` : "Downloading update…")}
                      {upd.kind === "error" && upd.message}
                    </div>
                  </div>
                  <button
                    className={"btn" + (upd.kind === "result" && upd.check.state === "available" ? " primary" : "")}
                    disabled={upd.kind === "checking" || upd.kind === "installing"}
                    onClick={() => { if (upd.kind === "result" && upd.check.state === "available") doInstallUpdate(); else doCheckUpdates(); }}
                  >
                    {upd.kind === "checking" && "Checking…"}
                    {upd.kind === "idle" || upd.kind === "error" || (upd.kind === "result" && upd.check.state === "up-to-date") ? "Check for updates" : ""}
                    {upd.kind === "result" && upd.check.state === "available" ? `Install ${upd.check.version}` : ""}
                    {upd.kind === "installing" && (upd.pct != null ? `${upd.pct}%` : "…")}
                  </button>
                </div>
                {upd.kind === "result" && upd.check.state === "available" && upd.check.notes && (
                  <div className="cdesc" style={{ whiteSpace: "pre-wrap", maxHeight: 120, overflowY: "auto" }}>{upd.check.notes}</div>
                )}
                {upd.kind === "installing" && (
                  <div style={{ height: 4, borderRadius: 2, background: "var(--border)", marginTop: 8, overflow: "hidden" }}>
                    <div style={{
                      height: "100%", width: upd.pct != null ? `${upd.pct}%` : "35%",
                      background: "var(--accent)", borderRadius: 2,
                      transition: "width .2s ease",
                      ...(upd.pct == null ? { animation: "lhapulse 1.2s ease-in-out infinite" } : {}),
                    }} />
                  </div>
                )}
              </>
            )}
          </div>

          <div className="card">
            <h4>This device</h4>
            <div className="rowline"><div>User<div className="sub">From your operating system account</div></div><span style={{ fontFamily: "var(--mono)", fontSize: 12.5 }}>{info?.username ?? "…"}</span></div>
            <div className="rowline"><div>Hostname<div className="sub">Advertised to other devices when hosting</div></div><span style={{ fontFamily: "var(--mono)", fontSize: 12.5 }}>{info?.hostname ?? "…"}</span></div>
          </div>
        </div>
      )}
    </div>
  );
}