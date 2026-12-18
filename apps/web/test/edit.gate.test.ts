// その場での書き換えを、本番と同じビルドで、本物のブラウザの操作から確かめる。gate だけで走る。Chromium（Playwright）が必要。
// - 行をクリックするとキャレットが字の位置に立ち、打った字が入り、画面は保存されるバイト列と同じ画になる。
// - 選択（ダブルクリック・Shift+矢印・ドラッグ）、消す、行の全体を打ち直す、取り消す・やり直す。
// - 段落：打つと折り返しが組み直され、キャレットは語と一緒に次の行へ移る。行をまたいで選ぶ・写す・置き換える。
//   Enter で段落を分け、Backspace でつなぐ。段落の終わりの改行は、字を打つまで文書を変えない。
//   足した行が下のものに重なったこと、段落として組み直せない理由を伝える。
// - 語に付いた下線・地の色は、語と一緒に動く。描き直しが届く前の映しも、描き直した画と同じ。確かに描けない飾り
//   （蛍光ペンなどの注釈）は、映さずに描き直しを待つ。動かしきれなかった飾りは、知らせる。
// - 入れられない字・編集できない行は、理由を伝えて、文書を変えない。
// - 空白の字のない書体でも、空白を1字ずつ打てる（行の終わりの空白は、次の字が来るまで編集器が覚えている）。
// - ページに収まらなくなった分は、すぐ後ろに足したページへ行く。そこでも、同じように打てる・選べる。ページをまたいで
//   キャレットが動き、選べる。消せば、足したページはなくなる。ほかのページは、番号も画も変わらない。
// - IME の変換は、確定したときに1つの編集として入る。
// - 回転したページでも、キャレットと矢印キーは画面の字の向きに従う。
// - 保存は端末のファイルに書くだけ（開いたファイルへの上書き・別名で保存。File System Access API がなければダウンロード）。
//   通信は配信元への GET だけ。
import { readFileSync } from "node:fs";
import type { Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DocumentEditor, PdfDocument, lineText, loadPredefined, predefinedResources } from "@pdf-editor/core";
import { makePdf, openApp, slot, startApp, upload, waitRendered, type App, type OpenOptions, type Session } from "./helpers/app";
import { empty, font as trueTypeFont, simple, square } from "../../../packages/core/test/helpers/truetype";

let app: App;

beforeAll(async () => {
  app = await startApp();
}, 120_000);

afterAll(async () => {
  await app?.close();
});

/** CSS px / pt（実寸で表示される幅の窓で開く） */
const PX = 96 / 72;

/**
 * 3ページ（どれも 300×200pt）：
 * 1. Helvetica 14pt の "Hello World"（20, 150）と "Second line"（20, 120）、見えない字 "ghost"（20, 90）、右下に赤い四角
 * 2. /Rotate 90。"Turned"（20, 150）
 * 3. 明朝（埋め込みなし、UniJIS-UCS2-H）24pt の「日本」（20, 40）
 */
function sample(): Buffer {
  const page = (contents: number, extra = "") =>
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents ${contents} 0 R /Resources << /Font << /F1 9 0 R /F2 10 0 R >> >> ${extra}>>`;
  return makePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 >>",
    page(6),
    page(7, "/Rotate 90 "),
    page(8),
    {
      dict: "",
      stream: "1 0 0 rg 220 20 60 60 re f 0 g BT /F1 14 Tf 20 150 Td (Hello World) Tj ET BT /F1 14 Tf 20 120 Td (Second line) Tj ET BT /F1 14 Tf 3 Tr 20 90 Td (ghost) Tj ET",
    },
    { dict: "", stream: "BT /F1 14 Tf 20 150 Td (Turned) Tj ET" },
    { dict: "", stream: "BT /F2 24 Tf 20 40 Td <65e5672c> Tj ET" },
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Font /Subtype /Type0 /BaseFont /KozMinPr6N-Regular /Encoding /UniJIS-UCS2-H /DescendantFonts [11 0 R] >>",
    "<< /Type /Font /Subtype /CIDFontType0 /BaseFont /KozMinPr6N-Regular /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 6 >> /FontDescriptor 12 0 R >>",
    "<< /Type /FontDescriptor /FontName /KozMinPr6N-Regular /Flags 6 /FontBBox [0 -120 1000 880] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >>",
  ]);
}

/** Helvetica の字幅（1000 分率） */
const WIDTH: Record<string, number> = { H: 722, e: 556, l: 222, o: 556, " ": 278, W: 944, r: 333, d: 556, "!": 278, T: 611, h: 556, y: 500, u: 556, i: 222, S: 667, c: 500, n: 556 };
function widthOf(text: string, size = 14): number {
  let width = 0;
  for (const c of text) {
    if (WIDTH[c] === undefined) throw new Error(`no width for ${JSON.stringify(c)}`);
    width += WIDTH[c];
  }
  return (width * size) / 1000;
}

/** 保存先を選ぶ窓（File System Access API）のないブラウザにする：保存はダウンロードになる */
const NO_PICKER = "delete window.showSaveFilePicker;";

/** 保存先を選ぶ窓の代わり：選んだことにして、書かれたバイト列を覚える */
const FAKE_PICKER = `
  window.__pickers = [];
  window.__saves = [];
  window.__cancel = false;
  window.showSaveFilePicker = async (options) => {
    window.__pickers.push(options);
    if (window.__cancel) throw new DOMException("The user aborted a request.", "AbortError");
    return {
      name: "chosen.pdf",
      createWritable: async () => {
        const chunks = [];
        return {
          write: async (data) => void chunks.push(...new Uint8Array(data.buffer ?? data)),
          close: async () => void window.__saves.push(chunks),
          abort: async () => {},
        };
      },
    };
  };
`;

/** ファイルを選ぶ窓の代わり：window.__source のバイト列の original.pdf を選んだことにして、そこに書かれたバイト列を覚える */
const FAKE_OPEN = `
  window.__overwrites = [];
  window.__refuse = false;
  window.showOpenFilePicker = async () => [{
    name: "original.pdf",
    getFile: async () => new File([new Uint8Array(window.__source)], "original.pdf", { type: "application/pdf" }),
    createWritable: async () => {
      if (window.__refuse) throw new DOMException("The request is not allowed.", "NotAllowedError");
      const chunks = [];
      return {
        write: async (data) => void chunks.push(...new Uint8Array(data.buffer ?? data)),
        close: async () => void window.__overwrites.push(chunks),
        abort: async () => {},
      };
    },
  }];
`;

async function openEditor(options: OpenOptions = {}, data = sample(), pages = 3): Promise<Session> {
  const s = await openApp(app, { width: 900, height: 1000, ...options });
  await upload(s.page, "sample.pdf", data);
  for (let n = 1; n <= pages; n++) await waitRendered(s.page, n);
  await s.page.getByText("文字をクリックすると、その行を書き換えられます").waitFor();
  return s;
}

/** ページ n の、PDF の座標 (x, y)（回転していないページ）を押す位置 */
async function at(page: Page, n: number, x: number, y: number): Promise<[number, number]> {
  await slot(page, n).scrollIntoViewIfNeeded();
  const box = (await slot(page, n).boundingBox())!;
  return [box.x + x * PX, box.y + (200 - y) * PX];
}

/** キャレットの線（ページの枠の左上からの CSS px）。なければ null */
const caret = (page: Page, n: number | string) =>
  page.evaluate((n) => {
    const c = document.querySelector(`[data-overlay="${n}"] [data-caret]`);
    return c ? (["x1", "y1", "x2", "y2"].map((k) => Number(c.getAttribute(k))) as [number, number, number, number]) : null;
  }, n);

/** 選択の枠（ページの枠の左上からの CSS px の、左・上・右・下）。なければ null */
const selection = (page: Page, n: number) =>
  page.evaluate((n) => {
    const p = document.querySelector(`[data-overlay="${n}"] [data-selection]`);
    if (!p) return null;
    const points = p.getAttribute("points")!.split(" ").map((q) => q.split(",").map(Number));
    const xs = points.map((q) => q[0]!);
    const ys = points.map((q) => q[1]!);
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] as [number, number, number, number];
  }, n);

/** 文書の版 revision を、ページ n に描き終えるまで待つ */
async function settled(page: Page, n: number | string, revision: number) {
  await page.waitForSelector(`main[data-revision="${revision}"]`, { timeout: 20_000 });
  await page.waitForSelector(`[data-page="${n}"][data-rendered-revision="${revision}"]`, { timeout: 20_000 });
}

const revision = (page: Page) => page.evaluate(() => Number(document.querySelector("main")!.getAttribute("data-revision")));

/** 文字列を1字ずつ打ち、ページ n に描き終えるまで待つ（1字ごとに文書の版が進む） */
async function type(page: Page, n: number | string, text: string) {
  const from = await revision(page);
  await page.keyboard.type(text);
  await settled(page, n, from + [...text].length);
}

/** 文書を変えるキーを1つ押し、ページ n に描き終えるまで待つ */
async function press(page: Page, n: number | string, key: string) {
  const from = await revision(page);
  await page.keyboard.press(key);
  await settled(page, n, from + 1);
}

/** ページ n の画（canvas の全画素） */
const picture = (page: Page, n: number | string) => page.evaluate((n) => document.querySelector<HTMLCanvasElement>(`[data-page="${n}"] canvas`)!.toDataURL(), n);

/** ページ n の、PDF の座標の矩形の中の、暗い画素の数 */
const dark = (page: Page, n: number, x0: number, y0: number, x1: number, y1: number) =>
  page.evaluate(
    ([n, x0, y0, x1, y1]) => {
      const c = document.querySelector<HTMLCanvasElement>(`[data-page="${n}"] canvas`)!;
      const k = c.width / 300;
      const d = c.getContext("2d")!.getImageData(x0 * k, (200 - y1) * k, (x1 - x0) * k, (y1 - y0) * k).data;
      let count = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i]! < 100 && d[i + 1]! < 100 && d[i + 2]! < 100) count++;
      return count;
    },
    [n, x0, y0, x1, y1] as const,
  );

/** 「保存」を押して、ダウンロードされたバイト列を受け取る */
async function download(page: Page): Promise<{ name: string; data: Buffer }> {
  const [d] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "保存", exact: true }).click()]);
  return { name: d.suggestedFilename(), data: readFileSync(await d.path()) };
}

/** 保存されたPDFの、ページごとの行 */
async function linesOf(data: Uint8Array): Promise<string[][]> {
  const doc = PdfDocument.load(new Uint8Array(data));
  await loadPredefined(predefinedResources(doc));
  const editor = new DocumentEditor(doc);
  return Array.from({ length: editor.pageCount }, (_, i) => editor.page(i).lines.map(lineText));
}

/** 保存されたPDFの1ページ目の行と、ベースラインの高さ */
async function rowsOf(data: Uint8Array): Promise<[string, number][]> {
  const doc = PdfDocument.load(new Uint8Array(data));
  await loadPredefined(predefinedResources(doc));
  const page = new DocumentEditor(doc).page(0);
  return page.lines.map((l) => [lineText(l), Math.round(-l.baseline * 10) / 10]);
}

/** 選択の枠のすべて（行ごとに1つ。ページの枠の左上からの CSS px の、左・上・右・下） */
const selections = (page: Page, n: number | string) =>
  page.evaluate(
    (n) =>
      [...document.querySelectorAll(`[data-overlay="${n}"] [data-selection]`)].map((p) => {
        const points = p.getAttribute("points")!.split(" ").map((q) => q.split(",").map(Number));
        const xs = points.map((q) => q[0]!);
        const ys = points.map((q) => q[1]!);
        return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] as [number, number, number, number];
      }),
    n,
  );

/** キャレットのある段落の、ほかの行の枠の数 */
const outlined = (page: Page, n: number) => page.locator(`[data-overlay="${n}"] [data-paragraph-line]`).count();

// Courier 10pt（1字 6pt）で、幅 24 字（20〜164）に折り返した、右をそろえない段落。どの行も、次の行の最初の語は入らない
const RAGGED = ["aaaa bbbb cccc dddd eeee", "ffff gggg hhhh iiiiiii", "kkkk llll mmmm nnnn oo", "pppppp qqqq."];

/**
 * 1ページ（300×200pt）：RAGGED の段落（20, 170 から、行送り 12）と、離れた下に Helvetica 12pt の "Other text."（20, 60）。
 * clipped なら、段落の行を1行ずつ切り抜いて描く（字を別の行へ動かせない）。extra は、後ろに足す内容。top と count を
 * 渡すと、段落の初めの count 行だけを、高さ top から置く（"Other text." は置かない）
 */
function paragraphs(clipped = false, extra = "", top = 170, count = RAGGED.length, parent = true): Buffer {
  const rows = RAGGED.slice(0, count);
  const lines = clipped
    ? rows.map((l, i) => `q 10 ${top - 3 - 12 * i} 280 12 re W n BT /F2 10 Tf 20 ${top - 12 * i} Td (${l}) Tj ET Q`).join(" ")
    : `BT /F2 10 Tf 20 ${top} Td ${rows.map((l, i) => `${i ? "0 -12 Td " : ""}(${l}) Tj`).join(" ")} ET`;
  const other = top === 170 ? "BT /F1 12 Tf 20 60 Td (Other text.) Tj ET" : "";
  return makePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    // parent が false なら、ページに /Parent がない：ページ木の中の場所が分からないので、続きのページを足せない
    `<< /Type /Page ${parent ? "/Parent 2 0 R " : ""}/MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> >>`,
    { dict: "", stream: `${lines} ${other} ${extra}` },
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>",
  ]);
}

/** 段落の k 行目（0 から）の、i 字目の前を押す位置 */
const inRow = (page: Page, k: number, i: number) => at(page, 1, 20 + 6 * i, 173 - 12 * k);
/** キャレットが、段落の k 行目の、i 字目の前にあるか */
const caretInRow = async (page: Page, k: number, i: number, what: string) => {
  const c = await caret(page, 1);
  expect(!!c && near(c[0], (20 + 6 * i) * PX, 0.75) && near(c[1], (200 - (170 - 12 * k) - 8) * PX), `${what}: caret ${c}, expected row ${k}, character ${i}`).toBe(true);
};

const near = (a: number, b: number, tolerance = 1) => Math.abs(a - b) <= tolerance;
const notice = (page: Page) => page.getByRole("status");
const mod = process.platform === "darwin" ? "Meta" : "Control";

/**
 * 1ページ（300×200pt）：埋め込みの TrueType の部分集合（A〜H の 8 字。字ごとに比率の違う長方形）18pt の
 * "ABCDEFGH"（20, 100）。Z・é などはない
 */
function letters(): Buffer {
  const shapes: Record<string, [number, number][]> = { A: [[600, 700]], B: [[450, 700]], C: [[500, 520]], D: [[300, 700], [520, 400]], E: [[560, 300]], F: [[200, 720]], G: [[480, 600], [380, 200]], H: [[620, 690]] };
  const chars = Object.keys(shapes);
  const subset = trueTypeFont({
    glyphs: [empty, ...chars.map((ch) => simple(shapes[ch]!.map(([w, h], i) => square(10, i * 20, w, h))))],
    advances: [500, ...chars.map((ch) => shapes[ch]![0]![0] + 60)],
    cmap: [[3, 1, Object.fromEntries(chars.map((ch, i) => [ch.charCodeAt(0), i + 1]))]],
  });
  const latin1 = (b: Uint8Array) => String.fromCharCode(...b);
  return makePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    { dict: "", stream: "BT /F1 18 Tf 20 100 Td (ABCDEFGH) Tj ET" },
    `<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Test /FirstChar 65 /LastChar 72 /Widths [${chars.map((ch) => shapes[ch]![0]![0] + 60).join(" ")}] /Encoding /WinAnsiEncoding /FontDescriptor 6 0 R >>`,
    "<< /Type /FontDescriptor /FontName /ABCDEF+Test /Flags 32 /FontBBox [0 -200 700 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 7 0 R >>",
    { dict: "", stream: latin1(subset) },
  ]);
}

describe("editing text in place in a real browser", () => {
  it("puts the caret where a line is clicked, types into it, and shows exactly what it saves", async () => {
    const s = await openEditor({ init: NO_PICKER });
    const { page } = s;
    const original = await picture(page, 1);
    await page.mouse.click(...(await at(page, 1, 60, 154)));
    // キャレットは行の上端から下端まで（書体の高さ：ベースラインの上 0.8、下 0.2）の縦の線
    await page.keyboard.press("Home");
    let c = (await caret(page, 1))!;
    expect(near(c[0], 20 * PX, 0.75) && near(c[2], 20 * PX, 0.75), `caret at the start: ${c}`).toBe(true);
    expect(near(c[1], (200 - 150 - 0.8 * 14) * PX) && near(c[3], (200 - 150 + 0.2 * 14) * PX), `caret height: ${c}`).toBe(true);
    await page.keyboard.press("End");
    c = (await caret(page, 1))!;
    expect(near(c[0], (20 + widthOf("Hello World")) * PX), `caret at the end: ${c}`).toBe(true);
    // 押した位置にいちばん近い字の境目に立つ：x = 60pt は、"Hello " の後（54.9）と "W" の後（68.1）のうち前者に近い
    await page.mouse.click(...(await at(page, 1, 60, 124)));
    await page.mouse.click(...(await at(page, 1, 60, 154)));
    c = (await caret(page, 1))!;
    expect(near(c[0], (20 + widthOf("Hello ")) * PX), `caret where clicked: ${c}`).toBe(true);

    await page.keyboard.press("End");
    await type(page, 1, "!");
    c = (await caret(page, 1))!;
    expect(near(c[0], (20 + widthOf("Hello World!")) * PX), `caret after typing: ${c}`).toBe(true);
    const edited = await picture(page, 1);
    expect(edited).not.toBe(original);
    // 入れた字が、元の行の終わりの先に描かれている。ほかのページは描き直しても同じ画
    expect(await dark(page, 1, 20 + widthOf("Hello World"), 148, 20 + widthOf("Hello World!") + 1, 162)).toBeGreaterThan(5);
    await page.getByText("保存していない変更があります").waitFor();

    // 保存したファイルは、打ったとおりの文字を持ち、開き直すと画面と同じ画になる
    const saved = await download(page);
    expect(saved.name).toBe("sample.pdf");
    expect(await linesOf(saved.data)).toEqual([["Hello World!", "Second line", "ghost"], ["Turned"], ["日本"]]);
    // ダウンロードを頼んだだけでは、届いたか分からない：未保存の印は消さず、完了を確かめられないと知らせる
    await page.getByText("ダウンロードを要求しました").waitFor();
    expect(await page.getByText("保存していない変更があります").count()).toBe(1);
    const again = await openEditor({}, saved.data);
    expect(await picture(again.page, 1)).toBe(edited);
    expect(again.problems).toEqual([]);
    await again.context.close();

    // 取り消すと元の画に戻り、やり直すと編集後の画に戻る（道具のボタンでも、キーでも）
    await page.getByRole("button", { name: "元に戻す" }).click();
    await settled(page, 1, 2);
    expect(await picture(page, 1)).toBe(original);
    expect(await page.getByRole("button", { name: "元に戻す" }).isDisabled()).toBe(true);
    await press(page, 1, `${mod}+y`);
    expect(await picture(page, 1)).toBe(edited);
    await press(page, 1, `${mod}+z`);
    await press(page, 1, `${mod}+Shift+z`);
    expect(await picture(page, 1)).toBe(edited);
    // 続けて打った字は語ごとに、続けて消した字はまとめて、1回で取り消せる
    await type(page, 1, "oh you");
    await press(page, 1, `${mod}+z`);
    expect((await linesOf((await download(page)).data))[0]![0]).toBe("Hello World!oh ");
    await press(page, 1, `${mod}+z`);
    expect(await picture(page, 1)).toBe(edited);
    for (let i = 0; i < 3; i++) await press(page, 1, "Backspace");
    expect((await linesOf((await download(page)).data))[0]![0]).toBe("Hello Wor");
    await press(page, 1, `${mod}+z`);
    expect(await picture(page, 1)).toBe(edited);
    expect(s.problems).toEqual([]);
    await s.context.close();
  }, 90_000);

  it("selects by double click, shift+arrows and dragging, and replaces, deletes and retypes", async () => {
    const s = await openEditor({ init: NO_PICKER });
    const { page } = s;
    // ダブルクリック：語を選ぶ
    await page.mouse.dblclick(...(await at(page, 1, 20 + widthOf("Hello Wo"), 154)));
    let sel = (await selection(page, 1))!;
    expect(near(sel[0], (20 + widthOf("Hello ")) * PX) && near(sel[2], (20 + widthOf("Hello World")) * PX), `word selection: ${sel}`).toBe(true);
    expect(await caret(page, 1)).toBeNull();
    await type(page, 1, "There");
    // Shift+矢印で選んで消す
    for (let i = 0; i < 5; i++) await page.keyboard.press("Shift+ArrowLeft");
    sel = (await selection(page, 1))!;
    expect(near(sel[0], (20 + widthOf("Hello ")) * PX) && near(sel[2], (20 + widthOf("Hello There")) * PX), `shift selection: ${sel}`).toBe(true);
    await press(page, 1, "Backspace");
    await type(page, 1, "you");
    // 行の始まりで Delete、行の全体を選んで打ち直す
    await page.keyboard.press("Home");
    await press(page, 1, "Delete");
    await page.keyboard.press(`${mod}+a`);
    sel = (await selection(page, 1))!;
    expect(near(sel[0], 20 * PX) && near(sel[2], (20 + widthOf("ello you")) * PX), `line selection: ${sel}`).toBe(true);
    await type(page, 1, "Hi");
    let c = (await caret(page, 1))!;
    expect(near(c[0], (20 + widthOf("Hi")) * PX), `caret after retyping the line: ${c}`).toBe(true);

    // ドラッグ：2行目の全体を選んで消す。行はなくなるが、キャレットは残り、続けて打てる
    const [x0, y] = await at(page, 1, 18, 124);
    const [x1] = await at(page, 1, 20 + widthOf("Second line") + 6, 124);
    await page.mouse.move(x0, y);
    await page.mouse.down();
    await page.mouse.move((x0 + x1) / 2, y, { steps: 3 });
    await page.mouse.move(x1, y, { steps: 3 });
    await page.mouse.up();
    sel = (await selection(page, 1))!;
    expect(near(sel[0], 20 * PX) && near(sel[2], (20 + widthOf("Second line")) * PX), `drag selection: ${sel}`).toBe(true);
    await press(page, 1, "Delete");
    expect(await dark(page, 1, 15, 115, 150, 135)).toBe(0);
    c = (await caret(page, 1))!;
    expect(near(c[0], 20 * PX) && near(c[1], (200 - 120 - 0.8 * 14) * PX), `caret of the emptied line: ${c}`).toBe(true);
    // 最初の1字は「消したのを取り消して、行の全体を置き換える」ので、版が2つ進む
    const emptied = await revision(page);
    await page.keyboard.type("Why");
    await settled(page, 1, emptied + 4);
    c = (await caret(page, 1))!;
    expect(near(c[0], (20 + widthOf("Why")) * PX), `caret after typing into the emptied line: ${c}`).toBe(true);
    // ↑ で上の行へ：同じ横の位置にいちばん近い境目
    await page.keyboard.press("ArrowUp");
    c = (await caret(page, 1))!;
    expect(near(c[1], (200 - 150 - 0.8 * 14) * PX), `caret on the line above: ${c}`).toBe(true);

    expect((await linesOf((await download(page)).data))[0]).toEqual(["Hi", "Why", "ghost"]);
    expect(s.problems).toEqual([]);
    await s.context.close();
  }, 90_000);

  it("says why a character or a line cannot be edited, and changes nothing", async () => {
    const s = await openEditor({ init: NO_PICKER });
    const { page } = s;
    const original = await picture(page, 1);
    await page.mouse.click(...(await at(page, 1, 60, 154)));
    // Helvetica にない字
    await page.keyboard.insertText("あ");
    await notice(page).filter({ hasText: "「あ」の字形がないため、入力できません" }).waitFor();
    // 1字でも入れられなければ、全部を入れない
    await page.keyboard.insertText("aあb");
    await notice(page).filter({ hasText: "「あ」の字形がないため、入力できません" }).waitFor();
    // 改行と一緒でも同じ
    await page.keyboard.insertText("a\nあ");
    await notice(page).filter({ hasText: "「あ」の字形がないため、入力できません" }).waitFor();
    expect(await caret(page, 1)).not.toBeNull();
    // 見えない字の行
    await page.mouse.click(...(await at(page, 1, 30, 94)));
    await notice(page).filter({ hasText: "見えない文字" }).waitFor();
    expect(await caret(page, 1)).toBeNull();
    // 何もないところを押すと、選択をやめる
    await page.mouse.click(...(await at(page, 1, 60, 154)));
    expect(await caret(page, 1)).not.toBeNull();
    await page.mouse.click(...(await at(page, 1, 150, 60)));
    expect(await caret(page, 1)).toBeNull();
    expect(await revision(page)).toBe(0);
    expect(await picture(page, 1)).toBe(original);
    expect(await page.getByRole("button", { name: "元に戻す" }).isDisabled()).toBe(true);
    expect(s.problems).toEqual([]);
    await s.context.close();
  }, 90_000);

  it("tells, on opening, that the author forbids changes, and lets nothing be edited", async () => {
    // qpdf で変更を禁じて暗号化したもの（利用者パスワードは空。packages/core/test/fixtures/make.mjs）
    const data = readFileSync(new URL("../../../packages/core/test/fixtures/aes-256-no-modify.pdf", import.meta.url));
    const s = await openApp(app, { width: 900, height: 1000 });
    const { page } = s;
    await upload(page, "locked.pdf", data);
    await waitRendered(page, 1);
    await notice(page).filter({ hasText: "作成者が変更を禁止している" }).waitFor();
    const original = await picture(page, 1);
    // 字（72, 700 から 24pt の "Hello, encrypted world"）を押しても、キャレットは立たず、理由を知らせる
    const box = (await slot(page, 1).boundingBox())!;
    const point: [number, number] = [box.x + (90 / 612) * box.width, box.y + ((792 - 708) / 792) * box.height];
    await page.mouse.move(...point);
    await slot(page, 1).locator('[style*="cursor: not-allowed"]').waitFor();
    await page.mouse.click(...point);
    await notice(page).filter({ hasText: "作成者が変更を禁止している" }).waitFor();
    expect(await caret(page, 1)).toBeNull();
    await page.keyboard.insertText("x");
    expect(await revision(page)).toBe(0);
    expect(await picture(page, 1)).toBe(original);
    expect(s.problems).toEqual([]);
    await s.context.close();
  }, 90_000);

  it("takes a glyph the line's font lacks from the same typeface installed on the computer", async () => {
    // 文書の書体は部分集合（A・B）。パソコンには同じ版の全体（A・B・Ç）がある（Local Font Access の代わりに差し込む）
    const A = simple([square(10, 0, 600, 700)]);
    const B = simple([square(20, 0, 560, 700)]);
    const C = simple([square(40, -200, 560, 720)]);
    const subset = trueTypeFont({ revision: 0x00050000, glyphs: [empty, A, B], advances: [500, 667, 667], cmap: [[3, 1, { 65: 1, 66: 2 }]], post: [".notdef", "A", "B"] });
    const full = trueTypeFont({ revision: 0x00050000, glyphs: [empty, A, B, C], advances: [500, 667, 667, 611], cmap: [[3, 1, { 65: 1, 66: 2, 0xc7: 3 }]] });
    const latin1 = (b: Uint8Array) => String.fromCharCode(...b);
    const pdf = makePdf([
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
      { dict: "", stream: "BT /F1 24 Tf 20 100 Td (AB) Tj ET" },
      "<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Test /FirstChar 65 /LastChar 66 /Widths [667 667] /Encoding /WinAnsiEncoding /FontDescriptor 6 0 R >>",
      "<< /Type /FontDescriptor /FontName /ABCDEF+Test /Flags 32 /FontBBox [0 -200 700 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 7 0 R >>",
      { dict: "", stream: latin1(subset) },
    ]);
    const stub = (fonts: boolean) => `
      window.__asked = [];
      window.queryLocalFonts = async (options) => {
        window.__asked.push(options?.postscriptNames ?? null);
        const bytes = Uint8Array.from(atob(${JSON.stringify(Buffer.from(full).toString("base64"))}), (c) => c.charCodeAt(0));
        const all = ${fonts} ? [{ postscriptName: "Test", fullName: "Test", family: "Test", blob: async () => new Blob([bytes]) }] : [];
        return options?.postscriptNames ? all.filter((f) => options.postscriptNames.includes(f.postscriptName)) : all;
      };`;
    for (const fonts of [true, false]) {
      const s = await openApp(app, { width: 900, height: 1000, init: `${NO_PICKER}${stub(fonts)}` });
      const { page } = s;
      await upload(page, "fonts.pdf", pdf);
      await waitRendered(page, 1);
      await page.mouse.click(...(await at(page, 1, 30, 108)));
      await page.keyboard.press("End");
      if (fonts) {
        // 字形を足すことと書き換えで、文書の版は2つ進む（取り消しは1つの単位）
        await page.keyboard.type("Ç");
        await settled(page, 1, 2);
        expect(await page.evaluate(() => (window as unknown as { __asked: unknown[] }).__asked)).toEqual([["Test"]]);
        const saved = await download(page);
        expect(await linesOf(saved.data)).toEqual([["ABÇ"]]);
        // 続けて打てる（もう字形がある。探し直さない）。続けて打った字は1つの取り消しの単位で、字形を足したことごと戻る
        await type(page, 1, "Ç");
        expect(await linesOf((await download(page)).data)).toEqual([["ABÇÇ"]]);
        await page.getByRole("button", { name: "元に戻す" }).click();
        await page.waitForSelector('main[data-revision="4"]');
        expect(await linesOf((await download(page)).data)).toEqual([["AB"]]);
        expect(await page.getByRole("button", { name: "元に戻す" }).isDisabled()).toBe(true);
        expect(await page.evaluate(() => (window as unknown as { __asked: unknown[] }).__asked)).toHaveLength(1);
      } else {
        await page.keyboard.insertText("Ç");
        await notice(page).filter({ hasText: "「Ç」の字形がないため、入力できません" }).waitFor();
        expect(await revision(page)).toBe(0);
      }
      expect(s.problems).toEqual([]);
      await s.context.close();
    }
  }, 120_000);

  it("makes a character the typeface lacks from a similar bundled typeface, says so quietly once per document, and can be turned off", async () => {
    // 文書の書体は部分集合（letters()）で、Z がない。パソコンのフォントは探せない
    const pdf = letters();
    for (const similar of [true, false]) {
      const s = await openApp(app, { width: 900, height: 1000, init: `${NO_PICKER}${similar ? "" : 'localStorage.setItem("pdf-editor.similar", "off");'}` });
      const { page } = s;
      await upload(page, "similar.pdf", pdf);
      await waitRendered(page, 1);
      expect(await page.getByRole("checkbox", { name: "書体にない字を似た書体で補う" }).isChecked()).toBe(similar);
      await page.mouse.click(...(await at(page, 1, 30, 106)));
      await page.keyboard.press("End");
      await page.keyboard.insertText("Z");
      if (similar) {
        // 要る同梱の書体だけを読み（目録で絞った8つまでの土台：手本の英字・数字。Z も土台にある）、形を合わせて足し、
        // 小さく知らせる。知らせるのは文書ごとに初めの1回だけなので、切り替えの場所を添える
        await page.locator(".notice.info").filter({ hasText: "「Z」は、この書体に字形がないため、似た書体" }).waitFor();
        expect(await page.locator(".notice.info").textContent()).toContain("下の「書体にない字を似た書体で補う」で切り替えられます。");
        await settled(page, 1, 2);
        // 書体は、文書を持つ worker（edit/worker.ts）が読む：その worker の resource timing で数える
        const docWorker = page.workers().find((w) => /\/assets\/worker-[^/]*\.js$/.test(w.url()));
        const fonts = await docWorker!.evaluate(() =>
          performance
            .getEntriesByType("resource")
            .filter((e) => e.name.includes("/fonts/"))
            .map((e) => ({ name: e.name, size: (e as PerformanceResourceTiming).encodedBodySize })),
        );
        const files = fonts.filter((f) => f.name.endsWith(".ttf"));
        expect(files.length).toBeGreaterThan(0);
        expect(files.length).toBeLessThanOrEqual(8);
        expect(files.every((f) => f.name.endsWith("/base.ttf"))).toBe(true);
        // 書体を丸ごと読んでいた頃は 2.5〜6 MB
        expect(fonts.reduce((sum, f) => sum + f.size, 0)).toBeLessThan(800_000);
        expect(await linesOf((await download(page)).data)).toEqual([["ABCDEFGHZ"]]);
        // 土台にない字（é：U+00E9 は 128 字ごとの 1 番の部分）は、選んだ書体の、その部分だけを読む
        await page.keyboard.insertText("é");
        await settled(page, 1, 4);
        // 同じ文書で2度目に補った字は、知らせない（ユーザーの判断。docs/decisions.md 2026-12-15）
        expect(await notice(page).filter({ hasText: "似た書体" }).count()).toBe(0);
        const more = await docWorker!.evaluate(() => performance.getEntriesByType("resource").filter((e) => e.name.endsWith(".ttf")).map((e) => e.name));
        expect(more.filter((name) => !name.endsWith("/base.ttf")).map((name) => name.replace(/^.*\//, ""))).toEqual(["1.ttf"]);
        expect(more.length).toBe(files.length + 1);
        expect(await linesOf((await download(page)).data)).toEqual([["ABCDEFGHZé"]]);
      } else {
        await notice(page).filter({ hasText: "「Z」の字形がないため、入力できません" }).waitFor();
        expect(await revision(page)).toBe(0);
      }
      expect(s.problems).toEqual([]);
      await s.context.close();
    }
  }, 120_000);

  it("keeps every key typed while the typeface for a missing glyph is still loading, in the order typed", async () => {
    const s = await openApp(app, { width: 900, height: 1000, init: NO_PICKER });
    const { page } = s;
    // 似た書体が届くのを遅らせる：取り寄せている間に、後の字が届く（速く打つ人・遅い回線）
    await page.context().route("**/fonts/**/*.ttf", async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      await route.continue();
    });
    await upload(page, "similar.pdf", letters());
    await waitRendered(page, 1);
    await page.mouse.click(...(await at(page, 1, 30, 106)));
    await page.keyboard.press("End");
    // 書体にない字（Z は土台、é は 1 番の部分を読む）と、ある字を、間をあけずに打つ。前は、取り寄せている間に打った
    // 字が先に入って版が進み、取り寄せた後のやり直しが捨てられて、Z・é が黙って消えた（"ABCDEFGHAB"）
    await page.keyboard.type("ZAéB");
    // 書体を足すたびにも版が進む：Z（土台を足す・打つ）・A・é（部分を足す・打つ）・B
    await settled(page, 1, 6);
    expect(await linesOf((await download(page)).data)).toEqual([["ABCDEFGHZAéB"]]);
    expect(s.problems).toEqual([]);
    await s.context.close();
  }, 120_000);

  it("types spaces in a font that has no space glyph, one key at a time", async () => {
    // 字は A〜z だけ（幅 500）で、空白の字のない書体。語の間は位置で空けてある（TeX の組版など）
    const widths = Array(58).fill(500).join(" ");
    const data = makePdf([
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
      { dict: "", stream: "BT /F1 10 Tf 20 150 Td [(Some)-300(words)] TJ ET" },
      `<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman /FirstChar 65 /LastChar 122 /Widths [${widths}] >>`,
    ]);
    const s = await openEditor({ init: NO_PICKER }, data, 1);
    const { page } = s;
    const caretAt = (x: number) =>
      page.waitForFunction((x) => Math.abs(Number(document.querySelector('[data-overlay="1"] [data-caret]')?.getAttribute("x1")) - x) < 0.1, x * PX);
    await page.mouse.click(...(await at(page, 1, 60, 152)));
    await page.keyboard.press("End");
    // 行の終わり：20 + 20 + 3 + 25
    await caretAt(68);
    // 空白：文書は変わらない（あとに字がないので書けない）が、キャレットは語の間隔だけ先へ進む
    await page.keyboard.type(" ");
    await caretAt(71);
    expect(await revision(page)).toBe(0);
    expect(await page.getByText("保存していない変更があります").count()).toBe(0);
    // 続けて打った字は、空白の先に入る。語の途中の空白も、1字ずつ打てる
    await type(page, 1, "to");
    await page.keyboard.type(" ");
    await caretAt(84);
    await type(page, 1, "say");
    await caretAt(68 + 3 + 10 + 3 + 15);
    expect((await linesOf((await download(page)).data))[0]).toEqual(["Some words to say"]);
    // 空白を消す：行の終わりの空白は、消しても文書を変えない
    for (let i = 0; i < 3; i++) await press(page, 1, "Backspace");
    await caretAt(84);
    await page.keyboard.press("Backspace");
    await caretAt(81);
    expect(await revision(page)).toBe(8);
    expect((await linesOf((await download(page)).data))[0]).toEqual(["Some words to"]);
    expect(s.problems).toEqual([]);
    await s.context.close();
  }, 90_000);

  it("takes an IME composition as one edit when it is committed", async () => {
    const s = await openEditor({ init: NO_PICKER });
    const { page } = s;
    await page.mouse.click(...(await at(page, 3, 60, 50)));
    await page.keyboard.press("End");
    const c = (await caret(page, 3))!;
    expect(near(c[0], (20 + 48) * PX), `caret after the two characters: ${c}`).toBe(true);
    const client = await s.context.newCDPSession(page);
    await client.send("Input.imeSetComposition", { text: "ご", selectionStart: 1, selectionEnd: 1 });
    // 変換中：文字列は入力欄に見えていて、文書はまだ変わらない
    await page.waitForSelector(".edit-input.composing");
    expect(await page.locator(".edit-input").inputValue()).toBe("ご");
    expect(await revision(page)).toBe(0);
    await client.send("Input.insertText", { text: "語" });
    await settled(page, 3, 1);
    expect(await revision(page)).toBe(1);
    expect(await page.locator(".edit-input.composing").count()).toBe(0);
    expect(await page.locator(".edit-input").inputValue()).toBe("");
    expect(near((await caret(page, 3))![0], (20 + 72) * PX)).toBe(true);
    expect((await linesOf((await download(page)).data))[2]).toEqual(["日本語"]);
    // 日本語の字を読むための表（CMap・文字集合）は、配信元から読んでいる
    expect(s.problems).toEqual([]);
    await s.context.close();
  }, 90_000);

  it("follows the text on a rotated page", async () => {
    const s = await openEditor({ init: NO_PICKER });
    const { page } = s;
    // 時計回りに90度：PDF の (x, y) は、表示の左上から (y, x)。字は上から下へ進み、字の上は右
    await slot(page, 2).scrollIntoViewIfNeeded();
    const box = (await slot(page, 2).boundingBox())!;
    expect(near(box.width, 200 * PX) && near(box.height, 300 * PX)).toBe(true);
    await page.mouse.click(box.x + 154 * PX, box.y + 40 * PX);
    await page.keyboard.press("Home");
    let c = (await caret(page, 2))!;
    // キャレットは横の線：字の下（左）から上（右）へ
    expect(near(c[1], 20 * PX, 0.75) && near(c[3], 20 * PX, 0.75), `caret across the rotated line: ${c}`).toBe(true);
    expect(near(Math.min(c[0], c[2]), (150 - 0.2 * 14) * PX) && near(Math.max(c[0], c[2]), (150 + 0.8 * 14) * PX), `caret extent: ${c}`).toBe(true);
    // 字の進む向き（下）の矢印で進む
    await page.keyboard.press("ArrowDown");
    c = (await caret(page, 2))!;
    expect(near(c[1], (20 + widthOf("T")) * PX), `caret after one character: ${c}`).toBe(true);
    await page.keyboard.press("ArrowUp");
    expect(near((await caret(page, 2))![1], 20 * PX, 0.75)).toBe(true);
    await page.keyboard.press("End");
    await type(page, 2, "!");
    expect(near((await caret(page, 2))![1], (20 + widthOf("Turned!")) * PX)).toBe(true);
    expect((await linesOf((await download(page)).data))[1]).toEqual(["Turned!"]);
    expect(s.problems).toEqual([]);
    await s.context.close();
  }, 90_000);

  it("copies, cuts and pastes through the clipboard", async () => {
    const s = await openEditor({ init: NO_PICKER, permissions: ["clipboard-read", "clipboard-write"] });
    const { page } = s;
    await page.mouse.dblclick(...(await at(page, 1, 20 + widthOf("Hello Wo"), 154)));
    await page.keyboard.press(`${mod}+c`);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("World");
    await page.mouse.click(...(await at(page, 1, 60, 124)));
    await page.keyboard.press("End");
    await press(page, 1, `${mod}+v`);
    // 切り取り：選んだ語が消えて、クリップボードに入る
    await page.mouse.dblclick(...(await at(page, 1, 30, 154)));
    await press(page, 1, `${mod}+x`);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("Hello");
    // タブは空白にして入れる（改行は段落の切れ目：下の段落の検査）
    await page.evaluate(() => navigator.clipboard.writeText("o\tH"));
    await press(page, 1, `${mod}+v`);
    expect((await linesOf((await download(page)).data))[0]).toEqual(["o H World", "Second lineWorld", "ghost"]);
    expect(s.problems).toEqual([]);
    await s.context.close();
  }, 90_000);

  it("saves to a file the user chooses, overwrites it afterwards, and warns before unsaved changes are lost", async () => {
    const s = await openEditor({ init: FAKE_PICKER });
    const { page } = s;
    const leaving = () => page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
    const saves = () => page.evaluate(() => (window as unknown as { __saves: number[][] }).__saves);
    const pickers = () => page.evaluate(() => (window as unknown as { __pickers: { suggestedName: string }[] }).__pickers);
    expect(await leaving()).toBe(false);
    await page.mouse.click(...(await at(page, 1, 60, 154)));
    await page.keyboard.press("End");
    await type(page, 1, "!");
    await page.getByText("保存していない変更があります").waitFor();
    expect(await leaving()).toBe(true);
    // 保存先を選ぶのをやめた：何も書かず、変更は保存されていないまま
    await page.evaluate(() => void ((window as unknown as { __cancel: boolean }).__cancel = true));
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await page.waitForFunction(() => (window as unknown as { __pickers: unknown[] }).__pickers.length === 1);
    expect(await saves()).toEqual([]);
    expect(await leaving()).toBe(true);
    // 保存先を選んだ：元のファイル名を勧め、そこに書く
    await page.evaluate(() => void ((window as unknown as { __cancel: boolean }).__cancel = false));
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await notice(page).filter({ hasText: "「chosen.pdf」に保存しました" }).waitFor();
    expect((await pickers()).map((p) => p.suggestedName)).toEqual(["sample.pdf", "sample.pdf"]);
    expect((await linesOf(Uint8Array.from((await saves())[0]!)))[0]).toEqual(["Hello World!", "Second line", "ghost"]);
    expect(await leaving()).toBe(false);
    // 次からは、聞かずに同じファイルへ（Ctrl+S でも）
    await type(page, 1, "!");
    expect(await leaving()).toBe(true);
    await page.keyboard.press(`${mod}+s`);
    await page.waitForFunction(() => (window as unknown as { __saves: unknown[] }).__saves.length === 2);
    expect((await pickers()).length).toBe(2);
    expect((await linesOf(Uint8Array.from((await saves())[1]!)))[0]).toEqual(["Hello World!!", "Second line", "ghost"]);
    await page.getByText("保存していない変更があります").waitFor({ state: "detached" });
    expect(await leaving()).toBe(false);
    expect(s.problems).toEqual([]);
    await s.context.close();
  }, 90_000);

  it("rewraps a paragraph as text is typed, and moves the caret with the words", async () => {
    const s = await openEditor({ init: NO_PICKER }, paragraphs(), 1);
    const { page } = s;
    const original = await picture(page, 1);
    await page.mouse.click(...(await inRow(page, 1, 5)));
    await caretInRow(page, 1, 5, "clicked before gggg");
    // 段落のほかの行（打つと一緒に組み直される範囲）に、枠が付く
    expect(await outlined(page, 1)).toBe(3);
    // 入らなくなった語は、次の行の頭へ送られる。キャレットは、入れた字の後ろ。行の幅の限りは、元の行の切れ目と
    // 食い違わない、いちばん広い幅（2行目の後ろに次の語「kkkk」が入らない 27 字の手前：pdf-editor#15）
    await type(page, 1, "XXXXXXXX ");
    await caretInRow(page, 1, 14, "after typing");
    expect((await linesOf((await download(page)).data))[0]).toEqual(["aaaa bbbb cccc dddd eeee", "ffff XXXXXXXX gggg hhhh ", "iiiiiii kkkk llll mmmm ", "nnnn oo pppppp qqqq.", "Other text."]);
    // 打っている語が行に入らなくなると、語ごと次の行へ移り、キャレットもついていく（9 字目で 27 字になる）
    await type(page, 1, "WWWWWWWW");
    await caretInRow(page, 1, 22, "the word still fits");
    await type(page, 1, "W");
    await caretInRow(page, 2, 9, "the word went to the next line");
    // 行が1つ増えた（下には何もないので、重ならない）。画面は、保存されるバイト列と同じ画
    const saved = (await download(page)).data;
    expect((await linesOf(saved))[0]).toEqual(["aaaa bbbb cccc dddd eeee", "ffff XXXXXXXX ", "WWWWWWWWWgggg hhhh iiiiiii ", "kkkk llll mmmm nnnn oo ", "pppppp qqqq.", "Other text."]);
    expect(await notice(page).filter({ hasText: "重なりました" }).count()).toBe(0);
    const edited = await picture(page, 1);
    const again = await openEditor({}, saved, 1);
    expect(await picture(again.page, 1)).toBe(edited);
    await again.context.close();
    // 取り消し：語ごと。2回で、元の画に戻る
    await press(page, 1, `${mod}+z`);
    await caretInRow(page, 1, 14, "after undoing the word");
    await press(page, 1, `${mod}+z`);
    expect(await picture(page, 1)).toBe(original);
    await caretInRow(page, 1, 5, "after undoing everything");
    expect(s.problems).toEqual([]);
    await s.context.close();
  }, 90_000);

  it("selects across lines, copies the sentence as it reads, and replaces it", async () => {
    const s = await openEditor({ init: NO_PICKER, permissions: ["clipboard-read", "clipboard-write"] }, paragraphs(), 1);
    const { page } = s;
    // 1行目の dddd の前から、2行目の gggg の前まで、押したまま動かす
    const [x0, y0] = await inRow(page, 0, 15);
    const [x1, y1] = await inRow(page, 1, 5);
    await page.mouse.move(x0, y0);
    await page.mouse.down();
    await page.mouse.move((x0 + x1) / 2, (y0 + y1) / 2, { steps: 3 });
    await page.mouse.move(x1, y1, { steps: 3 });
    await page.mouse.up();
    // 選択は行ごとの枠：1行目は行の終わりの少し先まで（行の切れ目も選んでいる）、2行目は行の始まりから
    let sel = await selections(page, 1);
    expect(sel.length).toBe(2);
    expect(near(sel[0]![0], 110 * PX) && sel[0]![2] > 164 * PX && sel[0]![2] < 170 * PX && near(sel[0]![1], (200 - 170 - 8) * PX), `first row: ${sel[0]}`).toBe(true);
    expect(near(sel[1]![0], 20 * PX) && near(sel[1]![2], 50 * PX) && near(sel[1]![1], (200 - 158 - 8) * PX), `second row: ${sel[1]}`).toBe(true);
    expect(await caret(page, 1)).toBeNull();
    // 写した文字列では、行の切れ目は語の間の空白
    await page.keyboard.press(`${mod}+c`);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("dddd eeee ffff ");
    // 置き換えると、段落の全体が組み直される
    await type(page, 1, "Z");
    await caretInRow(page, 0, 16, "after replacing");
    expect((await linesOf((await download(page)).data))[0]).toEqual(["aaaa bbbb cccc Zgggg ", "hhhh iiiiiii kkkk llll ", "mmmm nnnn oo pppppp ", "qqqq.", "Other text."]);
    // 行の終わりから → で次の行の始まりへ、← で戻る（行の切れ目も、境目の1つ）
    await page.keyboard.press("End");
    await caretInRow(page, 0, 21, "end of the row");
    await page.keyboard.press("ArrowRight");
    await caretInRow(page, 1, 0, "start of the next row");
    await page.keyboard.press("ArrowLeft");
    await caretInRow(page, 0, 21, "back at the end of the row");
    // Shift+↓：下の行の、同じ横の位置まで選ぶ。行の始まりからなら、上の行の全体と、行の切れ目
    await page.keyboard.press("Home");
    await page.keyboard.press("Shift+ArrowDown");
    sel = await selections(page, 1);
    expect(sel.length).toBe(1);
    expect(near(sel[0]![0], 20 * PX) && sel[0]![2] > 146 * PX && near(sel[0]![1], (200 - 170 - 8) * PX), `row: ${sel[0]}`).toBe(true);
    await page.keyboard.press(`${mod}+c`);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("aaaa bbbb cccc Zgggg ");
    // さらに Shift+→ で、次の行の中へ
    for (let i = 0; i < 4; i++) await page.keyboard.press("Shift+ArrowRight");
    sel = await selections(page, 1);
    expect(sel.length).toBe(2);
    expect(near(sel[1]![0], 20 * PX) && near(sel[1]![2], 44 * PX) && near(sel[1]![1], (200 - 158 - 8) * PX), `second row: ${sel[1]}`).toBe(true);
    await page.keyboard.press(`${mod}+c`);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("aaaa bbbb cccc Zgggg hhhh");
    // 3回押すと段落の全体。切り取ると段落はなくなり、貼ると戻る（改行は、段落の切れ目として入る）
    await page.mouse.click(...(await inRow(page, 2, 3)), { clickCount: 3 });
    expect((await selections(page, 1)).length).toBe(4);
    await press(page, 1, `${mod}+x`);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("aaaa bbbb cccc Zgggg hhhh iiiiiii kkkk llll mmmm nnnn oo pppppp qqqq.");
    expect((await linesOf((await download(page)).data))[0]).toEqual(["Other text."]);
    await page.evaluate(() => navigator.clipboard.writeText("One two.\nThree."));
    // 字のなくなった段落に入れる：消したのを取り消して、段落の全体を置き換える（版が2つ進む）
    const emptied = await revision(page);
    await page.keyboard.press(`${mod}+v`);
    await settled(page, 1, emptied + 2);
    expect((await linesOf((await download(page)).data))[0]).toEqual(["One two.", "Three.", "Other text."]);
    await caretInRow(page, 1, 6, "after pasting two paragraphs");
    expect(s.problems).toEqual([]);
    await s.context.close();
  }, 90_000);

  it("breaks a paragraph at Enter, joins it with Backspace, and holds a new paragraph until text is typed", async () => {
    const s = await openEditor({ init: NO_PICKER }, paragraphs(), 1);
    const { page } = s;
    const original = await picture(page, 1);
    // 2行目の gggg の前で改行：そこから後ろが、次の行から始まる新しい段落になる（3行。行の幅の限りは 27 字の手前）
    await page.mouse.click(...(await inRow(page, 1, 5)));
    await press(page, 1, "Enter");
    await caretInRow(page, 2, 0, "after Enter");
    expect(await outlined(page, 1)).toBe(2);
    expect((await linesOf((await download(page)).data))[0]).toEqual(["aaaa bbbb cccc dddd eeee", "ffff ", "gggg hhhh iiiiiii kkkk ", "llll mmmm nnnn oo pppppp ", "qqqq.", "Other text."]);
    // 段落の頭で Backspace：前の段落とつながる。文が改行の前と同じに戻ったので、改行の前の文書そのものに戻る
    // （core の DocumentEditor.settle）
    await press(page, 1, "Backspace");
    await caretInRow(page, 1, 5, "after joining");
    expect(await outlined(page, 1)).toBe(3);
    expect((await linesOf((await download(page)).data))[0]).toEqual([...RAGGED, "Other text."]);
    expect(await picture(page, 1)).toBe(original);
    // 段落の終わりで改行：字のない行は文書に書けないので、文書は変わらない。キャレットは次の行の始まりに立つ
    await page.mouse.click(...(await inRow(page, 3, 3)));
    await page.keyboard.press("End");
    await caretInRow(page, 3, 12, "end of the paragraph");
    const before = await revision(page);
    await page.keyboard.press("Enter");
    await page.waitForFunction((y) => Math.abs(Number(document.querySelector('[data-overlay="1"] [data-caret]')?.getAttribute("y1")) - y) < 1, (200 - 122 - 8) * PX);
    await caretInRow(page, 4, 0, "on the empty paragraph");
    // もう一度で、空の行をはさむ。Backspace で1つ戻る
    await page.keyboard.press("Enter");
    await page.waitForFunction((y) => Math.abs(Number(document.querySelector('[data-overlay="1"] [data-caret]')?.getAttribute("y1")) - y) < 1, (200 - 110 - 8) * PX);
    await page.keyboard.press("Backspace");
    await page.waitForFunction((y) => Math.abs(Number(document.querySelector('[data-overlay="1"] [data-caret]')?.getAttribute("y1")) - y) < 1, (200 - 122 - 8) * PX);
    expect(await revision(page)).toBe(before);
    expect(await picture(page, 1)).toBe(original);
    // 打った字は、新しい段落として、その行に入る
    await type(page, 1, "New");
    await caretInRow(page, 4, 3, "after typing into the new paragraph");
    expect((await linesOf((await download(page)).data))[0]).toEqual([...RAGGED, "New", "Other text."]);
    // 取り消すと、キャレットは段落の終わりに戻る
    await press(page, 1, `${mod}+z`);
    expect(await picture(page, 1)).toBe(original);
    await caretInRow(page, 3, 12, "after undoing the new paragraph");
    // 空の段落から Backspace で、段落の終わりへ戻る（文書は変わらない）
    await page.keyboard.press("Enter");
    await page.waitForFunction((y) => Math.abs(Number(document.querySelector('[data-overlay="1"] [data-caret]')?.getAttribute("y1")) - y) < 1, (200 - 122 - 8) * PX);
    await page.keyboard.press("Backspace");
    await page.waitForFunction((y) => Math.abs(Number(document.querySelector('[data-overlay="1"] [data-caret]')?.getAttribute("y1")) - y) < 1, (200 - 134 - 8) * PX);
    await caretInRow(page, 3, 12, "back at the end of the paragraph");
    expect(s.problems).toEqual([]);
    await s.context.close();
  }, 90_000);

  it("sends on what follows added lines, tells when it cannot and why, and why a paragraph cannot be rewrapped", async () => {
    // 行のすぐ下に、別の行がある：改行で足した行の分だけ、下の行を送る（重ならない）。つなぎ直すと、元の画に戻る
    const s = await openEditor({ init: NO_PICKER });
    const untouched = await picture(s.page, 1);
    await s.page.mouse.click(...(await at(s.page, 1, 60, 154)));
    await press(s.page, 1, "Enter");
    // （"World" が、元の次の行の高さに入る。次の行と、その段落に続く見えない字の行は、1行ぶん下へ）
    expect(await rowsOf((await download(s.page)).data)).toEqual([["Hello ", 150], ["World", 120], ["Second line", 90], ["ghost", 60]]);
    expect(await notice(s.page).filter({ hasText: "行が増えて" }).count()).toBe(0);
    await press(s.page, 1, "Backspace");
    expect(await picture(s.page, 1)).toBe(untouched);
    expect(s.problems).toEqual([]);
    await s.context.close();

    // 段落のすぐ下に罫線：罫線も、下の行と一緒に送る（足した行は重ならない。知らせない）。描き直しが届く前の映しも、
    // 罫線の所は描き直しと同じ画（罫線の画素を取りこぼさずに移す。太さのない線も）。つなぎ直すと、元の画に戻る。
    // 映しは、字形の分かる書体で出る：埋め込んだ書体（A・B と空白）の段落（170・158・146）、罫線（140）、下の行（110）
    const A = simple([square(10, 0, 600, 700)]);
    const B = simple([square(20, 0, 560, 700)]);
    const squares = trueTypeFont({ revision: 0x00050000, glyphs: [empty, empty, A, B], advances: [500, 300, 667, 667], cmap: [[3, 1, { 32: 1, 65: 2, 66: 3 }]], post: [".notdef", "space", "A", "B"] });
    const ruled = (rule: string) =>
      makePdf([
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
        { dict: "", stream: `BT /F1 10 Tf 20 170 Td (AB BA AB BA AB BA) Tj 0 -12 Td (BA AB BA AB BA) Tj 0 -12 Td (AB BA AB) Tj ET BT /F1 10 Tf 20 110 Td (BA AB) Tj ET ${rule}` },
        `<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Squares /FirstChar 32 /LastChar 66 /Widths [300 ${"0 ".repeat(32)}667 667] /Encoding /WinAnsiEncoding /FontDescriptor 6 0 R >>`,
        "<< /Type /FontDescriptor /FontName /ABCDEF+Squares /Flags 32 /FontBBox [0 -200 700 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 7 0 R >>",
        { dict: "", stream: String.fromCharCode(...squares) },
      ]);
    for (const rule of ["20 140 m 164 140 l S", "0 w 20 140 m 164 140 l S"]) {
      const r = await openEditor({ init: NO_PICKER }, ruled(rule), 1);
      const original = await picture(r.page, 1);
      // 最後の行の "AB BA" の後ろ
      await r.page.mouse.click(...(await at(r.page, 1, 49, 149)));
      // 罫線の右の部分（足した行の字の右）：元の高さ（140）と、送った先（128）を含む。下の行（上の端 118）は含まない
      const box = (await slot(r.page, 1).boundingBox())!;
      const clip = { x: box.x + 100 * PX, y: box.y + (200 - 144) * PX, width: 70 * PX, height: 24 * PX };
      const from = await revision(r.page);
      await r.page.keyboard.press("Enter");
      await r.page.waitForSelector(`[data-overlay="1"] [data-echo="${from + 1}"], [data-page="1"][data-rendered-revision="${from + 1}"]`, { state: "attached", timeout: 20_000 });
      const echo = await r.page.screenshot({ clip });
      const echoed = (await r.page.locator(`[data-overlay="1"] [data-echo="${from + 1}"]`).count()) > 0;
      await settled(r.page, 1, from + 1);
      await r.page.waitForSelector(`[data-overlay="1"] [data-echo]`, { state: "detached", timeout: 10_000 });
      expect(echoed, `the rule ${rule}: the line break is shown before the page is drawn again`).toBe(true);
      expect(echo.equals(await r.page.screenshot({ clip })), `the rule ${rule}: the echo shows the rule where the page drawn again has it`).toBe(true);
      expect(await notice(r.page).filter({ hasText: "行が増えて" }).count()).toBe(0);
      const saved = (await download(r.page)).data;
      expect(new DocumentEditor(PdfDocument.load(new Uint8Array(saved))).page(0).text.shapes.map((x) => x.box.map((v) => Math.round(v * 10) / 10))).toEqual([[20, 128, 164, 128]]);
      expect((await rowsOf(saved)).slice(-2)).toEqual([[" AB", 134], ["BA AB", 98]]);
      await press(r.page, 1, "Backspace");
      expect(await picture(r.page, 1)).toBe(original);
      expect(r.problems).toEqual([]);
      await r.context.close();
    }

    // 段落を囲む枠と、その中の罫線（1つの経路。枠 14〜170 × 104〜184、罫線 138）：枠が伸びる。下の罫線・下の辺・
    // 表の下の行は、足した行の分だけ下がり、縦の辺は長くなる。描き直しが届く前の映しも、描き直しと同じ画
    // （動いた跡に、縦の辺が続く）。つなぎ直すと、元の画に戻る
    {
      const f = await openEditor({ init: NO_PICKER }, ruled("0.5 w 14 104 156 80 re 14 138 m 170 138 l S"), 1);
      const original = await picture(f.page, 1);
      await f.page.mouse.click(...(await at(f.page, 1, 49, 149)));
      // 枠の右の部分（足した行の字の右）：中の罫線（138 → 126）・右の辺・下の辺（104 → 92）を含む
      const box = (await slot(f.page, 1).boundingBox())!;
      const clip = { x: box.x + 100 * PX, y: box.y + (200 - 144) * PX, width: 76 * PX, height: 58 * PX };
      const from = await revision(f.page);
      await f.page.keyboard.press("Enter");
      await f.page.waitForSelector(`[data-overlay="1"] [data-echo="${from + 1}"], [data-page="1"][data-rendered-revision="${from + 1}"]`, { state: "attached", timeout: 20_000 });
      const echo = await f.page.screenshot({ clip });
      const echoed = (await f.page.locator(`[data-overlay="1"] [data-echo="${from + 1}"]`).count()) > 0;
      await settled(f.page, 1, from + 1);
      await f.page.waitForSelector(`[data-overlay="1"] [data-echo]`, { state: "detached", timeout: 10_000 });
      expect(echoed, "the stretched frame: the line break is shown before the page is drawn again").toBe(true);
      expect(echo.equals(await f.page.screenshot({ clip })), "the echo shows the stretched frame as the page drawn again has it").toBe(true);
      expect(await notice(f.page).filter({ hasText: "行が増えて" }).count()).toBe(0);
      const saved = (await download(f.page)).data;
      expect(new DocumentEditor(PdfDocument.load(new Uint8Array(saved))).page(0).text.shapes.map((x) => x.box.map((v) => Math.round(v * 10) / 10))).toEqual([[14, 92, 170, 184]]);
      expect((await rowsOf(saved)).slice(-2)).toEqual([[" AB", 134], ["BA AB", 98]]);
      // 縮めるときの映しも、描き直しと同じ画（動いた跡から、縦の辺が消える）
      const back = await revision(f.page);
      await f.page.keyboard.press("Backspace");
      await f.page.waitForSelector(`[data-overlay="1"] [data-echo="${back + 1}"], [data-page="1"][data-rendered-revision="${back + 1}"]`, { state: "attached", timeout: 20_000 });
      const shrunk = await f.page.screenshot({ clip });
      await settled(f.page, 1, back + 1);
      await f.page.waitForSelector(`[data-overlay="1"] [data-echo]`, { state: "detached", timeout: 10_000 });
      expect(shrunk.equals(await f.page.screenshot({ clip })), "the echo shows the frame shrunk back as the page drawn again has it").toBe(true);
      expect(await picture(f.page, 1)).toBe(original);
      expect(f.problems).toEqual([]);
      await f.context.close();
    }

    // 詰まった表（枠 14〜290 × 104〜184、中の罫線 144.5、欄の境の縦の罫線 170。1つの経路）：段落の最後の行のインク
    // （146 から上）のすぐ下に罫線（縁は 144.75：間は画素1つ半）、隣の欄の字（150 から上）は、段落の行と互い違い。
    // 罫線のすぐ上を横切る画素の1行には、どこかで字が掛かる。映しは、幅ごとに、字のインクのない所（段落の行の幅では
    // 行と行の間、隣の欄の字の幅ではその下）の1行を、動いた跡に続ける：描き直しと同じ画
    {
      const f = await openEditor({ init: NO_PICKER }, ruled("0.5 w 14 104 276 80 re 14 144.5 m 290 144.5 l 170 104 m 170 184 l S BT /F1 10 Tf 180 150 Td (BA) Tj ET"), 1);
      const original = await picture(f.page, 1);
      await f.page.mouse.click(...(await at(f.page, 1, 49, 149)));
      // 形の変わった行の字（20〜50）の右：消した字（52〜66）の所・中の罫線（144.5 → 132.5）・縦の罫線・隣の欄の字・
      // 右の辺・下の辺（104 → 92）を含む
      const box = (await slot(f.page, 1).boundingBox())!;
      const clip = { x: box.x + 52 * PX, y: box.y + (200 - 162) * PX, width: 242 * PX, height: 76 * PX };
      const from = await revision(f.page);
      await f.page.keyboard.press("Enter");
      await f.page.waitForSelector(`[data-overlay="1"] [data-echo="${from + 1}"], [data-page="1"][data-rendered-revision="${from + 1}"]`, { state: "attached", timeout: 20_000 });
      const echo = await f.page.screenshot({ clip });
      const echoed = (await f.page.locator(`[data-overlay="1"] [data-echo="${from + 1}"]`).count()) > 0;
      await settled(f.page, 1, from + 1);
      await f.page.waitForSelector(`[data-overlay="1"] [data-echo]`, { state: "detached", timeout: 10_000 });
      expect(echoed, "the tight table: the line break is shown before the page is drawn again").toBe(true);
      expect(echo.equals(await f.page.screenshot({ clip })), "the echo shows the stretched cells of the tight table as the page drawn again has them").toBe(true);
      expect(await notice(f.page).filter({ hasText: "行が増えて" }).count()).toBe(0);
      const saved = (await download(f.page)).data;
      expect(new DocumentEditor(PdfDocument.load(new Uint8Array(saved))).page(0).text.shapes.map((x) => x.box.map((v) => Math.round(v * 10) / 10))).toEqual([[14, 92, 290, 184]]);
      // 隣の欄の字（150）は、動かない
      expect((await rowsOf(saved)).slice(-3)).toEqual([[" AB", 134], ["BA AB", 98], ["BA", 150]]);
      await press(f.page, 1, "Backspace");
      expect(await picture(f.page, 1)).toBe(original);
      expect(f.problems).toEqual([]);
      await f.context.close();
    }

    // 段落を囲む表の欄（罫線は、塗った細い矩形。脇の縦の罫線が、段落から下へ続く）：欄が伸びる。下の罫線と、表の下の
    // 行は下がり、縦の罫線は長くなる（知らせない）。つなぎ直すと、元の画に戻る
    const cell = "16 176 152 0.5 re f 16 126 152 0.5 re f 16 100 152 0.5 re f 16 100 0.5 76.5 re f 167.5 100 0.5 76.5 re f";
    const t = await openEditor({ init: NO_PICKER }, paragraphs(false, cell), 1);
    const table = await picture(t.page, 1);
    await t.page.mouse.click(...(await inRow(t.page, 3, 6)));
    await press(t.page, 1, "Enter");
    expect(await notice(t.page).filter({ hasText: "行が増えて" }).count()).toBe(0);
    const stretched = (await download(t.page)).data;
    expect(new DocumentEditor(PdfDocument.load(new Uint8Array(stretched))).page(0).text.shapes.map((x) => x.box.map((v) => Math.round(v * 10) / 10))).toEqual([
      [16, 176, 168, 176.5],
      [16, 114, 168, 114.5],
      [16, 88, 168, 88.5],
      [16, 88, 16.5, 176.5],
      [167.5, 88, 168, 176.5],
    ]);
    expect((await rowsOf(stretched)).slice(-2)).toEqual([[" qqqq.", 122], ["Other text.", 48]]);
    await press(t.page, 1, "Backspace");
    expect(await picture(t.page, 1)).toBe(table);
    expect(t.problems).toEqual([]);
    await t.context.close();

    // 段落の下の罫線（126）から、段落の脇を斜めに上がる線：斜めの線は伸ばせず、罫線だけを送ると、図がちぎれる。
    // 送らない。足す行は罫線に重なる：編集を断り、送れない理由と一緒に知らせる（文書も画も変えない。
    // docs/decisions.md の「収まらない編集は断る」）
    const slant = "0.5 w 16 126 m 168 126 l S 168 126 m 200 180 l S";
    const r = await openEditor({ init: NO_PICKER }, paragraphs(false, slant), 1);
    const slanted = await picture(r.page, 1);
    await r.page.mouse.click(...(await inRow(r.page, 3, 6)));
    await r.page.keyboard.press("Enter");
    const overlapping = notice(r.page).filter({ hasText: "行が増えると、下にある文字や図に重なるため、編集しませんでした（段落の脇から下へ続く、伸ばせない図（斜めの線・曲線）や、位置を変えられない図があるため、送れません）。" });
    await overlapping.waitFor();
    expect(await picture(r.page, 1)).toBe(slanted);
    expect((await linesOf((await download(r.page)).data))[0]).toEqual([...RAGGED, "Other text."]);
    // 行が増えない字は、同じ所に打てる（知らせは消える）。消せば、元の画
    await type(r.page, 1, "x");
    expect(await overlapping.count()).toBe(0);
    expect((await linesOf((await download(r.page)).data))[0]![3]).toBe("ppppppx qqqq.");
    await press(r.page, 1, "Backspace");
    expect(await picture(r.page, 1)).toBe(slanted);
    expect(r.problems).toEqual([]);
    await r.context.close();

    // 続きのページを足せないページ（/Parent がない）の、下の端の近くの段落（30・18）：足した行（6）がページに収まる
    // 間は、何も知らせない。次の行（-6）はページの外：編集を断って、知らせる。行が増えない字は、打てる
    // （続きのページを足せるページでは、本文の下の端を越えた行は、足したページへ行く：下の「carries what no longer fits…」の場面）
    const low = await openEditor({ init: NO_PICKER }, paragraphs(false, "", 30, 2, false), 1);
    await low.page.mouse.click(...(await at(low.page, 1, 20 + 6 * 5, 21)));
    await press(low.page, 1, "Enter");
    expect(await notice(low.page).filter({ hasText: "行が増えると" }).count()).toBe(0);
    for (let i = 0; i < 4; i++) await low.page.keyboard.press("ArrowRight");
    const grown = await picture(low.page, 1);
    await low.page.keyboard.press("Enter");
    const beyond = notice(low.page).filter({ hasText: "行が増えると、ページの外にはみ出すため、編集しませんでした。" });
    await beyond.waitFor();
    expect(await picture(low.page, 1)).toBe(grown);
    expect(await rowsOf((await download(low.page)).data)).toEqual([[RAGGED[0], 30], ["ffff ", 18], ["gggg hhhh iiiiiii", 6]]);
    await type(low.page, 1, "x");
    expect(await beyond.count()).toBe(0);
    expect(await rowsOf((await download(low.page)).data)).toEqual([[RAGGED[0], 30], ["ffff ", 18], ["ggggx hhhh iiiiiii", 6]]);
    expect(low.problems).toEqual([]);
    await low.context.close();

    // 行ごとに切り抜いて描いた段落：字を別の行へ動かせない。改行・行をまたぐ編集は、理由を伝えて、何も変えない
    const c = await openEditor({ init: NO_PICKER }, paragraphs(true), 1);
    const { page } = c;
    const original = await picture(page, 1);
    await page.mouse.click(...(await inRow(page, 1, 5)));
    await page.keyboard.press("Enter");
    await notice(page).filter({ hasText: "行ごとに切り抜いて描かれているため、改行や行をまたぐ編集はできません" }).waitFor();
    await page.keyboard.press("Shift+ArrowUp");
    expect((await selections(page, 1)).length).toBe(2);
    await page.keyboard.press("Delete");
    await notice(page).filter({ hasText: "行ごとに切り抜いて描かれているため、改行や行をまたぐ編集はできません" }).waitFor();
    expect(await revision(page)).toBe(0);
    expect(await picture(page, 1)).toBe(original);
    // 行の中の文字は書き換えられる：その行が伸びるだけ（折り返さない）。→ で、選択の終わり（gggg の前）へ
    await page.keyboard.press("ArrowRight");
    await caretInRow(page, 1, 5, "at the end of the selection");
    await type(page, 1, "XX ");
    await caretInRow(page, 1, 8, "after typing into the clipped line");
    expect((await linesOf((await download(page)).data))[0]).toEqual([RAGGED[0], "ffff XX gggg hhhh iiiiiii", RAGGED[2], RAGGED[3], "Other text."]);
    // 行の字をすべて消しても、その場所に打ち直せる
    await page.keyboard.press("Home");
    await page.keyboard.press("Shift+End");
    await press(page, 1, "Delete");
    await caretInRow(page, 1, 0, "on the emptied line");
    const emptied = await revision(page);
    await page.keyboard.type("Yes");
    await settled(page, 1, emptied + 4);
    expect((await linesOf((await download(page)).data))[0]).toEqual([RAGGED[0], "Yes", RAGGED[2], RAGGED[3], "Other text."]);
    expect(c.problems).toEqual([]);
    await c.context.close();
  }, 90_000);

  it("moves the underline and the ground of a word with the word, and shows them before the page is drawn again", async () => {
    // 字形の分かる書体（a・b の幅 6.67、空白 3）の段落（170・158・146）と、下の行（110）。1行目の2つ目の語 "ba" は
    // 36.34〜49.68。その前に1字打つと、語は 6.67 右へ動く（行の幅の限りは、1行目の後ろに次の語の入らない 111.38 の
    // 手前：1行目は 101.71 で、折り返さない。pdf-editor#15）
    const A = simple([square(10, 0, 600, 700)]);
    const B = simple([square(20, 0, 560, 700)]);
    const squares = trueTypeFont({ revision: 0x00050000, glyphs: [empty, empty, A, B], advances: [500, 300, 667, 667], cmap: [[3, 1, { 32: 1, 97: 2, 98: 3 }]], post: [".notdef", "space", "a", "b"] });
    const text = "BT /F1 10 Tf 20 170 Td (ab ba ab ba ab ba) Tj 0 -12 Td (ba ab ba ab ba) Tj 0 -12 Td (ab ba ab) Tj ET BT /F1 10 Tf 20 110 Td (ba ab) Tj ET";
    const decorated = (content: string, annotations: (string | { dict: string; stream: string })[] = []) =>
      makePdf([
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >>${annotations.length > 0 ? " /Annots [8 0 R]" : ""} >>`,
        { dict: "", stream: content },
        `<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Squares /FirstChar 32 /LastChar 98 /Widths [300 ${"0 ".repeat(64)}667 667] /Encoding /WinAnsiEncoding /FontDescriptor 6 0 R >>`,
        "<< /Type /FontDescriptor /FontName /ABCDEF+Squares /Flags 32 /FontBBox [0 -200 700 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 7 0 R >>",
        { dict: "", stream: String.fromCharCode(...squares) },
        ...annotations,
      ]);
    const shapesOf = (data: Uint8Array) => new DocumentEditor(PdfDocument.load(new Uint8Array(data))).page(0).text.shapes.filter((x) => !x.fromAnnotation).map((x) => x.box.map((v) => Math.round(v)));
    /** 2つの画（PNG）の、同じ所の画素の色の差のいちばん大きいもの（0〜255）。大きさが違えば 255 */
    const apart = (page: Page, a: Buffer, b: Buffer) =>
      page.evaluate(
        async ([a, b]) => {
          const pixels = async (src: string) => {
            const img = new Image();
            img.src = `data:image/png;base64,${src}`;
            await img.decode();
            const c = document.createElement("canvas");
            [c.width, c.height] = [img.width, img.height];
            const ctx = c.getContext("2d")!;
            ctx.drawImage(img, 0, 0);
            return { data: ctx.getImageData(0, 0, c.width, c.height).data, w: img.width, h: img.height };
          };
          const [p, q] = [await pixels(a!), await pixels(b!)];
          if (p.w !== q.w || p.h !== q.h) return 255;
          let most = 0;
          for (let i = 0; i < p.data.length; i++) most = Math.max(most, Math.abs(p.data[i]! - q.data[i]!));
          return most;
        },
        [a.toString("base64"), b.toString("base64")],
      );
    /**
     * 1行目の2つ目の語の前に "a" を打つ：映しが出たかと、描き直しが届く前の画と、描き直した後の画の、clips の所の色の
     * 差（apart）
     */
    const typeBefore = async (page: Page, clips: readonly { x: number; y: number; width: number; height: number }[]) => {
      await page.mouse.click(...(await at(page, 1, 36.6, 173)));
      const from = await revision(page);
      await page.keyboard.type("a");
      await page.waitForSelector(`[data-overlay="1"] [data-echo="${from + 1}"], [data-page="1"][data-rendered-revision="${from + 1}"]`, { state: "attached", timeout: 20_000 });
      const echo: Buffer[] = [];
      for (const clip of clips) echo.push(await page.screenshot({ clip }));
      const echoed = (await page.locator(`[data-overlay="1"] [data-echo="${from + 1}"]`).count()) > 0;
      await settled(page, 1, from + 1);
      await page.waitForSelector(`[data-overlay="1"] [data-echo]`, { state: "detached", timeout: 10_000 });
      let most = 0;
      for (const [i, clip] of clips.entries()) most = Math.max(most, await apart(page, echo[i]!, await page.screenshot({ clip })));
      return { echoed, apart: most };
    };
    /**
     * 映しと描き直しの画素の色の差の限り（0〜255）。映しは、線・面を画素に合わせた矩形で塗り、pdf.js は経路で塗る：縁の
     * 画素の濃さが、ブラウザの丸めの分（測ると 3）だけ違う。場所・色・太さが違えば、差は 100 を越える
     */
    const NEAR = 8;
    /**
     * 字の上に重ねる層（SVG）に描くもの（字形・字の上の線）の所の、差の限り：層とページの画では、縁の画素の濃さが
     * もう少し違う（測ると 21。字形だけの所でも同じ）。字の下に塗る・塗らない・画素1つずれるなら、差は 100 を越える
     */
    const NEAR_ABOVE = 40;
    /** ページの、PDF の座標の矩形（x0〜x1、y0〜y1：y0 が上） */
    const clipOf = async (page: Page, x0: number, y0: number, x1: number, y1: number) => {
      const box = (await slot(page, 1).boundingBox())!;
      return { x: box.x + x0 * PX, y: box.y + (200 - y0) * PX, width: (x1 - x0) * PX, height: (y0 - y1) * PX };
    };

    // 下線（字の後に描いた、字と同じ色の線。太さ 0.5 と、太さのない線）：語と一緒に動く。映しも、下線の所（前の所と
    // 後の所を含む、字の下）は、描き直しと同じ画。消すと、元の画に戻る
    for (const width of ["0.5 w", "0 w"]) {
      const u = await openEditor({ init: NO_PICKER }, decorated(`${text} ${width} 36.34 168.5 m 49.68 168.5 l S`), 1);
      const original = await picture(u.page, 1);
      // （キャレット（打った字の後ろ：43.01）は点滅する：その左と右を見る）
      const shown = await typeBefore(u.page, [await clipOf(u.page, 30, 169.4, 42, 167), await clipOf(u.page, 44.2, 169.4, 62, 167)]);
      expect(shown.echoed, `the underline (${width}): the typed character is shown before the page is drawn again`).toBe(true);
      expect(shown.apart, `the underline (${width}): the echo shows the underline where the page drawn again has it`).toBeLessThanOrEqual(NEAR);
      const moved = (await download(u.page)).data;
      expect(shapesOf(moved)).toEqual([[43, 169, 56, 169]]);
      expect((await linesOf(moved))[0]!.map((l) => l.trimEnd())).toEqual(["ab aba ab ba ab ba", "ba ab ba ab ba", "ab ba ab", "ba ab"]);
      // 続けて打つ（前の編集の映しが残っている間でも）：下線は、また動く
      const again = await revision(u.page);
      await u.page.keyboard.type("aa");
      await settled(u.page, 1, again + 2);
      await u.page.waitForSelector(`[data-overlay="1"] [data-echo]`, { state: "detached", timeout: 10_000 });
      expect(shapesOf((await download(u.page)).data)).toEqual([[56, 169, 70, 169]]);
      for (let k = 0; k < 3; k++) await press(u.page, 1, "Backspace");
      expect(await picture(u.page, 1)).toBe(original);
      expect(u.problems).toEqual([]);
      await u.context.close();
    }

    // 地の色（字の前に塗った矩形。36.34〜49.68 × 167〜180）：語と一緒に動く。映しも、地の色の上の縁の所（字のない所。
    // 前の所と後の所を含む）は、描き直しと同じ画
    {
      const g = await openEditor({ init: NO_PICKER }, decorated(`1 1 0 rg 36.34 167 13.34 13 re f 0 g ${text}`), 1);
      const original = await picture(g.page, 1);
      const shown = await typeBefore(g.page, [await clipOf(g.page, 30, 181.5, 42, 177.6), await clipOf(g.page, 44.2, 181.5, 62, 177.6)]);
      expect(shown.echoed, "the ground: the typed character is shown before the page is drawn again").toBe(true);
      expect(shown.apart, "the echo shows the ground where the page drawn again has it").toBeLessThanOrEqual(NEAR);
      expect(shapesOf((await download(g.page)).data)).toEqual([[43, 167, 56, 180]]);
      await press(g.page, 1, "Backspace");
      expect(await picture(g.page, 1)).toBe(original);
      expect(g.problems).toEqual([]);
      await g.context.close();
    }

    // 取り消し線（字の後に描いた、字と違う色の線。2つ目と3つ目の語：36.34〜66.02）：語と一緒に動く。映しは、線を
    // 字の上に塗る（字の中を横切る所も、描き直しと同じ画）。前の所を埋める色は、語の間（字のインクのない所）から読む
    {
      const k = await openEditor({ init: NO_PICKER }, decorated(`${text} 1 0 0 RG 1 w 36.34 173.5 m 66.02 173.5 l S`), 1);
      const shown = await typeBefore(k.page, [await clipOf(k.page, 30, 175.5, 42, 171.5), await clipOf(k.page, 44.2, 175.5, 76, 171.5)]);
      expect(shown.echoed, "the strike-through: the typed character is shown before the page is drawn again").toBe(true);
      expect(shown.apart, "the echo shows the strike-through over the characters, where the page drawn again has it").toBeLessThanOrEqual(NEAR_ABOVE);
      expect(shapesOf((await download(k.page)).data)).toEqual([[43, 174, 73, 174]]);
      expect(k.problems).toEqual([]);
      await k.context.close();
    }

    // すぐ下に、別の行（字の上の端が、下線から 0.35）：下線の前の所を埋める矩形（画素の外側へ広げる）が、その行の字に
    // 掛かる。その行も描き直すので、欠けない（下の行の字の上の端まで、描き直しと同じ画）。埋める色は、下の行の語の間
    // から読む
    {
      const tight = "BT /F1 10 Tf 20 170 Td (ab ba ab) Tj ET BT /F1 10 Tf 30 160.5 Td (ba ab ba ab ba) Tj ET 0.5 w 36.34 168.1 m 49.68 168.1 l S";
      const t = await openEditor({ init: NO_PICKER }, decorated(tight), 1);
      const shown = await typeBefore(t.page, [await clipOf(t.page, 30, 169.4, 42, 163), await clipOf(t.page, 44.2, 169.4, 62, 163)]);
      expect(shown.echoed, "an underline close above the next line: the typed character is shown before the page is drawn again").toBe(true);
      expect(shown.apart, "the echo does not damage the characters of the line below").toBeLessThanOrEqual(NEAR_ABOVE);
      const saved = (await download(t.page)).data;
      expect(shapesOf(saved)).toEqual([[43, 168, 56, 168]]);
      expect((await linesOf(saved))[0]!.map((l) => l.trimEnd())).toEqual(["ab aba ab", "ba ab ba ab ba"]);
      expect(t.problems).toEqual([]);
      await t.context.close();
    }

    // すぐそばに、ほかの図形のある下線：確かには描けない。映さずに、描き直しを待つ（描き直した画は、動いている）
    {
      const n = await openEditor({ init: NO_PICKER }, decorated(`${text} 0.5 w 36.34 168.5 m 49.68 168.5 l S 1 0 0 rg 57 167.5 2 2 re f`), 1);
      const shown = await typeBefore(n.page, []);
      expect(shown.echoed, "an underline with another shape beside it is not painted before the page is drawn again").toBe(false);
      expect(shapesOf((await download(n.page)).data)[0]).toEqual([43, 169, 56, 169]);
      expect(n.problems).toEqual([]);
      await n.context.close();
    }

    // 蛍光ペン（注釈。外観なし：表示するソフトが描く）：語と一緒に動く。映さずに、描き直しを待つ
    {
      const h = await openEditor({ init: NO_PICKER }, decorated(text, ["<< /Type /Annot /Subtype /Highlight /Rect [36.34 167 49.68 180] /QuadPoints [36.34 180 49.68 180 36.34 167 49.68 167] /C [1 1 0] >>"]), 1);
      const shown = await typeBefore(h.page, []);
      expect(shown.echoed, "a highlight annotation is not painted before the page is drawn again").toBe(false);
      const saved = new DocumentEditor(PdfDocument.load(new Uint8Array((await download(h.page)).data))).page(0).annotations();
      expect(saved.map((a) => a.box.map((v) => Math.round(v)))).toEqual([[43, 167, 56, 180]]);
      expect(await notice(h.page).filter({ hasText: "動かせないもの" }).count()).toBe(0);
      expect(h.problems).toEqual([]);
      await h.context.close();
    }

    // 外観を持つ、四角が2つの蛍光ペン（1行目の終わりの語と、2行目の始めの語）：外観を、元の行ごとの描き方のまま
    // 作り直して、語と一緒に動かす（#34・#55）。元の所には残さない（知らせも出ない）
    {
      const l = await openEditor(
        { init: NO_PICKER },
        decorated(text, [
          "<< /Type /Annot /Subtype /Highlight /Rect [20 155 115.04 180] /QuadPoints [101.7 180 115.04 180 101.7 167 115.04 167 20 168 33.34 168 20 155 33.34 155] /C [1 1 0] /AP << /N 9 0 R >> >>",
          { dict: "/Type /XObject /Subtype /Form /BBox [20 155 115.04 180]", stream: "1 1 0 rg 101.7 167 13.34 13 re f 20 155 13.34 13 re f" },
        ]),
        1,
      );
      await l.page.mouse.click(...(await at(l.page, 1, 36.6, 173)));
      await type(l.page, 1, "a");
      const saved = new DocumentEditor(PdfDocument.load(new Uint8Array((await download(l.page)).data))).page(0).annotations();
      expect(saved.map((a) => a.quads?.map((q) => q.map((v) => Math.round(v))))).toEqual([[[108, 180, 122, 180, 108, 167, 122, 167], [20, 168, 33, 168, 20, 155, 33, 155]]]);
      expect(await notice(l.page).filter({ hasText: "動かせないもの" }).count()).toBe(0);
      expect(l.problems).toEqual([]);
      await l.context.close();
    }
  }, 180_000);

  it("carries what no longer fits onto a page added after its page, and edits it there", async () => {
    // 2ページ（300×200pt）。1ページ目：見出し（20, 170）と、ページの下のほうの段落（埋め込んだ書体の A・B と空白、
    // 10pt。4行：68・56・44・32。いちばん広い行は 15 語）。余白は、左・上が 20pt ほど：本文の下の端は、下から 20pt
    // ほど（余白を映す）。5行目（20）は、本文に収まらない
    const A = simple([square(10, 0, 600, 700)]);
    const B = simple([square(20, 0, 560, 700)]);
    const squares = trueTypeFont({ revision: 0x00050000, glyphs: [empty, empty, A, B], advances: [500, 300, 667, 667], cmap: [[3, 1, { 32: 1, 65: 2, 66: 3 }]], post: [".notdef", "space", "A", "B"] });
    const words = (n: number, k = 0) => Array.from({ length: n }, (_, i) => ((i + k) % 2 ? "BA" : "AB")).join(" ");
    const rows = [words(15), words(15, 1), words(15), words(13, 1)];
    const leaf = (contents: number) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents ${contents} 0 R /Resources << /Font << /F1 7 0 R >> >> >>`;
    const data = makePdf([
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
      leaf(5),
      leaf(6),
      { dict: "", stream: `BT /F1 12 Tf 20 170 Td (AB) Tj ET BT /F1 10 Tf 20 68 Td ${rows.map((l, i) => `${i ? "0 -12 Td " : ""}(${l}) Tj`).join(" ")} ET` },
      { dict: "", stream: "BT /F1 12 Tf 20 170 Td (BA BA) Tj ET BT /F1 12 Tf 20 150 Td (AA BB) Tj ET" },
      `<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Squares /FirstChar 32 /LastChar 66 /Widths [300 ${"0 ".repeat(32)}667 667] /Encoding /WinAnsiEncoding /FontDescriptor 8 0 R >>`,
      "<< /Type /FontDescriptor /FontName /ABCDEF+Squares /Flags 32 /FontBBox [0 -200 700 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 9 0 R >>",
      { dict: "", stream: String.fromCharCode(...squares) },
    ]);
    const s = await openEditor({ init: NO_PICKER, permissions: ["clipboard-read", "clipboard-write"] }, data, 2);
    const { page } = s;
    const frames = () => page.locator("[data-page]").evaluateAll((all) => all.map((e) => e.getAttribute("data-page")));
    const [first, second] = [await picture(page, 1), await picture(page, 2)];
    /** 字の幅（10pt）：A・B は 6.67、空白は 3 */
    const wide = (text: string) => [...text].reduce((sum, c) => sum + (c === " " ? 3 : 6.67), 0);
    /** 続きのページの行（足したページの、本文の上の端：見出しの上の端に、行の上の端が来る）のベースライン */
    const CONTINUED = 170 + 0.8 * 12 - 0.8 * 10;
    const caretAt = async (n: number | string, x: number, baseline: number, what: string) => {
      const c = await caret(page, n);
      expect(!!c && near(c[0], x * PX, 0.75) && near(c[1], (200 - baseline - 8) * PX), `${what}: caret ${c} on ${n}, expected x ${x}, baseline ${baseline}`).toBe(true);
    };

    // 最後の行の終わりに打つ：2語は入る。3語目は入らず、次の行へ折り返す。その行は本文に収まらない：1ページ目の
    // すぐ後ろに足したページの、本文の上の端へ行く。キャレットも、打った字の後ろ（足したページ）へ
    await page.mouse.click(...(await at(page, 1, 40, 35)));
    await page.keyboard.press("End");
    await caretAt(1, 20 + wide(rows[3]!), 32, "at the end of the last row");
    await type(page, 1, " AB BA");
    expect(await frames()).toEqual(["1", "2"]);
    // 足したページは、描き直しを待たずに出る：枠がすぐでき、行の字形から描かれる（画は、まだ届いていない）
    await page.evaluate(() => {
      const w = window as unknown as { __live: number };
      w.__live = 0;
      new MutationObserver(() => {
        if (document.querySelector('[data-overlay="1.1"] [data-live]') && !document.querySelector('[data-page="1.1"][data-rendered-revision]')) w.__live++;
      }).observe(document.body, { subtree: true, childList: true, attributes: true });
    });
    await type(page, 1, " A");
    expect(await page.evaluate(() => (window as unknown as { __live: number }).__live), "the added page is shown from its lines before it is drawn").toBeGreaterThan(0);
    // ページの枠：元のページの番号は、変わらない。足したページは、1ページ目の一部（「1.1」）
    expect(await frames()).toEqual(["1", "1.1", "2"]);
    await page.waitForSelector('[data-page="1.1"][data-state="rendered"]', { timeout: 20_000 });
    await caretAt("1.1", 20 + wide("A"), CONTINUED, "after the word went to the added page");
    expect(await caret(page, 1)).toBeNull();
    // ほかのページは、描き直しても同じ画。知らせは、出さない（ページが増えたことで分かる）
    expect(await picture(page, 2)).toBe(second);
    // （復旧の状態を読み上げる、見えない status は数えない）
    expect(await page.locator("p.notice[role=status]").count()).toBe(0);
    // 足したページでも、打った字は、描き直しを待たずに映る（そのページの画の上に）
    {
      const from = await revision(page);
      // 映しは、描き直しが届くと消える（小さな足したページは 30ms ほどで描き直る）：画面の変化のたびに見る
      await page.evaluate((rev) => {
        const w = window as unknown as { __shown: number; __left: number };
        [w.__shown, w.__left] = [0, 0];
        new MutationObserver(() => {
          if (document.querySelector(`[data-page="1.1"][data-rendered-revision="${rev}"]`)) return;
          if (document.querySelector(`[data-overlay="1.1"] [data-echo="${rev}"]`)) w.__shown++;
          if (document.querySelector(`[data-overlay="1"] [data-echo]`)) w.__left++;
        }).observe(document.body, { subtree: true, childList: true, attributes: true });
      }, from + 1);
      await page.keyboard.type("B");
      await page.waitForSelector(`[data-page="1.1"][data-rendered-revision="${from + 1}"]`, { state: "attached", timeout: 20_000 });
      const seen = await page.evaluate(() => {
        const w = window as unknown as { __shown: number; __left: number };
        return [w.__shown, w.__left];
      });
      expect(seen[0], "the typed character is shown on the added page before it is drawn again").toBeGreaterThan(0);
      expect(seen[1], "nothing is painted on the page the row left").toBe(0);
      await settled(page, "1.1", from + 1);
      await page.waitForSelector(`[data-overlay="1.1"] [data-echo]`, { state: "detached", timeout: 10_000 });
    }
    await type(page, "1.1", " BA");
    await caretAt("1.1", 20 + wide("AB BA"), CONTINUED, "after typing on the added page");

    // 上の矢印：前のページの最後の行へ。下の矢印：足したページの行へ戻る
    await page.keyboard.press("ArrowUp");
    await caretAt(1, 20 + wide("BA AB"), 32, "up, onto the last row of the page before");
    expect(await caret(page, "1.1")).toBeNull();
    await page.keyboard.press("ArrowDown");
    await caretAt("1.1", 20 + wide("AB BA"), CONTINUED, "down, back onto the added page");
    // 押す：足したページの行にキャレットが立つ。行のないところ（行の上の余白。1ページ目の最後の行が、縦に続く
    // 1枚の上では、そこにある）を押しても、ほかのページの行は選ばない
    const onAdded = async (x: number, y: number): Promise<[number, number]> => {
      const box = (await page.locator('[data-page="1.1"]').boundingBox())!;
      return [box.x + x * PX, box.y + (200 - y) * PX];
    };
    await page.mouse.click(...(await onAdded(20 + wide("AB"), CONTINUED + 3)));
    await caretAt("1.1", 20 + wide("AB"), CONTINUED, "clicked on the added page");
    await page.mouse.click(...(await onAdded(60, CONTINUED + 15)));
    expect(await caret(page, 1)).toBeNull();
    expect(await caret(page, "1.1")).toBeNull();
    // なぞる：1ページ目の最後の行から、足したページの行まで。選択は、それぞれのページに描く。写した文は、続いている
    const [x0, y0] = await at(page, 1, 20 + wide(words(13, 1)) + 3, 35);
    const [x1, y1] = await onAdded(20 + wide("AB"), CONTINUED + 3);
    await page.mouse.move(x0, y0);
    await page.mouse.down();
    await page.mouse.move(x0 + 20, y0 + 4, { steps: 3 });
    await page.mouse.move(x1, y1, { steps: 5 });
    await page.mouse.up();
    expect((await selections(page, 1)).length).toBe(1);
    expect((await selections(page, "1.1")).length).toBe(1);
    await page.keyboard.press(`${mod}+c`);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("AB BA AB");

    // 保存：3ページ（足したページは、ふつうのページ）。開き直すと、画面と同じ画
    const saved = (await download(page)).data;
    expect(await linesOf(saved)).toEqual([["AB", rows[0], rows[1], rows[2], `${rows[3]} AB BA `], ["AB BA"], ["BA BA", "AA BB"]]);
    const shown = [await picture(page, 1), await picture(page, "1.1"), await picture(page, 2)];
    const again = await openEditor({}, saved, 3);
    expect(await again.page.locator("[data-page]").evaluateAll((all) => all.map((e) => e.getAttribute("data-page")))).toEqual(["1", "2", "3"]);
    expect([await picture(again.page, 1), await picture(again.page, 2), await picture(again.page, 3)]).toEqual(shown);
    await again.context.close();

    // 選んだ範囲（足したページの語まで）を消す：行が戻り、足したページはなくなる。取り消すと、足したページも戻る
    await press(page, 1, "Backspace");
    expect(await frames()).toEqual(["1", "2"]);
    await caretAt(1, 20 + wide(`${rows[3]} `), 32, "after erasing across the pages");
    expect((await linesOf((await download(page)).data))[0]).toEqual(["AB", rows[0], rows[1], rows[2], `${rows[3]}  BA`]);
    await press(page, 1, `${mod}+z`);
    expect(await frames()).toEqual(["1", "1.1", "2"]);
    await page.waitForSelector('[data-page="1.1"][data-state="rendered"]', { timeout: 20_000 });
    expect([await picture(page, 1), await picture(page, "1.1"), await picture(page, 2)]).toEqual(shown);
    // すべて取り消す：元の画・元のページの数
    while (await page.getByRole("button", { name: "元に戻す" }).isEnabled()) await press(page, 1, `${mod}+z`);
    expect(await frames()).toEqual(["1", "2"]);
    expect([await picture(page, 1), await picture(page, 2)]).toEqual([first, second]);
    expect(s.problems).toEqual([]);
    await s.context.close();
  }, 120_000);

  it("draws the page again at once when the typed character cannot be shown before", async () => {
    // 埋め込まれていない書体（字形の輪郭が分からない）の行：打った字を、描き直しの前には見せられない。そのときは、
    // 打つ手が止まるのを待たずに描き直す（映しがあるときの待ちは 0.35 秒：それより早く、描き直した画が出る）
    const s = await openEditor({ init: NO_PICKER });
    const { page } = s;
    await page.mouse.click(...(await at(page, 1, 60, 155)));
    let best = Infinity;
    for (let k = 0; k < 3; k++) {
      const from = await revision(page);
      const started = Date.now();
      await page.keyboard.type("x");
      await page.waitForSelector(`[data-overlay="1"] [data-echo="${from + 1}"], [data-page="1"][data-rendered-revision="${from + 1}"]`, { state: "attached", timeout: 20_000 });
      expect(await page.locator(`[data-overlay="1"] [data-echo="${from + 1}"]`).count(), "nothing is painted before the page is drawn again").toBe(0);
      best = Math.min(best, Date.now() - started);
      await settled(page, 1, from + 1);
    }
    expect(best, "the page is drawn again without waiting for the typing to pause").toBeLessThan(300);
    expect(s.problems).toEqual([]);
    await s.context.close();
  });

  it("overwrites the file it opened, and saves under another name on request", async () => {
    const s = await openApp(app, { width: 900, height: 1000, init: FAKE_PICKER + FAKE_OPEN });
    const { page } = s;
    type Fake = { __source: number[]; __overwrites: number[][]; __saves: number[][]; __pickers: unknown[]; __refuse: boolean };
    const fake = <K extends keyof Fake>(key: K) => page.evaluate((key) => (window as unknown as Fake)[key], key) as Promise<Fake[K]>;
    const leaving = () => page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
    await page.evaluate((bytes) => void ((window as unknown as Fake).__source = bytes), [...sample()]);
    await page.getByRole("button", { name: "ファイルを選ぶ" }).click();
    for (const n of [1, 2, 3]) await waitRendered(page, n);
    await page.getByText("original.pdf").waitFor();
    await page.getByText("文字をクリックすると、その行を書き換えられます").waitFor();
    await page.mouse.click(...(await at(page, 1, 60, 154)));
    await page.keyboard.press("End");
    await type(page, 1, "!");
    // 書くのを断られた：何も書かず、保存先も聞かず、変更は保存されていないまま
    await page.evaluate(() => void ((window as unknown as Fake).__refuse = true));
    await page.keyboard.press(`${mod}+s`);
    await page.getByRole("button", { name: "保存", exact: true }).and(page.locator(":enabled")).waitFor();
    expect(await fake("__overwrites")).toEqual([]);
    expect(await fake("__pickers")).toEqual([]);
    expect(await leaving()).toBe(true);
    // 保存：開いたファイルそのものに上書きする（保存先は聞かない）
    await page.evaluate(() => void ((window as unknown as Fake).__refuse = false));
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await notice(page).filter({ hasText: "「original.pdf」に保存しました" }).waitFor();
    expect(await fake("__pickers")).toEqual([]);
    expect((await linesOf(Uint8Array.from((await fake("__overwrites"))[0]!)))[0]).toEqual(["Hello World!", "Second line", "ghost"]);
    expect(await leaving()).toBe(false);
    // 別名で保存：保存先を選び、次からの保存はそこへ。開いたファイルには、もう書かない
    await type(page, 1, "?");
    await page.getByRole("button", { name: "別名で保存" }).click();
    await notice(page).filter({ hasText: "「chosen.pdf」に保存しました" }).waitFor();
    expect((await fake("__pickers")).length).toBe(1);
    expect((await linesOf(Uint8Array.from((await fake("__saves"))[0]!)))[0]).toEqual(["Hello World!?", "Second line", "ghost"]);
    await type(page, 1, "!");
    await page.keyboard.press(`${mod}+s`);
    await page.waitForFunction(() => (window as unknown as { __saves: unknown[] }).__saves.length === 2);
    expect((await linesOf(Uint8Array.from((await fake("__saves"))[1]!)))[0]).toEqual(["Hello World!?!", "Second line", "ghost"]);
    expect((await fake("__overwrites")).length).toBe(1);
    expect((await fake("__pickers")).length).toBe(1);
    expect(s.problems).toEqual([]);
    await s.context.close();
  }, 90_000);
});
