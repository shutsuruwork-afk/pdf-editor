// 紙面の文字 → 数式モードの字。PDF に書かれた文字列や /ActualText は命令として通さない。
// 埋め込みの拡張書体には Unicode が空の積分・括弧などがある。字形名は既知のものだけを引く。
import type { TextChar } from "../text/extract";
import { braced, CannotRead, type Atom, type Reading } from "./model";

const symbols = new Map<string, string>();
function commands(chars: string, names: string) {
  const list = names.split(" ");
  [...chars].forEach((c, i) => symbols.set(c, "\\" + list[i]!));
}
commands("αβγδεζηθικλμνξπρστυφχψω", "alpha beta gamma delta varepsilon zeta eta theta iota kappa lambda mu nu xi pi rho sigma tau upsilon varphi chi psi omega");
commands("ϵϑϰϖϱςϕℓ", "epsilon vartheta varkappa varpi varrho varsigma phi ell");
commands("ΓΔΘΛΞΠΣΥΦΨΩ", "Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega");
commands("∂∇∞∅∃∀¬∈∉∋∝∼≃≈≠≡≤≥≪≫", "partial nabla infty emptyset exists forall neg in notin ni propto sim simeq approx neq equiv leq geq ll gg");
commands("⊂⊃⊆⊇∩∪∧∨⊥∥⊕⊗⊙±∓×÷·⋅∘∗∣∤", "subset supset subseteq supseteq cap cup wedge vee perp parallel oplus otimes odot pm mp times div cdot cdot circ ast mid nmid");
commands("→←↔⇒⇐⇔↦↑↓…⋯⋮⋱∠∴∵≅∧", "to leftarrow leftrightarrow Rightarrow Leftarrow Leftrightarrow mapsto uparrow downarrow ldots cdots vdots ddots angle therefore because cong wedge");
commands("∫∮∬∭∑∏∐⋃⋂⋁⋀√′ℏℜℑ∗∙•†‡", "int oint iint iiint sum prod coprod bigcup bigcap bigvee bigwedge sqrt prime hbar Re Im ast bullet bullet dagger ddagger");
commands("⊤⋊⋉⊎⊖⊘†‡≺≻⊏⊐⊑⊒≍⋈⊢⊣⊨≪≫∓↗↘↙↖", "top rtimes ltimes uplus ominus oslash dagger ddagger prec succ sqsubset sqsupset sqsubseteq sqsupseteq asymp bowtie vdash dashv models ll gg mp nearrow searrow swarrow nwarrow");
commands("⟨⟩〈〉⌊⌋⌈⌉∖", "langle rangle langle rangle lfloor rfloor lceil rceil setminus");
for (const [key, value] of Object.entries({
  "µ": "\\mu", "Ω": "\\Omega", "∆": "\\Delta", "−": "-", "∕": "/", "∶": ":", "℧": "\\mho",
  "{": "\\{", "}": "\\}", "̸": "\\not", "⃗": "\\vec", "ˆ": "\\hat", "¯": "\\bar", "˜": "\\tilde",
  "˙": "\\dot", "¨": "\\ddot", "′′": "\\prime\\prime", "°": "{}^\\circ",
  "%": "\\%", "$": "\\$", "#": "\\#", "&": "\\&",
})) symbols.set(key, value);

const named: Record<string, string> = {
  integral: "\\int", summation: "\\sum", product: "\\prod", coproduct: "\\coprod",
  radical: "\\sqrt", contintegral: "\\oint", union: "\\bigcup", intersection: "\\bigcap",
  logicaland: "\\bigwedge", logicalor: "\\bigvee", circleplus: "\\bigoplus", circlemultiply: "\\bigotimes",
  parenleft: "(", parenright: ")", bracketleft: "[", bracketright: "]", braceleft: "\\{", braceright: "\\}",
  angbracketleft: "\\langle", angbracketright: "\\rangle", floorleft: "\\lfloor", floorright: "\\rfloor",
  ceilingleft: "\\lceil", ceilingright: "\\rceil",
};
const greek: Record<string, string> = {
  epsilon: "\\varepsilon", epsilon1: "\\epsilon", phi: "\\phi", phi1: "\\varphi",
  pi1: "\\varpi", theta1: "\\vartheta", rho1: "\\varrho", sigma1: "\\varsigma",
};

type Mark = Pick<Atom, "kind" | "tex" | "part">;
const styles: [number, number, string][] = [
  [0x1d400, 52, "mathbf"], [0x1d434, 52, ""], [0x1d468, 52, "boldsymbol"],
  [0x1d49c, 52, "mathcal"], [0x1d504, 52, "mathfrak"], [0x1d538, 52, "mathbb"],
  [0x1d5a0, 52, "mathsf"], [0x1d670, 52, "mathtt"], [0x1d7ce, 10, "mathbf"],
  [0x1d7d8, 10, "mathbb"], [0x1d7e2, 10, "mathsf"], [0x1d7f6, 10, "mathtt"],
];
const styled = (cmd: string, c: string): Mark => ({ tex: cmd ? "\\" + cmd + braced(c) : c, kind: "letter" });

/** 英数を数式用の字にした Unicode、または TeX が書体の切替えで表したもの。 */
function alphabet(c: string, font: string, read: Reading): Mark | null {
  const cp = c.codePointAt(0)!;
  if (/^[A-Za-z0-9]$/.test(c)) {
    if (/^[A-Z]$/.test(c) && /^MSBM\d/.test(font)) return styled("mathbb", c);
    if (/^[A-Z]$/.test(c) && /^(CM|LM)(SY|BSY)\d/.test(font)) return styled("mathcal", c);
    if (/^(CM|LM)BX\d/.test(font)) return styled("mathbf", c);
    if (/^(CM|LM)SS\d/.test(font)) return styled("mathsf", c);
    if (/^(CM|LM)MIB\d/.test(font)) return styled("boldsymbol", c);
    if (/^(CM|LM)MI\d|Italic|Math-Italic/.test(font)) return styled("", c);
    if (/Bold/.test(font)) read.cautions.add("character");
    // 直立の単独の英字は後で見分ける。sin, lim, 文字による添字を先にまとめるため。
    if (/^(CM|LM)R\d/.test(font) && /^[A-Za-z]$/.test(c)) return { tex: c, kind: "roman", part: "upright" };
    return { tex: c, kind: /^[0-9]$/.test(c) ? undefined : "roman" };
  }
  if (/^[ℂℍℕℙℚℝℤ]$/.test(c)) return styled("mathbb", c.normalize("NFKC"));
  if (c === "ℎ") return styled("", "h");
  if ([...c].length !== 1) return null;
  for (const [start, count, cmd] of styles) {
    if (cp < start || cp >= start + count) continue;
    const normal = c.normalize("NFKC");
    if (!/^[a-zA-Z0-9]$/.test(normal)) return null;
    if (cmd === "mathbb" && !/^[A-Z]$/.test(normal) || cmd === "mathcal" && !/^[A-Z]$/.test(normal)) throw new CannotRead("unreadable");
    return styled(cmd, normal);
  }
  if (cp >= 0x1d6a8 && cp <= 0x1d7c9) {
    const tex = symbols.get(c.normalize("NFKC"));
    if (tex && cp >= 0x1d6e2 && cp < 0x1d71c) return { tex, kind: "letter" };
    if (tex && (cp < 0x1d6e2 || cp >= 0x1d71c && cp < 0x1d756)) return styled("boldsymbol", tex);
  }
  return null;
}

export function mark(ch: TextChar, read: Reading): Mark {
  const font = ch.font.name.replace(/^[A-Z]{6}\+/, "");
  const name = ch.font.type1?.glyph(ch.glyph) ?? ch.font.cff?.cff.glyphNames?.[ch.font.cff.glyph(ch.glyph)] ?? "";
  const letter = ch.text;
  if (letter.length > 8) throw new CannotRead("unreadable");
  if (name === "backslash" && /^(CM|LM)SY/.test(font)) return { tex: "\\setminus" };
  if (name === "vextendsingle" || name === "vextenddouble") return { tex: name === "vextendsingle" ? "|" : "\\|", kind: "piece", part: "vertical" };
  if (/^radical(tp|bt|vertex)$/.test(name)) return { tex: "\\sqrt", kind: "piece", part: name === "radicalvertex" ? "ex" : name.slice(-2) };
  const part = /^(paren|bracket|brace)(left|right)(tp|bt|ex|mid)$/.exec(name);
  if (part) return { tex: named[part[1]! + part[2]!]!, kind: "piece", part: part[3] };
  if (name === "braceex") return { tex: "", kind: "piece", part: "ex" };

  const large = /^(.*?)(Bigg|bigg|Big|big|text|display)$/.exec(name);
  let tex = large && Object.hasOwn(named, large[1]!) ? named[large[1]!] : symbols.get(letter);
  if (!tex && Object.hasOwn(greek, name) && /^(CM|LM)MI/.test(font)) tex = greek[name];
  if (!tex && !letter && Object.hasOwn(named, name)) tex = named[name];
  if (!tex) {
    const styledLetter = alphabet(letter, font, read);
    if (styledLetter) return styledLetter;
    if (/^[+\-*/=<>()[\]|.,:;!?]$/.test(letter)) return { tex: letter };
    const up = "⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ⁿⁱ";
    const down = "₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎";
    if (letter.length === 1 && (up.includes(letter) || down.includes(letter))) {
      return { tex: letter.normalize("NFKC").replace("−", "-"), part: up.includes(letter) ? "up" : "down" };
    }
    throw new CannotRead(/^[\p{Letter}\p{Mark}]+$/u.test(letter) ? "prose" : "unreadable");
  }
  if (tex === "\\sqrt") return { tex, kind: "root" };
  if (/^\\(i{1,3}nt|oint)$/.test(tex)) return { tex, kind: "integral" };
  if (/^\\(sum|prod|coprod|big[a-z]+)$/.test(tex)) return { tex, kind: "limit" };
  if (/^\\(not|vec|hat|bar|tilde|dot|ddot)$/.test(tex)) return { tex, kind: "accent" };
  if (large) return { tex, kind: "fence" };
  if (["\\$", "\\&", "\\#", "\\%"].includes(tex)) read.cautions.add("notation");
  return { tex, kind: /^\p{L}$/u.test(letter) ? "letter" : undefined };
}
