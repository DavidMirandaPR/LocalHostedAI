import { useEffect, useMemo, useRef, useState } from "react";
import Sidebar, { type CodeTask, type Mode } from "./components/Sidebar";
import ChatView from "./components/ChatView";
import CodeMode from "./components/CodeMode";
import Settings, { type SettingsTab } from "./components/Settings";
import {
  connectByAddress, discoverHosts, getAppInfo, isTauri, loadState, saveState,
  type ChatMessage, type HostInfo, type ModelInfo,
} from "./lib/api";

interface Chat {
  id: string;
  title: string;
  messages: ChatMessage[];
  starred?: boolean;
}

export default function App() {
  const [userName, setUserName] = useState("");
  const persistReadyRef = useRef(false);
  const [theme, setTheme] = useState<"light" | "dark">("light");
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
  const visibleChats = useMemo(() => {
    const filtered = searchText.trim()
      ? chats.filter((c) => c.title.toLowerCase().includes(searchText.trim().toLowerCase()))
      : chats;
    // Starred chats pin to the top, like Claude.
    return [...filtered].sort((a, b) => Number(!!b.starred) - Number(!!a.starred));
  }, [chats, searchText]);

  // ----- code mode state (real tasks, real sessions) -----
  const [codeTasksRaw, setCodeTasks] = useState<CodeTask[]>([]);
  const [activeCodeId, setActiveCodeId] = useState<string | null>(null);
  const codeTasks = useMemo(() => [...codeTasksRaw].sort((a, b) => Number(!!b.starred) - Number(!!a.starred)), [codeTasksRaw]);

  useEffect(() => {
    document.body.classList.toggle("dark", theme === "dark");
  }, [theme]);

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
    scan();
    const t = window.setInterval(scan, isTauri ? 8000 : 15000);
    return () => { alive = false; window.clearInterval(t); };
  }, []);

  // Identity (real OS username) + persisted sessions.
  useEffect(() => {
    getAppInfo().then((info) => setUserName(info.username)).catch(() => {});
    loadState().then((s) => {
      persistReadyRef.current = true;
      if (!s) return;
      if (Array.isArray(s.chats) && s.chats.length > 0) {
        setChats(s.chats);
        if (typeof s.activeChatId === "string" && s.chats.some((c: Chat) => c.id === s.activeChatId)) setActiveChatId(s.activeChatId);
      }
      if (Array.isArray(s.codeTasks)) {
        setCodeTasks(s.codeTasks);
        if (typeof s.activeCodeId === "string") setActiveCodeId(s.activeCodeId);
      }
    });
  }, []);

  // Persist sessions whenever they change (debounced) — chats and tasks survive restarts.
  useEffect(() => {
    if (!persistReadyRef.current) return; // don't clobber saved state before the first load settles
    const t = window.setTimeout(() => {
      saveState({ chats, codeTasks: codeTasksRaw, activeChatId, activeCodeId });
    }, 600);
    return () => window.clearTimeout(t);
  }, [chats, codeTasksRaw, activeChatId, activeCodeId]);

  const handleConnect = async (address: string) => {
    const h = await connectByAddress(address);
    setExtraHosts((prev) => [...prev.filter((x) => x.id !== h.id), h]);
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
    setChats((prev) => [{ id, title: "New chat", messages: [] }, ...prev]);
    setActiveChatId(id);
    setSearchText("");
    setScreen("app");
    setMode("chat");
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
      />

      {screen === "settings" ? (
        <Settings tab={settingsTab} setTab={setSettingsTab} theme={theme} setTheme={setTheme} hosts={allHosts}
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
    </div>
  );
}