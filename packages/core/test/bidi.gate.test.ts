// 双方向の文字の表（src/text/data/bidi.ts）が、固定した版の Unicode の元データから scripts/bidi-data.ts で作ったものと
// 同じで、規則（src/text/bidi.ts）が Unicode の適合テストの全件（BidiTest.txt・BidiCharacterTest.txt）に合うこと。
// 逆（見える順 → 読む順）は、適合テストの見える順から読む順を求め、規則どおりに並べ直すと元の見える順になること。
// 元データは scripts/corpus.sh が取る。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CLASSES, generate, sourceDir } from "../scripts/bidi-data";
import { bidiClass, bidiLevels, bidiMirror, readingOrder, visualOrder } from "../src/text/bidi";

const dataFile = fileURLToPath(new URL("../src/text/data/bidi.ts", import.meta.url));
const source = (name: string) => readFileSync(join(sourceDir(), name), "utf8");

describe("bidi data", () => {
  it("is what scripts/bidi-data.ts makes from the pinned sources", () => {
    expect(readFileSync(dataFile, "utf8") === generate(sourceDir())).toBe(true);
  });
});

describe("bidi algorithm", () => {
  it("resolves the levels and the order of every case of BidiTest.txt", () => {
    const index = new Map<string, number>(CLASSES.map((c, i) => [c, i]));
    let levels: number[] = [];
    let reorder: number[] = [];
    let cases = 0;
    const wrong: string[] = [];
    source("BidiTest.txt")
      .split("\n")
      .forEach((line, n) => {
        const body = line.replace(/#.*$/u, "").trim();
        if (body === "") return;
        if (body.startsWith("@Levels:")) levels = body.slice(8).trim().split(/\s+/u).map((v) => (v === "x" ? -1 : Number(v)));
        else if (body.startsWith("@Reorder:")) reorder = body.slice(9).trim() === "" ? [] : body.slice(9).trim().split(/\s+/u).map(Number);
        else if (!body.startsWith("@")) {
          const [input, bits] = body.split(";") as [string, string];
          const classes = input.trim().split(/\s+/u).map((c) => {
            const i = index.get(c);
            if (i === undefined) throw new Error(`BidiTest.txt:${n + 1}: class ${c}`);
            return i;
          });
          const set = parseInt(bits.trim(), 16);
          for (const [bit, base] of [[1, "auto"], [2, 0], [4, 1]] as const) {
            if (!(set & bit)) continue;
            cases++;
            const got = bidiLevels(classes, base).levels;
            if (got.join(" ") !== levels.join(" ") || visualOrder(got).join(" ") !== reorder.join(" ")) {
              if (wrong.length < 10) wrong.push(`${n + 1}: ${input.trim()} (${base}): levels ${got.join(" ")} / ${levels.join(" ")}, order ${visualOrder(got).join(" ")} / ${reorder.join(" ")}`);
            }
          }
        }
      });
    expect(wrong).toEqual([]);
    expect(cases).toBe(770_241);
  }, 120_000);

  const characterCases = () => {
    const out: { line: number; codes: number[]; base: 0 | 1 | "auto"; paragraph: number; levels: number[]; order: number[] }[] = [];
    source("BidiCharacterTest.txt")
      .split("\n")
      .forEach((line, n) => {
        const body = line.replace(/#.*$/u, "").trim();
        if (body === "") return;
        const f = body.split(";");
        if (f.length !== 5) throw new Error(`BidiCharacterTest.txt:${n + 1}: ${line}`);
        out.push({
          line: n + 1,
          codes: f[0]!.trim().split(/\s+/u).map((h) => parseInt(h, 16)),
          base: f[1] === "2" ? "auto" : f[1] === "1" ? 1 : 0,
          paragraph: Number(f[2]),
          levels: f[3]!.trim().split(/\s+/u).map((v) => (v === "x" ? -1 : Number(v))),
          order: f[4]!.trim() === "" ? [] : f[4]!.trim().split(/\s+/u).map(Number),
        });
      });
    return out;
  };

  it("resolves the levels and the order of every case of BidiCharacterTest.txt", () => {
    const cases = characterCases();
    const wrong: string[] = [];
    for (const c of cases) {
      const got = bidiLevels(c.codes.map(bidiClass), c.base, c.codes);
      if (got.base !== c.paragraph || got.levels.join(" ") !== c.levels.join(" ") || visualOrder(got.levels).join(" ") !== c.order.join(" ")) {
        if (wrong.length < 10) wrong.push(`${c.line}: base ${got.base} / ${c.paragraph}, levels ${got.levels.join(" ")} / ${c.levels.join(" ")}`);
      }
    }
    expect(wrong).toEqual([]);
    expect(cases.length).toBe(91_707);
  }, 120_000);

  it("finds, for what is seen in every case of BidiCharacterTest.txt, a reading order that is displayed as seen", () => {
    // 見える順の字の列（適合テストの並べた結果。取り除かれる字は入らない）から読む順を求める。shaped は、奇数の水準の
    // 鏡に映る字を、見える形のコードポイントにしたもの（L4 を字形でなくコードポイントに当てはめた文書）
    const cases = characterCases();
    const counts = { cases: 0, verified: 0, same: 0, shapedVerified: 0, shapedSame: 0 };
    for (const c of cases) {
      if (c.order.length === 0) continue;
      const base = c.paragraph as 0 | 1;
      const seen = c.order.map((i) => c.codes[i]!);
      const classes = seen.map(bidiClass);
      counts.cases++;
      const plain = readingOrder(classes, seen, base);
      if (plain.verified) counts.verified++;
      if (plain.order.map((v) => c.order[v]).join(" ") === c.order.slice().sort((a, b) => a - b).join(" ")) counts.same++;
      const shapes = c.order.map((i) => (c.levels[i]! & 1 ? (bidiMirror(c.codes[i]!) ?? c.codes[i]!) : c.codes[i]!));
      const shaped = readingOrder(classes, shapes, base, true);
      if (shaped.verified) counts.shapedVerified++;
      if (shaped.order.map((v) => c.order[v]).join(" ") === c.order.slice().sort((a, b) => a - b).join(" ")) counts.shapedSame++;
      // 確かめたと言うなら、規則どおりに並べ直すと見える順になる（ここで独立に確かめ直す）
      for (const [r, codes, mirrored] of [[plain, seen, false], [shaped, shapes, true]] as const) {
        if (!r.verified) continue;
        const logical = r.order.map((v) => (mirrored && r.levels[v]! & 1 ? (bidiMirror(codes[v]!) ?? codes[v]!) : codes[v]!));
        const levels = bidiLevels(r.order.map((v) => inlineClass(classes[v]!)), base, logical).levels;
        expect(visualOrder(levels).map((k) => r.order[k]), `line ${c.line}`).toEqual(seen.map((_, k) => k));
      }
    }
    // 確かめられない・元の読む順と違うのは、見えない制御（上書き・埋め込み）で並べた例と、見える並びからは決まらない例
    // （右から左の行の中の「(a)(b)」と「(b()a)」、左から右の行の頭の「עברית 12」と「12 עברית」など）
    expect(counts).toEqual({ cases: 91_707, verified: 91_395, same: 87_672, shapedVerified: 91_613, shapedSame: 86_224 });
  }, 120_000);
});

/** readingOrder と同じ：見えない制御は向きのない字、区切りは空白として扱う */
function inlineClass(t: number): number {
  const name = CLASSES[t]!;
  if (name === "B" || name === "S") return CLASSES.indexOf("WS");
  if (["BN", "LRE", "LRO", "RLE", "RLO", "PDF", "LRI", "RLI", "FSI", "PDI"].includes(name)) return CLASSES.indexOf("ON");
  return t;
}
