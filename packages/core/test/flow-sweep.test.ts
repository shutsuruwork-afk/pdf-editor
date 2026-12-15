// 追い出す組を拾う順序：後ろの部品で届く範囲が広がれば、先に見送った部品にも戻る。
import { describe, expect, it } from "vitest";
import { flowBelow } from "../src/edit/flow";
import { open } from "./helpers/edit";

function units(content: string) {
  const page = open(content).page(0);
  return flowBelow(page, {
    own: new Set(), direction: [1, 0], normal: [0, -1], size: 10, execution: 0,
    start: 100, end: 244, top: -708, bottom: -662, first: null,
  }).tiers;
}

describe("後ろに送る部分を上下の順に拾う", () => {
  it("あとからつながった部品を通って、見送った部品からさらに先へ届く", () => {
    // 左の 0 と右の 1 は離れている。半ポイント下の 2 が両方をつなぐ。
    // 0 から 3・4、広がった列の続きに、離れた次の組 5 がある。
    const tiers = units("97 600 1 1 re f 100 600 1 1 re f 98.5 598.5 1 1 re f 96 598.5 1 1 re f 94.5 597 1 1 re f 95 520 1 1 re f");
    expect(tiers.flatMap((t) => t.graphics)).toEqual([1, 2, 0, 3, 4, 5]);
    expect(tiers.flatMap((t) => t.cells)).toHaveLength(2);
  });

  it("ちょうど半ポイントをつなぎ、上下に離れた組は順に分ける", () => {
    const chain = "110 600 5 2 re f 115.5 597.5 1 2 re f 117 595 1 2 re f 118.5 592.5 1 2 re f";
    const rows = Array.from({ length: 20 }, (_, i) => `110 ${560 - i * 3} 1 1 re f`);
    const tiers = units([chain, ...rows].join(" "));
    expect(tiers.flatMap((t) => t.graphics)).toEqual(Array.from({ length: 24 }, (_, i) => i));
    expect(tiers.flatMap((t) => t.cells)).toHaveLength(21);
  });

  it("図形の間にある文字も送る", () => {
    const tiers = units("BT /F2 10 Tf 120 600 Td (text) Tj 0 -14 Td (text) Tj ET 100 630 1 1 re f 120 560 1 1 re f 95 559 24 1 re f");
    expect(tiers.flatMap((t) => t.graphics)).toEqual([0, 1, 2]);
    expect(tiers.flatMap((t) => t.lines)).toEqual([0, 1]);
  });

  it("伸ばす辺があるときも、動く部分を伸ばす辺と取り違えない", () => {
    const tiers = units("0.5 w 110 705 m 110 610 l S 115 625 1 1 re f 115 595 1 1 re f");
    expect(tiers.flatMap((t) => t.graphics)).toEqual([1, 2]);
    expect(tiers.flatMap((t) => t.stretched)).toEqual([{ shape: 0, level: -704.75 }]);
  });
});
