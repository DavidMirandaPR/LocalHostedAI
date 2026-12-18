// LocalHostedAI — data layer.
// In Tauri these call Rust commands (LAN discovery, engine supervision, persistence).
// In a plain browser they probe local engines directly and use localStorage for sessions.

export interface ModelInfo {
  id: string;
  name: string;
  sizeGb: number;
  quant: string;
  status: "ready" | "busy";
}

export interface HostInfo {
  id: string;
  name: string;
  platform: "macOS" | "Windows" | "Linux";
  online: boolean;
  address?: string;
  /** OpenAI-compatible API base, e.g. http://localhost:11434/v1 — enables real chat. */
  apiBase?: string;
  /** LAN hosts only: "open" | "pending" (awaiting host approval) | "denied". */
  access?: string;
  models: ModelInfo[];
}

export interface HostConfig {
  sharedModels: string[]; // empty = share everything
  allowlist: string[];
  denyList: string[];
  restricted: boolean;
  parallel?: number;
  maxContext?: number;
  keepAwake?: boolean;
  memoryEnabled?: boolean;
  /** Manually added OpenAI-compatible endpoints (persisted, reconnected at startup). */
  customEndpoints?: string[];
  /** Resume hosting automatically when the app starts. */
  hostingEnabled?: boolean;
}

// ---------- memory (memory.md injected as chat context) ----------

const MEM_KEY = "localhostedai.memory";
const MEM_ON_KEY = "localhostedai.memoryOn";

export async function loadMemory(): Promise<string> {
  if (!isTauri) return localStorage.getItem(MEM_KEY) ?? "";
  const { invoke } = await tauri();
  return invoke<string>("load_memory");
}

export async function saveMemory(text: string): Promise<boolean> {
  if (!isTauri) {
    localStorage.setItem(MEM_KEY, text);
    return true;
  }
  const { invoke } = await tauri();
  return invoke<boolean>("save_memory", { text });
}

export interface DeviceRow {
  ip: string;
  /** Human-readable identity ("Hostname · platform") when the device identified itself. */
  name?: string | null;
  status: "approved" | "pending" | "denied";
}

export interface AppInfo {
  username: string;
  hostname: string;
  version: string;
}

const PLATFORM =
  navigator.platform.toLowerCase().includes("mac") ? "macOS" : "Windows";

export interface ChatStats {
  promptTokens?: number;
  completionTokens?: number;
  tokPerSec?: number;
  ms: number;
  estimated: boolean; // engine didn't report usage — derived from text length
}

export interface ChatMessage {
  role: "user" | "assistant";
  text: string;
  streaming?: boolean;
  /** Reasoning/thinking trace, when the model emits one. */
  thinking?: string;
  thinkOpen?: boolean; // user-collapsed state for the thinking block
  thinkMs?: number; // how long reasoning took
  stats?: ChatStats;
  /** Local thumbs feedback on this response. */
  feedback?: "up" | "down";
  /** Stable id for user messages — keys edit-branch variants ("fork from here"). */
  vid?: string;
}

/** Alternative conversation lines produced by editing a message, Claude-style.
 *  `alts[sel]` always equals the chat's active line; arrows cycle between them. */
export interface VariantSet {
  sel: number;
  alts: ChatMessage[][];
}

/** Model families that typically emit reasoning traces (Ollama `think`, deepseek-r1, QwQ…). */
const REASONING_RE = /^(qwen3|deepseek-r1|r1-|qwq|magistral|devstral|smolLM3)/i;
export function autoThinks(modelId: string): boolean {
  return REASONING_RE.test(modelId);
}

// Tauri v2 exposes its core IPC bridge as __TAURI_INTERNALS__; the friendly
// __TAURI__ global only exists when withGlobalTauri is enabled in tauri.conf.json.
export const isTauri =
  typeof window !== "undefined" && ("__TAURI_INTERNALS__" in window || "__TAURI__" in window);

function tauri() {
  return import("@tauri-apps/api/core");
}

// ---------- discovery ----------

/** Probe a local OpenAI-compatible engine (Ollama / LM Studio). */
async function probeEngine(id: string, name: string, apiBase: string): Promise<HostInfo | null> {
  try {
    const res = await fetch(`${apiBase}/models`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    const data = await res.json();
    const models: ModelInfo[] = (data.data ?? []).map((m: any) => ({
      id: m.id,
      name: String(m.id).split(":")[0],
      sizeGb: 0, // filled from /api/tags for Ollama below
      quant: "",
      status: "ready" as const,
    }));
    if (models.length === 0) return null;
    return { id, name, platform: PLATFORM, online: true, address: apiBase.replace(/\/v1$/, ""), apiBase, models };
  } catch {
    return null;
  }
}

/** Ollama exposes sizes via /api/tags — enrich model metadata when available. */
async function enrichOllamaSizes(host: HostInfo): Promise<void> {
  if (!host.apiBase?.includes("11434")) return;
  try {
    const res = await fetch(`${host.apiBase.replace(/\/v1$/, "")}/api/tags`, { signal: AbortSignal.timeout(1500) });
    const data = await res.json();
    for (const m of data.models ?? []) {
      const target = host.models.find((x) => m.name.startsWith(x.id.split(":")[0]));
      if (target) target.sizeGb = Math.round((m.size / 1e9) * 10) / 10;
    }
  } catch { /* non-fatal */ }
}

export async function discoverHosts(): Promise<HostInfo[]> {
  if (isTauri) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<HostInfo[]>("discover_hosts");
  }
  // Browser mode: probe local engines only — no sample data.
  const [ollama, lmstudio] = await Promise.all([
    probeEngine("local-ollama", `This ${PLATFORM === "macOS" ? "Mac" : "PC"} (Ollama)`, "http://localhost:11434/v1"),
    probeEngine("local-lmstudio", `This ${PLATFORM === "macOS" ? "Mac" : "PC"} (LM Studio)`, "http://localhost:1234/v1"),
  ]);
  const real = [ollama, lmstudio].filter((h): h is HostInfo => !!h);
  for (const h of real) await enrichOllamaSizes(h);
  return real;
}

// ---------- chat streaming ----------

/** Real chat against an OpenAI-compatible host (Ollama/LM Studio/llama.cpp) via SSE.
 *  Captures reasoning deltas (`thinking` / `reasoning_content`) and token usage when reported. */
export async function streamChat(
  host: HostInfo,
  modelId: string,
  // `role` is widened so callers can prepend a project system prompt.
  history: { role: string; content: string }[],
  handlers: {
    think?: boolean;
    onToken: (t: string) => void;
    onThinking?: (t: string) => void;
    onDone: (stats: ChatStats) => void;
    onError?: (message: string) => void;
  },
): Promise<() => void> {
  const controller = new AbortController();
  const startedAt = performance.now();
  let outChars = 0;
  const inChars = history.reduce((s, m) => s + m.content.length, 0);

  const finish = (usage?: { prompt_tokens?: number; completion_tokens?: number }) => {
    const ms = Math.round(performance.now() - startedAt);
    if (usage?.completion_tokens || usage?.prompt_tokens) {
      handlers.onDone({
        promptTokens: usage.prompt_tokens,
        completionTokens: usage.completion_tokens,
        tokPerSec: usage.completion_tokens && ms > 0 ? (usage.completion_tokens / ms) * 1000 : undefined,
        ms,
        estimated: false,
      });
    } else {
      // Estimate ~4 chars per token so the UI always shows consumption.
      const outTok = Math.max(1, Math.round(outChars / 4));
      const inTok = Math.max(1, Math.round(inChars / 4));
      handlers.onDone({
        promptTokens: inTok,
        completionTokens: outTok,
        tokPerSec: ms > 0 ? (outTok / ms) * 1000 : undefined,
        ms,
        estimated: true,
      });
    }
  };

  fetch(`${host.apiBase}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: controller.signal,
    body: JSON.stringify({
      model: modelId,
      messages: history,
      stream: true,
      stream_options: { include_usage: true }, // Ollama + OpenAI-compatible servers report usage
      ...(handlers.think ? { think: true } : {}),
    }),
  })
    .then(async (res) => {
      if (!res.ok || !res.body) throw new Error(`Engine returned HTTP ${res.status}`);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const payload = line.slice(6).trim();
          if (payload === "[DONE]") { finish(usage); return; }
          try {
            const j = JSON.parse(payload);
            if (j.usage) usage = j.usage; // final chunk with token counts
            const delta = j.choices?.[0]?.delta;
            const thinkTok = delta?.thinking ?? delta?.reasoning_content;
            if (thinkTok && handlers.onThinking) handlers.onThinking(thinkTok);
            if (delta?.content) { outChars += delta.content.length; handlers.onToken(delta.content); }
          } catch { /* keep-alive or partial */ }
        }
      }
      finish(usage);
    })
    .catch((e: unknown) => {
      if (!controller.signal.aborted && e instanceof Error && e.name !== "AbortError") {
        handlers.onError?.(`⚠️ ${host.name} didn't respond — is the engine still running? (${e.message})`);
      }
      finish();
    });

  let usage: { prompt_tokens?: number; completion_tokens?: number } | undefined;
  return () => controller.abort();
}

// ---------- voice: text-to-speech & speech-to-text (Ollama /v1/audio/*) ----------

/** Find the TTS model on a host (Phonon/Piper/etc.). */
export function findSpeechModel(host: HostInfo): ModelInfo | undefined {
  return host.models.find((m) => /phonon|piper|tts/i.test(m.id));
}

/** Find the STT model on a host (Whisper, LFM3-Omni audio models, etc.). */
export function findTranscribeModel(host: HostInfo): ModelInfo | undefined {
  return host.models.find((m) => /whisper|asr|senko|omni/i.test(m.id));
}

function engineBase(apiBase?: string): string {
  if (!apiBase) throw new Error("Host has no API endpoint.");
  return apiBase.replace(/\/v1$/, "");
}

/** Convert base64 to a playable WAV blob URL. */
function wavB64ToUrl(b64: string): string {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return URL.createObjectURL(new Blob([bytes], { type: "audio/wav" }));
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1] ?? "");
    r.onerror = () => reject(new Error("Could not read the recording."));
    r.readAsDataURL(blob);
  });
}

/** Built-in fallback TTS: the desktop app's own OS voices (no engine needed). */
async function builtinSpeak(text: string): Promise<string> {
  const { invoke } = await tauri();
  return wavB64ToUrl(await invoke<string>("tts_say", { text }));
}

/** Speak text; prefers the host's TTS model, falls back to built-in OS voices. */
export async function speakText(host: HostInfo | null, text: string, voice = "default"): Promise<string> {
  const tts = host ? findSpeechModel(host) : undefined;
  if (tts && host) {
    try {
      const res = await fetch(`${engineBase(host.apiBase)}/v1/audio/speech`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: tts.id, input: text, voice }),
      });
      if (res.ok) return URL.createObjectURL(await res.blob());
    } catch {
      // Engine unreachable — fall through to the built-in voice.
    }
  }
  if (isTauri) return builtinSpeak(text);
  throw new Error(`No speech model on ${host?.name ?? "the host"} — pull one first (e.g. \`ollama pull phonon\`).`);
}

/** Transcribe an audio recording; prefers the host's STT model, falls back to built-in whisper.cpp. */
export async function transcribeAudio(host: HostInfo | null, wavBlob: Blob): Promise<string> {
  const stt = host ? findTranscribeModel(host) : undefined;
  if (stt && host) {
    const form = new FormData();
    form.append("file", wavBlob, "audio.wav");
    form.append("model", stt.id);
    try {
      const res = await fetch(`${engineBase(host.apiBase)}/v1/audio/transcriptions`, { method: "POST", body: form });
      if (res.ok) {
        const data = await res.json();
        return String(data?.text ?? "").trim();
      }
    } catch {
      // Engine unreachable — fall through to the built-in whisper model.
    }
  }
  if (isTauri) {
    const { invoke } = await tauri();
    return String(await invoke<string>("stt_transcribe", { wavB64: await blobToBase64(wavBlob) })).trim();
  }
  throw new Error(`No speech-to-text model on ${host?.name ?? "the host"} — pull one first (e.g. \`ollama pull whisper\`).`);
}

// ---------- projects (group chats + shared instructions/knowledge) ----------

export interface ProjectFile {
  name: string;
  size: number;
  /** Text content for text-like files; rides along as system context. */
  text?: string;
}

export interface Project {
  id: string;
  name: string;
  /** Sent as the system prompt to whichever host serves a chat in this project. */
  instructions?: string;
  files?: ProjectFile[];
}

// ---------- session persistence (chats + tasks survive restarts) ----------

export interface PersistedState {
  chats: any[];
  codeTasks: any[];
  activeChatId: string | null;
  activeCodeId: string | null;
  projects?: Project[];
}

const LS_KEY = "localhostedai.sessions";

export async function loadMemoryEnabledFallback(): Promise<boolean> {
  return localStorage.getItem(MEM_ON_KEY) !== "0";
}

export async function saveMemoryEnabled(enabled: boolean): Promise<void> {
  localStorage.setItem(MEM_ON_KEY, enabled ? "1" : "0");
}

export async function loadState(): Promise<PersistedState | null> {
  try {
    if (isTauri) {
      const { invoke } = await tauri();
      const data = await invoke<Record<string, any>>("load_sessions");
      if (!data || Object.keys(data).length === 0) return null;
      return data as unknown as PersistedState;
    }
    const raw = localStorage.getItem(LS_KEY);
    return raw ? (JSON.parse(raw) as PersistedState) : null;
  } catch {
    return null;
  }
}

export async function saveState(state: PersistedState): Promise<void> {
  try {
    if (isTauri) {
      const { invoke } = await tauri();
      await invoke("save_sessions", { data: state });
    } else {
      localStorage.setItem(LS_KEY, JSON.stringify(state));
    }
  } catch { /* disk full etc. — non-fatal */ }
}

export async function clearState(): Promise<void> {
  if (isTauri) {
    const { invoke } = await tauri();
    await invoke("save_sessions", { data: {} });
  } else {
    localStorage.removeItem(LS_KEY);
  }
}

// ---------- app info & storage ----------

export async function getAppInfo(): Promise<AppInfo> {
  if (isTauri) {
    const { invoke } = await tauri();
    return invoke<AppInfo>("app_info");
  }
  return { username: "you", hostname: "this browser", version: "dev" };
}

export async function getStorageInfo(): Promise<{ path: string; sessionsBytes: number; configBytes: number } | null> {
  if (!isTauri) return null;
  const { invoke } = await tauri();
  return invoke("storage_info");
}

// ---------- manual host connect (escape hatch) ----------

export async function connectByAddress(address: string): Promise<HostInfo> {
  if (isTauri) {
    const { invoke } = await tauri();
    return invoke<HostInfo>("connect_host", { address });
  }
  // Browser mode: probe the engine directly.
  const addr = address.trim().replace(/^http:\/\//, "").replace(/\/$/, "");
  const withPort = addr.includes(":") ? addr : `${addr}:11434`;
  const apiBase = `http://${withPort}/v1`;
  const res = await fetch(`${apiBase}/models`, { signal: AbortSignal.timeout(2500) });
  if (!res.ok) throw new Error(`No engine answered at ${apiBase}`);
  const data = await res.json();
  return {
    id: `manual-${addr}`,
    name: `Host @ ${withPort}`,
    platform: PLATFORM,
    online: true,
    address: withPort,
    apiBase,
    models: (data.data ?? []).map((m: any) => ({
      id: m.id, name: String(m.id).split(":")[0], sizeGb: 0, quant: "", status: "ready" as const,
    })),
  };
}

// ---------- hosting config & devices (real app only; browser mode no-ops) ----------

export const DEFAULT_CONFIG: HostConfig = { sharedModels: [], allowlist: [], denyList: [], restricted: false, keepAwake: true };

export async function getHostConfig(): Promise<HostConfig> {
  if (!isTauri) return { ...DEFAULT_CONFIG };
  const { invoke } = await tauri();
  return invoke<HostConfig>("get_host_config");
}

export async function saveHostConfig(config: HostConfig): Promise<HostConfig> {
  if (!isTauri) return config;
  const { invoke } = await tauri();
  return invoke<HostConfig>("save_host_config", { config });
}

export async function startHosting(port?: number): Promise<{ hosting: boolean; address?: string }> {
  if (!isTauri) return { hosting: true, address: "http://localhost:11434/v1" };
  const { invoke } = await tauri();
  return invoke("start_hosting", { port: port ?? null });
}

export async function stopHosting(): Promise<void> {
  if (!isTauri) return;
  const { invoke } = await tauri();
  await invoke("stop_hosting");
}

export async function listDevices(): Promise<DeviceRow[]> {
  if (!isTauri) return [];
  const { invoke } = await tauri();
  return invoke<DeviceRow[]>("list_devices");
}

export async function approveDevice(ip: string): Promise<void> {
  if (!isTauri) return;
  const { invoke } = await tauri();
  await invoke("approve_device", { ip });
}

export async function denyDevice(ip: string): Promise<void> {
  if (!isTauri) return;
  const { invoke } = await tauri();
  await invoke("deny_device", { ip });
}

export async function pullModel(name: string): Promise<string> {
  if (!isTauri) throw new Error("Model pulling requires the desktop app (Ollama).");
  const { invoke } = await tauri();
  return invoke<string>("pull_model", { name });
}

// ---------- auto-update (Phase 4, Tauri updater plugin) ----------

export type UpdateCheck =
  | { state: "up-to-date" }
  | { state: "available"; currentVersion: string; version: string; notes?: string };

/** Held between check and install so the Settings UI can unmount/remount. */
let pendingUpdate: import("@tauri-apps/plugin-updater").Update | null = null;

export interface DownloadProgress {
  received: number;
  total: number | null; // null until the server sends Content-Length
}

/** Ask GitHub's latest-release feed whether a newer signed build exists. */
export async function checkForUpdates(): Promise<UpdateCheck> {
  if (!isTauri) return { state: "up-to-date" };
  const { check } = await import("@tauri-apps/plugin-updater");
  const update = await check();
  if (!update) return { state: "up-to-date" };
  pendingUpdate = update;
  return {
    state: "available",
    currentVersion: update.currentVersion,
    version: update.version,
    notes: update.body ?? undefined,
  };
}

// ---------- updater auth (Cloudflare Worker proxy) ----------

/** Store this machine's APP_AUTH_SECRET in the OS credential manager (one-time). */
export async function setUpdaterAuthToken(token: string): Promise<void> {
  const { invoke } = await tauri();
  await invoke("set_updater_auth_token", { token });
}

/** Whether an updater token is already stored on this machine. */
export async function updaterAuthConfigured(): Promise<boolean> {
  if (!isTauri) return false;
  const { invoke } = await tauri();
  return invoke<boolean>("updater_auth_configured");
}

// ---------- task workspaces (Code-mode sandbox on this machine) ----------

export interface WorkspaceFile {
  path: string;
  bytes: number;
}

export interface CmdOutput {
  stdout: string;
  stderr: string;
  exit_code: number | null;
  timed_out: boolean;
}

/** Absolute path of a task's workspace folder (created on demand). */
export async function workspaceDir(taskId: string): Promise<string> {
  const { invoke } = await tauri();
  return invoke<string>("workspace_dir", { taskId });
}

/** Write one file into the task's workspace; returns bytes written. */
export async function saveTaskFile(taskId: string, path: string, content: string): Promise<number> {
  const { invoke } = await tauri();
  return invoke<number>("save_task_file", { taskId, path, content });
}

/** List files currently in the task's workspace. */
export async function listWorkspaceFiles(taskId: string): Promise<WorkspaceFile[]> {
  const { invoke } = await tauri();
  return invoke<WorkspaceFile[]>("list_workspace_files", { taskId });
}

/** Read a text file from the task's workspace. */
export async function readTaskFile(taskId: string, path: string): Promise<string> {
  const { invoke } = await tauri();
  return invoke<string>("read_task_file", { taskId, path });
}

/** Run a shell command inside the task's workspace on this machine. */
export async function runWorkspaceCommand(taskId: string, command: string, timeoutSecs?: number): Promise<CmdOutput> {
  const { invoke } = await tauri();
  return invoke<CmdOutput>("run_workspace_command", { taskId, command, timeoutSecs: timeoutSecs ?? null });
}

// ---------- share-by-link (LAN chat sharing through the host's gate) ----------

/** Publish a chat on this machine's host; returns the LAN link to hand around. */
export async function publishShare(title: string, chat: unknown): Promise<{ id: string; url: string }> {
  const { invoke } = await tauri();
  return invoke("publish_share", { title, chat });
}

/** Pull a shared chat from another machine by pasting its share link. */
export async function fetchSharedChat(url: string): Promise<{ title: string; chat: { title?: string; messages?: { role: string; text?: string }[] } }> {
  const { invoke } = await tauri();
  return invoke("fetch_share", { url });
}

/** Download + verify the pending update, then restart into it. */
export async function installUpdate(
  onProgress?: (p: DownloadProgress) => void
): Promise<void> {
  if (!pendingUpdate) throw new Error("No update pending — check for updates first.");
  await pendingUpdate.downloadAndInstall((event: any) => {
    if (onProgress && event?.event === "progress") {
      onProgress({ received: event.data.chunkLength, total: event.data.contentLength ?? null });
    }
  });
  const { relaunch } = await import("@tauri-apps/plugin-process");
  await relaunch();
}