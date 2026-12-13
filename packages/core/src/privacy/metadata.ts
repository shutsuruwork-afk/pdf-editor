// §14.3.2。XMP の文字列のうち意味と範囲の両方が決まるものだけを扱う。
// 名前空間の接頭辞は書き手が選べる。「dc:title」という綴りだけでは決めない。
// DTD・外部実体・未知の符号化には手を出さず、XMP 全体を捨てることもしない。
import { PdfError } from "../errors";
import { name, type Scan } from "./graph";
import type { Match, Terms } from "./report";

const rdf = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const xml = "http://www.w3.org/XML/1998/namespace";
const labels = new Map([
  ["http://purl.org/dc/elements/1.1/", ["title", "description", "subject", "creator"]],
  ["http://ns.adobe.com/pdf/1.3/", ["Producer", "Keywords"]],
  ["http://ns.adobe.com/xap/1.0/", ["CreatorTool", "Label"]],
]);

export function metadata(scan: Scan): void {
  for (const stream of scan.metadata) {
    const site = { area: "metadata" as const, object: scan.number(stream) };
    const otherUse = scan.readStreams.has(stream);
    scan.readStreams.add(stream);
    if (otherUse || name(scan.doc, stream.dict.get("Type")) !== "Metadata" ||
        name(scan.doc, stream.dict.get("Subtype")) !== "XML") {
      scan.report.add("unsupported", site);
      continue;
    }
    try {
      const notes: string[] = [];
      const bytes = scan.doc.decodeStream(stream, notes);
      if (notes.length) throw new PdfError("unreliable XMP data");
      if (!bytes.length) continue; // 空のメタデータには元の文はない
      if (bytes.length > 2_000_000) {
        scan.report.add("limit", site);
        continue;
      }
      const source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      const { changes, other } = read(source, scan.terms);
      for (const { kind, target } of other) {
        scan.report.add(kind === "exact" ? "unsupported" : kind, { ...site, target });
      }
      if (!changes.length) continue;
      if (!scan.writable(stream)) {
        for (const { target } of changes) scan.report.add("shared", { ...site, target });
        continue;
      }
      const output: string[] = [];
      let start = 0;
      for (const change of changes.sort((a, b) => a.start - b.start)) {
        output.push(source.slice(start, change.start));
        start = change.end;
        scan.report.add("hidden", { ...site, target: change.target });
      }
      output.push(source.slice(start));
      scan.replaceStream(stream, new TextEncoder().encode(output.join("")), stream.dict.get("Filter") !== undefined);
    } catch (error) {
      if (!(error instanceof PdfError || error instanceof TypeError)) throw error;
      scan.report.add("unreadable", site);
    }
  }
}

function check(ok: boolean): asserts ok {
  if (!ok) throw new PdfError("unsupported or invalid XMP packet");
}

function valid(n: number): boolean {
  return n === 9 || n === 10 || n === 13 ||
    (n >= 32 && n < 0xd800) || (n > 0xdfff && n < 0xfffe) || (n >= 0x10000 && n <= 0x10ffff);
}

// XML 1.0 §4.1、§4.6。参照を一度だけ解く。参照先を読み込みに行かない。
const entities = new Map([["amp", "&"], ["lt", "<"], ["gt", ">"], ["quot", '"'], ["apos", "'"]]);
function decode(value: string): string {
  return value.replace(/&(?:[^;&]*;)?/g, raw => {
    const key = raw.slice(1, -1);
    if (entities.has(key)) return entities.get(key)!;
    check(/^#(?:x[0-9a-fA-F]{1,6}|[0-9]{1,7})$/.test(key));
    const code = key.startsWith("#x") ? parseInt(key.slice(2), 16) : Number(key.slice(1));
    check(valid(code));
    return String.fromCodePoint(code);
  });
}

type Role = "packet" | "root" | "description" | "property" | "array" | "item" | "other";
interface Piece {
  start: number;
  end: number;
  value: string;
}
interface Element {
  tag: string;
  role: Role;
  namespaces: Map<string, string>;
  parts: Piece[];
  mixed: boolean;
}
function role(parent: Role | undefined, uri: string, local: string): Role {
  if (!parent && uri === "adobe:ns:meta/" && local === "xmpmeta") return "packet";
  if (uri === rdf) {
    if (local === "RDF" && (!parent || parent === "packet")) return "root";
    if (parent === "root" && local === "Description") return "description";
    if (parent === "property" && ["Alt", "Seq", "Bag"].includes(local)) return "array";
    if (parent === "array" && local === "li") return "item";
  }
  return parent === "description" && labels.get(uri)?.includes(local) ? "property" : "other";
}

/**
 * XML 1.0 の必要な部分だけを、終端・入れ子・宣言を確かめながら読む。
 * 属性なら引用符の間、要素なら単独の文字データだけを空にする。再直列化しない。
 */
function read(source: string, terms: Terms) {
  const changes: (Piece & { target: number })[] = [];
  const other: Match[] = [];
  const stack: Element[] = [];
  const fragments: string[] = [];
  const word = /[A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?/y;
  const spaces = /[\t\n\r ]*/y;
  let i = source.startsWith("\ufeff") ? 1 : 0;
  const initial = i;
  let roots = 0;
  for (const c of source) check(valid(c.codePointAt(0)!));
  function readName(): string {
    word.lastIndex = i;
    const m = word.exec(source);
    check(m !== null);
    i = word.lastIndex;
    return m[0];
  }
  function blank(): boolean {
    const start = i;
    spaces.lastIndex = i;
    spaces.exec(source);
    i = spaces.lastIndex;
    return i > start;
  }
  function until(end: string): Piece {
    const start = i;
    const index = source.indexOf(end, i);
    check(index !== -1);
    i = index + end.length;
    return { start, end: index, value: source.slice(start, index) };
  }
  function inspect(piece: Piece, eligible: boolean) {
    const hits = terms.matches(piece.value);
    const exact = eligible && hits.find(x => x.kind === "exact");
    if (exact) changes.push({ ...piece, target: exact.target });
    else for (const hit of hits) other.push(hit);
    check(changes.length + other.length < 65536);
  }
  function close(el: Element) {
    if (!el.parts.length) return;
    if (!el.mixed && el.parts.length === 1 && (el.role === "property" || el.role === "item")) {
      inspect(el.parts[0]!, true);
    } else {
      const value = el.parts.map(p => p.value).join("");
      if (value.trim()) inspect({ start: 0, end: 0, value }, false);
    }
  }
  while (i < source.length) {
    const parent = stack.at(-1);
    if (source[i] !== "<") {
      const start = i;
      const end = source.indexOf("<", start);
      i = end < 0 ? source.length : end;
      const raw = source.slice(start, i);
      check(!raw.includes("]]>"));
      if (parent) {
        const value = decode(raw.replace(/\r\n?/g, "\n"));
        parent.parts.push({ start, end: i, value });
        fragments.push(value);
      } else check(/^[\t\n\r ]*$/.test(raw));
      continue;
    }
    i++;
    if (source.startsWith("!--", i)) {
      i += 3;
      const comment = until("-->");
      check(!comment.value.includes("--") && !comment.value.endsWith("-"));
      inspect(comment, false);
      if (parent) parent.mixed = true;
      continue;
    }
    if (source.startsWith("![CDATA[", i)) {
      check(!!parent);
      i += 8;
      const body = until("]]>");
      parent.parts.push(body);
      fragments.push(body.value);
      continue;
    }
    if (source[i] === "?") {
      const first = i === initial + 1;
      i++;
      const mark = readName();
      const body = until("?>");
      if (mark.toLowerCase() === "xml") {
        check(first && mark === "xml" && !roots &&
          /^\s+version\s*=\s*(?:"1\.0"|'1\.0')(?:\s+encoding\s*=\s*(?:"utf-8"|'utf-8'))?(?:\s+standalone\s*=\s*(?:"(?:yes|no)"|'(?:yes|no)'))?\s*$/i.test(body.value));
      } else inspect(body, false);
      if (parent) parent.mixed = true;
      continue;
    }
    if (source[i] === "/") {
      i++;
      check(!!parent && readName() === parent.tag);
      blank();
      check(source[i++] === ">");
      close(stack.pop()!);
      continue;
    }
    check(source[i] !== "!" && stack.length < 96);
    if (parent) parent.mixed = true;
    else check(++roots === 1);
    const tag = readName();
    const namespaces = new Map(parent?.namespaces ?? [["xml", xml]]);
    const attrs = new Map<string, Piece>();
    while (true) {
      const separated = blank();
      if (source[i] === ">" || source[i] === "/") break;
      check(separated && attrs.size < 256);
      const key = readName();
      check(!attrs.has(key));
      blank();
      check(source[i++] === "=");
      blank();
      const quote = source[i++]!;
      check(quote === "'" || quote === '"');
      const attr = until(quote);
      check(!attr.value.includes("<"));
      attr.value = decode(attr.value.replace(/\r\n?|\n|\t/g, " "));
      attrs.set(key, attr);
      if (key === "xmlns" || key.startsWith("xmlns:")) {
        const prefix = key.slice(6);
        check(prefix !== "xmlns" && attr.value !== "http://www.w3.org/2000/xmlns/" &&
          (prefix === "xml") === (attr.value === xml) && (!prefix || !!attr.value));
        namespaces.set(prefix, attr.value);
      }
    }
    const expanded = (raw: string, attr = false): [string, string] => {
      const pieces = raw.split(":");
      if (pieces.length === 1) return [attr ? "" : namespaces.get("") ?? "", raw];
      const uri = namespaces.get(pieces[0]!);
      check(uri !== undefined);
      return [uri, pieces[1]!];
    };
    const el: Element = { tag, namespaces, role: role(parent?.role, ...expanded(tag)), parts: [], mixed: false };
    // 主語を指定する属性は、記述する属性より前とも後ろとも限らない。
    // 別の資源についての RDF を文書そのものの標題や著者と決めつけない。
    if (el.role === "description") {
      for (const [key, attr] of attrs) {
        if (key === "xmlns" || key.startsWith("xmlns:")) continue;
        const [uri, local] = expanded(key, true);
        if ((uri === rdf && (local !== "about" || attr.value !== "")) ||
            (uri === xml && local === "base")) el.role = "other";
      }
    }
    const seen = new Set<string>();
    for (const [key, attr] of attrs) {
      if (key === "xmlns" || key.startsWith("xmlns:")) {
        inspect(attr, false);
        continue;
      }
      const [uri, local] = expanded(key, true);
      const full = uri + "\0" + local;
      check(!seen.has(full));
      seen.add(full);
      if (uri === xml && local === "lang") {
        inspect(attr, false);
        continue;
      }
      if (el.role === "property" || el.role === "item") el.role = "other";
      inspect(attr, el.role === "description" && !!labels.get(uri)?.includes(local));
    }
    const empty = source[i] === "/";
    if (empty) i++;
    check(source[i++] === ">");
    if (!empty) stack.push(el);
  }
  check(stack.length === 0 && roots === 1);
  // 異なる要素に分かれている一致を、勝手に一つの値とみなさない。
  const found = new Set([...changes, ...other].map(m => m.target));
  for (const hit of terms.matches(fragments.join(""))) if (!found.has(hit.target)) other.push(hit);
  return { changes, other };
}
