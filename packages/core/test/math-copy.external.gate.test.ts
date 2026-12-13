// 独立した描画（pdftoppm -f 2 -l 2 -r 84）を見て決めた範囲。式番号・句点・隣の本文は含めない。
// 紙面から書き起こした期待式は本文ごと再配布せず、候補の記法にした UTF-8 の SHA-256 だけを記録する。
// 失敗時も実文書の文字を出さず、着目した構造と範囲を示す。実装の出力で更新する表ではない。
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { copyMath, DocumentEditor, PdfDocument, type MathCaution } from "../src";
import { documentsDir } from "./helpers/corpus";

type Sample = [number, number, number, number, string, string, MathCaution?];
const papers: Record<string, Sample[]> = {
  "d868fde8c36f": [
    [505, 90, 600, 110, "絶対値と添字", "8fc2c9709724aa10c2c49b100da281575ded5d1672f1c347dfa07c1cda6ea38c"],
    [160, 163, 534, 192, "括弧に掛かる平方と等号の両辺", "7a89d0de5c85cbe2af8702b1e1a971067f12f63feadc7ddd7f41ffd1845938a5"],
    [270, 622, 417, 661, "絶対値・分母・根号をまとめた不等式", "5015348852047fd30063c2e2d1fbffaa52a3a9f733db192c7cfa510c025aae3e"],
    [244, 663, 333, 682, "平方される括弧と不等号", "658c74d449c44b89093b1345376ef1962663d1f9d6b9b9412afffd953be19b0a"],
    [299, 710, 370, 725, "添字と2桁の整数", "0158844d0509dbbc92ae2888508cd7441f3585f14ff3deb2b034e32672aaa359"],
  ],
  "4b175a9ba7b1": [
    [300, 115, 424, 140, "二つの添字と係数取り出し", "c6cafd5f2cd4952e1c79422d8cb887c22f7b2ae29e7f3fabcabc14db9b14a6aa"],
    [300, 327, 432, 352, "順序対の積", "b30a824ed83022e84cc4fe7cd145101dc4a9c3496c9b6ee081dae463c89be995"],
    [320, 373, 402, 394, "筆記体の字と半直積の向き", "d1179b4da23a178a9dbcac97e55ba6a10a3c0fa6fefc9428d8adf07593ede65a"],
    [272, 455, 446, 500, "逆写像の微分を含む順序対", "ba1a51112af50804eaa6645b8fddc390096bf5a8daebdb8444f6e615de4307e4"],
    [297, 508, 424, 553, "固有の演算子名、確認を促す", "a5f372c194ad21b537f6e6de8883b84b618c49bd5c9ac395c48044b68511cdd1", "notation"],
    [264, 578, 456, 622, "順序対の後半の合成関数", "5d21a1dc05a8d2a79618c66ee61f541491528d4003c2c2b534552d1a3b0b0466"],
    [166, 761, 557, 789, "三つ組と偶奇の添字", "4adb3405af1826be04fc05d2b1d817369876b7caa0874a196d9d5a8abe17319b"],
    [281, 802, 440, 844, "横線の右端を切る", "1c4ff1657d009762b7c488e5e3276806ccbb51fd56e4be119c1287d50f7b06f9", "edge"],
    [281, 802, 441, 844, "1ピクセル広げた場合", "1c4ff1657d009762b7c488e5e3276806ccbb51fd56e4be119c1287d50f7b06f9"],
  ],
  "0ad31fffc534": [
    [220, 471, 474, 513, "ローマン体の添字と高階微分と省略", "16f23ecab4116ad9d3421b0dac4cf96ea7a3ea43b5f2a881b417d0f65abd7035"],
    [112, 851, 230, 896, "積分の末尾の1字を切る", "fb079a559bfa48da80f6a19ed8d2d5de4f061b394c4e94f03f9444ce9b7a56e7", "edge"],
    [112, 851, 233, 896, "3ピクセル広げた場合", "12b5129a6bd9b2a93a3a936d45faf175bc56d942c861d4ff158a057ce8a3b506"],
  ],
  "d06b1d747a38": [
    [212, 149, 246, 167, "黒板太字と根号", "25a66fed1a8aeffcb2e4f04fc23ccd379086547d0808a99d5fcc149bb644fc46"],
    [227, 516, 294, 536, "三角関数の平方と引数", "0e3f0286cce9a5d223bc27e85693ed6a4dc2fe393c09ae76ea3ac3ce8de06e40"],
    [147, 719, 177, 739, "左の根号付き分数", "b8eca04647d6180961c48cfb01e390cf082cb2f7c9196167175c8f92b41a2013"],
    [203, 719, 237, 739, "右の根号付き分数", "75036466dbd24e0d28b703ce5bef6e282f02cad6f50c2e0434df629371b1556d"],
  ],
  "17c921126dd9": [
    [157, 81, 203, 97, "掛け算の繰り返し", "8a4358949e20274a99cf1d7e31cc7e444c18f65c1ed9326ec8735993c3822e54"],
  ],
};

describe("論文の数式（コーパスの arXiv 5文書、各2ページ目）", () => {
  for (const [code, samples] of Object.entries(papers)) {
    it(code + "：" + samples.length + " 選択、別の読み方・保存への影響も確かめる", () => {
      const source = readFileSync(join(documentsDir, "arxiv-" + code + ".pdf"));
      const doc = PdfDocument.load(new Uint8Array(source));
      const editor = new DocumentEditor(doc);
      const bytes = () => doc.rewrite({ randomBytes: (n: number) => new Uint8Array(n) });
      const before = bytes();
      const top = editor.page(1).bounds[3];
      const scale = 72 / 84;
      for (const [x, y, x2, y2, label, digest, caution] of samples) {
        const result = copyMath(editor, 1, { kind: "box", box: [x * scale, top - y2 * scale, x2 * scale, top - y * scale] });
        if (result.status === "unavailable") throw new Error(label + ": " + result.reason);
        expect(createHash("sha256").update(result.latex).digest("hex"), label).toBe(digest);
        if (caution) {
          expect(result.status, label).toBe("review");
          expect(result.cautions, label).toContain(caution);
        }
      }
      expect(Buffer.compare(before, bytes())).toBe(0);
      expect(editor.canUndo || editor.canRedo).toBe(false);
    }, 30_000);
  }
});

// 斜体・太字の見出しや欄の説明。文言や行番号を固定せず、本文から英単語の並ぶ行だけを負例にする。
describe("普通の文の選択を数式にしない", () => {
  for (const file of ["arxiv-4b175a9ba7b1", "arxiv-d781df03e4df", "irs-396ffad25baa"]) {
    it(file, () => {
      const editor = new DocumentEditor(PdfDocument.load(new Uint8Array(readFileSync(join(documentsDir, file + ".pdf")))));
      const page = editor.page(0);
      let count = 0;
      for (const [line, part] of page.lines.entries()) {
        const anchor = { line, index: 0 }, focus = { line, index: part.elements.length };
        const text = page.textBetween(anchor, focus);
        if (!/^[A-Za-z ‘“’”"':,;.!?-]{12,180}$/.test(text.trim()) || !/[a-z]{4,}/.test(text) || text.trim().split(/\s+/).length < 3) continue;
        count++;
        expect(copyMath(editor, 0, { kind: "text", anchor, focus }).status, "行 " + line).toBe("unavailable");
        expect(page.textBetween(anchor, focus)).toBe(text);
      }
      expect(count).toBeGreaterThan(4);
    }, 20_000);
  }
});
