// 画面の表示を、本番と同じ形（GitHub Pages と同じ /pdf-editor/ 配下）にビルドして、本物のブラウザで確かめる。
// gate だけで走る。Chromium（Playwright）と qpdf が必要。
// - 各ページが正しい大きさ・向きで、正しい場所に正しい色で描かれる。
// - 見えているあたりのページだけを描き、離れたページの画素は捨てる。
// - 暗号化された文書は、正しいパスワードを入れるまで描かず、入れたら描く。
// - 通信は配信元への読み込み（GET）だけで、失敗しない。ファイルの中身は外に出ない。
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { build, preview, type PreviewServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
const BASE = "/pdf-editor/";
const tmp = mkdtempSync(join(tmpdir(), "pdf-editor-web-"));
let server: PreviewServer;
let browser: Browser;
let url: string;

beforeAll(async () => {
  const outDir = join(tmp, "dist");
  await build({ root, base: BASE, logLevel: "silent", build: { outDir, emptyOutDir: true } });
  server = await preview({ root, base: BASE, logLevel: "silent", build: { outDir }, preview: { host: "127.0.0.1", port: 0 } });
  url = server.resolvedUrls!.local[0]!;
  browser = await chromium.launch();
}, 120_000);

afterAll(async () => {
  await browser?.close();
  await server?.close();
  rmSync(tmp, { recursive: true, force: true });
});

// ---- 検査用のPDFを作る ----

type Obj = string | { dict: string; stream: string };

/** オブジェクト 1, 2, … を並べ、xref 表をつけたPDF。1 はカタログ。 */
function makePdf(objects: Obj[]): Buffer {
  let out = "%PDF-1.7\n%\xe2\xe3\xcf\xd3\n";
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(out.length);
    const body = typeof o === "string" ? o : `<< ${o.dict} /Length ${o.stream.length} >>\nstream\n${o.stream}\nendstream`;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f\r\n`;
  out += offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n\r\n`).join("");
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

/**
 * 3ページ：
 * 1. 縦 200×300pt、左下に赤い四角、Helvetica（埋め込みなし）の文字
 * 2. 横 300×200pt、右上に緑の四角、明朝（埋め込みなし、UniJIS-UCS2-H）の日本語
 * 3. 縦 200×300pt を /Rotate 90（時計回り）。左上に青い四角 → 表示では右上に来る
 */
function shapes(): Buffer {
  const page = (box: string, contents: number, extra = "") =>
    `<< /Type /Page /Parent 2 0 R /MediaBox ${box} /Contents ${contents} 0 R /Resources << /Font << /F1 9 0 R /F2 10 0 R >> >> ${extra}>>`;
  // 「日本」を UTF-16BE で
  const nihon = "<65e5672c>";
  return makePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 >>",
    page("[0 0 200 300]", 6),
    page("[0 0 300 200]", 7),
    page("[0 0 200 300]", 8, "/Rotate 90 "),
    { dict: "", stream: "1 0 0 rg 20 20 60 60 re f 0 g BT /F1 14 Tf 20 200 Td (Hello) Tj ET" },
    { dict: "", stream: `0 0.6 0 rg 220 120 60 60 re f 0 g BT /F2 24 Tf 20 40 Td ${nihon} Tj ET` },
    { dict: "", stream: "0 0 1 rg 20 220 60 60 re f" },
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Font /Subtype /Type0 /BaseFont /KozMinPr6N-Regular /Encoding /UniJIS-UCS2-H /DescendantFonts [11 0 R] >>",
    "<< /Type /Font /Subtype /CIDFontType0 /BaseFont /KozMinPr6N-Regular /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 6 >> /FontDescriptor 12 0 R >>",
    "<< /Type /FontDescriptor /FontName /KozMinPr6N-Regular /Flags 6 /FontBBox [0 -120 1000 880] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >>",
  ]);
}

/** n ページ、各ページ 200×200pt を灰色で塗る */
function many(n: number): Buffer {
  const kids = Array.from({ length: n }, (_, i) => `${4 + i} 0 R`).join(" ");
  return makePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${kids}] /Count ${n} /MediaBox [0 0 200 200] >>`,
    { dict: "", stream: "0.5 g 0 0 200 200 re f" },
    ...Array.from({ length: n }, () => "<< /Type /Page /Parent 2 0 R /Contents 3 0 R >>"),
  ]);
}

/**
 * ページ木の壊れ方を変えた2ページの文書。ページは 3（縦・赤）と 4（横・緑）。
 * pdf.js はこれらを別の数え方で読む（同じページを2回数える・フォントをページとして数える・/Count までしか数えない）。
 */
function brokenTree(kids: string, count: number): Buffer {
  return makePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${kids}] /Count ${count} >>`,
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 300] /Contents 6 0 R >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 7 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    { dict: "", stream: "1 0 0 rg 0 0 200 300 re f" },
    { dict: "", stream: "0 0.6 0 rg 0 0 300 200 re f" },
  ]);
}

function qpdfEncrypt(data: Buffer, args: string[]): Buffer {
  const input = join(tmp, "in.pdf");
  const output = join(tmp, "out.pdf");
  writeFileSync(input, data);
  execFileSync("qpdf", ["--allow-weak-crypto", "--encrypt", ...args, "--", input, output]);
  return readFileSync(output);
}

// ---- ブラウザの操作 ----

interface Session {
  context: BrowserContext;
  page: Page;
  /** 配信元以外への通信・GET 以外の通信・失敗した読み込み・エラーの記録（空であるべき） */
  problems: string[];
  /** 読み込んだ URL（配信元からの相対） */
  fetched: string[];
}

async function open(options: { width?: number; height?: number; scale?: number } = {}): Promise<Session> {
  const context = await browser.newContext({
    viewport: { width: options.width ?? 800, height: options.height ?? 600 },
    deviceScaleFactor: options.scale ?? 1,
  });
  const page = await context.newPage();
  const problems: string[] = [];
  const fetched: string[] = [];
  const origin = new URL(url).origin;
  page.on("request", (r) => {
    if (r.url().startsWith("data:") || r.url().startsWith("blob:")) return;
    if (new URL(r.url()).origin !== origin) problems.push(`request to another origin: ${r.url()}`);
    else if (r.method() !== "GET") problems.push(`${r.method()} ${r.url()}`);
    else fetched.push(r.url().slice(url.length));
  });
  page.on("response", (r) => {
    if (r.status() >= 400) problems.push(`${r.status()} ${r.url()}`);
  });
  page.on("requestfailed", (r) => problems.push(`failed: ${r.url()} ${r.failure()?.errorText}`));
  page.on("pageerror", (e) => problems.push(`page error: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error") problems.push(`console error: ${m.text()}`);
  });
  await page.goto(url);
  return { context, page, problems, fetched };
}

async function upload(page: Page, name: string, data: Buffer) {
  await page.setInputFiles('input[type="file"]', { name, mimeType: "application/pdf", buffer: data });
}

const slot = (page: Page, n: number) => page.locator(`[data-page="${n}"]`);

async function waitRendered(page: Page, n: number) {
  await page.waitForSelector(`[data-page="${n}"][data-state="rendered"]`, { timeout: 20_000 });
}

/** ページ n の、左上からの割合 (fx, fy) の位置の色 */
async function color(page: Page, n: number, fx: number, fy: number): Promise<[number, number, number]> {
  return page.evaluate(
    ([n, fx, fy]) => {
      const c = document.querySelector<HTMLCanvasElement>(`[data-page="${n}"] canvas`)!;
      const d = c.getContext("2d")!.getImageData(Math.floor(fx * c.width), Math.floor(fy * c.height), 1, 1).data;
      return [d[0]!, d[1]!, d[2]!] as [number, number, number];
    },
    [n, fx, fy] as const,
  );
}

async function canvasSize(page: Page, n: number) {
  return page.evaluate((n) => {
    const c = document.querySelector<HTMLCanvasElement>(`[data-page="${n}"] canvas`);
    return c ? { width: c.width, height: c.height } : null;
  }, n);
}

const near = (a: number, b: number, tolerance = 2) => Math.abs(a - b) <= tolerance;
const RED: [number, number, number] = [255, 0, 0];
const GREEN: [number, number, number] = [0, 153, 0];
const BLUE: [number, number, number] = [0, 0, 255];
const WHITE: [number, number, number] = [255, 255, 255];

function expectColor(got: [number, number, number], want: [number, number, number]) {
  expect(got.every((v, i) => near(v, want[i]!, 3)), `${got} ≈ ${want}`).toBe(true);
}

/** shapes() の3ページが正しく描かれていること */
async function expectShapes(page: Page) {
  for (const n of [1, 2, 3]) await waitRendered(page, n);
  // 大きさと向き：実寸（96/72 倍）で、3ページ目は回転して横長
  const px = 96 / 72;
  const sizes = [
    [200, 300],
    [300, 200],
    [300, 200],
  ];
  for (const [i, [w, h]] of sizes.entries()) {
    const box = (await slot(page, i + 1).boundingBox())!;
    expect(near(box.width, w! * px, 1) && near(box.height, h! * px, 1), `page ${i + 1}: ${box.width}×${box.height}`).toBe(true);
  }
  // 色の位置（PDF の座標は左下が原点、画面は左上が原点）
  expectColor(await color(page, 1, 50 / 200, 1 - 50 / 300), RED);
  expectColor(await color(page, 1, 150 / 200, 1 - 50 / 300), WHITE);
  expectColor(await color(page, 2, 250 / 300, 1 - 150 / 200), GREEN);
  expectColor(await color(page, 2, 50 / 300, 1 - 150 / 200), WHITE);
  // 3ページ目：回転前の (50, 250) は、時計回りに90度回すと表示の (250, 50)（左上から）
  expectColor(await color(page, 3, 250 / 300, 50 / 200), BLUE);
  expectColor(await color(page, 3, 50 / 300, 50 / 200), WHITE);
}

describe("page display in a real browser", () => {
  it("draws every page with the right size, orientation and colours, using the bundled fonts and CMaps", async () => {
    const s = await open();
    await upload(s.page, "shapes.pdf", shapes());
    await expectShapes(s.page);
    // 文字が描かれている（1ページ目の Helvetica、2ページ目の日本語）
    const dark = async (n: number, x0: number, y0: number, x1: number, y1: number) =>
      s.page.evaluate(
        ([n, x0, y0, x1, y1]) => {
          const c = document.querySelector<HTMLCanvasElement>(`[data-page="${n}"] canvas`)!;
          const d = c.getContext("2d")!.getImageData(x0 * c.width, y0 * c.height, (x1 - x0) * c.width, (y1 - y0) * c.height).data;
          let count = 0;
          for (let i = 0; i < d.length; i += 4) if (d[i]! < 100 && d[i + 1]! < 100 && d[i + 2]! < 100) count++;
          return count;
        },
        [n, x0, y0, x1, y1] as const,
      );
    expect(await dark(1, 0.1, 0.2, 0.6, 0.4)).toBeGreaterThan(20);
    expect(await dark(2, 0.05, 0.6, 0.3, 0.85)).toBeGreaterThan(20);
    // 日本語の文字を読むための CMap を、配信元の pdfjs/ から読めている
    expect(s.fetched).toContain("pdfjs/cmaps/UniJIS-UCS2-H.bcmap");
    expect(s.problems).toEqual([]);
    await s.context.close();
  }, 60_000);

  it("renders sharply on high-density screens", async () => {
    const s = await open({ scale: 2 });
    await upload(s.page, "shapes.pdf", shapes());
    await waitRendered(s.page, 1);
    const box = (await slot(s.page, 1).boundingBox())!;
    const size = (await canvasSize(s.page, 1))!;
    expect(near(size.width, box.width * 2) && near(size.height, box.height * 2), `${size.width}×${size.height}`).toBe(true);
    await s.context.close();
  }, 60_000);

  it("fits the widest page to a narrow window", async () => {
    const s = await open({ width: 360 });
    await upload(s.page, "shapes.pdf", shapes());
    await waitRendered(s.page, 1);
    await waitRendered(s.page, 2);
    const main = (await s.page.locator("main").boundingBox())!;
    const wide = (await slot(s.page, 2).boundingBox())!;
    const tall = (await slot(s.page, 1).boundingBox())!;
    expect(wide.width).toBeLessThanOrEqual(main.width);
    expect(wide.width).toBeGreaterThan(main.width - 60);
    // すべてのページに同じ倍率：縦長のページの幅は、横長のページの 200/300
    expect(near(tall.width, (wide.width * 200) / 300, 1)).toBe(true);
    expectColor(await color(s.page, 2, 250 / 300, 1 - 150 / 200), GREEN);
    expect(s.problems).toEqual([]);
    await s.context.close();
  }, 60_000);

  it("draws only the pages near the screen and lets go of the others", async () => {
    const s = await open();
    await upload(s.page, "many.pdf", many(60));
    await waitRendered(s.page, 1);
    expect(await slot(s.page, 60).getAttribute("data-state")).toBe("pending");
    expect(await canvasSize(s.page, 60)).toBeNull();
    const before = await s.page.locator('[data-state="rendered"]').count();
    expect(before).toBeLessThan(15);

    await slot(s.page, 60).scrollIntoViewIfNeeded();
    await waitRendered(s.page, 60);
    expectColor(await color(s.page, 60, 0.5, 0.5), [128, 128, 128]);
    await s.page.waitForSelector('[data-page="1"][data-state="pending"]');
    expect(await canvasSize(s.page, 1)).toBeNull();
    expect(await s.page.locator('[data-state="rendered"]').count()).toBeLessThan(15);
    expect(s.problems).toEqual([]);
    await s.context.close();
  }, 60_000);

  it("shows each page of the document's page tree, even where pdf.js counts pages differently", async () => {
    // 文書のページは（このアプリが読んだ）3, 4 の2つ。pdf.js の何ページ目かではなく、ページのオブジェクトで描く。
    for (const [kids, count] of [
      ["3 0 R 3 0 R 4 0 R", 3], // pdf.js：3, 3, 4
      ["5 0 R 3 0 R 4 0 R", 3], // pdf.js：5（フォント）, 3, 4
    ] as const) {
      const s = await open();
      await upload(s.page, "tree.pdf", brokenTree(kids, count));
      await waitRendered(s.page, 1);
      await waitRendered(s.page, 2);
      expect(await s.page.locator("[data-page]").count()).toBe(2);
      const [a, b] = [(await slot(s.page, 1).boundingBox())!, (await slot(s.page, 2).boundingBox())!];
      expect(a.width < a.height && b.width > b.height, kids).toBe(true);
      expectColor(await color(s.page, 1, 0.5, 0.5), RED);
      expectColor(await color(s.page, 2, 0.5, 0.5), GREEN);
      expect(s.problems).toEqual([]);
      await s.context.close();
    }
    // pdf.js が /Count までしか数えず、2つ目のページを描けない：取り違えず、描けないと示す
    const s = await open();
    await upload(s.page, "tree.pdf", brokenTree("3 0 R 4 0 R", 1));
    await waitRendered(s.page, 1);
    expectColor(await color(s.page, 1, 0.5, 0.5), RED);
    expect(await slot(s.page, 2).getAttribute("data-state")).toBe("missing");
    await slot(s.page, 2).getByText("このページは表示できません").waitFor();
    expect(s.problems).toEqual([]);
    await s.context.close();
  }, 60_000);

  const encrypted: [name: string, data: () => Buffer, password: string][] = [
    ["AES-256 (R6)", () => qpdfEncrypt(shapes(), ["pässwörd", "owner", "256"]), "pässwörd"],
    ["AES-256 (R6), owner password", () => qpdfEncrypt(shapes(), ["user", "öwner", "256"]), "öwner"],
    ["AES-128 (R4)", () => qpdfEncrypt(shapes(), ["secret", "owner", "128", "--use-aes=y"]), "secret"],
    ["RC4 40-bit (R2)", () => qpdfEncrypt(shapes(), ["secret", "owner", "40"]), "secret"],
    // R6 は SASLprep をかけたパスワードで鍵を作る：「Ⅸ」と打てば "IX" で作った文書が開く
    ["AES-256 (R6), SASLprep", () => qpdfEncrypt(shapes(), ["IX", "owner", "256"]), "Ⅸ"],
    // SASLprep をかけずに作られた文書も、打った文字列のままで開く
    ["AES-256 (R6), password made without SASLprep", () => qpdfEncrypt(shapes(), ["Ⅸ", "owner", "256"]), "Ⅸ"],
  ];
  for (const [name, data, password] of encrypted) {
    it(`asks for the password before drawing: ${name}`, async () => {
      const s = await open();
      await upload(s.page, "secret.pdf", data());
      await s.page.getByLabel("パスワード").waitFor();
      expect(await s.page.locator("[data-page]").count()).toBe(0);
      await s.page.getByLabel("パスワード").fill("wrong");
      await s.page.getByRole("button", { name: "開く" }).click();
      await s.page.getByRole("alert").filter({ hasText: "パスワードが違います" }).waitFor();
      expect(await s.page.locator("[data-page]").count()).toBe(0);
      await s.page.getByLabel("パスワード").fill(password);
      await s.page.getByRole("button", { name: "開く" }).click();
      await expectShapes(s.page);
      expect(s.problems).toEqual([]);
      await s.context.close();
    }, 60_000);
  }

  it("shows no pages for a file it cannot read", async () => {
    const s = await open();
    await upload(s.page, "broken.pdf", Buffer.from("this is not a PDF"));
    await s.page.getByText("失敗：").waitFor();
    expect(await s.page.locator("[data-page]").count()).toBe(0);
    expect(s.problems).toEqual([]);
    await s.context.close();
  }, 60_000);

  it("says so, instead of breaking, for a document it cannot write out", async () => {
    // trailer の /Root が存在しないオブジェクトを指し、ファイルのどこにもカタログがない：ページもない
    const data = Buffer.from(makePdf(["<< /Note (no catalog) >>"]).toString("latin1").replace("/Root 1 0 R", "/Root 99 0 R"), "latin1");
    const s = await open();
    await upload(s.page, "no-catalog.pdf", data);
    await s.page.getByRole("alert").filter({ hasText: "この文書は書き出せないため、表示できません" }).waitFor();
    expect(await s.page.locator("[data-page]").count()).toBe(0);
    expect(s.problems).toEqual([]);
    await s.context.close();
  }, 60_000);

  it("ships the pdf.js licence with the app", async () => {
    const s = await open();
    const href = await s.page.getByRole("link", { name: "Apache License 2.0" }).getAttribute("href");
    const res = await s.page.request.get(new URL(href!, url).href);
    expect(res.status()).toBe(200);
    expect(await res.text()).toContain("Apache License");
    await s.context.close();
  });
});
