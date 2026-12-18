// ページごとの写し：ページの内容（原本）から、そのページに載らないものを消したページを作る。
// 設計は docs/decisions.md の「ページをまたぐ流れの設計」。
//
// 行が増えて、ページに収まらなくなった分は、すぐ後ろに足した続きのページに載せる。どのページの内容も、原本の写しから、
// 載らないものを消して作る。描く命令を、別のコンテンツへ写して作り直さない：字も図形も、それより前の命令が作った
// 状態（書体・色・座標系・切り抜き。§8.4・§9.3）の中で描かれていて、命令だけを抜き出しても、同じには描けない。
// 消すだけなら、残したものは、元と同じ状態の中で、元と同じ命令が描く。
//
// 消し方（どれも、消したものが文書に残らない：見えなくするだけにしない。検索・写し取り・読み上げに、2度出てこない）：
//   - 字：字を描く命令（Tj・TJ・'・"）から、字を外す（書き戻しと同じ道具 patchContent：残す字は、元のペンの位置に置く）。
//   - 図形：塗る・線を引く命令（§8.5.3）を、n（描かずに経路を終える）に替える。経路を作る命令と、切り抜き（W・W*）は
//     そのまま：後ろの命令の状態は変わらない。
//   - 画像・シェーディング：描く命令（Do・インライン画像・sh）を外す。
//   - フォーム（§8.10）：中のものがすべて載らなければ、Do を外す。一部だけ載るなら、フォームの写しを作って、中から
//     消す（呼んだ側の資源の、その名前の指す先を写しに替える。同じ名前をほかの Do も使っていれば、その Do だけを
//     新しい名前に書き換える）。すべて載るなら、何もしない。
//   - 注釈（§12.5）：ページの注釈の並び（/Annots）から外す。ポップアップの窓は、親の注釈と同じページ。
// 消すと、残したものの描かれ方が変わるのは、字の形での切り抜き（§9.4.3）だけ：切り抜く字と、その中に描くものは、
// 1つのもの（分けて載せる写しは、作らない：EditError）。ほかの消す命令（字を描く・塗る・画像を描く）は、後ろの
// 命令の状態を変えない（ペンの送りは、patchContent が元の位置に置き直す）。

import { pageContent } from "../content/page";
import { parseContent, type ContentOp } from "../content/parse";
import type { PdfDocument } from "../document";
import { PdfError } from "../errors";
import { PdfDict, PdfName, PdfRef, type PdfObject } from "../objects";
import type { PageText, TextRun } from "../text/extract";
import { formatName } from "../writer";
import type { PlacedAnnotation } from "./annotations";
import type { ContentEdit } from "./graphics";
import { EditError, contentStream, originalGlyphs, patchContent, type PlacedGlyph } from "./patch";

/**
 * ページに載せるもの。字・図形・画像は PageText の番号（ページの内容と、その中のフォームのもの。注釈の外観の中の
 * ものは、注釈と一緒：聞かれない）、注釈は pageAnnotations の番号
 */
export interface SheetKeep {
  readonly char: (index: number) => boolean;
  readonly shape: (index: number) => boolean;
  readonly image: (index: number) => boolean;
  readonly annotation: (index: number) => boolean;
  /** 読み取りに入らない注釈（範囲のないもの・壊れたもの）を、このページに残すか（元のページだけが残す） */
  readonly others: boolean;
}

const PAINTS = new Set(["S", "s", "f", "F", "f*", "B", "B*", "b", "b*"]);
const bytesOf = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const NOTHING = new Uint8Array(0);

/**
 * ページ page（原本。text は、その読み取り）から、keep のものだけを載せたページの辞書を作る。足したオブジェクト
 * （書き直したコンテンツ・フォームの写し）は、文書に作る。すべて載るなら、page をそのまま返す。
 * 作れなければ（内容を最後まで読めていない・展開できない・推測で読んだ内容を書き直すことになる）EditError
 */
export function deriveSheet(doc: PdfDocument, page: PdfDict, text: PageText, annotations: readonly PlacedAnnotation[], keep: SheetKeep): PdfDict {
  if (!text.complete) throw new EditError("the page was not read to its end");
  const { executions } = text;
  /** 実行ごとの、じかに描いたもの */
  const runs = new Map<number, TextRun[]>();
  const shapes = new Map<number, number[]>();
  const images = new Map<number, number[]>();
  const children = new Map<number, number[]>();
  const push = <T>(map: Map<number, T[]>, key: number, value: T) => (map.get(key) ?? map.set(key, []).get(key)!).push(value);
  for (const r of text.runs) if (!r.fromAnnotation) push(runs, r.execution, r);
  text.shapes.forEach((s, i) => !s.fromAnnotation && push(shapes, s.execution, i));
  text.images.forEach((s, i) => !s.fromAnnotation && push(images, s.execution, i));
  executions.forEach((e, i) => e.caller && !e.fromAnnotation && push(children, e.caller.execution, i));
  /** 実行（と、その中のフォーム）の、載るものと載らないものの数 */
  const counted = new Map<number, { kept: number; gone: number }>();
  const count = (execution: number, depth = 0): { kept: number; gone: number } => {
    const known = counted.get(execution);
    if (known) return known;
    const out = { kept: 0, gone: 0 };
    const add = (kept: boolean) => (kept ? out.kept++ : out.gone++);
    for (const r of runs.get(execution) ?? []) for (let i = r.first; i < r.first + r.count; i++) add(keep.char(i));
    for (const i of shapes.get(execution) ?? []) add(keep.shape(i));
    for (const i of images.get(execution) ?? []) add(keep.image(i));
    if (depth > 64) throw new EditError("form XObjects are nested too deeply");
    for (const c of children.get(execution) ?? []) {
      const inner = count(c, depth + 1);
      out.kept += inner.kept;
      out.gone += inner.gone;
    }
    counted.set(execution, out);
    return out;
  };

  /** 実行の内容から、載らないものを消す。返すのは、書き直した内容（変わらなければ null）と、替えた資源（替えなければ null） */
  const derive = (execution: number): { data: Uint8Array | null; resources: PdfDict | null } => {
    const at = executions[execution]!;
    if (count(execution).gone === 0) return { data: null, resources: null };
    if (at.guessed) throw new EditError(`content that was read by guessing cannot be rewritten: ${at.guessed}`);
    let data: Uint8Array;
    if (at.stream) {
      try {
        data = doc.decodeStream(at.stream);
      } catch (e) {
        if (e instanceof PdfError) throw new EditError(`a form XObject cannot be decoded: ${e.message}`);
        throw e;
      }
    } else {
      const content = pageContent(doc, page);
      if (content.parts.some((p) => p.error)) throw new EditError("a content stream of the page cannot be decoded");
      if (content.parts.some((p) => p.guessed)) throw new EditError("content that was read by guessing cannot be rewritten");
      data = content.data;
    }
    const ops = parseContent(data);
    const edits = new Map<number, ContentEdit>();
    const replace = (op: ContentOp | undefined, operators: ReadonlySet<string> | string, bytes: Uint8Array) => {
      if (!op || !(typeof operators === "string" ? op.operator === operators : operators.has(op.operator))) throw new EditError("an operator of the content is not where it was read");
      edits.set(op.start, { start: op.start, end: op.end, bytes });
    };
    for (const i of shapes.get(execution) ?? []) if (!keep.shape(i)) replace(ops[text.shapes[i]!.op], PAINTS, bytesOf("n"));
    // 1つの命令が描いた図形は、1つのもの：載る・載らないが分かれていたら、写しを作れない
    for (const i of shapes.get(execution) ?? []) if (keep.shape(i) && edits.has(ops[text.shapes[i]!.op]?.start ?? -1)) throw new EditError("a path is both kept and erased");
    for (const i of images.get(execution) ?? []) {
      const image = text.images[i]!;
      if (!keep.image(i)) replace(ops[image.op], image.kind === "image" ? "Do" : image.kind === "inline" ? "BI" : "sh", NOTHING);
    }
    // フォーム：すべて載らなければ Do を外し、一部だけ載るなら写しを描かせる
    const nameOf = (o: ContentOp | undefined) => (o?.operator === "Do" && o.operands[0] instanceof PdfName ? o.operands[0].name : null);
    const copies: { readonly op: ContentOp; readonly name: string; readonly copy: PdfRef }[] = [];
    for (const c of children.get(execution) ?? []) {
      const inner = count(c);
      const caller = executions[c]!.caller!;
      const op = ops[caller.op];
      if (inner.gone === 0) continue;
      if (nameOf(op) !== caller.name) throw new EditError("the operator that draws a form XObject is not found");
      if (inner.kept === 0) {
        replace(op, "Do", NOTHING);
        continue;
      }
      const stream = executions[c]!.stream;
      if (!stream) throw new EditError("a form XObject has no stream");
      const made = derive(c);
      const dict = new PdfDict(new Map(stream.dict.map));
      if (made.resources) dict.map.set("Resources", made.resources);
      const body = made.data ?? doc.decodeStream(stream);
      copies.push({ op: op!, name: caller.name, copy: doc.createObject(contentStream(doc, dict, body)) });
    }
    // 字の形での切り抜き（§9.4.3）：描画モード 4〜7 の字は、テキストオブジェクトの終わり（ET）で切り抜きに加わり、
    // 囲む q の対の終わり（Q。§8.4.2）まで、後ろに描くものを切り抜く。その字を消すと、切り抜きが変わる（1つも
    // 残らなければ、切り抜かなくなる）：その切り抜きの中に描くものが載るなら、元と同じには描けない
    const clippers = (runs.get(execution) ?? []).filter((r) => r.renderMode >= 4 && r.renderMode <= 7 && r.count > 0);
    const erasedClipper = new Set<number>();
    for (const r of clippers) for (let i = r.first; i < r.first + r.count; i++) if (!keep.char(i)) erasedClipper.add(r.op);
    if (erasedClipper.size > 0) {
      /** 命令ごとの、変わってしまう切り抜きの中か */
      const under = new Uint8Array(ops.length);
      const scopes: number[] = [];
      let depth = 0;
      let broken = false;
      ops.forEach((o, i) => {
        if (o.operator === "q") depth++;
        else if (o.operator === "Q") {
          if (depth > 0) depth--;
          while (scopes.length > 0 && scopes[scopes.length - 1]! > depth) scopes.pop();
        } else if (o.operator === "BT") broken = false;
        else if (o.operator === "ET") {
          if (broken) scopes.push(depth);
          broken = false;
        } else if (erasedClipper.has(i)) broken = true;
        if (scopes.length > 0) under[i] = 1;
      });
      const clipped = (kept: boolean, op: number) => {
        if (kept && under[op]) throw new EditError("something is drawn through the shapes of glyphs that are erased");
      };
      for (const r of runs.get(execution) ?? []) for (let i = r.first; i < r.first + r.count; i++) clipped(keep.char(i), r.op);
      for (const i of shapes.get(execution) ?? []) clipped(keep.shape(i), text.shapes[i]!.op);
      for (const i of images.get(execution) ?? []) clipped(keep.image(i), text.images[i]!.op);
      for (const c of children.get(execution) ?? []) clipped(count(c).kept > 0, executions[c]!.caller!.op);
    }
    let resources: PdfDict | null = null;
    if (copies.length > 0) {
      const current = doc.resolve(at.resources?.get("XObject"));
      const xobjects = new PdfDict(new Map(current instanceof PdfDict ? current.map : []));
      /** その名前を、消さない Do がいくつ使っているか */
      const users = new Map<string, number>();
      for (const o of ops) {
        const name = nameOf(o);
        if (name !== null && edits.get(o.start)?.bytes !== NOTHING) users.set(name, (users.get(name) ?? 0) + 1);
      }
      for (const { op, name, copy } of copies) {
        if (users.get(name) === 1) {
          xobjects.map.set(name, copy);
          continue;
        }
        let fresh = name;
        for (let i = 1; xobjects.map.has(fresh); i++) fresh = `${name}-${i}`;
        xobjects.map.set(fresh, copy);
        edits.set(op.start, { start: op.start, end: op.end, bytes: bytesOf(`${formatName(fresh)} Do`) });
      }
      resources = new PdfDict(new Map(at.resources?.map ?? []));
      resources.map.set("XObject", xobjects);
    }
    const patches = new Map<TextRun, PlacedGlyph[]>();
    for (const run of runs.get(execution) ?? []) {
      const all = originalGlyphs(run, text.chars);
      const kept = all.filter((g) => keep.char(g.source!));
      if (kept.length !== all.length) patches.set(run, kept);
    }
    if (patches.size === 0 && edits.size === 0) return { data: null, resources };
    const patched = patchContent(data, ops, runs.get(execution) ?? [], text.chars, patches, { edits: [...edits.values()].sort((a, b) => a.start - b.start) });
    return { data: patched, resources };
  };

  const out = new PdfDict(new Map(page.map));
  let changed = false;
  if (executions.length > 0) {
    const made = derive(0);
    if (made.data) {
      out.map.set("Contents", doc.createObject(contentStream(doc, new PdfDict(), made.data)));
      changed = true;
    }
    if (made.resources) {
      out.map.set("Resources", made.resources);
      changed = true;
    }
  }
  // 注釈の並び。ポップアップの窓（§12.5.6.14）は、親の注釈と同じページ
  const listed = doc.resolve(page.get("Annots"));
  if (Array.isArray(listed)) {
    const placedAt = new Map(annotations.map((a, i) => [a.item, i]));
    const refAt = new Map<string, number>();
    listed.forEach((item, k) => item instanceof PdfRef && !refAt.has(`${item.num} ${item.gen}`) && refAt.set(`${item.num} ${item.gen}`, k));
    const stays = (k: number, depth = 0): boolean => {
      const index = placedAt.get(k);
      if (index !== undefined) return keep.annotation(index);
      const annot = doc.resolve(listed[k]);
      const parent = annot instanceof PdfDict ? annot.get("Parent") : undefined;
      const type = annot instanceof PdfDict ? doc.resolve(annot.get("Subtype")) : null;
      if (depth < 4 && type instanceof PdfName && type.name === "Popup" && parent instanceof PdfRef) {
        const of = refAt.get(`${parent.num} ${parent.gen}`);
        if (of !== undefined && of !== k) return stays(of, depth + 1);
      }
      // 同じ注釈をもう一度並べたもの（読み取りは、最初の1つだけ）は、最初のものと同じページ
      const item = listed[k];
      const first = item instanceof PdfRef ? refAt.get(`${item.num} ${item.gen}`) : undefined;
      if (first !== undefined && first !== k) return stays(first, depth + 1);
      return keep.others;
    };
    const rest: PdfObject[] = listed.filter((_, k) => stays(k));
    if (rest.length !== listed.length) {
      if (rest.length > 0) out.map.set("Annots", rest);
      else out.map.delete("Annots");
      changed = true;
    }
  }
  return changed ? out : page;
}

/**
 * 確かめ：写しを読み直すと（sheet）、載せたものが、原本（master）と同じ並び・同じ位置にあり、ほかのものがない。
 * 合っていれば null、合わなければ理由。注釈の外観の中のものは、その注釈が載っていれば載る。
 * 字の位置は、1ビットも違わないこと。tolerance があれば、その割合までの違いは認める：編集した原本の字は、ペンの
 * 送りを足し合わせた位置にある（100.00000000000001 など）。前の字を消すと、同じ字が、足し合わせずに置かれる（100）。
 * 編集器は、書き戻しの確かめ（verifyWritten）が変えない字に認めるのと同じ幅を渡す
 */
export function verifySheet(master: PageText, sheet: PageText, annotations: readonly PlacedAnnotation[], keep: SheetKeep, tolerance = 0): string | null {
  const key = (r: PdfRef | null) => (r ? `${r.num} ${r.gen}` : "");
  const annotated = new Map(annotations.map((a, i) => [key(a.ref), i]));
  const ofAnnotation = (s: { readonly annotation: PdfRef | null }) => {
    const index = s.annotation ? annotated.get(key(s.annotation)) : undefined;
    return index === undefined ? keep.others : keep.annotation(index);
  };
  const chars = master.chars.filter((c, i) => (c.source.fromAnnotation ? ofAnnotation(c.source) : keep.char(i)));
  if (sheet.chars.length !== chars.length) return `the sheet has ${sheet.chars.length} glyphs, not ${chars.length}`;
  for (let i = 0; i < chars.length; i++) {
    const [a, b] = [chars[i]!, sheet.chars[i]!];
    if (a.glyph.code !== b.glyph.code || a.text !== b.text || a.fontSize !== b.fontSize || a.renderMode !== b.renderMode) return `glyph ${i} of the sheet is not the one kept`;
    if (!a.matrix.every((v, k) => v === b.matrix[k] || Math.abs(v - b.matrix[k]!) <= tolerance * Math.max(1, Math.abs(v)))) return `glyph ${i} of the sheet is not where it was`;
  }
  const sameBox = (a: readonly number[] | null, b: readonly number[] | null) => (a === null || b === null ? a === b : a.every((v, k) => v === b[k]));
  const shapes = master.shapes.filter((s, i) => (s.fromAnnotation ? ofAnnotation(s) : keep.shape(i)));
  if (sheet.shapes.length !== shapes.length) return `the sheet has ${sheet.shapes.length} shapes, not ${shapes.length}`;
  for (let i = 0; i < shapes.length; i++) {
    const [a, b] = [shapes[i]!, sheet.shapes[i]!];
    if (!sameBox(a.box, b.box) || a.lines.length !== b.lines.length || !a.lines.every((v, k) => v === b.lines[k]) || a.curves !== b.curves || !a.fill !== !b.fill || !a.stroke !== !b.stroke) return `shape ${i} of the sheet is not the one kept`;
  }
  const images = master.images.filter((s, i) => (s.fromAnnotation ? ofAnnotation(s) : keep.image(i)));
  if (sheet.images.length !== images.length) return `the sheet has ${sheet.images.length} images, not ${images.length}`;
  for (let i = 0; i < images.length; i++) {
    const [a, b] = [images[i]!, sheet.images[i]!];
    if (a.kind !== b.kind || !sameBox(a.box, b.box)) return `image ${i} of the sheet is not the one kept`;
  }
  return null;
}
