import {test} from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";
import {unzipSync,strFromU8} from "fflate";
import {renderSubtitle,asSrt,decodeSubtitle,defaultStyle} from "../lib/formats.mjs";
import {parseSrt,tidyCues,splitAtNaturalBreaks} from "../lib/srt-core.mjs";
import {remember,recall,spliceCues,issues,cuePage} from "../lib/edit.mjs";
import {runJobs,pack,prepareFiles,batchEstimate} from "../lib/batch.mjs";
import {sponsored,reserveSQL} from "../worker/sponsored.mjs";
import {requestAI,wave} from "../lib/local-ai.mjs";

const source="1\n00:00:01,000 --> 00:00:03,000\nHi, there!\n\n2\n00:00:04,000 --> 00:00:05,000\nYes.";
const cues=tidyCues(parseSrt(source));
const translations=Object.fromEntries(cues.map((cue,i)=>[cue.id,["你好","是的"][i]]));
test("imports UTF-16 and legacy text with synthetic TXT timings",()=>{
  assert.equal(decodeSubtitle(Buffer.from("\uFEFF字幕","utf16le")),"字幕");
  assert.equal(decodeSubtitle(Uint8Array.from([0xd6,0xd0])),"中");
  assert.equal(parseSrt(asSrt("A\n\nB","x.txt"))[1].startMs,3000);
});
test("VTT with identifiers, short times, notes and settings",()=>{
  const text="WEBVTT\n\nNOTE note\n\ntitle\n00:01.050 --> 00:05.000 align:center\n<b>Hello</b> &amp; bye";
  const [cue]=parseSrt(asSrt(text,"movie.vtt"));
  assert.equal(cue.startMs,1050);
  assert.equal(cue.text,"Hello & bye");
});
test("bilingual ASS and VTT preserve order and times including global offset",()=>{
  for(const format of ["ass","vtt"]) {
    const text=renderSubtitle(format,cues,translations,{order:"translation-first",timeOffsetMs:120},{...defaultStyle,color:"#12ab34",font:"Example"});
    if(format==="ass") assert.match(text,/Example,48,&H0034AB12/);
    const imported=parseSrt(asSrt(text,"a."+format));
    assert.equal(imported[0].text,"你好 Hi, there!");
    assert.equal(imported[1].endMs,5120);
  }
});
test("manual segments cannot cross source boundaries, time and text survive edits",()=>{
  assert.equal(spliceCues(cues,0,2,["join"],"x",42,"en"),null);
  const split=spliceCues(cues,0,1,["Hi,","there!"],"m",42,"en");
  assert.equal(split[0].endMs,split[1].startMs);
  const join=spliceCues(split,0,2,["Hi, there!"],"n",42,"en");
  assert.equal(join[0].endMs,cues[0].endMs);
  assert.equal(join[1].id,cues[1].id);
  assert.deepEqual(issues([{...cues[0],endMs:4500},cues[1]],{}),[[0,"missing"],[1,"overlap"],[1,"missing"]]);
  assert.deepEqual(issues(cues,{"cue-1-1":"a","cue-2-1":"a"}),[[1,"duplicate"]]);
});
test("no single short tail when a natural earlier split fits",()=>{
  const parts=splitAtNaturalBreaks("Today I went outside with some friends today.",40);
  assert.ok(parts.at(-1).includes(" "));
});
test("memory excludes ambiguous entries and never overwrites hand edits",()=>{
  const memory=remember([],cues,translations);
  assert.deepEqual(recall(memory,cues,{"cue-1-1":"manual"}),{"cue-2-1":"是的"});
  assert.equal(remember(memory,cues,{"cue-1-1":"different"}).size,1);
});
test("batch skips invalid files, reuses previous translations and archives unique output names",async()=>{
  const jobs=await prepareFiles([new File([source],"item.srt"),new File([source],"item.srt"),new File(["bad"],"bad.ass")],"auto",{},"large");
  let calls=0;
  await runJobs(jobs,new Map(),async(_,append)=>{calls++;append(translations);},new AbortController().signal,()=>{});
  assert.equal(calls,1);
  assert.ok(jobs[2].error);
  assert.equal(batchEstimate(jobs,"").input,0);
  const archive=unzipSync(new Uint8Array(await pack(jobs,"srt",{content:"bilingual"}).arrayBuffer()));
  assert.equal(Object.keys(archive).length,2);
  assert.match(strFromU8(archive["002-item.srt"]),/你好/);
});
test("session with only a partial translation resumes missing work",async()=>{
  const jobs=[{cues,translations:{"cue-1-1":"done"}}];
  await runJobs(jobs,null,async(pending,add)=>{
    assert.equal(pending.length,1);
    add({"cue-2-1":"final"});
  },new AbortController().signal,()=>{});
  assert.equal(jobs[0].translations["cue-1-1"],"done");
});
test("local model requests never forward cloud keys, and Whisper sound is PCM",async t=>{
  const stub=t.mock.method(globalThis,"fetch",async(url,options)=>{
    assert.match(url,/^http:\/\/127\.0\.0\.1:(11434|1234)\//);
    assert.ok(!JSON.stringify(options).includes("private-key"));
    return Response.json({choices:[{message:{content:'{"translations":{"a":"你好"}}'}}]});
  });
  for (const engine of ["ollama","lmstudio"]) {
    const response=await requestAI(engine,{apiKey:"private-key",items:[{id:"a",text:"Hi"}]});
    assert.equal((await response.json()).translations.a,"你好");
  }
  assert.equal(stub.mock.callCount(),2);
  const audio=Buffer.from(await wave(new Float32Array([0,0.5,-1])).arrayBuffer());
  assert.equal(audio.readUInt32LE(24),16000);
  assert.equal(audio.readUInt32LE(40),6);
});
test("sponsored translation fails closed and enforces site and per-client daily calls",async()=>{
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../worker/quota.sql",import.meta.url),"utf8"));
  const insert=db.prepare(reserveSQL);
  const reserve=(day,client)=>insert.run({"?1":day,"?2":client,"?3":3,"?4":2}).changes;
  assert.deepEqual(["a","a","a","b","c"].map(key=>reserve("one",key)),[1,1,0,1,0]);
  assert.equal(reserve("two","a"),1);
  db.close();
  const call=()=>new Request("https://example.com/api/sponsored",{method:"POST",headers:{origin:"https://example.com","content-type":"application/json","content-length":"18","cf-connecting-ip":"127.0.0.1"},body:'{"items":[{}]}'});
  assert.equal((await sponsored(call(),{},()=>assert.fail())).status,403);
  const env={QUOTA:{prepare:()=>({bind:()=>({run:()=>({meta:{changes:1}})})})},QUOTA_SALT:"salt",SITE_KEY:"fixed",SITE_DAILY:2,CLIENT_DAILY:1};
  const result=await sponsored(call(),env,async request=>{
    const body=await request.json();
    assert.equal(body.singlePass,true);
    assert.equal(body.provider,"deepseek");
    assert.equal(body.apiKey,"fixed");
    return Response.json({error:"fixed"},{status:401});
  });
  assert.ok(!(await result.text()).includes("fixed"));
  const partial = await sponsored(call(), env, () => Response.json({
    translations: {a: "你好"}, usage: {input: 25}, error: "fixed", debug: "secret",
  }, {status: 502}));
  assert.equal(partial.status, 502);
  assert.deepEqual(await partial.json(), {translations: {a: "你好"}, usage: {input: 25}});
});
test("review highlights mismatched required terms",()=>{
  assert.deepEqual(issues(cues,translations,[["there","那里"]]),[[0,"mismatch"]]);
});

test("paging follows the selected cue across sparse filters and partial pages", () => {
  const rows = Array.from({length:401}, (_,i)=>({index:i*3}));
  assert.deepEqual(cuePage(rows,597),{start:0,end:200,previous:undefined,next:600});
  assert.deepEqual(cuePage(rows,600),{start:200,end:400,previous:0,next:1200});
  assert.deepEqual(cuePage(rows,1200),{start:400,end:401,previous:600,next:undefined});
  assert.equal(cuePage([],0).end,0);
});
