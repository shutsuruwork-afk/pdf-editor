import { CannotAdd } from "../add/primitives";
import { sha256 } from "../crypto/sha2";
import { PdfError } from "../errors";
import type { AuthorIssue, AuthorResult } from "./types";

export class AuthorError extends PdfError {
  readonly issue: AuthorIssue;
  constructor(issue: Omit<AuthorIssue, "severity"> & Pick<Partial<AuthorIssue>, "severity">) {
    super(issue.message);
    this.issue = { severity: "reject", ...issue };
  }
}
export const revise = "指定した要素と値を確認してください。";
export function need(condition: unknown, message: string, code = "input", next = revise,
    details: Partial<AuthorIssue> = {}): asserts condition {
  if (!condition) throw new AuthorError({ code, message, next, ...details });
}
export function context<T>(at: Partial<AuthorIssue>, fn: () => T): T {
  try { return fn(); }
  catch (e) {
    if (e instanceof AuthorError) throw new AuthorError({ ...at, ...e.issue });
    if (e instanceof CannotAdd) {
      throw new AuthorError({ ...at, code: e.reason, message: e.message, next: "指定した文字、書体の権限、画像形式を確かめてください。" });
    }
    if (e instanceof PdfError) {
      throw new AuthorError({ ...at, code: "pdf", message: e.message, next: "元のファイルと書体を確認してください。" });
    }
    throw e;
  }
}
export function attempt<T>(fn: () => T): AuthorResult<T> {
  try { return { ok: true, value: context({}, fn) }; }
  catch (e) {
    if (e instanceof AuthorError) return { ok: false, issue: e.issue };
    throw e;
  }
}

export const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
export const hexHash = (data: Uint8Array): string => [...sha256(data)].map(v => v.toString(16).padStart(2, "0")).join("");
export function plain(v: unknown): asserts v is Record<string, unknown> {
  need(v != null && typeof v === "object" && !Array.isArray(v) &&
    (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null), "オブジェクトが必要です。");
}
export function keys(v: unknown, allowed: string): void {
  plain(v);
  const set = new Set(allowed.split(" "));
  for (const k of Object.keys(v)) need(set.has(k), "未知の項目: " + k.slice(0, 80));
}
export function id(v: unknown): asserts v is string {
  need(typeof v === "string" && /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,79}$/u.test(v) &&
    !Object.hasOwn(Object.prototype, v) && v !== "prototype", "名前には80字以内の文字・数字と . _ - だけを使ってください。");
}
export function number(v: unknown, min: number, max: number, label: string): asserts v is number {
  need(typeof v === "number" && Number.isFinite(v) && v >= min && v <= max, label + "は " + min + "〜" + max + " の範囲で指定してください。");
}
export function integer(v: unknown, min: number, max: number, label: string): asserts v is number {
  number(v, min, max, label);
  need(Number.isInteger(v), label + "は整数で指定してください。");
}
export function text(v: unknown, max = 100_000, allowEmpty = false): asserts v is string {
  need(typeof v === "string" && (allowEmpty || v.trim()) && v.length <= max &&
    !/[\p{Cs}\u0000-\u0009\u000b-\u001f\u007f-\u009f]/u.test(v), "長さと制御文字を確認してください。改行には LF を使います。");
}
export function color(c: unknown): asserts c is string {
  need(typeof c === "string" && /^#[\da-fA-F]{6}$/.test(c), "色は #rrggbb で指定してください。");
}
export function align(a: unknown): void {
  need(a === "start" || a === "center" || a === "end", "揃え方は start・center・end のいずれかです。");
}

/** The command boundary accepts data, not callbacks, prototypes, accessors or circular graphs.
 * Stable property order makes independent replay and byte comparison possible. */
export function copy<T>(source: T): T {
  let nodes = 0, chars = 0;
  function clean(v: unknown, depth: number): unknown {
    need(++nodes <= 150_000 && depth <= 16, "構造が大きすぎます。", "limit");
    if (v === null || typeof v === "boolean") return v;
    if (typeof v === "number") {
      need(Number.isFinite(v), "有限の数を指定してください。");
      return v;
    }
    if (typeof v === "string") {
      chars += v.length;
      need(chars <= 1_000_000, "1,000,000字を超えます。", "limit");
      return v;
    }
    const array = Array.isArray(v);
    if (!array) plain(v);
    if (array) need(v.length <= 25_000 && Object.keys(v).length === v.length, "配列の長さか添字が不正です。", "limit");
    const out: Record<string, unknown> = array ? [] as unknown as Record<string, unknown> : {};
    for (const k of Object.keys(v as object).sort()) {
      need(k.length <= 80 && !Object.hasOwn(Object.prototype, k) && k !== "prototype" &&
        (!array || (/^(0|[1-9]\d*)$/.test(k) && Number(k) < v.length)), "無効な名前です。");
      const d = Object.getOwnPropertyDescriptor(v, k);
      need(d && "value" in d, "データだけを指定してください。");
      out[k] = clean(d.value, depth + 1);
    }
    return out;
  }
  return clean(source, 0) as T;
}
export const canonical = (value: unknown): string => JSON.stringify(copy(value));
