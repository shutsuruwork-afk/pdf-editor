// 小さな Type 1 のフォントのプログラムを組み立てる（テスト用）：平文の部分・eexec で暗号化した Private と CharStrings・
// 終わりの 0 の並び。字形は絶対座標の線と曲線（helpers/cff.ts の CffStep）、charstring の先頭の乱数は 0。
import type { CffStep } from "./cff";

/** 暗号化（Type 1 §7.1） */
export function encrypt(data: Uint8Array, key: number): Uint8Array {
  const out = new Uint8Array(data.length);
  let r = key;
  for (let i = 0; i < data.length; i++) {
    const c = data[i]! ^ (r >> 8);
    out[i] = c;
    r = ((c + r) * 52845 + 22719) & 0xffff;
  }
  return out;
}

const num = (v: number): number[] =>
  v >= -107 && v <= 107 ? [v + 139] : v >= 108 && v <= 1131 ? [((v - 108) >> 8) + 247, (v - 108) & 0xff] : v >= -1131 && v <= -108 ? [((-v - 108) >> 8) + 251, (-v - 108) & 0xff] : [255, (v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];

/** 字形の charstring（hsbw sbx 幅、絶対座標の並びを相対で。輪郭ごとに closepath）。raw があれば、それをそのまま */
export function type1Charstring(g: { width: number; sbx?: number; path?: readonly CffStep[]; raw?: readonly number[] }): number[] {
  if (g.raw) return [...g.raw];
  const sbx = g.sbx ?? 0;
  const out = [...num(sbx), ...num(g.width), 13];
  let [x, y] = [sbx, 0];
  let open = false;
  for (const s of g.path ?? []) {
    if (s[0] === "m") {
      if (open) out.push(9);
      out.push(...num(s[1] - x), ...num(s[2] - y), 21);
      open = true;
    } else if (s[0] === "l") out.push(...num(s[1] - x), ...num(s[2] - y), 5);
    else out.push(...num(s[1] - x), ...num(s[2] - y), ...num(s[3] - s[1]), ...num(s[4] - s[2]), ...num(s[5] - s[3]), ...num(s[6] - s[4]), 8);
    [x, y] = s[0] === "c" ? [s[5], s[6]] : [s[1], s[2]];
  }
  if (open) out.push(9);
  out.push(14);
  return out;
}

const latin1 = (b: Uint8Array) => String.fromCharCode(...b);

/** Type 1 のプログラム。tokens は charstring の前後に書く言葉（RD・ND。TeX の書体は -| と |-） */
export function type1Font(o: {
  name?: string;
  glyphs: readonly { name: string; width: number; sbx?: number; path?: readonly CffStep[]; raw?: readonly number[] }[];
  subrs?: readonly (readonly number[])[];
  tokens?: readonly [rd: string, nd: string, np: string];
  form?: "binary" | "hex";
  matrix?: string;
}): Uint8Array {
  const [rd, nd, np] = o.tokens ?? ["RD", "ND", "NP"];
  const seal = (cs: readonly number[]) => latin1(encrypt(Uint8Array.from([0, 0, 0, 0, ...cs]), 4330));
  const subrs = o.subrs ?? [];
  const priv =
    `dup /Private 8 dict dup begin\n/${rd}{string currentfile exch readstring pop}executeonly def\n/${nd}{noaccess def}executeonly def\n/${np}{noaccess put}executeonly def\n/lenIV 4 def\n` +
    `/Subrs ${subrs.length} array\n${subrs.map((s, i) => `dup ${i} ${s.length + 4} ${rd} ${seal(s)} ${np}\n`).join("")}${nd}\n` +
    `2 index /CharStrings ${o.glyphs.length} dict dup begin\n${o.glyphs.map((g) => {
      const cs = seal(type1Charstring(g));
      return `/${g.name} ${cs.length} ${rd} ${cs} ${nd}\n`;
    }).join("")}end\nend\nreadonly put\nnoaccess put\ndup /FontName get exch definefont pop\nmark currentfile closefile\n`;
  const secret = encrypt(Uint8Array.from(`abcd${priv}`, (c) => c.charCodeAt(0)), 55665);
  const clear = `%!PS-AdobeFont-1.0: ${o.name ?? "Test"} 001.000\n11 dict begin\n/FontName /${o.name ?? "Test"} def\n/FontMatrix [${o.matrix ?? "0.001 0 0 0.001 0 0"}] readonly def\n/Encoding StandardEncoding def\ncurrentdict end\ncurrentfile eexec\n`;
  const tail = `\n${"0".repeat(64)}\n`.repeat(8) + "cleartomark\n";
  const body = o.form === "hex" ? [...secret].map((b) => b.toString(16).padStart(2, "0")).join("").replace(/.{64}/g, "$&\n") : latin1(secret);
  return Uint8Array.from(clear + body + tail, (c) => c.charCodeAt(0));
}
