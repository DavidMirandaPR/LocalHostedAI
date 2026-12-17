import { useEffect, useRef, useState } from "react";
import type { HostInfo, ModelInfo } from "../lib/api";
import { autoThinks, speakText, streamChat, type ChatMessage } from "../lib/api";
import ModelPicker from "./ModelPicker";
import CtxRing from "./CtxRing";
import MicButton from "./MicButton";

interface Props {
  messages: ChatMessage[];
  setMessages: (updater: (prev: ChatMessage[]) => ChatMessage[]) => void;
  hosts: HostInfo[];
  selected: { host: HostInfo; model: ModelInfo };
  onSelect: (host: HostInfo, model: ModelInfo) => void;
  onConnect?: (address: string) => Promise<void> | void;
  userName?: string;
}

export const fmtTok = (n?: number) => (n === undefined ? "—" : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

/** Renders text with ```fenced code``` blocks as styled <pre> elements. */
export function renderBody(text: string, streaming: boolean | undefined) {
  const parts = text.split(/```(\w*)\n?([\s\S]*?)(?:```|$)/g);
  // parts: [text, lang, code, text, lang, code, ...] (last may be dangling while streaming)
  const out: JSX.Element[] = [];
  for (let i = 0; i < parts.length; i++) {
    if (i % 3 === 0) {
      if (parts[i]) out.push(<span key={i}>{parts[i]}</span>);
    } else if (i % 3 === 1) {
      const lang = parts[i];
      const code = parts[i + 1] ?? "";
      i++; // consume code part
      out.push(
        <pre className="cb" key={`code-${i}`}>
          {lang && <div style={{ fontSize: 10.5, color: "var(--text-faint)", marginBottom: 6 }}>{lang}</div>}
          {code}
        </pre>,
      );
    }
  }
  return (
    <>
      {out}
      {streaming && <span className="caret" />}
    </>
  );
}

const SUGGESTIONS = [
  "Summarize the roadmap doc in my repo",
  "Explain how mDNS discovery works",
  "Draft a weekly grocery list",
];

export default function ChatView({ messages, setMessages, hosts, selected, onSelect, onConnect, userName }: Props) {
  const who = (userName || "there").trim();
  const [draft, setDraft] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const [thinkMode, setThinkMode] = useState<"auto" | "on" | "off">("auto");
  const stopRef = useRef<(() => void) | null>(null);
  const areaRef = useRef<HTMLDivElement>(null);
  const startRef = useRef(0);
  const contentSeenRef = useRef(false);
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const [playingIdx, setPlayingIdx] = useState<number | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [voiceErr, setVoiceErr] = useState<string | null>(null);

  const patchLast = (patch: (m: ChatMessage) => ChatMessage) =>
    setMessages((prev) => { const c = [...prev]; c[c.length - 1] = patch(c[c.length - 1]); return c; });

  // Streaming perf: batch tokens into ~80ms chunks instead of re-rendering per token.
  const bufRef = useRef<{ text?: string; thinking?: string }>({});
  const flushTimer = useRef<number | null>(null);
  const flushBuf = () => {
    if (flushTimer.current != null) { window.clearTimeout(flushTimer.current); flushTimer.current = null; }
    const b = bufRef.current;
    if (!b.text && !b.thinking) return;
    bufRef.current = {};
    patchLast((m) => ({
      ...m,
      text: b.text ? m.text + b.text : m.text,
      thinking: b.thinking ? (m.thinking ?? "") + b.thinking : m.thinking,
    }));
  };
  const scheduleFlush = () => {
    if (flushTimer.current == null) flushTimer.current = window.setTimeout(flushBuf, 80);
  };

  // First real-content token ends the reasoning phase — collapse the thinking block, record its duration.
  const markContent = () => {
    if (contentSeenRef.current) return;
    contentSeenRef.current = true;
    patchLast((m) => ({ ...m, thinkOpen: false, thinkMs: Math.round(performance.now() - startRef.current) }));
  };

  const toggleThink = (i: number) =>
    setMessages((prev) => { const c = [...prev]; c[i] = { ...c[i], thinkOpen: !(c[i].thinkOpen ?? true) }; return c; });

  // Auto-scroll only when the thread grew or the user is already near the bottom,
  // so scrolling back through history during a long response isn't yanked down.
  const prevCountRef = useRef(0);
  useEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    const grew = messages.length > prevCountRef.current;
    prevCountRef.current = messages.length;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
    if (grew || nearBottom) el.scrollTop = el.scrollHeight;
  }, [messages]);

  /** Runs one turn against the engine given a full history. Shared by send() and regenerate(). */
  const startTurn = (history: { role: "user" | "assistant"; content: string }[]) => {
    setStreaming(true);
    startRef.current = performance.now();
    contentSeenRef.current = false;

    const think = thinkMode === "on" || (thinkMode === "auto" && autoThinks(selected.model.id));
    const onToken = (tok: string) => { markContent(); bufRef.current.text = (bufRef.current.text ?? "") + tok; scheduleFlush(); };
    const onThinking = (t: string) => { bufRef.current.thinking = (bufRef.current.thinking ?? "") + t; scheduleFlush(); };

    if (!selected.host.apiBase) {
      patchLast((m) => ({ ...m, streaming: false, text: m.text || "⚠️ This host doesn't expose an API endpoint." }));
      setStreaming(false);
      return;
    }

    // Real engine (Ollama / LM Studio / llama.cpp) — stream SSE with usage stats.
    streamChat(selected.host, selected.model.id, history, {
      think,
      onToken,
      onThinking,
      onError: (msg) => { flushBuf(); patchLast((m) => ({ ...m, text: m.text || msg })); },
      onDone: (stats) => { flushBuf(); patchLast((m) => ({ ...m, streaming: false, stats })); setStreaming(false); },
    }).then((stopFn) => { stopRef.current = stopFn; });
  };

  const send = () => {
    const text = draft.trim();
    if (!text || streaming) return;
    setDraft("");
    const history = [...messages.map((m) => ({ role: m.role, content: m.text })), { role: "user" as const, content: text }];
    setMessages((prev) => [...prev, { role: "user", text }, { role: "assistant", text: "", streaming: true }]);
    startTurn(history);
  };

  /** Claude-style retry: replace the last response with a fresh generation from the same prompt. */
  const regenerate = () => {
    if (streaming) return;
    let ui = -1;
    for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === "user") { ui = i; break; }
    if (ui < 0) return;
    setMessages((prev) => [...prev.slice(0, ui + 1), { role: "assistant", text: "", streaming: true }]);
    startTurn(messages.slice(0, ui + 1).map((m) => ({ role: m.role, content: m.text })));
  };

  /** Voice mode: read a message aloud with the host's TTS model (Phonon). */
  const speak = async (i: number, text: string) => {
    if (playingIdx === i) {
      audioRef.current?.pause();
      setPlayingIdx(null);
      return;
    }
    audioRef.current?.pause();
    try {
      // Strip code fences/markdown noise so the voice stays natural.
      const spoken = text.replace(/```[\s\S]*?```/g, " (code block) ").replace(/[*_#`]/g, "");
      const url = await speakText(selected.host, spoken.slice(0, 4000));
      const audio = new Audio(url);
      audioRef.current = audio;
      audio.onended = () => setPlayingIdx(null);
      await audio.play();
      setPlayingIdx(i);
    } catch (e: any) {
      setVoiceErr(String(e?.message ?? e));
      window.setTimeout(() => setVoiceErr(null), 5000);
    }
  };

  const copyMsg = (i: number) => {
    navigator.clipboard.writeText(messages[i].text).then(() => {
      setCopiedIdx(i);
      window.setTimeout(() => setCopiedIdx((cur) => (cur === i ? null : cur)), 1200);
    });
  };

  const setFeedback = (i: number, f: "up" | "down") =>
    setMessages((prev) => { const c = [...prev]; c[i] = { ...c[i], feedback: c[i].feedback === f ? undefined : f }; return c; });

  const stop = () => {
    stopRef.current?.();
    flushBuf();
    setMessages((prev) => {
      const copy = [...prev];
      copy[copy.length - 1] = { ...copy[copy.length - 1], streaming: false };
      return copy;
    });
    setStreaming(false);
  };

  const ctxUsed = messages.reduce(
    (s, m) => s + (m.stats ? (m.stats.promptTokens ?? 0) + (m.stats.completionTokens ?? 0) : Math.round(m.text.length / 4)),
    0,
  );

  return (
    <div className="main">
      <div className="chatarea" ref={areaRef}>
        {messages.length === 0 ? (
          <div className="hero">
            <h1>Hello, {who}.</h1>
            <p>
              You're connected to models hosted on your local network.
              <br />No accounts. No API keys. Everything stays in your home.
            </p>
            <div className="suggestions">
              {SUGGESTIONS.map((s) => (
                <button key={s} className="sugg" onClick={() => setDraft(s)}>
                  <span>{s}</span><span>→</span>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="thread">
            {messages.map((m, i) => (
              <div key={i} className={`msg ${m.role}`}>
                <span className={`avatar ${m.role === "assistant" ? "ai" : ""}`} style={{ background: m.role === "user" ? "#5B7FA6" : undefined }}>
                  {m.role === "user" ? (who[0] || "Y").toUpperCase() : "✳"}
                </span>
                <div style={{ minWidth: 0 }}>
                  <div className="mname">
                    {m.role === "user" ? who : selected.model.name}
                    {m.role === "assistant" && (
                      <span className="src">via {selected.host.name}{m.stats?.tokPerSec !== undefined ? ` · ${m.stats.tokPerSec.toFixed(1)} tok/s` : ""}</span>
                    )}
                  </div>

                  {/* Claude-style collapsible thinking block */}
                  {m.role === "assistant" && (m.thinking?.length ?? 0) > 0 && (() => {
                    const open = m.thinkOpen !== false;
                    const stillThinking = !!m.streaming && !m.text;
                    return (
                      <div className="thinkblock">
                        <button className="thinkhead" onClick={() => toggleThink(i)}>
                          <span className={stillThinking ? "thinkshimmer" : ""} style={{ display: "flex", alignItems: "center", gap: 7 }}>
                            {stillThinking ? (
                              <>✳ Thinking<span className="caret" /></>
                            ) : (
                              <>✳ Thought for {((m.thinkMs ?? 0) / 1000).toFixed(1)}s</> 
                            )}
                          </span>
                          <span className="chev" style={{ marginLeft: "auto" }}>{open ? "▲" : "▼"}</span>
                        </button>
                        {open && (
                          <div className="thinkbody">
                            {m.thinking}
                            {stillThinking && <span className="caret" />}
                          </div>
                        )}
                      </div>
                    );
                  })()}

                  <div className="mbody">{renderBody(m.text, m.streaming)}</div>

                  {/* Token consumption for this turn */}
                  {m.stats && (
                    <div className="msgstats">
                      <span title="Prompt tokens sent to the host model">↑ {fmtTok(m.stats.promptTokens)} in</span>
                      <span title="Completion tokens generated by the model">↓ {fmtTok(m.stats.completionTokens)} out</span>
                      {m.stats.tokPerSec !== undefined && <span>{m.stats.tokPerSec.toFixed(1)} tok/s</span>}
                      <span>{(m.stats.ms / 1000).toFixed(1)}s</span>
                      {m.stats.estimated && <span title="The engine didn't report usage — estimated from text length">est.</span>}
                    </div>
                  )}

                  {/* Claude-style per-message actions */}
                  {!m.streaming && m.text.length > 0 && (
                    <div className="msgacts">
                      <button
                        title={playingIdx === i ? "Stop playback" : `Read aloud with ${selected.host.name}'s speech model`}
                        onClick={() => speak(i, m.text)}
                      >{playingIdx === i ? "⏹ Stop" : "🔊 Read"}</button>
                      <button title="Copy" onClick={() => copyMsg(i)}>{copiedIdx === i ? "✓ Copied" : "⧉ Copy"}</button>
                      {m.role === "assistant" && i === messages.length - 1 && (
                        <button title="Generate a new response from the same prompt" onClick={regenerate}>↻ Retry</button>
                      )}
                      {m.role === "assistant" && (
                        <>
                          <button className={m.feedback === "up" ? "on" : ""} title="Good response" onClick={() => setFeedback(i, "up")}>👍</button>
                          <button className={m.feedback === "down" ? "on" : ""} title="Bad response" onClick={() => setFeedback(i, "down")}>👎</button>
                        </>
                      )}
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Claude-style composer: textarea, then bottom bar with reasoning toggle,
          context ring, model picker (bottom-right) and send. */}
      <div className="composerwrap">
        <div className="composerbox">
          <div className="composer">
            <textarea
              value={draft}
              placeholder={`Message ${selected.model.name}…`}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } }}
            />
          </div>
          <div className="composerbar">
            <button
              className={`reasonpill ${thinkMode !== "off" ? "on" : ""}`}
              title={
                thinkMode === "auto"
                  ? `Reasoning: auto (${autoThinks(selected.model.id) ? "this model usually thinks — on" : "this model doesn't reason — off"}). Click to force on.`
                  : thinkMode === "on"
                    ? "Reasoning forced ON. Click to turn off."
                    : "Reasoning OFF. Click for auto-detect."
              }
              onClick={() => setThinkMode(thinkMode === "auto" ? "on" : thinkMode === "on" ? "off" : "auto")}
            >
              🧠 {thinkMode === "auto" ? "Auto" : thinkMode === "on" ? "Reasoning on" : "Reasoning off"}
            </button>
            <MicButton host={selected.host} onTranscript={(t) => setDraft((d) => (d ? `${d} ${t}` : t))} />
            <span style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 10 }}>
              <CtxRing used={ctxUsed} />
              <ModelPicker hosts={hosts} selected={selected} open={pickerOpen} setOpen={setPickerOpen} onSelect={onSelect} onConnect={onConnect} up compact />
              <button className={`sendbtn ${streaming ? "stop" : ""}`} title={streaming ? "Stop generating" : "Send"} onClick={streaming ? stop : send}>
                {streaming ? "■" : "↑"}
              </button>
            </span>
          </div>
        </div>
        <div className="composernote" style={voiceErr ? { color: "var(--red)" } : undefined}>
          {voiceErr ?? `Generated by ${selected.model.name} on ${selected.host.name} (${selected.host.address ?? "local"}) — everything stays on your LAN.`}
        </div>
      </div>
    </div>
  );
}