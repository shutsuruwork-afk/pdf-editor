// 保存したファイルを、独立した実装で確かめる（gate だけで走る。qpdf と poppler-utils が必要）。
// - qpdf --check：構造とストリームに誤りがない。
// - qpdf で読んだ値：自分で暗号化した文字列・ストリームを、別の実装が同じ値に戻せる。
// - pdftoppm（poppler）で描画：編集していないページは、保存の前後で1画素も変わらない。
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { PdfDict, PdfDocument, PdfRef, PdfStream, PdfString, type PdfObject } from "../src";
import { PdfBuilder, enc } from "./helpers/build";
import { randomBytesFrom, rng } from "./helpers/random";

const dir = mkdtempSync(join(tmpdir(), "pdf-editor-save-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let counter = 0;
function file(data: Uint8Array): string {
  const path = join(dir, `${counter++}.pdf`);
  writeFileSync(path, data);
  return path;
}

const fixture = (name: string) => new Uint8Array(readFileSync(new URL(`fixtures/${name}`, import.meta.url)));
const utf8 = (s: string) => new TextEncoder().encode(s);

/** qpdf --check が警告なしで通ること */
function expectQpdfClean(path: string, password: string) {
  const r = spawnSync("qpdf", ["--check", `--password=${password}`, path], { encoding: "utf8" });
  if (r.error) throw r.error; // qpdf がない：gate では失敗にする
  // 終了コード：0 = 問題なし、2 = 誤り、3 = 警告
  expect(`${r.stdout}${r.stderr}`).not.toMatch(/WARNING/);
  expect(r.stdout).toContain("No syntax or stream encoding errors found");
  expect(r.status).toBe(0);
}

/** qpdf で読んだ値（暗号化は qpdf が解く） */
function qpdfJson(path: string, password: string) {
  const out = execFileSync("qpdf", [`--password=${password}`, "--json", "--json-stream-data=none", path], { encoding: "utf8" });
  return JSON.parse(out) as { qpdf: [unknown, Record<string, { value?: Record<string, string>; stream?: unknown }>] };
}

function qpdfStreamData(path: string, password: string, num: number): Buffer {
  return execFileSync("qpdf", [`--password=${password}`, `--show-object=${num}`, "--filtered-stream-data", path]);
}

/** すべてのページを描画した画素（ページごと） */
function render(path: string, password: string): Buffer[] {
  const prefix = join(dir, `r${counter++}`);
  const args = ["-r", "36"];
  if (password) args.push("-upw", password);
  execFileSync("pdftoppm", [...args, path, prefix]);
  const base = prefix.slice(dir.length + 1);
  return readdirSync(dir)
    .filter((f) => f.startsWith(`${base}-`) && f.endsWith(".ppm"))
    .sort((a, b) => Number(a.slice(base.length + 1, -4)) - Number(b.slice(base.length + 1, -4)))
    .map((f) => readFileSync(join(dir, f)));
}

/** 3ページの文書。各ページに色の違う四角と文字がある。 */
function threePages(): Uint8Array {
  const b = new PdfBuilder();
  b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  b.obj(2, "<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 >>");
  b.obj(6, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  [3, 4, 5].forEach((n, i) => {
    b.obj(n, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Contents ${n + 4} 0 R /Resources << /Font << /F1 6 0 R >> >> >>`);
    const color = ["1 0 0", "0 0.6 0", "0 0 1"][i];
    b.stream(n + 4, "", enc(`${color} rg 30 30 120 80 re f BT /F1 18 Tf 40 200 Td (Page ${i + 1}) Tj ET`));
  });
  b.xrefTable("<< /Size 10 /Root 1 0 R >>");
  return b.bytes();
}

function qpdfTransform(data: Uint8Array, args: string[]): Uint8Array {
  const out = join(dir, `t${counter++}.pdf`);
  execFileSync("qpdf", [...args, file(data), out]);
  return new Uint8Array(readFileSync(out));
}

const corpus: [name: string, make: () => Uint8Array, password: string][] = [
  ["three pages (xref table)", threePages, ""],
  ["three pages, object streams by qpdf (xref stream)", () => qpdfTransform(threePages(), ["--object-streams=generate"]), ""],
  ["three pages, linearized by qpdf", () => qpdfTransform(threePages(), ["--linearize"]), ""],
  ["three pages, AES-256 by qpdf", () => qpdfTransform(threePages(), ["--encrypt", "u", "o", "256", "--"]), "u"],
  ["plain.pdf", () => fixture("plain.pdf"), ""],
  ["rc4-40.pdf", () => fixture("rc4-40.pdf"), ""],
  ["rc4-128.pdf", () => fixture("rc4-128.pdf"), ""],
  ["aes-128.pdf", () => fixture("aes-128.pdf"), ""],
  ["aes-128-cleartext-metadata.pdf", () => fixture("aes-128-cleartext-metadata.pdf"), ""],
  ["aes-256-r5.pdf", () => fixture("aes-256-r5.pdf"), ""],
  ["aes-256.pdf", () => fixture("aes-256.pdf"), ""],
  ["aes-256-objstm.pdf", () => fixture("aes-256-objstm.pdf"), ""],
  ["aes-128-user.pdf", () => fixture("aes-128-user.pdf"), "secret"],
  ["aes-256-user.pdf", () => fixture("aes-256-user.pdf"), "pässwörd"],
];

describe("saved files checked by independent implementations", () => {
  for (const [name, make, password] of corpus) {
    it(name, () => {
      const random = randomBytesFrom(rng(name.length));
      const original = make();
      const originalPath = file(original);
      expectQpdfClean(originalPath, password);
      const before = render(originalPath, password);
      expect(before.length).toBeGreaterThan(0);

      // 1. 見た目に関わらない編集（文書情報の題名）：全ページが1画素も変わらない
      const doc = PdfDocument.load(original, { password });
      const title = "保存の検査 (title)";
      const infoRef = doc.trailer.get("Info");
      const info = new PdfDict(new Map(infoRef ? (doc.resolve(infoRef) as PdfDict).map : []));
      info.map.set("Title", new PdfString(utf8(title), false));
      let infoNum: number;
      if (infoRef instanceof PdfRef) {
        doc.setObject(infoRef, info);
        infoNum = infoRef.num;
      } else {
        infoNum = doc.createObject(info).num; // /Info がない：作るだけで trailer からは辿れない
      }
      const v2 = doc.save({ randomBytes: random });
      const v2Path = file(v2);
      expectQpdfClean(v2Path, password);
      expect(render(v2Path, password)).toEqual(before);
      const json = qpdfJson(v2Path, password);
      const titleValue = json.qpdf[1][`obj:${infoNum} 0 R`]!.value!["/Title"];
      expect(titleValue).toBe(`b:${Buffer.from(utf8(title)).toString("hex")}`);

      // 2. 1ページ目に描き足す（保存の上に保存を重ねる）：1ページ目だけが変わる
      const doc2 = PdfDocument.load(v2, { password });
      const page = doc2.getPages()[0]!;
      const drawing = "% added by the save test\n0.9 0.5 0 rg 0 0 40 40 re f";
      const added = doc2.createObject(new PdfStream(new PdfDict(), enc(drawing), 0));
      const contents = doc2.resolve(page.dict.get("Contents"));
      const list: PdfObject[] = Array.isArray(contents) ? [...contents] : [page.dict.get("Contents")!];
      const pd = new PdfDict(new Map(page.dict.map));
      pd.map.set("Contents", [...list, added]);
      doc2.setObject(page.ref!, pd);
      const v3 = doc2.save({ randomBytes: random });
      const v3Path = file(v3);
      expectQpdfClean(v3Path, password);
      const after = render(v3Path, password);
      expect(after).toHaveLength(before.length);
      expect(after[0]).not.toEqual(before[0]);
      for (let i = 1; i < before.length; i++) expect(after[i]).toEqual(before[i]);
      expect(qpdfStreamData(v3Path, password, added.num).toString("latin1")).toBe(drawing);
    }, 60_000);
  }

  it("the gate has the external tools it needs", () => {
    expect(execFileSync("qpdf", ["--version"], { encoding: "utf8" })).toMatch(/qpdf version/);
    expect(spawnSync("pdftoppm", ["-v"], { encoding: "utf8" }).stderr).toMatch(/pdftoppm version/);
  });
});

describe("render comparison sanity", () => {
  it("detects a change on an untouched page (the comparison is not vacuous)", () => {
    const data = threePages();
    const doc = PdfDocument.load(data);
    const page = doc.getPages()[2]!;
    const pd = new PdfDict(new Map(page.dict.map));
    pd.map.set("Rotate", 90);
    doc.setObject(page.ref!, pd);
    const before = render(file(data), "");
    const after = render(file(doc.save()), "");
    expect(after[0]).toEqual(before[0]);
    expect(after[2]).not.toEqual(before[2]);
  });
});
