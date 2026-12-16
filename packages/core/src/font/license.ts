// フォントのライセンスの印：文書に埋め込んでよいか、埋め込んだ文書を編集してよいか（OpenType の OS/2 表の fsType）。
// CFF（Top DICT の PostScript）と Type 1（FontInfo）には、Adobe の約束で同じ値を /FSType として書く。
// 印があれば、そのとおりにする。印がなければ null：権利者が何も表明していないので、守るべき制限もない
// （docs/decisions.md の 2026-12-05 の決定。埋め込まれたフォントの多くに印がない）。

import type { PdfDocument } from "../document";
import { PdfDict, PdfName, PdfStream, type PdfObject } from "../objects";
import { FontProgramCache, type FontProgram } from "./program";

/**
 * 使い方の制限（fsType のビット 1〜3）
 * - installable：制限なし（どのビットも立っていない）
 * - editable：埋め込み、埋め込んだ文書を編集してよい
 * - preview：埋め込んでよいが、その文書は読むだけで開く（編集してはならない）
 * - restricted：権利者の許しなく埋め込んではならない
 */
export type EmbeddingUsage = "installable" | "editable" | "preview" | "restricted";

export interface EmbeddingPermission {
  readonly fsType: number;
  /** 複数のビットが立っていれば、いちばん緩いもの（OpenType の約束） */
  readonly usage: EmbeddingUsage;
  /** 部分だけの埋め込みを禁じる（ビット 8）：埋め込むならフォント全体 */
  readonly noSubsetting: boolean;
  /** 画像としてだけ埋め込める（ビット 9）：輪郭を埋め込んではならない */
  readonly bitmapOnly: boolean;
}

export function embeddingPermission(fsType: number): EmbeddingPermission {
  const usage: EmbeddingUsage = fsType & 0x0008 ? "editable" : fsType & 0x0004 ? "preview" : fsType & 0x0002 ? "restricted" : "installable";
  return { fsType, usage, noSubsetting: (fsType & 0x0100) !== 0, bitmapOnly: (fsType & 0x0200) !== 0 };
}

/** フォントのプログラムのライセンスの印。なければ null */
export function programPermission(program: FontProgram): EmbeddingPermission | null {
  let fsType: number | null;
  if (program.format === "Type1") fsType = program.type1.fsType;
  else if (program.format === "CFF") fsType = program.cff.fsType;
  else {
    const os2 = program.sfnt.table("OS/2");
    fsType = os2 && os2.length >= 10 ? (os2[8]! << 8) | os2[9]! : (program.cff?.fsType ?? null);
  }
  return fsType === null ? null : embeddingPermission(fsType);
}

/** 印が、そのフォントで文書を編集することを禁じる（「表示・印刷のみ」か「埋め込み禁止」） */
export const forbidsEditing = (permission: EmbeddingPermission | null): boolean => permission?.usage === "preview" || permission?.usage === "restricted";

/** 編集を禁じるフォント：埋め込まれたフォントのうち、印が「表示・印刷のみ」か「埋め込み禁止」のもの */
export interface ForbiddingFont {
  /** フォントの名前（/FontName。部分集合の印 "ABCDEF+" は除く） */
  readonly name: string;
  readonly permission: EmbeddingPermission;
}

/**
 * 文書（今の版で辿れるもの）に埋め込まれたフォントのうち、編集を禁じるもの（最初に見つけたもの）。なければ null。
 * 編集器は、そのフォントの字を含む行だけを編集させない（ユーザーの判断。docs/decisions.md 2026-12-08）。これは、
 * 文書を開いたときに知らせるのに使う
 */
export function forbiddingFont(doc: PdfDocument): ForbiddingFont | null {
  return inspectFonts(doc).license;
}

/** 編集器の初期化。利用条件の検査自体は毎回、新しい読み手で行う。 */
export function inspectFonts(doc: PdfDocument) {
  const programs = new FontProgramCache(doc);
  return { license: scan(doc, programs), programs };
}

function scan(doc: PdfDocument, programs: FontProgramCache): ForbiddingFont | null {
  const seen = new Set<PdfDict>();
  const check = (descriptor: PdfDict): ForbiddingFont | null => {
    if (seen.has(descriptor)) return null;
    seen.add(descriptor);
    const program = programs.load(descriptor, []);
    const permission = program ? programPermission(program) : null;
    if (!permission || !forbidsEditing(permission)) return null;
    const name = doc.resolve(descriptor.get("FontName"));
    return { name: name instanceof PdfName ? name.name.replace(/^[A-Z]{6}\+/, "") : "", permission };
  };
  // フォント記述子（埋め込みのプログラムを持つ辞書）を、間接オブジェクトとその中の直接の辞書・配列から探す
  const visit = (o: PdfObject | undefined, depth: number): ForbiddingFont | null => {
    if (depth > 32) return null;
    if (Array.isArray(o)) {
      for (const x of o) {
        const found = visit(x, depth + 1);
        if (found) return found;
      }
      return null;
    }
    const dict = o instanceof PdfStream ? o.dict : o instanceof PdfDict ? o : null;
    if (!dict) return null;
    if (dict.get("FontFile") !== undefined || dict.get("FontFile2") !== undefined || dict.get("FontFile3") !== undefined) {
      const found = check(dict);
      if (found) return found;
    }
    for (const v of dict.map.values()) {
      const found = visit(v, depth + 1);
      if (found) return found;
    }
    return null;
  };
  for (const [num, gen] of doc.reachableObjects()) {
    const found = visit(doc.getObject(num, gen) ?? undefined, 0);
    if (found) return found;
  }
  return null;
}
