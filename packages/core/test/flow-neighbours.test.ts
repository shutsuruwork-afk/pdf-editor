import { describe, expect, it } from "vitest";
import { flowBelow } from "../src/edit/flow";
import { open } from "./helpers/edit";

function carried(content: string): number[] {
  const page = open(content).page(0);
  const flow = flowBelow(page, {
    own: new Set(),
    direction: [1, 0], normal: [0, -1], size: 10, execution: 0,
    start: 100, end: 244, top: -708, bottom: -662, first: null,
  });
  return flow.tiers.flatMap((tier) => tier.graphics);
}

describe("送る図形をまとめる境目", () => {
  it("列から離れる向きにも、隙間がちょうど半ポイントの部品を端まで送る", () => {
    const chain = Array.from({ length: 64 }, (_, i) => `${100 - i * 1.5} 580 1 1 re f`);
    // 最後は x=5.5。その手前の部品との隙間は半ポイントをわずかに超える。
    expect(carried([...chain, "3.99999 580 1 1 re f"].join(" "))).toEqual(chain.map((_, i) => i));
  });

  it("離れた太い欄は上下がそろうと送るが、許容差を超えたら別の欄", () => {
    const first = "110 580 20 12 re f ";
    expect(carried(first + "410 580.5 20 12 re f")).toEqual([0, 1]);
    expect(carried(first + "410 580.50001 20 12 re f")).toEqual([0]);
  });

  it("上下に離れた細い部品も、半ポイントの境目で送るかどうかを決める", () => {
    const first = "100 580 1 1 re f ";
    expect(carried(first + "99 578.5 1 1 re f")).toEqual([0, 1]);
    expect(carried(first + "99 578.49999 1 1 re f")).toEqual([0]);
  });

  it("部品が多いまとまりでも、最初に入った部品とだけつながるものを、同じ境目で送る", () => {
    // 0 は高い箱。その右へ 80 個がつながる。後から調べる最後の1つは、0 とだけ隣り合う
    const many = ["100 500 2 100 re f", ...Array.from({ length: 80 }, (_, i) => `${102.5 + i * 1.5} 599 1 1 re f`)];
    const all = many.map((_, i) => i);
    const sorted = (extra: string) => carried([...many, extra].join(" ")).sort((a, b) => a - b);
    // 左へちょうど半ポイント・それより離れたもの
    expect(sorted("98.5 510 1 1 re f")).toEqual([...all, 81]);
    expect(sorted("98.49999 510 1 1 re f")).toEqual(all);
    // 遠くにあって、上下の端がそろう箱・そろわない箱
    expect(sorted("410 500.5 20 99 re f")).toEqual([...all, 81]);
    expect(sorted("410 500.50001 20 99.49999 re f")).toEqual(all);
    // ページの幅いっぱいの、細い線
    expect(sorted("0 499 600 0.6 re f")).toEqual([...all, 81]);
  });

  it("線が何万本もある図でも、まとまりを作るのに時間をかけすぎない", () => {
    // 列の中の、つながった細かい線 16000 本と、同じ高さで右に離れた、どれともつながらない箱 16000 個。箱ごとに、
    // 入った線の全部と比べると、2億5千万回になる
    const count = 16000;
    const lines = Array.from({ length: count }, (_, i) => `${100 + (i % 240) * 0.6} ${600 - Math.floor(i / 240) * 0.8} 0.4 0.4 re f`);
    const boxes = Array.from({ length: count }, (_, i) => `${300 + (i % 160) * 1.5} ${585 - Math.floor(i / 160) * 0.3} 1 8 re f`);
    const pieces = [...lines, ...boxes];
    const page = open(pieces.join(" ")).page(0);
    const origin = { own: new Set<number>(), direction: [1, 0], normal: [0, -1], size: 10, execution: 0, start: 100, end: 244, top: -708, bottom: -662, first: null } as const;
    flowBelow(page, { ...origin, bottom: -20 });
    const started = performance.now();
    expect(flowBelow(page, origin).tiers.flatMap((tier) => tier.graphics)).toHaveLength(count);
    // 測ると 0.1 秒（全員と比べる作りでは 6.6 秒）
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
