import { useState } from "react";
import { PdfDocument, PdfError } from "@pdf-editor/core";

type Loaded = { name: string; size: number } & ({ doc: PdfDocument } | { error: string });

export function App() {
  const [file, setFile] = useState<Loaded | null>(null);
  const [password, setPassword] = useState("");
  const [wrongPassword, setWrongPassword] = useState(false);
  const [, rerender] = useState(0);

  async function onChange(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    if (!f) return;
    // ファイルはブラウザ内だけで読む。外部には送らない。
    const data = new Uint8Array(await f.arrayBuffer());
    setPassword("");
    setWrongPassword(false);
    try {
      setFile({ name: f.name, size: f.size, doc: PdfDocument.load(data) });
    } catch (err) {
      if (!(err instanceof PdfError)) throw err;
      setFile({ name: f.name, size: f.size, error: err.message });
    }
  }

  function onUnlock(e: React.FormEvent) {
    e.preventDefault();
    if (!file || !("doc" in file)) return;
    setWrongPassword(!file.doc.unlock(password));
    rerender((n) => n + 1);
  }

  return (
    <main style={{ fontFamily: "system-ui, sans-serif", padding: 24 }}>
      <h1>pdf-editor</h1>
      <input type="file" accept="application/pdf" onChange={onChange} />
      {file && (
        <dl>
          <dt>ファイル</dt>
          <dd>
            {file.name}（{file.size.toLocaleString()} バイト）
          </dd>
          {"error" in file ? (
            <>
              <dt>読み込み</dt>
              <dd>失敗：{file.error}</dd>
            </>
          ) : (
            <>
              <dt>PDF のバージョン</dt>
              <dd>{file.doc.version ?? "（ヘッダーなし）"}</dd>
              <dt>ページ数</dt>
              <dd>{file.doc.getPages().length}</dd>
              {file.doc.recovered && <dd>※ 目次（xref）が壊れていたため、ファイル全体から組み立て直しました</dd>}
              {file.doc.isEncrypted && (
                <>
                  <dt>暗号化</dt>
                  <dd>
                    {file.doc.securityError
                      ? `対応していない方式です（${file.doc.securityError}）`
                      : file.doc.needsPassword
                        ? "パスワードが必要です"
                        : `解除済み（R${file.doc.security?.revisionNumber}${file.doc.security?.isOwner ? "・所有者" : ""}）`}
                  </dd>
                  {file.doc.needsPassword && (
                    <dd>
                      <form onSubmit={onUnlock}>
                        <input
                          type="password"
                          aria-label="パスワード"
                          value={password}
                          onChange={(e) => setPassword(e.target.value)}
                        />
                        <button type="submit">開く</button>
                        {wrongPassword && <span role="alert">　パスワードが違います</span>}
                      </form>
                    </dd>
                  )}
                </>
              )}
            </>
          )}
        </dl>
      )}
    </main>
  );
}
