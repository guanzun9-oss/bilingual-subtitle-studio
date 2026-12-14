import { BATCH_SIZE } from "./translation-queue.mjs";

// One-based cue numbers. Reject the entire selection on a typo.
export function selectCues(cues, range) {
  const selected = new Set();
  for (const segment of range.split(/[,，]/)) {
    const match = segment.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/);
    if (!match) return [];
    const start = Number(match[1]);
    const end = Number(match[2] ?? match[1]);
    if (start < 1 || end > cues.length || end < start) return [];
    for (let i = start; i <= end; i++) selected.add(i - 1);
  }
  return cues.filter((_, i) => selected.has(i));
}

export function analysisGroups(cues) {
  const groups = [];
  // Keep each request within the route's text limits, including long source cues.
  const parts = cues.map(cue => cue.text).join("\n").match(/[\s\S]{1,1000}/gu) ?? [];
  for (let i = 0; i < parts.length; i += 6) {
    groups.push(parts.slice(i, i + 6).map((text, index) => ({ id: String(index), text })).filter(item => item.text.trim()));
  }
  return groups.filter(group => group.length);
}

// Heuristic only: include the prompt, metadata and repeated context per batch.
export function estimateTokens(cues, instructions) {
  const tokens = text => Math.ceil(text.replace(/[^\x00-\x7F]/gu, "xxxx").length / 4);
  const batches = Math.ceil(cues.length / BATCH_SIZE);
  const source = cues.reduce((sum, cue) => sum + tokens(cue.text), 0);
  return {
    input: (300 + tokens(instructions)) * batches + source + cues.length * 22,
    output: Math.ceil(source * 1.3) + cues.length * 9,
  };
}

export function estimatePrice({ input, output }, rates) {
  if (!rates || !rates.every(value => value.trim() && Number.isFinite(+value) && +value >= 0)) return null;
  return (input * rates[0] + output * rates[1]) / 1e6;
}
