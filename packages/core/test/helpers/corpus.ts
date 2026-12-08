// 実在のPDFのコーパス（pdf.js のテスト用PDF、scripts/corpus.sh で取得）で、読み込みと保存を確かめる。
// gate でだけ走る（*.gate.test.ts）。qpdf と poppler-utils、Python の pikepdf が必要
// （Python は PDF_EDITOR_PYTHON で指定できる。既定は python3）。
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
// 4. 編集せずに書き直すと（rewrite）：
//    - 組み立て直しなしで読め、xref に載るのは文書から辿れるオブジェクトだけで、どれも元と同じ値（ページも同じ）。
//    - 書き直したものを書き直しても、同じバイト列になる。
//    - qpdf --check の判定が元より悪くならない。
//    - 元が組み立て直しなしで読め、poppler の描画が揺らがないなら、描画が1画素も変わらない。
// 5. 各ページのコンテンツストリームを命令の列にし（PdfError 以外の例外を出さない）：
//    - 各命令の範囲だけを読み直すと同じ命令になり、書き出して読み直すと同じ列になる。
//    - qpdf（pikepdf 経由、test/tools/content_ops.py）が読んだ列と比べ、食い違うページの数を記録する
//      （食い違いには、こちらが pdf.js に合わせて読むもの・長さの分かるインライン画像を正しく区切るものがある）。
// 6. 文書の中のフォント（/Type /Font の辞書）をすべて読み込み、文字列を区切る（PdfError 以外の例外を出さない）。
//    読めなかったこと（problems）のあるフォントの数を記録する。
//    埋め込みフォントのプログラムの読み取りを fontTools（test/tools/font_dump.py、test/helpers/font-compare.ts）と比べ、
//    食い違えば失敗。比べたプログラムの数を記録する。
// 7. 各ページの文字を取り出し（PdfError 以外の例外を出さない）、pdf.js（getTextContent）と poppler（pdftotext -raw）が
//    取り出したものと比べる（test/helpers/text-compare.ts）。文字の並びが違うページ・こちらで Unicode の分からない字の
//    ほかは同じページの数と、pdf.js とは並びが同じで位置の違うページの数を記録する。
// さらに、ファイルごとの結果（状態・ページ数・組み立て直し・オブジェクト数・展開できないストリーム数・書き直しで残る数・
// 命令の列が qpdf と食い違うページ数/比べたページ数・読めなかったことのあるフォント数/フォント数・
// fontTools と食い違うフォントのプログラム数/比べた数・
// 文字が pdf.js・poppler と並びの違うページ数/分からない字のほかは同じページ数/（pdf.js は位置の違うページ数/）比べたページ数）を
// test/corpus/ の基準と比べる。変わったら（改善でも）基準を更新して差分をコミットする：
//   UPDATE_CORPUS_BASELINE=1 GATE=1 pnpm --filter @pdf-editor/core test corpus
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  FontLoader, PdfDict, PdfDocument, PdfError, PdfName, PdfRef, PdfStream, TextExtractor, loadPredefined, pageContent, parseContent,
  writeContent, type PageText, type PdfFont, type PdfObject, type TextChar,
} from "../../src";
import {
  compareWithPdfjs, compareWithPoppler, insidePdfjsView, insidePopplerPage, pageBoxes, pdfjsText, popplerText,
} from "./text-compare";
import { canonicalOp, opKey, writtenKey } from "./content";
import { compareFontPrograms, fontToolsDump } from "./font-compare";
import { listed, live, valueKey } from "./live";
import { randomBytesFrom, rng } from "./random";

export const sources = JSON.parse(readFileSync(new URL("../corpus/sources.json", import.meta.url), "utf8")) as {
  pdfjs: { commit: string };
};
const corpusRoot = process.env.PDF_CORPUS_DIR ?? fileURLToPath(new URL("../../../../.corpus", import.meta.url));
export const pdfjs = join(corpusRoot, "pdfjs");
export const pdfDir = join(pdfjs, "test", "pdfs");
/** 同梱する書体（scripts/fonts.mts で取得） */
export const fontsDir = join(corpusRoot, "fonts");

/** qpdf --check の終了コードの悪さ（0 = 問題なし、3 = 警告、2 = 誤り） */
const qpdfBadness = (status: number | null) => (status === 0 ? 0 : status === 3 ? 1 : 2);
const RENDER_TIMEOUT = 10_000;
/** 時間切れのときに描き直す時間。これを超える描画は、ほかの理由（終わらない描画）として扱う */
const RENDER_TIMEOUT_LONG = 180_000;

export function passwords(): Map<string, string> {
  const manifest = JSON.parse(readFileSync(join(pdfjs, "test", "test_manifest.json"), "utf8")) as { file: string; password?: string }[];
  const out = new Map<string, string>();
  for (const m of manifest) if (m.password !== undefined) out.set(m.file.split("/").pop()!, m.password);
  return out;
}

/**
 * コーパスの集まり：ファイルの置き場と選び方・基準表の名前。読み書き（corpusShard）・行の編集（editCorpusShard）・段落の
 * 編集（reflowCorpusShard）を、どの集まりにも同じに掛ける
 */
export interface CorpusSet {
  /** 検査の名前に入れる、集まりの名前 */
  readonly title: string;
  /** ファイルの置き場 */
  readonly dir: string;
  /** 集まりがそろっていることを確かめる（そろっていなければ失敗） */
  check(): void;
  /** shard 番目のファイル（名前の順） */
  files(shard: number, shards: number): string[];
  /** shard ごとに、少なくともこれより多いファイル */
  readonly atLeast: number;
  /** ファイル → パスワード */
  passwords(): Map<string, string>;
  /** 基準表のパス（kind は pdfjs・edit・reflow） */
  baseline(kind: string, shard: number): string;
  /**
   * 検査が空回りしていないことの下限：数えたものの名前（edit.changed・reflow.sent など）→ shard ごとに、これより多い。
   * 書いていないものは、各検査の既定（pdf.js のコーパスの shard 1つ分に合わせたもの）
   */
  readonly least?: Readonly<Record<string, number>>;
}

/** 集まりの下限（least）。書いていなければ fallback */
export const leastOf = (set: CorpusSet, name: string, fallback: number): number => set.least?.[name] ?? fallback;

/** pdf.js のテスト用PDF（壊れたファイル・1ページのものが多い） */
export const PDFJS_CORPUS: CorpusSet = {
  title: "the pdf.js corpus",
  dir: pdfDir,
  check() {
    expect(existsSync(join(pdfjs, ".commit")), "コーパスがない：bash scripts/corpus.sh").toBe(true);
    expect(readFileSync(join(pdfjs, ".commit"), "utf8").split(" ")[0]!.trim()).toBe(sources.pdfjs.commit);
  },
  files: (shard, shards) => readdirSync(pdfDir).filter((f) => f.endsWith(".pdf")).sort().filter((_, i) => i % shards === shard),
  atLeast: 200,
  passwords,
  baseline: (kind, shard) => fileURLToPath(new URL(`../corpus/${kind}-${shard}.tsv`, import.meta.url)),
};

/** 対象の文書（官公庁が Office・一太郎・InDesign などから書き出した書類と書式。test/corpus/documents.json。scripts/documents.mts で取る） */
export const documentsDir = join(corpusRoot, "documents");
const documentList = () => (JSON.parse(readFileSync(new URL("../corpus/documents.json", import.meta.url), "utf8")) as { documents: { file: string; sha256: string }[] }).documents;
export const DOCUMENTS_CORPUS: CorpusSet = {
  title: "the target documents",
  dir: documentsDir,
  check() {
    for (const d of documentList()) {
      const path = join(documentsDir, d.file);
      expect(existsSync(path) && createHash("sha256").update(readFileSync(path)).digest("hex") === d.sha256, `${d.file} がない：bash scripts/corpus.sh`).toBe(true);
    }
  },
  files: (shard, shards) => documentList().map((d) => d.file).sort().filter((_, i) => i % shards === shard),
  atLeast: 20,
  passwords: () => new Map(),
  baseline: (kind, shard) => fileURLToPath(new URL(`../corpus/documents-${kind}-${shard}.tsv`, import.meta.url)),
  // 書体のライセンスや作成者の制限で、編集できる行のある文書が少ない（2026-12-08 に 29 のうち 12）：いまの数の半分ほど
  least: {
    "edit.changed": 150,
    "edit.rewritten": 6,
    "edit.deleted": 5,
    "edit.inked": 5,
    "reflow.composed": 90,
    "reflow.typed": 6,
    "reflow.back": 1,
    "reflow.drawn": 6,
    "reflow.sent": 30,
    "reflow.shifted": 2,
    "reflow.returned": 4,
    "reflow.followed": 8,
  },
};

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
  /** 書き直しで残るオブジェクトの数（書き直せないときは -） */
  kept: number | "-";
  /** 命令の列が qpdf と食い違うページ数/比べたページ数（qpdf が開けないときは -） */
  ops: string;
  /** 読めなかったことのあるフォントの数/フォントの数 */
  fonts: string;
  /** fontTools と食い違うフォントのプログラムの数/比べた数（fontTools が開けないときは -） */
  programs: string;
  /** 文字が pdf.js と並びの違うページ数/分からない字のほかは同じページ数/位置の違うページ数/比べたページ数 */
  pdfjs: string;
  /** 文字が poppler と並びの違うページ数/分からない字のほかは同じページ数/比べたページ数 */
  poppler: string;
}

const rowText = (file: string, r: Row) =>
  [file, r.status, r.pages, r.recovered, r.objects, r.undecodable, r.kept, r.ops, r.fonts, r.programs, r.pdfjs, r.poppler].join("\t");

const sha1 = (b: Uint8Array | string) => createHash("sha1").update(b).digest("hex");

type QpdfPage = { ref: [number, number]; count?: number; hash?: string; error?: string };

/** qpdf（pikepdf）で、各ファイルの各ページの命令の列を読む。ファイル名 → ページ（開けなければ null） */
function qpdfContentOps(dir: string, files: string[], pw: Map<string, string>): Map<string, QpdfPage[] | null> {
  const tool = fileURLToPath(new URL("../tools/content_ops.py", import.meta.url));
  const input = files.map((f) => `${join(dir, f)}\t${pw.get(f) ?? ""}\n`).join("");
  const r = spawnSync(process.env.PDF_EDITOR_PYTHON ?? "python3", [tool], { input, maxBuffer: 1 << 30, timeout: 1_200_000 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`content_ops.py failed: ${r.stderr.toString().slice(0, 2000)}`);
  const out = new Map<string, QpdfPage[] | null>();
  for (const line of r.stdout.toString().trim().split("\n")) {
    const j = JSON.parse(line) as { file: string; pages?: QpdfPage[]; error?: string };
    out.set(j.file.slice(dir.length + 1), j.pages ?? null);
  }
  return out;
}

export function corpusShard(shard: number, shards: number, set: CorpusSet = PDFJS_CORPUS): void {
  const baselinePath = set.baseline("pdfjs", shard);
  const pdfDir = set.dir;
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
  /**
   * 最初の3ページを描いた画素。描けなければ null。時間切れは結果を時間に左右させない（機械の速さで合否が揺れる）
   * ため、長い時間でもう一度描く。それでも時間切れなら null。
   */
  const render = (path: string, pw: string, timeout = RENDER_TIMEOUT): Buffer[] | null => {
    const prefix = join(tmp, `r${counter++}`);
    const r = spawnSync("pdftoppm", ["-r", "20", "-l", "3", ...(pw ? ["-upw", pw] : []), path, prefix], { timeout });
    if (r.error && (r.error as NodeJS.ErrnoException).code === "ENOENT") throw r.error;
    if (r.error && (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT" && timeout < RENDER_TIMEOUT_LONG) {
      for (const f of readdirSync(tmp).filter((f) => f.startsWith(`${prefix.slice(tmp.length + 1)}-`))) rmSync(join(tmp, f));
      return render(path, pw, RENDER_TIMEOUT_LONG);
    }
    const base = prefix.slice(tmp.length + 1);
    const files = readdirSync(tmp).filter((f) => f.startsWith(`${base}-`)).sort();
    const out = files.map((f) => readFileSync(join(tmp, f)));
    for (const f of files) rmSync(join(tmp, f));
    return r.status === 0 && out.length > 0 ? out : null;
  };
  const same = (a: Buffer[], b: Buffer[]) => a.length === b.length && a.every((x, i) => x.equals(b[i]!));

  describe(`${set === PDFJS_CORPUS ? "pdf.js corpus" : set.title}, shard ${shard + 1}/${shards}`, () => {
    it("reads, saves and re-saves every file faithfully", async () => {
      await loadPredefined("all"); // CJK の定義済みの CMap と CID → Unicode（アプリでは文書が使う分だけ読み込む）
      set.check();
      const pw = set.passwords();
      const files = set.files(shard, shards);
      expect(files.length).toBeGreaterThan(set.atLeast);

      const failures: string[] = [];
      const rows: string[] = [];
      const theirOps = qpdfContentOps(pdfDir, files, pw);
      const theirPrograms = fontToolsDump(files.map((f) => join(pdfDir, f)), (p) => pw.get(p.slice(pdfDir.length + 1)) ?? "");
      const theirText = pdfjsText(files.map((f) => join(pdfDir, f)), (p) => pw.get(p.slice(pdfDir.length + 1)) ?? "");
      const textReport: string[] = [];
      for (const file of files) {
        const fail = (what: string) => failures.push(`${file}: ${what}`);
        const data = new Uint8Array(readFileSync(join(pdfDir, file)));
        const password = pw.get(file) ?? "";
        const row: Row = { status: "ok", pages: 0, recovered: false, objects: 0, undecodable: 0, kept: "-", ops: "-", fonts: "-", programs: "-", pdfjs: "-", poppler: "-" };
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
        if (!doc) {
          rows.push(rowText(file, row));
          continue;
        }

        // 2. 編集なし
        if (!Buffer.from(doc.save()).equals(Buffer.from(data))) fail("saving without changes changed the bytes");
        if (row.status !== "ok") {
          rows.push(rowText(file, row));
          continue;
        }

        // 4. 書き直す（3 は文書を編集するので、その前に編集していない文書で行う）
        const originalPath = write(data);
        const before = qpdf(originalPath, password);
        const original = doc.recovered ? null : render(originalPath, password);
        const checkRewrite = (doc: PdfDocument) => {
          const deterministic = () => ({ randomBytes: randomBytesFrom(rng(file.length)) });
          if (!doc.catalog) {
            // 文書の本体（カタログ）がない：書き直すものがないので、PdfError で断る
            expect(() => doc.rewrite(deterministic())).toThrow(PdfError);
            return;
          }
          const want = live(doc);
          row.kept = want.size;
          const rewritten = doc.rewrite(deterministic());
          const again = PdfDocument.load(rewritten, { password });
          if (again.recovered) fail("the rewritten file needed reconstruction");
          if ([...listed(again)].join() !== [...want].join()) fail("the rewritten file lists other objects than the reachable ones");
          const got = live(again);
          const diffs = [...want].filter(([num, gen]) => valueKey(again, again.getObject(num, gen), got) !== valueKey(doc, doc.getObject(num, gen), want));
          if (diffs.length > 0) fail(`rewritten objects read back differently: ${diffs.slice(0, 10).map(([n]) => n).join(", ")}`);
          const pagesOf = (d: PdfDocument) => d.getPages().map((p) => (p.ref ? `${p.ref.num} ${p.ref.gen}` : "-")).join();
          if (pagesOf(again) !== pagesOf(doc)) fail("the rewritten file has other pages");
          if (!Buffer.from(again.rewrite(deterministic())).equals(Buffer.from(rewritten))) fail("rewriting the rewritten file changed it");
          const rewrittenPath = write(rewritten);
          const q = qpdf(rewrittenPath, password);
          if (q > before) fail(`qpdf --check got worse after rewriting (${before} → ${q})`);
          if (original) {
            const b = render(rewrittenPath, password);
            if (!b) fail("poppler renders the original but not the rewritten file");
            else if (!same(original, b)) {
              const a2 = render(originalPath, password);
              if (a2 && same(original, a2)) fail("rendering changed after rewriting");
            }
          }
        };
        try {
          checkRewrite(doc);
        } catch (err) {
          fail(`could not rewrite: ${(err as Error)?.stack ?? err}`);
        }

        // 5. コンテンツストリーム
        try {
          const ours = new Map<string, string>();
          for (const page of doc.getPages()) {
            if (!page.ref) continue;
            const content = pageContent(doc, page.dict).data;
            const ops = parseContent(content);
            for (const op of ops) {
              const again = parseContent(content.subarray(op.start, op.end));
              if (again.length !== 1 || opKey(again[0]!) !== opKey(op)) {
                fail(`page ${page.ref.num}: the range of an operation reads back differently (${op.operator} at ${op.start})`);
                break;
              }
            }
            if (parseContent(writeContent(ops)).map(writtenKey).join("\n") !== ops.map(writtenKey).join("\n")) {
              fail(`page ${page.ref.num}: written content reads back differently`);
            }
            ours.set(`${page.ref.num} ${page.ref.gen}`, sha1(Buffer.from(ops.map((o) => canonicalOp(o, sha1)).join("\n"), "latin1")));
          }
          const theirs = theirOps.get(file);
          if (theirs) {
            let compared = 0;
            let differ = 0;
            for (const p of theirs) {
              const mine = ours.get(`${p.ref[0]} ${p.ref[1]}`);
              if (mine === undefined) continue;
              compared++;
              if (p.hash !== mine) differ++;
            }
            row.ops = `${differ}/${compared}`;
          }
        } catch (err) {
          fail(`could not read the content streams: ${(err as Error)?.stack ?? err}`);
        }

        // 6. フォント
        try {
          const loader = new FontLoader(doc);
          const random = rng(file.length + 1);
          let total = 0;
          let withProblems = 0;
          for (const [num, e] of doc.entries) {
            if (e.type === 0) continue;
            const ref = new PdfRef(num, e.type === 1 ? e.gen : 0);
            const v = doc.getObject(ref.num, ref.gen);
            if (!(v instanceof PdfDict) || !(doc.resolve(v.get("Type")) instanceof PdfName)) continue;
            if ((doc.resolve(v.get("Type")) as PdfName).name !== "Font") continue;
            const subtype = doc.resolve(v.get("Subtype"));
            if (subtype instanceof PdfName && subtype.name.startsWith("CIDFontType")) continue; // 合成フォントの子
            let font: PdfFont;
            try {
              font = loader.load(ref);
            } catch (err) {
              if (!(err instanceof PdfError)) throw err;
              total++;
              withProblems++;
              continue;
            }
            total++;
            if (font.problems.length > 0) withProblems++;
            const bytes = Uint8Array.from({ length: 512 }, (_, i) => (i < 256 ? i : Math.floor(random() * 256)));
            const glyphs = font.decode(bytes);
            if (glyphs.reduce((n, g) => n + g.length, 0) !== bytes.length) fail(`font ${num}: the codes do not cover the string`);
            if (glyphs.some((g) => !Number.isFinite(g.width))) fail(`font ${num}: a width is not a number`);
          }
          row.fonts = `${withProblems}/${total}`;
        } catch (err) {
          fail(`could not read the fonts: ${(err as Error)?.stack ?? err}`);
        }
        const programs = doc ? theirPrograms.get(join(pdfDir, file)) : null;
        if (doc && programs) {
          try {
            const c = compareFontPrograms(doc, programs);
            row.programs = `${c.differ}/${c.compared}`;
            for (const d of c.details) fail(`font program ${d}`);
          } catch (err) {
            fail(`could not compare the font programs: ${(err as Error)?.stack ?? err}`);
          }
        }

        // 7. 文字の抽出
        try {
          const extractor = new TextExtractor(doc);
          const pages = doc.getPages();
          const texts = pages.map((p) => extractor.page(p.dict));
          const boxes = pages.map((p) => pageBoxes(doc, p.dict));
          const only = (t: PageText, keep: (c: TextChar) => boolean): PageText => ({ ...t, chars: t.chars.filter(keep) });
          const fromPdfjs = theirText.get(join(pdfDir, file));
          if (fromPdfjs && fromPdfjs.length === texts.length) {
            let differ = 0;
            let unknown = 0;
            let misplaced = 0;
            let compared = 0;
            fromPdfjs.forEach((page, i) => {
              if (!page.items) return;
              compared++;
              // pdf.js の getTextContent は注釈の外観を含まない
              const c = compareWithPdfjs(only(texts[i]!, (ch) => !ch.source.fromAnnotation && insidePdfjsView(ch, boxes[i]!.view)), page.items);
              if (c.unknown) unknown++;
              else if (!c.same) differ++;
              else if (c.misplaced > 0) misplaced++;
              if (c.detail) textReport.push(`${file}\tpage ${i + 1}\tpdf.js\t${c.same ? "position" : "text"}\t${c.detail}`);
            });
            row.pdfjs = `${differ}/${unknown}/${misplaced}/${compared}`;
          }
          const fromPoppler = popplerText(join(pdfDir, file), password);
          if (fromPoppler && fromPoppler.length === texts.length) {
            let differ = 0;
            let unknown = 0;
            fromPoppler.forEach((page, i) => {
              const c = compareWithPoppler(only(texts[i]!, (ch) => insidePopplerPage(ch, boxes[i]!.media)), page);
              if (c.unknown) unknown++;
              else if (!c.same) {
                differ++;
                textReport.push(`${file}\tpage ${i + 1}\tpoppler\ttext\t${c.detail}`);
              }
            });
            row.poppler = `${differ}/${unknown}/${fromPoppler.length}`;
          }
        } catch (err) {
          fail(`could not extract the text: ${(err as Error)?.stack ?? err}`);
        }
        rows.push(rowText(file, row));

        // 3. 全オブジェクトを書き直す
        const values = new Map<number, [PdfRef, PdfObject]>();
        for (const [num, e] of doc.entries) {
          if (e.type === 0 || doc.isEncryptionObject(num)) continue;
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

        const savedPath = write(saved);
        const after = qpdf(savedPath, password);
        if (after > before) fail(`qpdf --check got worse (${before} → ${after})`);

        if (!doc.recovered) {
          const a = original;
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
      if (process.env.CORPUS_REPORT) {
        writeFileSync(`${process.env.CORPUS_REPORT}.${shard}`, `${failures.join("\n")}\n`);
        writeFileSync(`${process.env.CORPUS_REPORT}.text.${shard}`, `${textReport.join("\n")}\n`);
      }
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
