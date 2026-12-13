import { empty, font, simple, square } from "./truetype";

/** Deterministic format 12 cmap. No machine or network fonts in ordinary tests. */
export function proofFace(extra = "日本。、「」茶登録•π×", advance = 600) {
  const cps = [...new Set([...Array.from({length:95}, (_,i)=>i+32), ...[...extra].map(c=>c.codePointAt(0)!)])].sort((a,b)=>a-b);
  const b = (n: number) => [(n>>>24)&255,(n>>>16)&255,(n>>>8)&255,n&255];
  const groups = cps.flatMap(cp=>[...b(cp),...b(cp),...b(cp===32?2:1)]);
  const cmap = [0,0,0,1, 0,3,0,10, ...b(12), 0,12,0,0,...b(16+groups.length),...b(0),...b(cps.length),...groups];
  return font({
    glyphs: [empty,simple([square(-50,-160,480,730)]),empty],
    advances: [600,advance,250],extra:{cmap},
  });
}
