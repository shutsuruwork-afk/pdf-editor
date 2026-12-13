// 選択した数式の読み取り。座標は紙面のもの（右が +x、上が +y）。
// 編集のための行や段落は崩さない。選んだ字と横線を、それぞれ一度だけ使う。
import type { Position } from "../edit/paragraph";
import type { Box } from "../text/extract";

export type MathSelection =
  | { readonly kind: "box"; readonly box: Box }
  | { readonly kind: "text"; readonly anchor: Position; readonly focus: Position };

export type MathCaution =
  | "edge"        // 選択の端で切れた字・線、または式の一部
  | "character"   // 書体の対応に不確かな所がある
  | "structure"   // 添字・横線などに別の読み方がある
  | "columns"     // 行・列の読み取りを要確認
  | "notation"    // 変数の積か単語か、式だけなのかなどが決めきれない
  | "pair"        // 二項係数と縦ベクトルは同じ画になり得る
  | "graphics"    // 選択に入った図形・画像は文字として読めない
  | "hidden";     // 見えない字を含めていない

export type MathFailure =
  | "permission" | "selection" | "empty" | "prose" | "unreadable"
  | "incomplete" | "overlap" | "complex" | "structure";

/** 紙面で確かめられる箇所だけを返す。見えない字や、枠の外の字の位置は含めない。 */
export interface MathSpot {
  readonly concern: MathCaution;
  readonly box: Box;
}

/** latex は数式モードの中身だけ。原稿ではなく画から読んだ候補。警告はコピーする前に見せる。 */
export type MathCopy =
  | { readonly status: "ready" | "review"; readonly latex: string; readonly cautions: readonly MathCaution[]; readonly spots: readonly MathSpot[] }
  | { readonly status: "unavailable"; readonly reason: MathFailure };

export class CannotRead {
  constructor(readonly reason: MathFailure) {}
}

export class Reading {
  readonly cautions = new Set<MathCaution>();
  readonly spots: MathSpot[] = [];
  note(concern: MathCaution, box: Box): void {
    this.cautions.add(concern);
    if (this.spots.length < 12) this.spots.push({ concern, box });
  }
  at(concern: MathCaution, items: readonly Atom[]): void {
    const point = group(items, "", 0, 0);
    this.note(concern, [point.left, point.bottom, point.right, point.top]);
  }
  /** 多段の入れ子や大量の重ね描きでも、選択一つで延々と作業しない。 */
  private remaining = 350_000;
  spend(count: number): void {
    this.remaining -= count;
    if (this.remaining < 0) throw new CannotRead("complex");
  }
}

/** ink の端と、送りを含む横方向の範囲を区別する。例：斜体の f は次の字にかかる。 */
export interface Atom {
  readonly left: number;
  readonly right: number;
  readonly bottom: number;
  readonly top: number;
  readonly base: number;
  readonly em: number;
  readonly tex: string;
  readonly kind?: "roman" | "letter" | "op" | "limit" | "integral" | "root" | "accent" | "fence" | "piece" | "built";
  readonly part?: string;
}

export interface Bar {
  readonly left: number;
  readonly right: number;
  readonly y: number;
  /** 真上に選択外の字がある。分母だけ選んだとき、上線にしてはならない。 */
  readonly otherAbove?: boolean;
}

export const cx = (a: Pick<Atom, "left" | "right">) => (a.left + a.right) / 2;
export const cy = (a: Atom) => (a.bottom + a.top) / 2;
export const byX = (a: Atom, b: Atom) => a.left - b.left || b.base - a.base;
export const overlapX = (a: Atom, b: Atom | Bar) => Math.min(a.right, b.right) - Math.max(a.left, b.left);
export const group = (items: readonly Atom[], tex: string, base: number, em: number, kind: Atom["kind"] = "built"): Atom => ({
  left: Math.min(...items.map((a) => a.left)), right: Math.max(...items.map((a) => a.right)),
  bottom: Math.min(...items.map((a) => a.bottom)), top: Math.max(...items.map((a) => a.top)),
  base, em, tex, kind,
});

export const braced = (s: string) => "{" + s + "}";
export const script = (s: string) => /^[a-zA-Z0-9]$/.test(s) ? s : braced(s);
export const relation = (s: string) => /^(=|<|>|:|\\(geq|leq|neq|mid|parallel|iff|sim|approx|equiv|in|notin|subseteq|supseteq|to|rightarrow|Rightarrow|leftrightarrow|Leftrightarrow|propto))$/.test(s);
