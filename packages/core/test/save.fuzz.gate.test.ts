// 書き出しの乱数検査（決まった種で再現できる）。
// 1. 乱数で作ったオブジェクトを書いて読み直すと、同じものに戻る。
// 2. 乱数の編集を保存して読み直すと、編集したものは新しい値、それ以外は元の値で読める。
import { readFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  ByteWriter,
  Parser,
  PdfDict,
  PdfDocument,
  PdfName,
  PdfRef,
  PdfStream,
  writeObject,
  type PdfObject,
} from "../src";
import { PdfBuilder, basicObjects, enc } from "./helpers/build";
import { randomBytesFrom, randomObject, rng } from "./helpers/random";

describe("writer fuzz", () => {
  it("random objects survive write → parse unchanged", () => {
    const r = rng(20261204);
    for (let i = 0; i < 20_000; i++) {
      const o = randomObject(r);
      const w = new ByteWriter();
      writeObject(w, o);
      const back = new Parser(w.toBytes(), 0).parseObject();
      expect(back).toEqual(o);
    }
  });
});

const fixture = (name: string) => new Uint8Array(readFileSync(new URL(`fixtures/${name}`, import.meta.url)));

function seeds(): [name: string, data: Uint8Array, password: string, rounds: number][] {
  const classic = basicObjects(new PdfBuilder());
  classic.stream(5, "/Filter /FlateDecode", deflateSync(enc("BT /F1 12 Tf (hello) Tj ET")));
  classic.xrefTable("<< /Size 6 /Root 1 0 R >>");

  const streamed = new PdfBuilder("%PDF-1.5\n");
  streamed.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  streamed.obj(2, "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>");
  streamed.objStm(5, [
    [3, "<< /Type /Page /Parent 2 0 R >>"],
    [4, "<< /Type /Page /Parent 2 0 R /Contents 7 0 R >>"],
  ]);
  streamed.stream(7, "", enc("q Q"), { length: "8 0 R" });
  streamed.obj(8, "3");
  const rows = streamed.rows();
  rows.set(3, [2, 5, 0]);
  rows.set(4, [2, 5, 1]);
  streamed.xrefStream(6, "/Root 1 0 R", rows);

  return [
    ["classic", classic.bytes(), "", 300],
    ["streamed", streamed.bytes(), "", 300],
    ["rc4-40", fixture("rc4-40.pdf"), "", 200],
    ["rc4-128", fixture("rc4-128.pdf"), "", 200],
    ["aes-128", fixture("aes-128.pdf"), "", 200],
    ["aes-128-cleartext-metadata", fixture("aes-128-cleartext-metadata.pdf"), "", 200],
    ["aes-256-objstm (R6)", fixture("aes-256-objstm.pdf"), "", 40],
    ["aes-256-user (R6)", fixture("aes-256-user.pdf"), "pässwörd", 40],
  ];
}

/**
 * 置き換えてよいオブジェクト：辞書と、オブジェクトストリーム・xref ストリーム以外のストリーム。
 * カタログは除く（ストリームに置き換えると文書として読めなくなり、組み立て直しが起きるため）。
 */
function editable(doc: PdfDocument): PdfRef[] {
  const out: PdfRef[] = [];
  const skip = new Set([doc.trailer.get("Encrypt"), doc.trailer.get("Root")].map((x) => (x instanceof PdfRef ? x.num : -1)));
  for (const [num, e] of doc.entries) {
    if (e.type === 0 || skip.has(num)) continue;
    const gen = e.type === 1 ? e.gen : 0;
    const v = doc.getObject(num, gen);
    const dict = v instanceof PdfStream ? v.dict : v instanceof PdfDict ? v : null;
    const type = dict?.get("Type");
    if (!dict || (type instanceof PdfName && (type.name === "ObjStm" || type.name === "XRef"))) continue;
    out.push(new PdfRef(num, gen));
  }
  return out;
}

type Expected = { value: PdfObject } | { dict: PdfDict; data: Uint8Array };

function expectSame(doc: PdfDocument, ref: PdfRef, want: Expected) {
  const got = doc.getObject(ref.num, ref.gen);
  if ("value" in want) {
    expect(got).toEqual(want.value);
    return;
  }
  expect(got).toBeInstanceOf(PdfStream);
  const s = got as PdfStream;
  const dict = new Map(s.dict.map);
  dict.delete("Length");
  const wantDict = new Map(want.dict.map);
  wantDict.delete("Length");
  expect(dict).toEqual(wantDict);
  expect(doc.decodeStream(s)).toEqual(want.data);
}

function snapshot(doc: PdfDocument, ref: PdfRef): Expected {
  const v = doc.getObject(ref.num, ref.gen);
  return v instanceof PdfStream ? { dict: v.dict, data: doc.decodeStream(v) } : { value: v };
}

describe("incremental save fuzz", () => {
  for (const [name, data, password, rounds] of seeds()) {
    it(`${name}: random edits are saved and read back; everything else is unchanged`, () => {
      const r = rng(name.length * 7919 + rounds);
      const random = randomBytesFrom(r);
      for (let round = 0; round < rounds; round++) {
        let current = data;
        // 1〜2回、保存の上に保存を重ねる
        for (let generation = 0; generation < 1 + Math.floor(r() * 2); generation++) {
          const doc = PdfDocument.load(current, { password });
          const targets = editable(doc);
          const expected = new Map<number, [PdfRef, Expected]>();
          for (const ref of targets) expected.set(ref.num, [ref, snapshot(doc, ref)]);

          const edits = 1 + Math.floor(r() * 4);
          for (let i = 0; i < edits; i++) {
            const k = r();
            let value: PdfObject;
            let want: Expected;
            if (k < 0.3) {
              const bytes = Uint8Array.from({ length: Math.floor(r() * 200) }, () => Math.floor(r() * 256));
              const dict = new PdfDict(new Map<string, PdfObject>([["Note", randomObject(r)]]));
              if (dict.get("Note") === null) dict.map.delete("Note");
              value = new PdfStream(dict, bytes, 0);
              want = { dict, data: bytes };
            } else {
              const d = new PdfDict(new Map<string, PdfObject>([["Value", randomObject(r)]]));
              if (d.get("Value") === null) d.map.delete("Value");
              value = d;
              want = { value: d };
            }
            if (k < 0.6 && targets.length > 0) {
              const ref = targets[Math.floor(r() * targets.length)]!;
              doc.setObject(ref, value);
              expected.set(ref.num, [ref, want]);
            } else {
              const ref = doc.createObject(value);
              expected.set(ref.num, [ref, want]);
            }
          }

          const out = doc.save({ randomBytes: random });
          expect(Buffer.from(out.subarray(0, current.length)).equals(Buffer.from(current))).toBe(true);
          const again = PdfDocument.load(out, { password });
          expect(again.recovered).toBe(false);
          for (const [ref, want] of expected.values()) expectSame(again, ref, want);
          current = out;
        }
      }
    }, 300_000);
  }
});
