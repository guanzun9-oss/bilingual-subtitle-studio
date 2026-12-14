import { glossaryCheck } from "./glossary.mjs";
import { wrapSubtitle } from "./srt-core.mjs";

export function memoryKey(text) {
  return text.trim().replace(/\s+/g," ");
}

// Each pair of languages has its own memory. Never guess between conflicting translations.
export function remember(previous, cues, translations) {
  const entries = new Map(previous);
  const ambiguous = new Set();
  for (const cue of cues) {
    const key = memoryKey(cue.text);
    const value = translations[cue.id]?.trim();
    if (!value) continue;
    if (entries.has(key) && entries.get(key) !== value) ambiguous.add(key);
    else entries.set(key,value);
  }
  for (const key of ambiguous) entries.delete(key);
  return entries;
}

export function recall(memory, cues, translations) {
  return Object.fromEntries(cues.flatMap(cue => {
    const value = memory.get(memoryKey(cue.text));
    return value && !translations[cue.id]?.trim() ? [[cue.id,value]] : [];
  }));
}

// Edits address only a selected span. Preserve the original source ID as a hard boundary.
export function spliceCues(cues, index, count, texts, stamp, lineChars, language) {
  const first = cues[index];
  const last = cues[index+count-1];
  if (!first || !last || first.sourceId !== last.sourceId || ![1,2].includes(count) ||
      ![1,2].includes(texts.length) || texts.some(s=>!s.trim())) return null;
  const span = last.endMs - first.startMs;
  if (span < texts.length) return null;
  const lengths = texts.map(s=>Array.from(s.trim()).length);
  const cut = first.startMs + Math.min(span-1,Math.max(1, Math.round(span*lengths[0]/(lengths[0]+(lengths[1]||0)))));
  const replacement = texts.map((text,i)=>({
    ...first,
    id: "edit-"+stamp+"-"+i,
    key: "edit|"+stamp+"|"+i,
    text: wrapSubtitle(text.trim(),lineChars,language),
    startMs: i===0 ? first.startMs : cut,
    endMs: i===texts.length-1 ? last.endMs : cut,
  }));
  const result = [...cues.slice(0,index), ...replacement, ...cues.slice(index+count)];
  const contextText = result.filter(c=>c.sourceId===first.sourceId).map(c=>memoryKey(c.text)).join(" ");
  const nextId = result.slice(index+replacement.length).find(c=>c.sourceId!==first.sourceId)?.sourceId;
  return result.map(c => c.sourceId===first.sourceId ? {...c, contextText} :
    c.sourceId===nextId ? {...c,previousText:contextText} : c);
}

export function issues(cues, translations, glossary = []) {
  const mismatch = glossaryCheck(glossary);
  const out = [];
  let latest = 0;
  for (const [i,c] of cues.entries()) {
    const t = translations[c.id]?.trim();
    if (c.startMs < latest) out.push([i,"overlap"]);
    latest = Math.max(latest,c.endMs);
    if (t && mismatch(c.text,t)) out.push([i,"mismatch"]);
    if (!t) out.push([i,"missing"]);
    else if (i && translations[cues[i-1].id]?.trim()===t && cues[i-1].text!==c.text) {
      out.push([i,"duplicate"]);
    }
  }
  return out;
}

// Filtered rows carry original indices. Jump between page starts, including
// a partial final page, without changing the indices used for timing or export.
export function cuePage(rows, activeIndex) {
  const size = 200;
  const position = Math.max(0, rows.findIndex(row => row.index === activeIndex));
  const start = Math.floor(position / size) * size;
  const end = Math.min(start + size, rows.length);
  return { start, end, previous: rows[start - size]?.index, next: rows[end]?.index };
}
