// ISO 32000-2 §7.7.3：ページを部分集合にする処理を、削除と分割で共有する。
import { annotations, fields } from "./annotations";
import { changed, write, type Input, type PageOperationOptions } from "./common";
import { bookmarks, Navigation, outlines } from "./navigation";
import { Projection } from "./projection";
import { structure } from "./structure";
import { install, sameOrder, type Leaf } from "./tree";

export function select(source: Input, pages: Leaf[], options: PageOperationOptions): Uint8Array {
  if (source.pages.length === pages.length) return sameOrder(source, options);
  return write(source.doc, options, () => {
    const plan = new Projection(source, pages);
    const nav = new Navigation(plan);
    const form = fields(plan, nav);
    const order = annotations(plan, nav);
    const catalog = changed(nav.catalog(), {
      AcroForm: form,
      Outlines: outlines(plan, bookmarks(plan, nav)),
      StructTreeRoot: structure(plan),
      Perms: undefined,
    });
    install({ ...source, catalog }, order);
    plan.apply();
  });
}
