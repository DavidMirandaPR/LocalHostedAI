# LocalHostedAI — Roadmap

**Goal:** ONE installable desktop app for macOS + Windows (like Claude Desktop: a polished `.dmg`/`.msi`, single window, chat UI in the style of Claude). The app has two roles in one binary:
- **Host mode:** turns your machine into an AI server that advertises its models on the local network.
- **Client mode (default):** auto-discovers hosts on the LAN and chats with their models through a Claude-style interface — no API keys, no config, it just works like claude.ai but over your Wi‑Fi.

**Feasibility: ✅ Very doable.** The inference engine is solved (llama.cpp / Ollama / LM Studio). What you build is a thin *host agent* + *LAN discovery protocol* + *client app*. Everything in this roadmap runs on commodity hardware over Wi‑Fi/LAN; no internet required after model download.

---

## Architecture Overview

```
        ONE APP  (LocalHostedAI.app / LocalHostedAI.exe)
        Claude-style chat UI, conversations sidebar,
        model picker, settings
                    │
     ┌──────────────┴───────────────┐
     ▼ (role: CLIENT)               ▼ (role: HOST — toggle in Settings)
 Discovers hosts on LAN      Runs bundled inference engine
 Streams chat via SSE        (llama.cpp / Ollama child process)
 Stores chats locally        Publishes models via mDNS
                             Approves connecting devices
└──────────── Host machine ◄───LAN (mDNS + HTTP/SSE)───► Client machines ────┘
```

The app is client-first: install → open → it finds your friend's hosting PC within seconds. "Host a model for others" lives in Settings, exactly like how Claude Desktop hides its MCP/server config behind simple toggles.

**UI direction — LOCKED: Claude style with a Chat ⇄ Code mode switch** (see `mockups/ui-mockup.html` screen 6 and `mockups/ui-comparison.html`). One app, one design language; Code mode reuses the same shell but swaps chat rendering for task/diff views:
- Segmented **💬 Chat / ⌘ Code** toggle at the top of the sidebar; each mode keeps its own list (chats vs. tasks with status icons).
- Code mode adds: task status pills (`✓ completed · 18s`), diff cards (+/− lines, file-change stats), host capacity in the sidebar (`David's Mac · 1 slot free`, `Office-PC · busy 2/2`), session/slot meter with Release button, and per-task telemetry (tokens, tok/s, TTFT, KV-cache hit — all available from llama-server response metadata).
- Chat mode keeps Claude-style prose, artifacts pane, projects & sessions.

**Claude-style chat specifics:**
- Left sidebar: conversation list (new chat button, search, rename/delete), collapsible.
- Main pane: centered chat column with markdown + code-block rendering, syntax highlighting, copy buttons, stop-generation while streaming, regenerate.
- Model picker dropdown at top of the composer showing model name + host label (e.g. "qwen3-14b · David's Mac") instead of Claude's plan-based selector.
- Welcome/empty state with suggested prompts; typing indicator; token stream rendered progressively like claude.ai.
- Settings window: Appearance (light/dark/system), hosting toggle, paired devices, model management.
- Native feel: macOS vibrancy/transparency + Windows Mica where supported; tray icon while hosting; global shortcut to open the app.
- We're recreating the look & feel (spacing, typography scale, bubble/card styling), not copying Anthropic's proprietary code. Claude uses a serif-ish display font for responses and clean neutral palette — match that aesthetic with an open font (e.g. Inter + a serif option).

**Key protocol decisions (locked early):**
- **API surface:** OpenAI-compatible (`/v1/models`, `/v1/chat/completions` with SSE streaming). Instant compatibility with existing tools and future-proofing.
- **Discovery:** mDNS/Bonjour (`_localhostai._tcp.local`) — works on macOS & Windows 10+ natively, no router config, survives IP changes. Fallback: UDP broadcast scan for locked-down networks.
- **Packaging:** Tauri v2 (Rust core + web UI) or Electron. Tauri recommended: smaller binaries, native tray, single codebase for macOS + Windows.

---

## Phase 0 — Spike & Validation (1–2 weeks)

Prove the loop works before writing any app code.

- [ ] Run `llama-server` (llama.cpp) on one Mac with a small GGUF model; confirm `/v1/models` and streaming chat work from another machine over LAN.
- [ ] Do the same with Ollama as an alternative host backend; compare VRAM/RAM behavior, speed, model management ergonomics.
- [ ] Prototype mDNS advertisement in ~50 lines (Node or Rust) — confirm a second machine resolves `hostname.local` and sees the service record.
- [ ] Test over Wi‑Fi AP isolation (common on guest networks / some routers) → document the failure mode; decide if UDP broadcast fallback is needed.
- [ ] **Decision gate:** pick host backend strategy (embed llama.cpp vs. shell out to Ollama vs. support both).

**Exit criteria:** Machine B streams tokens from a model hosted on Machine A with <2 lines of glue code.

---

## Phase 1 — Host Agent MVP (3–4 weeks)

The "server" half, as a real app.

- [ ] Project scaffold: Tauri v2 + TypeScript UI; single Rust core crate for the agent logic.
- [ ] Engine supervision: start/stop llama-server or Ollama as child process; health checks; auto-restart on crash.
- [ ] Model management: scan local model folders (GGUF dir / Ollama store), list models with size + quantization metadata, load/unload.
- [ ] mDNS broadcaster publishing service record containing: host name, IP, port, API version, auth token hash.
- [ ] "Host mode" toggle inside the app's Settings window + tray indicator (engine status, served model, connected clients).
- [ ] LAN-only binding by default (`0.0.0.0` + local firewall rule prompt), optional PIN-pairing so only approved devices connect (token in `Authorization` header).
- [ ] Windows Defender / macOS Gatekeeper aware first-run flow (unsigned binaries warning handling planned for Phase 4).

**Exit criteria:** Non-technical user can install, click "Host", and see their model appear to a second machine.

---

## Phase 2 — Client App MVP (3–4 weeks)

The "consumer" half.

- [ ] **Claude-style chat shell:** Chat ⇄ Code mode toggle in sidebar, conversations sidebar, centered message column, markdown/code rendering, streaming token display with stop/regenerate, empty-state suggestions. (Build once — this is the app's main window for every user.)
- [ ] **Code mode task view:** task list with status icons, diff cards (+/− rendering), host slot capacity indicators, session/slot meter + Release, telemetry row from server metadata.
- [ ] Auto-discovery: hosts appear in the model picker automatically via mDNS browse events; optional "networks" panel showing online/offline hosts.
- [ ] Model browser per host: name, size, context length, "host online/busy" status; pull `/v1/models` from each. Model picker shows `model · HostName` like a real provider switcher.
- [ ] Conversation persistence (SQLite), search, rename/delete — parity with Claude Desktop basics.
- [ ] Multi-host support: switch between hosts/models mid-conversation (new session per model).
- [ ] Connection states & error UX: host asleep, engine crashed, auth rejected, network changed (Wi‑Fi → Ethernet) — inline banners in the chat, not dialogs.
- [ ] Optional: "Open in any tool" — copy an OpenAI-compatible base URL + key so users can point ChatWise/Continue/curl at the host instead of your UI.

**Exit criteria:** Two people on the same Wi‑Fi can open the app, see each other's hosted model within 5 seconds, and hold a streamed conversation with no config screens.

---

## Phase 3 — Trust, Networking & Multiplayer (4–6 weeks)

Make it work like "Claude but local" for real households/teams.

- [ ] Pairing flow: QR code or click-to-approve on the host when a new client connects; per-device tokens, revocable.
- [ ] Optional TLS on LAN (self-signed via mDNS TXT key exchange) for people who care about snooping.
- [ ] Host-side controls: which models are shared vs. private, max context, rate limits per device, "busy" indicator when the host is using the model themselves.
- [ ] Concurrency policy: queue requests vs. parallel slots (llama-server `--parallel N`), with clear UX for what's happening.
- [ ] Wake-on-LAN + host sleep scheduling ("keep hosting overnight").
- [ ] Multi-model hot-swap on the host without dropping connected clients where the engine supports it.

---

## Phase 4 — Distribution & Polish (ongoing)

- [ ] Code signing: Apple Developer ID + notarization; Windows Authenticode cert (or accept SmartScreen warning with docs).
- [x] Auto-update pipeline (Tauri updater) for both platforms — signed via minisign, served through an authenticated Cloudflare Worker proxy over the private GitHub-release feed (`latest.json` asset), per-device token in the OS credential manager, "Check for updates" in Settings → About. Release = push a `v*` tag; see README and `cloudflare/worker/README.md`.
- [ ] Installers styled like Claude Desktop's: branded `.dmg` with drag-to-Applications background, `.msi`/`.exe` installer; silent-install options. App icon design pass to match the product identity.
- [ ] Model download inside the app (Hugging Face GGUF fetcher w/ progress + resume) so clients can even ask hosts to pull models they're missing — ambitious, optional.
- [ ] Telemetry-free usage stats on host dashboard (tokens served, latency).
- [ ] i18n, accessibility pass.

---

## Phase 5 — Stretch Goals (pick based on demand)

- **Remote access beyond LAN:** Tailscale integration or a relay server so family can use the host from outside the home ("like Claude does with their servers" — but yours).
- **Vision/audio/multimodal models** surfaced in the model browser.
- **Plugin/tool-calling passthrough** (function calling forwarded to client-side tools).
- **Linux host support** (cheap once Rust core exists; client apps too via Tauri).
- **iOS/Android companion** client app.

---

## Tech Stack Summary

| Layer | Choice | Why |
|---|---|---|
| Inference engine | llama.cpp server (primary), Ollama (optional backend) | OpenAI-compatible, GGUF ecosystem, both Mac + Windows binaries |
| App shell | Tauri v2 + React/TypeScript UI (shadcn/ui or similar) | One codebase → branded macOS `.dmg` + Windows `.msi`; Claude-like styling achievable with standard CSS; native tray |
| Discovery | mDNS (`dns-sd`/Rust `mdns` crate), UDP broadcast fallback | Zero-config on LAN both platforms |
| Transport | HTTP + SSE (OpenAI chat completions format) | Universal compatibility, streaming |
| Auth | Shared token via pairing/approval, optional LAN TLS | Simple trust model for home/office LAN |

## Key Risks & Mitigations

1. **AP client isolation** kills mDNS/broadcast on some routers → detect and show actionable error; offer manual "connect by IP" as escape hatch.
2. **Consumer GPU VRAM limits on the host** → surface model-size guidance per device (detect RAM/VRAM, recommend quantizations).
3. **Windows firewall prompts / SmartScreen** scare users → automate `netsh` firewall rule with elevation prompt; plan signing early.
4. **Engine packaging size** (llama.cpp + CUDA/Metal libs can be ~1–2 GB) → download engine on first run rather than bundling everything.
5. **Two people want the same model at once** → Phase 3 concurrency policy is not optional for real usage.

## Suggested First Milestones (calendar view, solo part-time)

- Weeks 1–2: Phase 0 spike + decision gate
- Weeks 3–6: Phase 1 host agent MVP
- Weeks 7–10: Phase 2 client MVP → **first demoable "Claude-on-your-LAN" moment**
- Weeks 11–16: Phase 3 trust & multiplayer
- Week 17+: Phase 4 signing/distribution → v0.1 release

---

*Owner: David · Repo: `LocalHostedAI` · Last updated: 2026-12-17*