import { need } from "./validate";

/** A closed, non-executable notation. No macros, file reads, expansion or evaluation. */
export type Formula =
  | { kind: "glyph"; value: string }
  | { kind: "row"; parts: Formula[] }
  | { kind: "fraction"; top: Formula; bottom: Formula }
  | { kind: "root"; argument: Formula }
  | { kind: "scripts"; base: Formula; sup?: Formula; sub?: Formula };

const symbols = new Map(Object.entries({
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", theta: "θ", lambda: "λ", mu: "μ", pi: "π", sigma: "σ",
  phi: "φ", psi: "ψ", omega: "ω", Delta: "Δ", Gamma: "Γ", Omega: "Ω", Sigma: "Σ",
  times: "×", div: "÷", cdot: "·", pm: "±", le: "≤", leq: "≤", ge: "≥", geq: "≥", ne: "≠", neq: "≠",
  approx: "≈", infty: "∞", sum: "∑", int: "∫", partial: "∂", to: "→", rightarrow: "→",
  sin: "sin", cos: "cos", tan: "tan", log: "log", ln: "ln", lim: "lim",
}));
function syntax(ok: unknown, at: number, reason: string): asserts ok {
  need(ok, "数式 " + (at + 1) + " 文字目: " + reason, "formula",
    "波括弧・上下の添字・\\frac・\\sqrt と対応記号を使い、式を確認してください。");
}
export function parseFormula(src: string): Formula {
  const tokens = [...src];
  let cursor = 0;
  const next = () => {
    while (cursor < tokens.length && /\s/u.test(tokens[cursor]!)) ++cursor;
    return tokens[cursor];
  };
  function group(depth: number): Formula {
    syntax(next() === "{", cursor, "引数は { } で囲んでください。");
    ++cursor;
    const arg = row(depth + 1);
    syntax(next() === "}", cursor, "閉じ括弧がありません。");
    ++cursor;
    return arg;
  }
  function atom(depth: number): Formula {
    const c = next();
    syntax(c && !"}^_".includes(c), cursor, "基になる記号か引数がありません。");
    if (c === "{") return group(depth);
    ++cursor;
    if (c !== "\\") {
      syntax(!"&$#%~".includes(c), cursor - 1, "未対応の制御記号です。");
      return { kind: "glyph", value: c };
    }
    let command = "";
    while (cursor < tokens.length && /^[a-zA-Z]$/.test(tokens[cursor]!)) command += tokens[cursor++]!;
    if (command === "frac") return { kind: "fraction", top: group(depth), bottom: group(depth) };
    if (command === "sqrt") return { kind: "root", argument: group(depth) };
    const value = symbols.get(command);
    syntax(value, cursor - command.length - 1, "未対応の記号: \\" + command);
    return { kind: "glyph", value };
  }
  function row(depth: number): Formula {
    syntax(depth < 18, cursor, "入れ子が深すぎます。");
    const parts: Formula[] = [];
    while (next() && next() !== "}") {
      const base = atom(depth);
      let sup: Formula | undefined, sub: Formula | undefined;
      while (next() === "^" || next() === "_") {
        const high = tokens[cursor++] === "^";
        syntax(!(high ? sup : sub), cursor - 1, "同じ側の添字が重複しています。");
        if (high) sup = atom(depth); else sub = atom(depth);
      }
      parts.push(sup || sub ? { kind: "scripts", base, sup, sub } : base);
    }
    syntax(parts.length, cursor, "空の式です。");
    return { kind: "row", parts };
  }
  const formula = row(0);
  syntax(!next(), cursor, "閉じ括弧が余分です。");
  return formula;
}

export function formulaGlyphs(f: Formula): string {
  switch (f.kind) {
    case "glyph": return f.value;
    case "row": return f.parts.map(formulaGlyphs).join("");
    case "fraction": return formulaGlyphs(f.top) + formulaGlyphs(f.bottom);
    case "root": return formulaGlyphs(f.argument);
    case "scripts": return formulaGlyphs(f.base) + (f.sup ? formulaGlyphs(f.sup) : "") + (f.sub ? formulaGlyphs(f.sub) : "");
  }
}

interface MathBox {
  width: number;
  above: number;
  below: number;
  glyphs: { x: number; base: number; size: number; text: string }[];
  rules: { x: number; y: number; u: number; v: number; weight: number }[];
}

/** Measure and position relative to a baseline, y increasing downwards. */
export function setFormula(formula: Formula, size: number,
    measure: (s: string, size: number) => { width: number; dx: number; above: number; below: number }): MathBox {
  const box: MathBox = { glyphs: [], rules: [], width: 0, above: 0, below: 0 };
  const child = (f: Formula, k = 1) => setFormula(f, size * k, measure);
  const add = (part: MathBox, x: number, y: number) => {
    for (const g of part.glyphs) box.glyphs.push({ ...g, x: g.x + x, base: g.base + y });
    for (const r of part.rules) box.rules.push({ x: r.x + x, u: r.u + x, y: r.y + y, v: r.v + y, weight: r.weight });
    box.above = Math.max(box.above, part.above - y);
    box.below = Math.max(box.below, part.below + y);
    box.width = Math.max(box.width, part.width + x);
  };
  const weight = size * 0.055;
  const line = (x: number, y: number, u: number, v: number) => box.rules.push({ x, y, u, v, weight });
  need(size >= 3, "式の一部が3pt未満です。", "formula", "数式を大きくするか、入れ子を分けてください。");
  switch (formula.kind) {
    case "glyph": {
      const m = measure(formula.value, size);
      const space = /^[+\-=×÷±≤≥≠→≈]$/u.test(formula.value) ? size * .15 : 0;
      box.glyphs.push({ x: m.dx + space, base: 0, size, text: formula.value });
      box.width = m.width + 2 * space;
      box.above = Math.max(m.above, size * .65);
      box.below = Math.max(m.below, size * .14);
      break;
    }
    case "row":
      for (const p of formula.parts) add(child(p), box.width, 0);
      break;
    case "fraction": {
      const a = child(formula.top, .84), b = child(formula.bottom, .84);
      const axis = -size * .31, gap = size * .17;
      box.width = Math.max(a.width, b.width) + size * .44;
      add(a, (box.width - a.width) / 2, axis - gap - a.below);
      add(b, (box.width - b.width) / 2, axis + gap + b.above);
      line(size * .08, axis, box.width - size * .08, axis);
      break;
    }
    case "root": {
      const term = child(formula.argument);
      add(term, size * .85, 0);
      const top = -box.above - size * .16, bottom = box.below;
      line(size * .06, -size * .21, size * .21, -size * .29);
      line(size * .21, -size * .29, size * .43, bottom);
      line(size * .43, bottom, size * .72, top);
      line(size * .72, top, box.width, top);
      box.above = -top + weight;
      box.below += weight;
      box.width += weight;
      break;
    }
    case "scripts": {
      const main = child(formula.base);
      add(main, 0, 0);
      const x = main.width + size * .035;
      if (formula.sup) {
        const p = child(formula.sup, .68);
        add(p, x, -Math.max(size * .45, main.above * .64, p.below + size * .22));
      }
      if (formula.sub) {
        const p = child(formula.sub, .68);
        add(p, x, Math.max(size * .22, main.below * .8, p.above - size * .05));
      }
      break;
    }
  }
  return box;
}
