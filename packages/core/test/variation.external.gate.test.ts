// 可変フォントの読み取り（src/font/variation.ts と outline.ts の trueTypeGlyphOutline の軸の位置）を、fontTools
// （独立した実装。font_dump.py --var）と突き合わせる。gate でだけ走る。同梱する書体（scripts/fonts.mts）の可変フォントの
// それぞれで、軸の端と途中の3つの位置の、はじめの 600 字形の輪郭（描かれる位置）と送り幅が同じであること。
// 数は 1000 倍した整数で比べ、続く2次曲線の間の中点の丸め（1/1000 単位）だけは違ってよい。
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseSfnt, trueTypeGlyphOutline, variationAxes, type Sfnt } from "../src";
import { fontsDir } from "./helpers/corpus";
import { fontToolsDump } from "./helpers/font-compare";

const num = (v: number) => {
  const s = v * 1000;
  const f = Math.floor(s);
  const d = s - f;
  const r = d > 0.5 ? f + 1 : d < 0.5 ? f : f % 2 === 0 ? f : f + 1;
  return String(r === 0 ? 0 : r);
};

function lines(sfnt: Sfnt, location: Record<string, number>): string[] {
  const out: string[] = [];
  for (let gid = 0; gid < Math.min(sfnt.numGlyphs, 600); gid++) {
    const g = trueTypeGlyphOutline(sfnt, gid, location);
    const ops = g.path.map((s) => (s.op === "move" ? `M ${num(s.x)} ${num(s.y)}` : s.op === "line" ? `L ${num(s.x)} ${num(s.y)}` : s.op === "quad" ? `Q ${[s.x1, s.y1, s.x, s.y].map(num).join(" ")}` : `C ${[s.x1, s.y1, s.x2, s.y2, s.x, s.y].map(num).join(" ")}`));
    out.push(`${gid}:${num(g.advance)}:${ops.join(" ")}`);
  }
  return out;
}

/** 同じか（数は 1 まで違ってよい） */
function same(a: string, b: string): boolean {
  const x = a.split(/[: ]/);
  const y = b.split(/[: ]/);
  return x.length === y.length && x.every((t, i) => t === y[i] || (/^-?\d+$/.test(t) && /^-?\d+$/.test(y[i]!) && Math.abs(Number(t) - Number(y[i])) <= 1));
}

describe("variable fonts of the bundled typefaces", () => {
  it("draw the outlines and advances fontTools draws at the ends and the middle of their axes", () => {
    const files = readdirSync(fontsDir).flatMap((d) => readdirSync(join(fontsDir, d)).filter((f) => f.endsWith(".ttf")).map((f) => join(fontsDir, d, f)));
    const variable = files.map((path) => ({ path, sfnt: parseSfnt(new Uint8Array(readFileSync(path))) })).filter((f) => variationAxes(f.sfnt).length > 0);
    expect(variable.length).toBeGreaterThan(10);
    const failures: string[] = [];
    let compared = 0;
    // 位置：どの軸も最大・最小・既定と最大の間（軸の値は、どの書体にもある範囲で書かずに、書体ごとに作る）
    for (const at of ["max", "min", "middle"] as const) {
      const locations = new Map(variable.map((f) => [f.path, Object.fromEntries(variationAxes(f.sfnt).map((a) => [a.tag, at === "max" ? a.max : at === "min" ? a.min : Math.round(((a.default + a.max) / 2 + 13.7) * 100) / 100]))]));
      // fontTools は位置ごとに読む（--var は1つの位置）。軸の組が同じ書体をまとめる
      const groups = new Map<string, string[]>();
      for (const f of variable) {
        const spec = Object.entries(locations.get(f.path)!).map(([k, v]) => `${k}=${v}`).join(",");
        (groups.get(spec) ?? groups.set(spec, []).get(spec)!).push(f.path);
      }
      for (const [spec, paths] of groups) {
        const theirs = fontToolsDump(paths, () => "", ["--raw", `--var=${spec}`]);
        for (const path of paths) {
          const f = variable.find((v) => v.path === path)!;
          const ours = lines(f.sfnt, locations.get(path)!);
          const t = theirs.get(path)?.[0]?.varOutlines;
          if (!t) {
            failures.push(`${path} ${spec}: fontTools did not read it`);
            continue;
          }
          const bad = ours.filter((l, i) => !same(l, t[i] ?? ""));
          compared += ours.length;
          if (bad.length > 0 || t.length !== ours.length) failures.push(`${path.slice(fontsDir.length + 1)} ${spec}: ${bad.length} glyphs differ (${bad[0]?.slice(0, 80)})`);
        }
      }
    }
    expect(failures).toEqual([]);
    expect(compared).toBeGreaterThan(10_000);
  }, 1_800_000);
});
