import test from "node:test";
import assert from "node:assert/strict";
import { analysisGroups, selectCues, estimatePrice, estimateTokens } from "../lib/quality.mjs";

test("selection preserves order without duplicates and fails closed", () => {
  const cues = [1, 2, 3, 4, 5];
  assert.deepEqual(selectCues(cues, "5，1,3-5"), [1,3,4,5]);
  for (const invalid of ["1,0", "1-6", "3-2", "1.5", ""]) assert.deepEqual(selectCues(cues, invalid), []);
});

test("analysis keeps Unicode intact within request limits", () => {
  const text = "😊".repeat(13421);
  const groups = analysisGroups([{text}]);
  assert.equal(groups.length, 3);
  assert.ok(groups.flat().every(item => item.text.length <= 2000));
  assert.equal(groups.flat().map(item => item.text).join(""), text);
});

test("pricing requires both input and output rates", () => {
  const count = {input:10000, output:3000};
  assert.equal(estimatePrice(count, ["1",""]), null);
  assert.equal(estimatePrice(count, ["1","2"]), 0.016);
  assert.deepEqual(estimateTokens([], "hi"), {input:0, output:0});
});
