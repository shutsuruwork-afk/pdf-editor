// PDF の結合。内容を描き直さず、入力ごとに分けていた名前・参照を出力の空間で結び直す。
import type { PdfDocument } from "../document";
import { PdfError } from "../errors";
import { PdfDict, PdfName } from "../objects";
import { annotations, fields } from "./annotations";
import { combineLayers, combineNames, combineStructure, outputIntents } from "./catalog";
import { changed, dict, input, name, write, type PageOperationOptions } from "./common";
import { combineForms } from "./forms";
import { importDocument } from "./import";
import { bookmarks, Navigation, outlines } from "./navigation";
import { Projection } from "./projection";
import { install, leaves, pairs, sameOrder } from "./tree";

/**
 * 順番に連結する。保存形式・開くときの設定・暗号化は先頭の文書に従う。
 * 後続の暗号化文書を無断で平文にしない。同じ文書の複数回の指定も文書ごとに独立。
 */
export function mergePdfs(documents: readonly PdfDocument[], options: PageOperationOptions = {}): Uint8Array {
  if (!documents.length) throw new PdfError("expected at least one document");
  const sources = documents.map(doc => input(doc, options));
  const first = sources[0]!;
  const out = first.doc;
  if (sources.length === 1) return sameOrder(first, options);
  // §7.6.5：文字列とストリームの暗号フィルター名が違うと、同じ暗号方式でも
  // 追加したページを白紙にする表示ソフトがある。元の暗号化を変えず、結合を断る。
  if (out.isEncrypted) {
    const encrypt = dict(out, out.trailer.get("Encrypt"));
    const version = out.resolve(encrypt?.get("V"));
    if (typeof version === "number" && version >= 4 &&
      (name(out, encrypt?.get("StmF")) ?? "Identity") !== (name(out, encrypt?.get("StrF")) ?? "Identity")) {
      throw new PdfError("cannot merge into a document with different stream and string crypt filters");
    }
  }
  return write(out, options, () => {
    let nextKey = 0;
    const keys = sources.map(({ doc, catalog }, i) => {
      const table = dict(doc, catalog.get("StructTreeRoot"))?.get("ParentTree");
      const map = new Map<number, number>();
      for (const [index] of pairs(doc, table, "Nums")) {
        if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) continue;
        if (i === 0) nextKey = Math.max(nextKey, index + 1);
        map.set(index, i === 0 ? index : nextKey++);
      }
      return map;
    });
    // 全文書の番号を振り分けてから、先頭の文書を変更する。自分自身と結合しても混ざらない。
    const inputs = sources.map((s, i) => i === 0 ? s : importDocument(first, s, keys[i]!));
    const plans = inputs.map(s => new Projection(s, leaves(s)));
    const parts = plans.map(plan => {
      const nav = new Navigation(plan);
      const catalog = changed(nav.catalog(), { AcroForm: fields(plan, nav) });
      return { catalog, pages: annotations(plan, nav), items: bookmarks(plan, nav) };
    });
    const outline = outlines(plans[0]!, parts.flatMap(p => p.items));
    for (const plan of plans) plan.apply();
    const catalogs = parts.map(p => p.catalog);
    // §7.7.2：後の文書がより新しい仕様に依存する場合、カタログの /Version で引き上げる。
    const versions = sources.flatMap(({ doc, catalog }) => [doc.version, name(doc, catalog.get("Version"))]);
    const intents = outputIntents(out, catalogs);
    if (intents.perPage) versions.push("2.0");
    const version = versions.filter((v): v is string => !!v && /^[12]\.\d$/.test(v)).sort().at(-1);
    const tags = combineStructure(first, catalogs, keys);
    const catalog = changed(catalogs[0]!, {
      ...combineNames(out, catalogs),
      AcroForm: combineForms(out, catalogs), Outlines: outline, OCProperties: combineLayers(out, catalogs),
      StructTreeRoot: tags,
      MarkInfo: tags ? changed(new PdfDict(), { Marked: catalogs.every(c => !!c.get("StructTreeRoot")) }) : undefined,
      Version: version && version !== out.version ? new PdfName(version) : undefined,
      Perms: undefined, OutputIntents: intents.global,
    });
    const order = parts.flatMap(part => {
      const intent = part.catalog.get("OutputIntents");
      if (!intent) return part.pages;
      return part.pages.map(page => ({
        ...page, dict: changed(page.dict, { OutputIntents: page.dict.get("OutputIntents") ?? intent }),
      }));
    });
    install({ ...first, catalog }, order);
  });
}
