import { useEffect, useRef, useState } from "react";

export type UnlockResult = "settled" | "wrong" | "unavailable";

/** 切り替え先だけの解除。作業中のPDFの画面・履歴は後ろに残す。 */
export function OpenPassword({ name, unlock, cancel }: {
  name: string;
  unlock: (password: string) => Promise<UnlockResult>;
  cancel: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const waiting = useRef(false);
  const live = useRef(false);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Exclude<UnlockResult, "settled"> | null>(null);
  useEffect(() => {
    live.current = true;
    const node = dialog.current!;
    node.showModal();
    return () => { live.current = false; node.close(); };
  }, []);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (waiting.current) return;
    waiting.current = true;
    setBusy(true);
    setFailure(null);
    try {
      const answer = await unlock(password);
      if (live.current && answer !== "settled") setFailure(answer);
    } finally {
      waiting.current = false;
      if (live.current) setBusy(false);
    }
  }
  return <dialog ref={dialog} className="selection-transfer" aria-labelledby="open-pdf-password"
    onCancel={e => { e.preventDefault(); cancel(); }}>
    <h2 id="open-pdf-password">パスワードが必要です</h2>
    <p>「{name}」を開くためのパスワードを入力してください。今の編集はそのままです。</p>
    <form onSubmit={e => void submit(e)}>
      <label>パスワード <input type="password" autoFocus value={password} onChange={e => setPassword(e.target.value)} /></label>
      {failure && <p role="alert">{failure === "wrong" ? "パスワードが違います" : "PDFを解除できませんでした。もう一度試してください。"}</p>}
      <div className="paper-actions">
        <button type="button" onClick={cancel}>キャンセル</button>
        <button type="submit" className="paper-main" disabled={busy}>開く</button>
      </div>
    </form>
  </dialog>;
}
