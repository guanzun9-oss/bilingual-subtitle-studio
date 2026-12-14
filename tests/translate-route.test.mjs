import assert from "node:assert/strict";
import { test } from "node:test";
import { completion, fetchWorker, mockUpstream, translationRequest } from "./helpers/worker.mjs";

// Behaviour of /api/translate in the production Worker, with DeepSeek mocked.

async function translate(body) {
  const response = await fetchWorker(translationRequest({ apiKey: "fixture-key", ...body }));
  return { status: response.status, body: await response.json() };
}

test("sends compact items and shares one context between pieces of the same cue", async () => {
  let sent;
  mockUpstream(async (request) => {
    sent = JSON.parse((await request.json()).messages[1].content);
    return completion({ translations: { s0: "当我们开始时，", s1: "我们以为很难。", s2: "好的。" } });
  });
  const context = "When we started, we thought it was hard.";
  const { status, body } = await translate({
    items: [
      { id: "cue-1-1", text: "When we started,", context, maxChineseChars: 16 },
      { id: "cue-1-2", text: "we thought it was hard.", context, maxChineseChars: 16 },
      { id: "cue-2-1", text: "OK." },
    ],
  });

  assert.equal(status, 200);
  assert.deepEqual(body.translations, { "cue-1-1": "当我们开始时，", "cue-1-2": "我们以为很难。", "cue-2-1": "好的。" });
  assert.deepEqual(sent.c, [context]);
  assert.deepEqual(sent.s.map((item) => [item.id, item.c, item.m]), [["s0", 0, 16], ["s1", 0, 16], ["s2", undefined, 32]]);
});

test("accepts JSON wrapped in a Markdown fence or surrounded by text", async () => {
  for (const content of [
    "```json\n{\"translations\":{\"s0\":\"你好。\"}}\n```",
    "好的，结果如下：{\"translations\":{\"s0\":\"你好。\"}} 以上。",
    "{\"translations\":[{\"id\":\"s0\",\"text\":\"你好。\"}]}",
  ]) {
    mockUpstream(async () => completion(content));
    const { status, body } = await translate({ items: [{ id: "cue", text: "Hello." }] });
    assert.equal(status, 200, content);
    assert.deepEqual(body.translations, { cue: "你好。" });
  }
});

test("asks again only for items the model left out", async () => {
  const requested = [];
  mockUpstream(async (request) => {
    const items = JSON.parse((await request.json()).messages[1].content).s;
    requested.push(items.map((item) => item.t));
    return completion({ translations: { s0: `译：${items[0].t}` } });
  });
  const { status, body } = await translate({
    items: [{ id: "a", text: "One." }, { id: "b", text: "Two." }, { id: "c", text: "Three." }],
  });

  assert.equal(status, 200);
  assert.deepEqual(requested, [["One.", "Two.", "Three."], ["Two.", "Three."], ["Three."]]);
  assert.deepEqual(body.translations, { a: "译：One.", b: "译：Two.", c: "译：Three." });
});

test("ignores IDs and empty text the model invented", async () => {
  mockUpstream(async () => completion({ translations: { s0: "  ", s9: "多余", s1: "第二条" } }));
  const { status, body } = await translate({ items: [{ id: "a", text: "One." }, { id: "b", text: "Two." }] });
  // "a" never comes back, so the batch fails with what it has and the
  // browser queue retries or splits it.
  assert.equal(status, 502);
  assert.deepEqual(body.translations, { b: "第二条" });
  assert.equal(body.error, "翻译结果格式异常。");
});

test("retries malformed output before giving up", async () => {
  let calls = 0;
  mockUpstream(async () => {
    calls += 1;
    return calls === 1 ? completion("not json at all") : completion({ translations: { s0: "你好。" } });
  });
  const { status, body } = await translate({ items: [{ id: "cue", text: "Hello." }] });
  assert.equal(status, 200);
  assert.deepEqual(body.translations, { cue: "你好。" });
  assert.equal(calls, 2);
});

test("reports rate limits as 429 after retrying", async () => {
  const upstream = mockUpstream(async () => Response.json({ error: { message: "rate limited" } }, { status: 429 }));
  const { status, body } = await translate({ items: [{ id: "cue", text: "Hello." }] });
  assert.equal(status, 429);
  assert.match(body.error, /请求过于频繁或余额不足/);
  assert.equal(upstream.mock.callCount(), 3);
});

test("passes on the provider's message when it keeps failing", async () => {
  const upstream = mockUpstream(async () => Response.json({ error: { message: "upstream overloaded" } }, { status: 503 }));
  const { status, body } = await translate({ items: [{ id: "cue", text: "Hello." }] });
  assert.equal(status, 502);
  assert.equal(body.error, "upstream overloaded");
  assert.deepEqual(body.translations, {});
  assert.equal(upstream.mock.callCount(), 3);
});

test("only allows the supported models", async () => {
  const models = [];
  mockUpstream(async (request) => {
    models.push((await request.json()).model);
    return completion({ translations: { s0: "你好。" } });
  });
  await translate({ model: "deepseek-v4-pro", items: [{ id: "cue", text: "Hello." }] });
  await translate({ model: "gpt-5", items: [{ id: "cue", text: "Hello." }] });
  assert.deepEqual(models, ["deepseek-v4-pro", "deepseek-v4-flash"]);
});

test("rejects length targets outside the supported range", async () => {
  mockUpstream(() => {
    throw new Error("Invalid input must not trigger an upstream request");
  });
  for (const maxChars of [7, 101, 12.5]) {
    const { status } = await translate({ items: [{ id: "cue", text: "Hello.", maxChars }] });
    assert.equal(status, 400, String(maxChars));
  }
  // The older field name from Chinese-only versions is still checked.
  const { status } = await translate({ items: [{ id: "cue", text: "Hello.", maxChineseChars: 7 }] });
  assert.equal(status, 400);
});

test("adds the previous cue only where the batch does not already show it", async () => {
  let sent;
  mockUpstream(async (request) => {
    sent = JSON.parse((await request.json()).messages[1].content);
    return completion({ translations: { s0: "一", s1: "二", s2: "三" } });
  });
  await translate({
    items: [
      // Starts mid-film: the previous cue is not in this batch.
      { id: "cue-5-1", text: "project, it was hard.", context: "project, it was hard. Then easier.", before: "When we started this" },
      { id: "cue-5-2", text: "Then easier.", context: "project, it was hard. Then easier.", before: "When we started this" },
      // Its previous cue is the one above, which the model already sees.
      { id: "cue-6-1", text: "Good.", before: "project, it was hard. Then easier." },
    ],
  });

  assert.deepEqual(sent.c, ["project, it was hard. Then easier.", "When we started this"]);
  assert.deepEqual(sent.s.map((item) => item.b), [1, undefined, undefined]);
});

test("sends only the glossary terms used in the batch", async () => {
  const payloads = [];
  mockUpstream(async (request) => {
    payloads.push(JSON.parse((await request.json()).messages[1].content));
    return completion({ translations: { s0: "赞恩来了。" } });
  });
  const glossary = [["Zane", "赞恩"], ["Mars", "火星"]];
  await translate({ glossary, items: [{ id: "a", text: "Zane is here." }] });
  await translate({ glossary, items: [{ id: "a", text: "Nobody is here." }] });

  assert.deepEqual(payloads[0].g, { Zane: "赞恩" });
  assert.equal("g" in payloads[1], false);
});

test("rejects a malformed glossary without contacting the provider", async () => {
  mockUpstream(() => {
    throw new Error("Invalid input must not trigger an upstream request");
  });
  for (const glossary of ["Zane = 赞恩", [["Zane"]], [["Zane", 1]], [["", "空"]], Array.from({ length: 101 }, (_, i) => [`T${i}`, "词"])]) {
    const { status, body } = await translate({ glossary, items: [{ id: "a", text: "Hi." }] });
    assert.equal(status, 400);
    assert.match(body.error, /译名表/);
  }
});

test("review carries style, context and draft, accounting for repair calls", async () => {
  let n = 0;
  mockUpstream(async request => {
    const {messages} = await request.json();
    const input = JSON.parse(messages[1].content);
    assert.match(messages[0].content, /Proofread/);
    assert.equal(input.style, "film");
    assert.equal(input.background, "siblings");
    assert.equal(input.s[0].draft, ["甲", "乙"][n++]);
    return Response.json({
      usage: {prompt_tokens: 100, completion_tokens: 20},
      choices: [{message: {content: '{"translations":{"s0":"好"}}'}}],
    });
  });
  const {body} = await translate({items: [{id:"a",text:"Yes"}, {id:"b",text:"Sure"}],
    includeUsage:true, style:"film", background:"siblings", drafts:{a:"甲", b:"乙"}, review:true});
  assert.deepEqual(body.usage, {input:200,output:40,calls:2,reported:2});
  assert.deepEqual(body.translations, {a:"好",b:"好"});
});

test("analysis returns only summary and terms and limits context", async () => {
  const items = [{id:"a",text:"Hi Jane"}];
  const handler = mockUpstream(async () => completion({translations:{summary:"问候",terms:"Jane = 简",extra:"ignored"}}));
  const {body} = await translate({analyze:true, items});
  assert.deepEqual(body.translations, {summary:"问候",terms:"Jane = 简"});
  assert.equal((await translate({items, background:"x".repeat(1501)})).status,400);
  assert.equal(handler.mock.callCount(),1);
});

test("sponsored requests disable both layers of upstream retries", async () => {
  const calls = mockUpstream(async () => completion("broken"));
  const {status} = await translate({singlePass:true,items:[{id:"a",text:"Hi"}]});
  assert.equal(status,502);
  assert.equal(calls.mock.callCount(),1);
});

test("the site provides no sponsored credit without explicit configuration", async () => {
  const upstream=mockUpstream(()=>assert.fail("no sponsor"));
  const info=await fetchWorker(new Request("http://localhost/api/sponsor"));
  assert.equal((await info.json()).enabled,false);
  const res=await fetchWorker(new Request("http://localhost/api/sponsored",{method:"POST",body:"{}"}));
  assert.equal(res.status,403);
  assert.equal(upstream.mock.callCount(),0);
});
