import { useEffect, useState } from "react";
import { DocWorker } from "./edit/client";

export function RecoveryMode({worker}:{worker:DocWorker}){
  const [on,setOn]=useState(worker.recoveryActive);
  const [busy,setBusy]=useState(false),[state,setState]=useState(""),[error,setError]=useState("");
  useEffect(()=>{
    worker.onRecovery=s=>{if(s==="off"){setOn(false);setState("");return;}setState({waiting:"最新の入力を確認中",ready:"復旧用コピーを更新済み",unavailable:"この版の復旧用コピーはありません"}[s]);};
    return ()=>{worker.onRecovery=null;};
  },[worker]);
  async function toggle(){
    setBusy(true);setError("");
    try{
      if(worker.recoveryActive){await worker.disableRecovery();setOn(false);setState("");}
      else{
        if(!window.confirm("編集中の内容を、このブラウザで再開できるよう暗号化して保存します。このブラウザを操作できる人には復旧できる場合があります。続けますか？"))return;
        await worker.enableRecovery();setOn(true);setState("編集後、復旧用コピーを作ります");
      }
    }catch(e){setError(e instanceof Error?e.message:"復旧用コピーを設定できません。");}
    finally{setBusy(false);}
  }
  return <span className="recovery-mode">
    <button type="button" disabled={busy} aria-pressed={on} onClick={()=>void toggle()}>{on?"復旧用コピーを停止・破棄":"クラッシュ時の復旧を有効にする"}</button>
    {state&&<small role="status">{state}</small>}{error&&<small role="alert">{error}</small>}
  </span>;
}

export function RecoveryDoor(){
  const [selected,choose]=useState<File|null>(null);
  const [busy,setBusy]=useState(false),[notice,setNotice]=useState("");
  async function operate(discard=false){
    if(!discard&&!selected)return;
    if(discard&&!window.confirm("このブラウザの復旧用コピーを破棄しますか？元のファイルは変更しません。"))return;
    setBusy(true);setNotice("");
    const worker=new DocWorker();
    try{
      if(discard){await worker.ask(id=>({type:"recoveryDiscard",id}));choose(null);setNotice("復旧用コピーを破棄しました。");return;}
      const original=selected!;
      if(original.size>32*1024*1024)throw new Error("復旧できる元のPDFは32MBまでです。");
      const source=new Uint8Array(await original.arrayBuffer());
      const bytes=await worker.ask<Uint8Array<ArrayBuffer>|null>(id=>({type:"recoveryRead",id,source,passphrase:""}),[source.buffer]);
      if(!bytes){setNotice("復旧できるコピーがありません。");return;}
      const copy=new File([bytes],original.name.replace(/\.pdf$/i,"")+"-復旧.pdf",{type:"application/pdf"});
      const url=URL.createObjectURL(copy),a=document.createElement("a");
      a.href=url;a.download=copy.name;a.click();
      setTimeout(()=>URL.revokeObjectURL(url),1000);
      setNotice("元のPDFと照合し、別のPDFのダウンロードを開始しました。");
    }catch(e){setNotice(e instanceof Error?e.message:"復旧用コピーを確認できません。");}
    finally{worker.terminate();setBusy(false);}
  }
  return <details><summary>クラッシュした作業の復旧</summary>
    <p>元のPDFを選ぶと、最新の復旧用コピーがあれば別のPDFとして取り出せます。上書きはしません。</p>
    <input type="file" accept="application/pdf" aria-label="復旧する元のPDF" disabled={busy}
      onChange={e=>{choose(e.target.files?.[0]??null);setNotice("");}}/>
    <button type="button" disabled={!selected||busy} onClick={()=>void operate()}>照合して復旧PDFをダウンロード</button>
    <button type="button" disabled={busy} onClick={()=>void operate(true)}>復旧用コピーを破棄</button>
    {notice&&<p role="status">{notice}</p>}
  </details>;
}
