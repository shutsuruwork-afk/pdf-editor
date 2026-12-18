// MCP 2026-07-28 stdio + 2025-11-25 initialization-based clients.
// https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/stdio
import { once } from "node:events";
import { catalog,tools,instructions } from "./catalog.mjs";
import { parse,record,own,failure,inputLimit } from "./guard.mjs";

const modern="2026-07-28", legacy="2025-11-25";
const supported=[modern,legacy];
const tag=k=>"io.modelcontextprotocol/"+k;
const capabilities={tools:{}};
/** The authoring workspace's tools. Another local bridge (tab.mjs) passes its own. */
const authoring={catalog,tools,instructions,serverInfo:{name:"pdf-editor-local",version:"1.0.0"}};
const jsonrpc="2.0";
const error=(id,code,message,data)=>({jsonrpc,...(id!==null && {id}),error:{code,message,...(data && {data})}});
const invalid=id=>error(id,-32602,"Invalid params");
const invalidRequest=()=>error(null,-32600,"Invalid Request");
const parseError=()=>error(null,-32700,"Parse error");
const validId=x=>Number.isSafeInteger(x) || (typeof x==="string" && x.length<=1024);
const cache={ttlMs:0,cacheScope:"private"};
const exact=(obj,names)=>Object.keys(obj).every(k=>names.includes(k));
const implementation=x=>record(x) && typeof x.name==="string" && typeof x.version==="string";

function dispatch(call,{catalog,tools,instructions,serverInfo,onClient}) {
  let phase="new"; // applies only to legacy requests
  return async function request({id,method,params:p={}}) {
    const ok=result=>({jsonrpc,id,result});
    if (!record(p) || (own(p,"_meta") && !record(p._meta))) return invalid(id);
    if (method==="initialize") {
      if (phase!=="new" || typeof p.protocolVersion!=="string" || !record(p.capabilities)
        || !implementation(p.clientInfo)) return invalid(id);
      phase="pending";
      onClient?.(p.clientInfo);
      return ok({protocolVersion:legacy,serverInfo,capabilities,instructions});
    }
    if (method==="notifications/initialized" && id===undefined) {
      if (phase==="pending") phase="ready";
      return;
    }
    const meta=p._meta??{};
    const ver=meta[tag("protocolVersion")], caps=meta[tag("clientCapabilities")], client=meta[tag("clientInfo")];
    const versioned=ver!==undefined || caps!==undefined || client!==undefined || method==="server/discover";
    if (versioned) {
      if (typeof ver!=="string" || !record(caps) || (client!==undefined && !implementation(client))) return invalid(id);
      if (ver!==modern) return error(id,-32022,"Unsupported protocol version",{requested:ver,supported:[modern]});
      if (client!==undefined) onClient?.(client);
    } else if (phase!=="ready" && !(method==="ping" && phase==="pending")) return invalid(id);
    const result=v=>ok(versioned ? {resultType:"complete",_meta:{[tag("serverInfo")]:serverInfo},...v} : v);
    if (method==="ping" && !versioned) return result({});
    if (method==="server/discover") return result({supportedVersions:supported,capabilities,instructions,...cache});
    if (method==="tools/list") {
      if (!exact(p,["_meta","cursor"]) || p.cursor!==undefined) return invalid(id);
      return result({tools,...(versioned && cache)});
    }
    if (method!=="tools/call") return error(id,-32601,"Method not found");
    if (!exact(p,["_meta","name","arguments"]) || !catalog.has(p.name)
      || (p.arguments!==undefined && !record(p.arguments))) return invalid(id);
    let answer,isError=false;
    try { answer=await call(p.name,p.arguments??{}); }
    catch(e) { answer={issue:failure(e)};isError=true; }
    // 画像の答え（tab_shot）は、PNG を image として、残りを文字として返す
    if (!isError && typeof answer?.image==="string") {
      const {image,...rest}=answer;
      return result({isError,content:[{type:"image",data:image,mimeType:"image/png"},{type:"text",text:JSON.stringify(rest)}],structuredContent:rest});
    }
    return result({isError,content:[{type:"text",text:JSON.stringify(answer)}],structuredContent:answer});
  };
}

/** One complete message per UTF-8 line, never an arbitrary command. Serialize
 * transactions. Cancellation can suppress a queued request or an in-flight
 * report, not roll back a synchronous operation already committed. */
export async function serve(call,input=process.stdin,output=process.stdout,spec=authoring) {
  const execute=dispatch(call,spec);
  const waiting=new Map();
  const buf=Buffer.alloc(inputLimit);
  let length=0,oversize=false,count=0,bytes=0;
  let tail=Promise.resolve();
  function enqueue(job,n=0) {
    count++;bytes+=n;
    tail=tail.then(()=>new Promise(resolve=>setImmediate(resolve))).then(async()=>{
      const {request:r}=job;
      try {
        if (job.cancelled) return;
        const message=job.error ?? await execute(r);
        if (!message || job.cancelled) return;
        if (!output.write(JSON.stringify(message)+"\n")) await once(output,"drain");
      } finally {
        count--;bytes-=n;
        if (r?.id!==undefined && waiting.get(r.id)===job) waiting.delete(r.id);
      }
    });
  }
  function line() {
    if (oversize) { enqueue({error:parseError()});return; }
    let req;
    try { req=parse(buf.subarray(0,length)); }
    catch { enqueue({error:parseError()});return; }
    if (!record(req) || req.jsonrpc!==jsonrpc || typeof req.method!=="string"
      || !exact(req,["jsonrpc","method","id","params"])) {enqueue({error:invalidRequest()});return;}
    if (!own(req,"id")) {
      if (req.method==="notifications/cancelled" && record(req.params)) {
        const j=waiting.get(req.params?.requestId);
        if (j && j.request.method!=="initialize") j.cancelled=true;
      } else if (req.method==="notifications/initialized" && (req.params===undefined || record(req.params))) {
        enqueue({request:req},length);
      }
      return;
    }
    if (!validId(req.id) || waiting.has(req.id)) {enqueue({error:invalidRequest()});return;}
    const job={request:req};
    waiting.set(req.id,job);
    enqueue(job,length);
  }
  for await (const chunk of input) {
    let offset=0;
    while (offset<chunk.length) {
      const index=chunk.indexOf(10,offset);
      const cut=index<0?chunk.length:index;
      if (!oversize) {
        if (length+cut-offset>buf.length) oversize=true;
        else {chunk.copy(buf,length,offset,cut);length+=cut-offset;}
      }
      if (index<0) break;
      line();length=0;oversize=false;offset=cut+1;
      if (count>=32 || bytes>=4*1024*1024) await tail;
    }
  }
  // Do not commit a truncated last frame on disconnect. Only LF commits it.
  await tail;
}
