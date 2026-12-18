import { useEffect, useMemo, useRef, useState } from "react";
import Sidebar, { type CodeTask, type Mode } from "./components/Sidebar";
import ChatView from "./components/ChatView";
import CodeMode from "./components/CodeMode";
import Settings, { type SettingsTab } from "./components/Settings";
import {
  connectByAddress, discoverHosts, fetchSharedChat, getAppInfo, getHostConfig, isTauri,
  loadMemory, loadMemoryEnabledFallback, loadState, publishShare, saveHostConfig, saveMemory,
  saveMemoryEnabled, saveState, startHosting,
  type ChatMessage, type HostInfo, type ModelInfo, type Project,
} from "./lib/api";

/** Normalize an endpoint address for dedupe/comparison (scheme- and /v1-insensitive). */
const normAddr = (s: string) => s.trim().replace(/\/+$/, "").replace(/\/v1$/i, "");

interface Chat {
  id: string;
  title: string;
  messages: ChatMessage[];
  starred?: boolean;
  projectId?: string;
  /** Incognito chats live in memory only — never written to session history. */
  incognito?: boolean;
  /** Edit branches keyed by user-message vid ("fork from here" + version arrows). */
  variants?: Record<string, import("./lib/api").VariantSet>;
}

/** Give legacy messages stable ids so edit-branching can key variants. */
const withVids = (c: Chat): Chat => ({
  ...c,
  messages: c.messages.map((m) =>
    m.role === "user" && !m.vid ? { ...m, vid: `v${Math.random().toString(36).slice(2, 10)}` } : m,
  ),
});

export default function App() {
  const [userName, setUserName] = useState("");
  const persistReadyRef = useRef(false);
  // Theme persists across restarts (localStorage survives Tauri webview reloads).
  const [theme, setTheme] = useState<"light" | "dark">(() => {
    try { return localStorage.getItem("lhai-theme") === "dark" ? "dark" : "light"; } catch { return "light"; }
  });
  const [mode, setMode] = useState<Mode>("chat");
  const [screen, setScreen] = useState<"app" | "settings">("app");
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("general");

  const [hosts, setHosts] = useState<HostInfo[]>([]);
  const [extraHosts, setExtraHosts] = useState<HostInfo[]>([]);
  const allHosts = useMemo(() => {
    const byId = new Map<string, HostInfo>();
    for (const h of [...hosts, ...extraHosts]) byId.set(h.id, h);
    return [...byId.values()];
  }, [hosts, extraHosts]);
  const [selected, setSelected] = useState<{ host: HostInfo; model: ModelInfo } | null>(null);

  // ----- chat mode state -----
  const [chats, setChats] = useState<Chat[]>([{ id: "c1", title: "New chat", messages: [] }]);
  const [activeChatId, setActiveChatId] = useState("c1");
  const activeChat = chats.find((c) => c.id === activeChatId) ?? chats[0];
  const [searchText, setSearchText] = useState("");

  // ----- projects (group chats + shared instructions/knowledge) -----
  const [projects, setProjects] = useState<Project[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);

  // ----- memory (memory.md injected into every chat as context) -----
  const [memory, setMemory] = useState({ enabled: true, text: "" });

  const visibleChats = useMemo(() => {
    let filtered = chats;
    if (searchText.trim()) {
      filtered = chats.filter((c) => c.title.toLowerCase().includes(searchText.trim().toLowerCase()));
    } else if (activeProjectId) {
      filtered = chats.filter((c) => c.projectId === activeProjectId);
    }
    // Starred chats pin to the top, like Claude.
    return [...filtered].sort((a, b) => Number(!!b.starred) - Number(!!a.starred));
  }, [chats, searchText, activeProjectId]);

  // ----- code mode state (real tasks, real sessions) -----
  const [codeTasksRaw, setCodeTasks] = useState<CodeTask[]>([]);
  const [activeCodeId, setActiveCodeId] = useState<string | null>(null);
  const codeTasks = useMemo(() => [...codeTasksRaw].sort((a, b) => Number(!!b.starred) - Number(!!a.starred)), [codeTasksRaw]);

  useEffect(() => {
    document.body.classList.toggle("dark", theme === "dark");
    try { localStorage.setItem("lhai-theme", theme); } catch { /* storage unavailable */ }
  }, [theme]);

  // Manual "search again" hook exposed to Settings via scanRef.
  const scanRef = useRef<() => void>(() => {});

  // Discovery: initial scan + live refresh so hosts appear/disappear as they come and go.
  useEffect(() => {
    let alive = true;
    let inFlight = false; // never stack scans on top of each other
    const scan = () => {
      if (inFlight) return;
      inFlight = true;
      discoverHosts()
        .then((h) => {
          if (!alive) return;
          setHosts(h);
          setSelected((cur) => {
            // Keep the user's selection if that model is still being served.
            if (cur && h.some((x) => x.id === cur.host.id && x.models.some((m) => m.id === cur.model.id))) return cur;
            const first = h.find((x) => x.online && x.models.length > 0);
            return first ? { host: first, model: first.models[0] } : null;
          });
        })
        .catch(() => {})
        .finally(() => { inFlight = false; });
    };
    scanRef.current = scan;
    scan();
    const t = window.setInterval(scan, isTauri ? 8000 : 15000);
    return () => { alive = false; window.clearInterval(t); };
  }, []);

  // Identity (real OS username) + persisted sessions.
  useEffect(() => {
    // Memory rides into chats as context; the on/off toggle lives in host config.
    loadMemory().then((text) => setMemory((m) => ({ ...m, text }))).catch(() => {});
    if (isTauri) {
      getHostConfig()
        .then(async (c) => {
          setMemory((m) => ({ ...m, enabled: c.memoryEnabled ?? true }));
          // Reconnect saved custom endpoints; offline ones fail quietly and retry next start.
          for (const addr of c.customEndpoints ?? []) {
            connectByAddress(addr)
              .then((h) => setExtraHosts((prev) => [...prev.filter((x) => x.id !== h.id), h]))
              .catch(() => {});
          }
          // Resume hosting if it was on when the app last closed.
          if (c.hostingEnabled) startHosting(11434).catch(() => {});
        })
        .catch(() => {});
    } else {
      loadMemoryEnabledFallback()
        .then((on) => setMemory((m) => ({ ...m, enabled: on })))
        .catch(() => {});
    }

    getAppInfo().then((info) => setUserName(info.username)).catch(() => {});
    loadState().then((s) => {
      persistReadyRef.current = true;
      if (!s) return;
      if (Array.isArray(s.chats) && s.chats.length > 0) {
        setChats((s.chats as Chat[]).map(withVids));
        if (typeof s.activeChatId === "string" && s.chats.some((c: Chat) => c.id === s.activeChatId)) setActiveChatId(s.activeChatId);
      }
      if (Array.isArray(s.codeTasks)) {
        setCodeTasks(s.codeTasks);
        if (typeof s.activeCodeId === "string") setActiveCodeId(s.activeCodeId);
      }
      if (Array.isArray(s.projects)) setProjects(s.projects as Project[]);
    });
  }, []);

  // Persist sessions whenever they change (debounced) — chats and tasks survive restarts.
  useEffect(() => {
    if (!persistReadyRef.current) return; // don't clobber saved state before the first load settles
    const t = window.setTimeout(() => {
      // Incognito chats stay in memory only.
      saveState({ chats: chats.filter((c) => !c.incognito), codeTasks: codeTasksRaw, activeChatId, activeCodeId, projects });
    }, 600);
    return () => window.clearTimeout(t);
  }, [chats, codeTasksRaw, activeChatId, activeCodeId, projects]);

  const handleConnect = async (address: string) => {
    const h = await connectByAddress(address);
    setExtraHosts((prev) => [...prev.filter((x) => x.id !== h.id), h]);
    // Persist so the endpoint survives restarts (Settings → General shows/removes it).
    if (isTauri) {
      try {
        const c = await getHostConfig();
        const list = c.customEndpoints ?? [];
        if (!list.some((a) => normAddr(a) === normAddr(address))) {
          c.customEndpoints = [...list, address];
          await saveHostConfig(c);
        }
      } catch { /* persistence is best-effort; the session stays connected */ }
    }
  };

  /** Drop a custom endpoint from both the live host list and persisted config. */
  const removeCustomEndpoint = async (address: string) => {
    setExtraHosts((prev) => prev.filter((x) => !(x.apiBase && normAddr(x.apiBase) === normAddr(address))));
    if (!isTauri) return;
    try {
      const c = await getHostConfig();
      c.customEndpoints = (c.customEndpoints ?? []).filter((a) => normAddr(a) !== normAddr(address));
      await saveHostConfig(c);
    } catch { /* best-effort */ }
  };

  const setMessages = (updater: (prev: ChatMessage[]) => ChatMessage[]) => {
    setChats((prev) =>
      prev.map((c) => {
        if (c.id !== activeChatId) return c;
        const messages = updater(c.messages);
        // Auto-title from first user message.
        const title =
          c.title === "New chat" && messages[0]?.role === "user"
            ? messages[0].text.slice(0, 32) + (messages[0].text.length > 32 ? "…" : "")
            : c.title;
        return { ...c, messages, title };
      }),
    );
  };

  // ----- chat actions (star / rename / delete) -----
  const toggleStar = (id: string) =>
    setChats((prev) => prev.map((c) => (c.id === id ? { ...c, starred: !c.starred } : c)));

  const renameChat = (id: string, title: string) => {
    const t = title.trim();
    if (!t) return;
    setChats((prev) => prev.map((c) => (c.id === id ? { ...c, title: t } : c)));
  };

  const deleteChat = (id: string) => {
    setChats((prev) => {
      const next = prev.filter((c) => c.id !== id);
      if (next.length === 0) return [{ id: `c${Date.now()}`, title: "New chat", messages: [] }];
      return next;
    });
    setActiveChatId((cur) => {
      if (cur !== id) return cur;
      const rest = chats.filter((c) => c.id !== id);
      return rest[0]?.id ?? "";
    });
  };

  // ----- in-app prompt dialog (native window.prompt is unreliable in Tauri's webview) -----
  const [promptDialog, setPromptDialog] = useState<null | {
    title: string;
    placeholder?: string;
    multiline?: boolean;
    value?: string;
    confirmLabel?: string;
    onSubmit: (v: string) => void;
  }>(null);

  // ----- project actions -----
  const newProject = () => {
    setPromptDialog({
      title: "New project",
      placeholder: "Project name — e.g. “Home lab”",
      onSubmit: (name) => {
        const t = name.trim();
        if (!t) return;
        const id = `p${Date.now()}`;
        setProjects((prev) => [...prev, { id, name: t }]);
        setActiveProjectId(id);
        setSearchText("");
        setScreen("app");
        setMode("chat");
      },
    });
  };

  const renameProject = (id: string, title: string) => {
    const t = title.trim();
    if (!t) return;
    setProjects((prev) => prev.map((p) => (p.id === id ? { ...p, name: t } : p)));
  };

  /** Project instructions ride to any host as the system prompt for its chats. */
  const editProjectInstructions = (id: string) => {
    const proj = projects.find((p) => p.id === id);
    setPromptDialog({
      title: "Project instructions",
      multiline: true,
      value: proj?.instructions ?? "",
      onSubmit: (text) => {
        setProjects((prev) =>
          prev.map((p) => (p.id === id ? { ...p, instructions: text.trim() || undefined } : p)),
        );
      },
    });
  };

  const deleteProject = (id: string) => {
    setProjects((prev) => prev.filter((p) => p.id !== id));
    // Chats survive; they just move back to “All chats”.
    setChats((prev) => prev.map((c) => (c.projectId === id ? { ...c, projectId: undefined } : c)));
    setActiveProjectId((cur) => (cur === id ? null : cur));
  };

  const moveChatToProject = (chatId: string, projectId: string | null) => {
    setChats((prev) => prev.map((c) => (c.id === chatId ? { ...c, projectId: projectId ?? undefined } : c)));
  };

  /** Attach text files as project knowledge; they ride along as system context. */
  const addProjectFiles = async (id: string, files: FileList | null) => {
    if (!files || files.length === 0) return;
    const read = (f: File) =>
      new Promise<{ name: string; size: number; text: string }>((resolve) => {
        const r = new FileReader();
        // Knowledge snippets only — keep prompts small.
        r.onload = () => resolve({ name: f.name, size: f.size, text: String(r.result ?? "").slice(0, 8192) });
        r.onerror = () => resolve({ name: f.name, size: f.size, text: "" });
        r.readAsText(f.slice(0, 16384));
      });
    const next = await Promise.all(Array.from(files).slice(0, 5).map(read));
    setProjects((prev) =>
      prev.map((p) => {
        if (p.id !== id) return p;
        const byName = new Map((p.files ?? []).map((f) => [f.name, f]));
        for (const f of next) byName.set(f.name, f);
        return { ...p, files: Array.from(byName.values()).slice(-10) };
      }),
    );
  };

  // ----- edit branching ("fork from here") -----
  /** Activate an edited line, snapshotting the pre-edit line as an alternative. */
  const applyEditVariant = (vid: string, line: ChatMessage[]) => {
    setChats((prev) =>
      prev.map((c) => {
        if (c.id !== activeChatId) return c;
        const vs = c.variants?.[vid] ?? { sel: -1, alts: [] as ChatMessage[][] };
        // First edit of this message: keep the pre-edit line as alternative 0.
        const base = vs.alts.length > 0 ? vs.alts : [c.messages];
        const alts = [...base, line];
        return {
          ...c,
          messages: line,
          variants: { ...(c.variants ?? {}), [vid]: { sel: alts.length - 1, alts } },
        };
      }),
    );
  };

  /** Cycle ‹ › between the stored versions of one edited message. */
  const switchVariant = (vid: string, delta: number) => {
    setChats((prev) =>
      prev.map((c) => {
        const vs = c.variants?.[vid];
        if (!vs || vs.alts.length < 2) return c;
        const n = vs.alts.length;
        const sel = (vs.sel + delta + n) % n;
        return { ...c, messages: vs.alts[sel], variants: { ...(c.variants ?? {}), [vid]: { ...vs, sel } } };
      }),
    );
  };

  const toggleMemory = async (enabled: boolean) => {
    setMemory((m) => ({ ...m, enabled }));
    try {
      if (isTauri) {
        const c = await getHostConfig();
        await saveHostConfig({ ...c, memoryEnabled: enabled });
      } else {
        await saveMemoryEnabled(enabled);
      }
    } catch { /* non-fatal */ }
  };

  const saveMemoryText = async (text: string) => {
    setMemory((m) => ({ ...m, text }));
    try { await saveMemory(text); } catch { /* non-fatal */ }
  };

  /** System prompt for the active chat: memory first, then project context. */
  const systemPrompt = useMemo(() => {
    const parts: string[] = [];
    if (memory.enabled && memory.text.trim()) parts.push(memory.text.trim());
    const proj = activeChat?.projectId ? projects.find((p) => p.id === activeChat.projectId) : undefined;
    if (proj) {
      if (proj.instructions?.trim()) parts.push(proj.instructions.trim());
      for (const f of proj.files ?? []) {
        if (f.text?.trim()) parts.push(`--- File: ${f.name} ---\n${f.text.trim()}`);
      }
    }
    return parts.length ? parts.join("\n\n") : undefined;
  }, [memory, projects, activeChat]);

  // ----- task actions (star / rename / delete), same menu as chats -----
  const toggleTaskStar = (id: string) =>
    setCodeTasks((prev) => prev.map((t) => (t.id === id ? { ...t, starred: !t.starred } : t)));

  const renameCodeTask = (id: string, title: string) => {
    const t = title.trim();
    if (!t) return;
    setCodeTasks((prev) => prev.map((x) => (x.id === id ? { ...x, title: t } : x)));
  };

  const deleteCodeTask = (id: string) => {
    setCodeTasks((prev) => prev.filter((x) => x.id !== id));
    setActiveCodeId((cur) => {
      if (cur !== id) return cur;
      const rest = codeTasksRaw.filter((x) => x.id !== id);
      return rest[0]?.id ?? null;
    });
  };

  const newChat = () => {
    const id = `c${Date.now()}`;
    // Chats created while a project is selected belong to it.
    setChats((prev) => [{ id, title: "New chat", messages: [], projectId: activeProjectId ?? undefined }, ...prev]);
    setActiveChatId(id);
    setSearchText("");
    setScreen("app");
    setMode("chat");
  };

  const newIncognitoChat = () => {
    const id = `c${Date.now()}`;
    setChats((prev) => [{ id, title: "New chat", messages: [], incognito: true, projectId: activeProjectId ?? undefined }, ...prev]);
    setActiveChatId(id);
    setSearchText("");
    setScreen("app");
    setMode("chat");
  };

  /** In-window /clear: wipe the conversation (and its branches) but keep the chat. */
  const clearChatContext = (id: string) => {
    setChats((prev) => prev.map((c) => (c.id === id ? { ...c, messages: [], variants: {} } : c)));
  };

  // ----- share-by-link over the LAN (served by this machine's host gate) -----
  const [shareModal, setShareModal] = useState<null | { url: string; qr?: string }>(null);
  const [toast, setToast] = useState<string | null>(null);
  const showToast = (msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 4500);
  };

  const shareChat = async (id: string) => {
    const c = chats.find((x) => x.id === id);
    if (!c) return;
    try {
      const res = await publishShare(
        c.title,
        { title: c.title, messages: c.messages.filter((m) => m.text.trim()).map((m) => ({ role: m.role, text: m.text })) },
      );
      let qr: string | undefined;
      try {
        const QR = await import("qrcode");
        qr = await QR.toDataURL(res.url, { margin: 1, width: 240 });
      } catch { /* QR is a nicety; the link alone still works */ }
      setShareModal({ url: res.url, qr });
    } catch (e: any) {
      showToast(String(e?.message ?? e));
    }
  };

  const importFromLink = () => {
    setPromptDialog({
      title: "Import a shared chat",
      placeholder: "Paste the share link — http://…/share/…",
      confirmLabel: "Import",
      onSubmit: async (v) => {
        try {
          const data = await fetchSharedChat(v.trim());
          const incoming = (data.chat?.messages ?? []).filter(
            (m): m is { role: "user" | "assistant"; text: string } =>
              !!m && (m.role === "user" || m.role === "assistant") && typeof m.text === "string",
          );
          const id = `c${Date.now()}`;
          setChats((prev) => [{ id, title: `${data.title || "Shared chat"} · imported`, messages: incoming }, ...prev]);
          setActiveChatId(id);
          setSearchText("");
          setScreen("app");
          setMode("chat");
        } catch (e: any) {
          showToast(String(e?.message ?? e));
        }
      },
    });
  };

  const newCodeTask = () => {
    const id = `t${Date.now()}`;
    setCodeTasks((prev) => [{ id, title: "New task", messages: [] }, ...prev]);
    setActiveCodeId(id);
    setScreen("app");
    setMode("code");
  };

  return (
    <div className="app">
      <Sidebar
        mode={mode}
        setMode={(m) => { setMode(m); setScreen("app"); }}
        screen={screen}
        openSettings={() => { setScreen("settings"); setSettingsTab(mode === "code" ? "hosting" : "general"); }}
        chats={visibleChats}
        activeChatId={activeChatId}
        selectChat={(id) => { setActiveChatId(id); setScreen("app"); }}
        newChat={newChat}
        newIncognitoChat={newIncognitoChat}
        clearChatContext={clearChatContext}
        shareChat={shareChat}
        importFromLink={importFromLink}
        toggleStar={toggleStar}
        renameChat={renameChat}
        deleteChat={deleteChat}
        toggleTaskStar={toggleTaskStar}
        renameCodeTask={renameCodeTask}
        deleteCodeTask={deleteCodeTask}
        searchText={searchText}
        setSearchText={setSearchText}
        hosts={allHosts}
        userName={userName}
        codeTasks={codeTasks}
        activeCodeTaskId={activeCodeId}
        selectCodeTask={(id) => { setActiveCodeId(id); setScreen("app"); }}
        newCodeTask={newCodeTask}
        projects={projects}
        activeProjectId={activeProjectId}
        selectProject={(id) => {
          setActiveProjectId((cur) => (cur === id ? null : id));
          setSearchText("");
          setScreen("app");
        }}
        newProject={newProject}
        renameProject={renameProject}
        editProjectInstructions={editProjectInstructions}
        deleteProject={deleteProject}
        addProjectFiles={addProjectFiles}
        moveChatToProject={moveChatToProject}
      />

      {screen === "settings" ? (
        <Settings tab={settingsTab} setTab={setSettingsTab} theme={theme} setTheme={setTheme} hosts={allHosts}
          onRefreshHosts={() => scanRef.current()}
          onRemoveCustomEndpoint={removeCustomEndpoint}
          memoryEnabled={memory.enabled}
          onToggleMemory={toggleMemory}
          memoryText={memory.text}
          onSaveMemory={saveMemoryText}
          onResetAll={async () => {
            await saveState({ chats: [], codeTasks: [], activeChatId: null, activeCodeId: null });
            setChats([{ id: `c${Date.now()}`, title: "New chat", messages: [] }]);
            setActiveChatId("");
            setCodeTasks([]);
            setActiveCodeId(null);
          }} />
      ) : mode === "code" ? (
        <CodeMode
          hosts={allHosts}
          selected={selected}
          tasks={codeTasks}
          activeId={activeCodeId}
          setTasks={setCodeTasks as any}
          onNewTask={newCodeTask}
          onSelect={(host, model) => setSelected({ host, model })}
        />
      ) : selected ? (
        <ChatView
          messages={activeChat.messages}
          setMessages={setMessages}
          hosts={allHosts}
          selected={selected}
          onSelect={(host, model) => setSelected({ host, model })}
          onConnect={handleConnect}
          userName={userName}
          systemPrompt={systemPrompt}
          variants={activeChat.variants}
          onApplyVariant={applyEditVariant}
          onSwitchVariant={switchVariant}
        />
      ) : (
        <div className="main" style={{ alignItems: "center", justifyContent: "center", color: "var(--text-soft)", gap: 14 }}>
          <div className="hero">
            <h1>No AI host found</h1>
            <p>
              Start Ollama or LM Studio on this machine, turn on Hosting in Settings,
              or connect a friend's computer by IP from the model picker.
            </p>
            <button className="btn primary" style={{ marginTop: 20, padding: "9px 20px" }}
              onClick={() => { setScreen("settings"); setSettingsTab("hosting"); }}>
              Open Hosting settings
            </button>
          </div>
        </div>
      )}

      {/* In-app prompt dialog (replaces window.prompt, which Tauri's webview may swallow). */}
      {promptDialog && (
        <div
          onClick={() => setPromptDialog(null)}
          style={{ position: "fixed", inset: 0, background: "rgba(20,18,15,.4)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000 }}
        >
          <div className="card" onClick={(e) => e.stopPropagation()} style={{ width: 440, maxWidth: "92%", margin: 0 }}>
            <h4>{promptDialog.title}</h4>
            {promptDialog.multiline ? (
              <textarea
                id="lhai-prompt-input" className="inp" autoFocus rows={6} defaultValue={promptDialog.value ?? ""}
                style={{ width: "100%", resize: "vertical", marginTop: 8 }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { const v = (e.target as HTMLTextAreaElement).value; setPromptDialog(null); promptDialog.onSubmit(v); }
                  if (e.key === "Escape") setPromptDialog(null);
                }}
              />
            ) : (
              <input
                id="lhai-prompt-input" className="inp" autoFocus defaultValue="" placeholder={promptDialog.placeholder}
                style={{ width: "100%", marginTop: 8 }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") { const v = (e.target as HTMLInputElement).value; setPromptDialog(null); promptDialog.onSubmit(v); }
                  if (e.key === "Escape") setPromptDialog(null);
                }}
              />
            )}
            <div style={{ display: "flex", gap: 6, marginTop: 10, justifyContent: "flex-end" }}>
              <button className="btn" onClick={() => setPromptDialog(null)}>Cancel</button>
              <button
                className="btn primary"
                onClick={() => {
                  const el = document.getElementById("lhai-prompt-input") as HTMLInputElement | HTMLTextAreaElement | null;
                  const v = el?.value ?? "";
                  setPromptDialog(null);
                  promptDialog.onSubmit(v);
                }}
              >{promptDialog.confirmLabel ?? (promptDialog.multiline ? "Save" : "Create project")}</button>
            </div>
          </div>
        </div>
      )}

      {/* Share-by-link modal: QR + copyable LAN link served by this machine's host. */}
      {shareModal && (
        <div
          onClick={() => setShareModal(null)}
          style={{ position: "fixed", inset: 0, background: "rgba(20,18,15,.4)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000 }}
        >
          <div className="card" onClick={(e) => e.stopPropagation()} style={{ width: 380, maxWidth: "92%", margin: 0, textAlign: "center" }}>
            <h4>🔗 Share this chat</h4>
            <p style={{ fontSize: 12.5, color: "var(--text-faint)", marginTop: 6, lineHeight: 1.5 }}>
              Live on your LAN while you host. Scan or send the link — on the other computer open LocalHostedAI and use
              “🔗 Import from link” in the chat sidebar.
            </p>
            {shareModal.qr && (
              <img src={shareModal.qr} alt="Share QR code" style={{ width: 200, height: 200, margin: "10px auto", display: "block", background: "#fff", borderRadius: 8, padding: 6 }} />
            )}
            <input className="inp" readOnly value={shareModal.url} onFocus={(e) => e.target.select()} style={{ width: "100%", fontSize: 12 }} />
            <div style={{ display: "flex", gap: 6, marginTop: 10, justifyContent: "center" }}>
              <button className="btn primary" onClick={() => navigator.clipboard.writeText(shareModal.url).then(() => showToast("Link copied"))}>⧉ Copy link</button>
              <button className="btn" onClick={() => setShareModal(null)}>Close</button>
            </div>
          </div>
        </div>
      )}

      {/* Lightweight status toast for share/import feedback. */}
      {toast && (
        <div style={{ position: "fixed", bottom: 18, left: "50%", transform: "translateX(-50%)", background: "var(--panel)", border: "1px solid var(--border)", borderRadius: 10, padding: "9px 16px", fontSize: 12.5, zIndex: 1100, maxWidth: "80vw", boxShadow: "0 4px 18px rgba(0,0,0,.18)" }}>
          {toast}
        </div>
      )}
    </div>
  );
}