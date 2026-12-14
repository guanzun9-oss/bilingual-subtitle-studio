import { formatTimestamp, serializeSrt, parseSrt } from "./srt-core.mjs";

export const formats = ["srt", "vtt", "ass", "txt"];
export function decodeSubtitle(bytes, encoding = "auto") {
  if (encoding !== "auto") return new TextDecoder(encoding, {fatal:true}).decode(bytes);
  if (bytes[0] === 255 && bytes[1] === 254) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 254 && bytes[1] === 255) return new TextDecoder("utf-16be").decode(bytes);
  try { return new TextDecoder("utf-8", {fatal:true}).decode(bytes); }
  catch { return new TextDecoder("gb18030", {fatal:true}).decode(bytes); }
}

function asBlock(start, end, text) {
  return formatTimestamp(start) + " --> " + formatTimestamp(end) + "\n" + text;
}

function assTime(value) {
  const m = /^(\d{1,2}):(\d\d):(\d\d)\.(\d{1,3})$/.exec(value.trim());
  if (!m) throw new Error("ASS");
  return (+m[1]*3600 + +m[2]*60 + +m[3])*1000 + Number(m[4].padEnd(3,"0"));
}

function readAss(text) {
  let events = false;
  let fields = ["layer","start","end","style","name","marginl","marginr","marginv","effect","text"];
  const blocks = [];
  for (const line of text.split("\n")) {
    if (/^\s*\[/.test(line)) events = /^\s*\[Events\]/i.test(line);
    if (!events) continue;
    if (/^Format:/i.test(line)) fields = line.slice(7).toLowerCase().split(",").map(s=>s.trim());
    if (!/^Dialogue:/i.test(line)) continue;
    const row = line.slice(9).split(",");
    const content = row.slice(fields.indexOf("text")).join(",").replace(/\{[^}]*\}/g,"").replace(/\\[Nnh]/g," ");
    blocks.push(asBlock(assTime(row[fields.indexOf("start")]), assTime(row[fields.indexOf("end")]), content));
  }
  return blocks.join("\n\n");
}

function readVtt(text) {
  return text.split(/\n[ \t]*\n/).flatMap(block => {
    if (/^(WEBVTT|NOTE|STYLE|REGION)\b/.test(block)) return [];
    const lines = block.split("\n");
    const index = lines.findIndex(line => line.includes("-->"));
    if (index < 0) return [];
    const time = lines[index].replace(/(^|\s)(\d{2}:\d{2}\.\d{3})/g, "$100:$2");
    const content = lines.slice(index+1).join(" ").replace(/<[^>]+>/g,"")
      .replaceAll("&lt;","<").replaceAll("&gt;",">").replaceAll("&amp;","&");
    return [time + "\n" + content];
  }).join("\n\n");
}

export function asSrt(input, name) {
  const text = input.replace(/^\uFEFF/,"").replace(/\r\n?/g,"\n").trim();
  switch (name.split(".").pop().toLowerCase()) {
    case "srt": return text;
    case "vtt": return readVtt(text);
    case "ass": case "ssa": return readAss(text);
    case "txt": return text.split("\n").map(s=>s.trim()).filter(Boolean)
      .map((line,i)=>asBlock(i*3000, (i+1)*3000, line)).join("\n\n");
    default: throw new Error("SRT / VTT / ASS / TXT");
  }
}

export async function readSubtitle(file, encoding, tooLarge) {
  if (file.size > 4*1024*1024) throw new Error(tooLarge);
  const text = asSrt(decodeSubtitle(new Uint8Array(await file.arrayBuffer()),encoding),file.name);
  parseSrt(text);
  return text;
}

export const defaultStyle = {font:"Arial", size:48, color:"#ffffff", outline:2, margin:64};
function assStamp(ticks) {
  return formatTimestamp(ticks*10).slice(0,-1).replace(",",".").replace(/^0/,"");
}

export function renderSubtitle(format, cues, translations, options, style = defaultStyle) {
  const srt = serializeSrt(cues, translations, {...options, lineEnding:"\n", includeBom:false});
  if (format === "srt") return "\uFEFF"+srt.replaceAll("\n","\r\n");
  const rows = srt.trimEnd().split("\n\n").map(block=>block.split("\n").slice(1));
  if (format === "txt") return rows.map(([, ...lines])=>lines.join("\n")).join("\n\n")+"\n";
  if (format === "vtt") return "WEBVTT\n\n"+rows.map(([time,...lines])=>time.replaceAll(",",".")+"\n"+
    lines.join("\n").replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;")).join("\n\n")+"\n";
  if (format !== "ass") throw new Error("format");
  const font = style.font.replace(/[,\r\n]/g, " ").trim() || "Arial";
  const color = "&H00"+style.color.slice(1).match(/../g).reverse().join("").toUpperCase();
  const [width,height] = options.frame === "portrait" ? [1080,1920] : [1920,1080];
  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${width}
PlayResY: ${height}
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,${font},${style.size},${color},&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,${style.outline},0,2,48,48,${style.margin},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;
  const offset = Math.round(options.timeOffsetMs || 0);
  return "\uFEFF"+header+rows.map(([, ...lines],i)=>{
    const start = Math.round((cues[i].startMs+offset)/10);
    const end = Math.max(start+1, Math.round((cues[i].endMs+offset)/10));
    const content = lines.map(s=>s.replaceAll("{","｛").replaceAll("}","｝").replace(/\\(?=[Nnh])/g,"＼")).join("\\N");
    return `Dialogue: 0,${assStamp(start)},${assStamp(end)},Default,,0,0,0,,${content}`;
  }).join("\n")+"\n";
}

export function saveFile(data, name) {
  const url = URL.createObjectURL(data instanceof Blob ? data : new Blob([data], {type:"text/plain;charset=utf-8"}));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(()=>URL.revokeObjectURL(url), 5000);
}
