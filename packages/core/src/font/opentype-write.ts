// CFF の輪郭の OpenType（OTTO）のプログラムに字形を書き足す（Phase 3：元のフォントにない字の補完）。
//
// 字形は CFF の表に書き足し（cff-write.ts）、字形の数（maxp）・寸法（hhea・hmtx、あれば vhea・vmtx：truetype-write.ts の
// extendMetrics）・名前（post）・字形の範囲（head）を合わせる。ほかの表（cmap・GSUB・GPOS・OS/2 など）は前からの字形
// だけを指すので、バイト列のまま写す。DSIG（署名）は中身が変わると合わなくなるので除く。
// PDF の合成フォント（CIDFontType0）に OpenType を埋め込む文書がある（FontFile3 の OpenType、または CIDFontType0C と
// 名乗る OpenType：Ghostscript の書き出す論文など）。

import { Bytes, FontFormatError } from "./binary";
import { appendCffGlyphs, type AppendedCffGlyphs, type CffGlyphToAdd } from "./cff-write";
import { parseCff } from "./cff";
import { parseSfnt } from "./sfnt";
import { extendMetrics, extendPost, tableTags, writeSfnt } from "./truetype-write";
import { runType2 } from "./type2";

/**
 * OpenType（CFF の輪郭）のプログラム data に字形を書き足した、新しいプログラムを返す。グリフ番号・送り幅（CFF の単位）は
 * appendCffGlyphs と同じ。書けないときは FontFormatError
 */
export function appendOpenTypeGlyphs(data: Uint8Array, glyphs: readonly CffGlyphToAdd[]): AppendedCffGlyphs {
  if (new Bytes(data, "OpenType").tag(0) !== "OTTO") throw new FontFormatError("OpenType: not a CFF OpenType font");
  const target = parseSfnt(data);
  const cff = target.table("CFF ");
  const maxp = target.table("maxp");
  const head = target.table("head");
  if (!cff || !maxp || maxp.length < 6 || !head || head.length < 54) throw new FontFormatError("OpenType: CFF, maxp or head is missing");
  const n = new Bytes(maxp, "OpenType maxp").u16(4);
  const before = parseCff(cff);
  if (before.charStrings.length !== n) throw new FontFormatError("OpenType: maxp and CFF count the glyphs differently");
  const appended = appendCffGlyphs(cff, glyphs);
  const after = parseCff(appended.data);
  const total = n + glyphs.length;
  if (after.charStrings.length !== total || appended.gids.some((g, i) => g !== n + i)) throw new FontFormatError("OpenType: the glyphs were not added at the end");

  // 寸法：CFF の単位からフォントの単位（unitsPerEm）へ。字形の範囲は輪郭の点（制御点を含む）から
  const written = appended.gids.map((gid, i) => {
    const scale = (after.fontMatrices[after.fdOf(gid)] ?? after.fontMatrix)[0]! * target.unitsPerEm;
    const p = after.privates[after.fdOf(gid)] ?? { localSubrs: [], defaultWidthX: 0, nominalWidthX: 0 };
    const run = runType2(after.charStrings[gid]!, { localSubrs: p.localSubrs, globalSubrs: after.globalSubrs, nominalWidthX: p.nominalWidthX, defaultWidthX: p.defaultWidthX });
    let bbox: number[] | null = null;
    for (const s of run.path) {
      const xs = s.op === "curve" ? [s.x1, s.x2, s.x] : [s.x];
      const ys = s.op === "curve" ? [s.y1, s.y2, s.y] : [s.y];
      const [x0, y0, x1, y1] = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)].map((v) => Math.round(v * scale));
      bbox = bbox ? [Math.min(bbox[0]!, x0!), Math.min(bbox[1]!, y0!), Math.max(bbox[2]!, x1!), Math.max(bbox[3]!, y1!)] : [x0!, y0!, x1!, y1!];
    }
    return { advance: Math.max(0, Math.round(appended.advances[i]! * scale)), lsb: bbox ? bbox[0]! : 0, bbox };
  });

  const tables = new Map<string, Uint8Array>();
  for (const tag of tableTags(data)) {
    const t = target.table(tag);
    if (t) tables.set(tag, t);
  }
  tables.delete("DSIG");
  tables.set("CFF ", appended.data);
  for (const [tag, table] of extendMetrics(target, n, written)) tables.set(tag, table);
  const newMaxp = maxp.slice();
  new DataView(newMaxp.buffer).setUint16(4, total);
  tables.set("maxp", newMaxp);
  const newHead = head.slice();
  const dv = new DataView(newHead.buffer);
  for (const w of written) {
    if (!w.bbox) continue;
    dv.setInt16(36, Math.min(dv.getInt16(36), w.bbox[0]!));
    dv.setInt16(38, Math.min(dv.getInt16(38), w.bbox[1]!));
    dv.setInt16(40, Math.max(dv.getInt16(40), w.bbox[2]!));
    dv.setInt16(42, Math.max(dv.getInt16(42), w.bbox[3]!));
  }
  tables.set("head", newHead);
  const post = target.table("post");
  if (post) {
    // 名前：名前で引くフォントは CFF に書いた名前、CID-keyed は "cid<CID>"
    const names = glyphs.map((g, i) => [n + i, g.name ?? (g.cid !== undefined ? `cid${g.cid}` : `glyph${n + i}`)] as const);
    tables.set("post", extendPost(post, n, names, total));
  }
  return { data: writeSfnt(data, tables), gids: appended.gids, advances: appended.advances };
}
