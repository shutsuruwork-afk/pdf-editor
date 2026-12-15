// Production UI, not a mock of the worker. No external service or corpus.
import {readFileSync} from "node:fs";
import type {Page} from "playwright";
import {afterAll,beforeAll,describe,expect,it} from "vitest";
import {openApp,startApp,upload,waitRendered,type App} from "./helpers/app";
import type {ProposalAPI} from "../src/studio/grant";

const fixedEmptyAuthor=readFileSync(new URL("./fixtures/empty-author-1afacbe.pdf",import.meta.url));
let app:App;
beforeAll(async()=>{app=await startApp();},180_000);
afterAll(async()=>{await app?.close();});
const button=(p:Page,name:string)=>p.getByRole("button",{name,exact:true});
const rev=async(p:Page)=>(await p.locator("[data-studio]").getAttribute("data-studio"))!;
const drawing=(p:Page)=>p.locator(".folio-sheet canvas").evaluate(c=>(c as HTMLCanvasElement).toDataURL());
async function loaded(p:Page){
  await p.locator(".folio canvas[data-revision]").waitFor();
}
async function change(p:Page,trigger:()=>Promise<unknown>){
  const old=await rev(p);
  await trigger();
  await p.waitForFunction(old=>{
    const r=document.querySelector<HTMLElement>("[data-studio]")?.dataset.studio;
    return document.querySelector(".folio-error")||r&&r!==old&&
      document.querySelector<HTMLCanvasElement>("canvas[data-revision]")?.dataset.revision===r;
  },old);
  expect(await p.locator(".folio-error").allTextContents()).toEqual([]);
}
async function grant(p:Page,direct=false){
  if(direct){
    await p.locator("input[name=method]").last().click();
    expect(await button(p,"直接反映を許可").isDisabled()).toBe(true);
    await p.locator(".folio-caution input[type=checkbox]").check();
  }
  await button(p,direct?"直接反映を許可":"下見を許可").click();
  await p.locator(".folio-grant").waitFor();
  return p.evaluate(()=>window.pdfEditorProposal!.read()!);
}
type Request=NonNullable<ReturnType<ProposalAPI["read"]>>;
const packet=(g:Request,ops:unknown[])=>({request:g.request,base:g.base,ops});
const submit=(p:Page,g:Request,ops:unknown[])=>p.evaluate(reply=>window.pdfEditorProposal!.propose(reply),packet(g,ops));
const closed=async(p:Page)=>expect(await p.evaluate(()=>"pdfEditorProposal" in window)).toBe(false);
async function save(p:Page,publish=false) {
  await button(p,"保存").click();
  const download=p.waitForEvent("download");
  await p.getByText(publish?"配布用を保存":"編集用を保存",{exact:true}).click();
  const file=await download;
  return readFileSync(await file.path());
}
describe("作成する人と提案ツールの共通経路",()=>{
  it("選択した2回目だけを直し、一括反映を取り消し、原稿だけを再開する",async()=>{
    const {page:p,context,problems}=await openApp(app,{width:1360,height:900});
    try {
      await upload(p,"旧版の空原稿.pdf",fixedEmptyAuthor);
      await loaded(p);await closed(p);
      const text=p.locator("#studio-text");
      await text.fill("午前9時、午前9時");
      await change(p,()=>text.press("Control+Enter"));
      const original=await rev(p);
      await text.press("Control+End");
      for(let i=0;i<4;i++)await p.keyboard.press("Shift+ArrowLeft");
      await button(p,"選んだ文字だけを依頼").click();
      const g=await grant(p);
      expect(g.scope).toEqual({kind:"range",id:"part-1"});
      expect(g.blocks).toEqual([{id:"part-1",kind:"paragraph",text:"午前9時",fragments:[]}]);
      const first=[{op:"replace",id:"part-1",find:"午前9時",with:"午前10時"}];
      await p.getByPlaceholder("提案 JSON").fill(JSON.stringify(packet(g,first)));
      await button(p,"提案を下見").click();
      await p.locator(".folio-review").waitFor();await closed(p);
      expect(await rev(p)).toBe(original);
      const pair=p.locator(".folio-review .folio-change > .folio-pair");
      expect(await pair.locator("del mark").textContent()).toBe("9");
      expect(await pair.locator("ins mark").textContent()).toBe("10");
      await button(p,"変更前").click();
      expect(await button(p,"一括反映").count()).toBe(0);
      await button(p,"変更後").click();
      await change(p,()=>button(p,"一括反映").click());
      expect(await text.inputValue()).toBe("午前9時、午前10時");
      const before=await rev(p),beforePixels=await drawing(p);
      await button(p,"AI 連携").click();
      const second=await grant(p,true);
      const handle=await p.evaluateHandle(()=>window.pdfEditorProposal!);
      const batch=[{op:"update",id:"part-1",fields:{text:"午前10時に集合"}},
        {op:"insert",after:"part-1",block:{kind:"heading",text:"会場案内"}}];
      await change(p,async()=>expect(await submit(p,second,batch)).toEqual({ok:true,status:"applied"}));
      await closed(p);
      expect(await handle.evaluate(api=>api.read())).toBeNull();
      expect(await handle.evaluate((api,r)=>api.propose(r),packet(second,batch))).toMatchObject({ok:false});
      const secondRevision=await rev(p),afterPixels=await drawing(p);
      expect(await p.locator(".folio-sheet [data-part]").count()).toBe(2);
      await change(p,()=>button(p,"元に戻す").click());
      // Exact former pixels, but not the old edit capability: undo and redo
      // must advance the epoch, so stale proposals cannot become valid again.
      expect(await rev(p)).not.toBe(before);
      expect(await text.inputValue()).toBe("午前9時、午前10時");
      expect(await drawing(p)===beforePixels).toBe(true);
      expect(await p.locator(".folio-sheet [data-part]").count()).toBe(1);
      await change(p,()=>button(p,"やり直す").click());
      const saved=await rev(p);
      expect(saved).not.toBe(secondRevision);
      expect(await drawing(p)===afterPixels).toBe(true);
      const edit=await save(p),copy=await save(p,true);
      expect(edit.equals(copy)).toBe(false);
      await button(p,"保存先を確認した").click();
      await button(p,"開始画面へ").click();
      await upload(p,"a.pdf",edit);await loaded(p);await closed(p);
      expect(await rev(p)).toBe(saved);
      expect(await button(p,"元に戻す").isDisabled()).toBe(true);
      await button(p,"開始画面へ").click();
      await upload(p,"public.pdf",copy);
      await waitRendered(p,1);
      expect(await p.locator("[data-studio]").count()).toBe(0);
      expect(problems).toEqual([]);
    } finally {await context.close();}
  },90_000);

  it("貼り付けた表を検索・置換し、指定枠に収まらなければ原稿も表示も変えない",async()=>{
    const {page:p,context,problems}=await openApp(app,{width:1320,height:900});
    try {
      await p.getByText("季節の展示案内").click();
      await loaded(p);
      const top=p.locator(".folio-sheet [data-part=program]");
      await top.click();
      const cell=p.locator('textarea[aria-label="2行目 時間"]');
      await cell.evaluate(el=>{
        const d=new DataTransfer();
        d.setData("text/plain","10:40\t見学\t南庭\n11:20\t散歩\t中庭\n13:20\t撮影\t北庭");
        el.dispatchEvent(new ClipboardEvent("paste",{bubbles:true,cancelable:true,clipboardData:d}));
      });
      await p.locator('textarea[aria-label="4行目 時間"]').waitFor();
      const beforePaste=await rev(p);
      await button(p,"反映").click();
      // The sample also says アトリエ in its closing note. Replacing that
      // cell must surface the visible copy rather than silently committing.
      await p.locator(".folio-review .folio-message").filter({hasText:"別の表示箇所"}).first().waitFor();
      expect(await rev(p)).toBe(beforePaste);
      await change(p,()=>button(p,"一括反映").click());
      await p.keyboard.press("Control+f");
      const query=p.locator("#studio-find");
      await query.fill("撮影");
      await p.locator("[data-block] mark").filter({hasText:"撮影"}).click();
      await p.waitForFunction(()=>{
        const node=document.activeElement;
        return node instanceof HTMLTextAreaElement&&node.value==="撮影"&&node.selectionStart===0&&node.selectionEnd===2;
      });
      expect(await p.getByLabel("置換後の文字").isVisible()).toBe(false);
      await p.locator("summary").filter({hasText:"置換する"}).click();
      await p.getByLabel("置換後の文字").fill("写生");
      await button(p,"選択を下見").click();
      await p.locator(".folio-review").waitFor();
      await change(p,()=>button(p,"一括反映").click());
      await query.clear();
      await top.click();
      expect(await p.locator('.folio-grid tr textarea').evaluateAll(nodes=>nodes.some(n=>(n as HTMLTextAreaElement).value==="写生"))).toBe(true);
      const base=await rev(p),pixels=await drawing(p);
      await button(p,"AI 連携").click();
      await p.locator("summary").filter({hasText:"数値で枠"}).click();
      await p.getByLabel("左から",{exact:true}).fill("0");
      await p.getByLabel("上から",{exact:true}).fill("700");
      await p.getByLabel("枠の高さ",{exact:true}).fill("10");
      await button(p,"この枠を選ぶ").click();
      const g=await grant(p);
      expect(g.scope.kind).toBe("area");
      const outside={op:"insert",block:{kind:"heading",text:"高さを超えます",at:{page:1,x:0,y:700,width:300}}};
      const reply=await submit(p,g,[outside]);
      expect(reply).toEqual({ok:false,code:"rejected"});
      await closed(p);
      expect(await rev(p)).toBe(base);
      expect(await drawing(p)===pixels).toBe(true);
      expect(await p.locator(".folio-error").count()).toBe(1);
      expect(problems).toEqual([]);
    }finally{await context.close();}
  },90_000);
  it("スマホで指を離した直後の許可、対象外の拒否、下見後の復帰と検索",async()=>{
    const p=await app.browser.newPage({viewport:{width:390,height:844},hasTouch:true,isMobile:true});
    const issues:string[]=[];
    p.on("pageerror",e=>issues.push(e.message));
    p.on("request",r=>{
      if(!/^(blob|data):/.test(r.url())&&(!r.url().startsWith(app.url)||r.method()!=="GET"))issues.push(r.url());
    });
    try{
      await p.goto(app.url);
      await upload(p,"旧版の空原稿.pdf",fixedEmptyAuthor);await loaded(p);
      await button(p,"ここから書く").tap();
      const text=p.locator("#studio-text");
      await text.fill("図書館の行事");
      await change(p,()=>button(p,"反映").tap());
      const base=await rev(p);
      await button(p,"AI 連携").tap();
      const g=await grant(p);
      expect(await submit(p,g,[{op:"paper",fields:{width:720}}])).toMatchObject({ok:false});
      await closed(p);
      expect(await rev(p)).toBe(base);
      await button(p,"警告を閉じる").tap();
      await button(p,"用紙に戻る").tap();
      await button(p,"ページ").tap();await button(p,"範囲を指定").tap();
      const c=p.locator(".folio-sheet");
      const b=(await c.boundingBox())!;
      const cdp=await p.context().newCDPSession(p);
      const pt=(x:number,y:number)=>[{x:Math.round(b.x+b.width*x),y:Math.round(b.y+b.height*y)}];
      await cdp.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:pt(.12,.27)});
      await cdp.send("Input.dispatchTouchEvent",{type:"touchMove",touchPoints:pt(.79,.46)});
      await cdp.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
      await cdp.detach();
      await button(p,"下見を許可").tap();
      await p.locator(".folio-grant").waitFor();
      const area=await p.evaluate(()=>window.pdfEditorProposal!.read()!);
      expect(area.blocks).toEqual([]);
      if(area.scope.kind!=="area")throw Error("Expected area");
      const {page,x,y,width}=area.scope.box;
      expect(await submit(p,area,[{op:"insert",block:{kind:"heading",text:"四月の読書会",
        at:{page,x:x+4,y:y+4,width:width-8}}}])).toEqual({ok:true,status:"preview"});
      await button(p,"用紙に戻る").tap();
      await button(p,"下見を確認").tap();
      await change(p,()=>button(p,"一括反映").tap());
      await button(p,"検索").tap();
      await p.locator("#studio-find").fill("読書会");
      await p.locator("[data-block] mark").filter({hasText:"読書会"}).tap();
      await p.waitForFunction(()=>{
        const t=document.querySelector<HTMLTextAreaElement>("#studio-text");
        return t&&t.value.slice(t.selectionStart,t.selectionEnd)==="読書会";
      });
      expect(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
      expect(issues).toEqual([]);
    }finally{await p.close();}
  },90_000);
});
