import { useEffect, useRef, useState } from "react";
import { autoThinks, listWorkspaceFiles, readTaskFile, runWorkspaceCommand, saveTaskFile, streamChat, workspaceDir, type HostInfo, type ModelInfo, type WorkspaceFile } from "../lib/api";
import { fmtTok } from "./ChatView";
import CtxRing from "./CtxRing";
import ModelPicker from "./ModelPicker";
import type { CodeTask } from "./Sidebar";

interface Props {
  hosts: HostInfo[];
  selected: { host: HostInfo; model: ModelInfo } | null;
  tasks: CodeTask[];
  activeId: string | null;
  setTasks: (updater: (prev: CodeTask[]) => CodeTask[]) => void;
  onNewTask: () => void;
  onSelect?: (host: HostInfo, model: ModelInfo) => void;
}

const FILE_EXT = /\.(py|ts|tsx|js|jsx|rs|go|rb|java|c|cpp|h|md|json|ya?ml|sh|swift|kt)$/i;

/** Renders assistant output, promoting ```lang filename``` fences into saveable file cards.
 *  When onSave is provided each card gets a 💾 button that writes the file into the
 *  task's workspace on this computer; `saved` tracks which (idBase:name) pairs are written. */
function renderCodeBody(text: string, streaming?: boolean, idBase = "", onSave?: (name: string, code: string) => void, saved?: Set<string>) {
  const parts = text.split(/```([^\n`]*)\n?([\s\S]*?)(?:```|$)/g);
  const out: React.JSX.Element[] = [];
  for (let i = 0; i < parts.length; i++) {
    if (i % 3 === 0) {
      if (parts[i]) out.push(<span key={i}>{parts[i]}</span>);
    } else {
      const info = (parts[i] ?? "").trim();
      const code = parts[i + 1] ?? "";
      i++;
      const tokens = info.split(/\s+/).filter(Boolean);
      const fileTok = tokens.find((t) => FILE_EXT.test(t));
      if (fileTok) {
        const savedHere = !!saved?.has(`${idBase}:${fileTok}`);
        out.push(
          <div className="diffcard" key={`f-${i}`} style={{ width: "100%", marginTop: 10 }}>
            <div className="diffhead">✎ wrote file&nbsp;<span style={{ fontFamily: "var(--mono)", fontSize: 11 }}>{fileTok}</span>
              <span style={{ marginLeft: "auto", display: "inline-flex", alignItems: "center", gap: 8 }}>
                <span className="filesbadge">{code.split("\n").length} lines</span>
                {onSave && (
                  <button
                    className="filesbadge"
                    disabled={savedHere}
                    title={savedHere ? "Saved to this task's workspace" : "Save into this task's workspace on this computer"}
                    style={{ cursor: savedHere ? "default" : "pointer", opacity: savedHere ? 0.7 : 1 }}
                    onClick={() => onSave(fileTok, code.replace(/\n$/, "") + "\n")}
                  >{savedHere ? "✓ saved" : "💾 save"}</button>
                )}
              </span></div>
            <pre className="cb" style={{ margin: 0, border: "none", borderRadius: 0 }}>{code.replace(/\n$/, "")}</pre>
          </div>,
        );
      } else {
        out.push(
          <pre className="cb" key={`c-${i}`}>
            {info && <div style={{ fontSize: 10.5, color: "var(--text-faint)", marginBottom: 6 }}>{info}</div>}
            {code}
          </pre>,
        );
      }
    }
  }
  return (<>{out}{streaming && <span className="caret" />}</>);
}

/** Pull every ```lang filename``` fence out of a finished message (used by auto-accept). */
function extractFiles(text: string): { name: string; code: string }[] {
  const parts = text.split(/```([^\n`]*)\n?([\s\S]*?)(?:```|$)/g);
  const out: { name: string; code: string }[] = [];
  for (let i = 1; i < parts.length; i += 3) {
    const info = (parts[i] ?? "").trim();
    const code = parts[i + 1] ?? "";
    const fileTok = info.split(/\s+/).filter(Boolean).find((t) => FILE_EXT.test(t));
    if (fileTok) out.push({ name: fileTok, code: code.replace(/\n$/, "") + "\n" });
  }
  return out;
}

export default function CodeMode({ hosts, selected, tasks, activeId, setTasks, onNewTask, onSelect }: Props) {
  const [draft, setDraft] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const stopRef = useRef<(() => void) | null>(null);
  const contentSeenRef = useRef(false);
  const startRef = useRef(0);
  const areaRef = useRef<HTMLDivElement>(null);

  const active = tasks.find((t) => t.id === activeId) ?? tasks[0] ?? null;

  useEffect(() => {
    areaRef.current?.scrollTo({ top: areaRef.current.scrollHeight });
  }, [active?.messages.length, active?.messages]);

  if (!selected) {
    return (
      <div className="main" style={{ alignItems: "center", justifyContent: "center", color: "var(--text-soft)" }}>
        No engine found — start Ollama/LM Studio or connect a host from the Chat tab.
      </div>
    );
  }

  const patchActive = (patch: (t: CodeTask) => CodeTask) =>
    setTasks((prev) => prev.map((t) => (t.id === active?.id ? patch(t) : t)));

  const patchLastMsg = (patch: (m: CodeTask["messages"][number]) => CodeTask["messages"][number]) =>
    patchActive((t) => {
      const msgs = [...t.messages];
      msgs[msgs.length - 1] = patch(msgs[msgs.length - 1]);
      return { ...t, messages: msgs };
    });

  // ----- workspace (per-task folder on this computer) -----
  const [wsFiles, setWsFiles] = useState<WorkspaceFile[]>([]);
  const [savedKeys, setSavedKeys] = useState<Set<string>>(new Set());
  const [showWs, setShowWs] = useState(false);
  const [preview, setPreview] = useState<{ path: string; content: string } | null>(null);
  // Accumulates the in-flight assistant turn so auto-accept can harvest file cards.
  const turnAccRef = useRef("");

  const refreshWs = (taskId: string) => {
    listWorkspaceFiles(taskId).then(setWsFiles).catch(() => setWsFiles([]));
  };
  useEffect(() => {
    if (active?.id) refreshWs(active.id); else setWsFiles([]);
    setShowWs(false); setPreview(null);
  }, [active?.id]);

  const saveCard = async (msgIdx: number, name: string, code: string) => {
    if (!active) return;
    try {
      await saveTaskFile(active.id, name, code);
      setSavedKeys((prev) => new Set(prev).add(`${msgIdx}:${name}`));
      refreshWs(active.id);
    } catch (e) { console.error("workspace save failed", e); }
  };

  /** `!cmd` — run a shell command in this task's workspace on this computer. */
  const runCommand = async (cmd: string) => {
    if (!active || !cmd.trim()) return;
    const id = active.id;
    patchActive((t) => ({ ...t, messages: [...t.messages, { role: "user", text: `▶ ${cmd}` }, { role: "assistant", text: "… running in the workspace on this computer", streaming: true }] }));
    try {
      const out = await runWorkspaceCommand(id, cmd);
      const body = `$ ${cmd}\n${out.stdout}${out.stderr ? `\n[stderr]\n${out.stderr}` : ""}exit: ${out.timed_out ? "timed out ⏱" : (out.exit_code ?? "?")}`;
      patchLastMsg((m) => ({ ...m, text: body, streaming: false }));
      refreshWs(id); // the command may have written files
    } catch (e: any) {
      patchLastMsg((m) => ({ ...m, text: `⚠️ ${String(e?.message ?? e)}`, streaming: false }));
    }
  };

  const send = async () => {
    if (!active || !selected) return;
    const raw = draft.trim();
    stopRef.current?.(); // finish any in-flight stream before starting a new turn
    setDraft("");
    if (raw.startsWith("!")) { runCommand(raw.slice(1)); return; } // Claude-Code style: ! runs in the workspace
    const text = raw;
    startRef.current = performance.now();
    contentSeenRef.current = false;
    turnAccRef.current = "";
    const msgIdx = active.messages.length + 1; // index the streaming placeholder will occupy

    // Tell the model about its workspace so file cards and !commands form a loop.
    let filesNow: WorkspaceFile[] = [];
    try { filesNow = await listWorkspaceFiles(active.id); } catch { /* offline UI still works */ }
    const wsLine =
      "LocalHostedAI Code mode. Each task has a workspace folder on the user's computer: file cards you emit can be saved there, and shell commands typed with a ! prefix run inside it. Current files in this task's workspace: " +
      (filesNow.length ? filesNow.map((f) => f.path).join(", ") : "(none yet)") +
      ". When producing code use ```lang filename fences so each file appears as a saveable card.";
    const sysMsg = {
      role: "system",
      content: active.planMode
        ? wsLine +
          " PLAN MODE is ON: do NOT write full implementations yet. Analyze the request, then produce a concise numbered plan listing which files will be created or changed and what each step does. Reference existing workspace files by name instead of re-emitting them. End by asking the user to confirm or adjust the plan before any code is written."
        : wsLine +
          (active.autoSave
            ? " File cards are auto-saved into the workspace as you produce them — do not ask permission to save each file; just emit clean, complete files."
            : " Reference saved files by name; their contents can be pasted back when needed."),
    };

    const historyMsgs = [sysMsg, ...active.messages.map((m) => ({ role: m.role, content: m.text })), { role: "user" as const, content: text }];
    patchActive((t) => ({
      ...t,
      title: t.messages.length === 0 ? text.slice(0, 40) + (text.length > 40 ? "…" : "") : t.title,
      messages: [...t.messages, { role: "user", text }, { role: "assistant", text: "", streaming: true }],
    }));

    const markContent = () => { if (!contentSeenRef.current) contentSeenRef.current = true; };
    const onToken = (tok: string) => { markContent(); turnAccRef.current += tok; patchLastMsg((m) => ({ ...m, text: m.text + tok })); };
    const think = autoThinks(selected.model.id);

    streamChat(selected.host, selected.model.id, historyMsgs, {
      think,
      onToken,
      onError: (msg) => patchLastMsg((m) => ({ ...m, text: m.text || msg } as any)),
      onDone: (stats) => {
        patchLastMsg((m) => ({ ...m, streaming: false, stats } as any));
        // Permission mode “auto-accept”: harvest file cards from the finished turn.
        if (!active.autoSave) return;
        const files = extractFiles(turnAccRef.current);
        if (files.length === 0) return;
        const id = active.id;
        (async () => {
          let savedCount = 0;
          for (const f of files) {
            try { await saveTaskFile(id, f.name, f.code); savedCount++; setSavedKeys((prev) => new Set(prev).add(`${msgIdx}:${f.name}`)); } catch { /* keep going */ }
          }
          if (savedCount > 0) {
            patchLastMsg((m) => ({ ...m, text: m.text + `\n\n💾 auto-saved ${savedCount} file${savedCount === 1 ? "" : "s"} to this task's workspace.` }));
            refreshWs(id);
          }
        })();
      },
    }).then((stopFn) => { stopRef.current = stopFn; });
  };

  const activeCtxUsed = (active?.messages ?? []).reduce(
    (s: number, m: { text: string; stats?: { promptTokens?: number; completionTokens?: number } }) =>
      s + (m.stats ? (m.stats.promptTokens ?? 0) + (m.stats.completionTokens ?? 0) : Math.round(m.text.length / 4)),
    0,
  );

  return (
    <div className="main">
      {/* Centered header, like Claude's chat title bar */}
      <div className="chatheader" style={{ justifyContent: "center", gap: 10 }}>
        {active ? (
          <>
            <b style={{ fontSize: 14.5 }}>{active.title || "New task"}</b>
            <span className="pillgreen">via {selected.host.name.replace("This Mac ", "")} · {selected.model.name}</span>
            <button
              className="pillgreen"
              title={`Workspace on this computer — ${wsFiles.length} file${wsFiles.length === 1 ? "" : "s"}. Click to view.`}
              style={{ cursor: "pointer", border: "1px solid var(--border)" }}
              onClick={() => setShowWs(true)}
            >🗂 {wsFiles.length}</button>
            <button
              className={active.planMode ? "pillgreen" : ""}
              title="Plan mode — the model proposes a step-by-step plan before writing any code (like Claude's plan mode)"
              style={{ cursor: "pointer", border: "1px solid var(--border)", background: active.planMode ? undefined : "transparent", color: active.planMode ? undefined : "var(--text-faint)" }}
              onClick={() => patchActive((t) => ({ ...t, planMode: !t.planMode }))}
            >📋 Plan</button>
            <button
              className={active.autoSave ? "pillgreen" : ""}
              title={active.autoSave
                ? "Permission mode: auto-accept — file cards are saved into the workspace automatically. Click to switch back to ask (manual 💾)."
                : "Permission mode: ask — you approve each file with 💾 save. Click for auto-accept."}
              style={{ cursor: "pointer", border: "1px solid var(--border)", background: active.autoSave ? undefined : "transparent", color: active.autoSave ? undefined : "var(--text-faint)" }}
              onClick={() => patchActive((t) => ({ ...t, autoSave: !t.autoSave }))}
            >{active.autoSave ? "⚡ Auto-save" : "🔒 Ask first"}</button>
          </>
        ) : (
          <b style={{ fontSize: 14.5 }}>Code mode</b>
        )}
      </div>

      {/* Content stays centered (matches Chat mode); message cards carry their own widths */}
      <div className="chatarea" ref={areaRef} style={{ paddingTop: 26, gap: 18 }}>
        {!active ? (
          <div className="hero">
            <h1>Coding tasks</h1>
            <p>Each task is a real session with the model on your network.<br />Ask for code — files come back as cards you can copy.</p>
            <button className="btn primary" style={{ marginTop: 24, padding: "10px 22px" }} onClick={onNewTask}>＋ New task</button>
          </div>
        ) : active.messages.length === 0 ? (
          <div className="hero">
            <h1>New task</h1>
            <p>Describe what to build. Try: "write a Python CLI that renames files by date".</p>
          </div>
        ) : (
          active.messages.map((m, i) =>
            m.role === "user" ? (
              <div className="usercardbox" key={i}><b>You — task message</b>{m.text}</div>
            ) : (
              <div className={`msg ai`} key={i} style={{ width: "min(720px, 96%)" }}>
                <span className="avatar ai">✳</span>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="mname">{selected.model.name}<span className="src">via {selected.host.name}</span></div>
                  <div className="mbody" style={{ fontFamily: "var(--sans)", fontSize: 14 }}>
                    {renderCodeBody(m.text, m.streaming, String(i), (name, code) => saveCard(i, name, code), savedKeys)}
                  </div>
                  {(m as any).stats && (
                    <div className="msgstats">
                      <span>↑ {fmtTok((m as any).stats.promptTokens)} in</span>
                      <span>↓ {fmtTok((m as any).stats.completionTokens)} out</span>
                      {(m as any).stats.tokPerSec !== undefined && <span>{(m as any).stats.tokPerSec.toFixed(1)} tok/s</span>}
                      <span>{((m as any).stats.ms / 1000).toFixed(1)}s</span>
                    </div>
                  )}
                </div>
              </div>
            ),
          )
        )}
      </div>

      {/* Claude-style composer with context ring + model picker at bottom-right */}
      <div className="composerwrap">
        <div className="composerbox">
          <div className="composer">
            <textarea
              value={draft} placeholder="$ describe the code you want… (!cmd runs in workspace · Enter sends)"
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } }}
            />
          </div>
          <div className="composerbar">
            <span style={{ fontSize: 11.5, color: "var(--text-faint)" }}>🧠 auto{autoThinks(selected.model.id) ? " (this model reasons)" : ""}</span>
            <span style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 10 }}>
              <CtxRing used={activeCtxUsed} />
              {onSelect && (
                <ModelPicker hosts={hosts} selected={selected} open={pickerOpen} setOpen={setPickerOpen} onSelect={onSelect} up compact />
              )}
              <button className="sendbtn" title="Send" onClick={send}>↑</button>
            </span>
          </div>
        </div>
        <div className="composernote">
          Tasks run on {selected.host.name} · saved files and <b>!commands</b> (e.g. <span style={{ fontFamily: "var(--mono)" }}>!ls</span>, <span style={{ fontFamily: "var(--mono)" }}>!python3 app.py</span>) run in this task's workspace on your computer.
        </div>
      </div>

      {/* Workspace viewer — files saved into this task's folder on this computer */}
      {showWs && active && (
        <div
          style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,.45)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 60 }}
          onClick={() => { setShowWs(false); setPreview(null); }}
        >
          <div
            style={{ width: "min(680px, 92vw)", maxHeight: "76vh", display: "flex", flexDirection: "column", background: "var(--panel)", border: "1px solid var(--border)", borderRadius: 14, overflow: "hidden" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "12px 16px", borderBottom: "1px solid var(--border)" }}>
              <b style={{ fontSize: 13.5 }}>🗂 Workspace — {active.title || "task"}</b>
              <button
                title="Copy folder path"
                onClick={async () => { try { const p = await workspaceDir(active.id); await navigator.clipboard.writeText(p); } catch { /* ignore */ } }}
                style={{ marginLeft: "auto", background: "none", border: "1px solid var(--border)", borderRadius: 6, cursor: "pointer", color: "var(--text-faint)", fontSize: 11, padding: "3px 8px" }}
              >⧉ copy path</button>
              <button onClick={() => { setShowWs(false); setPreview(null); }} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--text-faint)", fontSize: 15 }}>✕</button>
            </div>
            <div style={{ overflowY: "auto", padding: 8 }}>
              {wsFiles.length === 0 && (
                <div style={{ color: "var(--text-faint)", fontSize: 12.5, padding: 12 }}>
                  No files yet — hit 💾 save on a file card and it lands here.
                </div>
              )}
              {wsFiles.map((f) => (
                <div key={f.path}>
                  <button
                    className="conv" style={{ width: "100%", textAlign: "left", background: "none", border: "none", cursor: "pointer", color: "inherit", font: "inherit" }}
                    onClick={() => readTaskFile(active.id, f.path).then((content) => setPreview({ path: f.path, content })).catch((e) => setPreview({ path: f.path, content: `⚠️ ${String(e)}` }))}
                  >
                    <span>📄</span>
                    <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", fontFamily: "var(--mono)", fontSize: 12 }}>{f.path}</span>
                    <span style={{ color: "var(--text-faint)", fontSize: 11 }}>{f.bytes} B</span>
                  </button>
                  {preview?.path === f.path && (
                    <pre className="cb" style={{ margin: "4px 8px 10px", maxHeight: 260, overflowY: "auto" }}>{preview.content}</pre>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}