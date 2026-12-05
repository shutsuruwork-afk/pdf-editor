// 行・段落の推定の正解つきのPDFを、Chromium（独立した組版の実装）で作る。中身は自作の文章で、再配布に問題はない。
// 各文書について <名前>.pdf（構造タグつき）と <名前>.json（正解：段落ごとの行の文字列。読む順）を書く。
// 正解はブラウザの組版そのものから取る：段落は DOM の段落の要素（p・h1〜h3・li・td・th・[data-p]）、行は各文字の
// 矩形の位置（横書きは上下、縦書きは左右）で分けたもの。行の文字列は空白をつぶし、前後を落とす。箇条書きの
// 記号は DOM の字にない（::marker）ので、文書では字として書く。
// 見ても分からない切れ目（前の段落の最後の行が埋まっていて、字下げも行間の変化もなく次が始まる）は、作者の意図では
// なく見ている人の読み取りを正解にするので、「どちらとも言える」とする：後ろの段落に data-maybe を付けると、
// 正解に prev: "maybe" が付く（docs/layout.md）。
// 使い方：node make.mjs [名前 …]（名前がなければ全部。apps/web の Playwright と、その Chromium が要る）。書体は
// この環境のもの（Liberation・DejaVu・IPA ゴシック）が PDF に埋め込まれるので、作り直すと別の環境では少し違う結果に
// なりうる。すでにある文書を作り直すと基準（results.tsv）が変わりうるので、足すときは足す名前だけを作る。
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

const mixHe = {
  h: "בדיקת סדר הקריאה",
  a: "לפי סעיף 15(ב)(4) לחוק מבקר המדינה [נוסח משולב], הדוח פורסם ביום 12/05/2026 בשעה 10:30, ועלה 50% יותר (כ-$100) מהשנה שעברה.",
  b: "מערכת Windows 10 ותוכנת Adobe Acrobat 9.5 פותחות קובצי PDF 1.7; ראו https://example.com/docs/page.html או כתבו אל info@example.com לפרטים.",
  c: "הטווח 10–20 (כלומר, עשר עד עשרים) מופיע בטבלה 3.2, והמספר 1,234.56 מופיע בעמוד 7.",
  i1: "1. הסעיף הראשון ברשימה, שהוא ארוך מספיק כדי לעבור לשורה השנייה כך שאפשר לראות איך השורות מיושרות זו לזו.",
  i2: "2. הסעיף השני (קצר).",
  i3: "3. הסעיף השלישי, עם המילה PDF והמספר 2026.",
  en: "This English paragraph sits inside a right-to-left page. It mentions the Hebrew word שלום and the year 2026, and it is long enough to wrap onto a second line.",
};
const mixAr = {
  h: "اختبار ترتيب القراءة",
  a: "وفقاً للمادة 15(ب)(4) من القانون [النص الموحد]، نُشر التقرير في 12/05/2026 الساعة 10:30، وارتفع بنسبة 50% (حوالي $100) عن العام الماضي.",
  b: "نظام Windows 10 وبرنامج Adobe Acrobat 9.5 يفتحان ملفات PDF 1.7؛ انظر https://example.com/docs/page.html أو اكتب إلى info@example.com للتفاصيل.",
  c: "المدى 10–20 (أي من عشرة إلى عشرين) يظهر في الجدول 3.2، والرقم 1,234.56 يظهر في الصفحة 7، والأرقام ٤٥٦ و ١٢٫٥ عربية.",
  i1: "1. البند الأول في القائمة، وهو طويل بما يكفي لينتقل إلى السطر الثاني حتى نرى كيف تصطف الأسطر بعضها مع بعض.",
  i2: "2. البند الثاني (قصير).",
  i3: "3. البند الثالث، مع الكلمة PDF والرقم 2026.",
  en: "This English paragraph sits inside a right-to-left page. It mentions the Arabic word سلام and the year 2026, and it is long enough to wrap onto a second line.",
};
const mixed = (x) => `<style>body { font: 15px/1.6 "DejaVu Sans" } h1 { font-size: 21px; margin: 0 0 10px } p { margin: 0 0 12px } .i { margin: 0 0 4px; padding-right: 1.6em; text-indent: -1.6em } .j { text-align: justify; text-indent: 2em; margin: 0 }
    table { border-collapse: collapse; margin: 12px 0 } td { border: 1px solid #444; padding: 4px 8px; font-size: 13px }</style>
    <h1>${x.h}</h1><p>${x.a}</p><p>${x.b}</p><p class="i">${x.i1}</p><p class="i">${x.i2}</p><p class="i">${x.i3}</p>
    <p dir="ltr" style="margin-top: 12px">${x.en}</p>
    <p class="j">${x.c} ${x.a}</p><p class="j">${x.b}</p><p class="j">${x.c}</p>
    <table><tr><td>${x.h}</td><td>2026</td><td>PDF 1.7</td></tr><tr><td>${x.i2.slice(3)}</td><td>50%</td><td>(4)</td></tr></table>`;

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

// ここからは、推定の苦手な類（docs/layout.md の「食い違いの残り」）。実在の文書の見え方をまねる。
const pool = [
  "A page is a fixed arrangement of marks, and the reader rebuilds its structure from spacing, alignment and meaning.",
  "Line breaks carry no record of why they were made, so a wrapped line and a deliberate break look the same.",
  "Narrow gutters save paper, but they leave less room to tell one column from the next.",
  "Headings are usually set apart by size or weight, and by the space that surrounds them.",
  "A list item hangs from its marker, and its later lines align with the first word rather than with the marker.",
  "Footnotes are smaller than the body and are separated from it by a short rule.",
  "When the last line of a paragraph happens to be full, only the sense of the words shows where it ends.",
  "Tables put short phrases side by side, and each cell wraps on its own without regard to its neighbours.",
  "Forms repeat the same short labels many times, with ruled boxes that show where each answer belongs.",
  "An editor must decide which lines move together before it can change a single word safely.",
  "Justified text hides the natural width of each line, because the spaces stretch to fill the measure.",
  "Captions sit close to the figure they describe and are often centred beneath it.",
  "Running heads and page numbers repeat on every page and never join the text of the body.",
  "The first line of a paragraph is often indented, and that small offset is the only sign of a new start.",
  "A careful reader notices at once when the rhythm of the lines is disturbed by a clumsy correction.",
  "Nothing outside the edited paragraph may move, not even by the width of a hair.",
];
const take = (from, count) => Array.from({ length: count }, (_, i) => pool[(from + i) % pool.length]).join(" ");
const field = (flex, label, value) => `<div class="cell" style="flex:${flex}"><div class="lab" data-p>${label}</div>${value ? `<div class="val" data-p>${value}</div>` : ""}</div>`;
const line = (no, text, amount) => `<div class="line"><div class="txt" data-p><span class="n">${no}</span> ${text}</div><div class="no" data-p>${no}</div><div class="amt"${amount ? " data-p" : ""}>${amount}</div></div>`;
const ar = {
  h: "تحرير المستندات",
  a: "هذا المستند مكتوب للتحقق من تقدير الأسطر والفقرات في النصوص العربية. الجمل فيه طويلة قليلاً حتى تنتقل إلى السطر التالي بشكل طبيعي عند نهاية السطر.",
  b: "عند تعديل فقرة واحدة يجب أن تتحرك أسطرها فقط، ولا يتغير أي شيء آخر في الصفحة ولو بمقدار نقطة واحدة.",
  c: "الأرقام مثل 2026 والكلمات اللاتينية مثل PDF تظهر داخل النص دون أن تفسد ترتيب الحروف.",
  d: "فقرة قصيرة.",
};
const he = {
  h: "עריכת מסמכים",
  a: "המסמך הזה נכתב כדי לבדוק את זיהוי השורות והפסקאות בטקסט עברי. המשפטים בו ארוכים מעט, כך שהם עוברים לשורה הבאה באופן טבעי בסוף השורה.",
  b: "כאשר עורכים פסקה אחת, רק השורות שלה צריכות לזוז, ושום דבר אחר בעמוד אינו משתנה אפילו בנקודה אחת.",
  c: "מספרים כמו 2026 ומילים לטיניות כמו PDF מופיעים בתוך הטקסט בלי לשבש את סדר האותיות.",
  d: "פסקה קצרה.",
};

Object.assign(docs, {
  // 罫線で区切った書式：枠の中の小さな見出しと記入された値、番号つきの行と右の欄
  "form-en": `<style>body { font: 11px/1.25 "Liberation Sans" } h1 { font-size: 17px; margin: 0 0 2px } .sub { font-size: 10px; margin: 0 0 8px }
    h2 { font-size: 12px; margin: 10px 0 0; border-top: 2px solid #000; padding: 2px 5px }
    .grid { border: 1px solid #000; border-top: 0 } .row { display: flex; border-top: 1px solid #000 }
    .cell { border-left: 1px solid #000; padding: 2px 4px 3px; min-height: 30px } .cell:first-child { border-left: 0 }
    .lab { font-size: 8px } .val { font: 12px "Liberation Mono"; margin-top: 3px }
    .line { display: flex; border-top: 1px solid #999 } .txt { flex: 1; padding: 3px 6px 3px 28px; text-indent: -24px }
    .n { display: inline-block; width: 20px; text-indent: 0; font-weight: bold }
    .no { width: 20px; border-left: 1px solid #000; padding: 3px 0; text-align: center; font-weight: bold }
    .amt { width: 92px; border-left: 1px solid #000; padding: 3px 5px; text-align: right; font: 12px "Liberation Mono" }</style>
    <h1>Form 20-A Annual Household Statement</h1>
    <p class="sub">Complete every line that applies to you. If a line does not apply, leave it blank; do not enter zero. Keep a copy of this statement and of every attachment with your records for at least three years.</p>
    <div class="grid"><div class="row">${field(3, "Your first name and middle initial", "Alex J.")}${field(3, "Last name", "Morgan")}${field(2, "Identification number", "123-45-6789")}</div>
    <div class="row">${field(6, "Home address (number and street). If you have a P.O. box, see the instructions.", "742 Evergreen Terrace")}${field(1, "Apt. no.", "4B")}${field(2, "Daytime phone", "555-0142")}</div>
    <div class="row">${field(4, "City, town, or post office", "Springfield")}${field(1, "State", "OR")}${field(2, "ZIP code", "97477")}${field(2, "Country", "")}</div></div>
    <h2>Part I Income</h2>
    <div class="grid">${line(1, "Wages, salaries, tips, and other compensation. Attach every statement that you received from an employer during the year", "52,340.00")}${line(2, "Taxable interest", "118.25")}${line(3, "Ordinary dividends", "64.10")}
    ${line(4, "Other income from the attached schedule, including amounts that were reported to you after the end of the year and amounts that were paid to you in a foreign currency", "1,200.00")}${line(5, "Add lines 1 through 4. This is your total income", "53,722.35")}</div>
    <h2>Part II Adjustments</h2>
    <div class="grid">${line(6, "Contributions to a retirement plan", "3,000.00")}${line(7, "Educator expenses", "")}${line(8, "Subtract the total of lines 6 and 7 from line 5. This is your adjusted income", "50,722.35")}</div>
    <h2>Sign here</h2>
    <p class="sub" style="margin: 4px 0 6px">Under penalties of perjury, I declare that I have examined this statement and the accompanying schedules, and that to the best of my knowledge and belief they are true, correct, and complete.</p>
    <div class="grid" style="border-top: 1px solid #000"><div class="row" style="border-top: 0">${field(4, "Your signature", "")}${field(2, "Date", "04/12/2026")}${field(3, "Your occupation", "Typesetter")}</div></div>`,
  // 記入欄：同じ短い行のくり返し（枠のある表・枠のない並び）と、見出しと値を2列に並べた記録
  "fields-en": `<style>body { font: 13px/1.3 "Liberation Sans" } h1 { font-size: 20px; margin: 0 0 10px } table { border-collapse: collapse; width: 100% }
    td { border: 1px solid #000; padding: 2px 8px; width: 50% } .f { color: #777 } p { margin: 0 } .q { margin: 14px 0 0 } .l { font-weight: bold; margin-top: 8px }
    h2 { font-size: 11px; margin: 16px 0 3px; background: #ddd; padding: 1px 4px; font-weight: normal; color: #444 }
    .kv { display: grid; grid-template-columns: 200px 1fr; font-size: 11px; padding-left: 12px }</style>
    <h1>Service Request</h1>
    <table>${["Name", "Employee id", "Department"].map((x) => `<tr><td>${x}</td><td class="f">Click or tap here to enter text.</td></tr>`).join("")}${["Start date", "End date"].map((x) => `<tr><td>${x}</td><td class="f">Click or tap to enter a date.</td></tr>`).join("")}<tr><td>Organization</td><td class="f">Click or tap here to enter text.</td></tr></table>
    <p class="q">Describe the work that is needed. Include the location, the equipment involved and the name of a person we can reach on site during working hours.</p>
    ${["Contact person", "Contact phone", "Building and room"].map((x) => `<p class="l">${x}</p><p class="f">Click or tap here to enter text.</p>`).join("")}
    <h2>Social history</h2>
    <div class="kv">${[["Marital status:", "Single"], ["Number of children:", "Not on file"], ["Years of education:", "Not on file"], ["Highest education level:", "Not on file"], ["Attends meetings of clubs or organizations:", "Not on file"], ["Relationship status:", "Not on file"]].map(([k, v]) => `<div data-p>${k}</div><div data-p>${v}</div>`).join("")}</div>
    <h2>Tobacco use</h2>
    <div class="kv">${[["Smoking status:", "Not on file"], ["Smokeless tobacco:", "Not on file"]].map(([k, v]) => `<div data-p>${k}</div><div data-p>${v}</div>`).join("")}</div>`,
  // 論文の1ページ目：中央寄せの題（複数行）と著者、幅の狭い要旨、字下げだけで分かれる本文、脚注、ページ番号
  "title-en": `<style>body { font: 12px/1.3 "Liberation Serif"; padding: 70px 110px; width: 574px } h1 { font-size: 21px; font-weight: normal; text-align: center; margin: 0 0 18px; line-height: 1.2 }
    .au { text-align: center; margin: 0; font-size: 13px } .af { text-align: center; margin: 0; font-size: 11px } .abs { margin: 22px 40px 0; text-align: justify; font-size: 11px }
    .kw { margin: 8px 40px 0; font-size: 11px } h2 { font-size: 14px; margin: 22px 0 8px } .b { margin: 0; text-align: justify; text-indent: 1.5em } .first { text-indent: 0 }
    .rule { border-top: 1px solid #000; width: 40%; margin-top: 28px } .fn { font-size: 9.5px; margin: 3px 0 0 } .pn { text-align: center; margin: 36px 0 0 }</style>
    <h1>Efficient Reflow of Edited Paragraphs in Fixed-Layout Documents: Origins, Developments and Future Directions</h1>
    <p class="au">Dana K. Whitfield</p><p class="af">Department of Typography, Northfield Institute</p><p class="af">dana@northfield.example</p>
    <p class="abs"><b>Abstract.</b> ${take(0, 5)}</p><p class="kw"><b>Keywords:</b> typesetting, line breaking, paragraphs, fixed layout, editing</p>
    <h2>1 Introduction</h2><p class="b first">${take(5, 3)}</p><p class="b">${take(8, 2)}<sup>1</sup> ${take(10, 2)}</p><p class="b">${take(12, 3)}</p>
    <div class="rule"></div><p class="fn"><sup>1</sup> ${pool[5]} ${pool[12]}</p><p class="pn">1</p>`,
  // 字下げも行間の変化もなく続く段落（両端そろえ）。最後の行が短ければ切れ目が見える。3つ目の段落の最後の行は
  // ほぼ埋まっているが、右端にわずかに届かない（両端そろえの途中の行なら届く）ので、よく見れば切れ目と分かる。
  // 5つ目の段落は最後の行まで両端をそろえてあり、次の段落との切れ目は見ても分からない（data-maybe）
  "flush-en": `<style>body { font: 14px/1.4 "Liberation Serif"; text-align: justify } p { margin: 0 } .full { text-align-last: justify } h2 { font-size: 16px; margin: 0 0 6px }</style>
    <h2>Notes on breaking lines</h2><p>${take(2, 3)}</p><p>${take(5, 2)}</p><p>${pool[0]} ${pool[1].replace("look the same.", "look the same on paper.")}</p><p>${take(9, 2)}</p>
    <p class="full">${pool[7]} ${pool[8].replace("belongs.", "belongs on the page that is filled in.")}</p><p data-maybe>${take(11, 4)}</p><p>${pool[15]}</p>`,
  // 段の間が狭い2段組み（1em）：柱、見出し、字下げだけで分かれる段落、箇条書き、ページ番号
  "narrow-en": `<style>body { font: 11px/1.25 "Liberation Serif"; text-align: justify; padding: 56px 64px; width: 666px } .hd { display: flex; justify-content: space-between; font-size: 9px; border-bottom: 1px solid #000; margin-bottom: 10px }
    .cols { columns: 2; column-gap: 11px; height: 470px; column-fill: auto } h2 { font-size: 12px; margin: 10px 0 4px; text-align: left } h2:first-child { margin-top: 0 } p { margin: 0; text-indent: 1.2em } h2 + p { text-indent: 0 }
    ul { margin: 4px 0; padding-left: 1.4em; list-style: none } li { text-indent: -0.9em; margin: 0 } .pn { text-align: center; text-indent: 0; margin-top: 14px }</style>
    <div class="hd"><span data-p>Journal of Document Engineering</span><span data-p>Vol. 12, No. 3</span></div>
    <div class="cols"><h2>1. Overview</h2><p>${take(0, 4)}</p><p>${take(4, 3)}</p><p>${take(7, 5)}</p><h2>2. What a reader sees</h2><p>${take(12, 3)}</p>
    <ul><li>• ${pool[3]}</li><li>• ${pool[4]}</li><li>• ${pool[5]}</li></ul><p>${take(15, 4)}</p><p>${take(3, 4)}</p><h2>3. Method</h2><p>${take(8, 5)}</p><p>${take(13, 4)}</p><p>${take(1, 3)}</p></div>
    <p class="pn">214</p>`,
  // 罫線の表：折り返すマス（見出しも）、右寄せの数字、表の題
  "grid-en": `<style>body { font: 11px/1.3 "Liberation Sans" } table { border-collapse: collapse; width: 100% } th, td { border: 1px solid #000; padding: 2px 4px; vertical-align: top; text-align: left } th { background: #eee }
    td.n { text-align: right } .cap { font-weight: bold; margin: 0 0 4px } p { margin: 0 0 10px }</style>
    <p>${take(7, 2)}</p><p class="cap">Table 2. Cover by type of contract and by the age of the insured person</p>
    <table><tr><th>Contract</th><th>Age of the insured person at signing</th><th>Amount of credit</th><th>Events that are covered</th><th>Premium per month</th></tr>
    <tr><td>Standard cover for a single borrower</td><td>Under 61</td><td>Up to 21,500 euros</td><td>Death, and total and irreversible loss of autonomy</td><td class="n">12.40</td></tr>
    <tr><td>Standard cover for a single borrower</td><td>Under 61</td><td>More than 21,500 euros</td><td>Death, total and irreversible loss of autonomy, and temporary incapacity for work lasting more than ninety days</td><td class="n">19.85</td></tr>
    <tr><td>Senior cover</td><td>61 to 64</td><td>Any amount</td><td>Death, and total and irreversible loss of autonomy</td><td class="n">27.10</td></tr>
    <tr><td>Senior cover with a reduced benefit</td><td>65 to 74</td><td>Any amount</td><td>Death</td><td class="n">31.00</td></tr></table>
    <p style="margin-top: 10px">${take(10, 2)}</p>`,
  // 右から左の文字（数字と英字が混ざる）
  "rtl-ar": `<style>body { font: 16px/1.7 "DejaVu Sans" } h1 { font-size: 22px; margin: 0 0 10px } p { margin: 0 0 12px }</style>
    <h1>${ar.h}</h1><p>${ar.a}</p><p>${ar.b} ${ar.c}</p><p>${ar.d}</p><p>${ar.c} ${ar.a}</p>`,
  "rtl-he": `<style>body { font: 16px/1.7 "DejaVu Sans" } h1 { font-size: 22px; margin: 0 0 10px } p { margin: 0 0 12px }</style>
    <h1>${he.h}</h1><p>${he.a}</p><p>${he.b} ${he.c}</p><p>${he.d}</p><p>${he.c} ${he.a}</p>`,
  // 右から左の組みの中の、読む順の難しい並び：続けて並ぶ括弧・日付・時刻・割合・金額、英語の語と数（"Windows 10"）、
  // URL とメールアドレス（左から右の字のほうが多い行）、番号つきの項目（ぶら下げ）、左から右の段落、字下げした
  // 両端ぞろえの段落、罫線の表（数だけ・英字だけのマス）
  "rtl-mix-he": mixed(mixHe),
  "rtl-mix-ar": mixed(mixAr),
  // 日本語の手紙：右寄せ・中央寄せの1行、字下げの本文、記と箇条書き
  "letter-ja": `<style>body { font: 14px/1.8 "IPAPGothic" } p { margin: 0 } .r { text-align: right } .c { text-align: center; font-size: 18px; margin: 14px 0 } .b { text-indent: 1em; text-align: justify }
    .k { text-align: center; margin: 10px 0 } ul { list-style: none; padding-left: 2em; margin: 0 } li { padding-left: 3em; text-indent: -3em }</style>
    <p class="r">2026年12月5日</p><p>株式会社サンプル商事</p><p>営業部　山田太郎 様</p><p class="r">株式会社テスト工業</p><p class="r">総務部　佐藤花子</p>
    <p class="c">新製品説明会のご案内</p>
    <p class="b">拝啓　師走の候、貴社ますますご清栄のこととお慶び申し上げます。平素は格別のご高配を賜り、厚く御礼申し上げます。</p>
    <p class="b">さて、このたび弊社では、新製品の説明会を下記のとおり開催する運びとなりました。ご多用中のところ誠に恐縮ではございますが、ぜひご出席くださいますようお願い申し上げます。なお、会場の都合により、ご出席いただける人数を事前にお知らせください。</p>
    <p class="r">敬具</p><p class="k">記</p>
    <ul><li>日時　2026年12月20日（日）14時から16時まで</li><li>場所　弊社本社ビル3階　大会議室（東京都千代田区）。お車でお越しの方は、地下の駐車場をご利用いただけます。</li><li>内容　新製品の概要のご説明、質疑応答、ならびに実機の展示</li></ul>
    <p class="r">以上</p>`,
});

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
    return { tag: block.tagName.toLowerCase(), lines: lines.map((l) => l.text.replace(/\s+/g, " ").trim()).filter((t) => t), ...(block.hasAttribute("data-maybe") ? { prev: "maybe" } : {}) };
  });
}

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 794, height: 1123 } });
await page.emulateMedia({ media: "print" });
const only = process.argv.slice(2);
for (const [name, body] of Object.entries(docs)) {
  if (only.length && !only.includes(name)) continue;
  const lang = /-(ja|ar|he)$/.exec(name)?.[1] ?? "en";
  const dir = lang === "ar" || lang === "he" ? "rtl" : "ltr";
  await page.setContent(`<!doctype html><html lang="${lang}" dir="${dir}"><head><meta charset="utf-8"><style>${PAGE}</style></head><body>${body}</body></html>`);
  await page.evaluate(() => document.fonts.ready);
  const paragraphs = await page.evaluate(measure);
  await page.pdf({ path: `${name}.pdf`, tagged: true, preferCSSPageSize: true, printBackground: false });
  writeFileSync(`${name}.json`, `${JSON.stringify({ paragraphs }, null, 1)}\n`);
  console.log(`${name}: ${paragraphs.length} paragraphs, ${paragraphs.reduce((n, p) => n + p.lines.length, 0)} lines`);
}
await browser.close();
