// 署名した PDF を手で組む（署名の中身の一致を確かめる試験用）。CMS も手で組むので、署名の値は仮のもの。
import { createHash } from "node:crypto";
import { concat, enc } from "./build";

export const tlv = (tag: number, ...parts: Uint8Array[]): Uint8Array => {
  const body = concat(parts);
  const n = body.length;
  const len = n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 255];
  return concat([Uint8Array.of(tag, ...len), body]);
};
export const seq = (...p: Uint8Array[]) => tlv(0x30, ...p);
const set = (...p: Uint8Array[]) => tlv(0x31, ...p);
export const octet = (b: Uint8Array) => tlv(0x04, b);
const int = (v: number) => tlv(0x02, Uint8Array.of(v));
function oid(s: string): Uint8Array {
  const [a, b, ...rest] = s.split(".").map(Number);
  const out = [a! * 40 + b!];
  for (const v of rest) {
    const bytes = [v & 0x7f];
    for (let x = v >> 7; x > 0; x >>= 7) bytes.unshift((x & 0x7f) | 0x80);
    out.push(...bytes);
  }
  return tlv(0x06, Uint8Array.from(out));
}
const SHA256 = "2.16.840.1.101.3.4.2.1";

/** 署名者の情報に messageDigest を入れた SignedData（detached） */
export function cms(digest: Uint8Array, hash = SHA256): Uint8Array {
  const signer = seq(int(1), seq(seq(), int(1)), seq(oid(hash)),
    tlv(0xa0, seq(oid("1.2.840.113549.1.9.4"), set(octet(digest)))),
    seq(oid("1.2.840.113549.1.1.1")), octet(new Uint8Array(8)));
  return seq(oid("1.2.840.113549.1.7.2"), tlv(0xa0, seq(int(1), set(seq(oid(hash))), seq(oid("1.2.840.113549.1.7.1")), set(signer))));
}
/** 時刻印（TSTInfo の messageImprint） */
export function timestamp(digest: Uint8Array): Uint8Array {
  const tst = seq(int(1), oid("1.2.3"), seq(seq(oid(SHA256)), octet(digest)), int(7));
  return seq(oid("1.2.840.113549.1.7.2"), tlv(0xa0, seq(int(3), set(seq(oid(SHA256))),
    seq(oid("1.2.840.113549.1.9.16.1.4"), tlv(0xa0, octet(tst))), set(seq(int(1))))));
}

const SLOT = 8192; // /Contents の場所（16進で 16384 字）

export const sha256 = (b: Uint8Array) => new Uint8Array(createHash("sha256").update(b).digest());

export interface SignedOptions {
  /** 範囲のバイト列から、/Contents に入れる CMS を作る（既定：SHA-256 の messageDigest） */
  make?: (covered: Uint8Array) => Uint8Array;
  /** 署名辞書の型と SubFilter */
  sigType?: string;
  /** カタログに足す項目（/Perms << /DocMDP 5 0 R >> など。署名辞書は 5 0 R） */
  catalog?: string;
  /** ページの /Contents（中身は 6 0 obj）と /Resources */
  content?: string;
  resources?: string;
  /** 7 番から先のオブジェクト */
  objects?: string[];
  /** 署名辞書に足す項目（/Reference など） */
  sigExtra?: string;
}

/** 1つの署名（5 0 obj、値のある署名欄 4 0 obj）を持つ PDF */
export function signedPdf(o: SignedOptions = {}): Uint8Array {
  const make = o.make ?? ((c: Uint8Array) => cms(sha256(c)));
  const sigType = o.sigType ?? "/Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached";
  const head = "%PDF-1.7\n";
  const content = o.content ?? "";
  const objs = [
    `1 0 obj\n<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [4 0 R] /SigFlags 3 >> ${o.catalog ?? ""} >>\nendobj\n`,
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Annots [4 0 R] /Contents 6 0 R /Resources ${o.resources ?? "<< >>"} >>\nendobj\n`,
    "4 0 obj\n<< /FT /Sig /T (s) /Subtype /Widget /Rect [0 0 0 0] /P 3 0 R /V 5 0 R >>\nendobj\n",
  ];
  const tail = [
    `6 0 obj\n<< /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj\n`,
    ...(o.objects ?? []).map((x, i) => `${i + 7} 0 obj\n${x}\nendobj\n`),
  ];
  const count = 7 + (o.objects?.length ?? 0);
  const range = "/ByteRange [0000000000 0000000000 0000000000 0000000000]";
  const sigStart = `5 0 obj\n<< ${sigType} ${o.sigExtra ?? ""} ${range} /Contents <`;
  const sigEnd = "> >>\nendobj\n";
  const offsets: number[] = [];
  let at = head.length;
  for (const x of objs) { offsets.push(at); at += x.length; }
  offsets.push(at); // 5
  const before = head + objs.join("") + sigStart;
  const contentsAt = before.length - 1; // "<" の位置
  at = before.length + SLOT * 2 + sigEnd.length;
  for (const x of tail) { offsets.push(at); at += x.length; }
  const xrefAt = at;
  const xref = `xref\n0 ${count}\n0000000000 65535 f \n${offsets.map((v) => `${String(v).padStart(10, "0")} 00000 n \n`).join("")}` +
    `trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  const from = contentsAt + 2 + SLOT * 2;
  const total = xrefAt + xref.length;
  const filled = `[${[0, contentsAt, from, total - from].map((v) => String(v).padStart(10, "0")).join(" ")}]`;
  const all = enc(before.replace("[0000000000 0000000000 0000000000 0000000000]", filled) + "0".repeat(SLOT * 2) + sigEnd + tail.join("") + xref);
  const covered = concat([all.subarray(0, contentsAt), all.subarray(from)]);
  const hex = Array.from(make(covered), (b) => b.toString(16).padStart(2, "0")).join("");
  all.set(enc(hex), contentsAt + 1);
  return all;
}
