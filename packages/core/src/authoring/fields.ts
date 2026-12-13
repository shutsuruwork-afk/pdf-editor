import type { AuthorIssue, AuthorModel, AuthorOperation, AuthorMatch } from "./types";
import { copy, id, keys, need, text } from "./validate";

type Field = "text" | "hidden" | "formula" | "folio";
type Visit = (owner: string, field: Field, value: string, key: string) => string;
const token=/(\{(?:page|pages|title)\})/g;

/** One vocabulary for find, replace and removal checks. Never match across
 * cells or items, or rewrite the template language as if it were prose. */
function walk(m: AuthorModel, visit: Visit, scope?: string): void {
  const on = (k: string) => !scope || k===scope;
  if (m.title!==undefined && on("@title")) {
    const shown = [m.paper?.header,m.paper?.footer].some(s=>s?.includes("{title}"));
    const t=visit("@title",shown?"text":"hidden",m.title,"");
    if (t.trim()) m.title=t;
    else delete m.title;
  }
  for (const key of ["header","footer"] as const) {
    const pattern=m.paper?.[key];
    if (pattern===undefined || !m.paper || !on("@"+key)) continue;
    const t=pattern.split(token).map((v,i)=>i%2?v:visit("@"+key,"folio",v,String(i))).join("");
    need(JSON.stringify(t.match(token))===JSON.stringify(pattern.match(token)),
      "繰り返し欄の変数が変わります。","template","paper でヘッダー・フッターを指定してください。");
    if (t.trim()) m.paper[key]=t;
    else delete m.paper[key];
  }
  for (const b of m.blocks) {
    if (!on(b.id)) continue;
    const name=b.id;
    switch (b.kind) {
      case "paragraph": case "heading": b.text=visit(name,"text",b.text,"");break;
      case "list": for (const [i,v] of b.items.entries()) b.items[i]=visit(name,"text",v,String(i));break;
      case "equation": b.latex=visit(name,"formula",b.latex,"");break;
      case "image": b.alt=visit(name,"hidden",b.alt,"");break;
      case "shape": if (b.label!==undefined) {
        const label=visit(name,"hidden",b.label,"");
        if (label.trim()) b.label=label;
        else delete b.label;
      }
      break;
      case "table":
        for (const c of b.columns) c.label=visit(name,"text",c.label,c.id);
        for (const r of b.rows) for (const [c,v] of Object.entries(r.cells)) {
          const s=String(v), t=visit(name,"text",s,r.id+"/"+c);
          if (t!==s) r.cells[c]=t;
        }
        break;
    }
  }
}

export function matches(model: AuthorModel, query: string): Map<string,AuthorMatch> {
  // Search and replace traverse exactly the same fields, so a hit in a cell,
  // hidden label or folio can be distinguished before overwriting it.
  text(query,8192);
  const hits=new Map<string,AuthorMatch>();
  walk(copy(model),(id,field,s,key)=>{
    let offset=s.indexOf(query);
    if (offset<0) return s;
    let hit=hits.get(id);
    if (!hit) {
      const end=offset+query.length;
      const left=s.slice(Math.max(0,offset-12),offset).replace(/^[\uDC00-\uDFFF]/u,"");
      const right=s.slice(end,end+34).replace(/[\uD800-\uDBFF]$/u,"");
      const pattern=field==="folio" ? (id==="@header"?model.paper?.header:model.paper?.footer) : undefined;
      const start=pattern?.split(token).slice(0,Number(key)).join("").length ?? 0;
      hit={id,field,key,count:0,offset:start+offset,length:query.length,
        left:(offset>left.length?"…":"")+left,right:right+(s.length>end+right.length?"…":"")};
      hits.set(id,hit);
    }
    while (offset>=0) { hit.count++; offset=s.indexOf(query,offset+query.length); }
    return s;
  });
  return hits;
}

export function replace(m: AuthorModel, op: Extract<AuthorOperation,{op:"replace"}>): void {
  keys(op,"op id find with all");
  text(op.find,8192);text(op.with,8192,true);
  if (op.all!==undefined) need(typeof op.all==="boolean","all は真偽値です。");
  if (op.id!==undefined && !["@header","@footer","@title"].includes(op.id)) {
    id(op.id);
    need(m.blocks.some(b=>b.id===op.id),"要素がありません。","missing");
  }
  let count=0, added=0;
  walk(m,(_owner,_kind,s)=>{
    if (!s.includes(op.find)) return s;
    const parts=s.split(op.find), n=parts.length-1;
    count+=n;
    added+=n*op.with.length;
    need(added<=1_000_000,"置き換え後の文が長すぎます。","limit");
    return parts.join(op.with);
  },op.id);
  need(count,"置き換える語がありません。","missing","表記と対象の名前を確認してください。");
  need(count===1 || op.all,count+"か所が該当します。","ambiguous","名前で対象を絞るか、全件なら all: true を付けてください。");
}

function names(m: AuthorModel, check: (s:string)=>void): void {
  if (m.language) check(m.language);
  for (const [name,s] of Object.entries(m.styles??{})) {
    check(name);
    if (s.font) check(s.font);
  }
  for (const b of m.blocks) {
    check(b.id);
    if (b.kind==="image") check(b.asset);
    if (b.kind==="table") {
      for (const c of b.columns) check(c.id);
      for (const r of b.rows) check(r.id);
    }
  }
}

function values(m: AuthorModel): Map<string,string> {
  const out=new Map<string,string>();
  walk(m,(owner,_kind,s,key)=>{out.set(owner+"/"+key,s);return s;});
  return out;
}

/** Rebuilding from the current source removes old streams, outlines, etc.
 * It does not by itself remove a second copy someone put in an Alt, title or
 * row identifier. Clean non-rendered descriptions, tell the user about visible
 * occurrences, refuse an unsafe change to a live reference or a formula.
 * This is text hygiene, not an OCR/redaction guarantee about image pixels. */
export function protect(old: AuthorModel, result: AuthorModel, ops: AuthorOperation[], report: AuthorIssue[]): void {
  const previous=values(copy(old)), current=values(result);
  const visibleTitle=(m:AuthorModel)=>[m.paper?.header,m.paper?.footer].some(s=>s?.includes("{title}"));
  const removed=new Map<string,string>();
  const add=(from:string,to:string)=>{
    if (!from.trim() || to.includes(from)) return;
    // Two different replacements for the same string cannot justify guessing.
    removed.set(from,removed.has(from) && removed.get(from)!==to ? "" : to);
  };
  // Removing the last {title} also removes that text from view. An
  // unchanged title must not survive solely as invisible private data.
  if (old.title && old.title===result.title && visibleTitle(old) && !visibleTitle(result)) add(old.title,"");
  for (const op of ops) if (op.op==="replace") add(op.find,op.with);
  for (const [k,s] of previous) {
    const t=current.get(k)??"";
    if (!s || s===t || t.includes(s)) continue;
    add(s,t);
    if (t) {
      let start=0,end=0;
      while (start<Math.min(s.length,t.length) && s[start]===t[start]) start++;
      while (end<Math.min(s.length,t.length)-start && s[s.length-1-end]===t[t.length-1-end]) end++;
      const part=s.slice(start,s.length-end);
      if (part.trim().length>=2 && !/[\p{Cs}]/u.test(part)) add(part,t.slice(start,t.length-end));
    }
  }
  if (!removed.size) return;

  const buckets=new Map<string,string[]>();
  for (const s of removed.keys()) {
    const key=s.slice(0,Math.min(3,s.length));
    let list=buckets.get(key);
    if (!list) buckets.set(key,list=[]);
    list.push(s);
  }
  for (const list of buckets.values()) list.sort((a,b)=>b.length-a.length);
  let work=0, added=0;
  const latin=(c:string|undefined)=>!!c && /[\p{Script=Latin}\p{N}]/u.test(c);
  const letters=(c:string|undefined)=>!!c && /[\p{L}\p{N}]/u.test(c);
  const scan=(s:string, change=false, reference=false)=>{
    if (!s) return {hit:false,text:s};
    if (removed.has(s)) return {hit:true,text:removed.get(s)!};
    let i=0, start=0, out="";
    seek: while (i<s.length) {
      for (let size=Math.min(3,s.length-i);size>0;size--) {
        const candidates=buckets.get(s.slice(i,i+size));
        if (!candidates) continue;
        for (const v of candidates) {
          need((work+=v.length)<24_000_000,"照合する候補が多すぎます。","limit","変更を小分けにしてください。");
          if (!s.startsWith(v,i)) continue;
          // '田中' in '田中さんの写真' and a stand-alone 'AB' are meaningful.
          // A digit in part-1 or in 2021, or Jan inside January, is not.
          if (reference && v.length<3 && /^[a-z0-9]+$/i.test(v)) continue;
          const edge=v.length===1 && !latin(v) ? letters : latin;
          if (v.length<6 && ((edge(v[0])&&edge(s[i-1])) || (edge(v.at(-1))&&edge(s[i+v.length])))) continue;
          if (!change) return {hit:true,text:s};
          const next=removed.get(v)!;
          need(out.length+i-start+next.length<=1_000_000,"更新後の説明文が長すぎます。","limit");
          out+=s.slice(start,i)+next;
          i+=v.length;
          start=i;
          continue seek;
        }
      }
      i++;
    }
    return {hit:!!start,text:out+s.slice(start)};
  };
  const shown=new Set<string>(), cleaned=new Set<string>();
  const confirm="同じ変更の中で説明文・参照名・数式を別の内容に直してください。";
  names(result,name=>need(!scan(name,false,true).hit,"消す文字が部品・行・書体などの参照名にも使われています。","hidden-reference",confirm));
  walk(result,(owner,kind,s)=>{
    const r=scan(s,kind==="hidden");
    if (!r.hit) return s;
    if (kind==="text" || kind==="folio") { shown.add(owner);return s; }
    const changed=r.text.trim() ? r.text : result.blocks.some(b=>b.id===owner && b.kind==="image")?"画像":"";
    need(kind!=="formula" && !scan(changed).hit,
      "消す文字が数式の原稿または読み上げ用の情報に残ります。","hidden",confirm,{id:owner});
    need((added+=changed.length)<=1_000_000,"更新後の説明文が長すぎます。","limit");
    cleaned.add(owner);
    return changed;
  });
  for (const owner of shown) report.push({severity:"notice",code:"visible-copy",id:owner,
    message:"消した文字と同じ表記が別の表示箇所にあります。",next:"別の箇所も変えるときは対象を確認し、まとめて変更してください。"});
  for (const owner of cleaned) report.push({severity:"notice",code:"hidden-cleaned",id:owner,
    message:"表示されない文書名・説明にも同じ変更を反映しました。",next:"文書名、図形や画像の説明を確認してください。"});
}
