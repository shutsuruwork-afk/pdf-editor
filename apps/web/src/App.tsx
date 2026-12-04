import { useState } from "react";
import { PdfDocument, PdfError } from "@pdf-editor/core";

type Loaded =
  | { name: string; size: number; version: string | null; pages: number; recovered: boolean; encrypted: boolean }
  | { name: string; size: number; error: string };

export function App() {
  const [file, setFile] = useState<Loaded | null>(null);

  async function onChange(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    if (!f) return;
    // ファイルはブラウザ内だけで読む。外部には送らない。
    const data = new Uint8Array(await f.arrayBuffer());
    try {
      const doc = PdfDocument.load(data);
      setFile({
        name: f.name,
        size: f.size,
        version: doc.version,
        pages: doc.getPages().length,
        recovered: doc.recovered,
        encrypted: doc.isEncrypted,
      });
    } catch (err) {
      if (!(err instanceof PdfError)) throw err;
      setFile({ name: f.name, size: f.size, error: err.message });
    }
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
              <dd>{file.version ?? "（ヘッダーなし）"}</dd>
              <dt>ページ数</dt>
              <dd>{file.pages}</dd>
              {file.recovered && <dd>※ 目次（xref）が壊れていたため、ファイル全体から組み立て直しました</dd>}
              {file.encrypted && <dd>※ 暗号化されています（中身の表示はまだ対応していません）</dd>}
            </>
          )}
        </dl>
      )}
    </main>
  );
}
