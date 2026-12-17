// クラッシュしたときの復旧（docs/recovery.md）：開いた文書で有効にする切り替えと、最初の画面で取り出す所。
// 中身（暗号・端末の中の置き場・版が変わったら消す）は、文書を持つ worker（edit/worker.ts・edit/recovery-slot.ts）。
import { useEffect, useState } from "react";
import { DocWorker } from "./edit/client";
import type { RecoveryState } from "./edit/protocol";

const STATE: Record<RecoveryState, string> = {
  waiting: "最新の入力を待っています",
  ready: "復旧用コピーを更新しました",
  unavailable: "この版の復旧用コピーは作れません",
};

/** 開いた文書で、クラッシュしたときの復旧を有効にする・やめる */
export function RecoveryMode({ worker }: { worker: DocWorker }) {
  const [on, setOn] = useState(worker.recoveryActive);
  const [busy, setBusy] = useState(false);
  const [state, setState] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    worker.onRecovery = (s) => {
      if (s === "off") {
        setOn(false);
        setState("");
      } else setState(STATE[s]);
    };
    return () => {
      worker.onRecovery = null;
    };
  }, [worker]);
  async function toggle() {
    setBusy(true);
    setError("");
    try {
      if (worker.recoveryActive) {
        await worker.disableRecovery();
        setOn(false);
        setState("");
      } else {
        if (!window.confirm("編集中の内容を、このブラウザの中に暗号化して残し、落ちたときに取り出せるようにします。このブラウザを操作できる人には取り出せる場合があります。続けますか？")) return;
        await worker.enableRecovery();
        setOn(true);
        setState("編集すると、復旧用コピーを作ります");
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "復旧用コピーを設定できません。");
    } finally {
      setBusy(false);
    }
  }
  // 道具の行の小さな切り替え（押した状態＝有効）。今の状態は、押す所の説明と、読み上げの知らせで伝える
  const title = on ? `クラッシュ時の復旧：有効（${state || "編集すると、復旧用コピーを作ります"}）。押すと、やめて復旧用コピーを消します` : "クラッシュ時の復旧を有効にする：編集を、このブラウザの中に暗号化して残します";
  return (
    <span className="recovery-mode">
      <button type="button" className="quiet" disabled={busy} aria-pressed={on} title={title} onMouseDown={(e) => e.preventDefault()} onClick={() => void toggle()}>
        復旧用コピー
      </button>
      <span className="visually-hidden" role="status">{state}</span>
      {error && <small role="alert">{error}</small>}
    </span>
  );
}

/** 最初の画面：元のPDFを選んで照合し、復旧用コピーを別のPDFとして取り出す（元には上書きしない） */
export function RecoveryDoor() {
  const [selected, choose] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  // 開いたときだけ中身を置く：最初の画面のファイルの入力欄は、閉じているあいだ「PDF を開く」の一つだけ
  const [open, setOpen] = useState(false);
  async function operate(discard = false) {
    if (!discard && !selected) return;
    if (discard && !window.confirm("このブラウザの復旧用コピーを破棄しますか？元のファイルは変更しません。")) return;
    setBusy(true);
    setNotice("");
    const worker = new DocWorker();
    try {
      if (discard) {
        await worker.ask((id) => ({ type: "recoveryDiscard", id }));
        choose(null);
        setNotice("復旧用コピーを破棄しました。");
        return;
      }
      const original = selected!;
      if (original.size > 32 * 1024 * 1024) throw new Error("復旧できる元のPDFは32MBまでです。");
      const source = new Uint8Array(await original.arrayBuffer());
      const bytes = await worker.ask<Uint8Array<ArrayBuffer> | null>((id) => ({ type: "recoveryRead", id, source }), [source.buffer]);
      if (!bytes) {
        setNotice("復旧できるコピーがありません。");
        return;
      }
      const copy = new File([bytes], `${original.name.replace(/\.pdf$/i, "")}-復旧.pdf`, { type: "application/pdf" });
      const url = URL.createObjectURL(copy);
      const a = document.createElement("a");
      a.href = url;
      a.download = copy.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setNotice("元のPDFと照合し、別のPDFとしてダウンロードを始めました。");
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "復旧用コピーを確かめられません。");
    } finally {
      worker.terminate();
      setBusy(false);
    }
  }
  return (
    <details className="recovery-door" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>クラッシュした作業の復旧</summary>
      {open && <>
        <p>元のPDFを選ぶと、復旧用コピーがあれば別のPDFとして取り出せます。元のファイルには上書きしません。</p>
        <input type="file" accept="application/pdf" aria-label="復旧する元のPDF" disabled={busy} onChange={(e) => {
          choose(e.target.files?.[0] ?? null);
          setNotice("");
        }} />
        <button type="button" disabled={!selected || busy} onClick={() => void operate()}>照合して復旧PDFをダウンロード</button>
        <button type="button" disabled={busy} onClick={() => void operate(true)}>復旧用コピーを破棄</button>
      </>}
      {notice && <p role="status">{notice}</p>}
    </details>
  );
}
