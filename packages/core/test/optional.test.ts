// 任意コンテンツ（レイヤー。§8.11）：既定の構成で見えるかどうか。
import { describe, expect, it } from "vitest";
import { OptionalContent, PdfDocument, PdfRef } from "../src";
import { PdfBuilder } from "./helpers/build";

/** グループ 10〜13（A〜D）と、objects（番号 → 本体）。config は /OCProperties の /D の中身 */
function open(config: string, objects: Record<number, string> = {}, usage: Record<number, string> = {}) {
  const b = new PdfBuilder();
  b.obj(1, `<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [10 0 R 11 0 R 12 0 R 13 0 R] /D << ${config} >> >> >>`);
  b.obj(2, "<< /Type /Pages /Kids [] /Count 0 >>");
  for (const n of [10, 11, 12, 13]) b.obj(n, `<< /Type /OCG /Name (${"ABCD"[n - 10]}) ${usage[n] ?? ""} >>`);
  for (const [n, body] of Object.entries(objects)) b.obj(Number(n), body);
  b.xrefTable(`<< /Size ${Math.max(13, ...Object.keys(objects).map(Number)) + 1} /Root 1 0 R >>`);
  const doc = PdfDocument.load(b.bytes());
  const oc = new OptionalContent(doc);
  return (n: number) => oc.visible(new PdfRef(n, 0));
}

describe("optional content in the default configuration", () => {
  it("shows every group unless the configuration turns it off", () => {
    const visible = open("/OFF [11 0 R]");
    expect([10, 11, 12, 13].map(visible)).toEqual([true, false, true, true]);
  });

  it("starts from /BaseState /OFF and turns on what /ON lists", () => {
    const visible = open("/BaseState /OFF /ON [12 0 R 13 0 R] /OFF [13 0 R]");
    expect([10, 11, 12, 13].map(visible)).toEqual([false, false, true, false]);
  });

  it("applies the view state of the usage dictionary where /AS asks for it", () => {
    // B は /OFF だが、表示のときは使い道の辞書で ON。C はその逆。D は /AS が挙げていないので、使い道の辞書を見ない
    const visible = open("/OFF [11 0 R] /AS [<< /Event /View /Category [/View] /OCGs [11 0 R 12 0 R] >> << /Event /Print /Category [/Print] /OCGs [13 0 R] >>]", {}, {
      11: "/Usage << /View << /ViewState /ON >> >>",
      12: "/Usage << /View << /ViewState /OFF >> >>",
      13: "/Usage << /View << /ViewState /OFF >> /Print << /PrintState /OFF >> >>",
    });
    expect([10, 11, 12, 13].map(visible)).toEqual([true, true, false, true]);
  });

  it("combines the groups of a membership dictionary by its policy", () => {
    // A・C は表示、B・D は非表示
    const visible = open("/OFF [11 0 R 13 0 R]", {
      20: "<< /Type /OCMD /OCGs [10 0 R 11 0 R] >>",
      21: "<< /Type /OCMD /OCGs [10 0 R 11 0 R] /P /AllOn >>",
      22: "<< /Type /OCMD /OCGs [10 0 R 11 0 R] /P /AnyOff >>",
      23: "<< /Type /OCMD /OCGs [11 0 R 13 0 R] /P /AllOff >>",
      24: "<< /Type /OCMD /OCGs [10 0 R 12 0 R] /P /AnyOff >>",
      25: "<< /Type /OCMD /OCGs 11 0 R >>",
      26: "<< /Type /OCMD /OCGs [] >>",
      27: "<< /Type /OCMD /OCGs [null 11 0 R] /P /AllOn >>",
    });
    expect([20, 21, 22, 23, 24, 25, 26, 27].map(visible)).toEqual([true, false, true, true, false, false, true, false]);
  });

  it("evaluates a visibility expression in place of the policy", () => {
    const visible = open("/OFF [11 0 R 13 0 R]", {
      // A かつ（B でない）
      20: "<< /Type /OCMD /OCGs [11 0 R] /VE [/And 10 0 R [/Not 11 0 R]] >>",
      21: "<< /Type /OCMD /VE [/Or 11 0 R 13 0 R] >>",
      22: "<< /Type /OCMD /VE [/Not [/Or 11 0 R 12 0 R]] >>",
    });
    expect([20, 21, 22].map(visible)).toEqual([true, false, false]);
  });

  it("shows what it cannot make sense of", () => {
    const visible = open("/OFF [11 0 R]", { 20: "<< /Note (not optional content) >>", 21: "42", 22: "<< /Type /OCMD /VE [/Xor 10 0 R] >>" });
    expect([20, 21, 22, 99].map(visible)).toEqual([true, true, true, true]);
    // 任意コンテンツの設定のない文書
    const b = new PdfBuilder();
    b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
    b.obj(2, "<< /Type /Pages /Kids [] /Count 0 >>");
    b.obj(3, "<< /Type /OCG /Name (A) >>");
    b.xrefTable("<< /Size 4 /Root 1 0 R >>");
    expect(new OptionalContent(PdfDocument.load(b.bytes())).visible(new PdfRef(3, 0))).toBe(true);
  });
});
