// 実在のPDFのコーパス（pdf.js のテスト用PDF、scripts/corpus.sh で取得）で、読み込みと保存を確かめる。
// gate でだけ走る（*.gate.test.ts）。qpdf と poppler-utils が必要。
//
// 各ファイルについて、次を守らなければ失敗：
// 1. 読み込み・全オブジェクトの読み出し・全ストリームの展開で、PdfError 以外の例外を出さない。
// 2. 編集せずに保存すると、元とバイト単位で同じ。
// 3. 全オブジェクトを自分自身の値で書き直して保存すると（直列化・暗号化をし直す）：
//    - 元のバイト列が先頭にそのまま残る。
//    - 読み直すと全オブジェクトが同じ値（元のファイル末尾で途切れたストリームは除く）。
//    - 元が組み立て直しなしで読めたなら、保存後も組み立て直しなしで読める。
//    - qpdf --check の判定が元より悪くならない。
//    - 元が組み立て直しなしで読め、poppler の描画が揺らがないなら、描画が1画素も変わらない。
// さらに、ファイルごとの結果（状態・ページ数・組み立て直し・オブジェクト数・展開できないストリーム数）を
// test/corpus/ の基準と比べる。変わったら（改善でも）基準を更新して差分をコミットする：
//   UPDATE_CORPUS_BASELINE=1 GATE=1 pnpm --filter @pdf-editor/core test corpus
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { PdfDocument, PdfError, PdfRef, PdfStream, type PdfObject } from "../../src";

const sources = JSON.parse(readFileSync(new URL("../corpus/sources.json", import.meta.url), "utf8")) as {
  pdfjs: { commit: string };
};
const corpusRoot = process.env.PDF_CORPUS_DIR ?? fileURLToPath(new URL("../../../../.corpus", import.meta.url));
const pdfjs = join(corpusRoot, "pdfjs");
const pdfDir = join(pdfjs, "test", "pdfs");

/** qpdf --check の終了コードの悪さ（0 = 問題なし、3 = 警告、2 = 誤り） */
const qpdfBadness = (status: number | null) => (status === 0 ? 0 : status === 3 ? 1 : 2);
const RENDER_TIMEOUT = 10_000;

function passwords(): Map<string, string> {
  const manifest = JSON.parse(readFileSync(join(pdfjs, "test", "test_manifest.json"), "utf8")) as { file: string; password?: string }[];
  const out = new Map<string, string>();
  for (const m of manifest) if (m.password !== undefined) out.set(m.file.split("/").pop()!, m.password);
  return out;
}

/** 値の比較用。辞書の null の項目は、項目がないのと同じ（§7.3.7）。 */
function key(o: PdfObject): string {
  return JSON.stringify(o, (_, v) =>
    v instanceof Uint8Array ? Buffer.from(v).toString("base64") : v instanceof Map ? [...v].filter(([, x]) => x !== null) : v,
  );
}

/** ストリームの比較用：/Length を除いた辞書（保存では実際の長さを直接書くので変わってよい）と、展開した中身 */
function streamKey(doc: PdfDocument, s: PdfStream): string {
  const dict = new Map(s.dict.map);
  dict.delete("Length");
  let data: string;
  try {
    data = Buffer.from(doc.decodeStream(s)).toString("base64");
  } catch (err) {
    if (!(err instanceof PdfError)) throw err;
    data = `undecodable: ${err.message}`;
  }
  return `${key([...dict.entries()] as unknown as PdfObject)} ${data}`;
}

interface Row {
  status: "ok" | "locked" | "security-error" | "load-error";
  pages: number;
  recovered: boolean;
  objects: number;
  undecodable: number;
}

const rowText = (file: string, r: Row) => [file, r.status, r.pages, r.recovered, r.objects, r.undecodable].join("\t");

export function corpusShard(shard: number, shards: number): void {
  const baselinePath = fileURLToPath(new URL(`../corpus/pdfjs-${shard}.tsv`, import.meta.url));
  const tmp = mkdtempSync(join(tmpdir(), "pdf-editor-corpus-"));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));
  let counter = 0;
  const write = (data: Uint8Array) => {
    const p = join(tmp, `${counter++}.pdf`);
    writeFileSync(p, data);
    return p;
  };
  const qpdf = (path: string, pw: string) => {
    const r = spawnSync("qpdf", ["--check", `--password=${pw}`, path], { timeout: 60_000 });
    if (r.error) throw r.error;
    return qpdfBadness(r.status);
  };
  /** 最初の3ページを描いた画素。描けない・時間切れなら null。 */
  const render = (path: string, pw: string): Buffer[] | null => {
    const prefix = join(tmp, `r${counter++}`);
    const r = spawnSync("pdftoppm", ["-r", "20", "-l", "3", ...(pw ? ["-upw", pw] : []), path, prefix], { timeout: RENDER_TIMEOUT });
    if (r.error && (r.error as NodeJS.ErrnoException).code === "ENOENT") throw r.error;
    const base = prefix.slice(tmp.length + 1);
    const files = readdirSync(tmp).filter((f) => f.startsWith(`${base}-`)).sort();
    const out = files.map((f) => readFileSync(join(tmp, f)));
    for (const f of files) rmSync(join(tmp, f));
    return r.status === 0 && out.length > 0 ? out : null;
  };
  const same = (a: Buffer[], b: Buffer[]) => a.length === b.length && a.every((x, i) => x.equals(b[i]!));

  describe(`pdf.js corpus, shard ${shard + 1}/${shards}`, () => {
    it("reads, saves and re-saves every file faithfully", () => {
      expect(existsSync(join(pdfjs, ".commit")), "コーパスがない：bash scripts/corpus.sh").toBe(true);
      expect(readFileSync(join(pdfjs, ".commit"), "utf8").trim()).toBe(sources.pdfjs.commit);
      const pw = passwords();
      const files = readdirSync(pdfDir).filter((f) => f.endsWith(".pdf")).sort().filter((_, i) => i % shards === shard);
      expect(files.length).toBeGreaterThan(200);

      const failures: string[] = [];
      const rows: string[] = [];
      for (const file of files) {
        const fail = (what: string) => failures.push(`${file}: ${what}`);
        const data = new Uint8Array(readFileSync(join(pdfDir, file)));
        const password = pw.get(file) ?? "";
        const row: Row = { status: "ok", pages: 0, recovered: false, objects: 0, undecodable: 0 };
        let doc: PdfDocument | null = null;
        try {
          doc = PdfDocument.load(data, { password });
          row.pages = doc.getPages().length;
          for (const [num, e] of [...doc.entries]) {
            if (e.type === 0) continue;
            const v = doc.getObject(num, e.type === 1 ? e.gen : 0);
            if (v === null) continue;
            row.objects++;
            if (v instanceof PdfStream) {
              try {
                doc.decodeStream(v);
              } catch (err) {
                if (!(err instanceof PdfError)) throw err;
                row.undecodable++;
              }
            }
          }
          row.recovered = doc.recovered;
          if (doc.securityError) row.status = "security-error";
          else if (doc.needsPassword) row.status = "locked";
        } catch (err) {
          if (err instanceof PdfError) row.status = "load-error";
          else fail(`crashed while reading: ${(err as Error)?.stack ?? err}`);
        }
        rows.push(rowText(file, row));
        if (!doc) continue;

        // 2. 編集なし
        if (!Buffer.from(doc.save()).equals(Buffer.from(data))) fail("saving without changes changed the bytes");
        if (row.status !== "ok") continue;

        // 3. 全オブジェクトを書き直す
        const encrypt = doc.trailer.get("Encrypt");
        const values = new Map<number, [PdfRef, PdfObject]>();
        for (const [num, e] of doc.entries) {
          if (e.type === 0 || (encrypt instanceof PdfRef && encrypt.num === num)) continue;
          const ref = new PdfRef(num, e.type === 1 ? e.gen : 0);
          const v = doc.getObject(ref.num, ref.gen);
          if (v !== null) values.set(num, [ref, v]);
        }
        let saved: Uint8Array;
        try {
          for (const [ref, v] of values.values()) doc.setObject(ref, v);
          saved = doc.save();
        } catch (err) {
          fail(`could not save: ${(err as Error)?.stack ?? err}`);
          continue;
        }
        if (!Buffer.from(saved.subarray(0, data.length)).equals(Buffer.from(data))) fail("the original is not a prefix of the saved file");
        let again: PdfDocument;
        try {
          again = PdfDocument.load(saved, { password });
        } catch (err) {
          fail(`could not read the saved file: ${(err as Error)?.stack ?? err}`);
          continue;
        }
        const diffs: number[] = [];
        for (const [num, [ref, v]] of values) {
          const w = again.getObject(ref.num, ref.gen);
          if (v instanceof PdfStream) {
            // 元のファイル末尾で途切れたストリームは、後ろに足したものまで中身として読まれる（終わりの印がないため）
            if (v.offset + v.raw.length === data.length) continue;
            if (!(w instanceof PdfStream) || streamKey(doc, v) !== streamKey(again, w)) diffs.push(num);
          } else if (key(v) !== key(w)) {
            diffs.push(num);
          }
        }
        if (diffs.length > 0) fail(`objects read back differently: ${diffs.slice(0, 10).join(", ")}`);
        if (!doc.recovered && again.recovered) fail("the saved file needed reconstruction");

        const originalPath = write(data);
        const savedPath = write(saved);
        const before = qpdf(originalPath, password);
        const after = qpdf(savedPath, password);
        if (after > before) fail(`qpdf --check got worse (${before} → ${after})`);

        if (!doc.recovered) {
          const a = render(originalPath, password);
          if (a) {
            const b = render(savedPath, password);
            if (!b) fail("poppler renders the original but not the saved file");
            else if (!same(a, b)) {
              const a2 = render(originalPath, password);
              if (a2 && same(a, a2)) fail("rendering changed");
              // a と a2 が違う：poppler の描画そのものが揺らぐファイルなので比べられない
            }
          }
        }
      }

      // 全件の一覧が欲しいとき：CORPUS_REPORT=<ファイル> で失敗をすべて書き出す
      if (process.env.CORPUS_REPORT) writeFileSync(`${process.env.CORPUS_REPORT}.${shard}`, `${failures.join("\n")}\n`);
      if (process.env.UPDATE_CORPUS_BASELINE === "1") {
        writeFileSync(baselinePath, `${rows.join("\n")}\n`);
      } else {
        const baseline = existsSync(baselinePath) ? readFileSync(baselinePath, "utf8").trimEnd().split("\n") : [];
        const changed = rows.filter((r, i) => r !== baseline[i]);
        expect(`${changed.length} 件が基準と違う\n${changed.slice(0, 20).join("\n")}`).toBe("0 件が基準と違う\n");
      }
      expect(`${failures.length} 件の失敗\n${failures.slice(0, 30).join("\n")}`).toBe("0 件の失敗\n");
    }, 1_800_000);
  });
}
