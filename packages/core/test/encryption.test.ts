import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ByteWriter,
  PdfDict,
  PdfDocument,
  PdfName,
  PdfRef,
  PdfStream,
  PdfString,
  SecurityHandler,
  saslprep,
  writeObject,
  type PdfObject,
} from "../src";
import { PdfBuilder } from "./helpers/build";

// fixtures/ は qpdf（独立した実装）で暗号化したもの。作り方は fixtures/make.mjs。
const fixture = (name: string) => new Uint8Array(readFileSync(new URL(`fixtures/${name}`, import.meta.url)));
const text = (b: Uint8Array) => new TextDecoder("latin1").decode(b);
const utf8 = (s: string) => new TextEncoder().encode(s);

/** 暗号を解いた中身が元の文書と一致することを確かめる。 */
function expectReadable(doc: PdfDocument) {
  const pages = doc.getPages();
  expect(pages).toHaveLength(1);
  const info = doc.resolve(doc.trailer.get("Info")) as PdfDict;
  expect(text((info.get("Title") as PdfString).bytes)).toBe("Fixture Title");
  const content = doc.resolve(pages[0]!.dict.get("Contents")) as PdfStream;
  expect(text(doc.decodeStream(content))).toContain("(Hello, encrypted world) Tj");
  const meta = doc.resolve(doc.catalog!.get("Metadata")) as PdfStream;
  expect(text(doc.decodeStream(meta))).toContain("pdf-editor-fixture");
}

describe("encrypted documents (empty user password)", () => {
  for (const [name, revision] of [
    ["rc4-40.pdf", 2],
    ["rc4-128.pdf", 3],
    ["aes-128.pdf", 4],
    ["aes-128-cleartext-metadata.pdf", 4],
    ["aes-256-r5.pdf", 5],
    ["aes-256.pdf", 6],
    ["aes-256-objstm.pdf", 6],
  ] as const) {
    it(`${name} (R${revision})`, () => {
      const doc = PdfDocument.load(fixture(name));
      expect(doc.recovered).toBe(false);
      expect(doc.isEncrypted).toBe(true);
      expect(doc.needsPassword).toBe(false);
      expect(doc.security?.revisionNumber).toBe(revision);
      expectReadable(doc);
    });
  }

  it("plain.pdf is not encrypted", () => {
    const doc = PdfDocument.load(fixture("plain.pdf"));
    expect(doc.isEncrypted).toBe(false);
    expectReadable(doc);
  });
});

describe("encrypted documents with a user password", () => {
  for (const [name, user] of [
    ["rc4-40-user.pdf", "secret"],
    ["aes-128-user.pdf", "secret"],
    ["aes-256-user.pdf", "pässwörd"], // R6 は UTF-8
    ["aes-256-edge.pdf", "edge-7"], // Algorithm 2.B の終了条件の境界に当たる
  ] as const) {
    it(`${name}: needs a password, accepts the user and owner passwords`, () => {
      const doc = PdfDocument.load(fixture(name));
      expect(doc.needsPassword).toBe(true);
      expect(() => doc.decodeStream(doc.resolve(doc.getPages()[0]!.dict.get("Contents")) as PdfStream)).toThrow(/password/);
      expect(doc.unlock("wrong")).toBe(false);
      expect(doc.unlock(user)).toBe(true);
      expect(doc.security?.isOwner).toBe(false);
      expectReadable(doc);
      expect(doc.unlock("owner")).toBe(true);
      expect(doc.security?.isOwner).toBe(true);
      expectReadable(doc);
    });
  }

  it("accepts the password at load time", () => {
    const doc = PdfDocument.load(fixture("aes-256-user.pdf"), { password: "pässwörd" });
    expect(doc.needsPassword).toBe(false);
    expectReadable(doc);
  });
});

describe("indirect values in the /Encrypt dictionary", () => {
  /**
   * 増分更新で、/Encrypt の /CF・暗号フィルタの辞書・/R を間接オブジェクト（90〜92 番）にする（pdf.js issue7665 と同じ形）。
   * 暗号フィルタの辞書には文字列も入れる：暗号化の辞書から参照されるものは暗号化されない。
   */
  function indirectCryptFilters(name: string): Uint8Array {
    const data = fixture(name);
    const doc = PdfDocument.load(data);
    const encNum = (doc.trailer.get("Encrypt") as PdfRef).num;
    const s = text(data);
    const body = new RegExp(`(?:^|\\n)${encNum} 0 obj\\s*(<<[\\s\\S]*?>>)\\s*endobj`).exec(s)![1]!;
    const cf = /\/CF\s*<<\s*\/StdCF\s*(<<[^<>]*>>)\s*>>/.exec(body)!;
    const r = /\/R (\d)/.exec(body)!;
    const dict = body.replace(cf[0], "/CF 90 0 R").replace(r[0], "/R 92 0 R");
    const stdcf = cf[1]!.replace(">>", " /Note (plain text) >>");
    const prev = Number(/startxref\s+(\d+)\s+%%EOF\s*$/.exec(s)![1]);
    const t = (key: string) => {
      const v = new ByteWriter();
      writeObject(v, doc.trailer.get(key)!);
      return text(v.toBytes());
    };
    let out = s.endsWith("\n") ? "" : "\n";
    const offsets: number[] = [];
    for (const [n, b] of [[encNum, dict], [90, "<< /StdCF 91 0 R >>"], [91, stdcf], [92, r[1]!]] as const) {
      offsets.push(data.length + out.length);
      out += `${n} 0 obj\n${b}\nendobj\n`;
    }
    const xref = data.length + out.length;
    const row = (o: number) => `${String(o).padStart(10, "0")} 00000 n \n`;
    out += `xref\n${encNum} 1\n${row(offsets[0]!)}90 3\n${offsets.slice(1).map(row).join("")}`;
    out += `trailer\n<< /Size 93 /Root ${t("Root")} /Info ${t("Info")} /ID ${t("ID")} /Encrypt ${encNum} 0 R /Prev ${prev} >>\n`;
    out += `startxref\n${xref}\n%%EOF\n`;
    return Uint8Array.from([...data, ...Array.from(out, (c) => c.charCodeAt(0))]);
  }

  for (const name of ["aes-128.pdf", "aes-256.pdf", "aes-256-objstm.pdf"]) {
    it(`${name}: resolves them, and keeps them out of encryption and object streams`, () => {
      const doc = PdfDocument.load(indirectCryptFilters(name));
      expect(doc.recovered).toBe(false);
      expect(doc.needsPassword).toBe(false);
      expectReadable(doc);
      expect(() => doc.setObject(new PdfRef(91, 0), new PdfDict())).toThrow(/encryption dictionary/);

      const out = doc.rewrite({ randomBytes: (n) => new Uint8Array(n).fill(7) });
      expect(text(out)).toContain("(plain text)");
      const again = PdfDocument.load(out);
      expectReadable(again);
      for (const n of [90, 91, 92]) expect(again.entries.get(n)?.type, `object ${n}`).toBe(1);
    });
  }
});

describe("encrypted documents with a damaged xref", () => {
  it("recovers and still decrypts, including objects in encrypted object streams", () => {
    for (const name of ["aes-128.pdf", "aes-256-objstm.pdf", "rc4-40.pdf"]) {
      const bytes = fixture(name);
      const cut = text(bytes).lastIndexOf("startxref");
      const doc = PdfDocument.load(bytes.subarray(0, cut));
      expect(doc.recovered, name).toBe(true);
      expectReadable(doc);
    }
  });
});

describe("R6 passwords are prepared with SASLprep (§7.6.4.3.3, RFC 4013)", () => {
  it("maps and normalizes like RFC 4013's examples", () => {
    expect(saslprep("I­X")).toBe("IX"); // 消える文字（B.1）
    expect(saslprep("user")).toBe("user");
    expect(saslprep("USER")).toBe("USER");
    expect(saslprep("ª")).toBe("a"); // NFKC
    expect(saslprep("Ⅸ")).toBe("IX"); // NFKC
    expect(saslprep("a b　c")).toBe("a b c"); // 空白（C.1.2）
    expect(saslprep("a​b﻿")).toBe("ab");
  });

  it("opens a file whose key was made from the prepared password", () => {
    // qpdf に "IX" で暗号化させた。"Ⅸ" を SASLprep すると "IX" になる
    const doc = PdfDocument.load(fixture("aes-256-saslprep.pdf"));
    expect(doc.needsPassword).toBe(true);
    expect(doc.unlock("Ⅸ")).toBe(true);
    expect(doc.unlock("I­X")).toBe(true);
    expectReadable(doc);
  });

  it("also tries the password as typed, for writers that skip SASLprep", () => {
    // qpdf は SASLprep をかけないので、"Ⅸ" で暗号化したファイルの鍵は "Ⅸ" の UTF-8 から作られている
    const doc = PdfDocument.load(fixture("aes-256-raw-password.pdf"));
    expect(doc.unlock("IX")).toBe(false);
    expect(doc.unlock("Ⅸ")).toBe(true);
    expectReadable(doc);
  });
});

describe("only embedded files encrypted (/StmF and /StrF Identity, /EFF StdCF; §7.6.5)", () => {
  // aes-128-user.pdf（qpdf、利用者パスワード "secret"）の /O・/U・/ID をそのまま使い、
  // 本文は平文、埋め込みファイルだけを StdCF（AESV2）で暗号化した文書を組み立てる。
  function attachmentOnly(): { data: Uint8Array; plain: string } {
    const base = PdfDocument.load(fixture("aes-128-user.pdf"));
    const enc0 = base.resolve(base.trailer.get("Encrypt")) as PdfDict;
    const encDict = new PdfDict(new Map(enc0.map));
    encDict.map.set("StmF", new PdfName("Identity"));
    encDict.map.set("StrF", new PdfName("Identity"));
    encDict.map.set("EFF", new PdfName("StdCF"));
    const ids = base.resolve(base.trailer.get("ID")) as PdfString[];
    const sec = SecurityHandler.open(encDict, ids[0]!.bytes, utf8("secret"))!;
    const plain = "the secret attachment";
    const encrypted = sec.encryptStream(utf8(plain), 6, 0, new Uint8Array(16).fill(7), "StdCF");

    const objText = (o: PdfObject) => {
      const w = new ByteWriter();
      writeObject(w, o);
      return String.fromCharCode(...w.toBytes());
    };
    const b = new PdfBuilder();
    b.obj(1, "<< /Type /Catalog /Pages 2 0 R /Names << /EmbeddedFiles << /Names [(a.txt) 7 0 R] >> >> >>");
    b.obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
    b.obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents 4 0 R >>");
    b.stream(4, "", utf8("BT (visible) Tj ET"));
    b.obj(5, objText(encDict));
    b.stream(6, "/Type /EmbeddedFile", encrypted);
    b.obj(7, "<< /Type /Filespec /F (a.txt) /EF << /F 6 0 R >> >>");
    b.obj(8, "<< /Title (plain title) >>");
    b.xrefTable(`<< /Size 9 /Root 1 0 R /Encrypt 5 0 R /Info 8 0 R /ID ${objText(ids)} >>`);
    return { data: b.bytes(), plain };
  }

  it("opens without the password; only the embedded file needs it", () => {
    const { data, plain } = attachmentOnly();
    const doc = PdfDocument.load(data);
    expect(doc.needsPassword).toBe(false);
    expect(doc.security?.hasKey).toBe(false);
    const title = (doc.resolve(doc.trailer.get("Info")) as PdfDict).get("Title") as PdfString;
    expect(text(title.bytes)).toBe("plain title");
    const page = doc.getPages()[0]!;
    expect(text(doc.decodeStream(doc.resolve(page.dict.get("Contents")) as PdfStream))).toBe("BT (visible) Tj ET");
    const file = doc.getObject(6, 0) as PdfStream;
    expect(() => doc.decodeStream(file)).toThrow(/password/);

    expect(doc.unlock("wrong")).toBe(false);
    expect(doc.needsPassword).toBe(false); // 本文は読めるまま
    expect(doc.unlock("secret")).toBe(true);
    expect(text(doc.decodeStream(doc.getObject(6, 0) as PdfStream))).toBe(plain);
  });

  it("encrypts new embedded files with /EFF, and saves other edits without the password", () => {
    const { data } = attachmentOnly();
    const doc = PdfDocument.load(data, { password: "secret" });
    const added = doc.createObject(new PdfStream(new PdfDict(new Map([["Type", new PdfName("EmbeddedFile")]])), utf8("new attachment"), 0));
    const page = doc.createObject(new PdfStream(new PdfDict(), utf8("BT (new page text) Tj ET"), 0));
    const saved = doc.save();
    const appended = text(saved.subarray(data.length));
    expect(appended).not.toContain("new attachment"); // 暗号化された
    expect(appended).toContain("new page text"); // StmF は Identity なので平文のまま
    const again = PdfDocument.load(saved, { password: "secret" });
    expect(text(again.decodeStream(again.getObject(added.num, 0) as PdfStream))).toBe("new attachment");
    expect(text(again.decodeStream(again.getObject(page.num, 0) as PdfStream))).toBe("BT (new page text) Tj ET");

    const keyless = PdfDocument.load(data);
    keyless.setObject(new PdfRef(8, 0), new PdfDict(new Map([["Title", new PdfString(utf8("edited"), false)]])));
    const t = (PdfDocument.load(keyless.save()).resolve(new PdfRef(8, 0)) as PdfDict).get("Title") as PdfString;
    expect(text(t.bytes)).toBe("edited");
  });
});

describe("cross-reference streams are never encrypted (§7.6.3)", () => {
  it("writes an old xref stream object back without encrypting the strings in its dictionary", () => {
    const doc = PdfDocument.load(fixture("aes-256-objstm.pdf"));
    const [num, entry] = [...doc.entries].find(([n, e]) => {
      const v = e.type === 1 ? doc.getObject(n, e.gen) : null;
      return v instanceof PdfStream && (v.dict.get("Type") as PdfName | undefined)?.name === "XRef";
    })!;
    const before = doc.getObject(num, entry.type === 1 ? entry.gen : 0) as PdfStream;
    doc.setObject(new PdfRef(num, 0), before);
    const again = PdfDocument.load(doc.save());
    const after = again.getObject(num, 0) as PdfStream;
    expect(after.dict.get("ID")).toEqual(before.dict.get("ID"));
  });
});
