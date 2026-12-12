// 書き直し保存（rewrite）：前の版を残さない。今の版で文書から辿れるオブジェクトだけを書く。
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PdfDict, PdfDocument, PdfError, PdfName, PdfRef, PdfStream, PdfString, type PdfObject } from "../src";
import { PdfBuilder, basicObjects, concat, enc } from "./helpers/build";
import { listed, live, valueKey } from "./helpers/live";
import { randomBytesFrom, rng } from "./helpers/random";

const fixture = (name: string) => new Uint8Array(readFileSync(new URL(`fixtures/${name}`, import.meta.url)));
const text = (b: Uint8Array) => new TextDecoder("latin1").decode(b);
const deterministic = () => ({ randomBytes: randomBytesFrom(rng(1)) });
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

const key = (doc: PdfDocument, o: PdfObject) => valueKey(doc, o, live(doc));

/** ファイルの中の文字すべて（圧縮・暗号化されたストリームは展開・復号して） */
function everything(doc: PdfDocument, out: Uint8Array): string {
  let all = text(out);
  for (const [num, e] of doc.entries) {
    const v = e.type === 1 ? doc.getObject(num, e.gen) : null;
    if (v instanceof PdfStream) all += text(doc.decodeStream(v));
  }
  return all;
}

/** 書き直したファイルが、xref 1つだけの、辿れるオブジェクトだけのファイルであること */
function expectClean(out: Uint8Array, password = "") {
  const s = text(out);
  expect(s.startsWith("%PDF-")).toBe(true);
  expect(count(s, "\nxref\n") + count(s, "/Type /XRef")).toBe(1);
  expect(count(s, "startxref")).toBe(1);
  expect(count(s, "%%EOF")).toBe(1);
  expect(s).not.toMatch(/\/Prev\b|\/XRefStm\b|\/Linearized\b/);
  const doc = PdfDocument.load(out, { password });
  expect(doc.recovered).toBe(false);
  expect([...listed(doc)]).toEqual([...live(doc)]);
  expect(count(s, " obj\n")).toBe([...doc.entries.values()].filter((e) => e.type === 1).length);
  // /Size は使っている最大の番号 + 1（§7.5.5、§7.5.8.2）
  expect(doc.trailer.get("Size")).toBe(Math.max(...doc.entries.keys()) + 1);
  // 書き直したものを書き直しても、同じバイト列になる（乱数が同じなら）
  expect(Buffer.from(doc.rewrite(deterministic())).equals(Buffer.from(out))).toBe(true);
  return doc;
}

/** 古い版では Info の題名が "Secret v1"。増分更新で "Public v2" に置き換え、どこからも使われない 9 番に秘密を残す。 */
function withHistory(): Uint8Array {
  const b = basicObjects(new PdfBuilder());
  b.obj(5, "<< /Title (Secret v1) /Author (Old Author) >>");
  b.obj(9, "<< /Note (Orphan secret) >>");
  const first = b.xrefTable("<< /Size 10 /Root 1 0 R /Info 5 0 R >>");
  b.obj(5, "<< /Title (Public v2) >>");
  b.xrefTable(`<< /Size 10 /Root 1 0 R /Info 5 0 R /Prev ${first} >>`, new Map([[5, [b.offsets.get(5)!, 0, "n"]]]));
  return b.bytes();
}

describe("rewrite: leaves no earlier version in the file", () => {
  it("drops replaced values and objects nothing refers to", () => {
    const data = withHistory();
    expect(text(data)).toContain("Secret v1");
    const out = PdfDocument.load(data).rewrite(deterministic());
    const s = text(out);
    for (const gone of ["Secret v1", "Old Author", "Orphan secret"]) expect(s).not.toContain(gone);
    // 元がオブジェクトストリームを使っていないので、書き直しでも使わない（xref は表）
    expect(s).not.toContain("/ObjStm");
    expect(s).toContain("\nxref\n");
    const doc = expectClean(out);
    expect(key(doc, doc.resolve(doc.trailer.get("Info")))).toBe(key(doc, new PdfDict(new Map([["Title", new PdfString(enc("Public v2"), false)]]))));
    expect(doc.getObject(9, 0)).toBeNull();
    expect(doc.getPages().map((p) => p.ref!.num)).toEqual([3, 4]);
  });

  it("writes edits; a created object is kept only if the document refers to it", () => {
    const doc = PdfDocument.load(withHistory());
    const page = doc.getPages()[0]!;
    const linked = doc.createObject(new PdfDict(new Map([["Kept", new PdfString(enc("linked"), false)]])));
    doc.createObject(new PdfDict(new Map([["Dropped", new PdfString(enc("unlinked secret"), false)]])));
    const pd = new PdfDict(new Map(page.dict.map));
    pd.map.set("Extra", linked);
    pd.map.delete("MediaBox");
    doc.setObject(page.ref!, pd);
    // 元の 4 番を、どこからも使われないようにする（ページ木から外す）
    const tree = doc.resolve(doc.catalog!.get("Pages")) as PdfDict;
    const t = new PdfDict(new Map(tree.map));
    t.map.set("Kids", [page.ref!]);
    t.map.set("Count", 1);
    doc.setObject(doc.catalog!.get("Pages") as PdfRef, t);

    const out = doc.rewrite(deterministic());
    expect(text(out)).not.toContain("unlinked secret");
    expect(text(out)).not.toContain("595"); // 外したページの MediaBox
    const again = expectClean(out);
    expect(again.getObject(4, 0)).toBeNull();
    const p = again.getPages();
    expect(p).toHaveLength(1);
    expect(again.resolve(p[0]!.dict.get("Extra"))).toBeInstanceOf(PdfDict);
    expect(p[0]!.dict.get("MediaBox")).toBeUndefined();
  });

  it("does not change the document, and gives the same bytes for the same random source", () => {
    const doc = PdfDocument.load(withHistory());
    doc.setObject(new PdfRef(5, 0), new PdfDict(new Map([["Title", new PdfString(enc("x"), false)]])));
    const a = doc.rewrite(deterministic());
    const b = doc.rewrite(deterministic());
    expect(a).toEqual(b);
    expect(doc.hasChanges).toBe(true);
    expect(doc.save(deterministic()).subarray(0, withHistory().length)).toEqual(withHistory());
  });

  it("turns references to objects that are not written into null (§7.3.10)", () => {
    const b = new PdfBuilder();
    b.obj(1, "<< /Type /Catalog /Pages 2 0 R /Missing 99 0 R /List [2 0 R 98 0 R 3 1 R] /Old 3 0 R >>");
    b.obj(2, "<< /Type /Pages /Kids [3 1 R] /Count 1 >>");
    b.obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>", 1);
    b.xrefTable(
      "<< /Size 4 /Root 1 0 R >>",
      new Map<number, [number, number, "n" | "f"]>([
        [0, [0, 65535, "f"]],
        [1, [b.offsets.get(1)!, 0, "n"]],
        [2, [b.offsets.get(2)!, 0, "n"]],
        [3, [b.offsets.get(3)!, 1, "n"]],
      ]),
    );
    const out = PdfDocument.load(b.bytes()).rewrite(deterministic());
    const doc = expectClean(out);
    const catalog = doc.catalog!;
    expect(catalog.get("Missing")).toBeUndefined();
    expect(catalog.get("Old")).toBeUndefined(); // 世代が合わない参照も、存在しないものへの参照
    expect(catalog.get("List")).toEqual([new PdfRef(2, 0), null, new PdfRef(3, 1)]);
    expect(doc.getPages()[0]!.ref).toEqual(new PdfRef(3, 1)); // 番号と世代は変えない
  });
});

describe("rewrite: writing again after edits", () => {
  // 書き直しは、変わらないオブジェクトを前に書いたバイト列で書く（編集のたびに画面のために書き直すので）。前に書いた
  // ことのない文書で同じ編集をして書き直したものと、1バイトも違わないこと
  const plain = () => {
    const b = new PdfBuilder();
    b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
    b.obj(2, "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>");
    b.obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>");
    b.obj(4, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 7 0 R >>");
    b.obj(5, "<< /Title (Info) /Note 6 0 R /Later 9 0 R >>");
    b.stream(6, "/Kind /Note", enc("note data"));
    b.stream(7, "", enc("q Q"));
    b.xrefTable("<< /Size 8 /Root 1 0 R /Info 5 0 R >>");
    return b.bytes();
  };
  const packed = () => {
    const b = new PdfBuilder("%PDF-1.5\n");
    b.obj(1, "<< /Type /Catalog /Pages 2 0 R /G 9 1 R >>");
    b.obj(2, "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>");
    b.obj(9, "<< /Generation (one) >>", 1);
    b.objStm(5, [
      [3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 7 0 R >>"],
      [4, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 7 0 R /Info 10 0 R >>"],
      [10, "<< /Note (shared) /Later 12 0 R >>"],
    ]);
    b.stream(7, "", enc("q Q"));
    const rows = b.rows();
    rows.set(3, [2, 5, 0]);
    rows.set(4, [2, 5, 1]);
    rows.set(10, [2, 5, 2]);
    rows.set(9, [1, b.offsets.get(9)!, 1]);
    b.xrefStream(6, "/Root 1 0 R", rows);
    return b.bytes();
  };
  /**
   * 編集の続き：変えた値・作った値・消した値（変えていないオブジェクトの参照が、書かないものを指すようになる）・
   * 無かった番号の値（変えていないオブジェクトの、どこも指していなかった参照が、書くものを指すようになる）
   */
  const steps: ((doc: PdfDocument) => void)[] = [
    (doc) => {
      const page = doc.getPages()[0]!;
      const pd = new PdfDict(new Map(page.dict.map));
      pd.map.set("Extra", doc.createObject(new PdfDict(new Map([["Made", new PdfString(enc("new"), false)]]))));
      doc.setObject(page.ref!, pd);
    },
    (doc) => {
      // 2ページ目は変えずに、その中身（/Contents が指すもの）を消す
      const second = doc.getPages()[1]!.dict;
      const target = second.get("Contents") as PdfRef;
      doc.setObject(target, null);
    },
    (doc) => {
      // 次に作る番号（文書の /Size と、1つ目の編集で作った番号の次）は、変えていないオブジェクトがすでに指している
      const made = doc.createObject(new PdfDict(new Map([["Arrived", new PdfString(enc("later"), false)]])));
      expect([9, 12]).toContain(made.num);
    },
    (doc) => {
      const info = doc.trailer.get("Info");
      if (info instanceof PdfRef) doc.setObject(info, new PdfDict(new Map([["Title", new PdfString(enc("changed"), false)]])));
      else doc.setObject(new PdfRef(10, 0), new PdfDict(new Map([["Note", new PdfString(enc("changed"), false)]])));
    },
  ];

  for (const [name, make] of [["xref table", plain], ["object streams", packed]] as const) {
    it(`gives the same bytes as a first rewrite, after each edit (${name})`, () => {
      const warm = PdfDocument.load(make());
      warm.rewrite(deterministic());
      for (let k = 0; k < steps.length; k++) {
        steps[k]!(warm);
        const again = warm.rewrite(deterministic());
        const cold = PdfDocument.load(make());
        for (const step of steps.slice(0, k + 1)) step(cold);
        expect(text(again)).toBe(text(cold.rewrite(deterministic())));
        const read = expectClean(again);
        // 前は null と書いた参照が、作った値を指す
        if (k === 2) expect([9, 12].some((n) => read.getObject(n, 0) instanceof PdfDict)).toBe(true);
      }
    });
  }
});

describe("rewrite: file structure", () => {
  it("packs objects into new object streams when the original used them, and drops the old containers and the /Length object", () => {
    const b = new PdfBuilder("%PDF-1.5\n");
    b.obj(1, "<< /Type /Catalog /Pages 2 0 R /G 9 1 R >>");
    b.obj(2, "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>");
    b.obj(9, "<< /Generation (one) >>", 1);
    b.objStm(5, [
      [3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>"],
      [4, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 7 0 R >>"],
    ]);
    b.stream(7, "", enc("q Q"), { length: "8 0 R" });
    b.obj(8, "3");
    const rows = b.rows();
    rows.set(3, [2, 5, 0]);
    rows.set(4, [2, 5, 1]);
    rows.set(9, [1, b.offsets.get(9)!, 1]);
    b.xrefStream(6, "/Root 1 0 R", rows);
    const data = b.bytes();

    const out = PdfDocument.load(data).rewrite(deterministic());
    expect(text(out).startsWith("%PDF-1.5\n%\xe2\xe3\xcf\xd3\n")).toBe(true);
    const doc = expectClean(out);
    expect([...listed(doc).keys()]).toEqual([1, 2, 3, 4, 7, 9]);
    // ストリーム以外は新しいオブジェクトストリームに入り、ストリームと世代が0でないものはその外（§7.5.7）
    for (const n of [1, 2, 3, 4]) expect(doc.entries.get(n)?.type).toBe(2);
    expect(doc.entries.get(7)?.type).toBe(1);
    expect(doc.entries.get(9)).toMatchObject({ type: 1, gen: 1 });
    expect(text(out)).not.toContain("/Length 8 0 R");
    const contents = doc.getObject(7, 0) as PdfStream;
    expect(contents.dict.get("Length")).toBe(3);
    expect(text(doc.decodeStream(contents))).toBe("q Q");
  });

  it("does not write old object streams or xref streams, even when the document refers to them", () => {
    // 古いオブジェクトストリームには、今は使われていない値が残っている
    const b = new PdfBuilder("%PDF-1.5\n");
    b.obj(1, "<< /Type /Catalog /Pages 2 0 R /Junk 5 0 R /OldXref 6 0 R >>");
    b.obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
    b.objStm(5, [
      [3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>"],
      [9, "<< /Note (Orphan secret in a container) >>"],
    ]);
    const rows = b.rows();
    rows.set(3, [2, 5, 0]);
    rows.set(9, [2, 5, 1]);
    b.xrefStream(6, "/Root 1 0 R", rows);
    const data = b.bytes();

    const out = PdfDocument.load(data).rewrite(deterministic());
    const doc = expectClean(out);
    expect(everything(doc, out)).not.toContain("Orphan secret");
    // 新しいオブジェクトストリームと xref ストリームが 1 つずつだけ（番号は空いたものを使い直してよい）
    expect(count(text(out), "/Type /ObjStm")).toBe(1);
    expect(doc.getObject(9, 0)).toBeNull();
    expect(doc.catalog!.get("Junk")).toBeUndefined();
    expect(doc.catalog!.get("OldXref")).toBeUndefined();
    expect(doc.getPages()).toHaveLength(1);
  });

  it("drops junk before the header, comments, and data after %%EOF", () => {
    const b = basicObjects(new PdfBuilder(concat(["JUNK BEFORE\n", "%PDF-1.4\n% a comment with a secret\n"])));
    b.xrefTable("<< /Size 5 /Root 1 0 R >>");
    const data = concat([b.bytes(), "trailing secret data\n"]);
    const doc = PdfDocument.load(data);
    expect(doc.headerOffset).toBeGreaterThan(0);
    const out = doc.rewrite(deterministic());
    for (const gone of ["JUNK", "comment with a secret", "trailing secret"]) expect(text(out)).not.toContain(gone);
    expect(text(out).startsWith("%PDF-1.4\n")).toBe(true);
    expectClean(out);
  });

  it("writes a readable file for a document whose xref had to be reconstructed", () => {
    const b = basicObjects(new PdfBuilder());
    b.write("xref\n0 5\nthis is not an xref table\ntrailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n99999\n%%EOF\n");
    const doc = PdfDocument.load(b.bytes());
    expect(doc.recovered).toBe(true);
    const again = expectClean(doc.rewrite(deterministic()));
    expect(again.getPages()).toHaveLength(2);
  });

  it("starts over when it finds a wrong xref position while rewriting", () => {
    // xref の 1 番は古い版を指していて、読めるので誤りに気づかない。5 番の位置は誤り。
    // 辿る途中で 5 番を読んで組み立て直すと、1 番は後ろにある新しい版（/Extra 6 0 R を持つ）になる。
    const b = new PdfBuilder();
    b.obj(1, "<< /Type /Catalog /Pages 2 0 R /Deep 5 0 R >>");
    b.obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
    b.obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>");
    b.obj(5, "<< /Note (contents) >>");
    const rows = new Map<number, [number, number, "n" | "f"]>([
      [0, [0, 65535, "f"]],
      [1, [b.offsets.get(1)!, 0, "n"]],
      [2, [b.offsets.get(2)!, 0, "n"]],
      [3, [b.offsets.get(3)!, 0, "n"]],
      [5, [b.offsets.get(2)!, 0, "n"]],
    ]);
    b.obj(1, "<< /Type /Catalog /Pages 2 0 R /Deep 5 0 R /Extra 6 0 R >>");
    b.obj(6, "<< /Note (added later) >>");
    b.xrefTable("<< /Size 7 /Root 1 0 R >>", rows);
    const doc = PdfDocument.load(b.bytes());
    expect(doc.recovered).toBe(false);
    const out = doc.rewrite(deterministic());
    expect(doc.recovered).toBe(true);
    const again = expectClean(out);
    expect(again.resolve(again.catalog!.get("Extra"))).toBeInstanceOf(PdfDict);
    expect(text(out)).toContain("added later");
  });

  it("gives a document without /ID one", () => {
    const doc = expectClean(PdfDocument.load(withHistory()).rewrite(deterministic()));
    const id = doc.trailer.get("ID") as PdfString[];
    expect(id).toHaveLength(2);
    expect(id[0]!.bytes).toHaveLength(16);
  });
});

describe("rewrite: encrypted documents (§7.6)", () => {
  const cases = [
    ["rc4-40.pdf", ""],
    ["rc4-128.pdf", ""],
    ["aes-128.pdf", ""],
    ["aes-128-cleartext-metadata.pdf", ""],
    ["aes-256-r5.pdf", ""],
    ["aes-256.pdf", ""],
    ["aes-256-objstm.pdf", ""],
    ["rc4-40-user.pdf", "secret"],
    ["aes-128-user.pdf", "secret"],
    ["aes-256-user.pdf", "pässwörd"],
    ["aes-256-edge.pdf", "edge-7"],
  ] as const;

  for (const [name, password] of cases) {
    it(`${name}: every object reads back the same, encrypted with the same password`, () => {
      const data = fixture(name);
      const doc = PdfDocument.load(data, { password });
      const out = doc.rewrite(deterministic());
      const again = expectClean(out, password);
      expect(again.needsPassword).toBe(false);
      if (password) expect(PdfDocument.load(out).needsPassword).toBe(true);
      // 暗号化の辞書と ID の1つ目は同じ（鍵がそれらから決まる）
      expect(key(again, again.resolve(again.trailer.get("Encrypt")))).toBe(key(doc, doc.resolve(doc.trailer.get("Encrypt"))));
      expect((again.trailer.get("ID") as PdfString[])[0]).toEqual((doc.trailer.get("ID") as PdfString[])[0]);
      expect([...listed(again)]).toEqual([...live(doc)]);
      for (const [num, gen] of live(doc)) {
        expect(key(again, again.getObject(num, gen)), `object ${num}`).toBe(key(doc, doc.getObject(num, gen)));
      }
      // 文字列は平文のまま書かれていない
      expect(text(out)).not.toContain("Fixture Title");
    });
  }

  it("keeps a stream readable when a reference in its dictionary is turned into null", () => {
    // 辞書を作り直したストリームでも、データは元の番号の鍵で暗号化されている。鍵の持ち主を引き継がないと二重に暗号化する
    const doc = PdfDocument.load(fixture("aes-128.pdf"));
    const stream = doc.createObject(new PdfStream(new PdfDict(new Map([["Dangling", new PdfRef(999, 0)]])), enc("stream secret text"), 0));
    const catalog = new PdfDict(new Map(doc.catalog!.map));
    catalog.map.set("Extra", stream);
    doc.setObject(doc.trailer.get("Root") as PdfRef, catalog);
    const saved = PdfDocument.load(doc.save(deterministic()));
    const out = saved.rewrite(deterministic());
    expect(text(out)).not.toContain("stream secret text");
    const again = expectClean(out);
    const s = again.resolve(again.catalog!.get("Extra")) as PdfStream;
    expect(s.dict.get("Dangling")).toBeUndefined();
    expect(text(again.decodeStream(s))).toBe("stream secret text");
  });

  it("refuses to rewrite without the password", () => {
    const doc = PdfDocument.load(fixture("aes-256-user.pdf"));
    expect(doc.needsPassword).toBe(true);
    expect(() => doc.rewrite()).toThrow(PdfError);
  });

  it("keeps XMP metadata in clear text when /EncryptMetadata is false", () => {
    const out = PdfDocument.load(fixture("aes-128-cleartext-metadata.pdf")).rewrite(deterministic());
    expect(text(out)).toContain("pdf-editor-fixture");
  });
});

describe("rewrite: names and strings survive", () => {
  it("round-trips unusual names and binary strings", () => {
    const doc = PdfDocument.load(withHistory());
    const info = new PdfDict(
      new Map<string, PdfObject>([
        ["A B#()", new PdfName("x y/z")],
        ["Bin", new PdfString(Uint8Array.from({ length: 256 }, (_, i) => i), false)],
        ["Hex", new PdfString(Uint8Array.of(0, 255), true)],
      ]),
    );
    doc.setObject(new PdfRef(5, 0), info);
    const again = expectClean(doc.rewrite(deterministic()));
    expect(key(again, again.getObject(5, 0))).toBe(key(doc, info));
  });
});
