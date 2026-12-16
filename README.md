# LocalHostedAI

**One installable app for macOS + Windows.** One person hosts AI models on their machine; everyone else on the local network discovers and consumes them automatically — like Claude's hosted service, but over your own Wi‑Fi. No accounts, no API keys, nothing leaves your home.

📋 See [docs/ROADMAP.md](docs/ROADMAP.md) for the full plan · 🎨 UI mockups in [mockups/](mockups/) (`ui-mockup.html`, `ui-comparison.html`)

## Status — Phase 1 working build

- ✅ React + TypeScript + Vite frontend implementing the locked UI direction:
  - Claude-style chat with streaming responses, model picker fed by LAN discovery
  - **Chat ⇄ Code mode switch** (Code mode = task list, diff cards, session/slot meter, telemetry)
  - Settings: General (appearance/light-dark) + Hosting controls wired to the real backend
- ✅ Real engine integration: probes Ollama (`:11434`), LM Studio (`:1234`), llama.cpp (`:8080`) — **actual models, actual SSE chat streaming** from whatever is installed
- ✅ LAN discovery via UDP beacon protocol (hosts answer probes with their name/port; clients fetch their `/v1/models`) + live re-scan every few seconds + "Connect by IP" escape hatch
- ✅ Host mode: `start_hosting` verifies/launches the engine and starts advertising on the LAN; `stop_hosting` reverses it
- ⏳ mDNS/Bonjour instead of UDP beacons, device pairing/approval enforcement, request queueing — Phase 3

## Run the UI right now (no Rust needed)

```bash
npm install
npm run dev        # http://localhost:1420
```

In a plain browser the app probes your local engines directly (Ollama/LM Studio) and shows sample LAN hosts; inside Tauri it uses the Rust discovery backend. Mock-only chat is simulated; real engines stream for real.

## Run the full desktop app (needs Rust)

```bash
# one-time: install the Rust toolchain
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh

npm run tauri dev    # builds the Rust backend + opens the native window
npm run tauri build  # produces .dmg / .app (macOS) or .msi / .exe (Windows)
```

## Project layout

```
src/            React frontend (chat, code mode, settings, model picker)
src/lib/api.ts  Data layer — Tauri invoke in the app, mock data in browser
src-tauri/      Rust backend (Tauri v2): discovery, engine supervision, chat SSE
mockups/        Clickable HTML mockups (design source of truth)
docs/           Roadmap
```

## Architecture (target)

- **Discovery:** mDNS/Bonjour `_localhostai._tcp.local` (+ UDP broadcast fallback)
- **Host mode:** supervises llama-server/Ollama exposing an OpenAI-compatible API (`/v1/models`, `/v1/chat/completions` SSE)
- **Client mode:** browses hosts, streams chat from the selected `model · HostName`
- **Trust:** device pairing/approval on the host; LAN-only by default