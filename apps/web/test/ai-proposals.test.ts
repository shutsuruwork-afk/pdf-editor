// つないだ AI の提案の帳面（EditSession.propose。docs/tab-bridge.md「提案」）：文書は変えず、当たる所を版ごとに探し直し、
// 帳面から外した提案の行方（反映・捨てた・取り下げた）を AI に返せる。反映そのもの（worker の aiEdit）は tab-bridge.gate
import { expect, it } from "vitest";
import { PdfDocument } from "@pdf-editor/core";
import { EditSession } from "../src/edit/session";
import { makePdf } from "./helpers/app";

function open() {
  return new EditSession(PdfDocument.load(makePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    { dict: "", stream: "BT /F1 14 Tf 20 150 Td (Hello World) Tj ET BT /F1 14 Tf 20 100 Td (Quick brown fox) Tj ET" },
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ])));
}

it("lists a request without touching the document, and places each edit on the current text", () => {
  const s = open();
  const put = s.propose("Agent", [{ page: 0, find: "brown", replace: "red" }, { page: 0, find: "red fox", replace: "red cat" }]);
  expect(put).toEqual({ request: 1, ids: [1, 2] });
  const snap = s.getSnapshot();
  expect(snap.revision).toBe(0);
  expect(snap.dirty).toBeFalsy();
  expect(snap.canUndo).toBeFalsy();
  // 2つめは1つめを当てた後の字に当たる：今の字では場所がない
  expect(snap.proposals!.map((p) => [p.kind === "text" ? p.find : p.field, p.by, !!p.at])).toEqual([["brown", "Agent", true], ["red fox", "Agent", false]]);
  expect(s.proposalStates([1, 2])).toEqual(["pending", "pending"]);
});

it("refuses the whole request when one edit is missing or ambiguous", () => {
  const s = open();
  expect(s.propose("Agent", [{ page: 0, find: "Hello", replace: "Hi" }, { page: 0, find: "nowhere", replace: "x" }])).toEqual({ refused: { index: 1, code: "missing" } });
  expect(s.propose("Agent", [{ page: 0, find: "o", replace: "0" }])).toEqual({ refused: { index: 0, code: "ambiguous", count: 4 } });
  expect(s.propose("Agent", [{ page: 3, find: "Hello", replace: "Hi" }])).toEqual({ refused: { index: 0, code: "page" } });
  expect(s.getSnapshot().proposals).toBeUndefined();
});

it("remembers what happened to each proposal once it leaves the list", () => {
  const s = open();
  s.propose("Agent", [{ page: 0, find: "Hello", replace: "Hi" }, { page: 0, find: "World", replace: "There" }, { page: 0, find: "fox", replace: "cat" }]);
  s.dropProposals([1], "applied");
  s.dropProposals([2], "dropped");
  expect(s.proposalStates([1, 2, 3])).toEqual(["applied", "dropped", "pending"]);
  s.dropProposals(s.pendingOf(1), "withdrawn");
  expect(s.proposalStates([1, 2, 3])).toEqual(["applied", "dropped", "withdrawn"]);
  expect(s.getSnapshot().proposals).toBeUndefined();
  // 外したものを、もう1度外しても行方は変わらない
  s.dropProposals([1], "dropped");
  expect(s.proposalStates([1])).toEqual(["applied"]);
});

// 直接編集でも、注意の要る直しは提案に回す（設計 §6）：worker の aiEdit は、直した後の注意を見て、やり直しにも残さずに
// 戻し、提案に載せる。ここでは、その2つの口（aiCaution・aiRetract）を確かめる
it("tells when a direct edit needs care, and takes it back without leaving it to redo", () => {
  // Courier 10pt の4行の段落。"eeee" の下線は、1行目だけが見える切り抜きの中：送ると見えなくなるので、元の所に残る
  const lines = ["aaaa bbbb cccc dddd eeee", "ffff gggg hhhh iiiiiii", "kkkk llll mmmm nnnn oo", "pppppp qqqq."];
  const s = new EditSession(PdfDocument.load(makePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F2 5 0 R >> >> >>",
    { dict: "", stream: `BT /F2 10 Tf 100 700 Td ${lines.map((l, i) => `${i ? "0 -12 Td " : ""}(${l}) Tj`).join(" ")} ET 90 690 200 22 re W n 0.5 w 220 698.5 m 244 698.5 l S` },
    "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>",
  ])));
  const text = () => s.pageText(0);
  const before = text();
  // 注意のない直し
  expect(s.aiReplace(0, "pppppp", "rrrrrr")).toEqual({ status: "sent" });
  expect(s.aiCaution()).toBeNull();
  // 字を入れ替えただけ：組み直しは何もしていない
  expect(s.aiEffect()).toBeNull();
  // 下線の語を次の行へ送る直し：注意（動かせない飾りを残した）
  expect(s.aiReplace(0, "bbbb", "xxxbbbb")).toEqual({ status: "sent" });
  expect(s.aiCaution()).toContain("動かせない");
  expect(s.aiEffect()).toMatchObject({ decorationsLeft: 1 });
  const revision = s.getSnapshot().revision;
  expect(s.aiRetract(true)).toBe(true);
  expect(s.getSnapshot().revision).toBeGreaterThan(revision);
  expect(s.aiCaution()).toBeNull();
  // 注意の要る直しだけが戻り、やり直しには残らない。前の直しは「元に戻す」で戻る
  expect(s.getSnapshot()).toMatchObject({ canRedo: false, canUndo: true, dirty: true, notice: null });
  expect(text()).toBe(before.replace("pppppp", "rrrrrr"));
  s.undo();
  expect(text()).toBe(before);
  expect(s.getSnapshot().canUndo).toBe(false);
});

// 行の終わりで語を切ったハイフン（core が、つないだ語がページのほかの所にないので残したもの）：AI は、ハイフンのない語でも
// ハイフンのある語でも探せる（論文の「funda-mental」を「fundamental」で）
it("finds a word split by a hyphen at the end of a line, with or without the hyphen", () => {
  const lines = ["The theory isolates funda-", "mental losses in bends and", "rings of many kinds here."];
  const s = new EditSession(PdfDocument.load(makePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F2 5 0 R >> >> >>",
    { dict: "", stream: `BT /F2 10 Tf 100 700 Td ${lines.map((l, i) => `${i ? "0 -12 Td " : ""}(${l}) Tj`).join(" ")} ET` },
    "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>",
  ])));
  expect(s.pageText(0)).toContain("funda-mental");
  expect(s.propose("Agent", [{ page: 0, find: "fundamental losses", replace: "basic losses" }, { page: 0, find: "funda-mental", replace: "x" }]))
    .toEqual({ refused: { index: 1, code: "missing" } });
  expect(s.propose("Agent", [{ page: 0, find: "funda-mental", replace: "basic" }])).toMatchObject({ request: 1 });
  expect(s.getSnapshot().proposals!.map((p) => !!p.at)).toEqual([true]);
  expect(s.aiReplace(0, "fundamental", "basic")).toEqual({ status: "sent" });
  expect(s.pageText(0)).toContain("isolates basic losses");
  // 直した後は、もうない
  expect(s.aiReplace(0, "fundamental", "x")).toEqual({ status: "missing" });
});

// 直しの結果に、組み直しが何をしたかを返す（設計 §6「どの答えにも差分と注意を」）：段落に行を足し、下の段落を送った
it("tells what the reflow did: lines added to the paragraph and how far the rest was pushed down", () => {
  const lines = ["aaaa bbbb cccc dddd eeee", "ffff gggg hhhh iiiiiii", "kkkk llll mmmm nnnn oo", "pppppp qqqq."];
  const s = new EditSession(PdfDocument.load(makePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F2 5 0 R >> >> >>",
    { dict: "", stream: `BT /F2 10 Tf 100 700 Td ${lines.map((l, i) => `${i ? "0 -12 Td " : ""}(${l}) Tj`).join(" ")} ET BT /F2 10 Tf 100 640 Td (Next paragraph here.) Tj ET` },
    "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>",
  ])));
  expect(s.aiReplace(0, "qqqq.", `qqqq. ${"zzzz ".repeat(5)}end.`)).toEqual({ status: "sent" });
  expect(s.aiEffect()).toMatchObject({ linesAdded: 1, pushedDown: 12 });
});

it("leaves a ligature the AI did not touch as it is, even when the font has no f or i of its own", () => {
  // 書体の字は、a〜e・空白と、合字「ﬁ」（番号 2）だけ
  const open = () => new EditSession(PdfDocument.load(makePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    { dict: "", stream: "BT /F1 14 Tf 20 150 Td (bad \\002d ace) Tj ET" },
    "<< /Type /Font /Subtype /Type1 /BaseFont /Lig /FirstChar 0 /LastChar 101 /Widths [" + Array(102).fill(500).join(" ") + "] /Encoding << /Differences [0 /.notdef /.notdef /fi " + Array(29).fill("/.notdef").join(" ") + " /space " + Array(64).fill("/.notdef").join(" ") + " /a /b /c /d /e] >> >>",
  ])));
  const raw = (s: EditSession) => s.page(0)!.fullText().text;
  // 合字の前・後ろ・合字の途中（fid → fi：合字は残り、d だけが消える）・前と後ろの両方
  for (const [find, replace, want] of [["bad fid", "bed fid", "bed ﬁd ace"], ["fid ace", "fid dace", "bad ﬁd dace"], ["fid", "fi", "bad ﬁ ace"], ["bad fid ace", "dab fid cab", "dab ﬁd cab"]] as const) {
    const s = open();
    expect(raw(s)).toBe("bad ﬁd ace");
    expect(s.pageText(0)).toBe("bad fid ace");
    expect(s.aiReplace(0, find, replace)).toEqual({ status: "sent" });
    expect(raw(s)).toBe(want);
    s.undo();
    expect(raw(s)).toBe("bad ﬁd ace");
  }
  // 変えない直しは、合字を開いた字で書いてあっても、変えない
  const s = open();
  expect(s.aiReplace(0, "bad fid", "bad fid")).toEqual({ status: "same" });
  expect(s.getSnapshot().dirty).toBeFalsy();
});
