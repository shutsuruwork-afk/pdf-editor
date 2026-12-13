// Node 22.15+ already includes a TypeScript loader. Only resolve source imports
// from this checkout. Do not load code, plugins, paths or URLs from the document.
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";

const source = new URL("../src/", import.meta.url).href;
registerHooks({
  resolve(specifier, ctx, next) {
    if (ctx.parentURL?.startsWith(source) && specifier.startsWith(".")) {
      const base = new URL(specifier, ctx.parentURL).href;
      if (base.startsWith(source)) {
        for (const suffix of [".ts", "/index.ts"]) {
          if (existsSync(new URL(base + suffix))) return next(base + suffix, ctx);
        }
      }
    }
    return next(specifier, ctx);
  },
});
const core = await import("../src/index.ts");

import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { render } from "./author-render.mjs";

const usage = {
  run: "node --experimental-transform-types packages/core/scripts/author.mjs",
  local: "保存先は新しいフォルダ。元を上書きしません。JSON/CSV と素材は明示した手元のファイルだけを読みます。",
  commands: [
    "create draft.json NEW_DIR [--rows table=file.csv] [--image alias=file.png]",
    "inspect editable.pdf [ID]", "find editable.pdf QUERY", "copy editable.pdf ID",
    "measure editable.pdf block.json WIDTH_PT",
    "preview editable.pdf batch.json NEW_DIR [--part ID]",
    "apply editable.pdf batch.json NEW_DIR [--rows table=file.csv] [--expect REVIEW_SHA256]",
    "check editable.pdf NEW_DIR [--part ID]", "publish editable.pdf NEW_DIR",
    "infer ordinary.pdf PAGE_NUMBER", "pipe editable.pdf|@blank NEW_DIR",
  ],
  options: ["--font body=file.ttf", "--font alias=file.ttf", "--render", "--accept-warnings"],
  draft: {title:"例",blocks:[{id:"title",kind:"heading",text:"題名"},{id:"intro",kind:"paragraph",text:"本文"}]},
  batch: {base:"inspect の revision",ops:[{op:"update",id:"intro",fields:{text:"新しい本文"}}]},
  detail: "docs/authoring.md",
};
function reject(message, code="usage", next="help または docs/authoring.md を参照してください。") {
  throw {severity:"reject",code,message,next};
}
function value(result) {
  if (!result.ok) throw result.issue;
  return result.value;
}
const digest = data => createHash("sha256").update(data).digest("hex");
function load(path, max=128*1024*1024) {
  const info = statSync(path);
  if (!info.isFile() || info.size>max) reject("通常のファイルを容量上限の範囲で指定してください。","limit");
  return readFileSync(path);
}
function read(path) {
  const b = path==="-" ? readFileSync(0) : load(path,8*1024*1024);
  if (b.length>8*1024*1024) reject("入力が8MiBを超えました。","limit");
  return new TextDecoder("utf-8",{fatal:true}).decode(b);
}
const parse = path => JSON.parse(read(path));

function argumentsFor(args) {
  const input = [], font = new Map(), image = new Map(), rows = new Map();
  const options = { acceptWarnings:false };
  let part, expected, pictures = false;
  for (let i=0;i<args.length;i++) {
    const option=args[i];
    if (!option.startsWith("--")) { input.push(option); continue; }
    if (option==="--render") { pictures=true; continue; }
    if (option==="--accept-warnings") { options.acceptWarnings=true; continue; }
    if (!["--part","--font","--image","--rows","--expect"].includes(option)) reject("未知の指定です: "+option);
    const v = args[++i];
    if (!v) reject("値を指定してください: "+option);
    if (option==="--expect") {
      if (expected!==undefined || !/^[a-f0-9]{64}$/.test(v)) reject("下見の review を1つ指定してください。");
      expected=v;continue;
    }
    if (option==="--part") { part=v; pictures=true; continue; }
    const list = option==="--font" ? font : option==="--image" ? image : rows;
    const cut=v.indexOf("="), name=v.slice(0,cut);
    if (cut<=0 || cut===v.length-1 || list.has(name)) reject("名前=パス の形で、同じ名前は一度だけ指定してください。");
    list.set(name,v.slice(cut+1));
  }
  const [cmd,...pos] = input;
  const count = new Map([["create",2],["check",2],["preview",3],["apply",3],["measure",3],
    ["publish",2],["copy",2],["pipe",2],["infer",2],["find",2],["inspect",1]]);
  if (count.get(cmd)!==pos.length && !(cmd==="inspect" && pos.length===2)) reject("引数の数または命令が違います。");
  if (rows.size && !["create","preview","apply"].includes(cmd)) reject("--rows は作成・編集の時だけ指定できます。");
  if (pictures && !["create","preview","apply","check","publish"].includes(cmd)) reject("この命令では画像を作成しません。");
  if (expected!==undefined && cmd!=="apply") reject("--expect は apply の確認用です。");
  return {cmd,pos,font,image,rows,options,part,pictures,expected};
}

function assets(font,image) {
  const here = dirname(fileURLToPath(import.meta.url));
  const base = process.env.PDF_CORPUS_DIR || join(here,"../../../.corpus");
  for (const [name,path] of [
    ["body","bizudgothic/BIZUDGothic-Regular.ttf"],
    ["bold","bizudgothic/BIZUDGothic-Bold.ttf"],
    ["serif","bizudpmincho/BIZUDPMincho-Regular.ttf"],
  ]) {
    const file=join(base,"fonts",path);
    if (!font.has(name) && existsSync(file)) font.set(name,file);
  }
  let budget=128*1024*1024;
  const files = m=>Object.fromEntries([...m].map(([k,path])=>{
    const data=load(path,budget);
    budget-=data.length;
    return [k,data];
  }));
  return {fonts:files(font),images:files(image)};
}

function fill(draft, rows, create) {
  for (const [id,path] of rows) {
    const data=value(core.importAuthorRows(read(path)));
    if (create) {
      const table=draft.blocks?.find(b=>b.id===id && b.kind==="table");
      if (!table || table.rows?.length) reject("空の表がありません: "+id,"missing");
      table.rows=data;
    } else {
      // The path never comes from an operation or a piece of PDF metadata.
      if (!Array.isArray(draft.ops)) reject("ops を配列で指定してください。");
      draft.ops.push({op:"rows",id,rows:data});
    }
  }
  return draft;
}

/** Explicit page-scoped inspection only. Never reinterpret an externally changed
 * authored file as an invitation to overwrite it, and never rewrite a foreign PDF. */
async function infer(bytes,n) {
  const result=core.AuthorSession.open(bytes);
  if (result.ok || result.issue.code!=="foreign") {
    if (!result.ok && !["changed","asset"].includes(result.issue.code)) throw result.issue;
    reject("原稿情報があるため、推定した段落として読み取りません。","authored","inspect で同じ原稿と書体を確認してください。");
  }
  const doc=core.PdfDocument.load(bytes);
  if (!Number.isInteger(n) || n<1 || n>doc.getPages().length) reject("存在するページを1から数えてください。");
  await core.loadPredefined(core.predefinedResources(doc));
  const page=new core.DocumentEditor(doc).page(n-1);
  return {
    source:"inferred",readOnly:true,revision:digest(bytes),page:n,
    paragraphs:page.paragraphs.map((indices,i)=>({
      ref:"p"+n+"-"+(i+1),
      lines:indices.map(j=>({at:j,text:core.lineText(page.lines[j]),locked:page.lines[j].locked})),
    })),
    open:page.layout.breaks.filter(b=>b.open).map(({after,before,reason,split})=>({after,before,reason,split})),
  };
}

function describeError(e) {
  return e?.severity ? e : {severity:"reject",code:"local",message:String(e?.message ?? e),
    next:"ファイル、書体、権限、入力形式を確認してください。"};
}

async function send(message) {
  const line=JSON.stringify(message)+"\n";
  if (!process.stdout.write(line)) await once(process.stdout,"drain");
}

/** Newline-delimited local JSON, not a network listener. Neither PDF metadata nor
 * any JSON message can choose a filesystem path. Save is opt-in, once per pipe. */
async function pipe(s, destination, options) {
  const commands = new Map([
    ["inspect",""],["read","id"],["find","query"],["copy","id"],["hit","page x y"],
    ["measure","block width"],["verify",""],["render","id"],["preview","base ops id"],
    ["apply","base ops"],["undo","base"],["redo","base"],["save","base"],
  ]);
  const prompt=()=>({source:"authored",revision:s.revision,canUndo:s.canUndo,canRedo:s.canRedo});
  const crop=async (bytes,layout,part)=>{
    if (typeof part!=="string") reject("見たい部品の名前を指定してください。");
    let size=0;
    const png=[];
    const rendered=await render(bytes,layout,{part},(_,data)=>{
      if ((size+=data.length)>8*1024*1024) reject("画像の容量が上限を超えました。","limit","check --part でファイルに保存してください。");
      png.push(data.toString("base64"));
    });
    return {rendered,png};
  };
  const change=async (result,id)=>{
    const {base,revision:target,diff,layout,pdf}=value(result);
    return {base,target,diff,pages:layout.pages,scale:layout.scale,notices:layout.notices,
      ...(id!==undefined ? await crop(pdf,layout,id) : {})};
  };
  const answer=async r=>{
    if (!r || !commands.has(r.action)) reject("未知の命令です。");
    const allowed=new Set(["action",...commands.get(r.action).split(" ").filter(Boolean)]);
    if (!Object.keys(r).every(k=>allowed.has(k))) reject("命令に余分な指定があります。");
    switch(r.action) {
      case "inspect": return s.inspect();
      case "read": return {block:value(s.read(r.id))};
      case "copy": return {text:value(s.copyText(r.id))};
      case "find": return {parts:value(s.find(r.query))};
      case "hit": {
        if (!Number.isInteger(r.page) || !Number.isFinite(r.x) || !Number.isFinite(r.y)) reject("ページ、x、y の数値を指定してください。");
        return {id:s.hit(r.page,r.x,r.y)};
      }
      case "measure": return {measure:value(s.measure(r.block,r.width))};
      case "verify": return value(s.verify());
      case "render": return crop(s.save(),s.inspect().layout,r.id);
      case "preview": return change(s.preview({base:r.base,ops:r.ops}),r.id);
      case "apply": return change(s.apply({base:r.base,ops:r.ops},options));
      case "undo": return change(s.undo(r.base));
      case "redo": return change(s.redo(r.base));
      case "save": {
        if (r.base!==s.revision) reject("文書の版が変わりました。","stale","現在の revision を確認してください。");
        value(s.verify());
        mkdirSync(destination,{mode:0o700});
        writeFileSync(join(destination,"document.pdf"),s.save(),{mode:0o600,flag:"wx"});
        return {saved:true};
      }
    }
  };
  let seq=0;
  await send({ok:true,seq,...prompt(),pages:s.inspect().layout.pages,actions:[...commands.keys()]});
  for await (const line of createInterface({input:process.stdin,crlfDelay:Infinity})) {
    if (!line.trim()) continue;
    seq++;
    try {
      if (line.length>8*1024*1024) reject("命令の長さが上限を超えました。","limit");
      const result=await answer(JSON.parse(line));
      await send({ok:true,seq,...prompt(),...result});
      if (result.saved) return;
    } catch (e) {
      await send({ok:false,seq,...prompt(),issue:describeError(e)});
    }
  }
}

async function run(args) {
  if (!args.length || args[0]==="help" || args[0]==="--help") return usage;
  const {cmd,pos:[input,argument,last],font,image,rows,options,part,pictures,expected}=argumentsFor(args);
  if (cmd==="infer") return infer(load(input),Number(argument));
  const files=assets(font,image);
  if (cmd==="pipe") {
    if (existsSync(argument)) reject("保存先は既にあります。","exists","別の新しいフォルダを指定してください。");
    const session=value(input==="@blank" ? core.AuthorSession.create({blocks:[]},files)
      : core.AuthorSession.open(load(input),files));
    await pipe(session,argument,options);
    return;
  }
  const s=value(cmd==="create" ? core.AuthorSession.create(fill(parse(input),rows,true),files,options)
    : core.AuthorSession.open(load(input),files));
  const scope={source:"authored",revision:s.revision};
  switch(cmd) {
    case "inspect": return argument===undefined ? s.inspect() : {...scope,block:value(s.read(argument))};
    case "copy": return {...scope,text:value(s.copyText(argument))};
    case "find": return {...scope,parts:value(s.find(argument))};
    case "measure": return {...scope,measure:value(s.measure(parse(argument),Number(last)))};
  }

  const preview=cmd==="preview", editing=preview || cmd==="apply", publishing=cmd==="publish";
  const destination=editing ? last : argument;
  if (existsSync(destination)) reject("保存先は既にあります。","exists","別の新しいフォルダを指定してください。");
  let change,review;
  if (editing) {
    const batch=fill(parse(argument),rows,false);
    change=value(s.preview(batch));
    // A second process receives new PDF IDs and timestamps. Separately bind
    // sign-off to the actual local inputs and resulting layout, never a path.
    const hashes=map=>Object.keys(map).sort().map(name=>[name,digest(map[name])]);
    review=digest(JSON.stringify([1,batch,hashes(files.fonts),hashes(files.images),change.layout,change.diff]));
    if (expected!==undefined && review!==expected) reject(
      "下見の後に変更内容・素材または組版結果が変わりました。","review","もう一度 preview して、新しい review を確認してください。");
    if (!preview) {
      const saved=value(s.apply(batch,options));
      if (saved.revision!==change.revision) throw Error("確認と保存の結果が異なります。");
    }
  }
  const {layout,revision}=preview ? change : value(s.verify());
  const bytes=publishing ? value(s.publish()) : preview ? change.pdf : s.save();
  const report={
    source:publishing?"publication":"authored",revision:digest(bytes),pages:layout.pages,
    scale:layout.scale,notices:editing?change.layout.notices:layout.notices,
    ...(editing?{base:change.base,diff:change.diff,review}:{}),
    ...(preview?{committed:false}:{}),
  };
  if (!publishing && report.revision!==revision) throw Error("保存したPDFの版が異なります。");
  const outputs=new Map();
  let size=0;
  if (pictures || preview || cmd==="check") {
    report.rendered=await render(bytes,layout,{part,pages:preview ? change.diff.pages : undefined},(name,data)=>{
      size+=data.length;
      if (size>128*1024*1024) reject("確認画像が大きすぎます。","limit","--part で1要素ずつ確認してください。");
      outputs.set(name,data);
    });
  }
  // Nothing is written during a rejected operation. Create one fresh directory;
  // never follow a supplied output filename or replace an input in place.
  mkdirSync(destination,{mode:0o700});
  const put=(file,data)=>writeFileSync(join(destination,file),data,{mode:0o600,flag:"wx"});
  for (const [name,data] of outputs) put(name,data);
  if (!preview && cmd!=="check") put("document.pdf",bytes);
  put("report.json",JSON.stringify(report,null,2)+"\n");
  return report;
}

try {
  const output=await run(process.argv.slice(2));
  if (output) await send({ok:true,...output});
} catch (e) {
  await send({ok:false,issue:describeError(e)});
  process.exitCode=1;
}
