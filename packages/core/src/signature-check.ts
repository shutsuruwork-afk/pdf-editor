// §12.8.1、§12.8.3。署名・時刻印が、署名した時点のバイト列のままかを確かめる（署名の「中身の一致」だけ）。
// 署名辞書の /ByteRange が指すバイト列の要約値を計算し直し、署名（/Contents の CMS）に入った要約値と比べる。
// 合わなければ、署名のあとでファイルが書き換えられている（ほかのソフトが全体を書き直したときも、範囲がずれて合わない）。
// 確かめないこと：署名した人の証明書が信用できるか、署名そのもの（署名者の鍵による計算）が正しいか。なので、わざと
// 要約値ごと作り替えた偽物は見抜けない。見抜くのは、署名を知らずに中身を変えたこと。
import type { PdfDocument } from "./document";
import { Lexer } from "./lexer";
import { PdfDict, PdfName, PdfString, PdfStream, type PdfObject } from "./objects";
import { sha1 } from "./crypto/sha1";
import { sha256, sha384, sha512 } from "./crypto/sha2";

/**
 * intact：署名した範囲がファイルの終わりまでで、中身も合う。
 * added：署名した版の中身は合うが、そのあとに追記がある（ほかの署名・記入・変更。署名した版は保たれている）。
 * broken：範囲が合わない、または中身が合わない（署名のあとで書き換えられた）。
 * unchecked：この形式の署名は確かめられない（中身の一致を見るには署名者の鍵の計算が要る、など）。
 */
export type SignatureState = "intact" | "added" | "broken" | "unchecked";
export interface SignatureCheck {
  readonly state: SignatureState;
  /** 時刻印（/DocTimeStamp・ETSI.RFC3161）か */
  readonly timestamp: boolean;
}

type Hash = (b: Uint8Array) => Uint8Array;
const HASHES: Record<string, Hash> = {
  "1.3.14.3.2.26": sha1,
  "2.16.840.1.101.3.4.2.1": sha256,
  "2.16.840.1.101.3.4.2.2": sha384,
  "2.16.840.1.101.3.4.2.3": sha512,
};
const MESSAGE_DIGEST = "1.2.840.113549.1.9.4";
const SIGNED_DATA = "1.2.840.113549.1.7.2";
const TST_INFO = "1.2.840.113549.1.9.16.1.4";

/** DER（と、署名でよく使われる不定長の BER）の要素 */
interface Node { readonly tag: number; readonly body: Uint8Array; readonly kids: () => Node[] }

function read(b: Uint8Array, at: number): { node: Node; end: number } {
  if (at + 2 > b.length) throw new Error("short");
  const tag = b[at]!;
  if ((tag & 0x1f) === 0x1f) throw new Error("tag");
  let len = b[at + 1]!, p = at + 2;
  if (len === 0x80) {
    // 不定長：中の要素を読み、終わりのしるし（00 00）まで
    let q = p;
    while (!(b[q] === 0 && b[q + 1] === 0)) q = read(b, q).end;
    const body = b.subarray(p, q);
    return { node: node(tag, body), end: q + 2 };
  }
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n > 4) throw new Error("length");
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + b[p++]!;
  }
  if (p + len > b.length) throw new Error("short");
  return { node: node(tag, b.subarray(p, p + len)), end: p + len };
}
function node(tag: number, body: Uint8Array): Node {
  return {
    tag, body,
    kids: () => {
      const out: Node[] = [];
      for (let p = 0; p < body.length;) {
        const r = read(body, p);
        out.push(r.node);
        p = r.end;
      }
      return out;
    },
  };
}
/** 構成型の OCTET STRING（BER）は、中の断片をつなぐ */
function octets(n: Node): Uint8Array {
  if (n.tag === 0x04) return n.body;
  if (n.tag === 0x24) {
    const parts = n.kids().map(octets);
    const out = new Uint8Array(parts.reduce((s, x) => s + x.length, 0));
    let o = 0;
    for (const x of parts) { out.set(x, o); o += x.length; }
    return out;
  }
  throw new Error("octets");
}
function oid(n: Node): string {
  if (n.tag !== 0x06) throw new Error("oid");
  const b = n.body, parts: number[] = [];
  let v = 0;
  for (const x of b) {
    v = v * 128 + (x & 0x7f);
    if (!(x & 0x80)) { parts.push(v); v = 0; }
  }
  const first = parts.shift()!;
  return [first < 80 ? Math.floor(first / 40) : 2, first < 80 ? first % 40 : first - 80, ...parts].join(".");
}
const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);

/** CMS の SignedData から、確かめる要約値とその計算のしかた。分からなければ null */
function expected(contents: Uint8Array, subFilter: string): { hash: Hash; digest: Uint8Array; sha1Content?: boolean } | null {
  const info = read(contents, 0).node.kids();
  if (oid(info[0]!) !== SIGNED_DATA) return null;
  const signed = info[1]!.kids()[0]!.kids();
  // version, digestAlgorithms, encapContentInfo, [0] certificates?, [1] crls?, signerInfos
  const encap = signed[2]!.kids();
  const signerInfos = signed[signed.length - 1]!;
  if (signerInfos.tag !== 0x31) return null;
  const signer = signerInfos.kids()[0]?.kids();
  if (!signer) return null;
  const eType = oid(encap[0]!);
  const eContent = encap[1] ? octets(encap[1].kids()[0]!) : null;
  if (eType === TST_INFO && eContent) {
    // 時刻印：TSTInfo の messageImprint（要約のしかたと要約値）
    const tst = read(eContent, 0).node.kids();
    const imprint = tst[2]!.kids();
    const hash = HASHES[oid(imprint[0]!.kids()[0]!)];
    return hash ? { hash, digest: octets(imprint[1]!) } : null;
  }
  if (subFilter === "adbe.pkcs7.sha1" && eContent) return { hash: sha1, digest: eContent, sha1Content: true };
  // 署名した属性の messageDigest（署名した属性がなければ、署名者の鍵の計算なしには確かめられない）
  const attrs = signer.find((k) => k.tag === 0xa0);
  const algorithm = signer[2]!.kids()[0]!;
  const hash = HASHES[oid(algorithm)];
  if (!attrs || !hash) return null;
  for (const a of attrs.kids()) {
    const [type, values] = a.kids();
    if (type && values && oid(type) === MESSAGE_DIGEST) return { hash, digest: octets(values.kids()[0]!) };
  }
  return null;
}

function nameOf(doc: PdfDocument, v: PdfObject | undefined): string {
  const n = doc.resolve(v);
  return n instanceof PdfName ? n.name : "";
}

/** 1つの署名辞書を確かめる */
export function checkSignature(doc: PdfDocument, sig: PdfDict): SignatureCheck {
  const subFilter = nameOf(doc, sig.get("SubFilter"));
  const timestamp = nameOf(doc, sig.get("Type")) === "DocTimeStamp" || subFilter === "ETSI.RFC3161";
  const result = (state: SignatureState): SignatureCheck => ({ state, timestamp });
  const data = doc.data;
  const range = doc.resolve(sig.get("ByteRange"));
  const contents = doc.resolve(sig.get("Contents"));
  if (!Array.isArray(range) || range.length !== 4 || !(contents instanceof PdfString)) return result("broken");
  const values = range.map((v) => doc.resolve(v));
  if (!values.every((v): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0)) return result("broken");
  const [start, len1, from, len2] = values as [number, number, number, number];
  // 範囲はファイルの頭から始まり、/Contents の値（<16進>）だけを除く
  if (start !== 0 || len1 >= from || from + len2 > data.length) return result("broken");
  // 署名の値は、範囲が除いた所のバイト列から読む（1つの16進文字列で、ちょうど範囲の間を埋める）。暗号化された文書でも
  // 署名辞書の /Contents は暗号化されない（§7.6.2）ので、辞書から読んだ値（ほかの文字列と一緒に復号されている）は使わない
  const gap = new Lexer(data, len1);
  const value = data[len1] === 0x3c && data[len1 + 1] !== 0x3c ? gap.next() : null;
  if (value?.type !== "string" || !value.hex || gap.pos !== from || data[from - 1] !== 0x3e) return result("broken");
  // 除いた所は、この辞書の /Contents の値（暗号化された文書では、辞書の値が復号されているので比べられない）
  if (!doc.isEncrypted && !equal(value.bytes, contents.bytes)) return result("broken");
  // 生の RSA 署名：要約値は署名者の鍵の計算の中にしかない
  if (subFilter === "adbe.x509.rsa_sha1") return result("unchecked");
  let want: ReturnType<typeof expected>;
  try { want = expected(value.bytes, subFilter); }
  catch { return result("broken"); }
  if (!want) return result("unchecked");
  const covered = new Uint8Array(len1 + len2);
  covered.set(data.subarray(0, len1));
  covered.set(data.subarray(from, from + len2), len1);
  const got = want.hash(covered);
  if (!equal(got, want.digest)) return result("broken");
  return result(from + len2 === data.length || onlyWhitespace(data.subarray(from + len2)) ? "intact" : "added");
}

const onlyWhitespace = (b: Uint8Array) => b.every((x) => x === 0x0a || x === 0x0d || x === 0x20 || x === 0x00);

/** 文書の署名・時刻印をすべて確かめる（値のある署名欄・/Perms・ほかの場所の署名辞書） */
export function checkSignatures(doc: PdfDocument): SignatureCheck[] {
  const out: SignatureCheck[] = [];
  const seen = new Set<PdfObject>();
  const queue: PdfObject[] = [doc.catalog];
  while (queue.length) {
    const v = doc.resolve(queue.pop());
    if (!v || typeof v !== "object" || seen.has(v)) continue;
    seen.add(v);
    if (Array.isArray(v)) { queue.push(...v); continue; }
    const dict = v instanceof PdfStream ? v.dict : v;
    if (!(dict instanceof PdfDict)) continue;
    if (dict.get("ByteRange") != null && dict.get("Contents") != null && !(v instanceof PdfStream)) {
      out.push(checkSignature(doc, dict));
      continue;
    }
    for (const x of dict.map.values()) queue.push(x);
  }
  return out;
}
