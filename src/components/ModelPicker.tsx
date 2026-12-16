import { useEffect, useRef, useState } from "react";
import type { HostInfo, ModelInfo } from "../lib/api";

interface Props {
  hosts: HostInfo[];
  selected?: { model: ModelInfo; host: HostInfo };
  open: boolean;
  setOpen: (v: boolean) => void;
  onSelect: (host: HostInfo, model: ModelInfo) => void;
  onConnect?: (address: string) => Promise<void> | void;
  /** Anchor the dropdown upward (composer bar usage). */
  up?: boolean;
  compact?: boolean;
}

export default function ModelPicker({ hosts, selected, open, setOpen, onSelect, onConnect, up, compact }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [addr, setAddr] = useState("");
  const [connectErr, setConnectErr] = useState<string | null>(null);

  const doConnect = () => {
    if (!onConnect || !addr.trim()) return;
    Promise.resolve(onConnect(addr))
      .then(() => { setAddr(""); setConnectErr(null); })
      .catch((err: unknown) => setConnectErr(err instanceof Error ? err.message : String(err)));
  };
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, [setOpen]);

  return (
    <div className={`pickerwrap ${up ? "up" : ""}`} ref={ref} style={up ? { position: "relative" } : undefined}>
      <button className={`modelpicker ${compact ? "compact" : ""}`} onClick={(e) => { e.stopPropagation(); setOpen(!open); }}>
        {selected && <span className="statusdot" />}
        {selected ? selected.model.name : "Select a model…"}
        {selected && <span className="hostbadge">{selected.host.name} · online</span>}
        <span className="chev">{open ? "▲" : "▼"}</span>
      </button>

      {open && (
        <div className="pickerpop">
          <div className="phead">Models on your network — auto-discovered</div>
          {hosts.map((h) => (
            <div className="hostgroup" key={h.id}>
              <div className="hostrow">
                <span className={`statusdot ${h.online ? "" : "off"}`} />
                {h.name}{" "}
                <span className="sub">
                  · {h.platform} ·{" "}
                  {!h.online ? "offline · asleep"
                    : h.access === "pending" ? "⏳ awaiting approval"
                    : h.access === "denied" ? "🚫 access denied"
                    : "hosting"}
                </span>
              </div>
              {h.models.map((m) => (
                <button
                  key={m.id}
                  className={`modelopt ${selected?.model.id === m.id ? "selected" : ""}`}
                  onClick={() => { onSelect(h, m); setOpen(false); }}
                >
                  {selected?.model.id === m.id && <span style={{ color: "var(--accent)", fontWeight: 700 }}>✓</span>}
                  {m.name}
                  <span className="meta">{m.sizeGb} GB · {m.quant}{m.status === "busy" ? " · busy" : ""}</span>
                </button>
              ))}
            </div>
          ))}
          <div className="pfoot">
            Hosts appear automatically via local-network discovery.
            {onConnect && (
              <div style={{ display: "flex", gap: 6, marginTop: 8 }}>
                <input
                  className="inp"
                  style={{ flex: 1, fontSize: 12, padding: "5px 9px" }}
                  placeholder="Connect by IP — e.g. 192.168.1.42"
                  value={addr}
                  onChange={(e) => setAddr(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); doConnect(); } }}
                />
                <button className="btn" style={{ fontSize: 12, padding: "4px 10px" }} onClick={doConnect}>
                  Add
                </button>
              </div>
            )}
            {connectErr && <div style={{ color: "var(--red)", marginTop: 6 }}>{connectErr}</div>}
            {!connectErr && <div style={{ marginTop: 6 }}>No host showing? Make sure both devices are on the same Wi‑Fi and hosting is enabled.</div>}
          </div>
        </div>
      )}
    </div>
  );
}