"use client";

import { useState, useRef, useEffect } from "react";
import type { Messages } from "@/lib/i18n";
import { defaultStyle, formats } from "@/lib/formats.mjs";
import { localRecord } from "@/lib/studio-store.mjs";
import { transcribe } from "@/lib/local-ai.mjs";
import { memoryKey } from "@/lib/edit.mjs";

type Tool = Messages["tool"];
type Cue = {id:string; key:string; sourceId:string; text:string};
type Content = "source" | "translation" | "bilingual";
type Style = typeof defaultStyle;

export function ExportOptions({t,style,update,render,complete,hasFile}: {
  t: Tool; style:Style; update:(s:Style)=>void; render:(format:string,content:Content)=>void; complete:boolean; hasFile:boolean;
}) {
  const s=t.suite;
  const [content,setContent]=useState<Content>("source");
  return <div className="tool-grid">
    <label>{s.font}<input value={style.font} maxLength={60} onChange={e=>update({...style,font:e.target.value})}/></label>
    {(["size","outline","margin"] as const).map((key,i)=><label key={key}>{s[key]} · {style[key]}
      <input type="range" min={i===0?16:0} max={[110,10,300][i]} value={style[key]} onChange={e=>update({...style,[key]:Number(e.target.value)})}/>
    </label>)}
    <div className="ass-swatch">
      <input type="color" aria-label="ASS" value={style.color} onChange={e=>update({...style,color:e.target.value})}/>
      <span style={{fontFamily:style.font,fontSize:style.size/2,color:style.color,WebkitTextStroke:style.outline/3+"px black",marginBottom:style.margin/8}}>Aa 字幕</span>
    </div>
    <label>{s.styles}<select value={content} onChange={e=>setContent(e.target.value as Content)}>
      <option value="source">{t.kindSource}</option><option value="translation">{t.kindTranslation}</option>
      <option value="bilingual">{t.kindBilingual}</option>
    </select></label>
    <div className="suite-actions">{formats.map(fmt=><button key={fmt} type="button" disabled={!hasFile || (content!=="source"&&!complete)}
      onClick={()=>render(fmt,content)}>↓ {fmt.toUpperCase()}</button>)}</div>
    <small>ASS · {s.font} / {s.size} / {s.outline} / {s.margin}</small>
  </div>;
}

export function ManualEdit({t,cue,next,translation,nextTranslation,change,undo,redo}:{
  t:Tool;cue:Cue;next?:Cue;translation:string;nextTranslation:string;
  change:(count:number,sources:string[],targets:string[])=>void;undo?:()=>void;redo?:()=>void;
}) {
  const s=t.suite;
  const [source,setSource]=useState<string>(memoryKey(cue.text));
  const [target,setTarget]=useState(translation);
  const parts=source.split("|");
  const pair=target ? target.split("|") : ["",""];
  const split=parts.length===2 && pair.length===2 && parts.every(x=>x.trim()) && (!target || pair.every(x=>x.trim()));
  const join=next && next.sourceId===cue.sourceId && Boolean(target.trim())===Boolean(nextTranslation.trim());
  return <div className="manual">
    <label>{t.kindSource}<textarea rows={2} value={source} onChange={e=>setSource(e.target.value)} dir="auto"/></label>
    <label>{t.kindTranslation}<textarea rows={2} value={target} onChange={e=>setTarget(e.target.value)} dir="auto"/></label>
    <div className="suite-actions">
      <button disabled={!source.trim()||source.includes("|")||target.includes("|")} onClick={()=>change(1,[source],[target])}>{s.save}</button>
      <button disabled={!split} onClick={()=>change(1,parts,pair)}>{s.split}</button>
      <button disabled={!join || source.includes("|") || target.includes("|")} onClick={()=>next && change(2,[source+" "+memoryKey(next.text)],[(target+" "+nextTranslation).trim()])}>{s.merge}</button>
      <button onClick={undo} disabled={!undo}>{s.undoLayout}</button>
      <button onClick={redo} disabled={!redo}>{s.redoLayout}</button>
      <small>{s.splitHint} <kbd>|</kbd> · {t.kindSource} + {t.kindTranslation}</small>
    </div>
  </div>;
}

export function ProjectList({t,name,save,open}: {t:Tool;name:string;save:(id:string)=>Promise<void>;open:(id:string)=>Promise<void>}) {
  const [ids,setIds]=useState<string[]>([]);
  const [error,setError]=useState(false);
  const refresh=()=>localRecord("projects","list",null,null).then(keys=>setIds((keys as string[]).reverse())).catch(()=>setError(true));
  useEffect(()=>{void refresh();},[]);
  async function run(action:()=>Promise<unknown>) {
    setError(false);
    try { await action(); await refresh(); } catch {setError(true);}
  }
  return <div className="project-list">
    <button disabled={!name} onClick={()=>run(()=>save(Date.now()+" · "+name))}>＋ {t.suite.save}</button>
    {error && <span role="alert">{t.suite.error}</span>}
    {ids.map(id=><div key={id} className="suite-actions">
      <bdi>{id.slice(id.indexOf(" · ")+3)}</bdi>
      <small>{new Date(Number(id.split(" · ")[0])).toLocaleString()}</small>
      <button onClick={()=>run(()=>open(id))}>{t.suite.open}</button>
      <button onClick={()=>{if(confirm(t.remove+" · "+id.slice(16)+"?")) void run(()=>localRecord("projects","delete",id,null));}}>{t.remove}</button>
    </div>)}
  </div>;
}

export function WhisperImport({t,onRead}:{t:Tool;onRead:(text:string,name:string)=>void}) {
  const [file,setFile]=useState<File>();
  const [status,setStatus]=useState("");
  const operation=useRef<AbortController|null>(null);
  useEffect(()=>()=>operation.current?.abort(),[]);
  async function run() {
    if (!file) return;
    const controller=new AbortController();
    operation.current=controller;
    setStatus("…");
    try {
      const text=await transcribe(file,controller.signal);
      if (!controller.signal.aborted) onRead(text,file.name.replace(/\.[^.]+$/,"")+".srt");
      setStatus("");
    } catch {setStatus(controller.signal.aborted?"":t.suite.error);}
    finally {operation.current=null;}
  }
  return <div className="suite-actions">
    <strong>{t.suite.whisper}</strong>
    <small>{t.suite.local} · whisper.cpp · 127.0.0.1:8080/inference</small>
    <input type="file" accept="audio/*,video/*" aria-label={t.suite.whisper} disabled={status==="…"} onChange={e=>setFile(e.target.files?.[0])}/>
    <button type="button" disabled={!file} onClick={()=>operation.current ? operation.current.abort() : void run()}>{status==="…"?t.pause:t.suite.shift}</button>
    <span role="status">{status}</span>
  </div>;
}

type InstallPrompt = Event & {prompt:()=>Promise<void>};
export function OfflineTools({t}:{t:Tool}) {
  useEffect(()=>{
    if (location.host!=="127.0.0.1:38647") return;
    const ping=()=>fetch("/desktop/alive",{cache:"no-store"}).catch(()=>{});
    void ping();
    const interval=setInterval(ping,30000);
    return ()=>clearInterval(interval);
  },[]);
  const [install,setInstall]=useState<InstallPrompt>();
  const [state,setState]=useState("");
  useEffect(()=>{
    const ready=(e:Event)=>{ e.preventDefault(); setInstall(e as InstallPrompt); };
    window.addEventListener("beforeinstallprompt",ready);
    return ()=>window.removeEventListener("beforeinstallprompt",ready);
  },[]);
  async function download() {
    setState("…");
    try {
      if (!("serviceWorker" in navigator)) throw new Error();
      await navigator.serviceWorker.register("/cuewise-sw.js");
      await navigator.serviceWorker.ready;
      const cache=await caches.open("cuewise-shell-v1");
      const paths=performance.getEntriesByType("resource").map(entry=>new URL(entry.name))
        .filter(url=>url.origin===location.origin && url.pathname.startsWith("/_next/static/")).map(url=>url.href);
      await cache.addAll([...new Set([...paths,"/app192.png","/app512.png","/manifest.webmanifest","/favicon.svg"])]);
      const response=await fetch(location.pathname,{headers:{Accept:"text/html"}});
      if (!response.ok || !response.headers.get("content-type")?.includes("text/html")) throw new Error();
      await cache.put("/",response.clone());
      await cache.put(location.pathname,response);
      setState("✓ "+t.suite.offline);
    } catch {setState(t.suite.error);}
  }
  return <div className="suite-actions">
    <button type="button" onClick={download} disabled={state==="…"}>↓ PWA · {t.suite.offline}</button>
    {install && <button type="button" onClick={()=>{void install.prompt();setInstall(undefined);}}>{t.suite.desktop}</button>}
    <small>{t.suite.desktop} · {t.suite.browser}</small><span role="status">{state}</span>
  </div>;
}
