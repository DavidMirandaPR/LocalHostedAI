import { useEffect, useRef, useState } from "react";
import type { HostInfo, Project } from "../lib/api";

export type Mode = "chat" | "code";

export interface CodeTask {
  id: string;
  title: string;
  starred?: boolean;
  /** Plan mode: the model proposes a step-by-step plan before writing code. */
  planMode?: boolean;
  /** Auto-accept file cards into the workspace instead of waiting for 💾 clicks. */
  autoSave?: boolean;
  messages: { role: "user" | "assistant"; text: string; streaming?: boolean }[];
}

interface ChatRow {
  id: string;
  title: string;
  starred?: boolean;
  incognito?: boolean;
  projectId?: string;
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
  newIncognitoChat: () => void;
  clearChatContext: (id: string) => void;
  shareChat: (id: string) => void;
  importFromLink: () => void;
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
  // ----- projects -----
  projects: Project[];
  activeProjectId: string | null;
  selectProject: (id: string) => void;
  newProject: () => void;
  renameProject: (id: string, title: string) => void;
  editProjectInstructions: (id: string) => void;
  deleteProject: (id: string) => void;
  addProjectFiles: (id: string, files: FileList | null) => void;
  moveChatToProject: (chatId: string, projectId: string | null) => void;
}

interface MenuState {
  x: number;
  y: number;
  kind: "chat" | "task" | "project";
  id: string;
  starred: boolean;
}

export default function Sidebar({
  mode, setMode, screen, openSettings, chats, activeChatId, selectChat, newChat,
  newIncognitoChat, clearChatContext, shareChat, importFromLink,
  searchText, setSearchText, hosts, codeTasks, activeCodeTaskId, selectCodeTask, newCodeTask,
  toggleStar, renameChat, deleteChat, toggleTaskStar, renameCodeTask, deleteCodeTask,
  userName,
  projects, activeProjectId, selectProject, newProject, renameProject,
  editProjectInstructions, deleteProject, addProjectFiles, moveChatToProject,
}: Props) {
  const who = (userName || "You").trim() || "You";
  const onlineHosts = hosts.filter((h) => h.online);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState("");
  const [menu, setMenu] = useState<MenuState | null>(null);
  // Hidden file input used by "Attach files…" in the project context menu.
  const fileInputRef = useRef<HTMLInputElement>(null);
  const attachTargetRef = useRef<string | null>(null);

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

  const openMenu = (x: number, y: number, kind: MenuState["kind"], id: string, starred: boolean) => {
    setMenu({ x: Math.min(x, window.innerWidth - 200), y: Math.min(y, window.innerHeight - 260), kind, id, starred });
  };

  const commitRename = () => {
    if (editingId && menu?.kind === "task") renameCodeTask(editingId, editValue);
    else if (editingId && menu?.kind === "project") renameProject(editingId, editValue);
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
          <div style={{ display: "flex", gap: 6, alignItems: "stretch" }}>
            <button style={{ flex: 1 }} className="newchat" onClick={newChat}>＋&nbsp;&nbsp;New chat</button>
            <button
              title="New incognito chat — not saved to history"
              onClick={newIncognitoChat}
              style={{
                flexShrink: 0, padding: "0 12px", borderRadius: 8, cursor: "pointer",
                border: "1px solid var(--border)", background: "transparent", color: "var(--text-faint)", fontSize: 14,
              }}
            >🕶</button>
          </div>
          <input
            className="searchbox" style={{ background: "transparent", outline: "none", width: "100%" }}
            placeholder="Search chats…" value={searchText} onChange={(e) => setSearchText(e.target.value)}
          />
          <div className="convlist">
            {!searchText && (
              <>
                <div className="convlabel" style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                  Projects
                  <button
                    title="New project"
                    onClick={newProject}
                    style={{ background: "none", border: "none", color: "var(--text-faint)", cursor: "pointer", fontSize: 13, lineHeight: 1, padding: 0 }}
                  >＋</button>
                </div>
                {projects.map((p) => (
                  <div
                    key={p.id}
                    className={`conv ${screen === "app" && p.id === activeProjectId ? "active" : ""}`}
                    onClick={() => selectProject(p.id)}
                    onContextMenu={(e) => { e.preventDefault(); openMenu(e.clientX, e.clientY, "project", p.id, false); }}
                  >
                    <span style={{ flexShrink: 0 }}>⌂</span>
                    {editingId === p.id ? (
                      <input
                        autoFocus className="inp" style={{ flex: 1, minWidth: 0, fontSize: 12.5, padding: "3px 7px" }}
                        value={editValue}
                        onChange={(e) => setEditValue(e.target.value)}
                        onClick={(e) => e.stopPropagation()}
                        onKeyDown={(e) => { if (e.key === "Enter") commitRename(); if (e.key === "Escape") setEditingId(null); }}
                        onBlur={commitRename}
                      />
                    ) : (
                      <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>{p.name}</span>
                    )}
                    {editingId !== p.id && (
                      <button
                        className="rowmore" title="Project options"
                        onClick={(e) => {
                          e.stopPropagation();
                          const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                          openMenu(r.left - 150, r.bottom + 4, "project", p.id, false);
                        }}
                      >⋯</button>
                    )}
                  </div>
                ))}
              </>
            )}
            <div className="convlabel">
              {searchText ? `Results (${chats.length})` : activeProjectId
                ? `Chats in ${projects.find((p) => p.id === activeProjectId)?.name ?? "project"}`
                : "Today"}
            </div>
            {chats.map((c) => (
              <div
                key={c.id}
                className={`conv ${screen === "app" && c.id === activeChatId ? "active" : ""}`}
                onClick={() => selectChat(c.id)}
                onDoubleClick={() => startRename(c.id, c.title)}
                onContextMenu={(e) => { e.preventDefault(); openMenu(e.clientX, e.clientY, "chat", c.id, !!c.starred); }}
              >
                {c.starred && <span style={{ color: "var(--accent)", flexShrink: 0 }}>★</span>}
                {c.incognito && <span title="Incognito — not saved to history" style={{ flexShrink: 0, opacity: 0.75 }}>🕶</span>}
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
            {chats.length === 0 && !searchText && activeProjectId && (
              <div className="conv" style={{ color: "var(--text-faint)", cursor: "default", whiteSpace: "normal" }}>
                No chats in this project yet — “New chat” starts one here.
              </div>
            )}
            {!searchText && (
              <button
                onClick={importFromLink}
                title="Import a conversation someone shared from their host on this LAN"
                style={{ margin: "10px 8px 4px", width: "calc(100% - 16px)", padding: "7px 10px", border: "1px dashed var(--border)", borderRadius: 8, background: "transparent", color: "var(--text-faint)", cursor: "pointer", fontSize: 12 }}
              >🔗 Import from link…</button>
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
          {menu.kind === "project" ? (
            <>
              <button className="ctxitem" onClick={() => { const p = projects.find((x) => x.id === menu.id); if (p) startRename(p.id, p.name); setMenu(null); }}>
                ✎&nbsp;&nbsp;Rename
              </button>
              <button className="ctxitem" onClick={() => { editProjectInstructions(menu.id); setMenu(null); }}>
                📝&nbsp;&nbsp;Edit instructions…
              </button>
              <button className="ctxitem" onClick={() => { attachTargetRef.current = menu.id; fileInputRef.current?.click(); setMenu(null); }}>
                📎&nbsp;&nbsp;Attach files…{(() => { const n = projects.find((x) => x.id === menu.id)?.files?.length ?? 0; return n > 0 ? ` (${n})` : ""; })()}
              </button>
              <div className="ctxsep" />
              <button className="ctxitem danger" onClick={() => { deleteProject(menu.id); setMenu(null); }}>
                🗑&nbsp;&nbsp;Delete project
              </button>
            </>
          ) : (
            <>
              <button className="ctxitem" onClick={() => { const list = mode === "chat" ? chats : codeTasks; const item = list.find((x) => x.id === menu.id); if (item) startRename(item.id, item.title); setMenu(null); }}>
                ✎&nbsp;&nbsp;Rename
              </button>
              <button className="ctxitem" onClick={() => { menuStar(); setMenu(null); }}>
                {menu.starred ? "\u2606\u00A0\u00A0Unstar" : "\u2605\u00A0\u00A0Star"}
              </button>
              {mode === "chat" && (
                <button className="ctxitem" onClick={() => { clearChatContext(menu.id); setMenu(null); }}>
                  🧹&nbsp;&nbsp;Clear context
                </button>
              )}
              {mode === "chat" && (
                <button className="ctxitem" onClick={() => { shareChat(menu.id); setMenu(null); }}>
                  🔗&nbsp;&nbsp;Share…
                </button>
              )}
              {mode === "chat" && projects.length > 0 && (
                <>
                  <div className="ctxsep" />
                  <div className="convlabel" style={{ padding: "4px 10px 2px", fontSize: 10.5 }}>Move to project</div>
                  {projects.map((p) => (
                    <button key={p.id} className="ctxitem" onClick={() => { moveChatToProject(menu.id, p.id); setMenu(null); }}>
                      ⌂&nbsp;&nbsp;{p.name}
                    </button>
                  ))}
                  {chats.find((x) => x.id === menu.id)?.projectId && (
                    <button className="ctxitem" onClick={() => { moveChatToProject(menu.id, null); setMenu(null); }}>
                      ✕&nbsp;&nbsp;No project
                    </button>
                  )}
                </>
              )}
              <div className="ctxsep" />
              <button className="ctxitem danger" onClick={() => { menuDelete(); setMenu(null); }}>
                🗑&nbsp;&nbsp;Delete
              </button>
            </>
          )}
        </div>
      )}

      {/* Hidden picker for project knowledge files (text-like only). */}
      <input
        ref={fileInputRef} type="file" multiple
        accept=".txt,.md,.markdown,.json,.csv,.yaml,.yml,.toml,.py,.ts,.tsx,.js,.jsx,.rs,.go,.rb,.java,.c,.cpp,.h,.html,.css,.sh,.log"
        style={{ display: "none" }}
        onChange={(e) => { const id = attachTargetRef.current; if (id) addProjectFiles(id, e.target.files); e.target.value = ""; }}
      />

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