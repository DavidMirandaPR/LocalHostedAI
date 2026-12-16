/** Claude-style circular context-window gauge shown next to the composer. */
export default function CtxRing({ used, limit = 8192 }: { used: number; limit?: number }) {
  const pct = Math.min(1, limit > 0 ? used / limit : 0);
  const r = 7.5;
  const circ = 2 * Math.PI * r;
  const color = pct > 0.85 ? "var(--red)" : pct > 0.6 ? "var(--amber)" : "var(--green)";
  return (
    <span
      className="ctkring"
      title={`Context window: ${used.toLocaleString()} of ~${limit.toLocaleString()} tokens (${(pct * 100).toFixed(0)}% full)`}
    >
      <svg width="22" height="22" viewBox="0 0 22 22">
        <circle cx="11" cy="11" r={r} fill="none" stroke="var(--border)" strokeWidth="2.5" />
        <circle
          cx="11" cy="11" r={r} fill="none" stroke={color} strokeWidth="2.5" strokeLinecap="round"
          strokeDasharray={`${circ * pct} ${circ}`} transform="rotate(-90 11 11)"
          style={{ transition: "stroke-dasharray .3s ease" }}
        />
      </svg>
      <span className="ctkringlabel">{(pct * 100).toFixed(0)}%</span>
    </span>
  );
}