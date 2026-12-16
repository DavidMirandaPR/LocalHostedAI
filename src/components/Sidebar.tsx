import { useEffect, useState } from "react";
import type { HostInfo } from "../lib/api";

export type Mode = "chat" | "code";

export interface CodeTask {
  id: string;
  title: string;
  starred?: boolean;
  messages: { role: "user" | "assistant"; text: string; streaming?: boolean }[];
}

interface ChatRow {
  id: string;
  title: string;
  starred?: boolean;
}

interface Props {
  mode: Mode;
  setMode: (m: Mode) => void;
  screen: "app" | "settings";
  openSettings: () => void;
  chats: ChatRow[];
  activeChatId: string;
  selectChat: (id: string) => void;
  newChat: () => void;
  searchText: string;
  setSearchText: (s: string) => void;
  hosts: HostInfo[];
  codeTasks: CodeTask[];
  activeCodeTaskId: string | null;
  selectCodeTask: (id: string) => void;
  newCodeTask: () => void;
  toggleStar: (id: string) => void;
  renameChat: (id: string, title: string) => void;
  deleteChat: (id: string) => void;
  toggleTaskStar: (id: string) => void;
  renameCodeTask: (id: string, title: string) => void;
  deleteCodeTask: (id: string) => void;
  userName?: string;
}

interface MenuState {
  x: number;
  y: number;
  kind: "chat" | "task";
  id: string;
  starred: boolean;
}

export default function Sidebar({
  mode, setMode, screen, openSettings, chats, activeChatId, selectChat, newChat,
  searchText, setSearchText, hosts, codeTasks, activeCodeTaskId, selectCodeTask, newCodeTask,
  toggleStar, renameChat, deleteChat, toggleTaskStar, renameCodeTask, deleteCodeTask,
  userName,
}: Props) {
  const who = (userName || "You").trim() || "You";
  const onlineHosts = hosts.filter((h) => h.online);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState("");
  const [menu, setMenu] = useState<MenuState | null>(null);

  // Close the context menu on outside click / Escape / scroll.
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setMenu(null); };
    window.addEventListener("click", close);
    window.addEventListener("scroll", close, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [menu]);

  const openMenu = (x: number, y: number, kind: "chat" | "task", id: string, starred: boolean) => {
    setMenu({ x: Math.min(x, window.innerWidth - 200), y: Math.min(y, window.innerHeight - 170), kind, id, starred });
  };

  const commitRename = () => {
    if (editingId && menu?.kind === "task") renameCodeTask(editingId, editValue);
    else if (editingId) renameChat(editingId, editValue);
    setEditingId(null);
  };

  const startRename = (id: string, title: string) => { setEditValue(title); setEditingId(id); };

  const menuStar = () => menu && (menu.kind === "chat" ? toggleStar(menu.id) : toggleTaskStar(menu.id));
  const menuDelete = () => { if (!menu) return; menu.kind === "chat" ? deleteChat(menu.id) : deleteCodeTask(menu.id); };

  return (
    <aside className="sidebar">
      <div className="brand"><span className="logo">✳</span> LocalHostedAI</div>

      <div className="modetoggle">
        <button className={mode === "chat" ? "active" : ""} onClick={() => setMode("chat")}>💬 Chat</button>
        <button className={mode === "code" ? "active" : ""} onClick={() => setMode("code")}>⌘ Code</button>
      </div>

      {mode === "chat" ? (
        <>
          <button className="newchat" onClick={newChat}>＋&nbsp;&nbsp;New chat</button>
          <input
            className="searchbox" style={{ background: "transparent", outline: "none", width: "100%" }}
            placeholder="Search chats…" value={searchText} onChange={(e) => setSearchText(e.target.value)}
          />
          <div className="convlist">
            <div className="convlabel">{searchText ? `Results (${chats.length})` : "Today"}</div>
            {chats.map((c) => (
              <div
                key={c.id}
                className={`conv ${screen === "app" && c.id === activeChatId ? "active" : ""}`}
                onClick={() => selectChat(c.id)}
                onDoubleClick={() => startRename(c.id, c.title)}
                onContextMenu={(e) => { e.preventDefault(); openMenu(e.clientX, e.clientY, "chat", c.id, !!c.starred); }}
              >
                {c.starred && <span style={{ color: "var(--accent)", flexShrink: 0 }}>★</span>}
                {editingId === c.id ? (
                  <input
                    autoFocus className="inp" style={{ flex: 1, minWidth: 0, fontSize: 12.5, padding: "3px 7px" }}
                    value={editValue}
                    onChange={(e) => setEditValue(e.target.value)}
                    onClick={(e) => e.stopPropagation()}
                    onKeyDown={(e) => { if (e.key === "Enter") commitRename(); if (e.key === "Escape") setEditingId(null); }}
                    onBlur={commitRename}
                  />
                ) : (
                  <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>{c.title}</span>
                )}
                {editingId !== c.id && (
                  <button
                    className="rowmore" title="More options"
                    onClick={(e) => {
                      e.stopPropagation();
                      const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                      openMenu(r.left - 150, r.bottom + 4, "chat", c.id, !!c.starred);
                    }}
                  >⋯</button>
                )}
              </div>
            ))}
            {chats.length === 0 && searchText && (
              <div className="conv" style={{ color: "var(--text-faint)", cursor: "default" }}>No matching chats</div>
            )}
          </div>
        </>
      ) : (
        <>
          <button className="newchat" onClick={newCodeTask}>＋&nbsp;&nbsp;New task</button>
          <div className="convlist">
            <div className="convlabel">Tasks</div>
            {codeTasks.map((t) => (
              <div
                key={t.id}
                className={`conv ${t.id === activeCodeTaskId ? "active" : ""}`}
                onClick={() => selectCodeTask(t.id)}
                onDoubleClick={() => startRename(t.id, t.title)}
                onContextMenu={(e) => { e.preventDefault(); openMenu(e.clientX, e.clientY, "task", t.id, !!t.starred); }}
              >
                <span className={`tstat ${t.messages.length > 0 ? "ok" : "arch"}`}>{t.messages.length > 0 ? "✓" : "–"}</span>
                {t.starred && <span style={{ color: "var(--accent)", flexShrink: 0 }}>★</span>}
                {editingId === t.id ? (
                  <input
                    autoFocus className="inp" style={{ flex: 1, minWidth: 0, fontSize: 12.5, padding: "3px 7px" }}
                    value={editValue}
                    onChange={(e) => setEditValue(e.target.value)}
                    onClick={(e) => e.stopPropagation()}
                    onKeyDown={(e) => { if (e.key === "Enter") commitRename(); if (e.key === "Escape") setEditingId(null); }}
                    onBlur={commitRename}
                  />
                ) : (
                  <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>{t.title}</span>
                )}
                {editingId !== t.id && (
                  <button
                    className="rowmore" title="More options"
                    onClick={(e) => {
                      e.stopPropagation();
                      const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                      openMenu(r.left - 150, r.bottom + 4, "task", t.id, !!t.starred);
                    }}
                  >⋯</button>
                )}
              </div>
            ))}
            {codeTasks.length === 0 && (
              <div className="conv" style={{ color: "var(--text-faint)", cursor: "default" }}>No tasks yet — start one</div>
            )}
            <div className="convlabel" style={{ marginTop: 8 }}>Host capacity</div>
            {onlineHosts.length === 0 && (
              <div className="hostslots">No hosts online</div>
            )}
            {onlineHosts.map((h) => (
              <div key={h.id} className="hostslots">
                <span className={`statusdot ${h.models.some((m) => m.status === "busy") ? "warn" : ""}`} />
                {h.name.replace("This Mac ", "")} · {h.access === "pending" ? "awaiting approval" : `${h.models.length} model${h.models.length === 1 ? "" : "s"}`}
              </div>
            ))}
          </div>
        </>
      )}

      {/* Context menu (right-click or ⋯) */}
      {menu && (
        <div className="ctxmenu" style={{ left: menu.x, top: menu.y }} onClick={(e) => e.stopPropagation()}>
          <button className="ctxitem" onClick={() => { const list = mode === "chat" ? chats : codeTasks; const item = list.find((x) => x.id === menu.id); if (item) startRename(item.id, item.title); setMenu(null); }}>
            ✎&nbsp;&nbsp;Rename
          </button>
          <button className="ctxitem" onClick={() => { menuStar(); setMenu(null); }}>
            {menu.starred ? "\u2606\u00A0\u00A0Unstar" : "\u2605\u00A0\u00A0Star"}
          </button>
          <div className="ctxsep" />
          <button className="ctxitem danger" onClick={() => { menuDelete(); setMenu(null); }}>
            🗑&nbsp;&nbsp;Delete
          </button>
        </div>
      )}

      <div className="usercard" onClick={openSettings}>
        <span className="avatar">{(who[0] || "Y").toUpperCase()}</span>
        <div>
          <div className="uname">{who}</div>
          <div className="urole">{onlineHosts.length} host{onlineHosts.length === 1 ? "" : "s"} on network</div>
        </div>
        <button className="gear" onClick={(e) => { e.stopPropagation(); openSettings(); }}>⚙</button>
      </div>
    </aside>
  );
}