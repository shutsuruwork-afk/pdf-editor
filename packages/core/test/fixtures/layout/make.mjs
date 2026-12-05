// 行・段落の推定の正解つきのPDFを、Chromium（独立した組版の実装）で作る。中身は自作の文章で、再配布に問題はない。
// 各文書について <名前>.pdf（構造タグつき）と <名前>.json（正解：段落ごとの行の文字列。読む順）を書く。
// 正解はブラウザの組版そのものから取る：段落は DOM の段落の要素（p・h1〜h3・li・td・th・[data-p]）、行は各文字の
// 矩形の位置（横書きは上下、縦書きは左右）で分けたもの。行の文字列は空白をつぶし、前後を落とす。箇条書きの
// 記号は DOM の字にない（::marker）ので、文書では字として書く。
// 使い方：node make.mjs（apps/web の Playwright と、その Chromium が要る）。書体はこの環境のもの
// （Liberation・DejaVu・IPA ゴシック）が PDF に埋め込まれるので、作り直すと別の環境では少し違う結果になりうる。
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(new URL("../../../../../apps/web/package.json", import.meta.url));
const { chromium } = require("playwright");

const PAGE = `@page { size: 794px 1123px; margin: 0 } html, body { margin: 0 } body { padding: 60px 64px; width: 666px }`;

const en = {
  a: "The quick brown fox jumps over the lazy dog while the editor keeps every line exactly where the author placed it.",
  b: "A document is more than a picture of text. It has paragraphs, lines and words, and each of them has a shape that a careful reader notices immediately when it changes.",
  c: "When a paragraph is edited, the lines after the change should flow again, but nothing else on the page may move by even a single pixel.",
  d: "Short paragraph.",
  e: "Typesetting systems decide where to break lines by measuring the width of every word, the space between words, and the room that is left on the line. Justified text stretches those spaces so that both edges are straight.",
  f: "Columns, tables, lists and headings all change how a reader moves through the page, and an editor that understands them can keep their structure intact.",
};
const ja = {
  a: "この文書は、行と段落の推定を確かめるために書いた日本語の文章です。句読点や括弧（このような括弧）も含め、行の終わりで自然に折り返されるように、少し長めにしています。",
  b: "編集した段落だけが組み直され、それ以外の部分は一画素も動かないこと。これが、受け取ったPDFを自分の文書のように直すための第一の条件です。",
  c: "数字の2026や英字のPDF、Unicodeといった語が混ざっても、文字の並びは崩れません。",
  d: "短い段落。",
};

const docs = {
  "basic-en": `<style>body { font: 15px/1.4 "Liberation Serif" } p { margin: 0 0 12px }</style>
    <p>${en.a}</p><p>${en.b}</p><p>${en.d}</p><p>${en.c} ${en.a}</p>`,
  "book-en": `<style>body { font: 14px/1.35 "Liberation Serif"; text-align: justify } p { margin: 0; text-indent: 1.5em }</style>
    <p>${en.e}</p><p>${en.b} ${en.c}</p><p>${en.d}</p><p>${en.f}</p><p>${en.a} ${en.e}</p>`,
  "columns-en": `<style>body { font: 13px/1.4 "Liberation Sans"; text-align: justify; columns: 2; column-gap: 28px } p { margin: 0 0 10px }</style>
    <p>${en.e} ${en.b}</p><p>${en.c}</p><p>${en.f} ${en.a}</p><p>${en.b}</p><p>${en.e}</p><p>${en.d}</p><p>${en.c} ${en.f}</p>`,
  "structure-en": `<style>body { font: 14px/1.4 "DejaVu Sans" } h1 { font-size: 26px; margin: 0 0 14px } h2 { font-size: 18px; margin: 18px 0 8px } p { margin: 0 0 10px } ul, ol { list-style: none; padding-left: 24px } li { margin: 0 0 4px }</style>
    <h1>Understanding Documents</h1><p>${en.b}</p><h2>Lists</h2>
    <ul><li>• ${en.d}</li><li>• ${en.c}</li><li>• Lines and words</li></ul>
    <ol><li>1. ${en.a}</li><li>2. Second item</li></ol><h2>Quotation</h2><blockquote><p>${en.f}</p></blockquote>`,
  "align-en": `<style>body { font: 15px/1.45 "Liberation Serif" } p { margin: 0 0 14px }</style>
    <p style="text-align: center">${en.a}</p><p style="text-align: right">${en.c}</p><p style="text-align: center">${en.d}</p><p>${en.b}</p>`,
  "inline-en": `<style>body { font: 15px/1.5 "Liberation Serif" } p { margin: 0 0 12px } code { font: 13px "Liberation Mono" }</style>
    <p>Some words are <b>bold</b>, some are <i>italic</i>, and some are <code>monospaced()</code> within the same line of text.</p>
    <p>Water is H<sub>2</sub>O and the area is 3 m<sup>2</sup>; a footnote mark follows this sentence.<sup>1</sup> Then the text continues normally.</p>
    <p>A <span style="font-size: 20px">larger</span> word and a <span style="font-size: 11px">smaller</span> word change the size inside a paragraph.</p>
    <p><span style="letter-spacing: 3px">Letter spaced words</span> sit next to normal words.</p>`,
  "table-en": `<style>body { font: 13px/1.35 "Liberation Sans" } table { border-collapse: collapse } td, th { border: 1px solid #888; padding: 4px 8px; text-align: left; vertical-align: top } td.n { text-align: right } p { margin: 0 0 12px }</style>
    <p>${en.d}</p>
    <table><tr><th>Item</th><th>Description</th><th>Count</th></tr>
    <tr><td>Fonts</td><td>Embedded programs and their encodings</td><td class="n">1003</td></tr>
    <tr><td>Pages</td><td>${en.c}</td><td class="n">1977</td></tr>
    <tr><td>Files</td><td>Real documents</td><td class="n">1115</td></tr></table>`,
  "spacing-en": `<style>body { font: 14px "Liberation Serif" } p { margin: 0 0 16px }</style>
    <p style="line-height: 1.0">${en.e}</p><p style="line-height: 2.0">${en.b}</p><p style="word-spacing: 6px">${en.c}</p>`,
  "basic-ja": `<style>body { font: 15px/1.6 "IPAPGothic"; text-align: justify } p { margin: 0 0 8px; text-indent: 1em }</style>
    <p>${ja.a}</p><p>${ja.b}${ja.c}</p><p>${ja.d}</p><p>${ja.a}${ja.b}</p>`,
  "vertical-ja": `<style>body { font: 16px/1.7 "IPAGothic"; writing-mode: vertical-rl; height: 1003px; width: auto } p { margin: 0 0 0 10px; text-indent: 1em }</style>
    <p>${ja.a}</p><p>${ja.b}</p><p>${ja.d}</p><p>${ja.c}${ja.a}</p>`,
};

/** 段落の要素ごとに、文字の矩形で行に分けた文字列 */
function measure() {
  const vertical = getComputedStyle(document.body).writingMode.startsWith("vertical");
  const blocks = [...document.querySelectorAll("p, h1, h2, h3, li, td, th, [data-p]")].filter((e) => !e.querySelector("p, li, td, th, [data-p]"));
  return blocks.map((block) => {
    const chars = [];
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      let at = 0;
      for (const ch of node.data) {
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + ch.length);
        at += ch.length;
        const r = [...range.getClientRects()].find((x) => x.width > 0 || x.height > 0);
        if (r) chars.push({ ch, c: vertical ? r.left + r.width / 2 : r.top + r.height / 2, size: vertical ? r.width : r.height });
      }
    }
    const lines = [];
    let line = null;
    for (const x of chars) {
      if (!line || Math.abs(x.c - line.c) > line.size * 0.6) lines.push((line = { c: x.c, size: x.size, text: "" }));
      line.text += x.ch;
    }
    return { tag: block.tagName.toLowerCase(), lines: lines.map((l) => l.text.replace(/\s+/g, " ").trim()).filter((t) => t) };
  });
}

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 794, height: 1123 } });
await page.emulateMedia({ media: "print" });
for (const [name, body] of Object.entries(docs)) {
  const lang = name.endsWith("-ja") ? "ja" : "en";
  await page.setContent(`<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><style>${PAGE}</style></head><body>${body}</body></html>`);
  await page.evaluate(() => document.fonts.ready);
  const paragraphs = await page.evaluate(measure);
  await page.pdf({ path: `${name}.pdf`, tagged: true, preferCSSPageSize: true, printBackground: false });
  writeFileSync(`${name}.json`, `${JSON.stringify({ paragraphs }, null, 1)}\n`);
  console.log(`${name}: ${paragraphs.length} paragraphs, ${paragraphs.reduce((n, p) => n + p.lines.length, 0)} lines`);
}
await browser.close();
