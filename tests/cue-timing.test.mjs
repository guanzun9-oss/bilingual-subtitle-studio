import test from "node:test";
import assert from "node:assert/strict";
import { buildTimeline, cueAt, validTiming, timingKey, applyTimings } from "../lib/cue-timing.mjs";
import { parseSrt, serializeSrt } from "../lib/srt-core.mjs";

const cues = [
  { key: "one", id: "a", text: "Hello.", startMs: 500, endMs: 1800 },
  { key: "two", id: "b", text: "Hi.", startMs: 2200, endMs: 3100 },
];
test("video playback observes gaps, exact boundaries and overlapping imports", () => {
  const timeline = buildTimeline(cues);
  assert.deepEqual([0, 500, 1799, 1800, 2000, 2200, 3100].map(t => cueAt(timeline, t)), [-1,0,0,-1,-1,1,-1]);
  const nested = buildTimeline([{startMs: 900, endMs: 1100}, ...cues]);
  assert.equal(cueAt(nested, 950), 0);
  assert.equal(cueAt(nested, 1120), 1);
  assert.equal(cueAt([], 10), -1);
});
test("timing edits reject inversions, invalid numbers, negative output and new overlaps", () => {
  assert.ok(validTiming(cues, 0, 0, 2200, 0));
  for (const [i, start, end, offset] of [[0,0,2201,0],[1,1799,3000,0],[0,5,5,0],[0,499,1000,-500],[0,NaN,1000,0],[0,0,Infinity,0]]) {
    assert.equal(validTiming(cues,i,start,end,offset), false);
  }
});
test("each export uses the edit plus the global offset exactly once and leaves the source intact", () => {
  const edits = new Map([[timingKey(cues[0]),{startMs: 400,endMs: 1900}]]);
  const adjusted = applyTimings(cues, edits);
  for (const content of ["source","translation","bilingual"]) {
    const srt = serializeSrt(adjusted, {a:"你好。",b:"嗨。"}, {content, timeOffsetMs: -100});
    assert.deepEqual(parseSrt(srt).map(c=>[c.startMs,c.endMs]), [[300,1800],[2100,3000]]);
  }
  assert.equal(cues[0].startMs, 500);
  assert.equal(applyTimings([{...cues[0],startMs: 600}], edits)[0].startMs,600);
});
