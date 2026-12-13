import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  PdfDict,
  PdfDocument,
  PdfError,
  PdfName,
  PdfRef,
  PdfStream,
  PdfString,
  findStartxref,
  readXrefSection,
  type PdfObject,
} from "../src";
import { PdfBuilder, basicObjects, concat, enc } from "./helpers/build";
import { randomBytesFrom, rng } from "./helpers/random";

const fixture = (name: string) => new Uint8Array(readFileSync(new URL(`fixtures/${name}`, import.meta.url)));
const text = (b: Uint8Array) => new TextDecoder("latin1").decode(b);
const utf8 = (s: string) => new TextEncoder().encode(s);
const mediaWidth = (d: PdfDict) => (d.get("MediaBox") as number[])[2];
const deterministic = () => ({ randomBytes: randomBytesFrom(rng(1)) });

function classic(trailer = "<< /Size 5 /Root 1 0 R >>"): Uint8Array {
  const b = basicObjects(new PdfBuilder());
  b.xrefTable(trailer);
  return b.bytes();
}

/** xref ストリームとオブジェクトストリームの文書（3・4番はオブジェクトストリームの中） */
function streamed(): Uint8Array {
  const b = new PdfBuilder("%PDF-1.5\n");
  b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  b.obj(2, "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>");
  b.objStm(5, [
    [3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>"],
    [4, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 7 0 R >>"],
  ]);
  b.stream(7, "", enc("q Q"), { length: "8 0 R" });
  b.obj(8, "3");
  const rows = b.rows();
  rows.set(3, [2, 5, 0]);
  rows.set(4, [2, 5, 1]);
  b.xrefStream(6, "/Root 1 0 R", rows);
  return b.bytes();
}

/** 混成ファイル：表の trailer の /XRefStm が、オブジェクトストリームの中の 3・4番を示す（§7.5.8.4） */
function hybrid(): Uint8Array {
  const b = new PdfBuilder("%PDF-1.5\n");
  b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  b.obj(2, "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>");
  b.objStm(5, [
    [3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>"],
    [4, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>"],
  ]);
  const stm = b.xrefStream(6, "", new Map([[3, [2, 5, 0]], [4, [2, 5, 1]]]), { startxref: false });
  b.xrefTable(
    `<< /Size 7 /Root 1 0 R /XRefStm ${stm} >>`,
    new Map<number, [number, number, "n" | "f"]>([
      [0, [0, 65535, "f"]],
      [1, [b.offsets.get(1)!, 0, "n"]],
      [2, [b.offsets.get(2)!, 0, "n"]],
      [5, [b.offsets.get(5)!, 0, "n"]],
    ]),
  );
  return b.bytes();
}

/** 新しく足された最後の xref 節 */
function lastSection(data: Uint8Array) {
  return readXrefSection(data, findStartxref(data)!);
}

function withBox(dict: PdfDict, width: number): PdfDict {
  const m = new Map(dict.map);
  m.set("MediaBox", [0, 0, width, 500]);
  return new PdfDict(m);
}

function expectPrefix(out: Uint8Array, original: Uint8Array) {
  expect(out.length).toBeGreaterThan(original.length);
  expect(Buffer.from(out.subarray(0, original.length)).equals(Buffer.from(original))).toBe(true);
}

/** 編集しなかったオブジェクトが、保存し直した文書でも同じ値で読めること */
function expectUntouchedEqual(before: PdfDocument, after: PdfDocument, changed: Set<number>) {
  for (const [num, e] of before.entries) {
    if (changed.has(num) || e.type === 0) continue;
    const gen = e.type === 1 ? e.gen : 0;
    const a = before.getObject(num, gen);
    const b = after.getObject(num, gen);
    if (a instanceof PdfStream) {
      expect(b).toBeInstanceOf(PdfStream);
      expect(before.decodeStream(a)).toEqual(after.decodeStream(b as PdfStream));
    } else {
      expect(b).toEqual(a);
    }
  }
}

describe("save: no changes", () => {
  it("returns the original bytes (as a copy)", () => {
    for (const data of [classic(), streamed(), hybrid(), fixture("aes-256.pdf")]) {
      const doc = PdfDocument.load(data);
      expect(doc.hasChanges).toBe(false);
      const out = doc.save();
      expect(out).toEqual(data);
      expect(out).not.toBe(data);
    }
  });

  it("returns the original bytes of a locked or damaged document too", () => {
    const locked = fixture("aes-256-user.pdf");
    expect(PdfDocument.load(locked).save()).toEqual(locked);
    const damaged = concat([classic().subarray(0, 300), "garbage"]);
    expect(PdfDocument.load(damaged).save()).toEqual(damaged);
  });
});

describe("save: editing objects", () => {
  it("getObject sees the new value; wrong generations and unknown objects are refused", () => {
    const doc = PdfDocument.load(classic());
    const page = doc.getPages()[1]!;
    doc.setObject(page.ref!, withBox(page.dict, 400));
    expect(doc.hasChanges).toBe(true);
    expect(doc.getPages().map((p) => mediaWidth(p.dict))).toEqual([612, 400]);
    expect(doc.getObject(4, 1)).toBeNull();
    expect(() => doc.setObject(new PdfRef(4, 1), 1)).toThrow(PdfError);
    expect(() => doc.setObject(new PdfRef(99, 0), 1)).toThrow(PdfError);
    expect(() => doc.setObject(new PdfRef(0, 65535), 1)).toThrow(PdfError);
  });

  it("appends to a table-based file, keeping the original as a byte-identical prefix (§7.5.6)", () => {
    const data = classic();
    const doc = PdfDocument.load(data);
    const page = doc.getPages()[1]!;
    doc.setObject(page.ref!, withBox(page.dict, 400));
    const out = doc.save(deterministic());
    expectPrefix(out, data);
    expect(text(out).endsWith("%%EOF\n")).toBe(true);

    const section = lastSection(out);
    expect(section.kind).toBe("table");
    expect([...section.entries.keys()]).toEqual([4]);
    expect(section.trailer.get("Prev")).toBe(findStartxref(data));
    expect(section.trailer.get("Size")).toBe(5);
    expect(section.trailer.get("Root")).toEqual(new PdfRef(1, 0));

    const again = PdfDocument.load(out);
    expect(again.recovered).toBe(false);
    expect(again.getPages().map((p) => mediaWidth(p.dict))).toEqual([612, 400]);
    expectUntouchedEqual(doc, again, new Set([4]));
  });

  it("stacks further updates on a saved file", () => {
    const first = PdfDocument.load(classic());
    first.setObject(new PdfRef(4, 0), withBox(first.getPages()[1]!.dict, 400));
    const v2 = first.save(deterministic());
    const second = PdfDocument.load(v2);
    second.setObject(new PdfRef(3, 0), withBox(second.getPages()[0]!.dict, 300));
    const v3 = second.save(deterministic());
    expectPrefix(v3, v2);
    expect(lastSection(v3).trailer.get("Prev")).toBe(findStartxref(v2));
    const third = PdfDocument.load(v3);
    expect(third.recovered).toBe(false);
    expect(third.getPages().map((p) => mediaWidth(p.dict))).toEqual([300, 400]);
  });

  it("creates new objects above every number in use, even when /Size is wrong", () => {
    for (const [trailer, expected] of [
      ["<< /Size 5 /Root 1 0 R >>", 5],
      ["<< /Size 9 /Root 1 0 R >>", 9],
      ["<< /Size 2 /Root 1 0 R >>", 5], // 小さすぎる
      ["<< /Root 1 0 R >>", 5], // ない
      ["<< /Size 1000000000000 /Root 1 0 R >>", 5], // ありえない
    ] as const) {
      const data = classic(trailer);
      const doc = PdfDocument.load(data);
      const a = doc.createObject(new PdfDict(new Map([["Title", new PdfString(enc("t"), false)]])));
      const b = doc.createObject(42);
      expect([a.num, b.num]).toEqual([expected, expected + 1]);
      const catalog = new Map(doc.catalog!.map);
      catalog.set("Extra", a);
      doc.setObject(new PdfRef(1, 0), new PdfDict(catalog));
      const out = doc.save(deterministic());
      expect(lastSection(out).trailer.get("Size")).toBe(expected + 2);
      const again = PdfDocument.load(out);
      expect(again.recovered).toBe(false);
      const extra = again.resolve(again.catalog!.get("Extra")) as PdfDict;
      expect(text((extra.get("Title") as PdfString).bytes)).toBe("t");
      expect(again.getObject(b.num, 0)).toBe(42);
    }
  });

  it("writes streams with their real /Length, also when the original /Length was indirect", () => {
    const data = streamed();
    const doc = PdfDocument.load(data);
    const s = doc.getObject(7, 0) as PdfStream;
    const copy = doc.createObject(s);
    doc.setObject(new PdfRef(7, 0), new PdfStream(s.dict, enc("0 0 m 10 10 l S"), 0));
    const again = PdfDocument.load(doc.save());
    expect(text(again.decodeStream(again.getObject(7, 0) as PdfStream))).toBe("0 0 m 10 10 l S");
    expect(text(again.decodeStream(again.getObject(copy.num, 0) as PdfStream))).toBe("q Q");
    expect((again.getObject(7, 0) as PdfStream).dict.get("Length")).toBe(15);
  });

  it("adds a line end first when the file does not end with one", () => {
    const data = classic().subarray(0, classic().length - 1); // "%%EOF" で終わる
    const doc = PdfDocument.load(data);
    doc.setObject(new PdfRef(3, 0), withBox(doc.getPages()[0]!.dict, 100));
    const out = doc.save(deterministic());
    expectPrefix(out, data);
    expect(text(out.subarray(data.length - 5, data.length + 9))).toBe("%%EOF\n3 0 obj\n");
    expect(PdfDocument.load(out).getPages().map((p) => mediaWidth(p.dict))).toEqual([100, 595]);
  });

  it("gives a document without /ID one, and keeps the first part of an existing /ID (§14.4)", () => {
    const plain = PdfDocument.load(classic());
    plain.setObject(new PdfRef(3, 0), 1);
    const id = lastSection(plain.save(deterministic())).trailer.get("ID") as PdfString[];
    expect(id).toHaveLength(2);
    expect(id[0]!.bytes).toHaveLength(16);
    expect(id[0]!.bytes).toEqual(id[1]!.bytes);

    const data = classic("<< /Size 5 /Root 1 0 R /ID [<00112233445566778899aabbccddeeff> <00112233445566778899aabbccddeeff>] >>");
    const doc = PdfDocument.load(data);
    doc.setObject(new PdfRef(3, 0), 1);
    const next = lastSection(doc.save(deterministic())).trailer.get("ID") as PdfString[];
    expect(text(next[0]!.bytes)).toBe(text(Uint8Array.from(Buffer.from("00112233445566778899aabbccddeeff", "hex"))));
    expect(next[1]!.bytes).not.toEqual(next[0]!.bytes);
  });

  it("refuses values that cannot be written, without corrupting the document", () => {
    const doc = PdfDocument.load(classic());
    doc.setObject(new PdfRef(3, 0), Number.NaN);
    expect(() => doc.save()).toThrow(PdfError);
  });
});

describe("save: xref streams and object streams", () => {
  it("appends an xref stream to a file whose last section is a stream (§7.5.8)", () => {
    const data = streamed();
    const doc = PdfDocument.load(data);
    // 4番はオブジェクトストリームの中にある：追記でも、新しいオブジェクトストリームに入れて書く（xref を作り直して
    // 読む読み手（MuPDF）は、ファイルを走査して見つけたオブジェクトより、オブジェクトストリームの中のものを採る：
    // 普通の間接オブジェクトとして足すと、そうした読み手は古い値を読む）
    doc.setObject(new PdfRef(4, 0), withBox(doc.getPages()[1]!.dict, 400));
    const out = doc.save(deterministic());
    expectPrefix(out, data);
    const section = lastSection(out);
    expect(section.kind).toBe("stream");
    expect(section.trailer.get("Prev")).toBe(findStartxref(data));
    expect(section.trailer.get("Root")).toEqual(new PdfRef(1, 0));
    expect(section.entries.get(4)).toEqual({ type: 2, stream: 9, index: 0 });
    expect(section.entries.get(9)).toMatchObject({ type: 1 });
    // xref ストリーム自身の番号は /Size の内側
    const self = [...section.entries.entries()].find(([n]) => n !== 4 && n !== 9)!;
    expect(self[0]).toBe(10);
    expect(section.trailer.get("Size")).toBe(11);

    const again = PdfDocument.load(out);
    expect(again.recovered).toBe(false);
    expect(again.getPages().map((p) => mediaWidth(p.dict))).toEqual([612, 400]);
    expectUntouchedEqual(doc, again, new Set([4]));
  });

  it("appends a table to a hybrid file; objects reached through /XRefStm can be changed", () => {
    const data = hybrid();
    const doc = PdfDocument.load(data);
    doc.setObject(new PdfRef(3, 0), withBox(doc.getPages()[0]!.dict, 300));
    const out = doc.save(deterministic());
    expectPrefix(out, data);
    expect(lastSection(out).kind).toBe("table");
    const again = PdfDocument.load(out);
    expect(again.recovered).toBe(false);
    expect(again.getPages().map((p) => mediaWidth(p.dict))).toEqual([300, 595]);
  });
});

describe("save: back to a change mark", () => {
  it("writes nothing after the changes are taken back to an earlier mark, also objects created since (an edit and its undo)", () => {
    const data = streamed();
    const doc = PdfDocument.load(data);
    const mark = doc.changeMark();
    doc.setObject(new PdfRef(4, 0), withBox(doc.getPages()[1]!.dict, 400));
    const created = doc.createObject(new PdfDict(new Map([["Note", new PdfString(utf8("undone"), false)]])));
    expect(doc.save(deterministic()).length).toBeGreaterThan(data.length);
    doc.restoreChanges(mark);
    expect(doc.getObject(created.num, created.gen)).toBeNull();
    expect(mediaWidth(doc.getPages()[1]!.dict)).toBe(595);
    expect(text(doc.save(deterministic()))).toBe(text(data));
    // 戻した後に作るオブジェクトは、同じ番号から
    expect(doc.createObject(1).num).toBe(created.num);
  });

  it("still writes objects that were set to their own values or created without a reference (the caller asked for them)", () => {
    const data = classic();
    const doc = PdfDocument.load(data);
    const added = doc.createObject(new PdfDict(new Map([["Note", new PdfString(utf8("kept"), false)]])));
    const again = PdfDocument.load(doc.save(deterministic()));
    expect(again.getObject(added.num, 0)).toBeInstanceOf(PdfDict);
  });

  it("leaves out created objects that nothing reaches when asked to write only what is live", () => {
    // 編集器は、作ったが、今の版では使っていないオブジェクトを持つ（ページを分けたときの原本・前の版の写し）。
    // live なら、今の版で辿れないものは、書かない。前からあるオブジェクトの置き換えと、辿れるものは、書く
    const doc = PdfDocument.load(classic());
    const loose = doc.createObject(new PdfDict(new Map([["Note", new PdfString(utf8("dropped"), false)]])));
    const used = doc.createObject(new PdfDict(new Map([["Note", new PdfString(utf8("kept"), false)]])));
    const catalog = doc.catalog!;
    const root = doc.trailer.get("Root") as PdfRef;
    doc.setObject(root, new PdfDict(new Map([...catalog.map, ["Extra", used]])));
    const again = PdfDocument.load(doc.save({ ...deterministic(), live: true }));
    expect(again.getObject(used.num, 0)).toBeInstanceOf(PdfDict);
    expect(again.getObject(loose.num, 0)).toBeNull();
    expect((again.catalog!.get("Extra") as PdfRef).num).toBe(used.num);
    // 何も作っていなければ、ふつうの保存と同じバイト列
    const plain = PdfDocument.load(classic());
    plain.setObject(root, new PdfDict(new Map([...plain.catalog!.map, ["Extra", new PdfString(utf8("x"), false)]])));
    expect(plain.save({ ...deterministic(), live: true })).toEqual(plain.save(deterministic()));
  });
});

describe("save: damaged files", () => {
  it("writes a complete xref without /Prev when the original xref was unusable", () => {
    const b = basicObjects(new PdfBuilder());
    b.xrefTable("<< /Size 5 /Root 1 0 R >>", new Map([
      [0, [0, 65535, "f"]], [1, [3, 0, "n"]], [2, [5, 0, "n"]], [3, [7, 0, "n"]], [4, [9, 0, "n"]],
    ]));
    const data = b.bytes();
    const doc = PdfDocument.load(data);
    expect(doc.recovered).toBe(true);
    doc.setObject(new PdfRef(4, 0), withBox(doc.getPages()[1]!.dict, 400));
    const out = doc.save(deterministic());
    expectPrefix(out, data);
    const section = lastSection(out);
    expect(section.kind).toBe("table");
    expect(section.trailer.get("Prev")).toBeUndefined();
    expect([...section.entries.keys()].sort()).toEqual([0, 1, 2, 3, 4]);
    const again = PdfDocument.load(out);
    expect(again.recovered).toBe(false); // 保存すると直る
    expect(again.getPages().map((p) => mediaWidth(p.dict))).toEqual([612, 400]);
    expectUntouchedEqual(doc, again, new Set([4]));
  });

  it("uses an xref stream for the complete xref when objects live in object streams", () => {
    const data = streamed();
    const at = text(data).lastIndexOf("startxref");
    const broken = concat([data.subarray(0, at), "startxref\n999999\n%%EOF\n"]);
    const doc = PdfDocument.load(broken);
    expect(doc.recovered).toBe(true);
    doc.setObject(new PdfRef(3, 0), withBox(doc.getPages()[0]!.dict, 300));
    const out = doc.save(deterministic());
    const section = lastSection(out);
    expect(section.kind).toBe("stream");
    expect(section.trailer.get("Prev")).toBeUndefined();
    expect(section.entries.get(4)).toEqual({ type: 2, stream: 5, index: 1 });
    const again = PdfDocument.load(out);
    expect(again.recovered).toBe(false);
    expect(again.getPages().map((p) => mediaWidth(p.dict))).toEqual([300, 595]);
  });

  it("handles junk before the header (new offsets are counted from the start of the file)", () => {
    const data = concat(["JUNK BEFORE HEADER\n", classic()]);
    const doc = PdfDocument.load(data);
    expect(doc.recovered).toBe(false);
    doc.setObject(new PdfRef(4, 0), withBox(doc.getPages()[1]!.dict, 400));
    const again = PdfDocument.load(doc.save(deterministic()));
    expect(again.getPages().map((p) => mediaWidth(p.dict))).toEqual([612, 400]);
  });
});

describe("save: encrypted documents (§7.6)", () => {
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
    it(`${name}: new and changed strings and streams are encrypted, and read back`, () => {
      const data = fixture(name);
      const doc = PdfDocument.load(data, { password });
      const title = "新しい題名 (secret-title)";
      const infoRef = doc.trailer.get("Info") as PdfRef;
      const info = new Map((doc.resolve(infoRef) as PdfDict).map);
      info.set("Title", new PdfString(utf8(title), false));
      doc.setObject(infoRef, new PdfDict(info));

      const page = doc.getPages()[0]!;
      const original = doc.resolve(page.dict.get("Contents")) as PdfStream;
      const added = doc.createObject(new PdfStream(new PdfDict(), enc("0 0 1 rg 1 1 9 9 re f % secret-content"), 0));
      const copied = doc.createObject(original); // 別の番号へ写す：鍵が変わるので暗号化し直す
      const pd = new Map(page.dict.map);
      pd.set("Contents", [page.dict.get("Contents")!, added]);
      pd.set("Copy", copied);
      doc.setObject(page.ref!, new PdfDict(pd));

      const out = doc.save(deterministic());
      expectPrefix(out, data);
      const appended = text(out.subarray(data.length));
      expect(appended).not.toContain("secret-title");
      expect(appended).not.toContain("secret-content");
      expect(appended).not.toContain("Hello, encrypted world");

      const ids = doc.resolve(doc.trailer.get("ID")) as PdfString[];
      const newIds = lastSection(out).trailer.get("ID") as PdfString[];
      expect(newIds[0]!.bytes).toEqual(ids[0]!.bytes); // 鍵は ID の1つ目から作るので変えない
      expect(newIds[1]!.bytes).not.toEqual(ids[1]!.bytes);

      const again = PdfDocument.load(out, { password });
      expect(again.recovered).toBe(false);
      expect(again.security).not.toBeNull();
      const t = (again.resolve(again.trailer.get("Info")) as PdfDict).get("Title") as PdfString;
      expect(new TextDecoder().decode(t.bytes)).toBe(title);
      const p = again.getPages()[0]!;
      const contents = again.resolve(p.dict.get("Contents")) as PdfObject[];
      expect(text(again.decodeStream(again.resolve(contents[0]) as PdfStream))).toContain("(Hello, encrypted world) Tj");
      expect(text(again.decodeStream(again.resolve(contents[1]) as PdfStream))).toContain("secret-content");
      expect(text(again.decodeStream(again.resolve(p.dict.get("Copy")) as PdfStream))).toContain("(Hello, encrypted world) Tj");
      const meta = again.resolve(again.catalog!.get("Metadata")) as PdfStream;
      expect(text(again.decodeStream(meta))).toContain("pdf-editor-fixture");

      if (password !== "") expect(PdfDocument.load(out).needsPassword).toBe(true);
    });
  }

  it("keeps XMP metadata in clear text when /EncryptMetadata is false", () => {
    const doc = PdfDocument.load(fixture("aes-128-cleartext-metadata.pdf"));
    const meta = doc.resolve(doc.catalog!.get("Metadata")) as PdfStream;
    const copy = doc.createObject(meta);
    const catalog = new Map(doc.catalog!.map);
    catalog.set("Metadata", copy);
    doc.setObject(doc.trailer.get("Root") as PdfRef, new PdfDict(catalog));
    const out = doc.save(deterministic());
    const again = PdfDocument.load(out);
    expect(text(again.decodeStream(again.resolve(again.catalog!.get("Metadata")) as PdfStream))).toContain("pdf-editor-fixture");
    // 平文のまま書かれている（qpdf の作ったメタデータは Flate で縮んでいるので、展開して確かめる）
    const raw = (again.getObject(copy.num, 0) as PdfStream).raw;
    expect(raw).toEqual(meta.raw);
  });

  it("refuses to save changes without the password, and refuses to change /Encrypt", () => {
    const locked = PdfDocument.load(fixture("aes-256-user.pdf"));
    locked.setObject(locked.trailer.get("Info") as PdfRef, new PdfDict());
    expect(() => locked.save()).toThrow(PdfError);

    const doc = PdfDocument.load(fixture("aes-128.pdf"));
    expect(() => doc.setObject(doc.trailer.get("Encrypt") as PdfRef, new PdfDict())).toThrow(PdfError);
  });

  it("writes the same bytes again for an unchanged stream kept under its own number", () => {
    const doc = PdfDocument.load(fixture("aes-256.pdf"));
    const page = doc.getPages()[0]!;
    const contentsRef = page.dict.get("Contents") as PdfRef;
    const s = doc.getObject(contentsRef.num, contentsRef.gen) as PdfStream;
    doc.setObject(contentsRef, s);
    const again = PdfDocument.load(doc.save(deterministic()));
    expect((again.getObject(contentsRef.num, contentsRef.gen) as PdfStream).raw).toEqual(s.raw);
  });
});

describe("save: names and strings survive", () => {
  it("round-trips unusual names and binary strings through a save", () => {
    const doc = PdfDocument.load(classic());
    const value = new PdfDict(
      new Map<string, PdfObject>([
        ["A B#()", new PdfName("\x00\xff/%")],
        ["S", new PdfString(Uint8Array.from({ length: 256 }, (_, i) => i), false)],
        ["H", new PdfString(enc("hex"), true)],
      ]),
    );
    const ref = doc.createObject(value);
    const again = PdfDocument.load(doc.save(deterministic()));
    expect(again.getObject(ref.num, 0)).toEqual(value);
  });
});
