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
});
