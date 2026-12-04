import { useState } from "react";
import { readPdfVersion } from "@pdf-editor/core";

type Loaded = { name: string; size: number; version: string | null };

export function App() {
  const [file, setFile] = useState<Loaded | null>(null);

  async function onChange(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    if (!f) return;
    // ファイルはブラウザ内だけで読む。外部には送らない。
    const data = new Uint8Array(await f.arrayBuffer());
    setFile({ name: f.name, size: f.size, version: readPdfVersion(data) });
  }

  return (
    <main style={{ fontFamily: "system-ui, sans-serif", padding: 24 }}>
      <h1>pdf-editor</h1>
      <input type="file" accept="application/pdf" onChange={onChange} />
      {file && (
        <p>
          {file.name} — {file.size.toLocaleString()} bytes — PDF {file.version ?? "（ヘッダーなし）"}
        </p>
      )}
    </main>
  );
}
