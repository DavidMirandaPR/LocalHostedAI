# LocalHostedAI

**One installable app for macOS + Windows.** One person hosts AI models on their machine; everyone else on the local network discovers and consumes them automatically — like Claude's hosted service, but over your own Wi‑Fi. No accounts, no API keys, nothing leaves your home.

📋 See [docs/ROADMAP.md](docs/ROADMAP.md) for the full plan · 🎨 UI mockups in [mockups/](mockups/) (`ui-mockup.html`, `ui-comparison.html`)

## Status — Phase 1 working build

- ✅ React + TypeScript + Vite frontend implementing the locked UI direction:
  - Claude-style chat with streaming responses, model picker fed by LAN discovery
  - **Chat ⇄ Code mode switch** (Code mode = task list, diff cards, session/slot meter, telemetry)
  - Settings: General (appearance/light-dark) + Hosting controls wired to the real backend
- ✅ Real engine integration: probes Ollama (`:11434`), LM Studio (`:1234`), llama.cpp (`:8080`) — **actual models, actual SSE chat streaming** from whatever is installed
- ✅ LAN discovery: mDNS/Bonjour (`_localhostai._tcp.local`) as the primary channel **plus** a UDP beacon fallback (hosts answer probes with their name/port; clients fetch their `/v1/models`) + live re-scan every few seconds + "Connect by IP" escape hatch
- ✅ Host mode: `start_hosting` verifies/launches the engine, advertises over both channels, and republishes when sharing/access settings change; `stop_hosting` reverses it
- ⏳ Device pairing/approval enforcement hardening, request queueing — Phase 3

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

## Releases & auto-update (Phase 4)

Installed apps update themselves through a Cloudflare Worker proxy
(`cloudflare/worker`) that reads the private GitHub Release, rewrites asset URLs to
its own streaming `/download/...` endpoint, and never exposes the GitHub token.
The Tauri updater authenticates every request with a per-device `APP_AUTH_SECRET`
stored in the OS credential manager (macOS Keychain / Windows Credential Manager)
— pasted once in **Settings → About** on first run — verifies the minisign
signature against a public key baked into `src-tauri/tauri.conf.json`, and installs
in place. The **Settings → About** tab has a "Check for updates" button with
download progress.

Cutting a release is just tagging:

```bash
git tag v0.5.1 && git push origin v0.5.1
```

The CI build then produces signed updater artifacts (`.app.tar.gz.sig`,
`*-setup.nsis.zip.sig`) plus per-platform `latest.json` manifests, merges them into a
single multi-platform manifest, and publishes everything as a GitHub Release for the tag.

One-time setup — tell GitHub Actions which key signs updates (the keypair lives at
`~/.tauri/localhostedai-updater.key`, generated with `npx tauri signer generate --ci`):

```bash
gh secret set TAURI_SIGNING_PRIVATE_KEY < ~/.tauri/localhostedai-updater.key
gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD   # empty — key has no password
```

Without those secrets CI still builds installers, but updater artifacts ship unsigned and
installed apps will reject them.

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