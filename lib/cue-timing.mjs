// A sorted copy keeps file order intact, even for out-of-order SRT imports.
// Prefix maxima let us stop looking back once no earlier cue can still be active.
export function buildTimeline(cues) {
  const entries = cues.map(({startMs, endMs}, index) => ({ startMs, endMs, index, latestEnd: 0 }));
  entries.sort((a,b) => a.startMs - b.startMs);
  let end = 0;
  for (const entry of entries) {
    end = Math.max(end, entry.endMs);
    entry.latestEnd = end;
  }
  return entries;
}

export function cueAt(entries, timeMs) {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (entries[middle].startMs <= timeMs) low = middle + 1;
    else high = middle;
  }
  for (let i = low - 1; i >= 0 && entries[i].latestEnd > timeMs; i--) {
    if (entries[i].endMs > timeMs) return entries[i].index;
  }
  return -1;
}

// Editing an overlap already present in a file may reduce it, never enlarge it.
export function validTiming(cues, index, startMs, endMs, offsetMs) {
  const cue = cues[index];
  if (!cue || !Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) ||
      startMs + offsetMs < 0 || endMs <= startMs || endMs + offsetMs >= 360000000) return false;
  const previous = cues[index - 1];
  const next = cues[index + 1];
  return (!previous || startMs >= Math.min(previous.endMs, cue.startMs)) &&
    (!next || endMs <= Math.max(next.startMs, cue.endMs));
}

// Key by the original timing as well as the text. Changing how a cue splits
// must not transfer a hand-set boundary to a different piece.
export function timingKey(cue) {
  return JSON.stringify([cue.key, cue.startMs, cue.endMs]);
}

export function applyTimings(cues, overrides) {
  if (!overrides.size) return cues;
  return cues.map(cue => {
    const edited = overrides.get(timingKey(cue));
    if (!edited) return cue;
    return { ...cue, ...edited };
  });
}
