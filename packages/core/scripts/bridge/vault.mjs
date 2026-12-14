// Paths are a launch-time permission, never an MCP argument. New files only.
// Assume a private directory controlled by the operator. This is not an OS
// sandbox against another process running with the same user's privileges.
import {
  constants as C, closeSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync,
  openSync, readSync, realpathSync, unlinkSync, writeFileSync,
} from "node:fs";
import { resolve, basename, dirname, join, extname } from "node:path";
import { requireThat as ok, Problem, sha, nonce, id, hex, parse } from "./guard.mjs";

function info(path) { return lstatSync(path,{bigint:true}); }
function location(dir) {
  const path=realpathSync(dir), st=info(path);
  ok(st.isDirectory(),"output");
  return {dir:path,dev:st.dev,ino:st.ino};
}
function at(loc,name,work) {
  const {dir,dev,ino}=loc;
  ok(name===basename(name) && !["",".",".."].includes(name),"output");
  const check=s=>ok(s.isDirectory() && s.dev===dev && s.ino===ino,"output");
  check(info(dir));
  if (process.platform!=="linux") return work(join(dir,name));
  // Hold the actual directory during link/mkdir, not an ancestor a caller
  // could rename between our no-clobber check and the write.
  const fd=openSync(dir,C.O_RDONLY|C.O_DIRECTORY|C.O_NOFOLLOW);
  try {
    check(fstatSync(fd,{bigint:true}));
    return work(join("/proc/self/fd",String(fd),name));
  } finally { closeSync(fd); }
}
function read(path,limit,metadataOnly=false) {
  ok(info(path).isFile(),"source");
  const fd=openSync(path,C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
  try {
    const s=fstatSync(fd,{bigint:true});
    const mark=f=>[f.dev,f.ino,f.ctimeNs,f.mtimeNs,f.size].join(":");
    ok(s.isFile() && s.size>0n && s.size<=BigInt(limit),"limit");
    if (metadataOnly) return {mark:mark(s)};
    const bytes=Buffer.alloc(Number(s.size));
    for (let i=0;i<bytes.length;) {
      const n=readSync(fd,bytes,i,bytes.length-i,null);
      ok(n>0,"source"); i+=n;
    }
    ok(mark(s)===mark(fstatSync(fd,{bigint:true})),"source");
    return {mark:mark(s),bytes,hash:sha(bytes)};
  } finally { closeSync(fd); }
}

function absent(path) {
  try { info(path); } catch (e) { return e.code==="ENOENT"; }
  return false;
}
function output(path) {
  const full=resolve(path);
  ok(!path.endsWith("/") && absent(full),"output");
  return {loc:location(dirname(full)),name:basename(full)};
}
function store(loc,name,bytes) {
  try {
    return at(loc,name,path=>{
      const tmp=join(dirname(path),".author-"+nonce());
      const fd=openSync(tmp,"wx",0o600);
      try {
        try { writeFileSync(fd,bytes); fsyncSync(fd); } finally { closeSync(fd); }
        linkSync(tmp,path); // exclusive: never replaces an existing file, even a symlink
      } finally { try { unlinkSync(tmp); } catch { /* best effort for our private temporary */ } }
    });
  } catch { throw new Problem("output"); }
}
function fresh(loc,name) {
  try {
    return at(loc,name,path=>{mkdirSync(path,{mode:0o700});return location(path);});
  } catch { throw new Problem("output"); }
}

export const usage=[
  "node --experimental-transform-types packages/core/scripts/author-mcp.mjs",
  "  --blank | --document EDITABLE.pdf (--only ID [--only ID] | --whole)",
  "  --fonts FONT_DIR | --font body=FONT.ttf [--font alias=FONT.ttf ...]",
  "  [--expect INPUT_SHA256] [--review NEW_DIR [--history]] [--apply]",
  "  [--editable NEW.pdf | --publish NEW.pdf] [--minutes 30]",
  "  or: --pdf ORDINARY.pdf (--page N [--page N] | --whole | --range N:START:END --expect SHA256)",
  "  [--password-file FILE] [--font alias=FONT.ttf ...] [--similar] [--output NEW.pdf]",
  "  [--expect INPUT_SHA256] [--review NEW_DIR [--history]] [--apply] [--minutes 30]",
  "  [--image alias=IMAGE.png ...] applies only to --blank / --document / --pdf",
  "  [--descriptions] applies only to --blank / --document",
  "  or: --ui REQUEST.json [--reply NEW.json]",
  "既定では下見のみ。信頼するローカルのクライアントで使います。docs/author-mcp.md",
].join("\n");

export function options(args) {
  const flags=new Set(["blank","whole","apply","history","similar","descriptions"]), many=new Set(["only","font","image","page"]);
  const rest=new Set(["document","review","editable","publish","minutes","fonts","ui","reply","expect","pdf","output","range","password-file"]);
  const o=Object.create(null);
  for (let i=0;i<args.length;i++) {
    ok(args[i].startsWith("--"));
    const k=args[i].slice(2);
    ok((flags.has(k) || many.has(k) || rest.has(k)) && (many.has(k) || o[k]===undefined));
    const v=flags.has(k) ? true : args[++i];
    ok(v && (v===true || (!v.startsWith("--") && !v.includes("\0"))));
    if (many.has(k)) (o[k]??=[]).push(v); else o[k]=v;
  }
  ok([o.blank,o.document,o.ui,o.pdf].filter(Boolean).length===1);
  if (o.ui) {
    ok(Object.keys(o).every(k=>["ui","reply"].includes(k)));
    if (o.reply) ok(extname(o.reply).toLowerCase()===".json");
    return o;
  }
  ok(!o.reply && (!o.expect || ((o.document || o.pdf) && hex(o.expect,64))));
  if (o.pdf) {
    ok(!o.only && !o.publish && !o.editable && !o.descriptions);
    ok([o.whole,o.page,o.range].filter(Boolean).length===1);
    if (o.page) ok(o.page.length<=1000 && o.page.every(p=>/^[1-9]\d{0,4}$/.test(p)) && new Set(o.page).size===o.page.length);
    if (o.range) ok(o.expect && /^[1-9]\d{0,4}:(0|[1-9]\d{0,6}):[1-9]\d{0,6}$/.test(o.range));
    if (o.output) ok((o.apply || o.review) && extname(o.output).toLowerCase()===".pdf");
    if (o.similar) ok(o.font || o.fonts);
  } else {
    ok(!o["password-file"] && !o.similar && !o.output && !o.page && !o.range);
    ok(o.blank ? !o.whole && !o.only : !!o.whole!==!!o.only);
  }
  ok((o.font?.length??0)<=64 && (o.image?.length??0)<=128);
  ok(!o.history || o.review);
  if (o.only) ok(o.only.length<=1000 && o.only.every(id) && new Set(o.only).size===o.only.length);
  ok(!(o.publish && o.editable));
  if (o.publish || o.editable) ok((o.apply || o.review) && extname(o.publish || o.editable).toLowerCase()===".pdf");
  ok(!o.minutes || (/^[1-9]\d{0,2}$/.test(o.minutes) && Number(o.minutes)<=480));
  return o;
}

export function vault(o) {
  let budget=128*1024*1024;
  const inputs=[];
  const take=(path,limit=budget)=>{
    const loc=location(dirname(resolve(path))), name=basename(resolve(path));
    const f=at(loc,name,p=>read(p,Math.min(budget,limit)));
    budget-=f.bytes.length;
    inputs.push({loc,name,mark:f.mark,hash:f.hash,size:f.bytes.length});
    return new Uint8Array(f.bytes);
  };
  const stable=(rehash=false)=>{
    try {
      for (const {loc,name,mark,hash,size} of inputs) {
        const fresh=at(loc,name,p=>read(p,size,!rehash));
        ok(fresh.mark===mark && (!rehash || hash===fresh.hash),"source");
      }
    } catch { throw new Problem("source"); }
  };
  const fonts=Object.create(null);
  const add=(name,path)=>{ok(id(name) && !fonts[name]);fonts[name]=take(path,32*1024*1024);};
  if (o.fonts) {
    add("body",join(o.fonts,"bizudgothic/BIZUDGothic-Regular.ttf"));
    add("bold",join(o.fonts,"bizudgothic/BIZUDGothic-Bold.ttf"));
    add("serif",join(o.fonts,"bizudpmincho/BIZUDPMincho-Regular.ttf"));
  }
  for (const alias of o.font??[]) {
    const cut=alias.indexOf("=");
    ok(cut>0 && cut+1<alias.length);
    add(alias.slice(0,cut),alias.slice(cut+1));
  }
  ok(o.ui || o.pdf || fonts.body);
  const images=Object.create(null);
  for (const alias of o.image??[]) {
    const cut=alias.indexOf("="), key=alias.slice(0,cut);
    ok(cut>0 && cut+1<alias.length && id(key) && !images[key]);
    images[key]=take(alias.slice(cut+1),32*1024*1024);
  }
  // A password is a launcher credential, not a protocol argument. One line
  // only. Keep the credential file under the same change guard as all assets.
  const password=o["password-file"] ? new TextDecoder("utf-8",{fatal:true})
    .decode(take(o["password-file"],4096)).replace(/\r?\n$/,"") : undefined;
  ok(password===undefined || !/[\r\n\x00]/.test(password));
  const source=o.ui ? parse(take(o.ui,4*1024*1024)) : o.document || o.pdf ? take(o.document || o.pdf,64*1024*1024) : null;
  if (o.expect) ok(sha(source)===o.expect,"source");
  const path=o.publish || o.editable || o.reply || o.output;
  const dest=path && output(path), root=o.review && output(o.review);
  let room, saved=false, copies=0, remaining=128*1024*1024;
  const write=bytes=>{
    ok(dest,"mode"); ok(!saved,"consumed"); stable(true);
    store(dest.loc,dest.name,bytes); saved=true;
  };
  const stage=({proposal,base,expiresAt,summary,bytes})=>{
    ok(root,"mode"); stable(true);
    ok(copies<8 && bytes.length<=remaining,"limit");
    copies++;remaining-=bytes.length;
    room??=fresh(root.loc,root.name);
    const loc=fresh(room,proposal);
    const report={format:"pdf-editor.review/1",proposal,base,expiresAt,sha256:sha(bytes),summary};
    const manifest=JSON.stringify(report,null,2)+"\n";
    ok(Buffer.byteLength(manifest)<=1024*1024,"limit");
    store(loc,"preview.pdf",bytes);
    store(loc,"review.json",manifest);
    return ()=>{
      try {
        const file=(n,l)=>at(loc,n,p=>read(p,l));
        ok(file("review.json",1024*1024).hash===sha(manifest)
          && file("preview.pdf",bytes.length).hash===report.sha256,"changed");
        ok(at(loc,"approved",p=>!absent(p)),"approval");
        ok(file("approved",128).bytes.toString()===sha(manifest)+"\n","changed");
      } catch(e) { throw e instanceof Problem && e.info.code==="approval" ? e : new Problem("changed"); }
    };
  };
  stable();
  return {source,assets:{fonts,images},stable,write,stage,password};
}

// A separate human-side action, not an MCP method. Bind approval to the exact
// PDF, details and single-use in-memory proposal; never accept a boolean from AI.
export function confirm(folder,expected) {
  const loc=location(folder);
  const manifest=at(loc,"review.json",p=>read(p,1024*1024));
  const r=parse(manifest.bytes);
  ok(r.format==="pdf-editor.review/1" && hex(r.proposal,32) && hex(r.sha256,64)
    && Number.isSafeInteger(r.expiresAt) && r.expiresAt>Date.now(),"changed");
  ok(at(loc,"preview.pdf",p=>read(p,128*1024*1024)).hash===r.sha256,"changed");
  const code=manifest.hash.slice(0,16);
  if (!expected) return {sha256:r.sha256,approvalCode:code,expiresAt:r.expiresAt};
  ok(expected===code,"changed");
  store(loc,"approved",manifest.hash+"\n");
  return {approved:true};
}
