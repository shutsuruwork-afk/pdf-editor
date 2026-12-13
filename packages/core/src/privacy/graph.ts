// §7.3、§7.5。見えている版の参照だけを辿る。値の一致と「その場所を変えてよいか」は別の問い。
// 間接参照された文字列があっても、文字列本体を上書きしない。確認した側の辞書からだけ外す。
import type { PageEntry, PdfDocument } from "../document";
import { PdfError } from "../errors";
import { deflate } from "../filters";
import { PdfDict, PdfName, PdfRef, PdfStream, PdfString, type PdfObject } from "../objects";
import { Findings, Terms, possibleText, suspectText, textString, type RemovalLocation, type TextRemoval } from "./report";

export function dictionary(doc: PdfDocument, raw: PdfObject | undefined): PdfDict | undefined {
  const v = doc.resolve(raw);
  return v instanceof PdfDict ? v : undefined;
}

export function name(doc: PdfDocument, raw: PdfObject | undefined): string | undefined {
  const v = doc.resolve(raw);
  return v instanceof PdfName ? v.name : undefined;
}

export function array(doc: PdfDocument, raw: PdfObject | undefined): PdfObject[] {
  const v = doc.resolve(raw);
  return Array.isArray(v) ? v : [];
}

// §12.8。署名の正しさを判定するものではない。書き直すと無効になるものを、編集前にも検出する。
function signature(doc: PdfDocument, item: PdfDict): boolean {
  return item.get("ByteRange") !== undefined || name(doc, item.get("Type")) === "Sig" ||
    (name(doc, item.get("FT")) === "Sig" && item.get("V") != null);
}

function permissionsSignature(doc: PdfDocument): boolean {
  const perms = dictionary(doc, doc.catalog?.get("Perms"));
  return !!perms && ["DocMDP", "UR", "UR3"].some(k => perms.get(k) != null);
}

/** 既存の署名を壊す本文の書き直しはしない。空の署名欄は既存の署名と区別する。 */
export function textEditRestriction(doc: PdfDocument): "permission" | "signature" | "unreadable" | null {
  if (!doc.mayModify || doc.needsPassword || doc.securityError || (doc.isEncrypted && !doc.security?.hasKey)) return "permission";
  if (doc.recovered || !doc.catalog) return "unreadable";
  if (permissionsSignature(doc)) return "signature";
  const pages = doc.getPages();
  if (!pages.length || !validTree(doc, pages)) return "unreadable";
  // /Fields に出ない証明署名・タイムスタンプや、部品の中に直接ある署名辞書も見る。
  const seen = new Set<object>();
  const todo: PdfObject[] = [doc.trailer];
  for (const [num, gen] of doc.reachableObjects()) todo.push(doc.getObject(num, gen));
  while (todo.length) {
    const v = todo.pop()!;
    if (!v || typeof v !== "object" || seen.has(v)) continue;
    seen.add(v);
    if (v instanceof PdfDict) {
      if (signature(doc, v)) return "signature";
      for (const item of v.map.values()) todo.push(item);
    } else if (Array.isArray(v)) {
      for (const item of v) todo.push(item);
    } else if (v instanceof PdfStream) todo.push(v.dict);
  }
  return null;
}

export class Scan {
  readonly pages: readonly PageEntry[];
  readonly terms: Terms;
  readonly invalidTree: boolean;
  readonly report: Findings;
  readonly objects = new Map<number, { ref: PdfRef; value: PdfObject }>();
  readonly readStrings = new WeakSet<PdfString>();
  readonly metadata = new Set<PdfStream>();
  readonly readStreams = new Set<PdfStream>();
  readonly touchedPages = new Map<number, Set<number>>();
  knockout = false;
  scripted = false;
  private readonly show = new Set<PdfDict>();
  private mayShowFields = false;
  private unknownShow = false;
  private readonly owner = new WeakMap<object, PdfRef>();
  private readonly ambiguous = new WeakSet<object>();
  private readonly uses = new Map<number, number>();
  private readonly changes = new Map<PdfDict, Map<string, PdfObject | undefined>>();
  private readonly data = new Map<PdfStream, { bytes: Uint8Array; compress: boolean }>();
  private readonly dirty = new Set<number>();
  signed = false;

  constructor(readonly doc: PdfDocument, removed: readonly TextRemoval[]) {
    if (doc.isEncrypted && !doc.security?.hasKey) throw new PdfError("authentication is required to check removed text");
    this.pages = doc.getPages();
    if (!this.pages.length || !doc.catalog) throw new PdfError("cannot audit a document without a page tree");
    this.invalidTree = !validTree(doc, this.pages);
    this.terms = new Terms(removed, this.pages.length);
    this.report = new Findings(this.pages.length);
    for (const [num, gen] of doc.reachableObjects()) {
      const ref = new PdfRef(num, gen);
      const value = doc.getObject(num, gen);
      this.objects.set(num, { ref, value });
      this.index(value, ref);
    }
    this.index(doc.trailer);
    if (permissionsSignature(doc)) this.signed = true;
    if (this.signed) this.report.add("signature", { area: "document" });
    if (!doc.mayModify) this.report.add("permission", { area: "document" });
    if (doc.recovered || this.invalidTree) this.report.add("unreadable", { area: "document" });
  }

  // 探索を間接オブジェクトの境界で止める。循環・同じ辞書を共有する親子があっても一度だけ読む。
  private index(value: PdfObject, ref?: PdfRef): void {
    const todo = [value];
    while (todo.length) {
      const item = todo.pop()!;
      if (!item || typeof item !== "object") continue;
      if (item instanceof PdfRef) {
        this.uses.set(item.num, (this.uses.get(item.num) ?? 0) + 1);
        continue;
      }
      if (ref) {
        if (this.owner.has(item)) this.ambiguous.add(item);
        this.owner.set(item, ref);
      }
      if (item instanceof PdfDict) {
        if (item.get("Metadata") !== undefined) {
          const stream = this.doc.resolve(item.get("Metadata"));
          if (stream instanceof PdfStream) this.metadata.add(stream);
          else this.report.add("unreadable", { area: "metadata", object: ref?.num });
        }
        const action = name(this.doc, item.get("S"));
        if (item.get("JS") || action === "JavaScript") this.scripted = true;
        // §12.6.4.10。一度 Hidden にされていても、/Hide /H false の対象なら表示される。
        // /T が文字列なら、その名前に対応する親子の欄を特定できない限り欄には手を出さない。
        if (action === "Hide" && item.get("H") !== undefined && this.doc.resolve(item.get("H")) !== true) {
          const target = this.doc.resolve(item.get("T"));
          for (const raw of Array.isArray(target) ? target : [target]) {
            const entry = this.doc.resolve(raw);
            if (entry instanceof PdfDict) this.show.add(entry);
            else if (entry instanceof PdfString) this.mayShowFields = true;
            else this.unknownShow = true;
          }
        }
        if (this.doc.resolve(item.get("K")) === true) this.knockout = true;
        if (signature(this.doc, item)) this.signed = true;
        for (const child of item.map.values()) todo.push(child);
      } else if (Array.isArray(item)) {
        for (const child of item) todo.push(child);
      } else if (item instanceof PdfStream) todo.push(item.dict);
    }
  }

  canBecomeVisible(annot: PdfDict, widget: boolean): boolean {
    return this.scripted || this.unknownShow || this.show.has(annot) || (widget && this.mayShowFields);
  }

  number(value: object): number | undefined {
    return this.owner.get(value)?.num;
  }

  shared(value: object): boolean {
    const ref = this.owner.get(value);
    return !ref || this.ambiguous.has(value) || (this.uses.get(ref.num) ?? 0) !== 1;
  }

  // 外側がストリームのとき、その辞書だけ差し替えて暗号化済みの raw を新しい平文にしない。
  replace(dict: PdfDict, key: string, value?: PdfObject): boolean {
    const num = this.number(dict);
    if (num === undefined || this.ambiguous.has(dict) || this.doc.isEncryptionObject(num) ||
        this.objects.get(num)?.value instanceof PdfStream) return false;
    let changes = this.changes.get(dict);
    if (!changes) this.changes.set(dict, changes = new Map());
    changes.set(key, value);
    this.dirty.add(num);
    return true;
  }

  replaceStream(stream: PdfStream, bytes: Uint8Array, compress = true): void {
    const num = this.number(stream);
    if (num === undefined || this.objects.get(num)?.value !== stream || this.data.has(stream)) {
      throw new PdfError("cannot replace an ambiguous stream");
    }
    this.dirty.add(num);
    this.data.set(stream, { bytes, compress });
  }

  /** §7.3.8：元の圧縮・予測子・外部ファイルの指定と、新しい中身を混ぜない。 */
  writable(stream: PdfStream): boolean {
    if (this.shared(stream) || stream.dict.get("F") !== undefined || this.doc.isEncryptionObject(this.number(stream)!)) return false;
    const filter = this.doc.resolve(stream.dict.get("Filter"));
    return (Array.isArray(filter) ? filter : [filter]).every(raw => name(this.doc, raw) !== "Crypt");
  }

  /** テキスト文字列の読みは、命令の中の属性でも辞書でも同じ。別の読みで一致すれば手を出さない。 */
  textMatches(value: PdfString, at: RemovalLocation) {
    this.readStrings.add(value);
    const text = textString(value);
    if (text === null) this.report.add("unknown-encoding", at);
    const other = suspectText(value.bytes);
    let ambiguous = !!other && other !== text;
    for (const candidate of possibleText(value, text, other)) {
      if (candidate === text) continue;
      for (const { target } of this.terms.matches(candidate)) {
        this.report.add("unknown-encoding", { ...at, target });
        ambiguous = true;
      }
    }
    const hits = text ? this.terms.matches(text) : [];
    if (!ambiguous) return hits;
    for (const { target } of hits) this.report.add("unknown-encoding", { ...at, target });
    return [];
  }

  /** 自動で消すのはその用途の値全体だけ。混在する文や、符号化の解釈に依存する一致は知らせる。 */
  field(dict: PdfDict, key: string, site: RemovalLocation, how: "remove" | "blank" | "visible" | "review"): void {
    const value = this.doc.resolve(dict.get(key));
    if (value === null) return;
    const at = { ...site, object: this.number(dict) };
    if (!(value instanceof PdfString)) {
      // §12.7.4。ボタンの /V は名前、複数選択は配列になり得る。表示できる候補を知らせ、
      // 書き出し値や選択肢への対応を推測で変えない。
      const values = Array.isArray(value) && site.area === "form" ? value : [value];
      for (const raw of values) {
        const item = this.doc.resolve(raw);
        if (item instanceof PdfName || item instanceof PdfString || typeof item === "number") {
          const candidates = item instanceof PdfString ? possibleText(item) : item instanceof PdfName
            ? [item.name, suspectText(Uint8Array.from(item.name, c => c.charCodeAt(0))) ?? ""] : [String(item)];
          for (const candidate of candidates) for (const { target } of this.terms.matches(candidate)) {
            this.report.add(how === "visible" ? "visible" : "unsupported", { ...at, target });
          }
        } else this.report.add("unsupported", at);
      }
      return;
    }
    const hits = this.textMatches(value, at);
    const exact = hits.find(x => x.kind === "exact");
    if (exact && (how === "remove" || how === "blank")) {
      const ok = this.replace(dict, key, how === "blank" ? new PdfString(new Uint8Array(), value.hex) : undefined);
      this.report.add(ok ? "hidden" : "unsupported", { ...at, target: exact.target });
      return;
    }
    for (const { target, kind } of hits) {
      const hint = how === "visible" ? "visible" : kind === "exact" ? "unsupported" : kind;
      this.report.add(hint, { ...at, target });
    }
  }

  /** 適用中だけ変更記録を借りる。公開関数が必ず元の印へ戻す。 */
  apply(): void {
    const rewrite = (item: PdfObject, depth: number): PdfObject => {
      if (depth > 256) throw new PdfError("object nesting is too deep for removal");
      if (item instanceof PdfStream) {
        const data = this.data.get(item);
        if (!data) return item;
        const packed = data.compress ? deflate(data.bytes) : data.bytes;
        const dict = new PdfDict(new Map(item.dict.map));
        if (data.compress) dict.map.set("Filter", new PdfName("FlateDecode"));
        else dict.map.delete("Filter");
        dict.map.set("Length", packed.length);
        for (const key of ["DecodeParms", "F", "FFilter", "FDecodeParms", "DL"]) dict.map.delete(key);
        return new PdfStream(dict, packed, 0);
      }
      if (Array.isArray(item)) return item.map(value => rewrite(value, depth + 1));
      if (!(item instanceof PdfDict)) return item;
      const copy = new PdfDict();
      const changes = this.changes.get(item);
      for (const [key, original] of item.map) {
        const value = changes?.has(key) ? changes.get(key) : original;
        if (value !== undefined) copy.map.set(key, rewrite(value, depth + 1));
      }
      return copy;
    };
    for (const num of this.dirty) {
      const { ref, value } = this.objects.get(num)!;
      this.doc.setObject(ref, rewrite(value, 0));
    }
  }
}

// §7.7.3。読めるところだけを返す getPages の振る舞いを「全部調べた」とはしない。
function validTree(doc: PdfDocument, pages: readonly PageEntry[]): boolean {
  const root = dictionary(doc, doc.catalog?.get("Pages"));
  if (!root || doc.resolve(root.get("Count")) !== pages.length) return false;
  const todo: { node: PdfDict; first?: number }[] = [{ node: root }];
  const seen = new Set<PdfDict>();
  let index = 0;
  while (todo.length) {
    const { node, first } = todo.pop()!;
    if (first !== undefined) {
      // /Count は直下の子の数ではなく、その部分木にあるページの総数。途中の分岐も確かめる。
      if (doc.resolve(node.get("Count")) !== index - first) return false;
      continue;
    }
    if (seen.has(node)) return false;
    seen.add(node);
    if (name(doc, node.get("Type")) === "Page") {
      const entry = pages[index++];
      if (!entry?.ref || entry.dict !== node) return false;
      continue;
    }
    const children = doc.resolve(node.get("Kids"));
    if (name(doc, node.get("Type")) !== "Pages" || !Array.isArray(children)) return false;
    todo.push({ node, first: index });
    for (let i = children.length - 1; i >= 0; i--) {
      const child = dictionary(doc, children[i]);
      if (!child || doc.resolve(child.get("Parent")) !== node) return false;
      todo.push({ node: child });
    }
  }
  return index === pages.length;
}
