import { useEffect, useRef, useState } from "react";
import { transcribeAudio, type HostInfo } from "../lib/api";

interface Props {
  host: HostInfo;
  onTranscript: (text: string) => void;
}

/** Encode captured Float32 samples as a 16 kHz mono PCM WAV blob (what Whisper expects). */
function encodeWav(samples: Float32Array, srcRate: number): Blob {
  const targetRate = 16000;
  // Decimate with simple averaging to the target rate.
  const ratio = srcRate / targetRate;
  const outLen = Math.floor(samples.length / ratio);
  const pcm = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(start + Math.ceil(ratio), samples.length);
    let sum = 0;
    for (let j = start; j < end; j++) sum += samples[j];
    pcm[i] = sum / (end - start);
  }

  const buffer = new ArrayBuffer(44 + pcm.length * 2);
  const view = new DataView(buffer);
  const writeStr = (off: number, s: string) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, "RIFF"); view.setUint32(4, 36 + pcm.length * 2, true); writeStr(8, "WAVE");
  writeStr(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, targetRate, true); view.setUint32(28, targetRate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  writeStr(36, "data"); view.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i++) {
    const s = Math.max(-1, Math.min(1, pcm[i]));
    view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buffer], { type: "audio/wav" });
}

export default function MicButton({ host, onTranscript }: Props) {
  const [state, setState] = useState<"idle" | "recording" | "transcribing">("idle");
  const [err, setErr] = useState<string | null>(null);
  const chunksRef = useRef<Float32Array[]>([]);
  const ctxRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const nodeRef = useRef<ScriptProcessorNode | null>(null);

  useEffect(() => () => { // cleanup on unmount
    nodeRef.current?.disconnect();
    streamRef.current?.getTracks().forEach((t) => t.stop());
    ctxRef.current?.close().catch(() => {});
  }, []);

  const stopRecording = async () => {
    setState("transcribing");
    setErr(null);
    try {
      nodeRef.current?.disconnect();
      streamRef.current?.getTracks().forEach((t) => t.stop());
      const ctx = ctxRef.current;
      const rate = ctx?.sampleRate ?? 48000;
      await ctx?.close().catch(() => {});
      const total = chunksRef.current.reduce((s, c) => s + c.length, 0);
      const all = new Float32Array(total);
      let off = 0;
      for (const c of chunksRef.current) { all.set(c, off); off += c.length; }
      chunksRef.current = [];
      if (total < rate * 0.3) throw new Error("Too short — hold the mic a little longer.");
      const wav = encodeWav(all, rate);
      const text = await transcribeAudio(host, wav);
      if (text) onTranscript(text);
    } catch (e: any) {
      setErr(String(e?.message ?? e));
      window.setTimeout(() => setErr(null), 5000);
    } finally {
      setState("idle");
    }
  };

  const startRecording = async () => {
    setErr(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const ctx = new AudioContext();
      const source = ctx.createMediaStreamSource(stream);
      const node = ctx.createScriptProcessor(4096, 1, 1);
      chunksRef.current = [];
      node.onaudioprocess = (e) => {
        // Copy — the buffer is reused between callbacks.
        chunksRef.current.push(new Float32Array(e.inputBuffer.getChannelData(0)));
      };
      source.connect(node);
      node.connect(ctx.destination);
      streamRef.current = stream; ctxRef.current = ctx; nodeRef.current = node;
      setState("recording");
    } catch (e: any) {
      setErr(e?.name === "NotAllowedError" ? "Microphone permission denied." : String(e?.message ?? e));
      window.setTimeout(() => setErr(null), 5000);
    }
  };

  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 8, position: "relative" }}>
      <button
        className={`micbtn ${state}`}
        title={state === "recording" ? "Stop recording and transcribe" : "Dictate with your microphone (Whisper on the host)"}
        onClick={state === "recording" ? stopRecording : state === "idle" ? startRecording : undefined}
      >
        {state === "idle" && "🎤"}
        {state === "recording" && <span className="micpulse">●</span>}
        {state === "transcribing" && <span className="spin" />}
      </button>
      {(err || state === "recording") && (
        <span className="micstatus">{err ?? "Listening… click to stop"}</span>
      )}
    </span>
  );
}