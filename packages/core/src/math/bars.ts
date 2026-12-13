import { braced, CannotRead, cx, cy, group, type Atom, type Bar, type Reading } from "./model";

/** 横棒を内側から縮約する。親の分数線を越えて隣の分子・分母まで含めない。 */
const span = (b: Bar) => b.right - b.left;
const within = (a: Atom, b: Bar) => cx(a) > b.left && cx(a) < b.right;

/** 棒に近い1行。次の行まで近い場合も、添字だけ上下に広げ、別のベースラインは取らない。 */
function side(items: Atom[], bar: Bar, upper: boolean): Atom[] {
  const away = (a: Atom) => upper ? a.bottom - bar.y : bar.y - a.top;
  const candidates = items.filter((a) => (cy(a) > bar.y) === upper && away(a) < 0.95 * a.em);
  if (!candidates.length) return [];
  const nearest = candidates.sort((a, b) => away(a) - 0.3 * a.em - away(b) + 0.3 * b.em)[0]!;
  // 先に線に届いたのが添字なら、その親から1行を測り直す。下付きから測ると同じ親の上付きが落ちる。
  const lead = candidates.find((p) => nearest.em < p.em * 0.88 && Math.abs(p.base - nearest.base) < 0.88 * p.em) ?? nearest;
  const sameRow = (a: Atom) => Math.abs(a.base - lead.base) <
    (a.em < lead.em * 0.88 || lead.em < a.em * 0.88 ? 0.88 : 0.46) * Math.max(a.em, lead.em);
  const fences = candidates.filter((a) => a.kind === "fence" && sameRow(a));
  const left = Math.min(...fences.map(cx)), right = Math.max(...fences.map(cx));
  // 分子・分母が行列のときは、括弧内の2行目以降も同じ項。隣の列までは伸ばさない。
  return items.filter((a) => (cy(a) > bar.y) === upper && (sameRow(a) ||
    cx(a) > left && cx(a) < right && fences.some((p) => cy(a) > p.bottom && cy(a) < p.top)));
}

function centerCheck(read: Reading, bar: Bar, items: Atom[]) {
  const l = Math.min(...items.map((a) => a.left));
  const r = Math.max(...items.map((a) => a.right));
  const em = Math.max(...items.map((a) => a.em));
  if (r - l > span(bar) + 0.36 * em || Math.abs(cx(bar) - (l + r) / 2) > 0.3 * em) read.at("structure", items);
}

/** ルート記号と同じ高さで、その右端から伸びている棒だけを結ぶ。 */
function radicalSigns(items: Atom[], bars: Bar[]): Map<Bar, Atom> {
  const roots = new Map<Bar, Atom>();
  for (const a of items) {
    if (a.kind !== "root") continue;
    const matches = bars.filter((b) => Math.abs(a.right - b.left) < a.em * 0.24 && Math.abs(a.top - b.y) < a.em * 0.23);
    if (matches.length !== 1 || roots.has(matches[0]!)) throw new CannotRead("incomplete");
    roots.set(matches[0]!, a);
  }
  return roots;
}

export function reduceBars(items: Atom[], bars: Bar[], read: Reading, render: (parts: Atom[]) => Atom): Atom[] {
  const roots = radicalSigns(items, bars);
  const pending = [...bars].sort((a, b) => span(a) - span(b));
  while (pending.length) {
    const bar = pending.shift()!;
    read.spend(items.length + pending.length);
    const root = roots.get(bar);
    let low = -Infinity, high = Infinity;
    for (const other of pending) {
      if (other.left >= bar.right || other.right <= bar.left) continue;
      if (other.y < bar.y) low = Math.max(low, other.y);
      else high = Math.min(high, other.y);
    }
    const candidates = items.filter((a) => a.kind !== "root" && within(a, bar) && cy(a) > low && cy(a) < high);
    const replace = (parts: Atom[], next: Atom) => {
      const used = new Set(parts);
      items = items.filter((a) => !used.has(a));
      items.push(next);
    };
    if (root) {
      const inside = candidates.filter((a) => cy(a) > root.bottom - 0.05 * root.em && cy(a) < bar.y);
      if (!inside.length || !items.includes(root)) throw new CannotRead("incomplete");
      const power = items.filter((a) => a !== root && a.em < 0.8 * root.em && cx(a) >= root.left - 0.08 * root.em && cx(a) <= root.right - 0.2 * root.em &&
        cy(a) >= cy(root) && cy(a) < root.top + root.em * 0.25);
      const index = power.length ? render(power).tex : "";
      const nth = index ? "[" + (index.includes("]") ? braced(index) : index) + "]" : "";
      const body = render(inside);
      if (Math.abs(body.right - bar.right) > 0.38 * root.em || Math.abs(body.left - bar.left) > 0.38 * root.em) read.at("structure", [root, body]);
      const parts = [root, ...inside, ...power];
      replace(parts, group(parts, "\\sqrt" + nth + braced(body.tex), body.base, root.em));
      continue;
    }
    const top = side(candidates, bar, true);
    const bottom = side(candidates, bar, false);
    if (!top.length && !bottom.length) throw new CannotRead("incomplete");
    if (!top.length || !bottom.length) {
      // 下線・分数の片側・罫線は区別できない。上線も根号の切れ端の可能性があるので確認する。
      const parts = top.length ? top : bottom;
      centerCheck(read, bar, parts);
      read.at("structure", parts);
      const body = render(parts);
      if (top.length || bar.otherAbove || bar.y - body.top > 0.5 * body.em || bar.y < body.top - 0.06 * body.em) throw new CannotRead("incomplete");
      replace(parts, { ...body, tex: "\\overline" + braced(body.tex), top: bar.y, kind: "built" });
      continue;
    }
    centerCheck(read, bar, top);
    centerCheck(read, bar, bottom);
    const a = render(top), b = render(bottom);
    const size = Math.max(a.em, b.em);
    const distance = (a.base - b.base) / size;
    // どちらの項からも大きく張り出す横線は、式をまたぐ表の罫線などかもしれない。
    if (distance < 0.55 || distance > 3.7 || span(bar) > Math.max(a.right - a.left, b.right - b.left) + 1.1 * size)
      throw new CannotRead("structure");
    if (a.bottom < bar.y - 0.05 * size || b.top > bar.y + 0.05 * size || distance > 2.1) read.at("structure", [a, b]);
    // 行内分数では分子・分母が1段小さい。周囲に同じ数式軸の字があればその基線を使い、
    // なければ軸から約 1/4 em 下とする。添字・親の分子・分母へは合わせない。
    const parts = [...top, ...bottom];
    const sibling = items.filter((p) => p.kind !== "root" && p.em >= 0.9 * size && p.em <= 1.8 * size &&
      !within(p, bar) && Math.abs(p.base + 0.25 * p.em - bar.y) < p.em * 0.105 &&
      Math.max(bar.left - p.right, p.left - bar.right) < 0.55 * p.em
    ).sort((p, q) => Math.abs(cx(p) - cx(bar)) - Math.abs(cx(q) - cx(bar)))[0];
    const em = sibling?.em ?? (distance < 1.17 ? size / 0.71 : size);
    const base = sibling?.base ?? bar.y - 0.25 * em;
    // 親の分数の中でさらに本文と同じ大きさの分数を使っている場合、1段小さくしない。
    const display = size >= em * 0.90 && distance > 1.25 && pending.some((outer) => outer.left <= bar.left && outer.right >= bar.right &&
      !roots.has(outer) && Math.abs(outer.y - bar.y) < size * 2.4);
    const code = (display ? "\\dfrac" : "\\frac") + braced(a.tex) + braced(b.tex);
    replace(parts, { ...group(parts, code, base, em), left: bar.left, right: bar.right });
  }
  return items;
}
