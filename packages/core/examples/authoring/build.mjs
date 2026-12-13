// This is a local API example, not a server and not part of the product's Web bundle.
// The fonts, their licences, the PDF renderer and both workers travel in one file.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here=dirname(fileURLToPath(import.meta.url));
const project=resolve(here,"../../../..");
const web=createRequire(join(project,"apps/web/package.json"));
const core=createRequire(join(project,"packages/core/package.json"));
const corpus=resolve(process.env.PDF_CORPUS_DIR ?? join(project,".corpus"));
const dest=process.argv[2];
if (!dest || process.argv.length!==3 || !/\.html$/i.test(dest)) throw Error("出力先に新しい .html ファイルを指定してください。");
const {build}=await import(pathToFileURL(web.resolve("vite")).href);
async function bundle(entry,classic=false) {
  const result=await build({
    configFile:false,root:here,envFile:false,publicDir:false,logLevel:"error",
    build:{write:false,target:"es2022",minify:true,lib:{entry:resolve(here,entry),formats:[classic?"iife":"es"],name:"LocalWorker"},
      rolldownOptions:{output:{codeSplitting:false}}},
    define:{"process.env.NODE_ENV":JSON.stringify("production")},
  });
  const chunks=[result].flat().flatMap(r=>r.output.filter(x=>x.type==="chunk"));
  if (chunks.length!==1 || chunks[0].imports.length) throw Error("手元で完結しない参照があります。");
  return chunks[0].code;
}

const embedded = data => Buffer.from(data).toString("base64");
const asset = name => readFileSync(join(corpus,"fonts",name));
const assets = {
  fonts:{
    body:embedded(asset("bizudgothic/BIZUDGothic-Regular.ttf")),
    bold:embedded(asset("bizudgothic/BIZUDGothic-Bold.ttf")),
    serif:embedded(asset("bizudpmincho/BIZUDPMincho-Regular.ttf")),
  },
  licenses:["bizudgothic/OFL.txt","bizudpmincho/OFL.txt"].map(file=>asset(file).toString("utf8")),
  engine:embedded(await bundle("engine.js",true)),
  viewer:embedded(await bundle(core.resolve("pdfjs-dist/build/pdf.worker.min.mjs"),true)),
};
const script=(await bundle("studio.js")).replace(/<\/script/gi,"<\\/script").replaceAll("\r\n","\n");
const hash=createHash("sha256").update(script).digest("base64");
const html=readFileSync(join(here,"index.html"),"utf8")
  .replace("SCRIPT_HASH",hash)
  .replace("LOCAL_ASSETS",()=>JSON.stringify(assets).replaceAll("<","\\u003c"))
  .replace("LOCAL_SCRIPT",()=>script);
writeFileSync(dest,html,{flag:"wx",mode:0o600});
console.log("作成しました: "+dest);
