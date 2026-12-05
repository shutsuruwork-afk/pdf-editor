// 定義済みの CMap の元データ（Adobe の形式。scripts/cmap-data.ts の厳密な読み取り）から、usecmap を辿った
// 対応を作る。実行時の表（src/font/predefined.ts）とは別に組み立てて、突き合わせに使う。
import type { SourceCMap } from "../../scripts/cmap-data";

export interface SourceCode {
  readonly code: number;
  /** codespace から決まるバイト数 */
  readonly length: number;
  readonly cid: number;
}

export interface EffectiveCMap {
  readonly codes: SourceCode[];
  readonly notdef: Map<number, number>;
  readonly vertical: boolean;
}

/** codespace（バイトごとの範囲。§9.7.6.2）にそのバイト数のコードとして合うか */
export function fits(code: number, [length, low, high]: readonly [number, string, string]): boolean {
  if (code >= 256 ** length) return false;
  for (let i = 0; i < length; i++) {
    const b = Math.floor(code / 256 ** (length - 1 - i)) % 256;
    if (b < Number.parseInt(low.slice(i * 2, i * 2 + 2), 16) || b > Number.parseInt(high.slice(i * 2, i * 2 + 2), 16)) return false;
  }
  return true;
}

/** usecmap の先を先に置き、この CMap の対応で上書きする（PostScript の CMap の定義の順） */
export function effectiveCMap(cmaps: ReadonlyMap<string, SourceCMap>, name: string): EffectiveCMap {
  const chain: SourceCMap[] = [];
  for (let c = cmaps.get(name); c; c = c.useCMap ? cmaps.get(c.useCMap) : undefined) {
    if (chain.length > 8) throw new Error(`${name}: usecmap loops`);
    chain.push(c);
  }
  if (chain.length === 0) throw new Error(`${name}: not read`);
  const cids = new Map<number, number>();
  const notdef = new Map<number, number>();
  for (const c of [...chain].reverse()) {
    for (const [lo, hi, cid] of c.cids) for (let x = lo; x <= hi; x++) cids.set(x, cid + (x - lo));
    for (const [lo, hi, cid] of c.notdef) for (let x = lo; x <= hi; x++) notdef.set(x, cid);
  }
  const spaces = chain.flatMap((c) => c.codespace);
  const codes = [...cids].sort((a, b) => a[0] - b[0]).map(([code, cid]) => {
    const lengths = new Set(spaces.filter((s) => fits(code, s)).map((s) => s[0]));
    if (lengths.size !== 1) throw new Error(`${name}: code ${code.toString(16)} fits ${lengths.size} lengths`);
    return { code, length: [...lengths][0]!, cid };
  });
  return { codes, notdef, vertical: chain[0]!.vertical };
}

export const hexCode = (c: SourceCode) => c.code.toString(16).padStart(c.length * 2, "0");
