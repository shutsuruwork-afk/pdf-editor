
import {execFileSync} from "node:child_process";
import {readFileSync} from "node:fs";
import {PdfDocument} from "@pdf-editor/core";
import type {Page} from "playwright";
import {afterAll,beforeAll,expect,it} from "vitest";
import {makePdf,openApp,slot,startApp,upload,waitRendered,type App,type Obj} from "./helpers/app";

let app:App;
beforeAll(async()=>{app=await startApp();},180_000);
afterAll(async()=>{await app?.close();});
const action=(p:Page,label:string)=>p.getByRole("button",{name:label,exact:true});
const downloadOnly={init:"delete window.showSaveFilePicker;"};
const find=(p:Page)=>p.getByRole("searchbox",{name:"文書を検索"});
const text=(data:Buffer)=>execFileSync("pdftotext",["-raw","-","-"],{input:data,encoding:"utf8"});
const rev=(p:Page)=>p.locator("main[data-revision]").getAttribute("data-revision");
const ready=(p:Page,n:number,sheet=1)=>p.locator("main[data-revision='"+n+"'] [data-page='"+sheet+"'][data-rendered-revision='"+n+"']").waitFor();
const pixels=(p:Page,n:number)=>slot(p,n).locator("canvas").first().evaluate(c=>(c as HTMLCanvasElement).toDataURL());
const small=(p:Page,n:number,r:number)=>p.locator('.page-rail [data-thumb="'+n+'"] canvas[data-thumb-revision="'+r+'"]');

async function save(p:Page,keptCopy=false){
  const event=p.waitForEvent("download");
  await action(p,"保存").click();
  if(keptCopy)await action(p,"同じ文字を残して保存").click();
  const f=await (await event).path();
  execFileSync("qpdf",["--check",f]);
  return readFileSync(f);
}

function ordinary(signed=false){
  return makePdf([
    "<< /Type /Catalog /Pages 2 0 R"+(signed?" /Perms << /DocMDP 8 0 R >>":"")+" >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 595] /Contents 5 0 R /Resources << /Font << /T 7 0 R >> >> >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 595] /Rotate 90 /Contents 6 0 R /Resources << /Font << /T 7 0 R >> >> >>",
    {dict:"",stream:"0.96 0.92 0.85 rg 0 0 420 595 re f 0 0 0 rg BT /T 18 Tf 30 520 Td (Maple Maple) Tj 0 -45 Td (Plate left.) Tj 3 Tr 0 -55 Td (Private guide) Tj ET"},
    {dict:"",stream:"0.85 0.92 0.98 rg 0 0 420 595 re f 0 0 0 rg BT /T 18 Tf 42 485 Td (Rotated note.) Tj ET"},
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    signed?"<< /Type /Sig /ByteRange [0 15 39 20] /Contents <1122> >>":"null",
  ]);
}
async function mark(p:Page,title:string,sheet=1){
  await p.getByText("書き足し",{exact:true}).click();
  await action(p,title+"を追加").click();
  const paper=slot(p,sheet);
  await paper.locator(".desk-placement").waitFor();
  await paper.scrollIntoViewIfNeeded();
  const rect=(await paper.boundingBox())!;
  const {x,y,width:w,height:h}=rect;
  await p.mouse.move(x+w*.13,y+h*.27);
  await p.mouse.down();
  await p.mouse.move(x+w*.81,y+h*.43,{steps:8});
  await p.mouse.up();
  return p.getByRole("dialog",{name:title+"を書き足す"});
}

it("normally edits, checks, undoes and reopens a newly created one-page PDF",async()=>{
  const {page:p,context,problems}=await openApp(app,{width:1360,height:950,...downloadOnly});
  try{
    await p.getByText("白紙から作る",{exact:true}).click();
    await ready(p,0);
    await p.getByText("書き足しから文字や図を入れられます",{exact:true}).waitFor();
    const blank=await save(p);
    const saved=PdfDocument.load(new Uint8Array(blank));
    expect(saved.catalog?.get("PieceInfo")).toBeUndefined();
    expect(saved.getPages()).toHaveLength(1);
    expect(saved.getPages()[0]!.dict.get("MediaBox")).toEqual([0,0,595.28,841.89]);
    expect(text(blank).trim()).toBe("");
    await small(p,1,0).waitFor();
    expect(await p.locator("[data-studio]").count()).toBe(0);
    const before=await pixels(p,1),dialog=await mark(p,"文字");
    await dialog.getByLabel("入れる文字").fill("六月の観測記録。");
    await dialog.getByRole("button",{name:"書き足しを下見"}).click();
    await dialog.locator(".paper-compare canvas,[role=alert]").last().waitFor();
    expect(await dialog.getByRole("alert").allTextContents()).toEqual([]);
    expect(await rev(p)).toBe("0");
    expect(await pixels(p,1)).toBe(before);
    await dialog.getByRole("button",{name:"枠に書き足す"}).click();
    await ready(p,1);
    expect(text(await save(p))).toContain("六月の観測記録。");
    await p.getByText("ダウンロードを開始しました。保存先を確認してください",{exact:true}).waitFor();
    const leave=p.waitForEvent("dialog");
    const click=action(p,"最初の画面へ戻る").click();
    const ask=await leave;
    expect(ask.message()).toMatch(/保存していない変更/);
    await ask.dismiss();await click;
    expect(await rev(p)).toBe("1");
    await action(p,"元に戻す").click();await ready(p,2);
    expect(await pixels(p,1)).toBe(before);
    await action(p,"やり直す").click();await ready(p,3);
    const out=await save(p),after=await pixels(p,1);
    p.on("dialog",d=>void d.accept());
    await upload(p,"六月.pdf",out);await ready(p,0);
    await p.getByText("六月.pdf",{exact:true}).waitFor();
    expect(await pixels(p,1)).toBe(after);
    await action(p,"検索").click();await find(p).fill("観測記録");
    await p.locator(".desk-result").first().waitFor();
    expect(await p.locator(".desk-result").count()).toBe(1);
    expect(await p.locator("[data-studio]").count()).toBe(0);
    expect(problems).toEqual([]);
  }finally{await context.close();}
},80_000);

it("replaces only the second visible match, keeps paper stable and clears the selection from the empty rail",async()=>{
  const {page:p,context,problems}=await openApp(app,{width:1400,height:960,...downloadOnly});
  try{
    const input=ordinary();
    await upload(p,"existing.pdf",input);await ready(p,0);
    await p.getByText("文字をクリックすると、その行を書き換えられます",{exact:true}).waitFor();
    const before=await pixels(p,1),rect=(await slot(p,1).boundingBox())!;
    // Closed menus do not own any floating box over the visible paper.
    const boxed=p.locator(".desk-zoom > .desk-zoom-choices").first();
    expect(await boxed.boundingBox()).toBeNull();
    const zoom=p.locator('summary[aria-label="表示倍率"]');
    await zoom.click();
    expect(await boxed.boundingBox()).not.toBeNull();
    await zoom.click();
    expect(await boxed.boundingBox()).toBeNull();

    await small(p,1,0).waitFor();await small(p,2,0).waitFor();
    const turn=await small(p,2,0).evaluate((n:HTMLCanvasElement)=>[n.width,n.height]);
    expect(turn[0]).toBeGreaterThan(turn[1]!);
    await p.keyboard.press("Control+f");
    await find(p).fill("Private guide");
    await p.getByText("一致する文字は見つかりませんでした。",{exact:true}).waitFor();
    await find(p).fill("Maple");
    await p.locator(".desk-result").nth(1).click();
    await p.getByText("選んだ箇所を置換",{exact:true}).click();
    await p.getByLabel("置換後の文字").fill("Lake");
    await action(p,"変更を下見").click();
    const dialog=p.getByRole("dialog",{name:"置換の下見"});
    await dialog.locator(".paper-compare canvas").last().waitFor();
    expect(await pixels(p,1)).toBe(before);
    await dialog.getByRole("button",{name:"この1か所を反映"}).click();
    await ready(p,1);
    const after=await save(p,true);
    expect(text(after)).toBe(text(input).replace("Maple Maple","Maple Lake"));
    const r=(await slot(p,1).boundingBox())!;
    expect(r.y).toBeCloseTo(rect.y,0);
    await action(p,"検索を閉じる").click();
    await action(p,"元に戻す").click();await ready(p,2);
    expect(await pixels(p,1)).toBe(before);
    await p.mouse.click(rect.x+rect.width*(40/420),rect.y+rect.height*(75/595));
    await p.locator("[data-caret]").waitFor({state:"attached"});
    const rail=(await p.getByRole("navigation",{name:"ページ一覧"}).boundingBox())!;
    await p.mouse.click(rail.x+5,rail.y+rail.height-15);
    expect(await p.locator("[data-caret]").count()).toBe(0);
    await action(p,"2 ページへ移る").click();await waitRendered(p,2);
    expect(problems).toEqual([]);
  }finally{await context.close();}
},75_000);

it("keeps search reachable on a narrow screen, while a signed source stays read-only",async()=>{
  const {page:p,context,problems}=await openApp(app,{width:390,height:840,...downloadOnly});
  try{
    await upload(p,"signed.pdf",ordinary(true));await ready(p,0);
    await p.getByText("電子署名を保護しています",{exact:true}).waitFor();
    expect(await action(p,"保存").isDisabled()).toBe(true);
    await action(p,"検索").click();await find(p).fill("Maple");
    await p.locator(".desk-result").first().click();
    await find(p).waitFor({state:"hidden"});
    await p.locator('[data-page="1"] [data-search-light]').first().waitFor();
    expect(await p.locator("html").evaluate(n=>n.scrollWidth<=n.clientWidth+1)).toBe(true);
    const file=(await slot(p,1).boundingBox())!;
    await p.mouse.click(file.x+file.width*(40/420),file.y+file.height*(75/595));
    await p.keyboard.insertText("X");
    expect(await rev(p)).toBe("0");
    const downloads:string[]=[];p.on("download",f=>downloads.push(f.suggestedFilename()));
    await p.keyboard.press("Control+s");
    expect(downloads).toEqual([]);
    expect(problems).toEqual([]);
  }finally{await context.close();}
},60_000);

it("only keeps nearby or active editing layers, without dismissing a remote caret",async()=>{
  const pages=24,objects:Obj[]=[
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count "+pages+" /Kids ["+Array.from({length:pages},(_,i)=>(4+2*i)+" 0 R").join(" ")+"] >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  for(let i=0;i<pages;i++){
    objects.push("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 595] /Contents "+(5+2*i)+" 0 R /Resources << /Font << /T 3 0 R >> >> >>");
    objects.push({dict:"",stream:"BT /T 18 Tf 36 500 Td (Sheet "+(i+1)+") Tj ET"});
  }
  const {page:p,context,problems}=await openApp(app,{width:1280,height:900,...downloadOnly});
  try{
    await upload(p,"long.pdf",makePdf(objects));await ready(p,0);
    const last=slot(p,pages);
    expect(await last.locator("[data-overlay]").count()).toBe(0);
    expect(await p.locator("main [data-overlay]").count()).toBeLessThan(10);
    await action(p,"24 ページへ移る").click();await waitRendered(p,pages);
    const dims=(await last.boundingBox())!;
    await p.mouse.click(dims.x+dims.width*46/420,dims.y+dims.height*89/595);
    await last.locator(".edit-input").waitFor();
    await p.evaluate(()=>window.scrollTo(0,0));
    await last.locator('div[role="img"] canvas').waitFor({state:"detached"});
    expect(await last.locator(".edit-input").evaluate(n=>n===document.activeElement)).toBe(true);
    const side=(await p.getByRole("navigation",{name:"ページ一覧"}).boundingBox())!;
    await p.mouse.click(side.x+3,side.y+350);
    await last.locator("[data-overlay]").waitFor({state:"detached"});
    expect(problems).toEqual([]);
  }finally{await context.close();}
},60_000);
