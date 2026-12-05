// 実在のPDFのコーパスで、書体にない字の字形を同じ文書の同じ書体から足す（Phase 3。src/edit/supplement.ts・sources.ts）。
// gate でだけ走る。qpdf・poppler-utils（pdftoppm）・fontTools（PDF_EDITOR_PYTHON）が必要。
//
// 同じ書体を2つ以上埋め込んだ（TrueType か CFF で）ファイルで、最初の3ページの行の書体ごとに、兄弟の書体にあってその書体にない
// 字を、行の終わりに入れる。入ったら（足せたら）、次を守らなければ失敗：
// 1. 読み直すと、行の外の字はすべて元のまま、行の終わりに入れた字が増えた。
// 2. poppler の描画は、行の帯（行の上下に字の大きさの2倍）の外では1画素も変わらない。qpdf --check の判定が悪くならない。
// 3. 足した字形だけを大きく描くと（100pt）、兄弟の書体のその字と1画素も違わない（同じ輪郭を写せている）。
// 4. fontTools が、足したフォントのプログラムを読めて、こちらの読み取り（グリフの数・cmap・送り幅・名前）と合う。
// 5. 取り消すと、編集する前と同じバイト列に書き直せる。
// 試した字ごとの結果（足せた・断った理由）を test/corpus/supplement.tsv の基準と比べる。変わったら基準を更新する：
//   UPDATE_CORPUS_BASELINE=1 GATE=1 pnpm --filter @pdf-editor/core test supplement-corpus
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { DocumentEditor, PdfDict, PdfDocument, PdfError, PdfName, PdfRef, PdfStream, deflate, familyOf, loadPredefined, type PdfFont, type PdfObject } from "../src";
import { passwords, pdfDir, pdfjs, sources } from "./helpers/corpus";
import { compareFontPrograms, fontToolsDump } from "./helpers/font-compare";
import { randomBytesFrom, rng } from "./helpers/random";

const baselinePath = fileURLToPath(new URL("corpus/supplement.tsv", import.meta.url));
const HEADER = "file\tpage\tfont\tchar\tresult";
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

/** 書体の名前ごとの、字形を足せるプログラム（TrueType・CFF）を埋め込んだフォントの辞書の数（違うプログラムだけを数える） */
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
    const program = descriptor?.get("FontFile2") ?? (ff3Type === "Type1C" || ff3Type === "CIDFontType0C" ? ff3 : undefined);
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

describe("supplementing glyphs from the same typeface in the pdf.js corpus", () => {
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

  it("adds the glyph exactly as the other embedding draws it, and changes nothing else", async () => {
    await loadPredefined("all");
    expect(existsSync(join(pdfjs, ".commit")), "コーパスがない：bash scripts/corpus.sh").toBe(true);
    expect(readFileSync(join(pdfjs, ".commit"), "utf8").split(" ")[0]!.trim()).toBe(sources.pdfjs.commit);
    const pw = passwords();
    const files = readdirSync(pdfDir).filter((f) => f.endsWith(".pdf")).sort();
    const failures: string[] = [];
    const rows: string[] = [];
    let added = 0;
    const fixed = () => ({ randomBytes: randomBytesFrom(rng(1)) });

    for (const file of files) {
      const password = pw.get(file) ?? "";
      let doc: PdfDocument;
      try {
        doc = PdfDocument.load(new Uint8Array(readFileSync(join(pdfDir, file))), { password });
      } catch (err) {
        if (err instanceof PdfError) continue;
        throw err;
      }
      let families: Map<string, number>;
      try {
        families = embeddedFamilies(doc);
      } catch (err) {
        if (err instanceof PdfError) continue;
        throw err;
      }
      if (![...families.values()].some((n) => n >= 2)) continue;
      const fail = (what: string) => failures.push(`${file}: ${what}`);
      let editor: DocumentEditor;
      let original: Uint8Array;
      try {
        editor = new DocumentEditor(doc);
        original = doc.rewrite(fixed());
      } catch (err) {
        if (!(err instanceof PdfError)) fail(`could not open for editing: ${(err as Error)?.stack ?? err}`);
        continue;
      }
      const random = rng(hash(file));
      // 文書の中の、TrueType を埋め込んだフォント（すべてのページの字から）。字形を足すとフォントを読み直すので、参照で持つ
      const fontRefs: PdfRef[] = [];
      try {
        for (let p = 0; p < editor.pageCount; p++) {
          for (const c of editor.page(p).text.chars) {
            const ref = editor.extractor.fonts.refOf(c.font);
            if (ref && (c.font.trueType || c.font.cff) && !fontRefs.some((r) => r.num === ref.num && r.gen === ref.gen)) fontRefs.push(ref);
          }
        }
      } catch (err) {
        if (!(err instanceof PdfError)) fail(`reading the pages: ${(err as Error)?.stack ?? err}`);
        continue;
      }
      const tried = new Set<string>();
      for (let p = 0; p < Math.min(3, editor.pageCount); p++) {
        const page = editor.page(p);
        page.lines.forEach((line, li) => {
          if (line.locked) return;
          const cells = line.elements.filter((e) => e.kind === "cell");
          const last = cells[cells.length - 1];
          if (!last || last.kind !== "cell") return;
          const font = page.text.chars[last.chars[0]!]!.font;
          if (tried.has(font.name) || !(font.trueType || font.cff) || !last.chars.every((i) => page.text.chars[i]!.font === font) || (families.get(family(font)) ?? 0) < 2) return;
          if (line.direction[0] !== 1 || line.direction[1] !== 0) return; // 帯の比べ方を横書きに限る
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
            const where = `page ${p + 1}, line ${li}, ${font.name} + ${JSON.stringify(ch)}`;
            const row = (result: string) => rows.push([file, p + 1, font.name, `U+${ch.codePointAt(0)!.toString(16).toUpperCase()}`, result].join("\t"));
            const current = editor.page(p);
            const before = current.text;
            // 比べる兄弟のフォント
            const { ref: siblingRef, bytes: siblingBytes } = candidates.get(ch)!;
            const n = current.lines[li]!.elements.length;
            let r: ReturnType<typeof current.replace>;
            try {
              r = current.replace(li, { from: n, to: n, text: ch }, { anchor: "start" });
            } catch (err) {
              if (err instanceof PdfError) {
                row(`refused:${err.message.slice(0, 60)}`);
                continue;
              }
              fail(`${where}: ${(err as Error)?.stack ?? err}`);
              continue;
            }
            if (!r.changed || !r.supplied?.includes(ch)) {
              row(r.changed ? "written-without-supplement" : `rejected:${(editor.supplementProblem ?? "").replace(/\d+/g, "N").slice(0, 70)}`);
              if (r.changed) editor.undo();
              continue;
            }
            added++;
            try {
              // 1. 行の外の字は元のまま、入れた字が増えた
              const after = editor.page(p).text;
              const count = (cs: typeof before.chars) => cs.filter((c) => c.text === ch).length;
              if (count(after.chars) !== count(before.chars) + last.chars.length) fail(`${where}: the inserted character does not read back`);
              const inLine = new Set(current.lines[li]!.elements.flatMap((e) => (e.kind === "cell" ? e.chars : [])));
              const outside = before.chars.filter((_, i) => !inLine.has(i)).map((c) => `${c.glyph.code}:${c.text}:${c.matrix.join(",")}`);
              const kept = after.chars.map((c) => `${c.glyph.code}:${c.text}:${c.matrix.join(",")}`);
              let j = 0;
              for (const c of kept) if (j < outside.length && c === outside[j]) j++;
              if (j < outside.length) fail(`${where}: a character outside the line changed (${j} of ${outside.length} kept)`);

              // 2. 帯の外の描画と qpdf
              const edited = doc.rewrite(fixed());
              const editedPath = write(edited);
              const originalPath = write(original);
              if (qpdf(editedPath, password) > qpdf(originalPath, password)) fail(`${where}: qpdf --check got worse`);
              const a = render(originalPath, password, p);
              const b = render(editedPath, password, p);
              if (a && b && a.width === b.width && a.height === b.height) {
                const [, , , y1] = current.bounds;
                const line = current.lines[li]!;
                const size = Math.max(line.line.size, line.ascent + line.descent);
                // 帯：ベースラインの上下（ページの座標で y が上向き。画像は下向き）
                const top = Math.max(0, Math.floor(y1 - (line.baseline * -1 + line.ascent + 2 * size)) - 2);
                const bottom = Math.min(a.height, Math.ceil(y1 - (line.baseline * -1 - line.descent - 2 * size)) + 2);
                const stride = a.width * 3;
                for (let y = 0; y < a.height; y++) {
                  if (y >= top && y < bottom) continue;
                  if (!a.pixels.subarray(y * stride, (y + 1) * stride).equals(b.pixels.subarray(y * stride, (y + 1) * stride))) {
                    fail(`${where}: rendering changed outside the line (row ${y}, band ${top}–${bottom})`);
                    break;
                  }
                }
              } else fail(`${where}: poppler does not render the page${a ? "" : " (original)"}`);

              // 3. 足した字形だけを描いたものと、兄弟の書体のその字を描いたもの
              const loader = editor.extractor.fonts;
              // 入れた字（足したフォントの名前は元のまま。兄弟は部分集合の印が違う）
              const inserted = after.chars.find((c) => c.text === ch && c.font.name === font.name)!;
              const targetRef = loader.refOf(inserted.font);
              const targetCode = inserted.glyph;
              if (!targetRef) fail(`${where}: the font to compare is not found`);
              else {
                const hex = (bytes: Uint8Array) => [...bytes].map((x) => x.toString(16).padStart(2, "0")).join("");
                const codeBytes = (code: number, length: number) => Uint8Array.from({ length }, (_, i) => (code >> (8 * (length - 1 - i))) & 0xff);
                const glyphPage = (fontRef: PdfRef, bytes: Uint8Array) => {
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
                const mine = glyphPage(targetRef, codeBytes(targetCode.code, targetCode.length));
                const theirs = glyphPage(siblingRef, siblingBytes);
                if (!mine || !theirs) fail(`${where}: poppler does not render the glyph alone`);
                else if (!mine.pixels.equals(theirs.pixels)) fail(`${where}: the added glyph is drawn differently from the other embedding's`);
                else if (mine.pixels.every((v) => v === 255)) fail(`${where}: the added glyph draws nothing`);
              }

              // 4. fontTools
              const dict = asDict(doc.resolve(targetRef ?? undefined));
              let fontDict = dict;
              if (dict && nameOf(doc.resolve(dict.get("Subtype"))) === "Type0") {
                const d = doc.resolve(dict.get("DescendantFonts"));
                fontDict = Array.isArray(d) ? asDict(doc.resolve(d[0])) : null;
              }
              const fdesc = asDict(doc.resolve(fontDict?.get("FontDescriptor")));
              const programRef = fdesc?.get("FontFile2") ?? fdesc?.get("FontFile3");
              const dumped = fontToolsDump([editedPath], () => password).get(editedPath);
              const dump = dumped?.find((f) => programRef instanceof PdfRef && f.ref[0] === programRef.num);
              if (!dump) fail(`${where}: fontTools does not find the extended program`);
              else {
                if (dump.errors && Object.keys(dump.errors).length > 0) fail(`${where}: fontTools cannot read ${JSON.stringify(dump.errors).slice(0, 200)}`);
                const c = compareFontPrograms(PdfDocument.load(edited, { password }), [dump]);
                if (c.differ > 0) fail(`${where}: fontTools reads the extended program differently: ${c.details.join(" ").slice(0, 300)}`);
              }
              row("added");
            } finally {
              // 5. 取り消すと元のバイト列
              if (!editor.undo()) fail(`${where}: undo failed`);
              else if (!Buffer.from(doc.rewrite(fixed())).equals(Buffer.from(original))) fail(`${where}: after undoing, the document is not rewritten to the same bytes`);
            }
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
});
