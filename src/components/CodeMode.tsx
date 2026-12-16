import { useEffect, useRef, useState } from "react";
import { autoThinks, streamChat, type HostInfo, type ModelInfo } from "../lib/api";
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

/** Renders assistant output, promoting ```lang filename``` fences into file cards. */
function renderCodeBody(text: string, streaming?: boolean) {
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
        out.push(
          <div className="diffcard" key={`f-${i}`} style={{ width: "100%", marginTop: 10 }}>
            <div className="diffhead">✎ wrote file&nbsp;<span style={{ fontFamily: "var(--mono)", fontSize: 11 }}>{fileTok}</span>
              <span className="filesbadge">{code.split("\n").length} lines ⧉</span></div>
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

  const send = () => {
    if (!active || !selected) return;
    const text = draft.trim();
    stopRef.current?.(); // finish any in-flight stream before starting a new turn
    setDraft("");
    startRef.current = performance.now();
    contentSeenRef.current = false;

    const historyMsgs = [...active.messages.map((m) => ({ role: m.role, content: m.text })), { role: "user" as const, content: text }];
    patchActive((t) => ({
      ...t,
      title: t.messages.length === 0 ? text.slice(0, 40) + (text.length > 40 ? "…" : "") : t.title,
      messages: [...t.messages, { role: "user", text }, { role: "assistant", text: "", streaming: true }],
    }));

    const markContent = () => { if (!contentSeenRef.current) contentSeenRef.current = true; };
    const onToken = (tok: string) => { markContent(); patchLastMsg((m) => ({ ...m, text: m.text + tok })); };
    const think = autoThinks(selected.model.id);

    streamChat(selected.host, selected.model.id, historyMsgs, {
      think,
      onToken,
      onError: (msg) => patchLastMsg((m) => ({ ...m, text: m.text || msg } as any)),
      onDone: (stats) => { patchLastMsg((m) => ({ ...m, streaming: false, stats } as any)); },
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
                  <div className="mbody" style={{ fontFamily: "var(--sans)", fontSize: 14 }}>{renderCodeBody(m.text, m.streaming)}</div>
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
              value={draft} placeholder="$ describe the code you want… (Enter to send)"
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
        <div className="composernote">Tasks run on {selected.host.name} — the session stays there until idle.</div>
      </div>
    </div>
  );
}