// 書き直し保存（rewrite）の検査に使う部品。
import { PdfDict, PdfDocument, PdfError, PdfName, PdfRef, PdfStream, type PdfObject } from "../../src";

const isContainer = (doc: PdfDocument, v: PdfObject) => {
  if (!(v instanceof PdfStream)) return false;
  const type = doc.resolve(v.dict.get("Type"));
  return type instanceof PdfName && (type.name === "ObjStm" || type.name === "XRef");
};

/**
 * 文書から辿れる間接オブジェクト（番号 → 世代）。trailer の /Root・/Info・/Encrypt から参照を辿る。
 * オブジェクトストリーム・xref ストリーム（容れ物）と、ストリームの /Length が指すものは含めない。
 */
export function live(doc: PdfDocument): Map<number, number> {
  const out = new Map<number, number>();
  const stack: PdfObject[] = ["Root", "Info", "Encrypt"].map((k) => doc.trailer.get(k) ?? null);
  while (stack.length > 0) {
    const o = stack.pop()!;
    if (o instanceof PdfRef) {
      if (out.has(o.num)) continue;
      const v = doc.getObject(o.num, o.gen);
      if (v === null || isContainer(doc, v)) continue;
      out.set(o.num, o.gen);
      stack.push(v);
    } else if (Array.isArray(o)) {
      for (const x of o) stack.push(x);
    } else if (o instanceof PdfDict) {
      for (const x of o.map.values()) stack.push(x);
    } else if (o instanceof PdfStream) {
      for (const [k, x] of o.dict.map) if (k !== "Length") stack.push(x);
    }
  }
  return new Map([...out].sort((a, b) => a[0] - b[0]));
}

/**
 * 値の比較用の文字列。辿れないオブジェクトへの参照は null と同じ（§7.3.10）、辞書の null の項目はないのと同じ（§7.3.7）。
 * ストリームは /Length を除いた辞書と、展開した中身（展開できなければその理由）。
 */
export function valueKey(doc: PdfDocument, o: PdfObject, liveObjects: Map<number, number>): string {
  const norm = (x: PdfObject): PdfObject => {
    if (x instanceof PdfRef) return liveObjects.get(x.num) === x.gen ? x : null;
    if (Array.isArray(x)) return x.map(norm);
    if (x instanceof PdfDict) return new PdfDict(new Map([...x.map].map(([k, v]) => [k, norm(v)])));
    return x;
  };
  const json = (x: PdfObject) =>
    JSON.stringify(norm(x), (_, v) =>
      v instanceof Uint8Array ? Buffer.from(v).toString("base64") : v instanceof Map ? [...v].filter(([, y]) => y !== null) : v,
    );
  if (!(o instanceof PdfStream)) return json(o);
  const dict = new PdfDict(new Map(o.dict.map));
  dict.map.delete("Length");
  let data: string;
  try {
    data = Buffer.from(doc.decodeStream(o)).toString("base64");
  } catch (err) {
    if (!(err instanceof PdfError)) throw err;
    data = `undecodable: ${err.message}`;
  }
  return `stream ${json(dict)} ${data}`;
}

/** xref に載っているオブジェクト（番号 → 世代、番号順）。容れ物（オブジェクトストリーム・xref ストリーム）は除く。 */
export function listed(doc: PdfDocument): Map<number, number> {
  const out: [number, number][] = [];
  for (const [num, e] of doc.entries) {
    if (e.type === 0) continue;
    const gen = e.type === 1 ? e.gen : 0;
    if (!isContainer(doc, doc.getObject(num, gen))) out.push([num, gen]);
  }
  return new Map(out.sort((a, b) => a[0] - b[0]));
}
