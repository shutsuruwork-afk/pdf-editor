import { byX, braced, CannotRead, cx, cy, group, overlapX, relation, type Atom, type Reading } from "./model";

/** 大きな括弧が上端・継ぎ目・下端に分かれているとき、同じ柱に実際に接している片だけを組む。 */
function fences(atoms: Atom[]): Atom[] {
  const out = atoms.filter((a) => a.kind !== "piece");
  const rest = new Set(atoms.filter((a) => a.kind === "piece").sort((a, b) => b.top - a.top));
  for (const top of rest) {
    const vertical = top.part === "vertical";
    if (!vertical && top.part !== "tp") throw new CannotRead("incomplete");
    const pieces = [top];
    let last = top;
    for (const p of rest) {
      if (p === top || p.part === "tp" || vertical !== (p.part === "vertical") || p.tex && p.tex !== top.tex || Math.abs(p.left - top.left) > 0.07 * top.em || Math.abs(p.top - last.bottom) > 0.18 * top.em) continue;
      pieces.push(p);
      rest.delete(p);
      last = p;
      if (p.part === "bt") break;
    }
    if (vertical ? pieces.length < 2 : last.part !== "bt") throw new CannotRead("incomplete");
    const base = (top.top + last.bottom) / 2 - 0.25 * top.em;
    out.push(group(pieces, top.tex, base, top.em, top.tex === "\\sqrt" ? "root" : "fence"));
  }
  // 継ぎ合わせた縦棒は、同じ高さと上下端を持つ対だけを大きな絶対値・行列の囲みとする。
  const poles = new Set(out.filter((a) => a.kind === "fence" && (a.tex === "|" || a.tex === "\\|")).sort(byX));
  for (const a of poles) {
    const pair = [...poles].find((b) => b.left > a.right && b.tex === a.tex &&
      Math.abs(b.top - a.top) < 0.10 * a.em && Math.abs(b.bottom - a.bottom) < 0.10 * a.em);
    if (!pair) throw new CannotRead("incomplete");
    const symbol = a.tex === "|" ? "vert" : "Vert";
    out[out.indexOf(a)] = { ...a, tex: "\\l" + symbol };
    out[out.indexOf(pair)] = { ...pair, tex: "\\r" + symbol };
    poles.delete(pair);
  }
  return out;
}

/** 字の横並びではなく、互いに重ねて一つの記号を描いたもの。位置が一致したときだけ扱う。 */
function joins(items: Atom[]): Atom[] {
  const out: Atom[] = [];
  const rest = new Set([...items].sort(byX));
  for (const a of rest) {
    rest.delete(a);
    const onLine = [...rest].filter((b) => Math.abs(b.base - a.base) < 0.05 * a.em && Math.abs(b.em - a.em) < 0.08 * a.em);
    const b = onLine[0];
    if (b && (a.tex === "\\in" && b.tex === "/" || b.tex === "\\in" && a.tex === "/") &&
        Math.abs(cx(a) - cx(b)) < 0.08 * a.em && overlapX(a, b) > a.em * 0.30) {
      rest.delete(b);
      out.push(group([a, b], "\\notin", a.base, a.em));
      continue;
    }
    if (b && a.tex === "\\Leftarrow" && b.tex === "\\Rightarrow" &&
        overlapX(a, b) > 0.10 * a.em && overlapX(a, b) < 0.25 * a.em) {
      rest.delete(b);
      out.push(group([a, b], "\\iff", a.base, a.em));
      continue;
    }
    const c = onLine[1];
    if (b && c && (a.tex === "." || a.tex === "\\cdot") && b.tex === a.tex && c.tex === a.tex &&
        Math.abs((b.left - a.left) - (c.left - b.left)) < 0.06 * a.em && Math.abs(b.left - a.right) < 0.28 * a.em) {
      rest.delete(b);
      rest.delete(c);
      out.push(group([a, b, c], a.tex === "." ? "\\ldots" : "\\cdots", a.base, a.em));
      continue;
    }
    out.push(a);
  }
  return out;
}

function accents(atoms: Atom[]): Atom[] {
  const out = atoms.filter((a) => a.kind !== "accent");
  for (const accent of atoms.filter((a) => a.kind === "accent")) {
    const not = accent.tex === "\\not";
    const distance = (a: Atom) => Math.abs(cx(a) - cx(accent)) + Math.abs((not ? a.base : a.top) - (not ? accent.base : accent.bottom));
    const targets = out.filter((a) => not
      ? relation(a.tex) && Math.abs(a.base - accent.base) < 0.08 * a.em && Math.abs(a.left - accent.left) < 0.2 * a.em
      : overlapX(a, accent) > 0.35 * (accent.right - accent.left) && a.top <= accent.bottom + 0.12 * a.em && accent.bottom - a.top < 0.45 * a.em
    ).sort((a, b) => distance(a) - distance(b));
    const first = targets[0];
    if (!first || targets[1] && distance(targets[1]) < distance(first) + 0.1 * first.em) throw new CannotRead("structure");
    const tex = not ? first.tex === "=" ? "\\neq" : first.tex === "\\in" ? "\\notin" : "\\not " + first.tex : accent.tex + braced(first.tex);
    out[out.indexOf(first)] = group([first, accent], tex, first.base, first.em);
  }
  return out;
}

const operators = new Set("sin cos tan arcsin arccos arctan cot sec csc sinh cosh tanh coth exp log ln lg det dim ker hom arg deg gcd Pr".split(" "));
const limits = new Set(["lim", "min", "max", "sup", "inf"]);
const common = new Set(["Var", "Cov", "Corr", "rank", "tr", "diag", "sgn", "Re", "Im", "argmax", "argmin", "mod"]);

/** 太字や斜体の見出しも普通の文になり得る。書体の命令にしてしまう前に単語の並びを見る。
 *  数式記号や添字があるとき、小さい字を並べただけのとき、演算子名だけのときには使わない。 */
export function proseLine(atoms: Atom[]): boolean {
  if (atoms.length < 6) return false;
  const words: string[] = [];
  let word = "", right = -Infinity;
  const flush = () => {
    if (word.length >= 2 && !operators.has(word) && !limits.has(word) && !common.has(word)) words.push(word);
    word = "";
  };
  const first = atoms[0]!;
  for (const a of [...atoms].sort(byX)) {
    if (Math.abs(a.base - first.base) > 0.10 * first.em) return false;
    const c = a.tex.replace(/^\\(?:mathbf|mathsf|boldsymbol|mathtt)\{([A-Za-z])\}$/, "$1");
    if (!/^[A-Za-z.,:;?!-]$/.test(c)) return false;
    if (a.left - right > 0.115 * a.em || !/[A-Za-z]/.test(c)) flush();
    if (/[A-Za-z]/.test(c)) word += c;
    right = a.right;
  }
  flush();
  return words.length >= 2 && words.some((w) => w.length >= 4);
}

/** 直立の演算子と変数の積を区別する。s・i・n が横にあるから sin と決めるのではない。 */
function roman(atoms: Atom[], read: Reading): Atom[] {
  const out = atoms.filter((a) => a.kind !== "roman");
  const pool = new Set(atoms.filter((a) => a.kind === "roman").sort(byX));
  for (const first of pool) {
    const run = [first];
    let last = first;
    for (const a of pool) {
      if (a === first || Math.abs(a.base - first.base) > 0.05 * first.em || Math.abs(a.em - first.em) > 0.08 * first.em) continue;
      const gap = (a.left - last.right) / first.em;
      if (gap > 0.09) break;
      if (gap < -0.13) continue;
      run.push(a);
      pool.delete(a);
      last = a;
    }
    const word = run.map((a) => a.tex).join("");
    const upright = run.every((a) => a.part === "upright");
    const label = upright && atoms.some((p) => p.em > first.em * 1.12 && p.kind === "letter" &&
      Math.abs(first.left - p.right) < p.em * 0.18 && first.base < p.base - 0.10 * p.em && first.base > p.base - 0.52 * p.em);
    const functionName = upright && /^[A-Z][a-z]{1,9}$/.test(word) && atoms.some((p) => p.tex === "(" &&
      Math.abs(p.base - last.base) < 0.05 * p.em && p.left >= last.right - p.em * 0.02 && p.left < last.right + p.em * 0.32);
    if (run.length === 1) out.push(upright ? { ...first, tex: "\\mathrm" + braced(word) } : first);
    else if (operators.has(word) || limits.has(word)) out.push(group(run, "\\" + word, first.base, first.em, limits.has(word) ? "limit" : "op"));
    else if (label && !functionName && word.length <= 16) out.push(group(run, "\\mathrm" + braced(word), first.base, first.em));
    else if (common.has(word) || functionName) {
      if (!common.has(word)) read.at("notation", run);
      out.push(group(run, "\\operatorname" + braced(word), first.base, first.em, "op"));
    }
    else {
      if (word.length >= 5) throw new CannotRead("prose");
      read.at("notation", run);
      // 元の字は保存。語として連結しないことで、最後の字だけに付いた添字にも対応する。
      if (upright) out.push(group(run, "\\mathrm" + braced(word), first.base, first.em));
      else out.push(...run);
    }
  }
  return out;
}

export function compose(atoms: Atom[], read: Reading): Atom[] {
  read.spend(atoms.length ** 2);
  const out = roman(joins(accents(fences(atoms))), read);
  // ほぼ同じ位置の異なる字は、組順を仮定して別々の項にしてはならない。
  for (const [i, a] of out.entries()) {
    for (let j = i + 1; j < out.length; j++) {
      const b = out[j]!;
      if (Math.abs(a.base - b.base) > 0.05 * a.em || Math.abs(cy(a) - cy(b)) > 0.19 * a.em) continue;
      if (overlapX(a, b) > 0.55 * Math.min(a.right - a.left, b.right - b.left)) throw new CannotRead("overlap");
    }
  }
  return out;
}
