import { zipSync, strToU8 } from "fflate";
import { parseSrt, tidyCues } from "./srt-core.mjs";
import { renderSubtitle, readSubtitle } from "./formats.mjs";
import { estimateTokens } from "./quality.mjs";
import { recall, remember } from "./edit.mjs";

export async function prepareFiles(files, encoding, settings, tooLarge) {
  const jobs=[];
  for(const file of files) {
    try {
      const text=await readSubtitle(file,encoding,tooLarge);
      const cues=tidyCues(parseSrt(text),settings);
      jobs.push({name:file.name, cues, translations:{}, error:""});
    } catch (error) {
      jobs.push({name:file.name,cues:[],translations:{},error:error.message});
    }
  }
  return jobs;
}

export function batchEstimate(jobs, instructions) {
  return jobs.reduce((total,job)=>{
    const count=estimateTokens(job.cues.filter(cue=>!job.translations[cue.id]),instructions);
    return {input:total.input+count.input,output:total.output+count.output};
  },{input:0,output:0});
}

export async function runJobs(jobs,memory,translate,signal,progress) {
  for (const [index,job] of jobs.entries()) {
    signal.throwIfAborted();
    if (!job.cues.length) continue;
    job.error="";
    if (memory) Object.assign(job.translations,recall(memory,job.cues,job.translations));
    const pending=job.cues.filter(c=>!job.translations[c.id]);
    progress(index);
    try {
      if (pending.length) await translate(pending, received=>{
        Object.assign(job.translations,received);
        progress(index);
      });
      if (memory) memory=remember(memory,job.cues,job.translations);
    } catch (error) {
      if (signal.aborted) throw error;
      job.error=error.message;
      if (error.terminal) throw error;
    } finally {progress(index);}
  }
}

export function pack(jobs,format,options,style) {
  const files={};
  for (const [i,job] of jobs.entries()) {
    if (!job.cues.length || (options.content!=="source" && job.cues.some(c=>!job.translations[c.id]))) continue;
    const name=job.name.replace(/\.[^.]+$/,"").replace(/[\\/:*?"<>|]/g,"-");
    const filename=String(i+1).padStart(3,"0")+"-"+name+"."+format;
    files[filename]=strToU8(renderSubtitle(format,job.cues,job.translations,options,style));
  }
  if (!Object.keys(files).length) return null;
  return new Blob([zipSync(files,{level:0})],{type:"application/zip"});
}
