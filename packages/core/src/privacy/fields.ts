// 見つかったキーだけでは用途が決まらない。/T はしおりではなく構造の表題や欄の部分名にもなる。
// 辿ってきた木と、編集すると表示や動作が変わるかで扱いを分ける。
import { PdfDict, PdfName, PdfRef, PdfStream, PdfString, type PdfObject } from "../objects";
import { array, dictionary, name, type Scan } from "./graph";
import { possibleText, type RemovalArea, type RemovalLocation } from "./report";

export function fields(scan: Scan): void {
  const { doc, report } = scan;
  const catalog = doc.catalog!;
  // §14.3.3 文書情報。日時・規格の版・任意のキーは意味が違うので自動で外さない。
  const info = dictionary(doc, doc.trailer.get("Info"));
  if (info) {
    for (const key of ["Title", "Subject", "Author", "Keywords", "Creator", "Producer"]) {
      scan.field(info, key, { area: "info" }, scan.shared(info) ? "review" : "remove");
    }
  }
  // §12.3.3 しおりの /Title は必須。子・飛び先を失わないよう、空の表題にする。
  const first = dictionary(doc, catalog.get("Outlines"))?.get("First");
  walk(scan, first, ["First", "Next"], "outline", entry => {
    scan.field(entry, "Title", { area: "outline" }, "blank");
  });
  // §14.7・§14.9 構造要素の説明と代替テキスト。属性・ID・MCID には触らない。
  const tree = dictionary(doc, catalog.get("StructTreeRoot"));
  walk(scan, tree?.get("K"), ["K"], "structure", entry => {
    const type = name(doc, entry.get("Type"));
    if (type ? type !== "StructElem" : !name(doc, entry.get("S"))) return;
    for (const key of ["ActualText", "Alt", "E", "T"]) scan.field(entry, key, { area: "structure" }, "remove");
  });

  const form = dictionary(doc, catalog.get("AcroForm"));
  const interactive = scan.scripted || !!(form?.get("XFA") || form?.get("CO") || catalog.get("AA") ||
    dictionary(doc, catalog.get("Names"))?.get("JavaScript"));
  const widgets = new Set<PdfDict>();
  for (const [page, { dict }] of scan.pages.entries()) {
    // §12.3.4 古い縮小画像は変更したページのキャッシュだけを破棄。画像の本体を上書きしない。
    const thumb = doc.resolve(dict.get("Thumb"));
    if (thumb && scan.terms.edited.has(page)) {
      const at: RemovalLocation = { area: "thumbnail", page, object: scan.number(dict) };
      // /Thumb の画像では /Type と /Subtype は省略できる（§12.3.4）。別用途の指定があれば外さない。
      const image = thumb instanceof PdfStream && (thumb.dict.get("Type") === undefined ||
        name(doc, thumb.dict.get("Type")) === "XObject") && (thumb.dict.get("Subtype") === undefined ||
        name(doc, thumb.dict.get("Subtype")) === "Image") && ["Width", "Height"].every(key => {
          const size = doc.resolve(thumb.dict.get(key));
          return typeof size === "number" && Number.isInteger(size) && size > 0;
        });
      if (image && scan.replace(dict, "Thumb")) {
        report.add("hidden", at);
        if (!scan.shared(thumb)) scan.readStreams.add(thumb);
        else report.add("shared", at);
      } else report.add("unsupported", at);
    } else if (thumb) {
      report.add("uninspected", { area: "thumbnail", page, object: scan.number(dict) });
      if (thumb instanceof PdfStream && !scan.shared(thumb)) scan.readStreams.add(thumb);
    }
    for (const ref of array(doc, dict.get("Annots"))) {
      const annot = dictionary(doc, ref);
      if (!annot) {
        report.add("unreadable", { area: "annotation", page });
        continue;
      }
      const widget = name(doc, annot.get("Subtype")) === "Widget";
      if (widget) widgets.add(annot);
      const flags = doc.resolve(annot.get("F"));
      // §12.5.3。NoView は印刷・ポインターで表示しうる。Hidden とは区別する。
      const hidden = typeof flags === "number" && (flags & 2) !== 0;
      const locked = typeof flags === "number" && (flags & (64 | 128 | 512)) !== 0;
      const allowed = !locked && (!doc.isEncrypted || doc.security?.allows(6));
      const how = !hidden ? "visible" : !allowed || annot.get("Popup") ? "review"
        : name(doc, annot.get("Subtype")) === "FreeText" ? "blank" : "remove";
      for (const key of widget ? ["Contents"] : ["Contents", "T", "Subj"]) {
        scan.field(annot, key, { area: "annotation", page }, how);
      }
      if (annot.get("RC")) scan.field(annot, "RC", { area: "annotation", page }, "review");
      if (widget) {
        // 欄名 /T は計算式・外部データとの結び付き。消す対象にしない。
        const ff = doc.resolve(annot.get("Ff"));
        const simple = !interactive && (ff === null || (typeof ff === "number" && (ff & 3) === 0)) &&
          name(doc, annot.get("FT")) === "Tx" && !annot.get("AP") && !annot.get("Parent") &&
          !annot.get("Kids") && !annot.get("AA") && !annot.get("A") && !annot.get("RV");
        for (const key of ["TU", "V", "DV", "RV"]) {
          const mode = !hidden ? "visible" : allowed && simple ? "blank" : "review";
          scan.field(annot, key, { area: "form", page }, mode);
        }
      }
    }
  }
  // §12.7。親・子を介して別ページに表示される可能性のある欄は、値を壊さず知らせる。
  if (form?.get("XFA")) report.add("uninspected", { area: "form" });
  walk(scan, form?.get("Fields"), ["Kids"], "form", item => {
    if (widgets.has(item)) return;
    for (const key of ["TU", "V", "DV", "RV"]) scan.field(item, key, { area: "form" }, "visible");
  });
}

/** リンクの逆方向（/Parent、/Prev、/P）を辿らない。平坦な長い木も再帰しない。 */
function walk(scan: Scan, root: PdfObject | undefined, keys: string[], area: RemovalArea, visit: (item: PdfDict) => void): void {
  const todo = [root];
  const seen = new Set<object>();
  while (todo.length) {
    const item = scan.doc.resolve(todo.pop());
    if (item === null || typeof item === "number") continue;
    if (typeof item !== "object" || seen.has(item)) {
      scan.report.add("unreadable", { area });
      continue;
    }
    seen.add(item);
    if (Array.isArray(item)) {
      for (const c of item) todo.push(c);
    } else if (item instanceof PdfDict) {
      visit(item);
      for (const k of keys) todo.push(item.get(k));
    } else scan.report.add("unreadable", { area });
  }
}

/** 辿れるが用途を特定できなかったもの。辞書の任意の値・外観の別状態・未使用資源は推測で消さない。 */
export function remainder(scan: Scan): void {
  const { doc, terms, report } = scan;
  const todo: PdfObject[] = [doc.trailer];
  const knownBinary = new Set<PdfStream>();
  const known = new Set<object>();
  for (const { value } of scan.objects.values()) {
    todo.push(value);
    if (!(value instanceof PdfDict)) continue;
    const type = name(doc, value.get("Type"));
    // 書体とその符号表は本文ではない。文字コードと、その字を並べた文は別。
    const fields = type === "FontDescriptor" ? ["FontFile", "FontFile2", "FontFile3"]
      : type === "Font" ? ["ToUnicode", "CIDToGIDMap", "Encoding"] : [];
    for (const key of fields) {
      const raw = doc.resolve(value.get(key));
      if (raw instanceof PdfStream) knownBinary.add(raw);
    }
  }
  while (todo.length) {
    const item = todo.pop()!;
    if (!item || typeof item !== "object" || item instanceof PdfRef || known.has(item)) continue;
    known.add(item);
    const object = scan.number(item);
    if (item instanceof PdfString && !scan.readStrings.has(item)) {
      for (const value of possibleText(item)) {
        for (const { target } of terms.matches(value)) report.add("unsupported", { area: "other", object, target });
      }
    } else if (item instanceof PdfDict) {
      if (item.get("JS") || name(doc, item.get("S")) === "JavaScript") report.add("uninspected", { area: "script", object });
      if (item.get("EF") || item.get("EmbeddedFiles")) report.add("uninspected", { area: "attachment", object });
      for (const key of item.map.keys()) {
        const target = terms.byText.get(key);
        if (target !== undefined) report.add("unsupported", { area: "other", object, target });
      }
      for (const value of item.map.values()) todo.push(value);
    } else if (Array.isArray(item)) {
      for (const child of item) todo.push(child);
    } else if (item instanceof PdfStream) {
      todo.push(item.dict);
      if (scan.readStreams.has(item) || knownBinary.has(item)) continue;
      const sub = name(doc, item.dict.get("Subtype"));
      const type = name(doc, item.dict.get("Type"));
      const area = type === "EmbeddedFile" ? "attachment" : type === "Metadata" ? "metadata"
        : sub === "Image" ? "image" : sub === "Form" ? "appearance" : "other";
      report.add("uninspected", { area, object });
    } else if (item instanceof PdfName) {
      // 名前オブジェクトを記入値に使うフォーム等がある。任意の名前を変更しない。
      const target = terms.byText.get(item.name);
      if (target !== undefined) report.add("unsupported", { area: "other", object, target });
    }
  }
}
