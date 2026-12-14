"use client";

import { useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import type { Messages } from "@/lib/i18n";
import { formatTimestamp } from "@/lib/srt-core.mjs";
import { buildTimeline, cueAt, validTiming } from "@/lib/cue-timing.mjs";

type Timing = {startMs: number; endMs: number};
export type PlayerHandle = { seek: (ms: number) => void };
type Props = {
  ref: Ref<PlayerHandle>;
  t: Messages["tool"];
  cues: Timing[];
  index: number;
  offset: number;
  busy: boolean;
  changed: boolean;
  canReset: boolean;
  onChange: (timing: Timing) => void;
  onUndo: () => void;
  onReset: () => void;
  onSelect: (index: number) => void;
  onFollow: (index: number) => void;
  subtitles: (index: number) => ReactNode;
};

function TimingFields({ cues, index, offset, t, onChange, player }: Pick<Props, "cues" | "index" | "offset" | "t" | "onChange"> & {
  player: () => HTMLVideoElement | null;
}) {
  const cue = cues[index];
  const [start, setStart] = useState(((cue.startMs + offset) / 1000).toFixed(3));
  const [end, setEnd] = useState(((cue.endMs + offset) / 1000).toFixed(3));
  const startMs = Math.round(Number(start) * 1000) - offset;
  const endMs = Math.round(Number(end) * 1000) - offset;
  const valid = start !== "" && end !== "" && validTiming(cues, index, startMs, endMs, offset);
  const v = t.video;
  function field(label: string, value: string, set: (value: string) => void) {
    return <div className="timing-field">
      <label className="field">
        <span>{label}</span>
        <input type="number" dir="ltr" step="0.001" min="0" value={value} onChange={e => set(e.target.value)} />
      </label>
      <div className="timing-steps" dir="ltr">
        {[-100,100].map(step => <button type="button" key={step}
          aria-label={label + " " + (step > 0 ? "+" : "") + step + " ms"}
          onClick={() => set(((Math.round(Number(value)*1000) + step)/1000).toFixed(3))}>
          {step > 0 ? "+" : "−"}100 ms
        </button>)}
      </div>
      <button type="button" className="ghost-button mark-time" aria-label={label + " · " + v.mark}
        onClick={() => { const media = player(); if (media) set(media.currentTime.toFixed(3)); }}>{v.mark}</button>
    </div>;
  }
  return <>
    <div className="timing-fields">
      {field(v.start, start, setStart)}
      {field(v.end, end, setEnd)}
    </div>
    {!valid && <p className="status-message error" role="alert">{v.invalid}</p>}
    <button type="button" className="primary-button apply-time"
      disabled={!valid || (cue.startMs === startMs && cue.endMs === endMs)}
      onClick={() => onChange({startMs,endMs})}>{v.apply}</button>
  </>;
}

export default function VideoTiming({ref, t, cues, index, offset, busy, changed, canReset, onChange, onUndo, onReset, onSelect, onFollow, subtitles}: Props) {
  const v = t.video;
  const cue = cues[index];
  const start = cue.startMs + offset;
  const end = cue.endMs + offset;
  const input = useRef<HTMLInputElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [failed, setFailed] = useState(false);
  const [duration, setDuration] = useState(0);
  const [current, setCurrent] = useState(0);
  const [loop, setLoop] = useState(false);
  const [playing, setPlaying] = useState(false);
  const timeline = useMemo(() => buildTimeline(cues), [cues]);
  const visible = file && !failed ? cueAt(timeline, current - offset) : -1;
  const outside = duration > 0 && (start >= duration || end <= 0);

  useEffect(() => {
    const media = video.current;
    if (!media || !file) return;
    const url = URL.createObjectURL(file);
    media.src = url;
    return () => {
      media.pause();
      media.removeAttribute("src");
      media.load();
      URL.revokeObjectURL(url);
    };
  }, [file]);

  function seek(ms: number) {
    const media = video.current;
    if (!media || !Number.isFinite(media.duration)) return;
    media.currentTime = Math.max(0, Math.min(media.duration, ms / 1000));
    setCurrent(Math.round(media.currentTime * 1000));
  }
  useImperativeHandle(ref, () => ({seek}), []);

  // Keep playback updates inside this panel. Only a cue change updates the list.
  useEffect(() => {
    const media = video.current;
    if (!playing || !media) return;
    let frame = 0;
    let last = -1;
    function tick() {
      if (!media || media.paused) return;
      const ms = Math.round(media.currentTime * 1000);
      if (loop && !outside && (ms >= end || ms < start)) {
        seek(start);
      } else {
        const active = cueAt(timeline, ms - offset);
        if (active !== last) {
          last = active;
          if (active >= 0 && !loop && active !== index) onFollow(active);
        }
        setCurrent(ms);
      }
      frame = requestAnimationFrame(tick);
    }
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, loop, outside, start, end, timeline, offset, index, onFollow]);

  function replace(next: File | null) {
    setFile(next);
    setPlaying(false);
    setFailed(false);
    setDuration(0);
    setCurrent(0);
    setLoop(false);
  }

  return <details className="sync-panel" onToggle={event => {
    if (!event.currentTarget.open) video.current?.pause();
  }}>
    <summary>
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
        <rect x="2" y="4" width="20" height="16" rx="4"/><path d="M10 9v6l5-3z" fill="currentColor" strokeLinejoin="round"/>
      </svg>
      {v.title}<span dir="ltr">#{index + 1} · {formatTimestamp(start)}</span>
    </summary>
    <div className="sync-header">
      <input ref={input} hidden type="file" accept="video/*,.mkv,.mov,.webm,.mp4" aria-label={v.choose}
        onChange={e => {
          const selected = e.target.files?.[0];
          if (selected) replace(selected);
          e.target.value = "";
        }} />
      <button className="outline-button" type="button" onClick={() => input.current?.click()}>{v.choose}</button>
      {file ? <>
        <bdi title={file.name}>{file.name}</bdi>
        <button type="button" className="ghost-button" onClick={() => replace(null)}>{v.remove}</button>
      </> : <span className="field-hint">{v.local}</span>}
    </div>
    {file && <div className="sync-stage" hidden={failed}>
      <video ref={video} playsInline controls preload="metadata" aria-label={file.name}
        onLoadedMetadata={event => {
          const media = event.currentTarget;
          if (!media.videoWidth || !Number.isFinite(media.duration)) { setFailed(true); return; }
          setDuration(Math.round(media.duration*1000));
          seek(start);
        }}
        onError={() => setFailed(true)}
        onPlay={() => setPlaying(true)}
        onPause={event => { setPlaying(false); setCurrent(Math.round(event.currentTarget.currentTime*1000)); }}
        onEnded={() => {
          if (loop && !outside && video.current) {
            seek(start);
            void video.current.play().catch(() => setPlaying(false));
          }
        }}
        onTimeUpdate={event => setCurrent(Math.round(event.currentTarget.currentTime*1000))}
        onSeeked={event => {
          const ms = Math.round(event.currentTarget.currentTime * 1000);
          setCurrent(ms);
          const active = cueAt(timeline, ms - offset);
          if (!loop && active >= 0 && active !== index && ms < duration) onFollow(active);
        }}
      />
      {visible >= 0 && current < duration && subtitles(visible)}
    </div>}
    {failed && <p className="status-message error" role="alert">{v.failed}</p>}
    {outside && <p className="field-hint">{v.beyond}</p>}
    <div className="sync-nav">
      <button type="button" className="ghost-button" disabled={!index} onClick={() => onSelect(index-1)}>{t.previous}</button>
      <span dir="ltr">{index + 1} / {cues.length}</span>
      <button type="button" className="ghost-button" disabled={index === cues.length-1} onClick={() => onSelect(index+1)}>{t.next}</button>
      {file && !failed && <>
        <output dir="ltr">{formatTimestamp(current)}</output>
        <label className="checkbox-field"><input type="checkbox" checked={loop} disabled={outside}
          onChange={e => { setLoop(e.target.checked); if (e.target.checked) seek(start); }} />{v.loop}</label>
      </>}
    </div>
    <fieldset disabled={busy} className="timing-editor" onFocus={() => video.current?.pause()}>
      <TimingFields key={[index,start,end].join("/")} cues={cues} index={index} offset={offset} t={t}
        player={() => video.current} onChange={timing => { onChange(timing); seek(timing.startMs + offset); }} />
      <button type="button" className="ghost-button" disabled={!changed} onClick={onUndo}>{v.undo}</button>
      <button type="button" className="ghost-button" disabled={!canReset} onClick={onReset}>{v.reset}</button>
    </fieldset>
    <p className="field-hint">{v.session}</p>
  </details>;
}
