import { useMemo, useState } from "react";
import { PdfDocument, PdfError } from "@pdf-editor/core";
import { PdfView } from "./view/PdfView";

type Loaded = { name: string; size: number } & ({ doc: PdfDocument } | { error: string });
/** 読めて、中身まで見られる状態になった文書と、そのとき使ったパスワード */
type Opened = { doc: PdfDocument; password: string };

export function App() {
  const [file, setFile] = useState<Loaded | null>(null);
  const [opened, setOpened] = useState<Opened | null>(null);
  const [password, setPassword] = useState("");
  const [wrongPassword, setWrongPassword] = useState(false);

  async function onChange(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    if (!f) return;
    // ファイルはブラウザ内だけで読む。外部には送らない。
    const data = new Uint8Array(await f.arrayBuffer());
    setPassword("");
    setWrongPassword(false);
    setOpened(null);
    try {
      const doc = PdfDocument.load(data);
      setFile({ name: f.name, size: f.size, doc });
      if (!doc.needsPassword && !doc.securityError) setOpened({ doc, password: "" });
    } catch (err) {
      if (!(err instanceof PdfError)) throw err;
      setFile({ name: f.name, size: f.size, error: err.message });
    }
  }

  function onUnlock(e: React.FormEvent) {
    e.preventDefault();
    if (!file || !("doc" in file)) return;
    const ok = file.doc.unlock(password);
    setWrongPassword(!ok);
    if (ok) setOpened({ doc: file.doc, password });
  }

  // 画面は保存するバイト列（前の版を残さない書き直し）から描く。見えているもの＝保存されるもの
  const view = useMemo(() => {
    if (!opened) return null;
    try {
      return { data: opened.doc.rewrite(), pages: opened.doc.getPages().map((p) => ({ ref: p.ref })) };
    } catch (err) {
      // 書き出せない文書（カタログがないなど）は、描くものもない
      if (!(err instanceof PdfError)) throw err;
      return { error: err.message };
    }
  }, [opened]);

  return (
    <div style={{ fontFamily: "system-ui, sans-serif", minHeight: "100vh", display: "flex", flexDirection: "column" }}>
      <header style={{ padding: "12px 24px", borderBottom: "1px solid #ddd" }}>
        <h1 style={{ fontSize: 20, margin: "0 0 8px" }}>pdf-editor</h1>
        <input type="file" accept="application/pdf" onChange={onChange} />
        {file && (
          <dl style={{ margin: "8px 0 0" }}>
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
      </header>
      <main style={{ flex: 1, background: "#e8e8e8", padding: 16 }}>
        {view &&
          ("error" in view ? (
            <p role="alert">この文書は書き出せないため、表示できません：{view.error}</p>
          ) : (
            <PdfView data={view.data} password={opened!.password} pages={view.pages} />
          ))}
      </main>
      <footer style={{ padding: "8px 24px", fontSize: 12, color: "#555" }}>
        ページの描画に pdf.js（
        <a href={`${import.meta.env.BASE_URL}pdfjs/LICENSE`}>Apache License 2.0</a>）を使っています。
      </footer>
    </div>
  );
}
