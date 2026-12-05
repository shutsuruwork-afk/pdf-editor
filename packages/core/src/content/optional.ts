// 任意コンテンツ（レイヤー。ISO 32000-2 §8.11）：既定の構成で、あるコンテンツが見えるか。
// 見え方は、カタログの /OCProperties の既定の構成（/D）が決める：/BaseState・/ON・/OFF（§8.11.4.3）と、
// 表示のときに使い道の辞書から決め直す指定（/AS の /Event /View。§8.11.4.4）。利用者が画面で切り替えた状態は見ない。

import type { PdfDocument } from "../document";
import { PdfDict, PdfName, PdfRef, type PdfObject } from "../objects";

const MAX_DEPTH = 16;

const key = (ref: PdfRef) => `${ref.num} ${ref.gen}`;

export class OptionalContent {
  /** 任意コンテンツのグループ（"番号 世代"）→ 見えるか。ないものは見える */
  private readonly state = new Map<string, boolean>();

  constructor(private readonly doc: PdfDocument) {
    const properties = this.dict(doc.catalog?.get("OCProperties"));
    const config = this.dict(properties?.get("D"));
    if (!properties || !config) return;
    const refs = (o: PdfObject | undefined): PdfRef[] => {
      const list = doc.resolve(o);
      return Array.isArray(list) ? list.filter((x): x is PdfRef => x instanceof PdfRef) : [];
    };
    const base = doc.resolve(config.get("BaseState"));
    if (base instanceof PdfName && base.name === "OFF") for (const g of refs(properties.get("OCGs"))) this.state.set(key(g), false);
    for (const g of refs(config.get("ON"))) this.state.set(key(g), true);
    for (const g of refs(config.get("OFF"))) this.state.set(key(g), false);
    // 表示のとき、/Category に /View のある指定のグループは、使い道の辞書の /View /ViewState で決め直す
    const usage = doc.resolve(config.get("AS"));
    for (const item of Array.isArray(usage) ? usage : []) {
      const application = this.dict(item);
      const event = doc.resolve(application?.get("Event"));
      const categories = doc.resolve(application?.get("Category"));
      if (!application || !(event instanceof PdfName) || event.name !== "View") continue;
      if (!Array.isArray(categories) || !categories.some((c) => doc.resolve(c) instanceof PdfName && (doc.resolve(c) as PdfName).name === "View")) continue;
      for (const g of refs(application.get("OCGs"))) {
        const view = this.dict(this.dict(this.dict(g)?.get("Usage"))?.get("View"))?.get("ViewState");
        const state = doc.resolve(view);
        if (state instanceof PdfName && (state.name === "ON" || state.name === "OFF")) this.state.set(key(g), state.name === "ON");
      }
    }
  }

  private dict(o: PdfObject | undefined): PdfDict | null {
    const d = this.doc.resolve(o);
    return d instanceof PdfDict ? d : null;
  }

  /**
   * 任意コンテンツの指定（/OC の値、/OC の印の属性。グループ OCG か、所属の辞書 OCMD）のコンテンツが見えるか。
   * 読めない指定は、見えるとする。
   */
  visible(oc: PdfObject | undefined): boolean {
    return this.evaluate(oc, 0);
  }

  private evaluate(oc: PdfObject | undefined, depth: number): boolean {
    const dict = this.dict(oc);
    if (!dict || depth > MAX_DEPTH) return true;
    const type = this.doc.resolve(dict.get("Type"));
    if (type instanceof PdfName && type.name === "OCMD") {
      // 所属の辞書（§8.11.2.2）：見え方の式（/VE）があればそれ、なければグループ（/OCGs）と方針（/P）
      const expression = this.doc.resolve(dict.get("VE"));
      if (Array.isArray(expression)) return this.expression(expression, depth + 1);
      const groups = dict.get("OCGs");
      const list = this.doc.resolve(groups);
      const states = (Array.isArray(list) ? list : [groups]).filter((g) => this.dict(g) !== null).map((g) => this.group(g));
      if (states.length === 0) return true;
      const policy = this.doc.resolve(dict.get("P"));
      switch (policy instanceof PdfName ? policy.name : "AnyOn") {
        case "AllOn":
          return states.every((s) => s);
        case "AnyOff":
          return states.some((s) => !s);
        case "AllOff":
          return states.every((s) => !s);
        default:
          return states.some((s) => s);
      }
    }
    return this.group(oc);
  }

  /** グループの状態。構成にないもの・参照でないものは見える */
  private group(g: PdfObject | undefined): boolean {
    return g instanceof PdfRef ? (this.state.get(key(g)) ?? true) : true;
  }

  /** 見え方の式：[/And …]・[/Or …]・[/Not x]。項はグループか、入れ子の式 */
  private expression(e: readonly PdfObject[], depth: number): boolean {
    if (depth > MAX_DEPTH) return true;
    const operator = this.doc.resolve(e[0]);
    const terms = e.slice(1).map((t) => {
      const nested = this.doc.resolve(t);
      return Array.isArray(nested) ? this.expression(nested, depth + 1) : this.group(t);
    });
    switch (operator instanceof PdfName ? operator.name : "") {
      case "And":
        return terms.every((t) => t);
      case "Or":
        return terms.some((t) => t);
      case "Not":
        return terms.length > 0 ? !terms[0] : true;
      default:
        return true;
    }
  }
}
