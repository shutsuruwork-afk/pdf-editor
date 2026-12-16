// 実在のPDFのコーパスで、書体にない字の字形を足す（Phase 3。src/edit/supplement.ts・sources.ts）。gate でだけ走る。
// qpdf・poppler-utils（pdftoppm）・fontTools（PDF_EDITOR_PYTHON）と、同梱の書体（scripts/fonts.mts）が必要。
//
// 同じ書体から：同じ書体を2つ以上埋め込んだ（TrueType・CFF・Type 1 で）ファイルで、最初の3ページの行の書体ごとに、
// 兄弟の書体にあってその書体にない字を、行の終わりに入れる。
// 似た書体から：ファイルごとに、最初の3ページの行の書体を1つ選び（TrueType・CFF・Type 1）、その書体にない英字・数字を
// 1字、似た書体を許して行の終わりに入れる（書体の英字・数字が 12 字以上のもの。編集が頼んだ同梱の書体だけを渡す）。
// 入ったら（足せたら）、次を守らなければ失敗：
// 1. 読み直すと、行の外の字はすべて元のまま、行の終わりに入れた字が増えた。
// 2. poppler の描画は、行の帯（行の上下に字の大きさの2倍）の外では1画素も変わらない。qpdf --check の判定が悪くならない。
// 3. 足した字形だけを大きく描くと（100pt）、同じ書体からなら兄弟の書体のその字と1画素も違わない（同じ輪郭を写せて
//    いる）。似た書体からなら、何かを描く。
// 4. fontTools が、足したフォントのプログラムを読めて、こちらの読み取り（グリフの数・cmap・送り幅・名前。Type 1 は輪郭も）と
//    合う。元のプログラムを fontTools が読めないときは、そう結果に残す。
// 5. 取り消すと、編集する前と同じバイト列に書き直せる。
// 試した字ごとの結果（足せた・断った理由）を test/corpus/supplement.tsv・supplement-similar.tsv の基準と比べる。
// 変わったら基準を更新する：
//   UPDATE_CORPUS_BASELINE=1 GATE=1 pnpm --filter @pdf-editor/core test supplement-corpus
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  DocumentEditor,
  PdfDict,
  PdfDocument,
  PdfError,
  PdfName,
  PdfRef,
  PdfStream,
  SimilarFont,
  deflate,
  familyOf,
  isSampleCharacter,
  loadPredefined,
  parseSfnt,
  similarSignature,
  type PdfFont,
  type PdfObject,
  type PageText,
} from "../src";
import { fontsDir, passwords, pdfDir, pdfjs, sources } from "./helpers/corpus";
import { compareFontPrograms, fontToolsDump } from "./helpers/font-compare";
import { type1Lines } from "./helpers/outline-lines";
import { randomBytesFrom, rng } from "./helpers/random";

const baselinePath = fileURLToPath(new URL("corpus/supplement.tsv", import.meta.url));
const similarBaselinePath = fileURLToPath(new URL("corpus/supplement-similar.tsv", import.meta.url));
const HEADER = "file\tpage\tfont\tchar\tresult";
const SIMILAR_HEADER = "file\tpage\tfont\tformat\tchar\tresult";
const RENDER_TIMEOUT = 20_000;
const RENDER_TIMEOUT_LONG = 180_000;
const qpdfBadness = (status: number | null) => (status === 0 ? 0 : status === 3 ? 1 : 2);
/** 1つのフォントで試す字の数 */
const PER_FONT = 2;

interface Image {
  width: number;
  height: number;
  pixels: Buffer;
}

function parsePpm(data: Buffer): Image | null {
  const text = data.subarray(0, 64).toString("latin1");
  const m = /^P6\s+(\d+)\s+(\d+)\s+255\s/.exec(text);
  if (!m) return null;
  const width = Number(m[1]);
  const height = Number(m[2]);
  const at = m[0].length;
  if (data.length - at < width * height * 3) return null;
  return { width, height, pixels: data.subarray(at, at + width * height * 3) };
}

const asDict = (o: PdfObject | undefined | null): PdfDict | null => (o instanceof PdfDict ? o : null);
const nameOf = (o: PdfObject | undefined | null): string | null => (o instanceof PdfName ? o.name : null);

/** 書体の名前ごとの、字形を足せるプログラム（TrueType・CFF・Type 1）を埋め込んだフォントの辞書の数（違うプログラムだけを数える） */
function embeddedFamilies(doc: PdfDocument): Map<string, number> {
  const programs = new Map<string, Set<string>>();
  for (const [num, gen] of doc.reachableObjects()) {
    const dict = asDict(doc.getObject(num, gen));
    if (!dict || nameOf(doc.resolve(dict.get("Type"))) !== "Font") continue;
    let font: PdfDict | null = dict;
    if (nameOf(doc.resolve(dict.get("Subtype"))) === "Type0") {
      const d = doc.resolve(dict.get("DescendantFonts"));
      font = Array.isArray(d) ? asDict(doc.resolve(d[0])) : null;
    }
    const descriptor = font ? asDict(doc.resolve(font.get("FontDescriptor"))) : null;
    const ff3 = descriptor?.get("FontFile3");
    const ff3Type = ff3 ? nameOf((doc.resolve(ff3) as PdfStream | null)?.dict?.get("Subtype") as PdfObject | undefined) : null;
    const program = descriptor?.get("FontFile2") ?? descriptor?.get("FontFile") ?? (ff3Type === "Type1C" || ff3Type === "CIDFontType0C" ? ff3 : undefined);
    if (!font || !(program instanceof PdfRef)) continue;
    const family = familyOf(nameOf(doc.resolve(font.get("BaseFont"))) ?? "");
    (programs.get(family) ?? programs.set(family, new Set()).get(family)!).add(`${program.num} ${program.gen}`);
  }
  return new Map([...programs].map(([f, s]) => [f, s.size]));
}

const family = (font: PdfFont) => familyOf(font.name);
const hash = (s: string) => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
};

describe("supplementing glyphs in the pdf.js corpus", () => {
  const tmp = mkdtempSync(join(tmpdir(), "pdf-editor-supplement-"));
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
  const render = (path: string, pw: string, page: number, timeout = RENDER_TIMEOUT): Image | null => {
    const prefix = join(tmp, `r${counter++}`);
    const n = String(page + 1);
    const r = spawnSync("pdftoppm", ["-r", "72", "-f", n, "-l", n, "-cropbox", "-singlefile", ...(pw ? ["-upw", pw] : []), path, prefix], { timeout });
    if (r.error && (r.error as NodeJS.ErrnoException).code === "ENOENT") throw r.error;
    const file = `${prefix}.ppm`;
    if (r.error && (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT" && timeout < RENDER_TIMEOUT_LONG) {
      rmSync(file, { force: true });
      return render(path, pw, page, RENDER_TIMEOUT_LONG);
    }
    if (r.status !== 0 || !existsSync(file)) {
      rmSync(file, { force: true });
      return null;
    }
    const image = parsePpm(readFileSync(file));
    rmSync(file);
    return image;
  };
  const fixed = () => ({ randomBytes: randomBytesFrom(rng(1)) });
  const hex = (bytes: Uint8Array) => [...bytes].map((x) => x.toString(16).padStart(2, "0")).join("");
  const codeBytes = (code: number, length: number) => Uint8Array.from({ length }, (_, i) => (code >> (8 * (length - 1 - i))) & 0xff);
  /** フォント fontRef のコード bytes の字だけを、100pt で描く */
  const glyphPage = (edited: Uint8Array, password: string, fontRef: PdfRef, bytes: Uint8Array) => {
    const copy = PdfDocument.load(edited, { password });
    const pageRef = copy.getPages()[0]!.ref!;
    const content = copy.createObject(new PdfStream(new PdfDict(new Map([["Filter", new PdfName("FlateDecode")]])), deflate(new TextEncoder().encode(`BT /G 100 Tf 20 40 Td <${hex(bytes)}> Tj ET`)), 0));
    copy.setObject(pageRef, new PdfDict(new Map<string, PdfObject>([
      ["Type", new PdfName("Page")],
      ["Parent", (copy.getPages()[0]!.dict.get("Parent") ?? null) as PdfObject],
      ["MediaBox", [0, 0, 200, 200]],
      ["Contents", content],
      ["Resources", new PdfDict(new Map([["Font", new PdfDict(new Map([["G", fontRef]]))]]))],
    ])));
    return render(write(copy.rewrite(fixed())), password, 0);
  };

  /** 行の終わりに字を入れて足せたあとの確かめ（1・2・4・5。3 は drawn に任せる）。結果の行を返す */
  const verify = (c: {
    doc: PdfDocument;
    editor: DocumentEditor;
    password: string;
    original: Uint8Array;
    page: number;
    line: number;
    ch: string;
    font: PdfFont;
    /** 編集する前のページの字と、入れた行の終わりのセルの字の数 */
    before: PageText;
    lastCount: number;
    inLine: Set<number>;
    bounds: readonly number[];
    band: { baseline: number; ascent: number; descent: number; size: number };
    fail: (what: string) => void;
    /** 3：足したフォントの参照とコードの字だけを描いて確かめる */
    drawn: (edited: Uint8Array, targetRef: PdfRef, bytes: Uint8Array) => void;
  }): string => {
    const { doc, editor, password, original, ch, before, fail } = c;
    try {
      // 1. 行の外の字は元のまま、入れた字が増えた
      const after = editor.page(c.page).text;
      const count = (cs: typeof before.chars) => cs.filter((x) => x.text === ch).length;
      if (count(after.chars) !== count(before.chars) + c.lastCount) fail("the inserted character does not read back");
      const outside = before.chars.filter((_, i) => !c.inLine.has(i)).map((x) => `${x.glyph.code}:${x.text}:${x.matrix.join(",")}`);
      const kept = after.chars.map((x) => `${x.glyph.code}:${x.text}:${x.matrix.join(",")}`);
      let j = 0;
      for (const k of kept) if (j < outside.length && k === outside[j]) j++;
      if (j < outside.length) fail(`a character outside the line changed (${j} of ${outside.length} kept)`);

      // 2. 帯の外の描画と qpdf
      const edited = doc.rewrite(fixed());
      const editedPath = write(edited);
      const originalPath = write(original);
      if (qpdf(editedPath, password) > qpdf(originalPath, password)) fail("qpdf --check got worse");
      const a = render(originalPath, password, c.page);
      const b = render(editedPath, password, c.page);
      if (a && b && a.width === b.width && a.height === b.height) {
        const y1 = c.bounds[3]!;
        const { baseline, ascent, descent, size } = c.band;
        // 帯：ベースラインの上下（ページの座標で y が上向き。画像は下向き）
        const top = Math.max(0, Math.floor(y1 - (baseline * -1 + ascent + 2 * size)) - 2);
        const bottom = Math.min(a.height, Math.ceil(y1 - (baseline * -1 - descent - 2 * size)) + 2);
        const stride = a.width * 3;
        for (let y = 0; y < a.height; y++) {
          if (y >= top && y < bottom) continue;
          if (!a.pixels.subarray(y * stride, (y + 1) * stride).equals(b.pixels.subarray(y * stride, (y + 1) * stride))) {
            fail(`rendering changed outside the line (row ${y}, band ${top}–${bottom})`);
            break;
          }
        }
      } else fail(`poppler does not render the page${a ? "" : " (original)"}`);

      // 3. 足した字形だけを描く（入れた字のフォントの名前は元のまま）
      const inserted = after.chars.find((x) => x.text === ch && x.font.name === c.font.name)!;
      const targetRef = editor.extractor.fonts.refOf(inserted.font);
      if (!targetRef) fail("the font to compare is not found");
      else c.drawn(edited, targetRef, codeBytes(inserted.glyph.code, inserted.glyph.length));

      // 4. fontTools（足したプログラムと、元のプログラム）
      const programOf = (d: PdfDocument) => {
        const dict = asDict(d.resolve(targetRef ?? undefined));
        let fontDict = dict;
        if (dict && nameOf(d.resolve(dict.get("Subtype"))) === "Type0") {
          const desc = d.resolve(dict.get("DescendantFonts"));
          fontDict = Array.isArray(desc) ? asDict(d.resolve(desc[0])) : null;
        }
        const fdesc = asDict(d.resolve(fontDict?.get("FontDescriptor")));
        const ref = fdesc?.get("FontFile2") ?? fdesc?.get("FontFile3") ?? fdesc?.get("FontFile");
        return ref instanceof PdfRef ? ref : null;
      };
      const programRef = programOf(doc);
      const originalRef = programOf(PdfDocument.load(original, { password }));
      const type1 = inserted.font.type1;
      const dumped = fontToolsDump([editedPath, originalPath], () => password, type1 ? ["--outlines"] : []);
      const find = (path: string, ref: PdfRef | null) => dumped.get(path)?.find((f) => ref !== null && f.ref[0] === ref.num && f.ref[1] === ref.gen);
      const dump = find(editedPath, programRef);
      // 元のプログラムを fontTools が読めない（Type 1 の書き方の幅）：比べられない
      const unread = (d: typeof dump) => !!d?.errors && Object.keys(d.errors).length > 0;
      if (!dump) fail("fontTools does not find the extended program");
      else if (unread(find(originalPath, originalRef)) && unread(dump)) return "added; fontTools cannot read the original program either";
      else {
        if (unread(dump)) fail(`fontTools cannot read ${JSON.stringify(dump.errors).slice(0, 200)}`);
        if (type1 && dump.outlines) {
          const ours = type1Lines(type1.program);
          if (ours.length !== dump.outlines.count || createHash("sha1").update(ours.join("\n")).digest("hex") !== dump.outlines.hash) fail("fontTools draws the extended Type 1 program differently");
        }
        const compared = compareFontPrograms(PdfDocument.load(edited, { password }), [dump]);
        if (compared.differ > 0) fail(`fontTools reads the extended program differently: ${compared.details.join(" ").slice(0, 300)}`);
      }
      return "added";
    } finally {
      // 5. 取り消すと元のバイト列
      if (!editor.undo()) fail("undo failed");
      else if (!Buffer.from(doc.rewrite(fixed())).equals(Buffer.from(original))) fail("after undoing, the document is not rewritten to the same bytes");
    }
  };

  /** ページの /Rotate（親から受け継ぐものも） */
  const rotation = (doc: PdfDocument, p: number): number => {
    let node: PdfObject | undefined = doc.getPages()[p]?.dict;
    for (let depth = 0; node instanceof PdfDict && depth < 64; depth++) {
      const r = doc.resolve(node.get("Rotate"));
      if (typeof r === "number") return ((r % 360) + 360) % 360;
      node = doc.resolve(node.get("Parent")) ?? undefined;
    }
    return 0;
  };
  /** 行の終わりのセルの字がすべて1つの書体のとき、その書体と、確かめに要る行の値 */
  const lineEnd = (editor: DocumentEditor, p: number, li: number) => {
    const page = editor.page(p);
    const line = page.lines[li]!;
    // 帯の比べ方を、回していないページの横書きに限る
    if (line.locked || line.direction[0] !== 1 || line.direction[1] !== 0 || rotation(editor.doc, p) !== 0) return null;
    const cells = line.elements.filter((e) => e.kind === "cell");
    const last = cells[cells.length - 1];
    if (!last || last.kind !== "cell") return null;
    const font = page.text.chars[last.chars[0]!]!.font;
    if (!last.chars.every((i) => page.text.chars[i]!.font === font)) return null;
    return {
      font,
      lastCount: last.chars.length,
      before: page.text,
      inLine: new Set(line.elements.flatMap((e) => (e.kind === "cell" ? e.chars : []))),
      bounds: page.bounds,
      band: { baseline: line.baseline, ascent: line.ascent, descent: line.descent, size: Math.max(line.line.size, line.ascent + line.descent) },
      end: line.elements.length,
      /** 行の最後の字のセル（elements の番号） */
      last: line.elements.lastIndexOf(last),
    };
  };

  /**
   * 行の終わりに字を入れる。収まらない（ページの端・隣の字・罫線にかかる "room"、切り抜きの外で見えない "hidden"）
   * なら、行の最後の字をその字に置き換える（行はほとんど伸びない）。それでも収まらなければ、同じ書体で終わる同じ
   * ページのほかの行で同じことをする（字を補う確かめを、収まる所で行う。監査役の pdf-editor#50）
   */
  type End = NonNullable<ReturnType<typeof lineEnd>>;
  const insertFitting = <R extends { changed: boolean; refused?: unknown }>(editor: DocumentEditor, p: number, li: number, put: (li: number, from: number, to: number) => R) => {
    const fits = (r: R) => r.changed || (r.refused !== "room" && r.refused !== "hidden");
    const first = lineEnd(editor, p, li)!;
    const at = (k: number, end: End) => {
      let r = put(k, end.end, end.end);
      // 行の最後の字・最初の字・いちばん幅のある字をその字に置き換える（行はほとんど伸びない）。それでも収まらなければ、
      // 最後の2字をその字1つに置き換える（行が縮む）
      const line = editor.page(p).lines[k]!;
      const cells = line.elements.map((e, i) => ({ e, i })).filter(({ e }) => e.kind === "cell" && e.chars.every((c) => editor.page(p).text.chars[c]!.font.name === end.font.name));
      const widest = [...cells].sort((a, b) => (b.e.kind === "cell" ? b.e.advance : 0) - (a.e.kind === "cell" ? a.e.advance : 0))[0];
      const tries: [number, number][] = [[end.last, end.last + 1]];
      if (cells[0]) tries.push([cells[0].i, cells[0].i + 1]);
      if (widest) tries.push([widest.i, widest.i + 1]);
      if (end.last >= 1 && cells.some(({ i }) => i === end.last - 1)) tries.push([end.last - 1, end.last + 1]);
      for (const [from, to] of tries) {
        if (fits(r) || end.last < 0) break;
        r = put(k, from, to);
      }
      return r;
    };
    let r = at(li, first);
    if (fits(r)) return { r, li, at: first };
    const name = first.font.name;
    const lines = editor.page(p).lines;
    for (let k = 0; k < lines.length; k++) {
      if (k === li) continue;
      const end = lineEnd(editor, p, k);
      if (!end || end.font.name !== name) continue;
      const got = at(k, end);
      if (fits(got)) return { r: got, li: k, at: end };
      r = got;
    }
    return { r, li, at: first };
  };

  /** 字形を足せるプログラムのある書体 */
  const extensible = (font: PdfFont) => !!(font.trueType || font.cff || font.type1);
  const open = (file: string, password: string) => {
    try {
      return PdfDocument.load(new Uint8Array(readFileSync(join(pdfDir, file))), { password });
    } catch (err) {
      if (err instanceof PdfError) return null;
      throw err;
    }
  };

  it("adds the glyph exactly as the other embedding draws it, and changes nothing else", async () => {
    await loadPredefined("all");
    expect(existsSync(join(pdfjs, ".commit")), "コーパスがない：bash scripts/corpus.sh").toBe(true);
    expect(readFileSync(join(pdfjs, ".commit"), "utf8").split(" ")[0]!.trim()).toBe(sources.pdfjs.commit);
    const pw = passwords();
    const files = readdirSync(pdfDir).filter((f) => f.endsWith(".pdf")).sort();
    const failures: string[] = [];
    const rows: string[] = [];
    let added = 0;

    for (const file of files) {
      const password = pw.get(file) ?? "";
      const doc = open(file, password);
      if (!doc) continue;
      let families: Map<string, number>;
      try {
        families = embeddedFamilies(doc);
      } catch (err) {
        if (err instanceof PdfError) continue;
        throw err;
      }
      if (![...families.values()].some((n) => n >= 2)) continue;
      let editor: DocumentEditor;
      let original: Uint8Array;
      try {
        editor = new DocumentEditor(doc);
        original = doc.rewrite(fixed());
      } catch (err) {
        if (!(err instanceof PdfError)) failures.push(`${file}: could not open for editing: ${(err as Error)?.stack ?? err}`);
        continue;
      }
      const random = rng(hash(file));
      // 文書の中の、字形を足せるプログラムを埋め込んだフォント（すべてのページの字から）。字形を足すとフォントを読み直すので、参照で持つ
      const fontRefs: PdfRef[] = [];
      try {
        for (let p = 0; p < editor.pageCount; p++) {
          for (const c of editor.page(p).text.chars) {
            const ref = editor.extractor.fonts.refOf(c.font);
            if (ref && extensible(c.font) && !fontRefs.some((r) => r.num === ref.num && r.gen === ref.gen)) fontRefs.push(ref);
          }
        }
      } catch (err) {
        if (!(err instanceof PdfError)) failures.push(`${file}: reading the pages: ${(err as Error)?.stack ?? err}`);
        continue;
      }
      const tried = new Set<string>();
      for (let p = 0; p < Math.min(3, editor.pageCount); p++) {
        editor.page(p).lines.forEach((_, li) => {
          const end = lineEnd(editor, p, li);
          if (!end) return;
          const { font } = end;
          if (tried.has(font.name) || !extensible(font) || (families.get(family(font)) ?? 0) < 2) return;
          tried.add(font.name);
          // 兄弟の書体（同じ名前の別のフォント）にあって、この書体で書けない字。比べる字形のフォントの参照とコードも
          const encoder = editor.encoders.of(font);
          const candidates = new Map<string, { ref: PdfRef; bytes: Uint8Array }>();
          for (const ref of fontRefs) {
            const other = editor.extractor.fonts.load(ref);
            if (other === font || other.name === font.name || family(other) !== family(font)) continue;
            for (const t of editor.encoders.of(other).characters()) {
              if ([...t].length !== 1 || /[\p{C}\p{M}\p{Z}]/u.test(t) || t.trim() === "" || encoder.encode(t) !== null || candidates.has(t)) continue;
              candidates.set(t, { ref, bytes: editor.encoders.of(other).encode(t)!.bytes });
            }
          }
          const chars = [...candidates.keys()].sort();
          for (let k = 0; k < PER_FONT && chars.length > 0; k++) {
            const ch = chars.splice(Math.floor(random() * chars.length), 1)[0]!;
            const where = `${file}: page ${p + 1}, line ${li}, ${font.name} + ${JSON.stringify(ch)}`;
            const row = (result: string) => rows.push([file, p + 1, font.name, `U+${ch.codePointAt(0)!.toString(16).toUpperCase()}`, result].join("\t"));
            // 比べる兄弟のフォント
            const { ref: siblingRef, bytes: siblingBytes } = candidates.get(ch)!;
            let r: ReturnType<ReturnType<DocumentEditor["page"]>["replace"]>;
            let at = lineEnd(editor, p, li)!;
            let line = li;
            try {
              ({ r, at, li: line } = insertFitting(editor, p, li, (k, from, to) => editor.page(p).replace(k, { from, to, text: ch }, { anchor: "start" })));
            } catch (err) {
              if (err instanceof PdfError) {
                row(`refused:${err.message.slice(0, 60)}`);
                continue;
              }
              failures.push(`${where}: ${(err as Error)?.stack ?? err}`);
              continue;
            }
            if (!r.changed || !r.supplied?.includes(ch)) {
              row(r.changed ? "written-without-supplement" : `rejected:${(editor.supplementProblem ?? "").replace(/\d+/g, "N").slice(0, 70)}`);
              if (r.changed) editor.undo();
              continue;
            }
            added++;
            row(
              verify({
                ...at,
                doc,
                editor,
                password,
                original,
                page: p,
                line,
                ch,
                fail: (what) => failures.push(`${where}: ${what}`),
                // 3. 兄弟の書体のその字と1画素も違わない
                drawn: (edited, targetRef, bytes) => {
                  const mine = glyphPage(edited, password, targetRef, bytes);
                  const theirs = glyphPage(edited, password, siblingRef, siblingBytes);
                  if (!mine || !theirs) failures.push(`${where}: poppler does not render the glyph alone`);
                  else if (!mine.pixels.equals(theirs.pixels)) failures.push(`${where}: the added glyph is drawn differently from the other embedding's`);
                  else if (mine.pixels.every((v) => v === 255)) failures.push(`${where}: the added glyph draws nothing`);
                },
              }),
            );
          }
        });
      }
    }

    const text = `${[HEADER, ...rows].join("\n")}\n`;
    if (process.env.UPDATE_CORPUS_BASELINE === "1") writeFileSync(baselinePath, text);
    expect(`${failures.length} 件の失敗\n${failures.slice(0, 30).join("\n")}`).toBe("0 件の失敗\n");
    expect(added).toBeGreaterThan(20);
    expect(text).toBe(existsSync(baselinePath) ? readFileSync(baselinePath, "utf8") : "");
  }, 1_800_000);

  it("adds a glyph from a similar typeface to TrueType, CFF and Type 1 fonts, and changes nothing else", async () => {
    await loadPredefined("all");
    expect(existsSync(join(pdfjs, ".commit")), "コーパスがない：bash scripts/corpus.sh").toBe(true);
    expect(readFileSync(join(pdfjs, ".commit"), "utf8").split(" ")[0]!.trim()).toBe(sources.pdfjs.commit);
    // 同梱の書体：目録と、ファイル（編集が頼んだものだけを渡す）
    const typefaces = readdirSync(fontsDir)
      .sort()
      .flatMap((d) => readdirSync(join(fontsDir, d)).filter((f) => f.endsWith(".ttf")).sort().map((f) => ({ id: `${d}/${f}`, name: f.replace(/\.ttf$/, ""), data: new Uint8Array(readFileSync(join(fontsDir, d, f))) })));
    expect(typefaces.length).toBeGreaterThan(20);
    const index = typefaces.map((t) => similarSignature(new SimilarFont(t.id, t.name, parseSfnt(t.data))));
    const byId = new Map(typefaces.map((t) => [t.id, t]));
    const pw = passwords();
    const files = readdirSync(pdfDir).filter((f) => f.endsWith(".pdf")).sort();
    const failures: string[] = [];
    const rows: string[] = [];
    const added = new Map<string, number>();

    for (const file of files) {
      const password = pw.get(file) ?? "";
      const doc = open(file, password);
      if (!doc) continue;
      let editor: DocumentEditor;
      let original: Uint8Array;
      try {
        editor = new DocumentEditor(doc);
        original = doc.rewrite(fixed());
      } catch (err) {
        if (!(err instanceof PdfError)) failures.push(`${file}: could not open for editing: ${(err as Error)?.stack ?? err}`);
        continue;
      }
      editor.setSimilarIndex(index);
      const random = rng(hash(file));
      // 最初の3ページの行の終わりの書体のうち、英字・数字を 12 字以上書けて、書けない英字・数字のあるもの
      const choices: { p: number; li: number; font: PdfFont; missing: string[] }[] = [];
      try {
        const seen = new Set<PdfFont>();
        for (let p = 0; p < Math.min(3, editor.pageCount); p++) {
          editor.page(p).lines.forEach((_, li) => {
            const end = lineEnd(editor, p, li);
            if (!end || !extensible(end.font) || seen.has(end.font)) return;
            seen.add(end.font);
            const encoder = editor.encoders.of(end.font);
            const own = [...encoder.characters()].filter(isSampleCharacter);
            if (own.length < 12) return;
            const missing = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"].filter((ch) => encoder.encode(ch) === null);
            if (missing.length > 0) choices.push({ p, li, font: end.font, missing });
          });
        }
      } catch (err) {
        if (!(err instanceof PdfError)) failures.push(`${file}: reading the pages: ${(err as Error)?.stack ?? err}`);
        continue;
      }
      if (choices.length === 0) continue;
      const { p, li, font, missing } = choices[Math.floor(random() * choices.length)]!;
      const ch = missing[Math.floor(random() * missing.length)]!;
      const format = font.type1 ? "Type1" : font.cff ? "CFF" : "TrueType";
      const where = `${file}: page ${p + 1}, line ${li}, ${font.name} (${format}) + ${JSON.stringify(ch)}`;
      const row = (result: string) => rows.push([file, p + 1, font.name, format, ch, result].join("\t"));
      let at = lineEnd(editor, p, li)!;
      let line = li;
      const replace = (k: number, from: number, to: number) => editor.page(p).replace(k, { from, to, text: ch }, { anchor: "start", similar: true });
      let r: ReturnType<typeof replace>;
      try {
        ({ r, at, li: line } = insertFitting(editor, p, li, (k, from, to) => {
          let got = replace(k, from, to);
          // 頼まれた同梱の書体を渡して、もう一度
          if (!got.changed && got.wantedSimilar?.length) {
            for (const id of got.wantedSimilar) {
              const t = byId.get(id);
              if (!t || !editor.addSimilarFont(t.id, t.name, t.data)) failures.push(`${where}: the typeface ${id} is not given`);
            }
            got = replace(k, from, to);
          }
          return got;
        }));
      } catch (err) {
        if (err instanceof PdfError) {
          row(`refused:${err.message.slice(0, 60)}`);
          continue;
        }
        failures.push(`${where}: ${(err as Error)?.stack ?? err}`);
        continue;
      }
      if (!r.changed || !r.supplied?.includes(ch)) {
        row(r.changed ? "written-without-supplement" : `rejected:${(editor.supplementProblem ?? "").replace(/\d+/g, "N").slice(0, 70)}`);
        if (r.changed) editor.undo();
        continue;
      }
      const use = r.similar?.find((s) => s.char === ch);
      const result = verify({
        ...at,
        doc,
        editor,
        password,
        original,
        page: p,
        line,
        ch,
        fail: (what) => failures.push(`${where}: ${what}`),
        // 3. 何かを描く
        drawn: (edited, targetRef, bytes) => {
          const mine = glyphPage(edited, password, targetRef, bytes);
          if (!mine) failures.push(`${where}: poppler does not render the glyph alone`);
          else if (mine.pixels.every((v) => v === 255)) failures.push(`${where}: the added glyph draws nothing`);
        },
      });
      added.set(format, (added.get(format) ?? 0) + 1);
      row(use ? `${result}\t${use.typeface}\t${(use.difference * 1000).toFixed(1)}` : `${result}\tfrom the same typeface`);
    }

    const text = `${[SIMILAR_HEADER, ...rows].join("\n")}\n`;
    if (process.env.UPDATE_CORPUS_BASELINE === "1") writeFileSync(similarBaselinePath, text);
    expect(`${failures.length} 件の失敗\n${failures.slice(0, 30).join("\n")}`).toBe("0 件の失敗\n");
    for (const format of ["TrueType", "CFF", "Type1"]) expect(added.get(format) ?? 0, format).toBeGreaterThan(10);
    expect(text).toBe(existsSync(similarBaselinePath) ? readFileSync(similarBaselinePath, "utf8") : "");
  }, 3_600_000);
});
