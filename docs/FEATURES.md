# Feature Map — Claude essentials vs LocalHostedAI

Maps the Claude feature checklist against what a **LAN-hosted, local-model** product can do.
Status: ✅ wired and working · 🔜 planned (phase) · ➖ doesn't translate / needs cloud services

## Chat

| Claude feature | Status here | Notes |
|---|---|---|
| New chat | ✅ | `＋ New chat`, auto-titles from first message |
| Incognito (no memory) | ✅ shipped | 🕶 button next to “New chat” starts a chat that lives in memory only — excluded from session-history persistence, badge shown on its sidebar row |
| Model picker | ✅ | Auto-discovered hosts, grouped by machine, with size/quant/busy/access states |
| Attach files/images | ➖/🔜 | Needs vision/multimodal models on the host (Phase 5); text-file attach is feasible now |
| Web search toggle | ➖ | Hosted-service feature; a local model could get it via a search API key — out of scope for pure-LAN |
| Research mode | 🔜 Phase 5 | Multi-step retrieval + synthesis; possible with tool-calling models |
| Voice mode | ✅ Shipped | TTS: host's Phonon model, falls back to built-in OS voices (`say`/System.Speech). STT: host's whisper-class model, falls back to built-in whisper.cpp (model auto-downloads once) |
| Projects (group chats, shared files, instructions) | ✅ shipped | Persisted in session state. Instructions ride to any host as the system prompt for its chats; text-file knowledge attaches per project (`mockups` screen 5 design) |

## Actions on a chat

| Feature | Status here | Notes |
|---|---|---|
| Rename | ✅ | Hover ✎ or double-click the row |
| Star / favorite (pin) | ✅ | Hover ☆ — starred chats pin to top of sidebar |
| Move to a Project | ✅ | Chat context menu → “Move to project” (chats created inside a selected project join it automatically) |
| Share by link | ✅ shipped | Chat menu → “🔗 Share…” publishes the conversation on your host's gate (`/share/<id>`, in-memory, no cloud) and shows a QR + copyable LAN link; other computers import it via “🔗 Import from link” in the chat sidebar. Works while hosting; links expire when the host restarts |
| Delete | ✅ | Hover 🗑 |
| Edit message → branch + version arrows | ✅ shipped | ✎ Edit on any user message snapshots the old line and regenerates; ‹ n/m › arrows cycle versions (variant sets persist per chat) |
| Retry / regenerate | ✅ | ↻ Retry on the latest response — fresh generation, same prompt |
| Copy a response | ✅ | ⧉ Copy on every finished message |
| Thumbs up/down feedback | ✅ | 👍👎 stored per-message locally (host-side analytics could aggregate later) |

## Artifacts (Docs / Slides / Sheets / Design / mini-apps)

| Feature | Status here | Notes |
|---|---|---|
| Code pane beside chat | ✅ | Screen 4 design; file cards in Code mode render real outputs today |
| Docs/Slides/Sheets rendering + export (.docx/.pptx/.xlsx) | 🔜 Phase 5 | Local export libs exist (reportlab/python-docx equivalents); heavy but doable offline — a *feature* that fits pure-LAN better than Claude's cloud version |
| Pin artifact to sidebar / share by link | 🔜 Phase 4 | Share-by-link inherits the LAN-share idea above |

## Agentic (run code, build files, connectors, browser, folders)

| Feature | Status here | Notes |
|---|---|---|
| Run code & analyze files | ✅ shipped | Claude-Code style `!command` in the composer runs a shell command inside the task's workspace (`~/.localhostedai/workspaces/<task>`); stdout/stderr/exit code come back as an inline result card and feed the next turn |
| Build files (in your repo) | ✅ partial | File cards now have 💾 save — they write real files into the task's workspace on this computer; writing into a chosen git repo is the follow-on (worktrees row) |
| Scheduled tasks | ➖/🔜 | Needs the host app running as daemon/tray — tray icon is Phase 4, then cron-like tasks become feasible |
| Connectors (Gmail, Drive, Calendar, GitHub) | ➖ mostly | These are OAuth cloud services; they'd work but break the "everything stays home" promise. Optional add-ons, not core |
| Browser use | 🔜 Phase 5 | Headless browser on the host, screenshots streamed to client |
| Your computer's folders (desktop app) | ✅ partial | Per-task workspace folder with a 🗂 viewer (list, preview, copy path); full disk/folder picking is out of scope by design — sandbox stays self-contained |

## Memory

| Feature | Status here | Notes |
|---|---|---|
| View / edit / forget saved memory | ✅ shipped | `memory.md` (next to config.json) injected as system context into every chat, ahead of project instructions; editable in Settings → General |
| Memory on/off in Settings | ✅ shipped | Toggle in Settings → General (`memoryEnabled` in host config) |

## Claude Code session actions → our Code mode roadmap

| Claude Code feature | Status here | Notes |
|---|---|---|
| Start in a project folder / repo | 🔜 Phase 3 | Task = working directory on host (see Agentic) |
| Switch models (/model) | ✅ | Model picker works everywhere; Code mode uses the selected model |
| Plan mode | ✅ shipped | 📋 Plan toggle per task — system-prompt variant: model produces a numbered plan and asks for confirmation before writing code |
| Permission modes (ask / auto-accept) | ✅ shipped | 🔒 Ask first = manual 💾 save per file card · ⚡ Auto-save = finished turns' file cards land in the workspace automatically with a notice; both persist per task |
| CLAUDE.md project instructions (/init) | ✅ via Projects | Project instructions field = our CLAUDE.md equivalent; `/init` could scaffold one from a repo folder |
| MCP servers & slash commands | ➖/🔜 | Host-side capability; interesting later (host exposes tools to clients) |
| Resume / continue sessions | ✅ partial | Sessions persist per task on the host's KV cache until idle-release; true cross-restart resume needs message-store persistence (Phase 3, same work as Projects) |
| **Fork from here** (branch a conversation at a turn) | 🔜 Phase 3 | Same message-tree model as "edit → branch": keep parent history up to that turn, new branch diverges. Our per-task host slots make branches cheap to run in parallel |
| Fork subagents | ➖ | Claude-specific cache-inheritance optimization; less relevant with one local engine (slots already share the prompt cache) |
| **Worktree isolation** (parallel sessions don't collide on files) | 🔜 Phase 3+ | Maps directly: each Code-mode task gets its own folder/worktree on the host when tasks start writing files. Host capacity panel already shows free slots to run parallel tasks |
| Rewind / checkpoints (/rewind, Esc×2) | 🔜 Phase 4 | Needs file snapshots per turn — pairs with worktrees |
| Clear context (/clear) | ✅ shipped | Chat context menu → 🧹 “Clear context” wipes messages + edit branches but keeps the chat itself |
| Compact (/compact) | ✅ shipped | Click the ctx ring to have the model summarize the conversation; the summary replaces the thread (guarded until ≥4 messages, works mid-streaming like Claude's /compact) |
| Interrupt mid-task (Esc) | ✅ | ■ stop button aborts the SSE stream and frees generation immediately |
| Rename / delete sessions | ✅ | Code-mode tasks: rename/delete parity is a small Phase 3 addition (chat rows already have it) |
| Open a PR from changes | ➖/🔜 | Only meaningful when tasks write to git repos on the host — natural follow-on to worktrees |

## The three kinds of "fork", translated for us

1. **Fork from here (Code tab)** → our Phase 3 branching: new task seeded with history up to turn N, *same* working folder warning applies; offer "fork into new worktree" as the default when files are involved.
2. **Fork subagents** → skip. With a single local engine and slot-based KV cache sharing, a side-task session already reuses the cached prompt for free.
3. **Regular chats have no true fork (edit = hidden branch + arrows)** → matches our plan: chat-mode edit creates a version you arrow between; it's stored in the message tree, not duplicated.

---
*Rule of thumb adopted from Claude's own guidance: "Fork from here" to explore an alternative, a subagent for side tasks, a worktree when both versions edit files — we implement exactly that progression as Code mode grows file-writing.*