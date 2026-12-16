"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  formatTimestamp,
  getSubtitleWarnings,
  isReadableSubtitle,
  parseSrt,
  serializeSrt,
  subtitleDuration,
  tidyCues,
  wrapSubtitle,
} from "@/lib/srt-core.mjs";
import { analysisGroups, estimatePrice, estimateTokens, selectCues } from "@/lib/quality.mjs";
import VideoTiming, { type PlayerHandle } from "./video-timing";
import { applyTimings, timingKey } from "@/lib/cue-timing.mjs";
import { OfflineTools, ManualEdit, ExportOptions, ProjectList, WhisperImport } from "./studio-tools";
import { defaultStyle, formats, readSubtitle, renderSubtitle, saveFile } from "@/lib/formats.mjs";
import { spliceCues, issues, recall, remember, cuePage } from "@/lib/edit.mjs";
import { requestAI } from "@/lib/local-ai.mjs";
import { localRecord } from "@/lib/studio-store.mjs";
import { prepareFiles, runJobs, pack, batchEstimate } from "@/lib/batch.mjs";
import LogoMark from "./logo-mark";
import { DEMO_TRANSLATIONS, SAMPLE_SRT } from "@/lib/demo.mjs";
import { parseGlossary } from "@/lib/glossary.mjs";
import { format, type Locale, type Messages } from "@/lib/i18n";
import {
  LANGUAGES,
  getLanguage,
  guessLanguage,
  isLanguage,
  maxTranslationChars,
} from "@/lib/languages.mjs";
import { DEFAULT_PROVIDER, PROVIDERS, PROVIDER_IDS, isProvider, resolveModel } from "@/lib/providers.mjs";
import { EDITOR_PROFILES, exportFileName, getSubtitleProfile } from "@/lib/subtitle-profiles.mjs";
import {
  fingerprint,
  listSessions,
  loadApiKey,
  loadPrefs,
  loadSession,
  removeSession,
  saveApiKey,
  savePrefs,
  saveSession,
} from "@/lib/session-store.mjs";
import { translateInBatches } from "@/lib/translation-queue.mjs";

type Cue = {
  id: string;
  /** Identifies the source cue and text, so a translation survives re-splitting. */
  key: string;
  sourceId: string;
  startMs: number;
  endMs: number;
  text: string;
  contextText?: string;
  previousText?: string;
};

type Mode = "new-cue" | "line-break";
type Order = "translation-first" | "source-first";
type Content = "bilingual" | "source" | "translation";
type Editor = keyof Messages["editors"];
type Translations = Record<string, string>;

type BatchJob = {name:string; cues:Cue[]; translations:Translations; error:string};

type SavedSession = {
  id: string;
  name: string;
  savedAt: number;
  translated: number;
  hasSource: boolean;
};

type Profile = ReturnType<typeof getSubtitleProfile>;

/**
 * Translations belong to a language pair, not just a target: correcting the
 * source language must not keep work done under the wrong one.
 */
function pairKey(source: string, target: string) {
  return `${source}>${target}`;
}

const PROVIDER_CONFIG = PROVIDERS as Record<string, { label: string; keyUrl: string; keyHint: string; models: string[]; strictModels?: boolean }>;

/** localStorage, or undefined where the browser blocks it (e.g. some private modes). */
function browserStorage() {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

function formatSavedAt(savedAt: number, locale: string) {
  return new Date(savedAt).toLocaleString(locale, {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatDuration(ms: number) {
  const totalSeconds = Math.round(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/** Interface text for an error from the subtitle core, which carries a code. */
function errorText(error: unknown, t: Messages, fallback: string) {
  const code = (error as { code?: string })?.code;
  if (code && Object.hasOwn(t.errors, code)) return t.errors[code as keyof Messages["errors"]];
  return fallback;
}

type CueState = "done" | "pending" | "warn";
type Filter = "all" | "pending" | "warn";

const STATE_CODE: Record<CueState, string> = { done: "d", pending: "p", warn: "w" };

function formatClock(ms: number) {
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const mmss = `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  return hours ? `${hours}:${mmss}` : mmss;
}

// Quality checks wrap and measure the translation. Re-running them for every
// cue on each keystroke made editing long files slow, so reuse the result
// until the cue, its translation, the layout profile or the wording changes.
const warningCache = new WeakMap<Cue, { translation: string; profile: object; wording: object; text: string }>();

function cueWarningText(cue: Cue, translation: string, profile: Profile, wording: Messages["warnings"]) {
  const cached = warningCache.get(cue);
  if (cached && cached.translation === translation && cached.profile === profile && cached.wording === wording) {
    return cached.text;
  }
  const text = getSubtitleWarnings(cue, translation, profile)
    .map(({ code, limit }) => format(wording[code as keyof typeof wording] ?? code, { limit }))
    .join(" · ");
  warningCache.set(cue, { translation, profile, wording, text });
  return text;
}

type SubtitleRowProps = {
  cue: Cue;
  index: number;
  translation: string;
  /** Joined so unchanged rows compare equal and skip re-rendering. */
  warnings: string;
  active: boolean;
  order: Order;
  timeOffsetMs: number;
  targetLineChars: number;
  sourceLanguage: string;
  targetLanguage: string;
  placeholder: string;
  t: Messages["tool"];
  onEdit: (key: string, value: string) => void;
  onSelect: (index: number) => void;
  onNavigate: (index: number, step: 1 | -1) => void;
};

// Scroll only the cue list on desktop: scrollIntoView would also move the page
// and push the bench header out of view. On phones the list flows with the page.
function revealRow(row: HTMLElement, block: "center" | "nearest", frames = 3) {
  if (!row.isConnected) return;
  const inner = row.closest<HTMLElement>(".cue-list");
  const list = inner && inner.scrollHeight > inner.clientHeight
    ? inner : row.closest<HTMLElement>(".bench-body");
  if (!list || list.scrollHeight <= list.clientHeight) {
    // Not followed: the page scrolls smoothly and calling again would cut it short.
    row.scrollIntoView({ block });
    return;
  }
  const pinned = parseFloat(getComputedStyle(list).scrollPaddingTop) || 0;
  const view = list.getBoundingClientRect();
  const box = row.getBoundingClientRect();
  const top = box.top - view.top + list.scrollTop;
  if (block === "center") list.scrollTop = top - pinned - (list.clientHeight - pinned - box.height) / 2;
  else if (box.top < view.top + pinned) list.scrollTop = top - pinned;
  else if (box.bottom > view.bottom) list.scrollTop = top + box.height - list.clientHeight;
  // Rows off screen have estimated heights (content-visibility) until they
  // render, so the target moves once its neighbours appear; follow it briefly.
  if (frames > 0) requestAnimationFrame(() => revealRow(row, block, frames - 1));
}

function dirOf(code: string) {
  return getLanguage(code).rtl ? "rtl" : "ltr";
}

// Long films produce thousands of rows; typing in one must not re-render the rest.
const SubtitleRow = memo(function SubtitleRow({
  cue,
  index,
  translation,
  warnings,
  active,
  order,
  timeOffsetMs,
  targetLineChars,
  sourceLanguage,
  targetLanguage,
  placeholder,
  t,
  onEdit,
  onSelect,
  onNavigate,
}: SubtitleRowProps) {
  const state: CueState = warnings ? "warn" : translation.trim() ? "done" : "pending";
  return (
    <article id={`cue-row-${index}`} data-cue-index={index} className={`cue-row ${state} ${active ? "active" : ""}`}>
      <button className="cue-index" type="button" aria-label={format(t.previewCue, { index: index + 1 })} aria-pressed={active} onClick={() => onSelect(index)}>
        {String(index + 1).padStart(3, "0")}
      </button>
      <div className="cue-time">
        <time>{formatTimestamp(cue.startMs + timeOffsetMs)}</time>
        <time>{formatTimestamp(cue.endMs + timeOffsetMs)}</time>
        <span>{((cue.endMs - cue.startMs) / 1000).toFixed(2)}s</span>
      </div>
      <div className={`cue-copy ${order}`}>
        <textarea
          aria-label={format(t.editCue, { index: index + 1 })}
          lang={targetLanguage}
          dir={dirOf(targetLanguage)}
          value={translation}
          onChange={(event) => onEdit(cue.key, event.target.value)}
          onFocus={() => onSelect(index)}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
              event.preventDefault();
              onNavigate(index, event.key === "ArrowDown" ? 1 : -1);
            }
          }}
          placeholder={placeholder}
          rows={Math.max(1, wrapSubtitle(translation, targetLineChars, targetLanguage).split("\n").length)}
        />
        <p lang={sourceLanguage} dir={dirOf(sourceLanguage)}>{cue.text}</p>
      </div>
      <span className="cue-state" aria-hidden="true" />
      {warnings && <p className="cue-warning">{format(t.check, { warnings })}</p>}
    </article>
  );
});

type SignalTrackProps = {
  cues: Cue[];
  /** One letter per cue (see STATE_CODE), so the track only redraws when a state changes. */
  stateCodes: string;
  activeIndex: number;
  label: string;
  onSelect: (index: number) => void;
};

/** The whole subtitle track at a glance: every cue drawn at its time, coloured by state. */
const SignalTrack = memo(function SignalTrack({ cues, stateCodes, activeIndex, label, onSelect }: SignalTrackProps) {
  const duration = useMemo(() => cues.reduce((max, cue) => Math.max(max, cue.endMs), 0), [cues]);
  const paths = useMemo(() => {
    const d: Record<string, string> = { d: "", p: "", w: "" };
    if (!duration) return d;
    cues.forEach((cue, index) => {
      const x = (cue.startMs / duration) * 1000;
      const width = Math.max(0.9, ((cue.endMs - cue.startMs) / duration) * 1000 - 0.35);
      d[stateCodes[index] || "p"] += `M${x.toFixed(2)} 0h${width.toFixed(2)}v40h${(-width).toFixed(2)}z`;
    });
    return d;
  }, [cues, stateCodes, duration]);
  if (!duration) return null;
  const active = cues[activeIndex];
  const marker = active ? (active.startMs / duration) * 100 : 0;

  // Time runs left to right in every interface language.
  return (
    <div className="signal-track" dir="ltr">
      <div
        className="track-plot"
        role="img"
        aria-label={format(label, { count: cues.length, duration: formatClock(duration) })}
        onClick={(event) => {
          const box = event.currentTarget.getBoundingClientRect();
          const ms = ((event.clientX - box.left) / box.width) * duration;
          let low = 0;
          let high = cues.length - 1;
          while (low < high) {
            const middle = Math.ceil((low + high) / 2);
            if (cues[middle].startMs <= ms) low = middle;
            else high = middle - 1;
          }
          onSelect(low);
        }}
      >
        <svg viewBox="0 0 1000 40" preserveAspectRatio="none" aria-hidden="true">
          <path className="track-pending" d={paths.p} />
          <path className="track-done" d={paths.d} />
          <path className="track-warn" d={paths.w} />
        </svg>
        {active && <i className="track-marker" style={{ left: `${marker}%` }} />}
      </div>
      <div className="track-ticks" aria-hidden="true">
        {[0, 0.25, 0.5, 0.75, 1].map((point) => <span key={point}>{formatClock(duration * point)}</span>)}
      </div>
    </div>
  );
});

type SubtitleToolProps = {
  t: Messages;
  locale: Locale;
  /** Translation language preselected for this interface language. */
  defaultTarget: string;
};

export default function SubtitleTool({ t: messages, locale, defaultTarget }: SubtitleToolProps) {
  const t = messages.tool;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const [sourceName, setSourceName] = useState("");
  const [sourceCues, setSourceCues] = useState<Cue[]>([]);
  const [sourceLanguage, setSourceLanguage] = useState("en");
  const [targetLanguage, setTargetLanguage] = useState(defaultTarget);
  const [detectedLanguage, setDetectedLanguage] = useState("");
  const [maxChars, setMaxChars] = useState(72);
  const [mode, setMode] = useState<Mode>("new-cue");
  const [editor, setEditor] = useState<Editor>("generic");
  const [frame, setFrame] = useState("landscape");
  const [timeOffsetSeconds, setTimeOffsetSeconds] = useState(0);
  const [previewIndex, setPreviewIndex] = useState(0);
  const [order, setOrder] = useState<Order>("translation-first");
  const [provider, setProvider] = useState<string>(locale.startsWith("zh") ? DEFAULT_PROVIDER : "openai");
  const [models, setModels] = useState<Record<string, string>>({});
  const [apiKeys, setApiKeys] = useState<Record<string, string>>({});
  // Keyed by language pair (see pairKey), then by cue text rather than
  // position: changing the layout settings re-splits cues, and every piece
  // whose text is unchanged keeps its work; switching languages keeps the
  // other pair's work.
  const [allTranslations, setAllTranslations] = useState<Record<string, Translations>>({});
  const [status, setStatus] = useState<
    "idle" | "ready" | "translating" | "done" | "error"
  >("idle");
  const [message, setMessage] = useState("");
  const [dragging, setDragging] = useState(false);
  const [rememberKey, setRememberKey] = useState(false);
  const [glossaryText, setGlossaryText] = useState("");
  const s = t.suite;
  const [pro,setPro] = useState(true);
  const [panel,setPanel] = useState("");
  const [wide,setWide] = useState(false);
  const [width,setWidth] = useState(360);
  const [encoding,setEncoding] = useState("auto");
  const [ass,setAss] = useState(defaultStyle);
  const [sponsored,setSponsored] = useState(false);
  useEffect(()=>{
    const controller = new AbortController();
    fetch("/api/sponsor",{signal:controller.signal}).then(r=>r.json()).then(info=>setSponsored(info.enabled===true)).catch(()=>{});
    return ()=>controller.abort();
  },[]);
  const [engine,setEngine] = useState("");
  const [localModel,setLocalModel] = useState("qwen3:8b");
  const [notice,setNotice] = useState("");
  const [find,setFind] = useState("");
  const [replace,setReplace] = useState("");
  const [memoryOn,setMemoryOn] = useState(false);
  const [formatOut,setFormatOut] = useState("srt");
  const [jobs,setJobs] = useState<BatchJob[]>([]);
  const [reviewer,setReviewer] = useState("");
  const [reading,setReading] = useState(false);
  const [future,setFuture] = useState<Record<string,Cue[][]>>({});
  const [structure,setStructure] = useState<Record<string,Cue[][]>>({});
  const q = t.quality;
  const [style, setStyle] = useState("");
  const [custom, setCustom] = useState("");
  const [background, setBackground] = useState("");
  const [analysis, setAnalysis] = useState<{summary: string; terms: string} | null>(null);
  const [range, setRange] = useState("");
  const [rewrite, setRewrite] = useState("");
  const [instruction, setInstruction] = useState("");
  type Change = {key: string; before: string; after: string; number: number};
  const [changes, setChanges] = useState<Change[]>([]);
  const [redo,setRedo] = useState<Change[][]>([]);
  const [undo, setUndo] = useState<Change[][]>([]);
  const [currency, setCurrency] = useState("CNY");
  const [prices, setPrices] = useState<Record<string, [string, string]>>({});
  type Usage = {billedUSD?:number;priced?:number;input: number; output: number; calls: number; reported: number};
  const [usage, setUsage] = useState<Record<string, Usage>>({});
  const [operation, setOperation] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [toast, setToast] = useState("");
  const [keyAttention, setKeyAttention] = useState(false);
  const keyInputRef = useRef<HTMLInputElement>(null);
  // A row picked on the track may be hidden by the filter or not yet rendered;
  // scroll to it after the next render.
  const pendingScroll = useRef<number | null>(null);
  const benchBodyRef = useRef<HTMLDivElement>(null);
  // Fingerprint of the loaded file; null for the demo, which is not saved.
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [lastSession, setLastSession] = useState<SavedSession | null>(null);
  const sourceTextRef = useRef("");
  // State rather than a ref: effects replayed by Strict Mode still see the
  // first render's `false`, so they cannot save defaults over stored values.
  const [storageLoaded, setStorageLoaded] = useState(false);

  const providerConfig = PROVIDER_CONFIG[provider];
  const model = engine==="sponsored" ? "deepseek-v4-flash" : engine ? localModel.trim() : resolveModel(provider, models[provider]);
  const apiKey = apiKeys[provider] ?? "";
  const currentPair = pairKey(sourceLanguage, targetLanguage);
  const translationsByKey = useMemo(() => allTranslations[currentPair] ?? {}, [allTranslations, currentPair]);
  const sameLanguage = sourceLanguage === targetLanguage;

  useEffect(() => {
    if (!storageLoaded) return;
    savePrefs(browserStorage(), { editor, frame, order, provider, models, maxChars, mode, targetLanguage });
  }, [storageLoaded, editor, frame, order, provider, models, maxChars, mode, targetLanguage]);

  useEffect(() => {
    if (!storageLoaded) return;
    saveApiKey(browserStorage(), rememberKey ? apiKey.trim() : "", provider);
  }, [storageLoaded, apiKey, rememberKey, provider]);

  useEffect(() => {
    if (!sessionId) return;
    const timer = setTimeout(() => {
      saveSession(browserStorage(), {
        id: sessionId,
        name: sourceName,
        sourceText: sourceTextRef.current,
        translations: translationsByKey,
        structure,
        target: targetLanguage,
        sourceLanguage,
        // The current pair is already in `translations`; storing it twice
        // could push a large file over the storage quota.
        byTarget: Object.fromEntries(Object.entries(allTranslations).filter(([key]) => key !== currentPair)),
        glossary: glossaryText,
      });
    }, 500);
    return () => clearTimeout(timer);
  }, [sessionId, sourceName, translationsByKey, targetLanguage, sourceLanguage, allTranslations, currentPair, glossaryText, structure]);

  useEffect(() => {
    // Restoring browser-only state has to wait until after hydration.
    /* eslint-disable react-hooks/set-state-in-effect */
    const storage = browserStorage();
    const prefs = loadPrefs(storage);
    if (Object.hasOwn(EDITOR_PROFILES, prefs.editor)) setEditor(prefs.editor);
    if (prefs.frame === "landscape" || prefs.frame === "portrait") setFrame(prefs.frame);
    // Older versions stored "chinese-first" / "english-first".
    if (prefs.order === "translation-first" || prefs.order === "chinese-first") setOrder("translation-first");
    if (prefs.order === "source-first" || prefs.order === "english-first") setOrder("source-first");
    if (isProvider(prefs.provider)) setProvider(prefs.provider);
    const savedModels = prefs.models && typeof prefs.models === "object" ? { ...prefs.models } : {};
    // Before other providers existed, the DeepSeek model was stored on its own.
    if (typeof prefs.model === "string" && !savedModels.deepseek) savedModels.deepseek = prefs.model;
    setModels(Object.fromEntries(Object.entries(savedModels).filter(([, value]) => typeof value === "string")) as Record<string, string>);
    if (isLanguage(prefs.targetLanguage)) setTargetLanguage(prefs.targetLanguage);
    if ([48, 54, 60, 66, 72, 78, 84].includes(prefs.maxChars)) setMaxChars(prefs.maxChars);
    if (prefs.mode === "new-cue" || prefs.mode === "line-break") setMode(prefs.mode);
    const savedKeys = Object.fromEntries(
      PROVIDER_IDS.map((id) => [id, loadApiKey(storage, id)]).filter(([, key]) => key),
    );
    if (Object.keys(savedKeys).length) {
      setApiKeys(savedKeys);
      setRememberKey(true);
    }
    setLastSession(listSessions(storage)[0] ?? null);
    setStorageLoaded(true);
    /* eslint-enable react-hooks/set-state-in-effect */
  }, []);

  const profile = useMemo(
    () => getSubtitleProfile(editor, frame, sourceLanguage, targetLanguage),
    [editor, frame, sourceLanguage, targetLanguage],
  );
  // The length slider is in English characters; other languages scale it to their own width.
  const sourceMaxChars = Math.max(16, Math.round((maxChars * getLanguage(sourceLanguage).lineChars) / 42));
  const prepared = useMemo(
    () => {
      try {
        return {
          cues: tidyCues(sourceCues, {
            maxChars: sourceMaxChars,
            mode,
            lineChars: profile.sourceLineChars,
            language: sourceLanguage,
          }) as Cue[],
          error: "",
        };
      } catch (error) {
        return { cues: [] as Cue[], error: errorText(error, messages, t.splitFailed) };
      }
    },
    [sourceCues, sourceMaxChars, mode, profile, sourceLanguage, messages, t.splitFailed],
  );
  const playerRef = useRef<PlayerHandle>(null);
  const [fileNumber, setFileNumber] = useState(0);
  const offsetMs = Math.round(timeOffsetSeconds * 1000);
  // Keep separate undo histories for layouts that produce different boundaries.
  const scope = useMemo(() => fingerprint(JSON.stringify(prepared.cues.map(timingKey))), [prepared.cues]);
  const manual = structure[scope];
  const baseCues = manual?.[manual.length-1] ?? prepared.cues;
  const layout = useMemo(() => fingerprint(JSON.stringify(baseCues.map(timingKey))), [baseCues]);
  type Edit = { key: string; timing: { startMs: number; endMs: number }; index: number } | null;
  const [timings, setTimings] = useState<Record<string, Edit[]>>({});
  const history = timings[layout];
  const tidy = useMemo(() => {
    const activeEdits = new Map();
    for (const edit of history ?? []) {
      if (edit) activeEdits.set(edit.key, edit.timing);
      else activeEdits.clear();
    }
    return applyTimings(baseCues, activeEdits) as Cue[];
  }, [baseCues, history]);
  const trackCues = useMemo(() => offsetMs ? tidy.map(cue => ({
    ...cue, startMs: Math.max(0, cue.startMs + offsetMs), endMs: Math.max(0, cue.endMs + offsetMs),
  })) : tidy, [tidy, offsetMs]);
  const translations = useMemo(
    () => Object.fromEntries(
      tidy.flatMap((cue) => translationsByKey[cue.key] ? [[cue.id, translationsByKey[cue.key]]] : []),
    ) as Translations,
    [tidy, translationsByKey],
  );
  const activePreviewIndex = Math.min(previewIndex, Math.max(0, tidy.length - 1));
  const previewCue = tidy[activePreviewIndex];
  const cueWarnings = useMemo(
    () => Object.fromEntries(tidy.map((cue) => [
      cue.id,
      cueWarningText(cue, translations[cue.id] || "", profile, messages.warnings),
    ])) as Record<string, string>,
    [tidy, translations, profile, messages.warnings],
  );
  const qualityWarningCount = Object.values(cueWarnings).filter(Boolean).length;
  const stateCodes = useMemo(
    () => tidy.map((cue) => STATE_CODE[
      cueWarnings[cue.id] ? "warn" : translations[cue.id]?.trim() ? "done" : "pending"
    ]).join(""),
    [tidy, translations, cueWarnings],
  );
  const rows = useMemo(
    () => tidy
      .map((cue, index) => ({ cue, index }))
      // The row being edited stays visible even once it no longer matches.
      .filter(({ cue, index }) =>
        filter === "all" ||
        index === activePreviewIndex ||
        (filter === "pending" ? !translations[cue.id]?.trim() : Boolean(cueWarnings[cue.id]))),
    [tidy, filter, activePreviewIndex, translations, cueWarnings],
  );

  // Keep the full timeline for playback and export, mounting only the current page.
  const { start, end, previous, next } = cuePage(rows, activePreviewIndex);
  const navigationRows = useRef(rows);
  const pendingFocus = useRef(false);
  useEffect(() => { navigationRows.current = rows; }, [rows]);

  // The hero's demo link points at #demo: open the demo and show the studio.
  useEffect(() => {
    const openDemo = () => {
      const tab = window.location.hash.match(/^#studio-(projects|edit|batch|styles|local)$/)?.[1];
      if (tab) {
        if (!abortRef.current) {setPro(true);setPanel(tab);setNotice("");}
        window.history.replaceState(null,"","#studio");
        document.getElementById("studio")?.scrollIntoView();
        return;
      }
      if (window.location.hash !== "#demo") return;
      document.querySelector<HTMLButtonElement>("[data-demo]")?.click();
      window.history.replaceState(null, "", "#studio");
      // Jump once the demo has rendered; a smooth scroll is cancelled by the
      // layout change while the cues appear.
      setTimeout(() => document.getElementById("studio")?.scrollIntoView({ behavior: "instant" }), 50);
    };
    openDemo();
    window.addEventListener("hashchange", openDemo);
    return () => window.removeEventListener("hashchange", openDemo);
  }, []);

  useEffect(() => {
    const panel = benchBodyRef.current?.querySelector(".sync-panel[open]");
    const rowInPanel = panel && document.getElementById(`cue-row-${activePreviewIndex}`);
    const list = rowInPanel?.parentElement;
    if (rowInPanel && list && list.scrollHeight > list.clientHeight) revealRow(rowInPanel, "nearest", 1);
  }, [activePreviewIndex]);

  useEffect(() => {
    const index = pendingScroll.current;
    if (index === null) return;
    pendingScroll.current = null;
    const row = document.getElementById(`cue-row-${index}`);
    if (row) revealRow(row, "center");
    if (pendingFocus.current) {
      pendingFocus.current = false;
      row?.querySelector("textarea")?.focus({ preventScroll: true });
    }
  });

  // The pinned track sits over the top of the cue list; tell the list how tall
  // it is so rows scrolled into view are not hidden beneath it.
  const hasCues = Boolean(previewCue);
  useEffect(() => {
    const body = benchBodyRef.current;
    const instrument = body?.querySelector<HTMLElement>(".instrument");
    if (!body || !instrument) return;
    const observer = new ResizeObserver(() => body.style.setProperty("--instrument-height", `${instrument.offsetHeight}px`));
    observer.observe(instrument);
    return () => observer.disconnect();
  }, [hasCues]);

  const translatedCount = useMemo(
    () => tidy.filter((cue) => translations[cue.id]?.trim()).length,
    [tidy, translations],
  );

  const overlongCount = useMemo(
    () =>
      tidy.filter(
        (cue) =>
          translations[cue.id]?.trim() &&
          !isReadableSubtitle(
            translations[cue.id],
            maxTranslationChars(cue.endMs - cue.startMs, targetLanguage, frame),
            targetLanguage,
          ),
      ).length,
    [tidy, translations, targetLanguage, frame],
  );

  const progress = tidy.length
    ? Math.round((translatedCount / tidy.length) * 100)
    : 0;

  // A restored or re-split file can be complete without a translation run.
  const progressStatus =
    status === "ready" && tidy.length > 0 && translatedCount === tidy.length ? "done" : status;
  const progressLabel =
    progressStatus === "done"
      ? t.stateDone
      : status === "translating"
        ? t.stateTranslating
        : status === "error"
          ? t.stateError
          : translatedCount
            ? t.statePaused
            : t.stateReady;

  function settingsChanged() {
    setMessage("");
    setStatus(sourceCues.length ? "ready" : "idle");
  }

  /** Change the source language, keeping the translation language different. */
  function chooseSource(code: string) {
    clearQuality();
    setSourceLanguage(code);
    if (code === targetLanguage) setTargetLanguage(code === defaultTarget ? (code === "en" ? "zh-Hans" : "en") : defaultTarget);
  }

  async function loadText(text: string, name: string, persist = true) {
    try {
      const cues = parseSrt(text) as Cue[];
      const id = persist ? fingerprint(text) : null;
      const saved = id ? loadSession(browserStorage(), id) : null;
      // A saved session knows its languages; otherwise look at the text.
      const guessed = persist ? guessLanguage(cues.map((cue) => cue.text).join("\n")) : "en";
      const source = isLanguage(saved?.sourceLanguage) ? saved.sourceLanguage : isLanguage(guessed) ? guessed : sourceLanguage;
      let target = isLanguage(saved?.target) && saved.target !== source ? saved.target : targetLanguage;
      if (target === source) target = source === defaultTarget ? (source === "en" ? "zh-Hans" : "en") : defaultTarget;
      const restored: Record<string, Translations> = saved
        // Sessions from before language choice were English to Simplified Chinese.
        ? {
            ...(saved.byTarget ?? {}),
            [pairKey(saved.sourceLanguage ?? "en", saved.target ?? "zh-Hans")]: saved.translations,
          }
        : {};
      let demoHasSample = true;
      if (!persist) {
        // The demo arrives already translated, keyed for the current layout.
        const samples = (DEMO_TRANSLATIONS as Record<string, Translations>)[target];
        demoHasSample = Boolean(samples);
        const pieces = tidyCues(cues, { maxChars, mode, lineChars: getSubtitleProfile(editor, frame, "en", target).sourceLineChars, language: "en" }) as Cue[];
        const sampleByKey: Translations = {};
        for (const piece of pieces) {
          const sample = samples?.[piece.text.replace(/\n/g, " ")];
          if (sample) sampleByKey[piece.key] = sample;
        }
        restored[pairKey(source, target)] = sampleByKey;
      }
      const restoredCount = Object.values(restored[pairKey(source, target)] ?? {}).filter((value) => value.trim()).length;
      sourceTextRef.current = text;
      setSessionId(id);
      setSourceName(name);
      setSourceLanguage(source);
      setTargetLanguage(target);
      setDetectedLanguage(persist && !saved && guessed === source ? guessed : "");
      clearQuality();
      setFileNumber(n => n + 1);
      setStructure(saved?.structure ?? {});
      setFuture({});
      setTimings({});
      setTimeOffsetSeconds(0);
      setSourceCues(cues);
      setPreviewIndex(0);
      setAllTranslations(restored);
      // Names belong to a film: restore its list, or keep what was typed for a new file.
      if (saved) setGlossaryText(saved.glossary ?? "");
      setStatus("ready");
      setMessage(
        !persist
          ? demoHasSample ? t.demoLoaded : t.demoNoSample
          : restoredCount ? format(t.restored, { count: restoredCount }) : "",
      );
    } catch (error) {
      setStatus("error");
      setMessage(errorText(error, messages, t.readFailed));
    }
  }

  async function loadFile(file?:File) {
    if (!file) return;
    try {
      const text=await readSubtitle(file,encoding,t.tooLarge);
      await loadText(text,file.name);
      if (file.name.toLowerCase().endsWith(".txt")) setMessage(s.txt);
    } catch (error) {
      setStatus("error");
      setMessage(file.size>4*1024*1024 ? t.tooLarge : errorText(error,messages,t.readFailed));
    }
  }

  function resumeLastSession() {
    if (!lastSession) return;
    const session = loadSession(browserStorage(), lastSession.id);
    if (session?.sourceText) {
      void loadText(session.sourceText, session.name);
    } else {
      setLastSession(null);
    }
  }

  function forgetLastSession() {
    if (!lastSession) return;
    const storage = browserStorage();
    removeSession(storage, lastSession.id);
    setLastSession(listSessions(storage)[0] ?? null);
  }

  function setTargetTranslations(update: (current: Translations) => Translations) {
    setAllTranslations((all) => ({ ...all, [currentPair]: update(all[currentPair] ?? {}) }));
  }

  const styleText = style === "custom" ? custom : style;
  const selection = useMemo(() => selectCues(tidy, range || String(activePreviewIndex + 1)) as Cue[], [range, tidy, activePreviewIndex]);
  const modelKey = JSON.stringify([engine || provider, model]);
  const priceKey = modelKey + currency;
  const rates = prices[priceKey] ?? ["", ""];
  const estimate = useMemo(() => estimateTokens(tidy.filter(c => !translations[c.id]?.trim()), styleText + background + glossaryText),
    [tidy, translations, styleText, background, glossaryText]);

  function recordUsage(kind: string, count?: Usage, keyForModel = modelKey) {
    if (!count) return;
    const key = keyForModel + kind;
    setUsage(previous => {
      const old = previous[key] ?? {input: 0, output: 0, calls: 0, reported: 0};
      return {...previous, [key]: {
        billedUSD:(old.billedUSD??0)+(count.billedUSD??0), priced:(old.priced??0)+(count.priced??0),
        input: old.input + count.input, output: old.output + count.output,
        calls: old.calls + count.calls, reported: old.reported + count.reported,
      }};
    });
  }

  function cost(count: Pick<Usage, "input" | "output"> & Partial<Usage>) {
    const amount = engine || count.priced===count.calls && count.priced ? null : estimatePrice(count, rates);
    if (count.reported === 0) return <bdi>—</bdi>;
    return <bdi>{count.input} / {count.output} tokens
      {count.priced && count.priced===count.calls ? " · USD "+count.billedUSD?.toFixed(6) : null}
      {amount !== null && (count.reported === undefined || count.reported > 0) && " ≈ " + currency + " " + amount.toFixed(5)}
      {count.reported !== count.calls && " (" + count.reported + "/" + count.calls + ")"}</bdi>;
  }

  function clearQuality() {
    setAnalysis(null);
    setBackground("");
    setRange("");
    setChanges([]);
    setUndo([]);
    setRedo([]);
  }

  const applicable = changes.filter(change => (translationsByKey[change.key] || "") === change.before && tidy[change.number - 1]?.key === change.key);
  function applyChanges(batch: Change[], reverse = false, repeat = false) {
    setRedo(stack=>reverse ? [...stack,batch] : repeat ? stack.slice(0,-1) : []);
    setTargetTranslations(current => {
      const next = {...current};
      for (const change of batch) {
        const {key, after, before} = change;
        if ((next[key] || "") === (reverse ? after : before)) next[key] = reverse ? before : after;
      }
      return next;
    });
    setUndo(history => reverse ? history.slice(0, -1) : [...history, batch]);
    if (!reverse) setChanges(current => current.filter(change => !batch.includes(change)));
  }

  async function analyzeFile() {
    if (!engine && !apiKey.trim()) {
      setStatus("ready");
      setMessage(format(t.needKey, { provider: providerConfig.label }));
      keyInputRef.current?.focus();
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    setStatus("translating");
    setAnalysis(null);
    setMessage("");
    const groups = analysisGroups(sourceCues);
    let summary = "";
    const terms: string[] = [];
    try {
      for (const [i, items] of groups.entries()) {
        setOperation(q.analyze + " " + (i + 1) + "/" + groups.length);
        const response = await requestAI(engine,{apiKey, provider, model, sourceLanguage, targetLanguage, locale,
          items, includeUsage: true, analyze: true, background: summary}, controller.signal);
        const data = await response.json();
        recordUsage("analysis", data.usage);
        if (!response.ok) throw new Error(data.error || t.translateFailed);
        summary = data.translations.summary.slice(0, 1500);
        terms.push(data.translations.terms);
      }
      setAnalysis({summary, terms: parseGlossary(terms.join("\n")).map(([a,b]: string[]) => a + " = " + b).join("\n")});
      setStatus("ready");
    } catch (error) {
      setStatus("ready");
      setMessage(controller.signal.aborted ? t.stopped : error instanceof Error ? error.message : t.translateFailed);
    } finally {
      abortRef.current = null;
      setOperation("");
    }
  }

  async function translate(restart = false, task: "translate" | "review" | "redo" = "translate") {
    if (!sourceCues.length) {
      setStatus("error");
      setMessage(t.importFirst);
      return;
    }
    if (!tidy.length) {
      setStatus("error");
      setMessage(prepared.error || t.nothingToTranslate);
      return;
    }
    if (sameLanguage) {
      setStatus("error");
      setMessage(t.sameLanguage);
      return;
    }
    const alternate = task==="review" && !engine && reviewer && reviewer!==provider ? reviewer : "";
    const chosen = alternate || provider;
    const chosenKey = apiKeys[chosen]?.trim() || "";
    const chosenModel = alternate ? resolveModel(chosen,models[chosen]) : model;
    if (!engine && !chosenKey) {
      if (alternate) {
        setStatus("ready");
        setMessage(format(t.needKey,{provider:PROVIDER_CONFIG[chosen].label}));
        return;
      }

      setStatus(task === "translate" ? "error" : "ready");
      setMessage(format(t.needKey, { provider: providerConfig.label }));
      keyInputRef.current?.focus();
      keyInputRef.current?.scrollIntoView({ block: "center" });
      setKeyAttention(true);
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setStatus("translating");
    setMessage("");
    const keyById = new Map(tidy.map((cue) => [cue.id, cue.key]));
    const nextTranslations: Translations = restart
      ? {}
      : Object.fromEntries(
          Object.entries(translations).filter(([, text]) => text.trim()),
        );
    if (restart) setTargetTranslations(() => ({}));
    const suggest = task !== "translate";
    if (suggest || restart) setChanges([]);
    if (restart) {setUndo([]);setRedo([]);}
    const pending = tidy.filter((cue) => !nextTranslations[cue.id]?.trim());
    const work = task === "redo" ? selection : task === "review" ? tidy.filter(cue => translations[cue.id]?.trim()) : pending;
    const results: Translations = {};
    const label = task === "review" ? q.review : q.redo;
    if (suggest) setOperation(label + " 0/" + work.length);
    // Languages can change while a run is going; results belong to the pair it started with.
    const runTarget = targetLanguage;
    const runPair = currentPair;

    try {
      if (!work.length) {
        setStatus("done");
        setMessage(t.allDone);
        return;
      }

      const glossary = parseGlossary(glossaryText);
      await translateInBatches(
        work,
        async (group: Cue[], signal: AbortSignal) => {
          const response = await requestAI(engine, {
              apiKey: chosenKey,
              provider: chosen,
              model: chosenModel,
              sourceLanguage,
              targetLanguage: runTarget,
              locale,
              includeUsage: true,
              glossary,
              background: background || undefined,
              style: [styleText, task === "redo" && (rewrite === "custom" ? instruction : rewrite)].filter(Boolean).join(". ") || undefined,
              review: task === "review",
              drafts: task === "review" ? Object.fromEntries(group.map(cue => [cue.id, translations[cue.id]])) : undefined,
              items: group.map((cue) => ({
                id: cue.id,
                text: cue.text.replace(/\n/g, " "),
                context: (cue.contextText || cue.text).replace(/\n/g, " "),
                before: cue.previousText,
                maxChars: maxTranslationChars(cue.endMs - cue.startMs, runTarget, frame),
              })),
          },signal);
          let data = null;
          try {
            data = await response.json();
            recordUsage(task === "review" ? "review" : "translate", data?.usage, JSON.stringify([engine || chosen,chosenModel]));
          } catch {
            // The queue treats an unreadable body as a failed batch.
          }
          return { status: response.status, data };
        },
        {
          signal: controller.signal,
          messages: messages.queue,
          concurrency: engine ? 1 : 3,
          onProgress: (received: Translations) => {
            if (suggest) {
              Object.assign(results, received);
              setOperation(label + " " + Object.keys(results).length + "/" + work.length);
              return;
            }
            Object.assign(nextTranslations, received);
            setAllTranslations((all) => {
              const next = { ...(all[runPair] ?? {}) };
              for (const [id, text] of Object.entries(received)) next[keyById.get(id)!] = text;
              return { ...all, [runPair]: next };
            });
          },
        },
      );

      if (suggest) {
        setStatus("ready");
        if (!work.some(c => results[c.id] && results[c.id] !== translations[c.id])) setMessage(q.noChanges);
        return;
      }
      const finalOverlongCount = tidy.filter(
        (cue) =>
          nextTranslations[cue.id]?.trim() &&
          !isReadableSubtitle(
            nextTranslations[cue.id],
            maxTranslationChars(cue.endMs - cue.startMs, runTarget, frame),
            runTarget,
          ),
      ).length;
      setStatus("done");
      setMessage(
        finalOverlongCount
          ? format(t.doneOverlong, { count: finalOverlongCount })
          : t.done,
      );
    } catch (error) {
      if (controller.signal.aborted) {
        setStatus("ready");
        setMessage(t.stopped);
      } else {
        setStatus(suggest ? "ready" : "error");
        const finished = Object.keys(suggest ? results : nextTranslations).length;
        const detail = error instanceof Error ? error.message : t.translateFailed;
        setMessage(suggest ? detail : format(t.failedKept, { detail, count: finished }));
      }
    } finally {
      if (suggest) {
        setChanges(tidy.flatMap((cue, index) => {
          const before = translations[cue.id] || "";
          const after = results[cue.id];
          return after && after !== before ? [{key: cue.key, number:index+1, before, after}] : [];
        }));
        setOperation("");
      }
      abortRef.current = null;
    }
  }

  const updateTranslation = useCallback((key: string, value: string) => {
    setAllTranslations((all) => ({ ...all, [currentPair]: { ...(all[currentPair] ?? {}), [key]: value } }));
  }, [currentPair]);

  // ⌘/Ctrl + ↑/↓ moves between the rows currently shown, whatever the filter.
  const navigateFrom = useCallback((index: number, step: 1 | -1) => {
    const shown = navigationRows.current;
    const position = shown.findIndex(row => row.index === index);
    const target = shown[position + step];
    if (position < 0 || !target) return;
    pendingFocus.current = true;
    pendingScroll.current = target.index;
    setPreviewIndex(target.index);
  }, []);

  const selectCue = useCallback((index: number) => {
    setPreviewIndex(index);
    if (tidy[index]) playerRef.current?.seek(tidy[index].startMs + offsetMs);
  }, [tidy, offsetMs]);

  function goToPage(index: number) {
    pendingScroll.current = index;
    selectCue(index);
  }

  const paging = end - start < rows.length && (
    <div className="cue-pages">
      <button type="button" className="outline-button" disabled={previous === undefined}
        onClick={() => goToPage(previous)}>‹ {previous === undefined ? "—" : "#" + (previous + 1)}</button>
      <span>{start + 1}–{end} / {rows.length}</span>
      <button type="button" className="outline-button" disabled={next === undefined}
        onClick={() => goToPage(next)}>{next === undefined ? "—" : "#" + (next + 1)} ›</button>
    </div>
  );

  const selectFromTrack = useCallback((index: number) => {
    if (benchBodyRef.current?.querySelector(".sync-panel[open]")) {
      selectCue(index);
      return;
    }
    const row = document.getElementById(`cue-row-${index}`);
    if (row) revealRow(row, "center");
    else pendingScroll.current = index;
    selectCue(index);
    setFilter((current) => (current === "all" ? current : "all"));
  }, [selectCue]);

  function renderSubtitles(index: number) {
    const cue = tidy[index];
    return <div className={`screen-subtitles ${order}`}>
      {translations[cue.id]?.trim() && <p className="screen-chinese" lang={targetLanguage} dir={dirOf(targetLanguage)}>{wrapSubtitle(translations[cue.id], profile.targetLineChars, targetLanguage)}</p>}
      <p className="screen-english" lang={sourceLanguage} dir={dirOf(sourceLanguage)}>{cue.text}</p>
    </div>;
  }

  function download(content: Content) {
    if (!tidy.length) return;
    if (content !== "source" && translatedCount !== tidy.length) {
      setStatus("error");
      setMessage(t.notFinished);
      return;
    }

    let srt: string;
    try {
      srt = serializeSrt(tidy, translations, {
        ...profile,
        order,
        content,
        timeOffsetMs: offsetMs,
      });
    } catch (error) {
      if (status !== "translating") setStatus("error");
      setMessage(errorText(error, messages, t.exportFailed));
      return;
    }
    const blob = new Blob([srt], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = exportFileName(sourceName, content, profile.suffix, sourceLanguage, targetLanguage);
    anchor.click();
    // Safari can cancel the download if the URL is revoked in the same task.
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
    const kind = content === "bilingual" ? t.kindBilingual : content === "source" ? t.kindSource : t.kindTranslation;
    setToast(format(t.downloaded, { kind }));
    setTimeout(() => setToast(""), 3_000);
    if (status !== "translating" && content !== "source" && overlongCount) {
      setStatus("done");
      setMessage(format(t.exportedOverlong, { count: overlongCount }));
    }
  }

  const checks = useMemo(() => panel==="edit" ? issues(tidy, translations,parseGlossary(glossaryText)) as [number,"overlap"|"missing"|"duplicate"|"mismatch"][] : [],[tidy, translations,glossaryText,panel]);
  const batchCounts = useMemo(()=>batchEstimate(jobs,styleText+glossaryText),[jobs,styleText,glossaryText]);
  const fileSettings = {maxChars:sourceMaxChars, mode, lineChars:profile.sourceLineChars, language:sourceLanguage};
  const batchLayout = JSON.stringify([fileSettings,currentPair]);
  const [jobLayout,setJobLayout]=useState("");
  const batchStale = jobs.length>0 && batchLayout!==jobLayout;
  const exportSettings = {...profile, frame, order, targetLanguage};
  function exportAs(format:string,content:Content) {
    try {
      const name=exportFileName(sourceName,content,profile.suffix,sourceLanguage,targetLanguage);
      saveFile(renderSubtitle(format,tidy,translations,{...exportSettings,content,timeOffsetMs:offsetMs},ass),name.replace(/\.srt$/i,"."+format));
      setNotice("");
    } catch (error) {setNotice(errorText(error,messages,t.exportFailed));}
  }

  function manualEdit(count:number,sources:string[],targets:string[]) {
    const stamp=crypto.randomUUID();
    const edited=spliceCues(tidy,activePreviewIndex,count,sources,stamp,profile.sourceLineChars,sourceLanguage) as Cue[]|null;
    if (!edited) {setNotice(s.error);return;}
    setFuture(current=>({...current,[scope]:[]}));
    setStructure(current=>({...current,[scope]:[...(current[scope]??[]),edited]}));
    const changes = Object.fromEntries(targets.map((text,i)=>[edited[activePreviewIndex+i].key,text.trim()]));
    setTargetTranslations(previous=>({...previous,...changes}));
    setChanges([]);
    setNotice("");
    settingsChanged();
  }

  function replacements() {
    if (!find) return;
    const batch = tidy.flatMap((cue,index)=>{
      const before=translations[cue.id];
      if (!before?.includes(find)) return [];
      const after=before.replaceAll(find,()=>replace);
      return after!==before ? [{key:cue.key,number:index+1,before,after}] : [];
    });
    if (batch.length) applyChanges(batch);
    setNotice(s.replace+" · "+batch.length);
  }

  async function memory(action:"save"|"apply"|"remove") {
    try {
      if (action==="remove") {
        if (confirm(t.remove+" · "+s.memory+" · "+currentPair+"?")) {
          await localRecord("memory","delete",currentPair,null);
          setNotice(s.memory+" · 0");
        }
        return;
      }
      const saved = await localRecord("memory","get",currentPair,null) ?? new Map();
      if(action==="save") {
        const merged=remember(saved,tidy,translations);
        await localRecord("memory","put",currentPair,merged);
        setNotice(s.stored+" · "+merged.size);
      } else {
        const matches=recall(saved,tidy,translations);
        const batch=tidy.flatMap((cue,index)=>matches[cue.id] ? [{key:cue.key,number:index+1,before:translations[cue.id]||"",after:matches[cue.id]}] : []);
        if (batch.length) applyChanges(batch);
        setNotice(s.reuse+" · "+batch.length);
      }
    } catch { setNotice(s.error); }
  }

  async function saveProject(id:string) {
    // Explicit allowlist. Keys, model credentials, media, and usage stay out of snapshots.
    await localRecord("projects","put",id,{name:sourceName,text:sourceTextRef.current,sourceLanguage,targetLanguage,allTranslations,
      glossaryText,background,order,editor,frame,maxChars,mode,timeOffsetSeconds,ass,structure,timings});
  }
  async function openProject(id:string) {
    const project = await localRecord("projects","get",id,null);
    if (!project?.text) throw new Error();
    parseSrt(project.text);
    await loadText(project.text,project.name);
    // A named snapshot is independent of the rolling automatic saves.
    setSessionId(null);
    setSourceLanguage(project.sourceLanguage);
    setTargetLanguage(project.targetLanguage);
    setAllTranslations(project.allTranslations);
    setGlossaryText(project.glossaryText);
    setBackground(project.background);
    setOrder(project.order); setEditor(project.editor); setFrame(project.frame);
    setMaxChars(project.maxChars); setMode(project.mode); setTimeOffsetSeconds(project.timeOffsetSeconds);
    setAss(project.ass); setStructure(project.structure); setTimings(project.timings);
    setMessage(""); setNotice(project.name);
  }

  async function queueFiles(files:File[]) {
    if (!files.length) return;
    setPanel("batch"); setPro(true); setReading(true);
    setNotice(s.reading);
    try {
      const prepared=await prepareFiles(files,encoding,fileSettings,t.tooLarge);
      setJobs(prepared as BatchJob[]);
      setJobLayout(batchLayout);
      setNotice("");
    } catch {setNotice(s.error);} finally {setReading(false);}
  }

  function archive(content:Content) {
    try {
      const zip=pack(jobs,formatOut,{...exportSettings,content},ass);
      if (zip) saveFile(zip,"Cuewise-"+content+".zip");
      else setNotice(t.notFinished);
    } catch {setNotice(t.exportFailed);}
  }

  async function translateQueue() {
    if (!engine && !apiKey.trim()) {setNotice(format(t.needKey,{provider:providerConfig.label}));return;}
    const controller=new AbortController();
    abortRef.current=controller;
    const signal=controller.signal;
    const queue=jobs.map(job=>({...job,translations:{...job.translations}}));
    setStatus("translating"); setNotice(""); setMessage("");
    try {
      const saved=memoryOn ? await localRecord("memory","get",currentPair,null) ?? new Map() : null;
      await runJobs(queue,saved,async (pending:Cue[],onProgress:(entries:Translations)=>void)=>{
        await translateInBatches(pending,async(group:Cue[])=>{
          const response=await requestAI(engine,{
            provider,apiKey,model,sourceLanguage,targetLanguage,locale,includeUsage:true,
            glossary:parseGlossary(glossaryText),style:styleText || undefined,
            items:group.map(cue=>({id:cue.id,text:cue.text,context:cue.contextText,before:cue.previousText,
              maxChars:maxTranslationChars(cue.endMs-cue.startMs,targetLanguage,frame)})),
          },signal);
          const data=await response.json();
          recordUsage("translate",data.usage);
          return {status:response.status,data};
        },{signal,messages:messages.queue,onProgress,concurrency:engine ? 1:3});
      },signal,(i:number)=>{
        setJobs(old=>old.map((job,index)=>index===i ? {...queue[i],translations:{...queue[i].translations}} : job));
        setOperation(s.batch+" "+(i+1)+"/"+queue.length);
      });
      setNotice(queue.some(job=>job.error)?s.error:t.stateDone);
    } catch(error) {
      setNotice(signal.aborted?t.stopped:error instanceof Error ? error.message:s.error);
    } finally {
      setStatus(sourceCues.length?"ready":"idle");setOperation("");abortRef.current=null;
    }
  }

  const editing = status === "translating";
  const editorText = messages.editors[editor];
  const pendingCount = tidy.length - translatedCount;
  const detectedName = getLanguage(sourceLanguage).name;
  const languageOptions = LANGUAGES.map((language) => (
    <option key={language.code} value={language.code} lang={language.code}>{language.name}</option>
  ));

  return (
    <section id="studio" className={`studio ${sourceCues.length ? "has-file" : ""}`} aria-labelledby="studio-title">
      <header className="studio-head">
        <div>
          <p className="eyebrow">{t.eyebrow}</p>
          <h2 id="studio-title">{t.title}</h2>
          <p className="mobile-tip">{t.mobileTip}</p>
        </div>
        <dl className="telemetry" aria-label={t.overview}>
          <div><dt>{t.statSource}</dt><dd>{sourceCues.length || "—"}</dd></div>
          <div><dt>{t.statCues}</dt><dd>{tidy.length || "—"}</dd></div>
          <div><dt>{t.statDuration}</dt><dd>{sourceCues.length ? formatDuration(subtitleDuration(sourceCues)) : "—"}</dd></div>
          <div className="telemetry-progress"><dt>{t.statDone}</dt><dd>{sourceCues.length ? `${progress}%` : "—"}</dd></div>
        </dl>
        <span className={`signal-status ${progressStatus}`}><i aria-hidden="true" />{operation || (sourceCues.length ? progressLabel : t.waiting)}</span>
      </header>

      <div className="suite">
        <div className="suite-tools">
          <button aria-pressed={!pro} onClick={()=>{setPro(false);setPanel("");}}>{s.basic}</button>
          <button aria-pressed={pro} onClick={()=>setPro(true)}>{s.pro}</button>
          {pro && <>
            {(["projects","batch","edit","styles","local"] as const).map(id=>
              <button key={id} aria-expanded={panel===id} aria-controls="suite-body" disabled={editing}
                onClick={()=>{setPanel(panel===id?"":id);setNotice("");}}>{s[id]}{id==="batch"&&jobs.length?" · "+jobs.length:""}</button>)}
            <label className="split-view"><input type="checkbox" checked={wide} onChange={e=>setWide(e.target.checked)}/> {s.side}</label>
            <input className="adjust-panel" type="range" min="300" max="475" aria-label={s.width} title={s.width} value={width} onChange={e=>setWidth(+e.target.value)}/>
          </>}
        </div>
        <div id="suite-body" hidden={!panel || !pro}>
          <fieldset disabled={editing || reading}>
            {panel==="projects" && <ProjectList t={t} name={sourceName} save={saveProject} open={openProject}/>}
            {panel==="styles" && <ExportOptions t={t} style={ass} update={setAss} render={exportAs} hasFile={!!tidy.length} complete={translatedCount===tidy.length}/>}
            {panel==="edit" && (!previewCue ? <span>{t.importFirst}</span> : <>
              <div className="suite-actions">
                <strong>{s.manual} · {activePreviewIndex+1} / {tidy.length}</strong>
                <button disabled={!activePreviewIndex} onClick={()=>selectCue(activePreviewIndex-1)}>{t.previous}</button>
                <button disabled={activePreviewIndex+1===tidy.length} onClick={()=>selectCue(activePreviewIndex+1)}>{t.next}</button>
                {!!checks.length && <select aria-label={s.edit} value="" onChange={e=>selectCue(+e.target.value)}>
                  <option value="" disabled>{s.edit} · {checks.length}</option>
                  {checks.map(([i,kind])=><option key={i+kind} value={i}>#{i+1} · {s[kind]}</option>)}
                </select>}
              </div>
              <ManualEdit key={JSON.stringify([previewCue.key,translations[previewCue.id],currentPair])} t={t} cue={previewCue} next={tidy[activePreviewIndex+1]}
                translation={translations[previewCue.id]||""} nextTranslation={translations[tidy[activePreviewIndex+1]?.id]||""}
                change={manualEdit} undo={manual?.length ? ()=>{
                  setFuture(all=>({...all,[scope]:[...(all[scope]??[]),manual[manual.length-1]]}));
                  setStructure(current=>({...current,[scope]:manual.slice(0,-1)})); setChanges([]);
                } : undefined}
                redo={future[scope]?.length ? ()=>{
                  const stack=future[scope];
                  setStructure(all=>({...all,[scope]:[...(manual??[]),stack[stack.length-1]]}));
                  setFuture(all=>({...all,[scope]:stack.slice(0,-1)})); setChanges([]);
                } : undefined}/>
              <div className="suite-actions">
                <input placeholder={s.find} aria-label={s.find} value={find} onChange={e=>setFind(e.target.value)}/>
                <input placeholder={s.replace} aria-label={s.replace} value={replace} onChange={e=>setReplace(e.target.value)}/>
                <button disabled={!find} onClick={replacements}>{s.all}</button>
                <button disabled={!undo.length} onClick={()=>{applyChanges(undo[undo.length-1],true);setNotice("");}}>{q.undo}</button>
                <button disabled={!redo.length} onClick={()=>applyChanges(redo[redo.length-1],false,true)}>{s.redo}</button>
              </div>
              <div className="suite-actions">
                <strong>{s.memory}</strong><bdi>{sourceLanguage} → {targetLanguage}</bdi>
                <button disabled={!translatedCount} onClick={()=>memory("save")}>{s.save}</button>
                <button onClick={()=>memory("apply")}>{s.reuse}</button>
                <button onClick={()=>memory("remove")}>{t.remove}</button>
                <small>{s.memoryHint}</small>
              </div>
            </>)}
            {panel==="batch" && <>
              <div className="suite-actions">
                <label>{s.files}<input multiple type="file" accept=".srt,.vtt,.ass,.ssa,.txt" onChange={e=>{void queueFiles(Array.from(e.target.files??[]));e.target.value="";}}/></label>
                <bdi>{sourceLanguage} → {targetLanguage} · {engine || providerConfig.label} / {model}</bdi>
                <label><input type="checkbox" checked={memoryOn} onChange={e=>setMemoryOn(e.target.checked)}/> {s.memory}</label>
              </div>
              {jobs.length>0 && <>
                <ol className="batch-list">{jobs.map((job,i)=><li key={i}>
                  <bdi>{job.name}</bdi>
                  <span>{Object.keys(job.translations).length} / {job.cues.length}</span>
                  {job.error && <small role="alert">{job.error}</small>}
                </li>)}</ol>
                {batchStale && <p role="alert">{s.files} · {t.replace}</p>}
                <div className="suite-actions">
                  <button className="run-batch" disabled={batchStale || sameLanguage || !batchCounts.input} onClick={translateQueue}>{s.shift}</button>
                  <span>{q.estimate} · {cost(batchCounts)}</span>
                  <small>{s.cost} {s.partial}</small>
                </div>
                <div className="suite-actions">
                  <select aria-label={s.styles} value={formatOut} onChange={e=>setFormatOut(e.target.value)}>{formats.map(fmt=><option key={fmt} value={fmt}>{fmt.toUpperCase()}</option>)}</select>
                  <button disabled={batchStale} onClick={()=>archive("source")}>↓ {t.kindSource} ZIP</button>
                  <button disabled={batchStale} onClick={()=>archive("translation")}>↓ {t.kindTranslation} ZIP</button>
                  <button disabled={batchStale} onClick={()=>archive("bilingual")}>↓ {t.kindBilingual} ZIP</button>
                </div>
              </>}
            </>}
            {panel==="local" && <>
              <div className="suite-actions"><strong>{s.local}</strong>
                <button aria-pressed={engine==="ollama"} onClick={()=>{setEngine("ollama");setLocalModel("qwen3:8b");}}>Ollama · 11434</button>
                <button aria-pressed={engine==="lmstudio"} onClick={()=>{setEngine("lmstudio");setLocalModel("local-model");}}>LM Studio · 1234</button>
                {engine && engine!=="sponsored" && <><label>{t.model} <input dir="ltr" value={localModel} onChange={e=>setLocalModel(e.target.value)}/></label>
                  <button onClick={()=>setEngine("")}>↩ {providerConfig.label}</button></>}
              </div>
              <WhisperImport t={t} onRead={(text,name)=>void loadText(text,name)}/>
            </>}
          </fieldset>
          <div hidden={panel!=="projects"}><OfflineTools t={t}/></div>
          {panel==="batch" && editing && <button onClick={()=>abortRef.current?.abort()}>{t.pause}</button>}
          {notice && <p role="status">{notice}</p>}
        </div>
      </div>

      <div className={`lab-grid ${pro && wide ? "parallel" : ""} ${pro ? "" : "compact"}`} style={{"--rack-width":width+"px"} as React.CSSProperties}>
        {pro && <div className="panel-drag" title={s.resize} aria-hidden="true"
          onPointerDown={e=>{e.currentTarget.setPointerCapture(e.pointerId);}}
          onPointerMove={e=>{
            if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
            const box=e.currentTarget.parentElement!.getBoundingClientRect();
            const x=document.dir==="rtl"?box.right-e.clientX:e.clientX-box.left;
            setWidth(Math.max(300,Math.min(475,Math.round(x-36))));
          }}/>}
        <aside className="rack" aria-label={t.settings}>
          <div className="rack-modules">
            <section className="module">
              <h2><span className="module-index">01</span>{t.importTitle}</h2>
              <div
                className={`drop-zone ${dragging ? "dragging" : ""} ${sourceCues.length ? "has-file" : ""}`}
                onDragEnter={(event) => { event.preventDefault(); setDragging(true); }}
                onDragOver={(event) => event.preventDefault()}
                onDragLeave={() => setDragging(false)}
                onDrop={(event) => {
                  event.preventDefault();
                  setDragging(false);
                  if (!editing && !reading) { const files=Array.from(event.dataTransfer.files); if(files.length>1) void queueFiles(files); else void loadFile(files[0]); }
                }}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple accept=".srt,.vtt,.ass,.ssa,.txt"
                  disabled={editing||reading}
                  onChange={event => {
                    const files=Array.from(event.target.files??[]);
                    if (files.length>1) void queueFiles(files); else void loadFile(files[0]);
                    event.target.value="";
                  }}
                  aria-label={t.chooseFile}
                />
                {sourceCues.length ? (
                  <>
                    <strong title={sourceName} dir="auto">{sourceName}</strong>
                    <div className="file-meta">
                      <span>{format(t.fileMeta, { count: sourceCues.length, duration: formatDuration(subtitleDuration(sourceCues)) })}</span>
                      <button className="ghost-button" type="button" disabled={editing} onClick={() => fileInputRef.current?.click()}>{t.replace}</button>
                    </div>
                  </>
                ) : (
                  <>
                    <button className="outline-button" type="button" onClick={() => fileInputRef.current?.click()}>{t.chooseFile}</button>
                    <span>SRT · VTT · ASS · TXT</span><span>{t.dropHint}</span>
                  </>
                )}
              </div>
              {!sourceCues.length && lastSession && (
                <div className="resume-card">
                  <span>{format(t.lastTask, { time: formatSavedAt(lastSession.savedAt, locale) })}</span>
                  <strong title={lastSession.name} dir="auto">{lastSession.name}</strong>
                  <div className="file-meta">
                    <span>{format(lastSession.hasSource ? t.translatedCount : t.reselect, { count: lastSession.translated })}</span>
                    <span>
                      {lastSession.hasSource && <button className="ghost-button accent" type="button" onClick={resumeLastSession}>{t.resume}</button>}
                      <button className="ghost-button" type="button" onClick={forgetLastSession}>{t.remove}</button>
                    </span>
                  </div>
                </div>
              )}
              <details className="advanced-settings encoding">
                <summary>{s.encoding} · {encoding==="auto"?q.auto:encoding}</summary>
                <select aria-label={s.encoding} value={encoding} disabled={editing} onChange={e=>setEncoding(e.target.value)}>
                  <option value="auto">{q.auto}</option>
                  {["UTF-8","UTF-16LE","UTF-16BE","GB18030","Big5","Shift_JIS","EUC-KR","Windows-1252"].map(code=><option key={code}>{code}</option>)}
                </select>
                <small>{s.txt}</small>
              </details>
              {!sourceCues.length && <button className="ghost-button demo-button" type="button" onClick={() => void loadText(SAMPLE_SRT, t.demoFile, false)}>{t.watchDemo}</button>}
            </section>

            <section className="module">
              <h2><span className="module-index">02</span>{t.languagesTitle}</h2>
              <fieldset disabled={editing}>
                <div className="language-pair">
                  <label className="field" htmlFor="source-language">
                    <span className="field-label">{t.sourceLanguage}</span>
                    <select id="source-language" value={sourceLanguage} onChange={(event) => { chooseSource(event.target.value); setDetectedLanguage(""); settingsChanged(); }}>
                      {languageOptions}
                    </select>
                  </label>
                  <span className="pair-arrow" aria-hidden="true">→</span>
                  <label className="field" htmlFor="target-language">
                    <span className="field-label">{t.targetLanguage}</span>
                    <select id="target-language" value={targetLanguage} onChange={(event) => { clearQuality(); setTargetLanguage(event.target.value); settingsChanged(); }}>
                      {languageOptions}
                    </select>
                  </label>
                </div>
                {sameLanguage
                  ? <p className="status-message error" role="alert">{t.sameLanguage}</p>
                  : detectedLanguage && <span className="field-hint">{format(t.detected, { language: detectedName })}</span>}
              </fieldset>
            </section>

            <section className="module">
              <h2><span className="module-index">03</span>{t.layoutTitle}</h2>
              <fieldset disabled={editing}>
                <div className="field">
                  <span className="field-label" id="editor-label">{t.editor}</span>
                  <div className="segmented three" role="radiogroup" aria-labelledby="editor-label">
                    {(Object.keys(EDITOR_PROFILES) as Editor[]).map((value) => (
                      <label key={value}><input type="radio" name="editor" value={value} checked={editor === value} onChange={() => setEditor(value)} /><span>{messages.editors[value].short}</span></label>
                    ))}
                  </div>
                </div>
                <div className="field">
                  <span className="field-label" id="frame-label">{t.frame}</span>
                  <div className="segmented" role="radiogroup" aria-labelledby="frame-label">
                    <label><input type="radio" name="frame" value="landscape" checked={frame === "landscape"} onChange={() => { setFrame("landscape"); settingsChanged(); }} /><span>{t.landscape}</span></label>
                    <label><input type="radio" name="frame" value="portrait" checked={frame === "portrait"} onChange={() => { setFrame("portrait"); settingsChanged(); }} /><span>{t.portrait}</span></label>
                  </div>
                </div>
                <div className="field">
                  <span className="field-label" id="order-label">{t.order}</span>
                  <div className="segmented" role="radiogroup" aria-labelledby="order-label">
                    <label><input type="radio" name="order" value="translation-first" checked={order === "translation-first"} onChange={() => setOrder("translation-first")} /><span>{t.translationFirst}</span></label>
                    <label><input type="radio" name="order" value="source-first" checked={order === "source-first"} onChange={() => setOrder("source-first")} /><span>{t.sourceFirst}</span></label>
                  </div>
                </div>
                <p className="rule-note">{t.ruleNote}</p>

                <details className="advanced-settings">
                  <summary>{t.advanced}</summary>
                  <div className="details-content">
                    <label className="field-label slider-label" htmlFor="max-chars">
                      {t.maxChars} <output htmlFor="max-chars">{sourceMaxChars}</output>
                    </label>
                    <input id="max-chars" className="range" type="range" min="48" max="84" step="6" value={maxChars} onChange={(event) => { setMaxChars(Number(event.target.value)); settingsChanged(); }} />
                    <span className="field-hint">{format(t.widthHint, { source: profile.sourceLineChars, target: profile.targetLineChars })}</span>
                    <div className="field">
                      <span className="field-label" id="mode-label">{t.longSentences}</span>
                      <div className="segmented" role="radiogroup" aria-labelledby="mode-label">
                        <label><input type="radio" name="mode" value="new-cue" checked={mode === "new-cue"} onChange={() => { setMode("new-cue"); settingsChanged(); }} /><span>{t.newCue}</span></label>
                        <label><input type="radio" name="mode" value="line-break" checked={mode === "line-break"} onChange={() => { setMode("line-break"); settingsChanged(); }} /><span>{t.lineBreak}</span></label>
                      </div>
                    </div>
                    <label className="field" htmlFor="time-offset">
                      <span className="field-label">{t.offset}</span>
                      <input id="time-offset" type="number" step="0.001" min="-36000" max="36000" value={timeOffsetSeconds} onChange={(event) => setTimeOffsetSeconds(Number(event.target.value) || 0)} />
                    </label>
                    <span className="field-hint">{t.offsetHint}</span>
                    {tidy.some(cue => cue.startMs + offsetMs < 0) && <p role="alert" className="status-message error">{messages.errors["negative-time"]}</p>}
                  </div>
                </details>
              </fieldset>
              {prepared.error && <p className="status-message error" role="alert">{prepared.error}</p>}
            </section>

            <section className="module">
              <h2><span className="module-index">04</span>{t.engineTitle}{!engine && <a href={providerConfig.keyUrl} target="_blank" rel="noreferrer">{t.getKey}</a>}</h2>
              <fieldset disabled={editing}>
                <label className="field" htmlFor="provider">
                  <span className="field-label">{t.provider}</span>
                  <select id="provider" value={engine||provider} onChange={event=>{
                    const id=event.target.value;
                    if(id==="sponsored") setEngine(id);
                    else if (id==="ollama"||id==="lmstudio") {setEngine(id);setLocalModel(id==="ollama"?"qwen3:8b":"local-model");}
                    else {setEngine("");setProvider(id);}
                    setKeyAttention(false);
                  }}>
                    {sponsored && <option value="sponsored">Cuewise · DeepSeek · 0 USD</option>}
                    <optgroup label={s.local}><option value="ollama">Ollama</option><option value="lmstudio">LM Studio</option></optgroup>
                    {PROVIDER_IDS.map((id) => <option key={id} value={id}>{PROVIDER_CONFIG[id].label}</option>)}
                  </select>
                </label>
                {engine==="sponsored" ? <small>Cuewise · {model}</small> : engine ? <label className="field">{s.local} · {t.model}
                  <input id="model" value={localModel} onChange={e=>setLocalModel(e.target.value)} />
                  <small>127.0.0.1:{engine==="ollama"?"11434":"1234"}</small>
                </label> : <>
                <label className="field" htmlFor="api-key">
                  <span className="field-label">{format(t.apiKey, { provider: providerConfig.label })}</span>
                  <input ref={keyInputRef} id="api-key" className={keyAttention ? "attention" : ""} type="password" autoComplete="off" spellCheck="false" dir="ltr" value={apiKey} placeholder={providerConfig.keyHint} onChange={(event) => { setApiKeys((keys) => ({ ...keys, [provider]: event.target.value })); setKeyAttention(false); }} />
                </label>
                <div className="key-options">
                  <label className="checkbox-field">
                    <input type="checkbox" checked={rememberKey} onChange={(event) => setRememberKey(event.target.checked)} />
                    {t.rememberKey}
                  </label>
                  {apiKey && <button className="ghost-button" type="button" onClick={() => { setApiKeys((keys) => ({ ...keys, [provider]: "" })); setRememberKey(false); }}>{t.clearKey}</button>}
                </div>
                <p className="key-note">
                  <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 7V5a3.5 3.5 0 0 1 7 0v2" fill="none" stroke="currentColor" strokeWidth="1.5" /><rect x="3" y="7" width="10" height="7.5" rx="2" fill="currentColor" /></svg>
                  {format(t.keyNote, { provider: providerConfig.label })}
                </p>
                <label className="field" htmlFor="model">
                  <span className="field-label">{t.model}</span>
                  {providerConfig.strictModels ? (
                    <select id="model" value={model} onChange={(event) => setModels((current) => ({ ...current, [provider]: event.target.value }))}>
                      {providerConfig.models.map((name) => <option key={name} value={name}>{name}</option>)}
                    </select>
                  ) : (
                    <input id="model" list="model-options" dir="ltr" spellCheck="false" autoComplete="off" value={models[provider] ?? model} onChange={(event) => setModels((current) => ({ ...current, [provider]: event.target.value }))} />
                  )}
                  <datalist id="model-options">
                    {providerConfig.models.map((name) => <option key={name} value={name} />)}
                  </datalist>
                </label>
                {!providerConfig.strictModels && <span className="field-hint">{t.modelHint}</span>}
                </>}
                <label className="field" htmlFor="glossary">
                  <span className="field-label">{t.glossary}</span>
                  <textarea id="glossary" rows={3} spellCheck="false" value={glossaryText} placeholder={t.glossaryPlaceholder} onChange={(event) => setGlossaryText(event.target.value)} />
                </label>
                <span className="field-hint">{t.glossaryHint}</span>
                <label className="field">
                  <span className="field-label">{q.style}</span>
                  <select value={style} onChange={e => setStyle(e.target.value)}>
                    <option value="">{q.auto}</option>
                    <option value="Cinematic dialogue, natural and character-specific">{q.film}</option>
                    <option value="Precise documentary narration">{q.documentary}</option>
                    <option value="Conversational YouTube video, preserve jokes">{'YouTube'}</option>
                    <option value="Academic lecture, precise technical terminology">{q.academic}</option>
                    <option value="Natural everyday conversational dialogue">{q.casual}</option>
                  <option value="custom">{q.custom}</option>
                  </select>
                </label>
                {style === "custom" && <textarea aria-label={q.custom} placeholder={q.custom} value={custom} maxLength={350} onChange={e => setCustom(e.target.value)} />}
                <details className="quality">
                  <summary>{q.analyze}</summary>
                  <div>
                    <span className="field-hint">{q.paid}</span>
                    <button className="outline-button" type="button" disabled={!sourceCues.length || sameLanguage} onClick={analyzeFile}>{q.analyze}</button>
                    {analysis ? <>
                      <label>{q.background}<textarea rows={5} maxLength={1500} value={analysis.summary} onChange={e => setAnalysis({...analysis, summary:e.target.value})} /></label>
                      <label>{t.glossary}<textarea rows={5} value={analysis.terms} onChange={e => setAnalysis({...analysis, terms:e.target.value})} /></label>
                      <button className="outline-button" type="button" onClick={() => {
                        setBackground(analysis.summary);
                        setGlossaryText(previous => {
                          const entries = parseGlossary(previous);
                          const combined = parseGlossary(previous + "\n" + analysis.terms);
                          const added = combined.slice(entries.length).map(([a,b]: string[]) => a + " = " + b);
                          return [previous, ...added].filter(Boolean).join("\n");
                        });
                        setAnalysis(null);
                      }}>{q.accept}</button>
                      <button className="ghost-button" type="button" onClick={() => setAnalysis(null)}>{q.undo}</button>
                    </> : <label>{q.background}<textarea rows={3} value={background} maxLength={1500} onChange={e => setBackground(e.target.value)} /></label>}
                  </div>
                </details>
                <details className="quality">
                  <summary>{q.review} · {q.redo}</summary>
                  <div>
                    <span className="field-hint">{q.paid}</span>
                    {!engine && <label>{s.reviewer}
                      <select value={reviewer} onChange={e=>setReviewer(e.target.value)}>
                        <option value="">{s.current}</option>
                        {PROVIDER_IDS.filter(id=>id!==provider && apiKeys[id]?.trim()).map(id=><option key={id} value={id}>{PROVIDER_CONFIG[id].label} · {resolveModel(id,models[id])}</option>)}
                      </select>
                    </label>}
                    <button type="button" className="outline-button" disabled={!translatedCount || sameLanguage} onClick={() => translate(false, "review")}>{q.review}</button>
                    <label>{q.range}<input dir="ltr" value={range} placeholder={String(activePreviewIndex + 1)} onChange={e => setRange(e.target.value)} /></label>
                    <select aria-label={q.redo} value={rewrite} onChange={e => setRewrite(e.target.value)}>
                      <option value="">{q.auto}</option>
                      <option value="More conversational">{q.casual}</option>
                      <option value="More concise">{q.shorter}</option>
                      <option value="More literal">{q.literal}</option>
                      <option value="custom">{q.custom}</option>
                    </select>
                    {rewrite === "custom" && <textarea aria-label={q.custom} placeholder={q.custom} maxLength={350} value={instruction} onChange={e => setInstruction(e.target.value)} />}
                    <button type="button" className="outline-button" disabled={!selection.length || sameLanguage} onClick={() => translate(false, "redo")}>{q.redo} ({selection.length})</button>
                    {!!undo.length && <button type="button" className="ghost-button" onClick={() => applyChanges(undo[undo.length-1], true)}>{q.undo}</button>}
                    {!!applicable.length && <>
                      <button type="button" className="primary-button" onClick={() => applyChanges(applicable)}>{q.acceptAll} ({applicable.length})</button>
                      <div className="suggestions">
                        {applicable.map(change => <article key={change.key}>
                          <strong>#{change.number} {tidy[change.number-1].text}</strong>
                          <del dir="auto">{change.before}</del>
                          <p dir="auto">{change.after}</p>
                          <button type="button" className="outline-button" onClick={() => applyChanges([change])}>{q.accept}</button>
                        </article>)}
                      </div>
                    </>}
                  </div>
                </details>
                <details className="quality">
                  <summary>{q.estimate} · {cost(estimate)}</summary>
                  <div>
                    <span>{q.rate} · {model}</span>
                    <select value={currency} aria-label={q.rate} onChange={e => setCurrency(e.target.value)}>
                      <option>CNY</option><option>USD</option>
                    </select>
                    <div className="rates">
                      {rates.map((value, i) => <label key={i}>{i ? "↗ OUT" : "↙ IN"}
                        <input type="number" min="0" step="any" placeholder="—" value={value} onChange={e => {
                          const next: [string,string] = [...rates];
                          next[i] = e.target.value;
                          setPrices({...prices, [priceKey]: next});
                        }} />
                      </label>)}
                    </div>
                    <strong>{q.usage}</strong>
                    {Object.entries({translate:q.translateCost, review:q.review, analysis:q.analyze}).map(([key, label]) =>
                      <div key={key}>{label}<br/>{usage[modelKey+key] ? cost(usage[modelKey+key]) : "—"}</div>)}
                  </div>
                </details>

              </fieldset>
            </section>

            <details className="module platform-help">
              <summary>{editorText.helpTitle}</summary>
              <div className="details-content">
                <p>{editorText.importHelp}</p>
                <p>{editorText.styleHelp}</p>
                <p>{t.fontNote}</p>
                <a href={profile.sourceUrl} target="_blank" rel="noreferrer">{t.importDocs}</a>{"  "}<a href={profile.styleSourceUrl} target="_blank" rel="noreferrer">{t.styleDocs}</a>
              </div>
            </details>
          </div>

          <div className={`dock ${progressStatus}`} aria-live="polite">
            <div className="dock-readout">
              <strong className="dock-figure">{sourceCues.length ? progress : 0}<small>%</small></strong>
              <div>
                <span className="dock-label">{operation || (sourceCues.length ? progressLabel : t.waiting)}</span>
                <span className="dock-count">{format(t.doneCount, { done: translatedCount, total: tidy.length })}</span>
              </div>
            </div>
            <div className="meter" role="progressbar" aria-label={t.progress} aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress}>
              <i style={{ width: `${progress}%` }} />
            </div>
            {(status !== "done" || translatedCount !== tidy.length) && <div className="task-actions">
              {editing ? (
                <button className="outline-button" type="button" onClick={() => abortRef.current?.abort()}>{t.pause}</button>
              ) : (
                <>
                  <button className="primary-button" type="button" disabled={!tidy.length || translatedCount === tidy.length || sameLanguage} onClick={() => void translate()}>
                    {translatedCount > 0 && translatedCount < tidy.length
                      ? format(t.continueCount, { count: tidy.length - translatedCount })
                      : status === "error" ? t.continue : translatedCount && translatedCount === tidy.length ? t.finished : t.start}
                  </button>
                  {status === "error" && sourceCues.length > 0 && <button className="outline-button" type="button" onClick={() => void translate(true)}>{t.restart}</button>}
                </>
              )}
            </div>}
            {message && (status !== "done" || overlongCount > 0) && <p className={`status-message ${status === "error" ? "error" : ""}`} role={status === "error" ? "alert" : "status"}>{message}</p>}
          </div>
        </aside>

        <section className="bench" aria-label={t.bench}>
          <div className="bench-bar">
            <div className="bench-title">
              <h2>{t.previewTitle}</h2>
              <p>{sourceCues.length ? format(t.summary, { source: sourceCues.length, cues: tidy.length }) : t.previewEmpty}{qualityWarningCount > 0 && format(t.needCheck, { count: qualityWarningCount })}</p>
            </div>
            {tidy.length > 0 && (
              <div className="filters" role="radiogroup" aria-label={t.filters}>
                {([["all", t.filterAll, tidy.length], ["pending", t.filterPending, pendingCount], ["warn", t.filterWarn, qualityWarningCount]] as const).map(([value, label, count]) => (
                  <label key={value} className={value}><input type="radio" name="filter" value={value} checked={filter === value} onChange={() => setFilter(value)} /><span>{label}<b>{count}</b></span></label>
                ))}
              </div>
            )}
            <div className="bench-actions">
              <button className="outline-button" type="button" disabled={!tidy.length} onClick={() => download("source")}>{t.downloadSource}</button>
              <button className="outline-button" type="button" disabled={!tidy.length || translatedCount !== tidy.length} onClick={() => download("translation")}>{t.downloadTranslation}</button>
              <button className="primary-button" type="button" disabled={!tidy.length || translatedCount !== tidy.length} onClick={() => download("bilingual")}>{t.downloadBilingual}</button>
            </div>
          </div>

          {previewCue ? (
            <div className="bench-body" ref={benchBodyRef}>
              <div className="instrument">
                <SignalTrack cues={trackCues} stateCodes={stateCodes} activeIndex={activePreviewIndex} label={t.track} onSelect={selectFromTrack} />
                <div className="legend" aria-hidden="true">
                  <span className="done">{t.legendDone}</span><span className="pending">{t.legendPending}</span><span className="warn">{t.legendWarn}</span>
                  <span className="shortcut"><kbd>⌘/Ctrl</kbd>+<kbd>↑↓</kbd> {t.shortcut}</span>
                </div>
                <VideoTiming key={fileNumber} ref={playerRef} t={t} cues={tidy} index={activePreviewIndex}
                  offset={offsetMs} busy={editing} changed={Boolean(history?.length)}
                  canReset={tidy !== baseCues}
                  onChange={timing => {
                    const edit = {key: timingKey(baseCues[activePreviewIndex]), timing, index: activePreviewIndex};
                    setTimings(all => ({...all, [layout]: [...(all[layout] ?? []), edit]}));
                  }}
                  onUndo={() => {
                    const previous = history[history.length - 1];
                    setTimings(all => ({...all, [layout]: history.slice(0, -1)}));
                    const index = previous?.index ?? activePreviewIndex;
                    setPreviewIndex(index);
                    const remaining = history.slice(0, -1);
                    const key = timingKey(baseCues[index]);
                    const prior = remaining.slice(remaining.lastIndexOf(null) + 1).reverse().find(edit => edit?.key === key);
                    playerRef.current?.seek((prior?.timing ?? baseCues[index]).startMs + offsetMs);
                  }}
                  onReset={() => {
                    setTimings(all => ({...all, [layout]: [...history, null]}));
                    playerRef.current?.seek(baseCues[activePreviewIndex].startMs + offsetMs);
                  }}
                  onSelect={selectCue} onFollow={setPreviewIndex} subtitles={renderSubtitles} />
                <details className="monitor">
                  <summary>{t.monitor}<span>{format(t.monitorPosition, { index: activePreviewIndex + 1, time: formatTimestamp(previewCue.startMs + offsetMs) })}</span></summary>
                  <div className={`preview-screen ${frame}`}>
                    {renderSubtitles(activePreviewIndex)}
                  </div>
                  <div className="preview-navigation">
                    <button className="ghost-button" type="button" disabled={activePreviewIndex === 0} onClick={() => selectCue(activePreviewIndex - 1)}>{t.previous}</button>
                    <span>{activePreviewIndex + 1} / {tidy.length}</span>
                    <button className="ghost-button" type="button" disabled={activePreviewIndex === tidy.length - 1} onClick={() => selectCue(activePreviewIndex + 1)}>{t.next}</button>
                  </div>
                  <p className="field-hint preview-hint">{t.previewHint}</p>
                </details>
              </div>
              <div className="cue-list">
                {paging}
                {rows.slice(start, end).map(({ cue, index }) => (
                  <SubtitleRow
                    key={cue.id}
                    cue={cue}
                    index={index}
                    translation={translations[cue.id] || ""}
                    warnings={cueWarnings[cue.id]}
                    active={activePreviewIndex === index}
                    order={order}
                    timeOffsetMs={offsetMs}
                    targetLineChars={profile.targetLineChars}
                    sourceLanguage={sourceLanguage}
                    targetLanguage={targetLanguage}
                    placeholder={status === "done" ? t.placeholderEdit : t.placeholder}
                    t={t}
                    onEdit={updateTranslation}
                    onSelect={selectCue}
                    onNavigate={navigateFrom}
                  />
                ))}
                {paging}
                {!rows.length && <p className="list-empty">{filter === "pending" ? t.noPending : t.noWarn}</p>}
              </div>
            </div>
          ) : (
            <div className="empty-bench">
              <LogoMark className="hero-mark" />
              <p>{t.dropTitle}</p>
              <span>{t.dropBody}</span>
              <div className="hero-actions">
                <button className="primary-button" type="button" disabled={editing} onClick={() => fileInputRef.current?.click()}>{t.chooseFile}</button>
                <button className="ghost-button" type="button" data-demo onClick={() => void loadText(SAMPLE_SRT, t.demoFile, false)}>{t.demoButton}</button>
              </div>
            </div>
          )}
        </section>
      </div>
      {toast && <div className="toast" role="status">{toast}</div>}
    </section>
  );
}
