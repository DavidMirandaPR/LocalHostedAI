# Feature Map — Claude essentials vs LocalHostedAI

Maps the Claude feature checklist against what a **LAN-hosted, local-model** product can do.
Status: ✅ wired and working · 🔜 planned (phase) · ➖ doesn't translate / needs cloud services

## Chat

| Claude feature | Status here | Notes |
|---|---|---|
| New chat | ✅ | `＋ New chat`, auto-titles from first message |
| Incognito (no memory) | 🔜 Phase 3 | Chats already never leave the devices; an incognito mode would skip history persistence |
| Model picker | ✅ | Auto-discovered hosts, grouped by machine, with size/quant/busy/access states |
| Attach files/images | ➖/🔜 | Needs vision/multimodal models on the host (Phase 5); text-file attach is feasible now |
| Web search toggle | ➖ | Hosted-service feature; a local model could get it via a search API key — out of scope for pure-LAN |
| Research mode | 🔜 Phase 5 | Multi-step retrieval + synthesis; possible with tool-calling models |
| Voice mode | ✅ Shipped | TTS: host's Phonon model, falls back to built-in OS voices (`say`/System.Speech). STT: host's whisper-class model, falls back to built-in whisper.cpp (model auto-downloads once) |
| Projects (group chats, shared files, instructions) | ✅ mockup / 🔜 Phase 3 | Design locked (`mockups` screen 5); persistence next. Project instructions = system prompt to any host; project files sent as context |

## Actions on a chat

| Feature | Status here | Notes |
|---|---|---|
| Rename | ✅ | Hover ✎ or double-click the row |
| Star / favorite (pin) | ✅ | Hover ☆ — starred chats pin to top of sidebar |
| Move to a Project | 🔜 Phase 3 | Lands with Projects persistence |
| Share by link | 🔜 Phase 3+ | Interesting twist: share = QR/link that lets an approved device open the chat *on your LAN* (no public URL needed) |
| Delete | ✅ | Hover 🗑 |
| Edit message → branch + version arrows | 🔜 Phase 3 | Retry covers regeneration; true branching needs a message-tree model |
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
| Run code & analyze files | 🔜 Phase 3 | Host executes in a per-task sandbox folder; results stream back like Code mode file cards |
| Build files (in your repo) | ✅ partial | Code mode produces real file cards with token stats; writing to disk = next step |
| Scheduled tasks | ➖/🔜 | Needs the host app running as daemon/tray — tray icon is Phase 4, then cron-like tasks become feasible |
| Connectors (Gmail, Drive, Calendar, GitHub) | ➖ mostly | These are OAuth cloud services; they'd work but break the "everything stays home" promise. Optional add-ons, not core |
| Browser use | 🔜 Phase 5 | Headless browser on the host, screenshots streamed to client |
| Your computer's folders (desktop app) | 🔜 Phase 3 | Same as run-code: a workspace folder per task/project on the hosting machine |

## Memory

| Feature | Status here | Notes |
|---|---|---|
| View / edit / forget saved memory | 🔜 Phase 3 | Simple `memory.md` per user injected as system prompt to whichever host serves you; editable in Settings |
| Memory on/off in Settings | 🔜 Phase 3 | Toggle beside the above |

## Claude Code session actions → our Code mode roadmap

| Claude Code feature | Status here | Notes |
|---|---|---|
| Start in a project folder / repo | 🔜 Phase 3 | Task = working directory on host (see Agentic) |
| Switch models (/model) | ✅ | Model picker works everywhere; Code mode uses the selected model |
| Plan mode | 🔜 Phase 3 | System-prompt variant: plan-then-execute turn structure |
| Permission modes (ask / auto-accept) | 🔜 Phase 3 | Applies once tasks can write files on the host |
| CLAUDE.md project instructions (/init) | ✅ via Projects | Project instructions field = our CLAUDE.md equivalent; `/init` could scaffold one from a repo folder |
| MCP servers & slash commands | ➖/🔜 | Host-side capability; interesting later (host exposes tools to clients) |
| Resume / continue sessions | ✅ partial | Sessions persist per task on the host's KV cache until idle-release; true cross-restart resume needs message-store persistence (Phase 3, same work as Projects) |
| **Fork from here** (branch a conversation at a turn) | 🔜 Phase 3 | Same message-tree model as "edit → branch": keep parent history up to that turn, new branch diverges. Our per-task host slots make branches cheap to run in parallel |
| Fork subagents | ➖ | Claude-specific cache-inheritance optimization; less relevant with one local engine (slots already share the prompt cache) |
| **Worktree isolation** (parallel sessions don't collide on files) | 🔜 Phase 3+ | Maps directly: each Code-mode task gets its own folder/worktree on the host when tasks start writing files. Host capacity panel already shows free slots to run parallel tasks |
| Rewind / checkpoints (/rewind, Esc×2) | 🔜 Phase 4 | Needs file snapshots per turn — pairs with worktrees |
| Clear context (/clear) | ✅ partial | Session ctx meter + Release button frees the host slot; in-window clear is a button away (Phase 3 polish) |
| Compact (/compact) | 🔜 Phase 3 | Summarize session into fewer tokens via the same model; ctx meter already warns when near the limit |
| Interrupt mid-task (Esc) | ✅ | ■ stop button aborts the SSE stream and frees generation immediately |
| Rename / delete sessions | ✅ | Code-mode tasks: rename/delete parity is a small Phase 3 addition (chat rows already have it) |
| Open a PR from changes | ➖/🔜 | Only meaningful when tasks write to git repos on the host — natural follow-on to worktrees |

## The three kinds of "fork", translated for us

1. **Fork from here (Code tab)** → our Phase 3 branching: new task seeded with history up to turn N, *same* working folder warning applies; offer "fork into new worktree" as the default when files are involved.
2. **Fork subagents** → skip. With a single local engine and slot-based KV cache sharing, a side-task session already reuses the cached prompt for free.
3. **Regular chats have no true fork (edit = hidden branch + arrows)** → matches our plan: chat-mode edit creates a version you arrow between; it's stored in the message tree, not duplicated.

---
*Rule of thumb adopted from Claude's own guidance: "Fork from here" to explore an alternative, a subagent for side tasks, a worktree when both versions edit files — we implement exactly that progression as Code mode grows file-writing.*