// Exercise the shipped worker, its PDF and the same controls people use.
import {readFileSync} from "node:fs";
import type {Page} from "playwright";
import {afterAll,beforeAll,describe,expect,it} from "vitest";
import {openApp,startApp,upload,type App} from "./helpers/app";

let app:App;
beforeAll(async()=>{app=await startApp();},180_000);
afterAll(async()=>{await app?.close();});
const button=(p:Page,name:string)=>p.getByRole("button",{name,exact:true});
const card=(p:Page,n:number)=>p.locator('[data-preview="'+n+'"] .folio-pick');
const block=(p:Page,n:number)=>p.locator('.folio-sheet [data-part="p'+n+'"]');
const revision=(p:Page)=>p.locator("[data-studio]").getAttribute("data-studio");

async function open(p:Page,count:number){
  const blocks=Array.from({length:count},(_,i)=>{
    const n=i+1,kind="heading",text="港で見た色 "+String(n).padStart(3,"0");
    return [...(i?[{kind:"break",id:"b"+n}]:[]),{kind,text,id:"p"+n}];
  }).flat();
  const chooser=p.waitForEvent("filechooser");
  await button(p,"原稿 JSON を開く").click();
  await (await chooser).setFiles({name:"color.json",mimeType:"application/json",
    buffer:Buffer.from(JSON.stringify({paper:{footer:"{page} / {pages}"},blocks}))});
  await p.locator('canvas[data-revision][data-sheet="1"]').waitFor();
}
async function at(p:Page,n:number,rail=true){
  await p.waitForFunction(([n,rail])=>{
    const c=document.querySelector<HTMLCanvasElement>("canvas[data-revision]");
    const number=document.querySelector<HTMLInputElement>('input[aria-label="ページ番号"]');
    const active=document.querySelector<HTMLElement>(".folio-strip [aria-current=page]")?.parentElement;
    if(!c||Number(c.dataset.sheet)!==n||Number(number?.value)!==n)return false;
    if(!rail)return true;
    const mini=active?.querySelector<HTMLCanvasElement>("canvas[data-picture]");
    return Number(active?.dataset.preview)===n&&mini&&mini.dataset.picture===c.dataset.revision;
  },[n,rail] as const);
}
const pixels=async(p:Page,n:number)=>p.locator('[data-preview="'+n+'"] canvas[data-picture]')
  .evaluate(c=>(c as HTMLCanvasElement).toDataURL());
async function settle(p:Page,count:number){
  await p.waitForFunction(count=>{
    const studio=document.querySelector<HTMLElement>("[data-studio]");
    const c=document.querySelector<HTMLCanvasElement>("canvas[data-revision]");
    const mini=document.querySelector<HTMLCanvasElement>(".folio-thumb:has([aria-current=page]) canvas[data-picture]");
    return studio&&c&&mini&&c.dataset.revision===studio.dataset.studio&&
      mini.dataset.picture===studio.dataset.studio&&document.querySelectorAll(".folio-thumb").length===count;
  },count);
}
describe("ページの縮小表示と紙面の選択",()=>{
  it("長い原稿でスクロール・キー・検索が同期し、表示範囲の外には画像を溜めない",async()=>{
    const {page:p,context,problems}=await openApp(app,{width:1320,height:820});
    try{
      await open(p,128);await at(p,1);
      const first=await pixels(p,1);
      expect(await p.locator(".folio-thumb").count()).toBe(128);
      await card(p,1).press("End");await at(p,128);
      expect(await pixels(p,128)===first).toBe(false);
      await p.keyboard.press("ArrowUp");await at(p,127);
      await p.keyboard.press("PageUp");await at(p,126);
      await p.keyboard.press("Home");await at(p,1);
      // A user fling must update the rail; rendering a rail must not change the page.
      await p.locator(".folio-scroll").evaluate(el=>{el.scrollTop=el.scrollHeight;});
      await at(p,128);
      expect(await p.locator(".folio-strip canvas").count()).toBeLessThanOrEqual(7);
      expect(await p.locator(".folio-sheet canvas").count()).toBeLessThanOrEqual(5);
      await p.getByLabel("ページ番号").fill("4");
      await p.getByLabel("ページ番号").press("Enter");await at(p,4);
      await p.keyboard.press("Control+f");
      await p.keyboard.type("102");
      const hit=p.locator(".folio-results mark");await hit.waitFor();
      expect(await p.locator(".folio-search details").getAttribute("open")).toBeNull();
      await hit.click();await at(p,102,false);
      expect(await p.locator("#studio-text").inputValue()).toBe("港で見た色 102");
      await button(p,"ページへ").click();await at(p,102);
      expect(await block(p,102).getAttribute("aria-pressed")).toBe("true");
      await card(p,102).press("Home");await at(p,1);
      expect(await pixels(p,1)===first).toBe(true);
      expect(problems).toEqual([]);
    }finally{await context.close();}
  },90_000);
  it("2ページにまたがる選択、改ページ提案、前後の切替、履歴と保存で古い画像や権限を使わない",async()=>{
    const {page:p,context,problems}=await openApp(app,{width:1390,height:912});
    try{
      await open(p,4);await at(p,1);
      const before=await revision(p);
      const initial=await pixels(p,1);
      await button(p,"複数選択").click();
      await block(p,1).click();await card(p,3).click();await at(p,3);await block(p,3).click();
      await p.locator(".folio-picking button").click();
      await button(p,"下見を許可").click();
      const g=await p.evaluate(()=>window.pdfEditorProposal!.read()!);
      expect(g.scope).toEqual({kind:"selection",ids:["p1","p3"]});
      expect(g.blocks.map(b=>b.id)).toEqual(["p1","p3"]);
      const packet={base:g.base,request:g.request,ops:[
        {op:"replace",id:"p1",find:"港",with:"海辺"},
        {op:"insert",after:"p3",block:{id:"extra",kind:"break"}},
      ]};
      const reply=await p.evaluate(packet=>window.pdfEditorProposal!.propose(packet),packet);
      expect(reply).toMatchObject({ok:true});
      await at(p,1);
      expect(await p.evaluate(()=>"pdfEditorProposal" in window)).toBe(false);
      expect(await revision(p)).toBe(before);
      expect(await p.locator(".folio-thumb").count()).toBe(5);
      const final=await pixels(p,1);expect(final===initial).toBe(false);
      await card(p,5).click();await at(p,5);
      await button(p,"変更前").click();await at(p,4);
      expect(await button(p,"一括反映").count()).toBe(0);
      await card(p,1).click();await at(p,1);
      expect(await pixels(p,1)===initial).toBe(true);
      for(let i=0;i<3;i++){
        await button(p,"変更後").click();await button(p,"変更前").click();
      }
      await button(p,"変更後").click();await at(p,1);
      expect(await pixels(p,1)===final).toBe(true);
      await button(p,"一括反映").click();await settle(p,5);
      await button(p,"元に戻す").click();await settle(p,4);
      await card(p,1).click();await at(p,1);
      expect(await pixels(p,1)===initial).toBe(true);
      await button(p,"やり直す").click();await settle(p,5);
      const saved=await revision(p);
      await button(p,"保存").click();
      const download=p.waitForEvent("download");
      await p.getByText("編集用を保存",{exact:true}).click();
      const file=readFileSync(await (await download).path());
      await button(p,"保存先を確認した").click();await button(p,"開始画面へ").click();
      await upload(p,"again.pdf",file);await at(p,1);
      expect(await revision(p)).toBe(saved);
      expect(await pixels(p,1)===final).toBe(true);
      expect(await p.locator(".folio-thumb").count()).toBe(5);
      expect(await p.evaluate(()=>"pdfEditorProposal" in window)).toBe(false);
      expect(problems).toEqual([]);
    }finally{await context.close();}
  },90_000);
  it("指でページを選び、大きさが変わっても同じ紙面の文字を編集できる",async()=>{
    const p=await app.browser.newPage({viewport:{width:390,height:844},hasTouch:true,isMobile:true});
    const errors:string[]=[];
    p.on("pageerror",e=>errors.push(e.message));
    p.on("request",r=>{
      if(!/^(blob|data):/.test(r.url())&&(!r.url().startsWith(app.url)||r.method()!=="GET"))errors.push(r.url());
    });
    try{
      await p.goto(app.url);await open(p,6);
      await button(p,"ページ").tap();await at(p,1);
      await card(p,4).tap();await at(p,4,false);
      expect(await p.locator(".folio-strip").isVisible()).toBe(false);
      await p.setViewportSize({width:320,height:640});
      await block(p,4).tap();
      expect(await p.locator("#studio-text").inputValue()).toBe("港で見た色 004");
      await button(p,"用紙に戻る").tap();
      await button(p,"ページ").tap();await at(p,4);
      await p.setViewportSize({width:812,height:375});
      await card(p,6).tap();await at(p,6,false);
      expect(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
      expect(errors).toEqual([]);
    }finally{await p.close();}
  },90_000);
});
