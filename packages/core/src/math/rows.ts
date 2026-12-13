import { byX, braced, CannotRead, cx, cy, group, relation, script, type Atom, type Reading } from "./model";

const mates = new Map([["(", ")"], ["[", "]"], ["\\{", "\\}"], ["\\langle", "\\rangle"], ["\\lfloor", "\\rfloor"], ["\\lceil", "\\rceil"], ["\\lvert", "\\rvert"], ["\\lVert", "\\rVert"]]);
const closing = new Set(mates.values());

interface Row {
  base: number;
  em: number;
  items: Atom[];
}

/** 二段目の添字。子が外側の基線に戻って見える場合にも、親の字幅・大きさを手掛かりにする。 */
function nested(a: Atom, parent: Atom, outer: number): boolean {
  return parent.em < 0.89 * outer && a.em < 0.89 * parent.em && a.left >= parent.right - 0.18 * parent.em &&
    Math.abs(a.base - parent.base) < 0.80 * parent.em;
}

/** 大きい字から行を立てる。添字を先に単独の行にしない。 */
function rows(items: Atom[]): Row[] {
  const out: Row[] = [];
  for (const a of [...items].sort((a, b) => b.em - a.em || byX(a, b))) {
    const valid = out.filter((r) => Math.abs(r.base - a.base) <= r.em * (a.em < 0.89 * r.em ? 0.78 : 0.57) ||
      r.items.some((b) => (b.kind === "limit" || b.kind === "integral") && a.em < b.em * 0.9 &&
        Math.abs(cx(a) - cx(b)) < b.em * 2.25 && Math.abs(b.base - a.base) < b.em * 1.88) ||
      r.items.some((b) => nested(a, b, r.em)) ||
      a.kind === "built" && a.em < 0.89 * r.em && a.top - a.bottom > 1.1 * a.em &&
        r.items.some((b) => a.left >= b.right - 0.10 * b.em && a.left < b.right + 0.25 * b.em &&
          a.bottom < b.top + 0.15 * b.em && a.top > b.bottom - 0.15 * b.em) ||
      r.items.some((b) => b.kind === "built" && b.top - b.bottom > 1.1 * b.em && a.em < b.em * 0.89 &&
        a.left >= b.right - 0.15 * b.em && a.left <= b.right + 0.65 * b.em &&
        a.bottom <= b.top + 0.15 * b.em && a.top >= b.bottom - 0.15 * b.em));
    const near = valid.sort((l, r) => Math.abs(l.base - a.base) - Math.abs(r.base - a.base))[0];
    if (!near) out.push({ base: a.base, em: a.em, items: [a] });
    else near.items.push(a);
  }
  return out.sort((a, b) => b.base - a.base);
}

/** 字間や演算子の空きではなく、列を分けるだけの共通の空白があるか。 */
function columns(line: Row): Atom[][] {
  const out: Atom[][] = [];
  let right = -Infinity;
  for (const a of [...line.items].sort(byX)) {
    if (a.left - right > 0.58 * line.em) out.push([]);
    right = Math.max(right, a.right);
    out[out.length - 1]!.push(a);
  }
  return out;
}

const protectRow = (s: string) => s.startsWith("[") ? "{}" + s : s;

function grid(lines: Row[], open: Atom, close: Atom | undefined, read: Reading, depth: number): string {
  const cells = lines.map(columns);
  const count = cells[0]!.length;
  if (!count || cells.some((cs) => cs.length !== count) || count > 20) throw new CannotRead("structure");
  const table = cells.map((cols) => cols.map((cell) => render(cell, read, depth + 1)));
  for (let col = 0; col < count; col++) {
    const first = table[0]![col]!;
    const fits = table.map((r) => r[col]!);
    // 左・中央・右のいずれでもそろわない列。交互の語間を欄と誤認しない。
    if (![cx, (a: Atom) => a.left, (a: Atom) => a.right].some((x) => fits.every((a) => Math.abs(x(a) - x(first)) < first.em * 0.45))) {
      throw new CannotRead("structure");
    }
  }
  const row = table.map((cols) => cols.map((a) => a.tex).join(" & "));
  // 行頭の [ が直前の改行命令のオプションになるのを防ぐ。
  const code = row.map(protectRow).join(" \\\\ ");
  if (!close && open.tex === "\\{" && (count === 2 || count === 1 && lines.every((r) => r.items.some((a) => relation(a.tex))))) {
    read.at("columns", [open, ...table.flat()]);
    return "\\begin{cases}" + code + "\\end{cases}";
  }
  const name = open.tex === "(" ? "pmatrix" : open.tex === "[" ? "bmatrix" : open.tex === "\\{" ? "Bmatrix"
    : open.tex === "\\lvert" ? "vmatrix" : open.tex === "\\lVert" ? "Vmatrix" : "";
  if (!name || !close) throw new CannotRead("structure");
  // amsmath の行列は既定で10列まで。利用者の文書設定を変えずに、列を指定した配列へ移す。
  if (count > 10) {
    read.at("columns", [open, close]);
    return "\\left" + open.tex + "\\begin{array}" + braced("c".repeat(count)) + code + "\\end{array}\\right" + close.tex;
  }
  // 行列の内側に左右とも半角分の余白があるときは、余白を落とす行列環境ではなく配列で保つ。
  const inset = Math.min(...table.map((r) => r[0]!.left - open.right), ...table.map((r) => close.left - r[count - 1]!.right));
  if (count > 1 && inset > 0.4 * open.em && table[0]!.every((first, j) => table.every((r) => Math.abs(cx(r[j]!) - cx(first)) < open.em * 0.12)))
    return "\\left" + open.tex + "\\begin{array}" + braced("c".repeat(count)) + code + "\\end{array}\\right" + close.tex;
  if (count === 1 || lines.length > 8) read.cautions.add("columns");
  if (count === 1 && name === "pmatrix" && lines.length === 2) {
    read.at("pair", [open, close]);
    // 同じ上下2項でも、行列の行高と分数形の行高はしばしば異なる。どちらの候補でも要確認。
    if (lines[0]!.base - lines[1]!.base > 1.31 * open.em || lines.every((r) => r.em < open.em * 0.86))
      return "\\binom" + braced(row[0]!) + braced(row[1]!);
  }
  return "\\begin{" + name + "}" + code + "\\end{" + name + "}";
}

/** 高い括弧。その上下に渡る内容だけを囲む。括弧の外の字に行列や分数の一部を渡さない。 */
function enclose(items: Atom[], read: Reading, depth: number): Atom[] {
  for (const open of items.filter((a) => a.kind === "fence" && mates.has(a.tex) || a.tex === "(").sort((a, b) => byX(b, a))) {
    if (!items.includes(open)) continue;
    const regular = open.kind !== "fence";
    const close = items.filter((b) => b.kind === open.kind && mates.get(open.tex) === b.tex && b.left > open.left &&
      Math.abs(cy(b) - cy(open)) < 0.2 * open.em && Math.abs(b.top - open.top) < 0.25 * open.em).sort(byX)[0];
    if (!close && regular) continue;
    if (!close && open.tex !== "\\{") throw new CannotRead("incomplete");
    const inside = items.filter((a) => cx(a) > cx(open) && (!close || cx(a) < cx(close)) &&
        cy(a) > open.bottom - 0.15 * open.em && cy(a) < open.top + 0.15 * open.em);
    // 小さい式では、括弧だけが本文の字になることがある。内側が小さな分数・上下2段の場合だけ束ねる。
    if (regular && (!inside.length || inside.some((a) => a.em >= 0.86 * open.em))) continue;
    if (!inside.length) throw new CannotRead("incomplete");
    const lines = rows(inside);
    if (regular && !(lines.length === 2 || inside.length === 1 && inside[0]!.kind === "built")) continue;
    const tex = lines.length > 1
      ? grid(lines, open, close, read, depth)
      : close ? "\\left" + open.tex + " " + render(inside, read, depth + 1).tex + "\\right" + close.tex : null;
    if (!tex) throw new CannotRead("incomplete");
    const all = new Set([open, ...inside, ...(close ? [close] : [])]);
    items = items.filter((a) => !all.has(a));
    const em = regular ? Math.max(...lines.map((r) => r.em)) * (lines.length > 1 ? 1 / 0.71 : 1) : open.em;
    items.push(group([...all], tex, cy(open) - 0.25 * em, em));
  }
  if (items.some((a) => a.kind === "fence")) throw new CannotRead("incomplete");
  return items;
}

function fenceCheck(atoms: Atom[], read: Reading) {
  const stack: string[] = [];
  for (const a of atoms) {
    if (mates.has(a.tex)) stack.push(mates.get(a.tex)!);
    else if (closing.has(a.tex) && stack.pop() !== a.tex) read.at("edge", [a]);
  }
  if (stack.length) read.cautions.add("edge");
}

const isLarge = (a: Atom) => a.kind === "integral" || a.kind === "limit";
const endsMacro = (s: string) => /\\[a-zA-Z]+$/.test(s);
const startsLetter = (s: string) => /^[A-Za-z]/.test(s);

function single(row: Row, read: Reading, depth: number, align: boolean): Atom {
  const items = [...row.items].sort(byX);
  const onBase = (a: Atom) => Math.abs(a.base - row.base) <= row.em * (a.em < row.em * 0.85 ? 0.10 : 0.14);
  // a_{x^2} の 2 は a の基線に重なることがある。まず同じ側の親へ所属させ、
  // その中の上下関係を、小さな式としてもう一度読む。途中に本文の字があれば越えない。
  const parents = new Map<Atom, Atom>();
  for (const [i, child] of items.entries()) {
    if (child.em >= 0.80 * row.em) continue;
    let nearest = Infinity;
    for (let j = i - 1; j >= 0; j--) {
      const p = items[j]!;
      if (onBase(p) && p.em >= row.em * 0.85) break;
      if (onBase(p) || !nested(child, p, row.em)) continue;
      const distance = Math.abs(child.base - p.base) + Math.abs(child.left - p.right);
      if (distance < nearest) { parents.set(child, p); nearest = distance; }
    }
  }
  const main = items.filter((a) => onBase(a) && !parents.has(a));
  if (!main.length) throw new CannotRead("structure");
  fenceCheck(main, read);
  const scripts = new Map(main.map((a) => [a, { up: [] as Atom[], down: [] as Atom[] }]));
  for (const s of items) {
    if (scripts.has(s)) continue;
    // 積分の上下限は、上の字だけ右寄り。総和の上下限は記号の真上・真下にも置かれる。
    const part = parents.get(s) ?? s;
    const direct = [...main].reverse().find((a) => part.left >= a.right - 0.18 * a.em);
    const centered = main.filter((a) => a.kind === "limit" && Math.abs(part.base - a.base) > a.em * 0.42 &&
        !(direct?.kind === "integral" && part.right < a.left) &&
        cx(part) >= a.left - a.em * 0.58 && cx(part) <= a.right + a.em * 0.58)
      .sort((a, b) => Math.abs(cx(part) - cx(a)) - Math.abs(cx(part) - cx(b)))[0];
    const host = centered ?? direct;
    if (!host || mates.has(host.tex) || relation(host.tex) && host.tex !== "\\parallel" || /^[+\-=,]$/.test(host.tex)) throw new CannotRead("structure");
    if (part.em > host.em * 0.9 || !isLarge(host) && Math.abs(part.base - host.base) > 0.65 * host.em) read.at("structure", [host, s]);
    scripts.get(host)![part.base > host.base ? "up" : "down"].push(s);
  }
  let tex = "";
  let previous: Atom | undefined;
  let right = -Infinity;
  let integral = false;
  let aligned = false;
  let absolute = false, norm = false;
  for (const [i, a] of main.entries()) {
    const { up, down } = scripts.get(a)!;
    const attach = (part: Atom[], sign: string): string => {
      if (!part.length) return "";
      const first = Math.min(...part.map((p) => p.left));
      if (!isLarge(a) && first > a.right + 0.4 * a.em) throw new CannotRead("structure");
      if (a.kind === "limit") {
        const stack = rows(part);
        if (stack.length > 1 && stack.length <= 6 && stack.every((r) => {
          const l = Math.min(...r.items.map((p) => p.left)), h = Math.max(...r.items.map((p) => p.right));
          return Math.abs((l + h) / 2 - cx(a)) < 0.24 * a.em;
        })) {
          read.at("columns", part);
          const lines = stack.map((r) => protectRow(render(r.items, read, depth + 1).tex));
          return sign + braced("\\substack" + braced(lines.join(" \\\\ ")));
        }
      }
      const sub = render(part, read, depth + 1);
      return sign + script(sub.tex);
    };
    let token = a.tex;
    const gap = (a.left - right) / a.em;
    if (token === "\\iff" && gap < 0.45) token = "\\Longleftrightarrow";
    if (token === ":" && gap < 0.27 && main.slice(i + 1).find((p) => relation(p.tex))?.tex === "\\to") token = "\\colon";
    if (token === "|" || token === "\\parallel") {
      const next = main[i + 1];
      const spaced = previous && next && gap > 0.21 && (next.left - a.right) / a.em > 0.21 && !relation(previous.tex) && !relation(next.tex);
      if (token === "|") {
        if (!absolute && spaced) token = "\\mid";
        else absolute = !absolute;
      } else if (norm || !spaced) {
        norm = !norm;
        token = "\\|";
      }
    }
    // 重ねて描いた重積分。前の記号にも限界があれば別々の積分として残す。
    if (previous?.kind === "integral" && token === "\\int" && gap >= -0.21 && gap <= 0.18 && /\\i{1,2}nt$/.test(tex)) {
      const double = tex.endsWith("\\iint");
      tex = tex.slice(0, double ? -5 : -4);
      token = double ? "\\iiint" : "\\iint";
    }
    const base = token + attach(down, "_") + attach(up, "^");
    if (previous && gap > 0.72 && !relation(previous.tex) && !relation(a.tex)) read.at("notation", [previous, a]);
    if (!aligned && align && relation(a.tex)) {
      aligned = true;
      tex += "&";
    } else if (integral && a.tex === "d" && gap > 0.09 && previous?.tex !== "\\cdot") tex += "\\,";
    else if (previous?.tex === "," && gap > 0.94 && gap < 1.22) tex += "\\quad ";
    else if (previous?.tex === ")" && a.kind === "letter" && gap > 0.14 && gap < 0.19) tex += "\\,";
    else if (previous?.kind === "integral" && a.kind === "integral" && token === "\\int" && Math.abs(gap) < 0.08) tex += "\\!";
    else if (previous && (endsMacro(tex) && startsLetter(base) || isLarge(previous) && a.kind !== "integral" || previous.kind === "op")) tex += " ";
    tex += base;
    if (a.kind === "integral") integral = true;
    right = Math.max(a.right, ...up.map((p) => p.right), ...down.map((p) => p.right));
    previous = a;
  }
  if (absolute || norm || /^[+=*/]|[=+*/-]$/.test(tex)) read.cautions.add("edge");
  // 合同の右端に (mod m) だけがある場合の法。別の式や関数の括弧までは読み替えない。
  if (tex.includes("\\equiv")) tex = tex.replace(/\(\\operatorname\{mod\} ([A-Za-z0-9]+)\)$/, "\\pmod{$1}");
  return group(items, tex, row.base, row.em);
}

export function render(items: Atom[], read: Reading, depth = 0): Atom {
  if (depth > 24) throw new CannotRead("complex");
  if (!items.length || items.some((a) => a.kind === "root")) throw new CannotRead("incomplete");
  read.spend(items.length ** 2);
  const parts = enclose(items, read, depth);
  const lines = rows(parts);
  if (lines.length === 1) return single(lines[0]!, read, depth, false);
  // 括弧のない複数行を、横線のない分数や行列だと決めつけない。
  if (depth > 0 || lines.length > 20 || !lines.every((l) => l.items.some((a) => relation(a.tex) && Math.abs(a.base - l.base) < 0.12 * l.em))) {
    throw new CannotRead("structure");
  }
  const equations = lines.map((l) => single(l, read, depth, true));
  read.at("columns", equations);
  return group(equations, "\\begin{aligned}" + equations.map((a) => protectRow(a.tex)).join(" \\\\ ") + "\\end{aligned}", lines[0]!.base, lines[0]!.em);
}
