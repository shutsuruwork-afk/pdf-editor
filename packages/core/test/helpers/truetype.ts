// 小さな TrueType のフォントを組み立てる（テスト用）。表は head・hhea・maxp・hmtx・loca・glyf と、頼めば cmap（形式 0。256 以上の字があれば形式 12）・post（形式 2）。
const u16 = (v: number) => [(v >> 8) & 255, v & 255];
const i16 = (v: number) => u16(v < 0 ? v + 0x10000 : v);
const u32 = (v: number) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
export type P = [x: number, y: number, on: boolean];

/** 単純グリフ（座標は 2 バイト、命令つき） */
export function simple(contours: P[][], instructions: number[] = [0xb0, 0x01]): number[] {
  const pts = contours.flat();
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  const out = [...i16(contours.length), ...i16(Math.min(...xs)), ...i16(Math.min(...ys)), ...i16(Math.max(...xs)), ...i16(Math.max(...ys))];
  let end = -1;
  for (const c of contours) out.push(...u16((end += c.length)));
  out.push(...u16(instructions.length), ...instructions);
  for (const p of pts) out.push(p[2] ? 1 : 0);
  let px = 0;
  for (const p of pts) (out.push(...i16(p[0] - px)), (px = p[0]));
  let py = 0;
  for (const p of pts) (out.push(...i16(p[1] - py)), (py = p[1]));
  return out;
}
/** 合成グリフ（部品は xy のずれ、2 バイト）。最後に命令 */
export function composite(parts: [gid: number, dx: number, dy: number][]): number[] {
  const out = [...i16(-1), ...i16(0), ...i16(0), ...i16(100), ...i16(100)];
  parts.forEach(([gid, dx, dy], i) => out.push(...u16(0x0001 | 0x0002 | (i < parts.length - 1 ? 0x0020 : 0x0100)), ...u16(gid), ...i16(dx), ...i16(dy)));
  out.push(...u16(1), 0xb0);
  return out;
}

export function font(o: { unitsPerEm?: number; revision?: number; glyphs: number[][]; advances: number[]; hmetrics?: number; long?: boolean; cmap?: [number, number, Record<number, number>][]; post?: string[] | null; extra?: Record<string, number[]> }): Uint8Array {
  const glyf: number[] = [];
  const offsets = [0];
  for (const g of o.glyphs) {
    glyf.push(...g);
    if (glyf.length % 2) glyf.push(0);
    offsets.push(glyf.length);
  }
  const n = o.glyphs.length;
  const hm = o.hmetrics ?? n;
  const head = new Array<number>(54).fill(0);
  head.splice(4, 4, ...u32(o.revision ?? 0x00010000));
  head.splice(18, 2, ...u16(o.unitsPerEm ?? 1000));
  head.splice(50, 2, ...u16(o.long ? 1 : 0));
  const tables: Record<string, number[]> = {
    head,
    hhea: [...new Array<number>(34).fill(0), ...u16(hm)],
    maxp: [...u32(0x00010000), ...u16(n), ...new Array<number>(26).fill(0)],
    hmtx: [...o.advances.slice(0, hm).flatMap((a) => [...u16(a), 0, 10]), ...o.advances.slice(hm).flatMap(() => [0, 10])],
    loca: offsets.flatMap((x) => (o.long ? u32(x) : u16(x / 2))),
    glyf,
    ...o.extra,
  };
  if (o.cmap) {
    const subs = o.cmap.map(([p, e, map]) => {
      // 256 以上の字があれば形式 12（字ごとに1つの組）
      const entries = Object.entries(map).map(([c, g]) => [Number(c), g] as const).sort((a, b) => a[0] - b[0]);
      if (entries.some(([c]) => c > 255)) {
        const groups = entries.flatMap(([c, g]) => [...u32(c), ...u32(c), ...u32(g)]);
        return { p, e: e === 1 ? 10 : e, data: [...u16(12), ...u16(0), ...u32(16 + groups.length), ...u32(0), ...u32(entries.length), ...groups] };
      }
      const t = new Array<number>(256).fill(0);
      for (const [c, g] of Object.entries(map)) t[Number(c)] = g;
      return { p, e, data: [...u16(0), ...u16(262), ...u16(0), ...t] };
    });
    const cmap = [...u16(0), ...u16(subs.length)];
    let at = 4 + subs.length * 8;
    for (const s of subs) (cmap.push(...u16(s.p), ...u16(s.e), ...u32(at)), (at += s.data.length));
    for (const s of subs) cmap.push(...s.data);
    tables.cmap = cmap;
  }
  if (o.post) {
    const post = [...u32(0x00020000), ...new Array<number>(28).fill(0), ...u16(n)];
    const extra: string[] = [];
    for (const name of o.post) post.push(...u16(name === ".notdef" ? 0 : 258 + extra.push(name) - 1));
    for (const s of extra) post.push(s.length, ...Array.from(s, (c) => c.charCodeAt(0)));
    tables.post = post;
  }
  const tags = Object.keys(tables).sort();
  const out = [...u32(0x00010000), ...u16(tags.length), 0, 0, 0, 0, 0, 0];
  let offset = 12 + tags.length * 16;
  const body: number[] = [];
  for (const tag of tags) {
    const t = tables[tag]!;
    out.push(...Array.from(tag, (c) => c.charCodeAt(0)), 0, 0, 0, 0, ...u32(offset), ...u32(t.length));
    body.push(...t);
    while (body.length % 4) body.push(0);
    offset = 12 + tags.length * 16 + body.length;
  }
  return Uint8Array.from([...out, ...body]);
}

export const square = (x0: number, y0: number, x1: number, y1: number): P[] => [[x0, y0, true], [x0, y1, true], [x1, y1, true], [x1, y0, true]];
export const empty: number[] = [];
