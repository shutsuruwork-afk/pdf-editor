// 書き足しの外は画素を一つも変えない。既存ソフトの入力（保存した PDF）からだけ確かめる。
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PdfDocument, rewriteWithAdditions, TextExtractor, type AddBox, type PageAddition } from "../src";
import { enc, PdfBuilder } from "./helpers/build";
import { fontsDir } from "./helpers/corpus";
import { readPpm, type Image } from "./helpers/ink";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAACAAAAAYCAYAAACbU/80AAAANUlEQVR42mMUeWD3n4ECcMKiajIl+pkYBhiMOmDUAaMOGHXAqANGHTDqgFEHjDpg1AGjDgAA8GkEbjN6XjcAAAAASUVORK5CYII=", "base64");
const jpeg = Buffer.from("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAIBAQEBAQIBAQECAgICAgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBwYGCAsICQoKCgoKBggLDAsKDAkKCgr/2wBDAQICAgICAgUDAwUKBwYHCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgr/wAARCAAYACADAREAAhEBAxEB/8QAFgABAQEAAAAAAAAAAAAAAAAAAAcI/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/EABYBAQEBAAAAAAAAAAAAAAAAAAAJBf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AM3tBWABQFBEDwE/T7XwAUBQRA8BP0+18AFAUEQPAf/Z", "base64");

function original(rotation: number): Uint8Array {
  const b = new PdfBuilder()
    .obj(1, "<< /Type /Catalog /Pages 2 0 R >>")
    .obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 200 200] /Rotate " + rotation + " >>")
    .obj(3, "<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << >> >>")
    .stream(4, "", enc("0 g 10 10 100 16 re f 170 10 20 100 re f 3 0 0 2 7 9 cm 1 1 2 2 re W n 0 0 m % tail"));
  b.xrefTable("<< /Root 1 0 R /Size 5 >>");
  return b.bytes();
}

function render(path: string): Image[] {
  execFileSync("pdftoppm", ["-r", "144", "-singlefile", path, path + "-pm"]);
  const js = path + "-js.ppm";
  const log = execFileSync(process.execPath, ["test/tools/pdfjs_render.mjs"], {
    input: [path, "0", "2", js].join("\t") + "\n", encoding: "utf8",
  });
  expect(JSON.parse(log.trim())).toMatchObject({ ok: true });
  return [readPpm(path + "-pm.ppm"), readPpm(js)];
}

function changed(before: Image, after: Image, regions: readonly AddBox[], angle: number): void {
  expect([before.width, before.height, after.width, after.height]).toEqual([400, 400, 400, 400]);
  const counts = regions.map(() => 0);
  let outside = 0;
  for (let y = 0, at = 0; y < 400; y++) {
    for (let x = 0; x < 400; x++, at += 3) {
      const a = before.pixels, b = after.pixels;
      if (a[at] === b[at] && a[at + 1] === b[at + 1] && a[at + 2] === b[at + 2]) continue;
      // 全領域をあらかじめ整数座標で指定。どちらの辺に隣接する画素も除外しない。
      let u = (x + 0.5) / 2, v = 200 - (y + 0.5) / 2;
      for (let i = 0; i < angle; i += 90) [u, v] = [200 - v, u];
      const idx = regions.findIndex(([x0, y0, x1, y1]) => x0 <= u && u < x1 && y0 <= v && v < y1);
      if (idx < 0) outside++;
      else counts[idx]!++;
    }
  }
  expect(outside).toBe(0);
  for (const [i, count] of counts.entries()) expect(count, "region " + i).toBeGreaterThan(40);
}

describe("page additions in independent readers", () => {
  it.each([0, 90, 180, 270])("draws every item and only the specified areas with page rotation %i", angle => {
    const font = new Uint8Array(readFileSync(join(fontsDir, "bizudgothic", "BIZUDGothic-Regular.ttf")));
    const items: PageAddition[] = [
      { kind: "text", x: 10, y: 150, text: "日本A", size: 24, font },
      { kind: "image", bytes: png, x: 80, y: 140, width: 48, height: 36 },
      { kind: "image", bytes: jpeg, x: 138, y: 140, width: 48, height: 36 },
      { kind: "stroke", width: 4, paths: [[[14, 114], [29, 85], [44, 103]]] },
      { kind: "note", x: 62, y: 82, size: 32, contents: "内容を確認" },
      { kind: "highlight", rect: [15, 12, 100, 24] }, // 黒地
      { kind: "square", rect: [116, 79, 150, 117], width: 2 },
      { kind: "line", from: [120, 20], to: [150, 60], width: 4 },
      { kind: "ink", paths: [[[10, 42], [22, 63], [36, 44]]], width: 2 },
    ];
    // 印が消えていないことを文字・画像の左右に分けて調べる。API が返す箱を正解には使わない。
    const regions: AddBox[] = [
      [10, 145, 34, 174], [34, 145, 58, 174], [58, 145, 70, 174],
      [80, 140, 104, 176], [104, 140, 128, 176], [138, 140, 162, 176], [162, 140, 186, 176],
      [12, 83, 46, 116], [62, 82, 94, 114], [15, 12, 100, 24], [116, 79, 150, 117],
      [118, 18, 152, 62], [9, 41, 37, 64],
    ];
    const data = original(angle);
    const written = rewriteWithAdditions(PdfDocument.load(data), [{ page: 0, items }]);
    if (!written.ok) throw Error(written.message);
    const reload = PdfDocument.load(written.bytes);
    const chars = new TextExtractor(reload).page(reload.getPages()[0]!.dict).chars;
    expect(chars.map(c => c.text).join("")).toBe("日本A");
    for (const c of chars) {
      expect(c.font.presence(c.glyph)).toBe("present");
      expect(c.font.drawnAlike(c.glyph)).toBe(true);
    }
    const dir = mkdtempSync(join(tmpdir(), "add-"));
    try {
      const src = join(dir, "in.pdf"), dst = join(dir, "out.pdf");
      writeFileSync(src, data);
      writeFileSync(dst, written.bytes);
      execFileSync("qpdf", ["--check", dst]); // 警告（終了値 3）も失敗
      expect(execFileSync("pdftotext", ["-raw", "-enc", "UTF-8", dst, "-"], { encoding: "utf8" }).trim()).toBe("日本A");
      const before = render(src), after = render(dst);
      for (let i = 0; i < 2; i++) changed(before[i]!, after[i]!, regions, angle);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
